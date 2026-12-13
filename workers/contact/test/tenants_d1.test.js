// 利用企業の登録を D1 の表へ（2者合意版 5章「企業数の拡張」）: 環境変数 TENANTS の 5 KB 上限を外す
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handle, resetTokenCache } from '../src/index.js';
import { contentDigest, signatureBase, SIG_TAG } from '../src/signed.js';
import { resetTenantCache, TTL_MS } from '../src/tenants.js';

const M1 = readFileSync(new URL('../migrations/0001_ledger.sql', import.meta.url), 'utf8');
const M2 = readFileSync(new URL('../migrations/0002_tenants.sql', import.meta.url), 'utf8');
function d1(withTenants = true) {
  const db = new DatabaseSync(':memory:'); db.exec(M1); if (withTenants) db.exec(M2);
  const stmt = (sql, args = []) => ({ sql, args, bind: (...a) => stmt(sql, a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args) });
  return { raw: db, prepare: sql => stmt(sql), batch: async l => { db.exec('BEGIN'); try { const o = l.map(s => db.prepare(s.sql).run(...s.args)); db.exec('COMMIT'); return o; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
}
let NOW = Date.UTC(2026, 11, 13, 1, 0, 0);
const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const x = (await crypto.subtle.exportKey('jwk', kp.publicKey)).x;
const env = (db, extra = {}) => ({ LEDGER: db, TENANTS: '{}', CONTACT_RL: { limit: async () => ({ success: true }) }, UNVERIFIED_POLICY: 'accept-flagged', GMAIL_OAUTH_CLIENT_ID: 'c', GMAIL_OAUTH_CLIENT_SECRET: 's', GMAIL_OAUTH_REFRESH_TOKEN: 'rt-tn', TURNSTILE_SECRET_KEY: 't', ALLOWED_ORIGINS: 'https://reyz.inc', MAIL_TO: 'contact@reyz.inc', MAIL_FROM: 'REYZ Inc. <no-reply@reyz.inc>', ...extra });
const sent = [];
const deps = () => ({ now: () => NOW, fetch: async (url, init) => { if (url.includes('oauth2')) return Response.json({ access_token: 'a', expires_in: 3600 }); if (url.includes('gmail')) { sent.push(Buffer.from(JSON.parse(init.body).raw, 'base64url').toString()); return Response.json({ id: 'g' + sent.length }); } if (url.includes('siteverify')) return Response.json({ success: true, hostname: 'www.d1-co.example', action: 'contact' }); return new Response('x', { status: 500 }); } });
const URLX = 'https://reyz.inc/api/contact';
const body = (k, extra = {}) => JSON.stringify({ name: '表の企業', person: '担当', email: 'a@example.jp', type: '見積', message: '表から登録した企業の受付', turnstile: '', website: '', submission_key: k, ...extra });
async function signed(text, keyid = 'd1-2026') {
  const T = Math.floor(NOW / 1000);
  const params = `("@method" "@target-uri" "content-digest");created=${T};expires=${T + 120};nonce="n_${Math.random().toString(36).slice(2).padEnd(16, 'x')}";keyid="${keyid}";alg="ed25519";tag="${SIG_TAG}"`;
  const digest = await contentDigest(text);
  const sig = Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, new TextEncoder().encode(signatureBase('POST', URLX, digest, params)))).toString('base64');
  return new Request(URLX, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Digest': digest, 'Signature-Input': 'sig1=' + params, Signature: `sig1=:${sig}:`, 'CF-Connecting-IP': '198.51.100.9' }, body: text });
}
const put = (db, id, data) => db.raw.prepare('INSERT OR REPLACE INTO tenants (id, data, updated_at) VALUES (?, ?, ?)').run(id, typeof data === 'string' ? data : JSON.stringify(data), NOW);
const CO = { origins: ['https://www.d1-co.example'], mail_to: 'info@d1-co.example', name: '表の企業', server_keys: [{ kid: 'd1-2026', x }] };

test('表だけに登録した企業: 署名受付もブラウザ受付も通り、控えはその企業の宛先へ', async () => {
  resetTenantCache(); resetTokenCache(); sent.length = 0; const db = d1(); put(db, 'd1-co', CO);
  const r = await handle(await signed(body('k_tn_000000000000000001')), env(db), deps());
  assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
  const b = await handle(new Request(URLX, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://www.d1-co.example', 'CF-Connecting-IP': '198.51.100.9' }, body: body('k_tn_000000000000000002', { turnstile: 'tok-d1' }) }), env(db), deps());
  assert.equal(b.status, 200, JSON.stringify(await b.clone().json()));
  assert.equal(sent.length, 2); assert.ok(sent.every(m => /^To: info@d1-co\.example/m.test(m)));
});

test('同じ ID は表が優先: 表で停止すれば環境変数に残っていても拒否（T02-11）、壊れた行もその企業を止める', async () => {
  resetTenantCache(); resetTokenCache(); sent.length = 0; const db = d1();
  put(db, 'd1-co', { ...CO, disabled: true });
  const e = env(db, { TENANTS: JSON.stringify({ 'd1-co': CO }) });
  assert.equal((await handle(await signed(body('k_tn_000000000000000003')), e, deps())).status, 401);
  resetTenantCache(); put(db, 'd1-co', '{壊れた');
  assert.equal((await handle(await signed(body('k_tn_000000000000000004')), e, deps())).status, 401);
  assert.equal(sent.length, 0);
});

test('表の変更は最長 TTL で効く（登録解除・鍵の取消）', async () => {
  resetTenantCache(); resetTokenCache(); sent.length = 0; const db = d1(); put(db, 'd1-co', CO);
  assert.equal((await handle(await signed(body('k_tn_000000000000000005')), env(db), deps())).status, 200);
  put(db, 'd1-co', { ...CO, server_keys: [{ kid: 'd1-2026', x, revoked: true }] });
  NOW += TTL_MS;
  const r = await handle(await signed(body('k_tn_000000000000000006')), env(db), deps());
  assert.equal(r.status, 401); assert.deepEqual((await r.json()).codes, ['revoked-key']);
});

test('表がまだ無い（移行前）なら環境変数だけで従来どおり動く', async () => {
  resetTenantCache(); resetTokenCache(); sent.length = 0; const db = d1(false);
  const r = await handle(await signed(body('k_tn_000000000000000007')), env(db, { TENANTS: JSON.stringify({ 'd1-co': CO }) }), deps());
  assert.equal(r.status, 200);
});

test('企業数の拡張: 2,000 社を表に登録しても正しい企業に決まる（環境変数 5 KB では数十社で尽きる）', async () => {
  resetTenantCache(); resetTokenCache(); sent.length = 0; const db = d1();
  for (let i = 0; i < 2000; i++) put(db, `co-${i}`, { origins: [`https://www.co-${i}.example`], mail_to: `info@co-${i}.example`, server_keys: [{ kid: `co-${i}-k`, x }] });
  assert.ok(JSON.stringify(Object.fromEntries(db.raw.prepare('SELECT id, data FROM tenants').all().map(r => [r.id, JSON.parse(r.data)]))).length > 5 * 1024 * 40);
  const r = await handle(await signed(body('k_tn_000000000000000008'), 'co-1999-k'), env(db), deps());
  assert.equal(r.status, 200);
  assert.equal(db.raw.prepare("SELECT tenant FROM cases WHERE submission_key='k_tn_000000000000000008'").get().tenant, 'co-1999');
  assert.match(sent[0], /^To: info@co-1999\.example/m);
});
