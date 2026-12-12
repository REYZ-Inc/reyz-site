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
const sent = []; let verifyHost = 'www.client-a.example'; let verifyAction = 'contact'; let verifyDown = false;
const deps = { now: () => Date.UTC(2026, 11, 13), fetch: async (url, init) => { if (url.includes('siteverify')) { if (verifyDown) throw new Error('timeout'); return Response.json({ success: true, hostname: verifyHost, action: verifyAction }); } if (url.includes('oauth2')) return Response.json({ access_token: 'a', expires_in: 3600 }); if (url.includes('gmail')) { sent.push(Buffer.from(JSON.parse(init.body).raw, 'base64url').toString()); return Response.json({ id: 'g' + sent.length }); } return new Response('x', { status: 500 }); } };
const req = (origin, body, method = 'POST') => new Request('https://reyz.inc/api/contact', { method, headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '203.0.113.5' }, body: method === 'POST' ? JSON.stringify(body) : undefined });
const form = (k, extra = {}) => ({ name: '鈴木', person: '', email: 'suzuki@example.jp', type: '見積', message: '動画の見積をお願いします', turnstile: '', website: '', submission_key: k, ...extra });

test('登録した企業だけ解決する（ID の形式違い・自社 ID の乗っ取り・未登録は null）', () => {
  const e = env(null);
  assert.equal(resolveTenant(e, 'https://reyz.inc').id, 'reyz');
  assert.deepEqual(resolveTenant(e, 'https://www.client-a.example'), { id: 'client-a', mailTo: '受付 <info@client-a.example>', name: 'クライアントA', external: true, origins: ['https://www.client-a.example'], secretEnv: '', action: 'contact' });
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

// T02: Origin はブラウザ外から偽れる。他社サイトの受付は Turnstile の検証（そのサイトで解かれたこと）を必須にする
test('他社サイト: Turnstile なし・自社サイトで解いたトークン・ホスト名なしは拒否し、台帳にもメールにも出さない', async () => {
  resetTokenCache(); sent.length = 0; const db = d1();
  const r1 = await handle(req('https://www.client-a.example', form('k_t02a_0000000000000001')), env(db), deps);
  assert.equal(r1.status, 403); assert.equal((await r1.json()).error, 'turnstile');
  verifyHost = 'reyz.inc';   // 自社サイトで解いたトークンを、偽の Origin で他社の受付に流す
  const r2 = await handle(req('https://www.client-a.example', form('k_t02b_0000000000000001', { turnstile: 'tok' })), env(db), deps);
  assert.equal(r2.status, 403); assert.deepEqual((await r2.json()).codes, ['hostname-mismatch']);
  // CI 用のホスト名上書き（TURNSTILE_HOSTNAMES）は他社サイトには効かない
  const r2b = await handle(req('https://www.client-a.example', form('k_t02f_0000000000000001', { turnstile: 'tok' })), env(db, { TURNSTILE_HOSTNAMES: 'reyz.inc' }), deps);
  assert.equal(r2b.status, 403); assert.deepEqual((await r2b.json()).codes, ['hostname-mismatch']);
  verifyHost = undefined;    // siteverify がホスト名を返さない
  const r3 = await handle(req('https://www.client-a.example', form('k_t02c_0000000000000001', { turnstile: 'tok' })), env(db, { TURNSTILE_HOSTNAMES: 'www.client-a.example' }), deps);
  assert.equal(r3.status, 403); assert.deepEqual((await r3.json()).codes, ['hostname-missing']);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM cases').get().n, 0); assert.equal(sent.length, 0);
  verifyHost = 'www.client-a.example';
});

test('他社サイト: 企業ごとの秘密鍵（secret_env）を使う。指定した鍵が無ければ 503 で受け付けない', async () => {
  resetTokenCache(); sent.length = 0; const db = d1(); const used = [];
  const T = JSON.stringify({ 'client-b': { origins: ['https://b.example', 'http://plain.example'], mail_to: 'b@b.example', secret_env: 'TURNSTILE_SECRET_CLIENT_B' } });
  const d = { ...deps, fetch: async (url, init) => { if (url.includes('siteverify')) used.push(new URLSearchParams(init.body).get('secret')); return deps.fetch(url, init); } };
  verifyHost = 'b.example';
  assert.equal((await handle(req('https://b.example', form('k_t02d_0000000000000001', { turnstile: 'tok' })), env(db, { TENANTS: T }), d)).status, 503);
  const ok = await handle(req('https://b.example', form('k_t02e_0000000000000001', { turnstile: 'tok' })), env(db, { TENANTS: T, TURNSTILE_SECRET_CLIENT_B: 'sb' }), d);
  assert.equal(ok.status, 200); assert.deepEqual(used, ['sb']);
  assert.equal(resolveTenant(env(null, { TENANTS: T }), 'http://plain.example'), null);   // https 以外は登録しても使わない
  verifyHost = 'www.client-a.example';
});

// F04: Turnstile の再利用検知は即時でない（公式: eventually consistent）。同じ検証済みトークンの 2 件目は台帳で原子的に拒む
test('同じトークンでの別の受付は、並行でも 1 件しか確定しない（自社・他社とも）', async () => {
  for (const origin of ['https://reyz.inc', 'https://www.client-a.example']) {
    resetTokenCache(); sent.length = 0; const db = d1();
    verifyHost = origin === 'https://reyz.inc' ? 'reyz.inc' : 'www.client-a.example';
    const e = env(db, origin === 'https://reyz.inc' ? { TURNSTILE_HOSTNAMES: 'reyz.inc' } : {});
    const rs = await Promise.all([1, 2, 3].map(i => handle(req(origin, form('k_t02r_00000000000000' + i + '0', { turnstile: 'same-token', message: '本文' + i })), e, deps)));
    const st = rs.map(r => r.status).sort();
    assert.deepEqual(st, [200, 403, 403], origin);
    assert.equal(db.raw.prepare('SELECT count(*) n FROM cases').get().n, 1);
    const bodies = await Promise.all(rs.filter(r => r.status === 403).map(r => r.json()));
    for (const b of bodies) assert.deepEqual(b.codes, ['token-reused']);
  }
  verifyHost = 'www.client-a.example';
});

test('他社サイトは台帳がなければ受け付けない（503）', async () => {
  resetTokenCache(); sent.length = 0;
  const r = await handle(req('https://www.client-a.example', form('k_t02n_0000000000000001', { turnstile: 'tok' })), env(null), deps);
  assert.equal(r.status, 503); assert.equal(sent.length, 0);
});

test('他社サイトは台帳の確定に失敗したら受け付けない（503、メールも送らない）。自社は従来どおり受け付ける', async () => {
  resetTokenCache(); sent.length = 0; const db = d1();
  const broken = { ...db, batch: async () => { throw new Error('D1_ERROR: storage unavailable'); } };
  verifyHost = 'www.client-a.example';
  const r = await handle(req('https://www.client-a.example', form('k_t02x_0000000000000001', { turnstile: 'tok' })), env(broken), deps);
  assert.equal(r.status, 503); assert.equal((await r.json()).error, 'ledger'); assert.equal(sent.length, 0);
  const own = await handle(req('https://reyz.inc', form('k_t02y_0000000000000001')), env(broken), deps);
  assert.equal(own.status, 200); assert.equal(sent.length, 1);
});

// 合意版5章 T02-06・09・11 と action 照合
test('他社サイト: action 不一致・siteverify 停止・登録解除は受け付けない。同じ送信キーで本文が違えば 409', async () => {
  resetTokenCache(); sent.length = 0; const db = d1(); verifyHost = 'www.client-a.example';
  verifyAction = 'newsletter';   // 同じサイトの別用途ウィジェットのトークン
  const a = await handle(req('https://www.client-a.example', form('k_t02z_0000000000000001', { turnstile: 'tok-a' })), env(db), deps);
  assert.equal(a.status, 403); assert.deepEqual((await a.json()).codes, ['action-mismatch']);
  verifyAction = 'contact'; verifyDown = true;   // T02-09
  const b = await handle(req('https://www.client-a.example', form('k_t02z_0000000000000002', { turnstile: 'tok-b' })), env(db), deps);
  assert.equal(b.status, 403); assert.deepEqual((await b.json()).codes, ['siteverify-unreachable']);
  verifyDown = false;
  const T = JSON.stringify({ 'client-a': { origins: ['https://www.client-a.example'], mail_to: 'info@client-a.example', disabled: true } });   // T02-11
  const c = await handle(req('https://www.client-a.example', form('k_t02z_0000000000000003', { turnstile: 'tok-c' })), env(db, { TENANTS: T }), deps);
  assert.equal(c.status, 403);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM cases').get().n, 0); assert.equal(sent.length, 0);
  const ok = await handle(req('https://www.client-a.example', form('k_t02z_0000000000000004', { turnstile: 'tok-d' })), env(db), deps);   // T02-06
  assert.equal(ok.status, 200);
  const dup = await handle(req('https://www.client-a.example', form('k_t02z_0000000000000004', { turnstile: 'tok-e', message: '別の本文' })), env(db), deps);
  assert.equal(dup.status, 409);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM cases').get().n, 1); assert.equal(sent.length, 1);
  const T2 = JSON.stringify({ 'client-a': { origins: ['https://www.client-a.example'], mail_to: 'info@client-a.example', action: 'quote' } });
  verifyAction = 'quote';
  assert.equal((await handle(req('https://www.client-a.example', form('k_t02z_0000000000000005', { turnstile: 'tok-f' })), env(db, { TENANTS: T2 }), deps)).status, 200);
  verifyAction = 'contact';
});

// T02-10: 台帳確定の後に控えの送信が失敗した受付は、同じ送信キーの再到着で 1 回だけ送り直す（トークンは再検証しない）
test('他社サイト: 控えの送信失敗のあと再到着すると、初回の検証結果を引き継いで 1 回だけ送る。別企業の送信キーは使えない', async () => {
  resetTokenCache(); sent.length = 0; const db = d1(); verifyHost = 'www.client-a.example';
  let gmailDown = true; let verifies = 0;
  const d = { ...deps, fetch: async (url, init) => {
    if (url.includes('siteverify')) { verifies++; if (verifies > 1) return Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] }); }
    if (url.includes('gmail') && gmailDown) return new Response('down', { status: 503 });
    return deps.fetch(url, init);
  } };
  const f = form('k_t10a_0000000000000001', { turnstile: 'tok-once' });
  const r1 = await handle(req('https://www.client-a.example', f), env(db), d);
  assert.equal(r1.status, 502);
  assert.equal(db.raw.prepare('SELECT mail_copy FROM cases').get().mail_copy, 'failed');
  gmailDown = false;
  const r2 = await handle(req('https://www.client-a.example', f), env(db), d);
  const j2 = await r2.json();
  assert.equal(r2.status, 200, JSON.stringify(j2)); assert.equal(j2.duplicate, true); assert.equal(j2.verified, true);
  assert.equal(verifies, 1);   // 再到着ではトークンを再検証しない
  const r3 = await handle(req('https://www.client-a.example', f), env(db), d);
  assert.equal(r3.status, 200); assert.equal(sent.length, 1);   // 3 回目は送らない
  assert.equal(db.raw.prepare('SELECT count(*) n FROM cases').get().n, 1);
  // 同じ送信キー・同じ内容を自社サイトから送っても、別企業の受付としては扱わない
  const r4 = await handle(req('https://reyz.inc', f), env(db), d);
  assert.equal(r4.status, 409); assert.equal(sent.length, 1);
});

test('再到着は初回の「未検証」も引き継ぐ（未検証の受付を再送で検証済みに変えない、確認メールも送らない）', async () => {
  resetTokenCache(); sent.length = 0; const db = d1(); let gmailDown = true;
  const d = { ...deps, fetch: async (url, init) => (url.includes('gmail') && gmailDown) ? new Response('down', { status: 503 }) : deps.fetch(url, init) };
  const f = form('k_t10b_0000000000000001');
  assert.equal((await handle(req('https://reyz.inc', f), env(db), d)).status, 502);
  gmailDown = false;
  const r = await handle(req('https://reyz.inc', f), env(db), d); const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.verified, false); assert.equal(sent.length, 1);
});
