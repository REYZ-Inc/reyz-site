/* REYZ Inc. — LINE 受け口 Worker の本体（https://reyz.inc/api/line/*）。入口は index.js（workerd は main の名前付き export を入口として扱うため、定数と部品はこのファイルに置く）
   CEO（HØLY）が REYZ の LINE 公式アカウントへ送ったメッセージで、Claude の作業を即時に起動する社内用の受け口。
   サイトの導線ではない（DEC-20261027-18 の「サイトに LINE の導線を置かない」とは別）。手順と未確認事項は README.md。

   契約:
     GET  /api/line/health   → { ok, ready }   ready = 必要な secret がすべてある
     POST /api/line/webhook  ← LINE Messaging API の Webhook。x-line-signature（HMAC-SHA256・チャネルシークレット・生ボディ）を検証
         - 送信者が OWNER_USER_ID（HØLY）のテキストだけを扱う。ほかの人・ほかの種類は何もしない（返信もしない）
         - 受けたら Reply API で「受け取りました」を返し（無料枠に数えない）、Claude の作業（定期タスクの /fire）に本文を渡す
         - 再送（deliveryContext.isRedelivery=true）は二重起動を避けるため扱わない
     POST /api/line/push     ← Claude の作業から結果を返す口。Authorization: Bearer PUSH_TOKEN
         - 送り先は OWNER_USER_ID に固定（ほかの人へは送れない）
   依存ライブラリなし（fetch と Web Crypto のみ）。秘密は Worker の secret（正本は GitHub Secrets、.github/workflows/line-worker.yml が同期）。
   記録（Workers Logs）にはメッセージ本文を残さない。種別・結果・文字数・所要時間だけ。 */

const BASE = '/api/line';
const LINE_REPLY = 'https://api.line.me/v2/bot/message/reply';
const LINE_PUSH = 'https://api.line.me/v2/bot/message/push';
const FIRE_URL = (id) => `https://api.anthropic.com/v1/claude_code/routines/${encodeURIComponent(id)}/fire`;
const FIRE_BETA = 'experimental-cc-routine-2026-04-01';   // platform.claude.com/docs/en/api/claude-code/routines-fire（2026-12-01 確認、試験提供）
const LIMITS = { body: 256 * 1024, text: 5000, pushText: 5000, timeoutMs: 8000 };
export const SECRETS = ['LINE_CHANNEL_SECRET', 'LINE_CHANNEL_ACCESS_TOKEN', 'OWNER_USER_ID', 'CLAUDE_ROUTINE_ID', 'CLAUDE_ROUTINE_TOKEN', 'PUSH_TOKEN'];
export const ACK_TEXT = '受け取りました。対応します。';

export function ready(env) {
  return SECRETS.every((k) => typeof env[k] === 'string' && env[k].length > 0);
}

export async function handle(request, env, deps) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  if (path === BASE + '/health') {
    if (request.method !== 'GET') return json({ ok: false, error: 'method' }, 405, { Allow: 'GET' });
    return json({ ok: true, ready: ready(env) });
  }
  if (path === BASE + '/webhook') return webhook(request, env, deps);
  if (path === BASE + '/push') return push(request, env, deps);
  return json({ ok: false, error: 'not_found' }, 404);
}

/* ---------- LINE からの Webhook ---------- */

async function webhook(request, env, deps) {
  const started = deps.now();
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, { Allow: 'POST' });
  if (!ready(env)) { log({ event: 'line_webhook', ok: false, error: 'not_configured' }); return json({ ok: false, error: 'not_configured' }, 503); }
  const raw = await request.text();
  if (raw.length > LIMITS.body) return json({ ok: false, error: 'too_large' }, 413);
  const sig = request.headers.get('x-line-signature') || '';
  if (!(await verifySignature(raw, sig, env.LINE_CHANNEL_SECRET))) {
    log({ event: 'line_webhook', ok: false, error: 'signature' });
    return json({ ok: false, error: 'signature' }, 401);
  }
  let data;
  try { data = JSON.parse(raw); } catch (err) { return json({ ok: false, error: 'json' }, 400); }
  const events = Array.isArray(data && data.events) ? data.events : [];
  const picked = events.map((e) => classify(e, env.OWNER_USER_ID));
  const work = picked.filter((p) => p.kind === 'owner_text');
  // LINE には早く 200 を返し、返信と起動は waitUntil で続ける（LINE 側の待ち時間に依存しない）
  const job = Promise.all(work.map((p) => act(p.event, env, deps))).then((results) => {
    log({ event: 'line_webhook', ok: true, events: events.length, kinds: count(picked.map((p) => p.kind)), results, ms: deps.now() - started });
  });
  if (deps.waitUntil) deps.waitUntil(job); else await job;
  return json({ ok: true });
}

export function classify(e, owner) {
  if (!e || typeof e !== 'object') return { kind: 'invalid', event: e };
  if (e.deliveryContext && e.deliveryContext.isRedelivery === true) return { kind: 'redelivery', event: e };
  if (e.type !== 'message') return { kind: 'other_type', event: e };
  const src = e.source || {};
  if (src.type !== 'user' || src.userId !== owner) return { kind: 'not_owner', event: e };
  if (!e.message || e.message.type !== 'text' || typeof e.message.text !== 'string') return { kind: 'owner_non_text', event: e };
  return { kind: 'owner_text', event: e };
}

async function act(e, env, deps) {
  const text = e.message.text.slice(0, LIMITS.text);
  const [ack, fire] = await Promise.all([
    lineCall(LINE_REPLY, { replyToken: e.replyToken, messages: [{ type: 'text', text: ACK_TEXT }] }, env, deps),
    fireRoutine(text, e, env, deps)
  ]);
  return { ack, fire, chars: text.length };
}

export async function fireRoutine(text, e, env, deps) {
  const payload = [
    'LINE（REYZ公式アカウント）で HØLY から届いたメッセージです。',
    `受信時刻(UTC): ${new Date(Number(e.timestamp) || deps.now()).toISOString()}`,
    `messageId: ${(e.message && e.message.id) || ''}`,
    '本文:',
    text
  ].join('\n');
  try {
    const r = await withTimeout(deps.fetch(FIRE_URL(env.CLAUDE_ROUTINE_ID), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.CLAUDE_ROUTINE_TOKEN}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': FIRE_BETA,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ text: payload })
    }));
    return r.status;
  } catch (err) {
    return 'error';
  }
}

/* ---------- Claude の作業からの返信 ---------- */

async function push(request, env, deps) {
  const started = deps.now();
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, { Allow: 'POST' });
  if (!ready(env)) return json({ ok: false, error: 'not_configured' }, 503);
  const auth = request.headers.get('Authorization') || '';
  if (!(await timingSafeEqual(auth, `Bearer ${env.PUSH_TOKEN}`))) {
    log({ event: 'line_push', ok: false, error: 'auth' });
    return json({ ok: false, error: 'auth' }, 401);
  }
  let data;
  try { data = JSON.parse(await request.text()); } catch (err) { return json({ ok: false, error: 'json' }, 400); }
  const text = data && typeof data.text === 'string' ? data.text.trim() : '';
  if (!text) return json({ ok: false, error: 'empty' }, 400);
  if (text.length > LIMITS.pushText) return json({ ok: false, error: 'too_long' }, 413);
  const status = await lineCall(LINE_PUSH, { to: env.OWNER_USER_ID, messages: [{ type: 'text', text }] }, env, deps);
  const ok = status === 200;
  log({ event: 'line_push', ok, status, chars: text.length, ms: deps.now() - started });
  return json({ ok, status }, ok ? 200 : 502);
}

/* ---------- 部品 ---------- */

async function lineCall(endpoint, body, env, deps) {
  try {
    const r = await withTimeout(deps.fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }));
    return r.status;
  } catch (err) {
    return 'error';
  }
}

export async function verifySignature(raw, signature, secret) {
  if (!signature || !secret) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return timingSafeEqual(signature, expected);
}

export async function timingSafeEqual(a, b) {
  // 長さに依存しない比較: 両方を SHA-256 にしてからバイト比較
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(String(a))), crypto.subtle.digest('SHA-256', enc.encode(String(b)))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function withTimeout(p) {
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), LIMITS.timeoutMs); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

function count(list) {
  const o = {};
  for (const k of list) o[k] = (o[k] || 0) + 1;
  return o;
}

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
}

function log(o) {
  console.log(JSON.stringify(o));
}
