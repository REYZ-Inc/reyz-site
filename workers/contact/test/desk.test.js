// 担当画面（段階1d）の自己テスト。Access の JWT は試験用の RSA 鍵で本物と同じ形（RS256・kid・iss・aud・exp）に作る。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import { handleDesk, resetCertCache } from '../src/desk.js';
import { recordCase, purgeExpired, RETENTION_DAYS } from '../src/ledger.js';

const MIGRATION = readFileSync(new URL('../migrations/0001_ledger.sql', import.meta.url), 'utf8');
export function d1() {
  const db = new DatabaseSync(':memory:'); db.exec(MIGRATION);
  const stmt = (sql, args = []) => ({ sql, args, bind: (...a) => stmt(sql, a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args) });
  return { raw: db, prepare: sql => stmt(sql), batch: async l => { db.exec('BEGIN'); try { const o = l.map(s => db.prepare(s.sql).run(...s.args)); db.exec('COMMIT'); return o; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
}
const TEAM = 'https://reyz.cloudflareaccess.com', AUD = 'aud-desk-test';
const b64u = b => Buffer.from(b).toString('base64url');
const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'RS256' };
const NOW = Date.UTC(2026, 11, 13, 0, 0, 0);
async function jwt(claims = {}, { key = kp.privateKey, kid = 'k1' } = {}) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
  const p = b64u(JSON.stringify({ iss: TEAM, aud: [AUD], email: 'tanto@reyz.inc', exp: NOW / 1000 + 600, iat: NOW / 1000, ...claims }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(h + '.' + p));
  return h + '.' + p + '.' + b64u(new Uint8Array(sig));
}
const deps = { now: () => NOW, fetch: async url => url === TEAM + '/cdn-cgi/access/certs' ? Response.json({ keys: [jwk] }) : new Response('x', { status: 404 }) };
const env = (db, extra = {}) => ({ LEDGER: db, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, DESK_MEMBERS: JSON.stringify({ 'tanto@reyz.inc': ['reyz'], 'staff@client.example': ['client-a'] }), ...extra });
const get = async (path, token) => new Request('https://reyz.inc/api/desk' + path, { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} });
const post = async (path, token, body, h = {}) => new Request('https://reyz.inc/api/desk' + path, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json', 'X-Desk': '1', Origin: 'https://reyz.inc', ...h }, body: JSON.stringify(body) });
const form = k => ({ name: '山田', person: '', email: 'taro@example.co.jp', type: '相談', message: '<img src=x onerror=alert(1)> 本文', submission_key: k });
async function seed(db) {
  const a = await recordCase(db, form('k_reyz_00000000000000'), { now: NOW, verified: true, honeypot: false, tenant: 'reyz' });
  const b = await recordCase(db, form('k_clia_00000000000000'), { now: NOW, verified: true, honeypot: false, tenant: 'client-a' });
  return { a: a.receipt, b: b.receipt };
}

test('設定が無ければ 503 で閉じる（開いたままにしない）', async () => {
  const r = await handleDesk(await get('', await jwt()), { LEDGER: d1() }, deps);
  assert.equal(r.status, 503);
});

test('JWT が無い・aud 違い・期限切れ・別の鍵の署名・iss 違いは 401', async () => {
  const db = d1();
  for (const t of [undefined, await jwt({ aud: ['other'] }), await jwt({ exp: NOW / 1000 - 1 }), await jwt({}, { key: other.privateKey }), await jwt({ iss: 'https://evil.cloudflareaccess.com' }), await jwt({}, { kid: 'nope' })]) {
    resetCertCache(); const r = await handleDesk(await get('/cases', t), env(db), deps);
    assert.equal(r.status, 401);
  }
});

test('登録されていない担当者は 403', async () => {
  resetCertCache(); const r = await handleDesk(await get('/cases', await jwt({ email: 'someone@gmail.com' })), env(d1()), deps);
  assert.equal(r.status, 403);
});

test('一覧と詳細は所属企業の受付だけ（他社の受付は 404 で存在も明かさない）', async () => {
  resetCertCache(); const db = d1(); const ids = await seed(db); const t = await jwt();
  const l = await (await handleDesk(await get('/cases', t), env(db), deps)).json();
  assert.deepEqual(l.cases.map(c => c.id), [ids.a]); assert.equal(l.cases[0].email, undefined);   // 一覧に連絡先は出さない
  assert.equal((await handleDesk(await get('/cases/' + ids.b, t), env(db), deps)).status, 404);
  const tc = await jwt({ email: 'staff@client.example' });
  const lc = await (await handleDesk(await get('/cases', tc), env(db), deps)).json();
  assert.deepEqual(lc.cases.map(c => c.id), [ids.b]);
  const d = await (await handleDesk(await get('/cases/' + ids.a, t), env(db), deps)).json();
  assert.equal(d.case.email, 'taro@example.co.jp'); assert.deepEqual(d.events.map(e => e.kind), ['received']);
});

test('担当・返信・解決は担当者のメール付きで記録し、同時操作の後の人は 409（記録も増えない）', async () => {
  resetCertCache(); const db = d1(); const { a } = await seed(db); const t = await jwt();
  assert.equal((await handleDesk(await post('/cases/' + a, t, { action: 'assign', expect: 'new' }), env(db), deps)).status, 200);
  const stale = await handleDesk(await post('/cases/' + a, t, { action: 'assign', expect: 'new' }), env(db), deps);
  assert.equal(stale.status, 409);
  await handleDesk(await post('/cases/' + a, t, { action: 'reply', expect: 'assigned', note: '電話で返答' }), env(db), deps);
  await handleDesk(await post('/cases/' + a, t, { action: 'resolve', expect: 'replied' }), env(db), deps);
  const row = db.raw.prepare('SELECT status, assignee, resolved_at FROM cases WHERE id=?').get(a);
  assert.equal(row.status, 'resolved'); assert.equal(row.assignee, 'tanto@reyz.inc'); assert.equal(row.resolved_at, NOW);
  const ev = db.raw.prepare('SELECT actor, kind, detail FROM case_events WHERE case_id=? ORDER BY rowid').all(a);
  assert.deepEqual(ev.map(e => e.kind), ['received', 'assigned', 'replied', 'resolved']);
  assert.equal(ev[2].actor, 'tanto@reyz.inc'); assert.equal(ev[2].detail, '電話で返答');
  // 解決から保持期間を過ぎると本文・連絡先が消える（段階1a の cron と接続）
  const r = await purgeExpired(db, NOW + (RETENTION_DAYS + 1) * 86_400_000);
  assert.equal(r.purged, 1);
});

test('他社の受付は変更できない／他サイトからの送信（X-Desk なし・別 origin・JSON 以外）は 403', async () => {
  resetCertCache(); const db = d1(); const { a, b } = await seed(db); const t = await jwt();
  assert.equal((await handleDesk(await post('/cases/' + b, t, { action: 'resolve' }), env(db), deps)).status, 404);
  assert.equal((await handleDesk(await post('/cases/' + a, t, { action: 'resolve' }, { 'X-Desk': '' }), env(db), deps)).status, 403);
  assert.equal((await handleDesk(await post('/cases/' + a, t, { action: 'resolve' }, { Origin: 'https://evil.example' }), env(db), deps)).status, 403);
  assert.equal((await handleDesk(await post('/cases/' + a, t, { action: 'resolve' }, { 'Content-Type': 'text/plain' }), env(db), deps)).status, 403);
  assert.equal((await handleDesk(await post('/cases/' + a, t, { action: 'drop_table' }), env(db), deps)).status, 400);
  assert.equal(db.raw.prepare('SELECT status FROM cases WHERE id=?').get(a).status, 'new');
});

test('Worker の入口: /api/desk は担当画面へ、/api/contact は従来の受付へ', async () => {
  const r = await worker.fetch(new Request('https://reyz.inc/api/desk/cases'), {});
  assert.equal(r.status, 503);
  const c = await worker.fetch(new Request('https://reyz.inc/api/contact', { method: 'GET' }), {});
  assert.equal(c.status, 405);
});

test('効果欄: 直近30日の受付件数・未解決・初回返信と解決の中央値（所属企業だけ）', async () => {
  resetCertCache(); const db = d1(); const { a, b } = await seed(db); const t = await jwt();
  const at = (id, ms, kind) => db.raw.prepare("INSERT INTO case_events (case_id, at, actor, kind) VALUES (?, ?, 'x', ?)").run(id, ms, kind);
  at(a, NOW + 30 * 60_000, 'replied'); at(a, NOW + 90 * 60_000, 'replied');
  db.raw.prepare("UPDATE cases SET status='resolved', resolved_at=? WHERE id=?").run(NOW + 2 * 3600_000, a);
  at(b, NOW + 60_000, 'replied');   // 他社の記録は数えない
  const k = await (await handleDesk(await get('/metrics', t), env(db), deps)).json();
  assert.deepEqual({ r: k.received, o: k.open, rep: k.replied, f: k.first_reply_median_ms, res: k.resolve_median_ms }, { r: 1, o: 0, rep: 1, f: 30 * 60_000, res: 2 * 3600_000 });
});
