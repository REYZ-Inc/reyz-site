// サーバー間受付（RFC 9421 署名、2者合意版 5章 方式B・T02-07・08）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handle, resetTokenCache } from '../src/index.js';
import { contentDigest, signatureBase, parseSignatureInput, SIG_TAG } from '../src/signed.js';

const MIGRATION = readFileSync(new URL('../migrations/0001_ledger.sql', import.meta.url), 'utf8');
function d1() {
  const db = new DatabaseSync(':memory:'); db.exec(MIGRATION);
  const stmt = (sql, args = []) => ({ sql, args, bind: (...a) => stmt(sql, a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args) });
  return { raw: db, prepare: sql => stmt(sql), batch: async l => { db.exec('BEGIN'); try { const o = l.map(s => db.prepare(s.sql).run(...s.args)); db.exec('COMMIT'); return o; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
}
const NOW = Date.UTC(2026, 11, 13, 0, 0, 0); const T = NOW / 1000;
const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const kpB = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const x = (await crypto.subtle.exportKey('jwk', kp.publicKey)).x;
const xB = (await crypto.subtle.exportKey('jwk', kpB.publicKey)).x;
const tenants = (extra = {}) => JSON.stringify({ 'client-a': { origins: ['https://www.client-a.example'], mail_to: 'info@client-a.example', name: 'クライアントA', server_keys: [{ kid: 'a-2026', x }, { kid: 'a-old', x, revoked: true }] }, 'client-b': { origins: ['https://b.example'], mail_to: 'b@b.example', server_keys: [{ kid: 'b-2026', x: xB }] }, ...extra });
const env = (db, extra = {}) => ({ LEDGER: db, TENANTS: tenants(), CONTACT_RL: { limit: async () => ({ success: true }) }, UNVERIFIED_POLICY: 'accept-flagged', GMAIL_OAUTH_CLIENT_ID: 'c', GMAIL_OAUTH_CLIENT_SECRET: 's', GMAIL_OAUTH_REFRESH_TOKEN: 'rt-sig', TURNSTILE_SECRET_KEY: 't', ALLOWED_ORIGINS: 'https://reyz.inc', MAIL_TO: 'contact@reyz.inc', MAIL_FROM: 'REYZ Inc. <no-reply@reyz.inc>', ...extra });
const sent = [];
const deps = { now: () => NOW, fetch: async (url, init) => { if (url.includes('siteverify')) throw new Error('siteverify must not be called'); if (url.includes('oauth2')) return Response.json({ access_token: 'a', expires_in: 3600 }); if (url.includes('gmail')) { sent.push(Buffer.from(JSON.parse(init.body).raw, 'base64url').toString()); return Response.json({ id: 'g' + sent.length }); } return new Response('x', { status: 500 }); } };
const body = (k, extra = {}) => JSON.stringify({ name: '鈴木工務店', person: '鈴木', email: 'suzuki@example.jp', type: '見積', message: '浴室の改修の見積をお願いします', turnstile: '', website: '', submission_key: k, ...extra });
const URLX = 'https://reyz.inc/api/contact';
async function signed(text, o = {}) {
  const created = o.created ?? T, expires = o.expires ?? created + 120;
  const params = `("@method" "@target-uri" "content-digest");created=${created};expires=${expires};nonce="${o.nonce ?? 'n_' + Math.random().toString(36).slice(2).padEnd(16, 'x')}";keyid="${o.keyid ?? 'a-2026'}";alg="ed25519";tag="${SIG_TAG}"`;
  const digest = await contentDigest(o.signedBody ?? text);
  const base = signatureBase('POST', o.signedUrl ?? URLX, digest, params);
  const sig = Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, (o.key ?? kp).privateKey, new TextEncoder().encode(base))).toString('base64');
  return new Request(o.url ?? URLX, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Digest': o.digest ?? digest, 'Signature-Input': o.input ?? ('sig1=' + params), Signature: `sig1=:${sig}:`, 'CF-Connecting-IP': '198.51.100.7', ...(o.origin ? { Origin: o.origin } : {}) }, body: text });
}

test('正しい署名は、その鍵の企業の台帳と宛先へ受け付ける（Turnstile は呼ばない、REYZ 名の確認メールは送らない）', async () => {
  resetTokenCache(); sent.length = 0; const db = d1();
  const r = await handle(await signed(body('k_sig_00000000000000001')), env(db), deps);
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j)); assert.match(j.receipt, /^R-/);
  assert.deepEqual({ ...db.raw.prepare('SELECT tenant, verified FROM cases').get() }, { tenant: 'client-a', verified: 1 }); assert.equal(j.verified, true);
  assert.equal(sent.length, 1); assert.match(sent[0], /^To: info@client-a\.example/m);
});

test('T02-07・08 ほか: 改ざん・期限・鍵・nonce の再利用・他社の鍵はすべて拒否し、台帳にもメールにも出さない', async () => {
  resetTokenCache(); sent.length = 0; const db = d1();
  const cases = [
    ['本文の改ざん', await signed(body('k_sig_00000000000000002'), { signedBody: body('k_sig_00000000000000002', { message: '元の本文' }) }), 'content-digest'],
    ['本文と digest を両方差し替え', await signed(body('k_sig_00000000000000003'), { signedBody: body('k_sig_00000000000000003', { message: 'x' }), digest: await contentDigest(body('k_sig_00000000000000003')) }), 'bad-signature'],
    ['宛先 URL の変更', await signed(body('k_sig_00000000000000004'), { signedUrl: 'https://reyz.inc/api/other' }), 'bad-signature'],
    ['期限切れ', await signed(body('k_sig_00000000000000005'), { created: T - 400, expires: T - 100 }), 'expired'],
    ['有効期間が長すぎる', await signed(body('k_sig_00000000000000006'), { expires: T + 3600 }), 'expired'],
    ['未来の created', await signed(body('k_sig_00000000000000007'), { created: T + 120 }), 'expired'],
    ['取消済みの鍵', await signed(body('k_sig_00000000000000008'), { keyid: 'a-old' }), 'revoked-key'],
    ['未登録の鍵', await signed(body('k_sig_00000000000000009'), { keyid: 'zz' }), 'unknown-key'],
    ['B社の鍵 ID を A社の秘密鍵で署名', await signed(body('k_sig_00000000000000010'), { keyid: 'b-2026' }), 'bad-signature'],
    ['要素の追加・並べ替え', await signed(body('k_sig_00000000000000011'), { input: 'sig1=("@target-uri" "@method" "content-digest");created=1;expires=2;nonce="aaaaaaaaaaaaaaaa";keyid="a-2026";alg="ed25519";tag="reyz-contact"' }), 'signature-input'],
  ];
  for (const [name, req, code] of cases) {
    const r = await handle(req, env(db), deps);
    assert.equal(r.status, 401, name); assert.deepEqual((await r.json()).codes, [code], name);
  }
  const first = await signed(body('k_sig_00000000000000012'), { nonce: 'replay_nonce_000001' });
  const again = await signed(body('k_sig_00000000000000013'), { nonce: 'replay_nonce_000001' });
  assert.equal((await handle(first, env(db), deps)).status, 200);
  const r2 = await handle(again, env(db), deps);
  assert.equal(r2.status, 401); assert.deepEqual((await r2.json()).codes, ['nonce-reused']);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM cases').get().n, 1); assert.equal(sent.length, 1);
});

test('台帳が無い・停止した企業は受け付けない。署名を省いて Origin だけ偽っても従来の関門で止まる', async () => {
  resetTokenCache(); sent.length = 0;
  assert.equal((await handle(await signed(body('k_sig_00000000000000014')), env(null), deps)).status, 503);
  const db = d1();
  const off = env(db, { TENANTS: tenants({ 'client-a': { origins: [], mail_to: 'info@client-a.example', disabled: true, server_keys: [{ kid: 'a-2026', x }] } }) });
  assert.equal((await handle(await signed(body('k_sig_00000000000000015')), off, deps)).status, 401);
  assert.equal(sent.length, 0);
  assert.equal(parseSignatureInput('sig1=("@method" "@target-uri" "content-digest");created=1;created=2;expires=3;nonce="aaaaaaaaaaaaaaaa";keyid="k";alg="ed25519";tag="reyz-contact"'), null);
});
