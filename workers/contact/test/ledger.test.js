// 受付台帳の自己テスト（node --test）。D1 は node:sqlite の上に D1 と同じ形（prepare/bind/first/all/run, batch=1 トランザクション）で再現する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handle, resetTokenCache } from '../src/index.js';
import { recordCase, purgeExpired, newReceipt, RETENTION_DAYS } from '../src/ledger.js';

const MIGRATION = readFileSync(new URL('../migrations/0001_ledger.sql', import.meta.url), 'utf8');
const GMAIL_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(MIGRATION);
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => db.prepare(sql).run(...args)
  });
  return {
    raw: db,
    prepare: sql => stmt(sql),
    batch: async list => {
      db.exec('BEGIN');
      try { const out = list.map(s => db.prepare(s.sql).run(...s.args)); db.exec('COMMIT'); return out; }
      catch (err) { db.exec('ROLLBACK'); throw err; }
    }
  };
}

const env = (extra = {}) => ({
  CONTACT_RL: { limit: async () => ({ success: true }) }, UNVERIFIED_POLICY: 'accept-flagged',
  GMAIL_OAUTH_CLIENT_ID: 'cid', GMAIL_OAUTH_CLIENT_SECRET: 'csec', GMAIL_OAUTH_REFRESH_TOKEN: 'rt-ledger',
  TURNSTILE_SECRET_KEY: 'ts', ALLOWED_ORIGINS: 'https://reyz.inc', MAIL_TO: 'contact@reyz.inc', MAIL_FROM: 'REYZ Inc. <no-reply@reyz.inc>', ...extra
});
const KEY = 'k_0123456789abcdefXYZ';
const form = (extra = {}) => ({ name: '山田', person: '', email: 'taro@example.co.jp', type: 'クリエイターの参加', message: '参加の相談です', turnstile: 'tok', website: '', submission_key: KEY, ...extra });
const post = body => new Request('https://reyz.inc/api/contact', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://reyz.inc', 'CF-Connecting-IP': '203.0.113.9' }, body: JSON.stringify(body) });
function deps({ gmailStatus = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(url);
    if (url.includes('siteverify')) return Response.json({ success: true, hostname: 'reyz.inc' });
    if (url.includes('oauth2')) return Response.json({ access_token: 'at', expires_in: 3600 });
    if (url === GMAIL_URL) return gmailStatus === 200 ? Response.json({ id: 'm' + calls.length }) : new Response('err', { status: gmailStatus });
    return new Response('x', { status: 500 });
  };
  return { fetch, now: () => Date.UTC(2026, 11, 1, 1, 0, 0), calls, gmail: () => calls.filter(u => u === GMAIL_URL).length };
}

test('受付を保存し、受付番号を返し、控えに受付番号が入る', async () => {
  resetTokenCache(); const db = d1(); const dp = deps();
  const res = await handle(post(form()), env({ LEDGER: db }), dp);
  const j = await res.json();
  assert.equal(res.status, 200); assert.match(j.receipt, /^R-20261201-[A-Z2-9]{8}$/);
  const row = db.raw.prepare('SELECT * FROM cases').get();
  assert.equal(row.id, j.receipt); assert.equal(row.submission_key, KEY); assert.match(row.mail_copy, /^accepted:/);
  const kinds = db.raw.prepare('SELECT kind FROM case_events ORDER BY rowid').all().map(r => r.kind);
  assert.deepEqual(kinds, ['received', 'mail_copy']);
  assert.equal(dp.gmail(), 2); // 控え ＋ 確認メール
});

test('同じ送信操作の再到着は同じ受付番号を返し、メールを再送しない', async () => {
  resetTokenCache(); const db = d1(); const dp = deps();
  const a = await (await handle(post(form()), env({ LEDGER: db }), dp)).json();
  const before = dp.gmail();
  const b = await (await handle(post(form()), env({ LEDGER: db }), dp)).json();
  assert.equal(b.receipt, a.receipt); assert.equal(b.duplicate, true);
  assert.equal(dp.gmail(), before);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM cases').get().n, 1);
});

test('同じキーで内容が違えば 409 conflict（上書きしない）', async () => {
  resetTokenCache(); const db = d1(); const dp = deps();
  await handle(post(form()), env({ LEDGER: db }), dp);
  const res = await handle(post(form({ message: '別の内容' })), env({ LEDGER: db }), dp);
  assert.equal(res.status, 409);
  assert.equal(db.raw.prepare('SELECT message FROM cases').get().message, '参加の相談です');
});

test('控えが明示的に失敗した受付は、再到着時に控えを送り直す', async () => {
  resetTokenCache(); const db = d1();
  const r1 = await handle(post(form()), env({ LEDGER: db }), deps({ gmailStatus: 500 }));
  assert.equal(r1.status, 502);
  assert.equal(db.raw.prepare('SELECT mail_copy FROM cases').get().mail_copy, 'failed');
  const dp = deps();
  const j = await (await handle(post(form()), env({ LEDGER: db }), dp)).json();
  assert.equal(j.duplicate, true); assert.equal(dp.gmail(), 1);
  assert.match(db.raw.prepare('SELECT mail_copy FROM cases').get().mail_copy, /^accepted:/);
});

test('並行到着（UNIQUE 違反）でも 1 件だけ確定し、両方に同じ受付番号を返す', async () => {
  const db = d1(); const f = form(); const now = Date.now();
  const [a, b] = await Promise.all([recordCase(db, f, { now, verified: true, honeypot: false }), recordCase(db, f, { now, verified: true, honeypot: false })]);
  assert.equal(a.receipt, b.receipt);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM cases').get().n, 1);
});

test('キーが無い・形式違いの送信も保存する（重複排除はしない）', async () => {
  const db = d1(); const now = Date.now();
  await recordCase(db, form({ submission_key: '' }), { now, verified: false, honeypot: false });
  await recordCase(db, form({ submission_key: 'bad key!' }), { now, verified: false, honeypot: false });
  assert.equal(db.raw.prepare('SELECT count(*) n FROM cases WHERE submission_key IS NULL').get().n, 2);
});

test('台帳の binding が無ければ従来どおり（受付番号なし）', async () => {
  resetTokenCache(); const dp = deps();
  const j = await (await handle(post(form()), env(), dp)).json();
  assert.equal(j.ok, true); assert.equal(j.receipt, undefined); assert.equal(dp.gmail(), 2);
});

test('台帳が壊れていてもメールで受付を続ける', async () => {
  resetTokenCache(); const dp = deps();
  const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error('D1 down'); } }) }), batch: async () => { throw new Error('D1 down'); } };
  const res = await handle(post(form()), env({ LEDGER: broken }), dp);
  assert.equal(res.status, 200); assert.equal(dp.gmail(), 2);
});

test('解決から保持期間を過ぎた案件だけ本文・連絡先を消し、行と記録は残す', async () => {
  const db = d1(); const now = Date.UTC(2026, 11, 1);
  const old = await recordCase(db, form({ submission_key: 'k_old_000000000000000' }), { now, verified: true, honeypot: false });
  const recent = await recordCase(db, form({ submission_key: 'k_new_000000000000000' }), { now, verified: true, honeypot: false });
  const open = await recordCase(db, form({ submission_key: 'k_open_00000000000000' }), { now, verified: true, honeypot: false });
  const day = 86_400_000;
  db.raw.prepare("UPDATE cases SET status='resolved', resolved_at=? WHERE id=?").run(now - (RETENTION_DAYS + 1) * day, old.receipt);
  db.raw.prepare("UPDATE cases SET status='resolved', resolved_at=? WHERE id=?").run(now - 10 * day, recent.receipt);
  const r = await purgeExpired(db, now);
  assert.equal(r.purged, 1);
  const get = id => db.raw.prepare('SELECT email, message, purged_at FROM cases WHERE id=?').get(id);
  assert.equal(get(old.receipt).email, ''); assert.ok(get(old.receipt).purged_at);
  assert.equal(get(recent.receipt).email, 'taro@example.co.jp');
  assert.equal(get(open.receipt).email, 'taro@example.co.jp');
  assert.equal(db.raw.prepare("SELECT count(*) n FROM case_events WHERE kind='purged'").get().n, 1);
});

test('受付番号は JST 日付と 8 文字', () => {
  assert.equal(newReceipt(Date.UTC(2026, 10, 30, 16, 0), n => new Uint8Array(n)), 'R-20261201-AAAAAAAA');
});

/* ---------- 段階1a の是正（v5 11章 BLOCKING: pending の扱い）と 1c の重複照会の順番 ---------- */
import { claimMail, flagStale, lookupDuplicate, STALE_MS } from '../src/ledger.js';

test('保存直後に止まった受付（pending）は、再到着で控えを 1 回だけ送る', async () => {
  resetTokenCache(); const db = d1(); const now = Date.UTC(2026, 11, 1, 1, 0, 0);
  const r = await recordCase(db, form(), { now, verified: true, honeypot: false });   // Worker がここで止まった状態
  assert.equal(db.raw.prepare('SELECT mail_copy FROM cases').get().mail_copy, 'pending');
  const dp = deps();
  const j = await (await handle(post(form()), env({ LEDGER: db }), dp)).json();
  assert.equal(j.receipt, r.receipt); assert.equal(j.duplicate, true); assert.equal(dp.gmail(), 1);   // 控えだけ（確認メールは再送しない）
  const dp2 = deps();
  await handle(post(form()), env({ LEDGER: db }), dp2);
  assert.equal(dp2.gmail(), 0);   // 3 回目は送らない
});

test('送信中（sending）・結果不明（unknown）の受付は再到着でも送らない（二重送信なし）', async () => {
  for (const state of ['sending', 'unknown']) {
    resetTokenCache(); const db = d1(); const now = Date.UTC(2026, 11, 1, 1, 0, 0);
    const r = await recordCase(db, form(), { now, verified: true, honeypot: false });
    db.raw.prepare('UPDATE cases SET mail_copy=?, mail_at=? WHERE id=?').run(state, now, r.receipt);
    const dp = deps();
    const j = await (await handle(post(form()), env({ LEDGER: db }), dp)).json();
    assert.equal(j.ok, true); assert.equal(j.receipt, r.receipt); assert.equal(dp.gmail(), 0, state);
  }
});

test('送信権は並行した到着のうち 1 つだけが取れる', async () => {
  const db = d1(); const now = Date.now();
  const r = await recordCase(db, form(), { now, verified: true, honeypot: false });
  const got = await Promise.all([1, 2, 3, 4].map(() => claimMail(db, r.receipt, now)));
  assert.equal(got.filter(Boolean).length, 1);
  assert.equal(db.raw.prepare('SELECT mail_copy FROM cases').get().mail_copy, 'sending');
});

test('送信中のまま 10 分を過ぎた受付は unknown にし、記録を 1 回だけ残す（送り直さない）', async () => {
  const db = d1(); const now = Date.UTC(2026, 11, 1, 1, 0, 0);
  const a = await recordCase(db, form({ submission_key: 'k_stale_0000000000000' }), { now, verified: true, honeypot: false });
  const b = await recordCase(db, form({ submission_key: 'k_fresh_0000000000000' }), { now, verified: true, honeypot: false });
  await claimMail(db, a.receipt, now - STALE_MS - 1); await claimMail(db, b.receipt, now - 1000);
  const r1 = await flagStale(db, now); const r2 = await flagStale(db, now + 1);
  assert.deepEqual(r1, { stale: 1, unknown: 1 }); assert.deepEqual(r2, { stale: 0, unknown: 1 });
  const st = id => db.raw.prepare('SELECT mail_copy FROM cases WHERE id=?').get(id).mail_copy;
  assert.equal(st(a.receipt), 'unknown'); assert.equal(st(b.receipt), 'sending');
  assert.equal(db.raw.prepare("SELECT count(*) n FROM case_events WHERE detail='unknown:stale'").get().n, 1);
});

test('結果が遅れて届いても、unknown にした後は上書きしない（記録は sending の時だけ）', async () => {
  resetTokenCache(); const db = d1(); const now = Date.UTC(2026, 11, 1, 1, 0, 0);
  const r = await recordCase(db, form(), { now, verified: true, honeypot: false });
  db.raw.prepare("UPDATE cases SET mail_copy='unknown' WHERE id=?").run(r.receipt);
  const { recordMail } = await import('../src/ledger.js');
  await recordMail(db, r.receipt, now, { ok: true, id: 'late' });
  assert.equal(db.raw.prepare('SELECT mail_copy FROM cases').get().mail_copy, 'unknown');
});

test('同じ送信操作の再到着は、レート制限に掛かっていても 429 にせず同じ受付番号を返す', async () => {
  resetTokenCache(); const db = d1();
  const a = await (await handle(post(form()), env({ LEDGER: db }), deps())).json();
  const limited = env({ LEDGER: db, CONTACT_RL: { limit: async () => ({ success: false }) } });
  const res = await handle(post(form()), limited, deps());
  assert.equal(res.status, 200); assert.equal((await res.json()).receipt, a.receipt);
  const other = await handle(post(form({ submission_key: 'k_other_0000000000000' })), limited, deps());
  assert.equal(other.status, 429);   // 新しい送信は従来どおり制限する
});

test('重複照会は台帳が無い・キーが無い・照会失敗のとき null（従来の処理へ）', async () => {
  assert.equal(await lookupDuplicate(undefined, form()), null);
  assert.equal(await lookupDuplicate(d1(), form({ submission_key: '' })), null);
  const broken = { prepare: () => { throw new Error('down'); } };
  assert.equal(await lookupDuplicate(broken, form()), null);
});

test('cron: 結果不明が残っていれば contact イベントのエラーとして記録する（contact-watch が通知）', async () => {
  const worker = (await import('../src/index.js')).default;
  const db = d1(); const now = Date.now();
  const r = await recordCase(db, form(), { now, verified: true, honeypot: false });
  await claimMail(db, r.receipt, now - STALE_MS - 5000);
  const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
  const waits = []; try { await worker.scheduled({}, { LEDGER: db }, { waitUntil: p => waits.push(p) }); await Promise.all(waits); } finally { console.log = orig; }
  const ev = logs.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  assert.ok(ev.some(e => e.event === 'contact' && e.ok === false && e.error === 'mail_unknown' && e.unknown === 1), JSON.stringify(ev));
});
