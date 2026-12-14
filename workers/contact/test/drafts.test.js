// 段階2a AI 下書き（src/drafts.js と担当画面の /ai 経路）の自己テスト。AI は偽の応答（deps.ai）。本番の AI は使わない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleDesk, resetCertCache } from '../src/desk.js';
import { recordCase } from '../src/ledger.js';
import { makeDraft, decideDraft, reportSerious, resume, stopOf, aiStatus } from '../src/drafts.js';

const SQL = ['0001_ledger.sql', '0003_ai_drafts.sql'].map(f => readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8')).join('\n');
function d1() {
  const db = new DatabaseSync(':memory:'); db.exec(SQL);
  const stmt = (sql, args = []) => ({ sql, args, bind: (...a) => stmt(sql, a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args) });
  return { raw: db, prepare: sql => stmt(sql), batch: async l => { db.exec('BEGIN'); try { const o = l.map(s => db.prepare(s.sql).run(...s.args)); db.exec('COMMIT'); return o; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
}
const NOW = Date.UTC(2026, 11, 14, 0, 0, 0);
let seen = [];
const fakeAI = async input => { seen.push(input); return { model: 'fake-1', guide_id: 'G1', draft: 'お問い合わせありがとうございます。料金表をご案内します。', reasons: '料金の質問のため案内文 G1' }; };
const deps = { now: () => NOW, ai: fakeAI };
const envOn = { AI_DRAFTS: 'on', AI_RESUMERS: JSON.stringify({ reyz: ['kenrisha@reyz.inc'], '*': ['ceo@reyz.inc'] }) };
const form = (k, extra = {}) => ({ name: '山田 太郎', person: '', email: 'taro@example.co.jp', type: '料金', message: '山田太郎です。電話 03-1234-5678、東京都港区1-2-3 に住んでいます。料金を教えてください。', submission_key: k, ...extra });
async function setup() {
  const db = d1();
  const a = await recordCase(db, form('k_reyz_00000000000000'), { now: NOW, verified: true, honeypot: false, tenant: 'reyz' });
  const b = await recordCase(db, form('k_clia_00000000000000'), { now: NOW, verified: true, honeypot: false, tenant: 'client-a' });
  db.raw.prepare("INSERT INTO guides (id, tenant, title, body, approved_by, approved_at) VALUES ('G1','reyz','料金','料金表は…','kenrisha@reyz.inc',?)").run(NOW);
  db.raw.prepare("INSERT INTO guides (id, tenant, title, body, approved_by, approved_at, revoked_at) VALUES ('G0','reyz','古い','取消済み','kenrisha@reyz.inc',?,?)").run(NOW, NOW);
  const row = id => db.raw.prepare('SELECT * FROM cases WHERE id = ?').get(id);
  return { db, a: row(a.receipt), b: row(b.receipt) };
}

test('AI_DRAFTS が無い・AI の接続が無い時は作らない（本番の既定は off）', async () => {
  const { db, a } = await setup();
  assert.equal((await makeDraft(db, {}, deps, a, 't@reyz.inc')).error, 'ai_off');
  assert.equal((await makeDraft(db, envOn, { now: () => NOW }, a, 't@reyz.inc')).error, 'ai_off');
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM ai_drafts').get().n, 0);
});

test('AI に渡す本文は置き換え済み・取消した案内文は渡さない・下書きと記録を残す', async () => {
  const { db, a } = await setup(); seen = [];
  const r = await makeDraft(db, envOn, deps, a, 't@reyz.inc');
  assert.equal(r.ok, true); assert.equal(r.draft.guide_id, 'G1');
  const msg = seen[0].message;
  for (const leak of ['山田', '太郎', '03-1234-5678', '港区']) assert.ok(!msg.includes(leak), '漏れ: ' + leak);
  assert.deepEqual(seen[0].guides.map(g => g.id), ['G1']);
  assert.equal(seen[0].email, undefined);   // 連絡先の欄そのものを渡さない
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM case_events WHERE kind = 'ai_draft'").get().n, 1);
});

test('存在しない案内文の ID を AI が返しても採らない', async () => {
  const { db, a } = await setup();
  const r = await makeDraft(db, envOn, { now: () => NOW, ai: async () => ({ model: 'x', guide_id: 'NOPE', draft: '下書き' }) }, a, 't@reyz.inc');
  assert.equal(r.draft.guide_id, null);
});

test('採否は1回だけ記録（2回目は stale）、不正な値は拒否', async () => {
  const { db, a } = await setup(); const d = (await makeDraft(db, envOn, deps, a, 't@reyz.inc')).draft;
  assert.equal((await decideDraft(db, deps, a, d.id, 't@reyz.inc', 'sent', 0)).error, 'outcome');
  assert.equal((await decideDraft(db, deps, a, d.id, 't@reyz.inc', 'edited', 12)).ok, true);
  assert.equal((await decideDraft(db, deps, a, d.id, 't@reyz.inc', 'used', 0)).error, 'stale');
  assert.equal(db.raw.prepare('SELECT edited_chars FROM ai_drafts WHERE id = ?').get(d.id).edited_chars, 12);
});

test('重大な誤りの報告1件でその企業だけ即時停止、他社は止まらない', async () => {
  const { db, a, b } = await setup();
  assert.equal((await reportSerious(db, deps, a, 't@reyz.inc', { reason: '料金を誤って案内した' })).scope, 'reyz');
  assert.equal((await makeDraft(db, envOn, deps, a, 't@reyz.inc')).error, 'ai_stopped');
  assert.equal((await makeDraft(db, envOn, deps, b, 's@client.example')).ok, true);
  const st = await aiStatus(db, envOn, deps, ['reyz', 'client-a']);
  assert.equal(st.reyz.state, 'stopped'); assert.equal(st['client-a'].state, 'on');
  assert.equal((await reportSerious(db, deps, a, 't@reyz.inc', { reason: '  ' })).error, 'reason');
});

test('全企業の停止（原因不明・共通基盤）は他社も止める', async () => {
  const { db, a, b } = await setup();
  await reportSerious(db, deps, a, 't@reyz.inc', { reason: '原因が分からない誤り', all: true });
  assert.equal((await makeDraft(db, envOn, deps, b, 's@client.example')).error, 'ai_stopped');
});

test('再開は承認者だけ・原因/是正/反証試験/証拠の4つがそろった時だけ。全企業の再開は CEO だけ', async () => {
  const { db, a } = await setup();
  await reportSerious(db, deps, a, 't@reyz.inc', { reason: '誤り' });
  const ev = { cause: '案内文 G1 の金額が古かった', fix: '案内文を版2に更新した', test: '同じ質問で旧金額が出ないことを確認', evidence: 'case_events と試験記録のリンク' };
  assert.equal((await resume(db, envOn, deps, 't@reyz.inc', { scope: 'reyz', ...ev })).error, 'not_authorized');
  assert.equal((await resume(db, envOn, deps, 'kenrisha@reyz.inc', { scope: 'reyz', ...ev, test: '短い' })).error, 'missing_test');
  assert.equal((await resume(db, envOn, deps, 'kenrisha@reyz.inc', { scope: 'reyz', ...ev })).ok, true);
  assert.equal(await stopOf(db, 'reyz'), null);
  await reportSerious(db, deps, a, 't@reyz.inc', { reason: '共通の誤り', all: true });
  assert.equal((await resume(db, envOn, deps, 'kenrisha@reyz.inc', { scope: '*', ...ev })).error, 'not_authorized');
  assert.equal((await resume(db, envOn, deps, 'ceo@reyz.inc', { scope: '*', ...ev })).ok, true);
});

// 担当画面の経路（他社の受付・CSRF・機能オフ）
const TEAM = 'https://reyz-inc.cloudflareaccess.com', AUD = 'aud-desk-test';
const b64u = x => Buffer.from(x).toString('base64url');
const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'RS256' };
async function jwt(email = 'tanto@reyz.inc') {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })), p = b64u(JSON.stringify({ iss: TEAM, aud: [AUD], email, exp: NOW / 1000 + 600 }));
  return h + '.' + p + '.' + b64u(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(h + '.' + p))));
}
const ddeps = { ...deps, fetch: async url => url === TEAM + '/cdn-cgi/access/certs' ? Response.json({ keys: [jwk] }) : new Response('x', { status: 404 }) };
const denv = (db, extra = {}) => ({ LEDGER: db, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, DESK_MEMBERS: JSON.stringify({ 'tanto@reyz.inc': ['reyz'] }), ...envOn, ...extra });
const req = async (path, body, h = {}) => new Request('https://reyz.inc/api/desk' + path, body ? { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': await jwt(), 'Content-Type': 'application/json', 'X-Desk': '1', Origin: 'https://reyz.inc', ...h }, body: JSON.stringify(body) } : { headers: { 'Cf-Access-Jwt-Assertion': await jwt() } });

test('担当画面: 下書きを作る→一覧→報告で停止→状態に出る。他社の受付は 404、CSRF は 403', async () => {
  resetCertCache(); const { db, a, b } = await setup();
  assert.equal((await handleDesk(await req('/cases/' + a.id + '/ai', { op: 'draft' }), denv(db), ddeps)).status, 200);
  const l = await (await handleDesk(await req('/cases/' + a.id + '/ai'), denv(db), ddeps)).json();
  assert.equal(l.drafts.length, 1);
  assert.equal((await handleDesk(await req('/cases/' + b.id + '/ai', { op: 'draft' }), denv(db), ddeps)).status, 404);
  assert.equal((await handleDesk(await req('/cases/' + a.id + '/ai', { op: 'draft' }, { Origin: 'https://evil.example' }), denv(db), ddeps)).status, 403);
  assert.equal((await handleDesk(await req('/cases/' + a.id + '/ai', { op: 'report', reason: '誤った約束をした' }), denv(db), ddeps)).status, 200);
  const st = await (await handleDesk(await req('/ai-status'), denv(db), ddeps)).json();
  assert.equal(st.status.reyz.state, 'stopped');
  assert.equal((await handleDesk(await req('/cases/' + a.id + '/ai', { op: 'draft' }), denv(db), ddeps)).status, 409);
});

test('担当画面: 機能オフ（AI_DRAFTS なし）は 409 ai_off、状態は off', async () => {
  resetCertCache(); const { db, a } = await setup();
  const r = await handleDesk(await req('/cases/' + a.id + '/ai', { op: 'draft' }), denv(db, { AI_DRAFTS: '' }), ddeps);
  assert.equal(r.status, 409); assert.equal((await r.json()).error, 'ai_off');
  assert.equal((await (await handleDesk(await req('/ai-status'), denv(db, { AI_DRAFTS: '' }), ddeps)).json()).status.reyz.state, 'off');
});

test('機能オフの間は AI の表を読まない（表が未作成の D1 でも担当画面が壊れない）', async () => {
  resetCertCache();
  const raw = new DatabaseSync(':memory:'); raw.exec(readFileSync(new URL('../migrations/0001_ledger.sql', import.meta.url), 'utf8'));
  const stmt = (sql, args = []) => ({ sql, args, bind: (...a) => stmt(sql, a), first: async () => raw.prepare(sql).get(...args) ?? null, all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => raw.prepare(sql).run(...args) });
  const db = { raw, prepare: sql => stmt(sql), batch: async l => l.map(s => raw.prepare(s.sql).run(...s.args)) };
  const a = await recordCase(db, form('k_reyz_11111111111111'), { now: NOW, verified: true, honeypot: false, tenant: 'reyz' });
  const off = denv(db, { AI_DRAFTS: '' });
  assert.equal((await (await handleDesk(await req('/ai-status'), off, ddeps)).json()).status.reyz.state, 'off');
  assert.deepEqual((await (await handleDesk(await req('/cases/' + a.receipt + '/ai'), off, ddeps)).json()).drafts, []);
});

test('案内文・本文に無い URL・電話・金額・期日は「要確認」として根拠欄の先頭に出す', async () => {
  const { db, a } = await setup();
  db.raw.prepare("INSERT INTO guides (id, tenant, title, body, approved_by, approved_at) VALUES ('G2','reyz','料金2','月額 4,980円 です。詳しくは https://reyz.inc/price をご覧ください。','kenrisha@reyz.inc',?)").run(NOW);
  const ai = async () => ({ model: 'x', guide_id: 'G2', draft: '月額4980円です（https://reyz.inc/price）。初月は 50% 引きで、3営業日以内に 0120-111-222 からお電話します。', reasons: 'G2' });
  const r = await makeDraft(db, envOn, { now: () => NOW, ai }, a, 't@reyz.inc');
  assert.equal(r.ok, true);
  assert.deepEqual(r.draft.flags, ['0120-111-222', '50%', '3営業日以内']);   // 案内文にある金額・URL は印を付けない
  assert.ok(r.draft.reasons.startsWith('要確認（案内文・本文に無い語）: 0120-111-222、50%、3営業日以内'));
  const saved = db.raw.prepare('SELECT reasons FROM ai_drafts WHERE id = ?').get(r.draft.id).reasons;
  assert.ok(saved.startsWith('要確認'));
});

test('案内文に合う語だけの下書きには印を付けない', async () => {
  const { db, a } = await setup();
  const r = await makeDraft(db, envOn, deps, a, 't@reyz.inc');
  assert.deepEqual(r.draft.flags, []); assert.ok(!r.draft.reasons.startsWith('要確認'));
});
