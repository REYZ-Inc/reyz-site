// ネットワーク不要の自己テスト（node --test）。LINE と Claude の API は fetch の差し替えで再現する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle, ready, classify, verifySignature, timingSafeEqual, SECRETS, ACK_TEXT } from '../src/lib.js';

const OWNER = 'U00000000000000000000000000000001';
const OTHER = 'U00000000000000000000000000000002';
const SECRET = 'test-channel-secret';
const env = (extra = {}) => ({
  LINE_CHANNEL_SECRET: SECRET,
  LINE_CHANNEL_ACCESS_TOKEN: 'test-access-token',
  OWNER_USER_ID: OWNER,
  CLAUDE_ROUTINE_ID: 'trig_test',
  CLAUDE_ROUTINE_TOKEN: 'test-routine-token',
  PUSH_TOKEN: 'test-push-token',
  ...extra
});

function fakeFetch(status = 200) {
  const calls = [];
  const f = async (url, init = {}) => { calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null }); return new Response('{}', { status }); };
  f.calls = calls; return f;
}
const deps = (fetch) => ({ fetch, now: () => 1_800_000_000_000 });   // waitUntil なし＝処理を待ってから返す
const silence = () => { const orig = console.log; console.log = () => {}; return () => { console.log = orig; }; };

async function sign(body, secret = SECRET) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}
const textEvent = (userId, text, extra = {}) => ({ type: 'message', replyToken: 'rt-1', timestamp: 1_800_000_000_000, source: { type: 'user', userId }, message: { id: 'm1', type: 'text', text }, deliveryContext: { isRedelivery: false }, ...extra });
async function webhookReq(events, { secret = SECRET, sig } = {}) {
  const body = JSON.stringify({ destination: 'Ubot', events });
  const s = sig === undefined ? await sign(body, secret) : sig;
  return new Request('https://reyz.inc/api/line/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': s }, body });
}

test('health: ready は 6 つの secret がすべてあるときだけ true', async () => {
  const r1 = await handle(new Request('https://reyz.inc/api/line/health'), env(), deps(fakeFetch()));
  assert.deepEqual(await r1.json(), { ok: true, ready: true });
  for (const k of SECRETS) assert.equal(ready(env({ [k]: '' })), false, k);
  const r2 = await handle(new Request('https://reyz.inc/api/line/health', { method: 'POST' }), env(), deps(fakeFetch()));
  assert.equal(r2.status, 405);
});

test('webhook: 署名が正しい HØLY のテキストだけ、受領の返信と Claude の起動を 1 回ずつ行う', async () => {
  const restore = silence();
  const f = fakeFetch();
  const r = await handle(await webhookReq([textEvent(OWNER, 'サイトの進み具合を教えて')]), env(), deps(f));
  restore();
  assert.equal(r.status, 200);
  assert.equal(f.calls.length, 2);
  const reply = f.calls.find((c) => c.url === 'https://api.line.me/v2/bot/message/reply');
  assert.ok(reply);
  assert.equal(reply.body.replyToken, 'rt-1');
  assert.deepEqual(reply.body.messages, [{ type: 'text', text: ACK_TEXT }]);
  assert.equal(reply.init.headers.Authorization, 'Bearer test-access-token');
  const fire = f.calls.find((c) => c.url === 'https://api.anthropic.com/v1/claude_code/routines/trig_test/fire');
  assert.ok(fire);
  assert.equal(fire.init.headers.Authorization, 'Bearer test-routine-token');
  assert.equal(fire.init.headers['anthropic-beta'], 'experimental-cc-routine-2026-04-01');
  assert.match(fire.body.text, /サイトの進み具合を教えて/);
});

test('webhook: 署名が違えば 401 で何もしない', async () => {
  const restore = silence();
  const f = fakeFetch();
  const r1 = await handle(await webhookReq([textEvent(OWNER, 'x')], { secret: 'wrong' }), env(), deps(f));
  const r2 = await handle(await webhookReq([textEvent(OWNER, 'x')], { sig: '' }), env(), deps(f));
  restore();
  assert.equal(r1.status, 401); assert.equal(r2.status, 401);
  assert.equal(f.calls.length, 0);
});

test('webhook: HØLY 以外・テキスト以外・再送・グループは返信も起動もしない', async () => {
  const restore = silence();
  const f = fakeFetch();
  const events = [
    textEvent(OTHER, '答えて'),
    textEvent(OWNER, '再送', { deliveryContext: { isRedelivery: true } }),
    { ...textEvent(OWNER, '画像'), message: { id: 'm2', type: 'image' } },
    { ...textEvent(OWNER, 'グループ'), source: { type: 'group', groupId: 'C1', userId: OWNER } },
    { type: 'follow', source: { type: 'user', userId: OTHER } }
  ];
  const r = await handle(await webhookReq(events), env(), deps(f));
  restore();
  assert.equal(r.status, 200);
  assert.equal(f.calls.length, 0);
});

test('webhook: 未設定なら 503（Fail-Closed）、GET は 405', async () => {
  const f = fakeFetch();
  const restore = silence();
  const r1 = await handle(await webhookReq([textEvent(OWNER, 'x')]), env({ OWNER_USER_ID: '' }), deps(f));
  restore();
  assert.equal(r1.status, 503);
  const r2 = await handle(new Request('https://reyz.inc/api/line/webhook'), env(), deps(f));
  assert.equal(r2.status, 405);
  assert.equal(f.calls.length, 0);
});

test('push: 正しい鍵なら HØLY にだけ送る。鍵違い・空は送らない', async () => {
  const restore = silence();
  const f = fakeFetch();
  const mk = (auth, body) => new Request('https://reyz.inc/api/line/push', { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const ok = await handle(mk('Bearer test-push-token', { text: '完了しました', to: OTHER }), env(), deps(f));
  const bad = await handle(mk('Bearer wrong', { text: 'x' }), env(), deps(f));
  const empty = await handle(mk('Bearer test-push-token', { text: '  ' }), env(), deps(f));
  restore();
  assert.equal(ok.status, 200);
  assert.equal(bad.status, 401);
  assert.equal(empty.status, 400);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://api.line.me/v2/bot/message/push');
  assert.equal(f.calls[0].body.to, OWNER);   // 本文の to は無視し、送り先は HØLY に固定
  assert.deepEqual(f.calls[0].body.messages, [{ type: 'text', text: '完了しました' }]);
});

test('push: LINE が失敗したら 502 を返す', async () => {
  const restore = silence();
  const f = fakeFetch(429);
  const r = await handle(new Request('https://reyz.inc/api/line/push', { method: 'POST', headers: { Authorization: 'Bearer test-push-token' }, body: JSON.stringify({ text: 'x' }) }), env(), deps(f));
  restore();
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { ok: false, status: 429 });
});

test('部品: 署名の検証と比較', async () => {
  const body = '{"events":[]}';
  assert.equal(await verifySignature(body, await sign(body), SECRET), true);
  assert.equal(await verifySignature(body + ' ', await sign(body), SECRET), false);
  assert.equal(await verifySignature(body, '', SECRET), false);
  assert.equal(await timingSafeEqual('a', 'a'), true);
  assert.equal(await timingSafeEqual('a', 'ab'), false);
  assert.equal(classify(null, OWNER).kind, 'invalid');
  assert.equal(classify(textEvent(OWNER, 'x'), OWNER).kind, 'owner_text');
});

test('その他のパスは 404', async () => {
  const r = await handle(new Request('https://reyz.inc/api/line/other'), env(), deps(fakeFetch()));
  assert.equal(r.status, 404);
});
