// 段階1c の通し確認: 本物のフォーム（site/）→ 本物の Worker の handle()（workers/contact）→ node:sqlite の D1 互換台帳。
// 1 回目は Worker が受付・控え送信まで済ませた後に応答を落とす（通信断）。同じ確認画面から「送信」を押し直すと
// 同じ送信キー → 同じ受付番号で完了し、控えメールは 1 通だけ。内容を直して送ると新しいキー → 新しい受付番号。
// 使い方: node qa/form_receipt_check.mjs site
import { createRequire } from 'node:module'; import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { handle, resetTokenCache } from '../workers/contact/src/index.js';
const require = createRequire(import.meta.url); const { chromium } = require('playwright');
const ROOT = path.resolve(process.argv[2] || 'site');
const MIGRATION = fs.readFileSync(new URL('../workers/contact/migrations/0001_ledger.sql', import.meta.url), 'utf8');
const raw = new DatabaseSync(':memory:'); raw.exec(MIGRATION);
const stmt = (sql, args = []) => ({ sql, args, bind: (...a) => stmt(sql, a), first: async () => raw.prepare(sql).get(...args) ?? null, all: async () => ({ results: raw.prepare(sql).all(...args) }), run: async () => raw.prepare(sql).run(...args) });
const LEDGER = { prepare: sql => stmt(sql), batch: async l => { raw.exec('BEGIN'); try { const o = l.map(s => raw.prepare(s.sql).run(...s.args)); raw.exec('COMMIT'); return o; } catch (e) { raw.exec('ROLLBACK'); throw e; } } };
const env = { LEDGER, CONTACT_RL: { limit: async () => ({ success: true }) }, UNVERIFIED_POLICY: 'accept-flagged', GMAIL_OAUTH_CLIENT_ID: 'c', GMAIL_OAUTH_CLIENT_SECRET: 's', GMAIL_OAUTH_REFRESH_TOKEN: 'r', TURNSTILE_SECRET_KEY: 't', ALLOWED_ORIGINS: 'https://reyz.inc', MAIL_TO: 'contact@reyz.inc', MAIL_FROM: 'REYZ Inc. <no-reply@reyz.inc>' };
const mails = []; const deps = { now: () => Date.now(), fetch: async (url, init) => { if (url.includes('oauth2')) return Response.json({ access_token: 'a', expires_in: 3600 }); if (url.includes('gmail')) { mails.push(init.body.length); return Response.json({ id: 'g' + mails.length }); } return Response.json({ success: false }); } };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
const server = http.createServer((req, res) => { const u = decodeURIComponent(req.url.split('?')[0]); let p = path.join(ROOT, u === '/' ? '/index.html' : u); if (!fs.existsSync(p) && fs.existsSync(p + '.html')) p += '.html'; if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); } let b = fs.readFileSync(p); if (/^\/assets\/site(\.[0-9a-f]{16})?\.js$/.test(u)) b = Buffer.from(b.toString().replace(/formEndpoint: '[^']*'/, "formEndpoint: 'https://example.test/api/contact'").replace(/turnstileSiteKey: '[^']*'/, "turnstileSiteKey: ''")); res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' }); res.end(b); });
await new Promise(r => server.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${server.address().port}/`;
const b = await chromium.launch(); const p = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
const errs = []; p.on('pageerror', e => errs.push(String(e))); const fails = []; const F = (k, v) => { if (!v) fails.push(k); };
const keys = []; let dropNext = true;
await p.route('https://example.test/api/contact', async r => {
  const body = r.request().postData(); keys.push(JSON.parse(body).submission_key); resetTokenCache();
  const res = await handle(new Request('https://reyz.inc/api/contact', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://reyz.inc', 'CF-Connecting-IP': '198.51.100.7' }, body }), env, deps);
  if (dropNext) { dropNext = false; return r.abort('connectionreset'); }   // Worker は処理済み、応答だけ失われた
  r.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
});
await p.goto(base + 'contact.html', { waitUntil: 'load' }); await p.waitForTimeout(800);
await p.fill('#cName', '受付番号テスト'); await p.fill('#cEmail', 'taro@example.co.jp'); await p.selectOption('#cType', { index: 1 }); await p.fill('#cMsg', '通信断の確認です');
await p.click('#confirmBtn'); await p.waitForTimeout(400); await p.click('#sendBtn'); await p.waitForTimeout(800);
const first = await p.evaluate(() => ({ done: !document.getElementById('stepDone').hidden, status: document.getElementById('sendStatus').textContent }));
F('1回目は応答が失われ完了にならない', !first.done && /確認できませんでした/.test(first.status));
await p.click('#sendBtn'); await p.waitForTimeout(800);
const second = await p.evaluate(() => ({ done: !document.getElementById('stepDone').hidden, receiptShown: !document.getElementById('doneReceipt').hidden, receipt: document.querySelector('#doneReceipt [data-receipt]').textContent }));
const rows = raw.prepare('SELECT id, submission_key, mail_copy FROM cases').all();
F('2回目で完了', second.done); F('受付番号を表示', second.receiptShown && /^R-\d{8}-[A-Z2-9]{8}$/.test(second.receipt));
F('同じ送信キー', keys.length === 2 && keys[0] === keys[1] && /^k_[A-Za-z0-9_-]{24}$/.test(keys[0]));
F('台帳は1件・表示と一致', rows.length === 1 && rows[0].id === second.receipt && /^accepted:/.test(rows[0].mail_copy));
F('控えメールは1通だけ（再送なし。未検証のため確認メールは送らない）', mails.length === 1);
await p.screenshot({ path: path.join(process.env.QA_OUT || '/tmp', 'form_receipt_done_390.png') });
// 新しい問い合わせ（フォームはリセット済み）→ 新しいキー・新しい受付番号
await p.goto(base + 'contact.html', { waitUntil: 'load' }); await p.waitForTimeout(500);
await p.fill('#cName', '別の問い合わせ'); await p.fill('#cEmail', 'hanako@example.co.jp'); await p.selectOption('#cType', { index: 1 }); await p.fill('#cMsg', '二件目');
await p.click('#confirmBtn'); await p.waitForTimeout(400); await p.click('#sendBtn'); await p.waitForTimeout(800);
const third = await p.evaluate(() => document.querySelector('#doneReceipt [data-receipt]').textContent);
F('別の問い合わせは新しいキーと受付番号', keys.length === 3 && keys[2] !== keys[0] && third !== second.receipt && raw.prepare('SELECT count(*) n FROM cases').get().n === 2);
F('ページエラーなし', errs.length === 0);
console.log(JSON.stringify({ first, second, third, keys: keys.map(k => k.slice(0, 6) + '…'), rows: rows.length, mails: mails.length, errs, fails }, null, 1));
await b.close(); server.close(); process.exit(fails.length ? 1 : 0);
