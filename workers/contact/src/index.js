/* REYZ Inc. — 問い合わせフォーム受付 Worker（https://reyz.inc/api/contact）
   受付 → 検証 → honeypot → レート制限 → Turnstile（ボット対策）→ Gmail API で ① contact@ へ控え ② 送信者へ受付確認。
   送信は Google Workspace の送信専用ユーザー（no-reply@）本人の OAuth 同意（scope gmail.send）で行う（ADR-0007）。

   多層防御（送信者の環境に依存しない）:
   - Turnstile が読めない環境（拡張機能・企業ネットワーク等）や照合失敗でも、UNVERIFIED_POLICY=accept-flagged なら
     「未検証」として受け付ける（控えの件名に [未検証]、送信者への確認メールは送らない＝なりすまし宛先への自動返信を避ける）。
   - 全経路にレート制限（CONTACT_RL binding、同一 IP）、honeypot、内容の簡易ヒューリスティック。
   - dry_run=true は照合まで、dry_run="token" は Google のトークン取得までを行い、どちらも送信しない（通し確認用）。
   依存ライブラリなし（fetch のみ）。秘密は Worker の secret（GMAIL_OAUTH_CLIENT_ID / GMAIL_OAUTH_CLIENT_SECRET / GMAIL_OAUTH_REFRESH_TOKEN / TURNSTILE_SECRET_KEY）。
   secret の正本は GitHub Secrets（.github/workflows/contact-worker.yml が配備のたびに宣言的に同期する）。 */

import { handleDesk, DESK_PATH } from './desk.js';
import { aiFrom } from './ai_adapters.js';
import { isSigned, verifySigned } from './signed.js';
import { tenantMap, withTenants } from './tenants.js';
import { recordCase, recordMail, purgeExpired, flagStale, lookupDuplicate, claimMail, KEY_RE, tokenDigest } from './ledger.js';

const PATH = '/api/contact';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const LIMITS = { name: 100, person: 100, email: 254, type: 100, message: 5000, turnstile: 2048, website: 200, client: 120, body: 32 * 1024 };
const EMAIL_RE = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;
const REQUIRED_ENV = ['TURNSTILE_SECRET_KEY', 'MAIL_TO', 'MAIL_FROM', 'GMAIL_OAUTH_CLIENT_ID', 'GMAIL_OAUTH_CLIENT_SECRET', 'GMAIL_OAUTH_REFRESH_TOKEN'];

export default {
  async fetch(request, env) {
    const deps = { fetch: (...a) => fetch(...a), now: () => Date.now() };
    if (new URL(request.url).pathname.startsWith(DESK_PATH)) return handleDesk(request, env, deskDeps(env, deps));   // 担当画面（§12、ADR-0017 段階1d）
    return handle(request, env, deps);
  },
  // 保持期間を過ぎた解決済み案件の本文・連絡先を削除（cron は台帳の binding と同時に設定。§12）
  async scheduled(event, env, ctx) {
    ctx.waitUntil(purgeExpired(env.LEDGER, Date.now()).then(r => log({ event: 'ledger_purge', ...r })).catch(err => log({ event: 'ledger_purge', ok: false, detail: String(err).slice(0, 200) })));
    // 控えの結果が分からない受付（sending のまま滞留 / unknown）を数える。1 件でもあれば contact イベントのエラーとして記録し、contact-watch が noc@ へ通知する
    ctx.waitUntil(flagStale(env.LEDGER, Date.now()).then(r => log(r.unknown ? { event: 'contact', ok: false, error: 'mail_unknown', ...r } : { event: 'ledger_stale', ...r })).catch(err => log({ event: 'ledger_stale', ok: false, detail: String(err).slice(0, 200) })));
  }
};

/* ---------- 受付 ---------- */

/* 担当画面にだけ AI の接続を渡す（段階2b）。AI_DRAFTS=on・鍵・モデル名の3つがそろわなければ渡さない＝機能オフ。 */
export function deskDeps(env, deps) {
  if (env.AI_DRAFTS !== 'on') return deps;
  const ai = aiFrom(env, deps);
  return ai ? { ...deps, ai } : deps;
}

export async function handle(request, env, deps) {
  const started = deps.now();
  const url = new URL(request.url);
  if (url.pathname !== PATH) return json({ ok: false, error: 'not_found' }, 404);
  env = await withTenants(env, deps.now());   // 利用企業の登録（D1 の表が正本、環境変数 TENANTS は移行期間の読み先）
  // サーバー間受付（RFC 9421 署名、2者合意版 5章 方式B）: 企業は署名の鍵で決まり、Origin・Turnstile は使わない
  if (isSigned(request)) {
    if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, { Allow: 'POST' });
    if (Number(request.headers.get('Content-Length') || 0) > LIMITS.body) return json({ ok: false, error: 'too_large' }, 413);
    const bodyText = await request.clone().text();
    if (bodyText.length > LIMITS.body) return json({ ok: false, error: 'too_large' }, 413);
    const v = await verifySigned(request, bodyText, env, env.LEDGER, deps.now());
    if (!v.ok) { log({ event: 'contact', ok: false, error: 'signature', codes: [v.code], ray: request.headers.get('CF-Ray') || '' }); return json({ ok: false, error: 'signature', codes: [v.code] }, v.code === 'no-ledger' || v.code === 'ledger' ? 503 : 401); }
    const t = tenantById(env, v.tenantId);
    if (!t) return json({ ok: false, error: 'origin' }, 403);
    return await accept(request, { ...env, MAIL_TO: t.mailTo, BRAND: t.name, TENANT: t.id, EXTERNAL: '1', SIGNED: '1' }, deps, [], started);
  }
  const origins = allowedOrigins(env);
  const origin = request.headers.get('Origin') || '';
  // 利用企業の判定（他社サイトへの提供）: 自社の origin は TENANT、TENANTS に登録したサイトはその企業。どれでもなければ拒否
  const tenant = resolveTenant(env, origin);
  const cors = tenant && tenant.external ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: baseHeaders({ Allow: 'POST, OPTIONS', ...(tenant && tenant.external ? { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' } : {}) }) });
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, { Allow: 'POST, OPTIONS' });
  if (!tenant) return json({ ok: false, error: 'origin' }, 403);
  // 他社サイト: Origin はブラウザ外から偽れるため、それだけで企業を決めない（T02）。Turnstile の検証を必須にし、
  // siteverify が返すホスト名（ウィジェットが実際に解かれたサイト）がその企業の登録サイトと一致した時だけ受け付ける。
  // CI 用の TURNSTILE_HOSTNAMES の上書きと未検証受付（accept-flagged）は自社にだけ効く。企業ごとの秘密鍵は secret_env で指定できる。
  if (tenant.external) {
    if (!env.LEDGER) { log({ event: 'contact', ok: false, error: 'not_configured', tenant: tenant.id, missing: ['LEDGER'] }); return withHeaders(json({ ok: false, error: 'not_configured' }, 503), cors); }
    const secret = tenant.secretEnv ? env[tenant.secretEnv] : env.TURNSTILE_SECRET_KEY;
    if (!secret) { log({ event: 'contact', ok: false, error: 'not_configured', tenant: tenant.id, missing: [tenant.secretEnv || 'TURNSTILE_SECRET_KEY'] }); return withHeaders(json({ ok: false, error: 'not_configured' }, 503), cors); }
    const tenv = { ...env, MAIL_TO: tenant.mailTo, BRAND: tenant.name, TENANT: tenant.id, EXTERNAL: '1', TURNSTILE_SECRET_KEY: secret, TURNSTILE_HOSTNAMES: '', UNVERIFIED_POLICY: 'reject', TURNSTILE_ACTION: tenant.action };
    return withHeaders(await accept(request, tenv, deps, tenant.origins, started), cors);
  }
  return await accept(request, { ...env, MAIL_TO: tenant.mailTo, BRAND: tenant.name, TENANT: tenant.id, EXTERNAL: '' }, deps, origins, started);
}

/* 利用企業の解決。TENANTS（JSON）: {"企業ID": {"origins": ["https://..."], "mail_to": "控えの宛先", "name": "表示名", "secret_env": "TURNSTILE_SECRET_企業（任意）"}}。
   自社（ALLOWED_ORIGINS）は env.TENANT（既定 reyz）・MAIL_TO・REYZ。未登録の origin は null（受け付けない）。 */
export function resolveTenant(env, origin) {
  if (!origin) return null;
  if (allowedOrigins(env).includes(origin)) return { id: env.TENANT || 'reyz', mailTo: env.MAIL_TO, name: env.BRAND || 'REYZ', external: false };
  const map = tenantMap(env);
  for (const [id, t] of Object.entries(map)) {
    if (!/^[a-z0-9-]{2,40}$/.test(id) || id === (env.TENANT || 'reyz') || !t || !Array.isArray(t.origins) || typeof t.mail_to !== 'string' || !EMAIL_RE.test(addressOf(t.mail_to))) continue;
    if (!t.origins.includes(origin)) continue;
    if (t.disabled === true) return null;   // 登録解除（停止）した企業: 新しい受付を拒む（T02-11）
    const origins = t.origins.filter(o => typeof o === 'string' && /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o));
    if (!origins.includes(origin)) continue;   // https の正しい形の origin だけ（Turnstile のホスト名照合に使う）
    const secretEnv = typeof t.secret_env === 'string' && /^TURNSTILE_SECRET_[A-Z0-9_]{1,40}$/.test(t.secret_env) ? t.secret_env : '';
    const action = typeof t.action === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(t.action) ? t.action : 'contact';
    return { id, mailTo: t.mail_to, name: typeof t.name === 'string' && t.name ? t.name.slice(0, 60) : id, external: true, origins, secretEnv, action };
  }
  return null;
}
function tenantById(env, id) {
  const map = tenantMap(env);
  const t = map[id];
  if (!t || t.disabled === true || typeof t.mail_to !== 'string' || !EMAIL_RE.test(addressOf(t.mail_to))) return null;
  return { id, mailTo: t.mail_to, name: typeof t.name === 'string' && t.name ? t.name.slice(0, 60) : id };
}
function withHeaders(res, extra) {
  if (!Object.keys(extra).length) return res;
  const h = new Headers(res.headers); for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}

async function accept(request, env, deps, origins, started) {

  const missing = REQUIRED_ENV.filter(k => !env[k]);
  if (missing.length) { log({ event: 'contact', ok: false, error: 'not_configured', missing }); return json({ ok: false, error: 'not_configured' }, 503); }

  const ct = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!ct.startsWith('application/json')) return json({ ok: false, error: 'content_type' }, 415);
  if (Number(request.headers.get('Content-Length') || 0) > LIMITS.body) return json({ ok: false, error: 'too_large' }, 413);
  const text = await request.text();
  if (text.length > LIMITS.body) return json({ ok: false, error: 'too_large' }, 413);
  let data;
  try { data = JSON.parse(text); } catch (err) { return json({ ok: false, error: 'json' }, 400); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return json({ ok: false, error: 'json' }, 400);

  const { fields, errors } = validate(data);
  if (errors.length) return json({ ok: false, error: 'validation', fields: errors }, 400);

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const meta = { origin: request.headers.get('Origin') || '', at: formatJst(deps.now()), country: request.headers.get('CF-IPCountry') || '', ray: request.headers.get('CF-Ray') || '', client: fields.client };
  // 同じ送信操作の再到着（通信断での再送など）は、レート制限より前に読むだけで判定し、同じ受付番号を返す（§12）
  const dup = await lookupDuplicate(env.LEDGER, fields, env.TENANT || 'reyz');
  if (dup && dup.conflict) { log({ event: 'contact', ok: false, error: 'conflict', ray: meta.ray }); return json({ ok: false, error: 'conflict' }, 409); }
  if (dup && !dup.resend && !fields.dry_run) { log({ event: 'contact', ok: true, duplicate: true, receipt: dup.receipt, ray: meta.ray }); return json({ ok: true, receipt: dup.receipt, duplicate: true }); }
  const rl = await rateLimit(env, ip);
  if (!rl.ok) { log({ event: 'contact', ok: false, error: 'rate_limited', ray: meta.ray }); return json({ ok: false, error: 'rate_limited' }, 429, { 'Retry-After': '60' }); }

  // Turnstile: トークンがあれば照合。無い／不合格なら方針に従う（accept-flagged = 未検証で受付、reject = 拒否）
  let verified = false, codes = ['missing-input-response'];
  // siteverify が返す hostname（ウィジェットが解かれたサイト）は、既定では許可 origin のホスト名と一致を要求。CI（公式テストキーは example.com を返す）は TURNSTILE_HOSTNAMES で上書き
  const hosts = String(env.TURNSTILE_HOSTNAMES || '').split(',').map(x => x.trim()).filter(Boolean);
  if (env.SIGNED) { verified = true; codes = []; }   // 署名で企業のサーバーからの送信と確かめ済み（Turnstile は使わない）
  // 確定済みの受付の再到着（控えが未送信・失敗、T02-10）: 同じ送信キー・同じ内容なら、初回の検証結果を引き継ぐ。
  // Turnstile のトークンは 1 回しか使えないため、再検証すると正しい再送まで拒んでしまう。控えは claimMail で 1 回だけ
  else if (dup && dup.resend) { verified = dup.verified; codes = verified ? [] : ['retry-unverified']; }
  else if (fields.turnstile) { const ts = await verifyTurnstile(deps, env.TURNSTILE_SECRET_KEY, fields.turnstile, ip, hosts.length ? hosts : origins.map(o => new URL(o).hostname), !!env.EXTERNAL, env.TURNSTILE_ACTION || ''); verified = ts.ok; codes = ts.ok ? [] : ts.codes; }
  // honeypot（隠しフィールド）に値がある: 人（Turnstile 検証済み）ならブラウザの自動入力とみなして受け付け（控えに注記）、ボット（未検証）は成功を装って捨てる
  const honeypot = !!fields.website;
  if (honeypot && !verified) { log({ event: 'contact', ok: true, honeypot: true, dropped: true, codes, client: meta.client, ray: meta.ray }); return json({ ok: true }); }
  if (!verified) {
    const reason = unverifiedReject(fields, env.UNVERIFIED_POLICY);
    if (reason) { log({ event: 'contact', ok: false, error: reason, codes, client: meta.client, ray: meta.ray }); return json({ ok: false, error: reason, codes }, 403); }
  }
  if (fields.dry_run === 'verify') return json({ ok: true, dry_run: true, verified, codes, client: meta.client, rate_limit: rl.skipped ? 'skipped' : 'ok' });

  try { await accessToken(deps, env); }
  catch (err) {
    log({ event: 'contact', ok: false, error: 'token', detail: String(err).slice(0, 300), dry_run: fields.dry_run || undefined, ray: meta.ray });
    if (fields.dry_run === 'token') return json({ ok: true, dry_run: true, verified, codes, client: meta.client, rate_limit: rl.skipped ? 'skipped' : 'ok', google_token: false, detail: shortCode(String(err)) });
    return json({ ok: false, error: 'send', stage: 'token', detail: shortCode(String(err)) }, 502);
  }
  if (fields.dry_run === 'token') return json({ ok: true, dry_run: true, verified, codes, client: meta.client, rate_limit: rl.skipped ? 'skipped' : 'ok', google_token: true });

  // 受付台帳（binding LEDGER があるとき）: 受付を確定してから送る。同じ送信操作の再到着は同じ受付番号を返し、メールを再送しない（§12）
  const tokenHash = verified ? await tokenDigest(fields.turnstile) : null;
  const ledger = await recordCase(env.LEDGER, fields, { now: deps.now(), verified, honeypot, rand: deps.rand, tenant: env.TENANT || 'reyz', tokenHash });
  if (ledger.conflict) { log({ event: 'contact', ok: false, error: 'conflict', ray: meta.ray }); return json({ ok: false, error: 'conflict' }, 409); }
  if (ledger.replay) { log({ event: 'contact', ok: false, error: 'turnstile', codes: ['token-reused'], ray: meta.ray }); return json({ ok: false, error: 'turnstile', codes: ['token-reused'] }, 403); }
  // 他社サイトの受付は台帳の確定が前提（トークン再利用の拒否・企業の分離を台帳で担保する）。確定できなければ受け付けない
  if (env.EXTERNAL && !ledger.stored) { log({ event: 'contact', ok: false, error: 'ledger', tenant: env.TENANT, detail: ledger.error, ray: meta.ray }); return json({ ok: false, error: 'ledger' }, 503); }
  if (ledger.error) log({ event: 'contact', warn: 'ledger_error', detail: ledger.error, ray: meta.ray });
  const receipt = ledger.stored ? ledger.receipt : undefined;
  if (ledger.duplicate && !ledger.resend) { log({ event: 'contact', ok: true, duplicate: true, receipt, ray: meta.ray }); return json({ ok: true, verified, receipt, duplicate: true }); }

  // 控えを送る権利を 1 回だけ取る。取れなければ、別の到着が送信中か結果不明（二重送信を避けて送らない）
  if (receipt && !(await claimMail(env.LEDGER, receipt, deps.now()))) { log({ event: 'contact', ok: true, duplicate: ledger.duplicate, copy_skipped: true, receipt, ray: meta.ray }); return json({ ok: true, verified, receipt, duplicate: ledger.duplicate || undefined }); }
  const copy = await gmailSend(deps, env, buildMime(copyMessage(env, fields, meta, verified, codes, honeypot, receipt)));
  if (receipt) await recordMail(env.LEDGER, receipt, deps.now(), copy);
  if (!copy.ok) { log({ event: 'contact', ok: false, error: 'send', stage: copy.stage || 'copy', status: copy.status, detail: copy.detail, receipt, ray: meta.ray }); return json({ ok: false, error: 'send', stage: copy.stage || 'copy', detail: shortCode(copy.detail) }, 502); }
  if (ledger.duplicate) { log({ event: 'contact', ok: true, duplicate: true, resent_copy: true, receipt, ray: meta.ray }); return json({ ok: true, verified, receipt, duplicate: true }); }
  let confirmation = { ok: false, id: '' };
  if (verified && !env.EXTERNAL) {   // 他社サイトの受付では REYZ の名前で確認メールを送らない（受付番号はフォームに表示）。送信者への確認メールは、送信者が実在の人であることが確認できたときだけ（未確認の宛先へ自動返信しない）
    confirmation = await gmailSend(deps, env, buildMime(confirmationMessage(env, fields, meta)));
    if (!confirmation.ok) log({ event: 'contact', ok: true, confirmation: false, status: confirmation.status, detail: confirmation.detail, ray: meta.ray });
  }
  // gmail_copy / gmail_confirmation = Gmail が受理して「送信済み」に保存したメッセージ ID（送達の一次証拠）
  log({ event: 'contact', ok: true, verified, codes, client: meta.client, honeypot, confirmation: confirmation.ok, gmail_copy: copy.id, gmail_confirmation: confirmation.id || '', auth: authMode(env), type: fields.type, country: meta.country, receipt, ledger: ledger.stored ? 'stored' : (ledger.skipped ? 'none' : 'error'), ray: meta.ray, ms: deps.now() - started });
  return json({ ok: true, verified, confirmation: confirmation.ok, receipt });
}

/* ---------- 検証 ---------- */

export function validate(data) {
  const errors = []; const fields = {};
  const take = (key, { required = false, multiline = false } = {}) => {
    let v = data[key];
    if (v === undefined || v === null) v = '';
    if (typeof v !== 'string') { errors.push(key); fields[key] = ''; return; }
    v = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    if (!multiline) v = v.replace(/\n/g, ' ');
    v = v.trim();
    if ((required && !v) || v.length > LIMITS[key]) errors.push(key);
    fields[key] = v;
  };
  take('name', { required: true });
  take('person');
  take('email', { required: true });
  take('type', { required: true });
  take('message', { required: true, multiline: true });
  take('turnstile');
  take('website');
  // 送信操作ごとのキー（任意）。形式が違えば無視する（拒否しない）。§12
  fields.submission_key = typeof data.submission_key === 'string' && KEY_RE.test(data.submission_key) ? data.submission_key : '';
  if (fields.email && !errors.includes('email') && !EMAIL_RE.test(fields.email)) errors.push('email');
  // 診断情報（フォーム側の Turnstile 状態）と dry_run は任意。型が違っても拒否せず無視する
  const c = data.client && typeof data.client === 'object' && typeof data.client.turnstile === 'string' ? data.client.turnstile : '';
  fields.client = c.replace(/[^\x20-\x7e]/g, '').slice(0, LIMITS.client);
  fields.dry_run = data.dry_run === true ? 'verify' : (data.dry_run === 'token' ? 'token' : '');   // verify = 照合まで / token = Google のトークン取得まで（送信しない）
  return { fields, errors };
}

// 未検証（Turnstile 無し／不合格）の送信を受け付けるか。null = 受け付ける、文字列 = 拒否理由
export function unverifiedReject(fields, policy) {
  if ((policy || 'accept-flagged') !== 'accept-flagged') return 'turnstile';
  const links = (fields.message.match(/https?:\/\/|www\./gi) || []).length;
  if (links > 2) return 'suspicious';
  if (/https?:\/\/|www\./i.test(fields.name + ' ' + fields.person)) return 'suspicious';
  return null;
}

// 同一 IP のレート制限（wrangler.toml の [[ratelimits]] CONTACT_RL）。binding が無い環境（テスト等）では通す
async function rateLimit(env, ip) {
  if (!env.CONTACT_RL || !ip) return { ok: true, skipped: true };
  try { const r = await env.CONTACT_RL.limit({ key: ip }); return { ok: r && r.success !== false, skipped: false }; }
  catch (err) { log({ event: 'contact', warn: 'ratelimit_error', detail: String(err).slice(0, 200) }); return { ok: true, skipped: true }; }
}

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
}

/* ---------- Turnstile ---------- */

async function verifyTurnstile(deps, secret, token, ip, hosts, strict = false, action = '') {
  if (!token) return { ok: false, codes: ['missing-input-response'] };
  const body = new URLSearchParams({ secret, response: token });
  if (ip) body.set('remoteip', ip);
  let j;
  try {
    const res = await deps.fetch(TURNSTILE_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    j = await res.json();
  } catch (err) { return { ok: false, codes: ['siteverify-unreachable'] }; }
  if (!j || j.success !== true) return { ok: false, codes: (j && j['error-codes']) || ['bad-response'] };
  if (strict && (!j.hostname || !hosts.length)) return { ok: false, codes: ['hostname-missing'] };   // 他社サイトはホスト名の照合を省けない
  if (j.hostname && hosts.length && !hosts.includes(j.hostname)) return { ok: false, codes: ['hostname-mismatch'] };
  if (action && j.action !== action) return { ok: false, codes: ['action-mismatch'] };   // 他社サイト: ウィジェットの data-action が登録値と一致すること（別用途のウィジェットのトークンを流用させない）
  return { ok: true };
}

/* ---------- Google: アクセストークン（送信の認証 adapter） ----------
   oauth: 送信専用ユーザー（no-reply@）本人の OAuth 同意で得たリフレッシュトークン → アクセストークン（refresh_token grant）。
          鍵が漏れても影響は「そのユーザーの送信」だけ（ADR-0007）。失効（取り消し・パスワード変更・6 か月未使用）は
          token endpoint の invalid_grant として現れ、502 `send/token` → contact-watch が noc@ へ通知する。
   authMode() は将来の adapter 追加（別の送信事業者など）のための識別子。現在は 'oauth' のみ。 */

export function authMode(env) {
  if (env.GMAIL_OAUTH_CLIENT_ID && env.GMAIL_OAUTH_CLIENT_SECRET && env.GMAIL_OAUTH_REFRESH_TOKEN) return 'oauth';
  return null;
}

let tokenCache = { key: '', token: '', expMs: 0 };
export function resetTokenCache() { tokenCache = { key: '', token: '', expMs: 0 }; }

export async function accessToken(deps, env) {
  if (!authMode(env)) throw new Error('送信の認証情報がない（GMAIL_OAUTH_CLIENT_ID / GMAIL_OAUTH_CLIENT_SECRET / GMAIL_OAUTH_REFRESH_TOKEN）');
  const now = deps.now();
  // cache の鍵にリフレッシュトークン末尾を含め、トークンを差し替えたときに古いアクセストークンを使い続けない
  const key = 'oauth|' + env.GMAIL_OAUTH_CLIENT_ID + '|' + String(env.GMAIL_OAUTH_REFRESH_TOKEN).slice(-6);
  if (tokenCache.key === key && tokenCache.token && now < tokenCache.expMs - 60_000) return tokenCache.token;
  const body = { grant_type: 'refresh_token', client_id: env.GMAIL_OAUTH_CLIENT_ID, client_secret: env.GMAIL_OAUTH_CLIENT_SECRET, refresh_token: env.GMAIL_OAUTH_REFRESH_TOKEN };
  const res = await deps.fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`token endpoint ${res.status}: ${JSON.stringify(j).slice(0, 300)}`);
  tokenCache = { key, token: j.access_token, expMs: now + (Number(j.expires_in) || 3600) * 1000 };
  return j.access_token;
}

/* ---------- Gmail API ---------- */

// 401（アクセストークンが途中で失効: リフレッシュトークンのローテーション直後など）は cache を捨てて 1 回だけ取り直す
async function gmailSend(deps, env, mime, retried = false) {
  let token;
  try { token = await accessToken(deps, env); } catch (err) { return { ok: false, status: 0, stage: 'token', detail: String(err).slice(0, 300) }; }
  try {
    const res = await deps.fetch(GMAIL_SEND_URL, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw: b64url(utf8(mime)) }) });
    if (res.status === 401 && !retried) { resetTokenCache(); return gmailSend(deps, env, mime, true); }
    if (!res.ok) { const t = await res.text().catch(() => ''); return { ok: false, status: res.status, detail: t.slice(0, 300) }; }
    const j = await res.json().catch(() => ({}));
    return { ok: true, id: j.id || '' };
  } catch (err) { return { ok: false, status: 0, detail: String(err).slice(0, 300) }; }
}

/* ---------- メール本文 ---------- */

function copyMessage(env, f, meta, verified, codes, honeypot, receipt) {
  const text = [
    verified ? `[${env.BRAND || 'REYZ'} お問い合わせ]` : `[${env.BRAND || 'REYZ'} お問い合わせ]（未検証: ボット対策の照合なし。差出人アドレスは未確認のため、返信前に内容を確認してください）`,
    honeypot ? '（注: 隠しフィールドに値が入っていました。ブラウザの自動入力の可能性が高いですが、内容を確認してください）' : null,
    `受付: ${meta.at}`,
    receipt ? `受付番号: ${receipt}` : null,
    `ご用件: ${f.type}`,
    `お名前: ${f.name}`,
    f.person ? `ご担当者: ${f.person}` : null,
    `メール: ${f.email}`,
    '内容:',
    f.message,
    '',
    '--',
    `送信元: ${env.EXTERNAL ? (meta.origin || '-') : 'reyz.inc'} 問い合わせフォーム（国: ${meta.country || '-'} / Ray: ${meta.ray || '-'}）`,
    `ボット対策: ${verified ? '検証済み' : '未検証'}${verified ? '' : `（form: ${meta.client || '-'} / siteverify: ${(codes || []).join(',') || '-'}）`}`,
    'このメールに返信すると送信者へ届きます。'
  ].filter(l => l !== null).join('\n');
  return { from: env.MAIL_FROM, to: env.MAIL_TO, replyTo: f.email, subject: `${verified ? '' : '[未検証] '}[${env.BRAND || 'REYZ'} お問い合わせ] ${f.type}｜${f.name}`, text };
}

function confirmationMessage(env, f, meta) {
  const text = [
    `${f.name} 様${f.person ? `（${f.person} 様）` : ''}`,
    '',
    'REYZ Inc.（株式会社レイズ）です。',
    'お問い合わせを受け付けました。内容を確認のうえ、担当者よりご連絡いたします。',
    '',
    '────────────────',
    `受付日時: ${meta.at}`,
    `ご用件: ${f.type}`,
    `お名前: ${f.name}`,
    f.person ? `ご担当者: ${f.person}` : null,
    `メールアドレス: ${f.email}`,
    '内容:',
    f.message,
    '────────────────',
    '',
    'このメールは送信専用アドレスから自動送信しています。',
    `ご返信・追加のご連絡は ${addressOf(env.MAIL_TO)} へお願いします。`,
    '',
    'REYZ Inc.（株式会社レイズ）',
    'https://reyz.inc'
  ].filter(l => l !== null).join('\n');
  return { from: env.MAIL_FROM, to: f.email, replyTo: addressOf(env.MAIL_TO), subject: `【${env.BRAND || 'REYZ'}】お問い合わせを受け付けました`, text };
}

/* ---------- MIME（text/plain; UTF-8; base64） ---------- */

export function buildMime({ from, to, replyTo, subject, text }) {
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    replyTo ? `Reply-To: ${replyTo}` : null,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    fold(b64(utf8(text)), 76)
  ].filter(l => l !== null);
  return lines.join('\r\n');
}

// RFC 2047 encoded-word（各語 75 文字以下）。ASCII のみで短ければそのまま
export function encodeHeader(s) {
  if (/^[\x20-\x7e]*$/.test(s) && s.length <= 70) return s;
  const chars = Array.from(s); const words = [];
  for (let i = 0; i < chars.length; i += 11) words.push('=?UTF-8?B?' + b64(utf8(chars.slice(i, i + 11).join(''))) + '?=');
  return words.join('\r\n ');
}

export function addressOf(s) { const m = /<([^>]+)>/.exec(String(s)); return m ? m[1] : String(s).trim(); }

function fold(s, n) { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out.join('\r\n'); }

/* ---------- 小道具 ---------- */

export function formatJst(ms) {
  const d = new Date(ms + 9 * 3600 * 1000); const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} JST`;
}

const utf8 = s => new TextEncoder().encode(s);
export function b64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); }
export const b64url = bytes => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Google 側エラーの種別だけを短く返す（例: invalid_grant = 同意の失効 / invalid_client = クライアント ID・シークレット不正 / PERMISSION_DENIED = API 無効や権限）。本文・秘密は含めない
export function shortCode(s) {
  const t = String(s || '');
  const m = /"error"\s*:\s*"([A-Za-z_]+)"/.exec(t) || /"status"\s*:\s*"([A-Z_]+)"/.exec(t) || /"message"\s*:\s*"([^"]{1,80})"/.exec(t);
  if (m) return m[1].slice(0, 80);
  return t.replace(/[{}"\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);   // JSON でない失敗（鍵の形式不備など）は先頭だけ
}

function baseHeaders(extra = {}) {
  return { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra };
}
function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: baseHeaders({ 'Content-Type': 'application/json; charset=utf-8', ...extra }) });
}
function log(obj) { try { console.log(JSON.stringify(obj)); } catch (err) { /* ignore */ } }
