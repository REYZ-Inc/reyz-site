// 段階1d の画面確認: 本物の担当画面（workers/contact/src/desk.js）を SQLite 台帳と試験用 Access JWT で開き、
// 一覧 → 詳細 → 「自分が担当する」→ 記録 まで操作する。本文に HTML を入れても実行されないことも確かめる。
// 使い方: node qa/desk_check.mjs  （画面写真は QA_OUT へ）
import { createRequire } from 'node:module'; import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { handleDesk } from '../workers/contact/src/desk.js';
import { recordCase } from '../workers/contact/src/ledger.js';
const require = createRequire(import.meta.url); const { chromium } = require('playwright');
const raw = new DatabaseSync(':memory:'); for (const f of fs.readdirSync(new URL('../workers/contact/migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(new URL('../workers/contact/migrations/' + f, import.meta.url), 'utf8'));
const stmt = (sql, args = []) => ({ sql, args, bind: (...a) => stmt(sql, a), first: async () => raw.prepare(sql).get(...args) ?? null, all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => raw.prepare(sql).run(...args) });
const LEDGER = { prepare: s => stmt(s), batch: async l => { raw.exec('BEGIN'); try { const o = l.map(s => raw.prepare(s.sql).run(...s.args)); raw.exec('COMMIT'); return o; } catch (e) { raw.exec('ROLLBACK'); throw e; } } };
const TEAM = 'https://reyz.cloudflareaccess.com', AUD = 'aud-qa';
const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'q1' };
const b64u = b => Buffer.from(b).toString('base64url');
const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'q1' })), p = b64u(JSON.stringify({ iss: TEAM, aud: [AUD], email: 'tanto@reyz.inc', exp: Math.floor(Date.now() / 1000) + 3600 }));
const TOKEN = h + '.' + p + '.' + b64u(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(h + '.' + p))));
const env = { LEDGER, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, DESK_MEMBERS: JSON.stringify({ 'tanto@reyz.inc': ['reyz'] }) };
const deps = { now: () => Date.now(), fetch: async () => Response.json({ keys: [jwk] }) };
const f = (k, n, msg) => ({ name: n, person: '', email: 'taro@example.co.jp', type: 'クリエイターの参加', message: msg, submission_key: k });
const a = await recordCase(LEDGER, f('k_qa_a_00000000000000', '山田', '<img src=x onerror="window.__xss=1">参加の相談です。\n2行目'), { now: Date.now() - 60000, verified: true, honeypot: false });
await recordCase(LEDGER, f('k_qa_b_00000000000000', '他社の人', '別企業'), { now: Date.now(), verified: true, honeypot: false, tenant: 'client-a' });
raw.prepare("UPDATE cases SET mail_copy='unknown' WHERE id=?").run(a.receipt);
const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const r = await handleDesk(new Request('http://' + req.headers.host + req.url, { method: req.method, headers: { ...req.headers, 'cf-access-jwt-assertion': TOKEN }, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined }), env, deps);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise(r => server.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${server.address().port}`;
const b = await chromium.launch(); const pg = await (await b.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
const errs = []; pg.on('pageerror', e => errs.push(String(e))); pg.on('dialog', d => { errs.push('dialog: ' + d.message()); d.dismiss(); });
const fails = []; const F = (k, v) => { if (!v) fails.push(k); };
await pg.goto(base + '/api/desk', { waitUntil: 'load' }); await pg.waitForTimeout(500);
const items = await pg.$$eval('#list li', l => l.map(x => x.innerText));
F('一覧は自社の1件だけ', items.length === 1 && items[0].includes(a.receipt) && !items[0].includes('他社'));
F('結果不明の印', items[0].includes('結果不明'));
await pg.click('#list li button'); await pg.waitForTimeout(400);
const det = await pg.$eval('#detail', d => d.innerText);
F('詳細に本文（HTMLは文字のまま）', det.includes('<img src=x onerror="window.__xss=1">参加の相談です。'));
F('本文のHTMLは実行されない', !(await pg.evaluate(() => window.__xss)) && !(await pg.$('#detail img')));
await pg.fill('#detail textarea', '確認しました'); await pg.click('text=自分が担当する'); await pg.waitForTimeout(500);
const after = await pg.$eval('#detail', d => d.innerText);
F('担当が自分になり記録が増える', after.includes('対応中') && after.includes('担当: tanto@reyz.inc') && /tanto@reyz\.inc　担当　確認しました/.test(after) && /自動　受付　検証済み/.test(after));
await pg.screenshot({ path: path.join(process.env.QA_OUT || '/tmp', 'desk_1280.png') });
F('ページエラー・ダイアログなし', errs.length === 0);
console.log(JSON.stringify({ items, fails, errs }, null, 1));
await b.close(); server.close(); process.exit(fails.length ? 1 : 0);
