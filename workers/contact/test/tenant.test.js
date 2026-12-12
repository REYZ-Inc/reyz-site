// 他社サイトの受付（売れる構造 S4）: 登録したサイトだけ受け付け、その企業の台帳・宛先に振り分ける。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handle, resolveTenant, resetTokenCache } from '../src/index.js';

const MIGRATION = readFileSync(new URL('../migrations/0001_ledger.sql', import.meta.url), 'utf8');
function d1() {
  const db = new DatabaseSync(':memory:'); db.exec(MIGRATION);
  const stmt = (sql, args = []) => ({ sql, args, bind: (...a) => stmt(sql, a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args) });
  return { raw: db, prepare: sql => stmt(sql), batch: async l => { db.exec('BEGIN'); try { const o = l.map(s => db.prepare(s.sql).run(...s.args)); db.exec('COMMIT'); return o; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
}
const TENANTS = JSON.stringify({ 'client-a': { origins: ['https://www.client-a.example'], mail_to: '受付 <info@client-a.example>', name: 'クライアントA' }, 'BAD ID': { origins: ['https://bad.example'], mail_to: 'x@bad.example' }, reyz: { origins: ['https://spoof.example'], mail_to: 'x@spoof.example' } });
const env = (db, extra = {}) => ({ LEDGER: db, TENANTS, CONTACT_RL: { limit: async () => ({ success: true }) }, UNVERIFIED_POLICY: 'accept-flagged', GMAIL_OAUTH_CLIENT_ID: 'c', GMAIL_OAUTH_CLIENT_SECRET: 's', GMAIL_OAUTH_REFRESH_TOKEN: 'rt-tenant', TURNSTILE_SECRET_KEY: 't', ALLOWED_ORIGINS: 'https://reyz.inc', MAIL_TO: 'contact@reyz.inc', MAIL_FROM: 'REYZ Inc. <no-reply@reyz.inc>', ...extra });
const sent = []; let verifyHost = 'www.client-a.example';
const deps = { now: () => Date.UTC(2026, 11, 13), fetch: async (url, init) => { if (url.includes('siteverify')) return Response.json({ success: true, hostname: verifyHost }); if (url.includes('oauth2')) return Response.json({ access_token: 'a', expires_in: 3600 }); if (url.includes('gmail')) { sent.push(Buffer.from(JSON.parse(init.body).raw, 'base64url').toString()); return Response.json({ id: 'g' + sent.length }); } return new Response('x', { status: 500 }); } };
const req = (origin, body, method = 'POST') => new Request('https://reyz.inc/api/contact', { method, headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '203.0.113.5' }, body: method === 'POST' ? JSON.stringify(body) : undefined });
const form = (k, extra = {}) => ({ name: '鈴木', person: '', email: 'suzuki@example.jp', type: '見積', message: '動画の見積をお願いします', turnstile: '', website: '', submission_key: k, ...extra });

test('登録した企業だけ解決する（ID の形式違い・自社 ID の乗っ取り・未登録は null）', () => {
  const e = env(null);
  assert.equal(resolveTenant(e, 'https://reyz.inc').id, 'reyz');
  assert.deepEqual(resolveTenant(e, 'https://www.client-a.example'), { id: 'client-a', mailTo: '受付 <info@client-a.example>', name: 'クライアントA', external: true });
  assert.equal(resolveTenant(e, 'https://bad.example'), null);
  assert.equal(resolveTenant(e, 'https://spoof.example'), null);
  assert.equal(resolveTenant(e, 'https://evil.example'), null);
  assert.equal(resolveTenant({ ...e, TENANTS: '{broken' }, 'https://www.client-a.example'), null);
});

test('他社サイトの受付はその企業の台帳と宛先へ。REYZ 名の確認メールは送らず、CORS はそのサイトにだけ許す', async () => {
  resetTokenCache(); sent.length = 0; const db = d1();
  verifyHost = 'www.client-a.example';
  const res = await handle(req('https://www.client-a.example', form('k_cliA_0000000000000001', { turnstile: 'tok' })), env(db), deps);
  const j = await res.json();
  assert.equal(res.status, 200); assert.match(j.receipt, /^R-/); assert.equal(j.verified, true);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://www.client-a.example');
  assert.equal(db.raw.prepare('SELECT tenant FROM cases').get().tenant, 'client-a');
  assert.equal(sent.length, 1);   // 控えだけ
  assert.match(sent[0], /^To: .*info@client-a\.example/m);
  assert.ok(sent[0].includes('=?UTF-8?B?') || sent[0].includes('クライアントA'));
});

test('自社の受付は従来どおり（CORS ヘッダなし、tenant=reyz）', async () => {
  resetTokenCache(); sent.length = 0; const db = d1();
  const res = await handle(req('https://reyz.inc', form('k_reyz_0000000000000001')), env(db), deps);
  assert.equal(res.status, 200); assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(db.raw.prepare('SELECT tenant FROM cases').get().tenant, 'reyz');
  assert.match(sent[0], /^To: contact@reyz\.inc/m);
});

test('未登録サイトは 403（台帳にも残さず、メールも送らない）、事前確認は登録サイトだけ許可', async () => {
  resetTokenCache(); sent.length = 0; const db = d1();
  assert.equal((await handle(req('https://evil.example', form('k_evil_0000000000000001')), env(db), deps)).status, 403);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM cases').get().n, 0); assert.equal(sent.length, 0);
  const pre = await handle(req('https://www.client-a.example', null, 'OPTIONS'), env(db), deps);
  assert.equal(pre.status, 204); assert.equal(pre.headers.get('Access-Control-Allow-Origin'), 'https://www.client-a.example');
  const bad = await handle(req('https://evil.example', null, 'OPTIONS'), env(db), deps);
  assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null);
});
