// 本物の Cloudflare 上の試験用受付先（reyz-contact-staging）で、他社受付（T02）・署名受付・同時送信を確かめる。.github/workflows/contact-staging.yml 専用。
// 使い方:
//   node qa/contact_staging_check.mjs gen  <dir> <siteverifyの hostname> <siteverifyの action>   … 試験の鍵（秘密鍵は <dir> にだけ置く）と TENANTS を作る
//   node qa/contact_staging_check.mjs run  <dir> <試験用 URL>                                        … 試験を実行し <dir>/result.json に書く（失敗が 1 件でもあれば exit 1）
// 秘密鍵は試験の間だけ runner の一時ディレクトリに置き、公開鍵（x）だけを TENANTS に入れる。
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { contentDigest, signatureBase, SIG_TAG } from '../workers/contact/src/signed.js';

const [mode, dir, a1, a2] = process.argv.slice(2);
const DUMMY = 'XXXX.DUMMY.TOKEN.XXXX';   // 公式の試験用サイトキーが出すトークン（試験用秘密鍵だけが合格にする）

if (mode === 'gen') {
  mkdirSync(dir, { recursive: true });
  const ka = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const kb = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const jwk = async k => ({ priv: await crypto.subtle.exportKey('jwk', k.privateKey), x: (await crypto.subtle.exportKey('jwk', k.publicKey)).x });
  const A = await jwk(ka), B = await jwk(kb);
  writeFileSync(`${dir}/keys.json`, JSON.stringify({ A: A.priv, B: B.priv }), { mode: 0o600 });
  const host = a1 || 'example.com', action = /^[A-Za-z0-9_-]{1,32}$/.test(a2 || '') ? a2 : '';
  const tenants = {
    'stg-a': { origins: [`https://${host}`], mail_to: 'stg-a@example.invalid', name: '試験A', ...(action ? { action } : {}), server_keys: [{ kid: 'stg-a-1', x: A.x }, { kid: 'stg-a-old', x: A.x, revoked: true }] },
    'stg-b': { origins: ['https://other.example'], mail_to: 'stg-b@example.invalid', name: '試験B', server_keys: [{ kid: 'stg-b-1', x: B.x }] },
  };
  writeFileSync(`${dir}/tenants.json`, JSON.stringify({ ...tenants, 'stg-off': { origins: ['https://off.example'], mail_to: 'stg-off@example.invalid', server_keys: [{ kid: 'stg-off-1', x: A.x }] } }));
  // D1 の表 tenants（企業数の拡張）: 表だけに登録した企業 stg-d1、環境変数では有効だが表で停止した企業 stg-off
  const q = v => "'" + JSON.stringify(v).replace(/'/g, "''") + "'";
  writeFileSync(`${dir}/tenants_d1.sql`, [
    `INSERT OR REPLACE INTO tenants (id, data, updated_at) VALUES ('stg-d1', ${q({ origins: ['https://d1.example'], mail_to: 'stg-d1@example.invalid', server_keys: [{ kid: 'stg-d1-1', x: B.x }] })}, ${Date.now()});`,
    `INSERT OR REPLACE INTO tenants (id, data, updated_at) VALUES ('stg-off', ${q({ origins: ['https://off.example'], mail_to: 'stg-off@example.invalid', disabled: true, server_keys: [{ kid: 'stg-off-1', x: A.x }] })}, ${Date.now()});`,
  ].join('\n') + '\n');
  writeFileSync(`${dir}/meta.json`, JSON.stringify({ host, action }));
  console.log(`gen: host=${host} action=${action || '(なし: 試験用キーは action を返さない → ブラウザ受付の合格は action-mismatch で止まる想定)'}`);
  process.exit(0);
}

const base = a1.replace(/\/$/, ''); const URLX = base + '/api/contact';
const keys = JSON.parse(readFileSync(`${dir}/keys.json`, 'utf8'));
const meta = JSON.parse(readFileSync(`${dir}/meta.json`, 'utf8'));
const imp = j => crypto.subtle.importKey('jwk', j, { name: 'Ed25519' }, false, ['sign']);
const KA = await imp(keys.A), KB = await imp(keys.B);
const run = Date.now().toString(36);
const body = (k, extra = {}) => JSON.stringify({ name: '試験工務店', person: '試験', email: 'stg@example.invalid', type: '見積', message: '本物の環境での受付試験です（送信されません）', turnstile: '', website: '', submission_key: `k_${run}_${k}`.padEnd(24, '0').slice(0, 64), ...extra });
const T = () => Math.floor(Date.now() / 1000);
async function signed(text, o = {}) {
  const created = o.created ?? T() - 2, expires = o.expires ?? created + 120;
  const params = `("@method" "@target-uri" "content-digest");created=${created};expires=${expires};nonce="${o.nonce ?? 'n' + crypto.randomUUID().replace(/-/g, '')}";keyid="${o.keyid ?? 'stg-a-1'}";alg="ed25519";tag="${SIG_TAG}"`;
  const digest = await contentDigest(o.signedBody ?? text);
  const sig = Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, o.key ?? KA, new TextEncoder().encode(signatureBase('POST', URLX, digest, params)))).toString('base64');
  return fetch(URLX, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Digest': o.digest ?? digest, 'Signature-Input': 'sig1=' + params, Signature: `sig1=:${sig}:` }, body: text });
}
const browser = (origin, text) => fetch(URLX, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: text });
const results = [];
async function check(id, name, resP, want) {
  let status = 0, j = {};
  try { const r = await resP; status = r.status; j = await r.json().catch(() => ({})); } catch (e) { j = { error: String(e).slice(0, 200) }; }
  const pass = status === want.status && (!want.codes || JSON.stringify(j.codes) === JSON.stringify(want.codes)) && (!want.receipt || /^R-/.test(j.receipt || ''));
  results.push({ id, name, pass, status, codes: j.codes, error: j.error, receipt: j.receipt, want });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name} -> ${status} ${JSON.stringify({ error: j.error, codes: j.codes, receipt: j.receipt })}`);
  return j;
}

// 署名受付（方式B）: 本物の Workers の Ed25519・D1 の nonce
await check('S1', '正しい署名は受け付け、受付番号を返す', signed(body('s1')), { status: 200, receipt: true });
const nonce = 'n' + crypto.randomUUID().replace(/-/g, '');
await check('S2a', 'nonce 付きの1回目', signed(body('s2a'), { nonce }), { status: 200, receipt: true });
await check('S2b', '同じ nonce の2回目は拒否（D1 の主キーで原子的）', signed(body('s2b'), { nonce }), { status: 401, codes: ['nonce-reused'] });
await check('S3', '本文の改ざんは拒否', signed(body('s3'), { signedBody: body('s3', { message: '元' }) }), { status: 401, codes: ['content-digest'] });
await check('S4', '取消済みの鍵は拒否', signed(body('s4'), { keyid: 'stg-a-old' }), { status: 401, codes: ['revoked-key'] });
await check('S5', '期限切れは拒否', signed(body('s5'), { created: T() - 400, expires: T() - 100 }), { status: 401, codes: ['expired'] });
await check('S6', '他社の鍵IDを別の秘密鍵で署名しても拒否', signed(body('s6'), { keyid: 'stg-b-1' }), { status: 401, codes: ['bad-signature'] });
// 同時送信: 同じ送信キーの20件を同時に → 受付番号は1つ（D1 の UNIQUE と送信権の条件付き UPDATE）
const conc = await Promise.all(Array.from({ length: 20 }, () => signed(body('conc')).then(async r => ({ s: r.status, j: await r.json().catch(() => ({})) })).catch(e => ({ s: 0, j: { error: String(e) } }))));
const receipts = [...new Set(conc.filter(c => c.s === 200).map(c => c.j.receipt))];
const concPass = conc.every(c => c.s === 200) && receipts.length === 1;
results.push({ id: 'S7', name: '同じ送信キーの20件同時送信は受付1件', pass: concPass, statuses: conc.map(c => c.s), receipts });
console.log(`${concPass ? 'PASS' : 'FAIL'} S7 同時20件 statuses=${JSON.stringify(conc.map(c => c.s))} receipts=${JSON.stringify(receipts)}`);

// ブラウザ受付（方式A）: 本物の Turnstile siteverify（公式の試験用秘密鍵）
await check('B1', '未登録のサイトからは拒否', browser('https://evil.example', body('b1', { turnstile: DUMMY })), { status: 403 });
await check('B2', '登録サイトと siteverify のホスト名が違えば拒否', browser('https://other.example', body('b2', { turnstile: DUMMY })), { status: 403, codes: ['hostname-mismatch'] });
await check('B3', 'Turnstile なしは拒否（他社は未検証受付なし）', browser(`https://${meta.host}`, body('b3')), { status: 403 });
if (meta.action) {
  await check('B4', '登録サイト・ホスト名・action が合えば受け付け', browser(`https://${meta.host}`, body('b4', { turnstile: DUMMY })), { status: 200, receipt: true });
  await check('B5', '同じトークンで別の送信は拒否（token_hash UNIQUE）', browser(`https://${meta.host}`, body('b5', { turnstile: DUMMY })), { status: 403, codes: ['token-reused'] });
} else {
  await check('B4', 'action を返さないトークンは他社受付で拒否', browser(`https://${meta.host}`, body('b4', { turnstile: DUMMY })), { status: 403, codes: ['action-mismatch'] });
}
// 自社フォームの経路（ブラウザ相当の POST＋本物の siteverify＋台帳）
const OWN = 'https://staging.invalid';
// F1（T02-05）: 同じトークンで別々の送信を20件同時に → 受け付けは1件だけ（token_hash UNIQUE が本物の D1 で原子的）
const par = await Promise.all(Array.from({ length: 20 }, (_, i) => browser(OWN, body('f1_' + i, { turnstile: DUMMY })).then(async r => ({ i, s: r.status, j: await r.json().catch(() => ({})) })).catch(e => ({ i, s: 0, j: { error: String(e) } }))));
const wins = par.filter(p => p.s === 200 && /^R-/.test(p.j.receipt || ''));
const f1pass = wins.length === 1 && par.filter(p => p.s === 403 && JSON.stringify(p.j.codes) === '["token-reused"]').length === 19;
results.push({ id: 'F1', name: '同じトークン・別の送信20件を同時に → 受付1件・残り19件は token-reused（T02-05）', pass: f1pass, statuses: par.map(p => p.s) });
console.log(`${f1pass ? 'PASS' : 'FAIL'} F1 同時20件 statuses=${JSON.stringify(par.map(p => p.s))}`);
const win = wins[0] || { i: 0, j: {} };
const o2 = await check('F2', '受け付けた送信の再到着は同じ受付番号（重複1件）', browser(OWN, body('f1_' + win.i, { turnstile: DUMMY })), { status: 200, receipt: true });
results.push({ id: 'F2b', name: 'F1 と F2 の受付番号が同じ', pass: !!win.j.receipt && win.j.receipt === o2.receipt, receipts: [win.j.receipt, o2.receipt] });
console.log(`${win.j.receipt && win.j.receipt === o2.receipt ? 'PASS' : 'FAIL'} F2b 同じ受付番号 ${win.j.receipt} ${o2.receipt}`);
await check('F3', '同じ送信キーで本文だけ違う → 409（上書き・混同なし、T02-06）', browser(OWN, body('f1_' + win.i, { turnstile: DUMMY, message: '本文を差し替えた2回目' })), { status: 409 });
await check('F4', 'Turnstile なしは拒否（UNVERIFIED_POLICY=reject）', browser(OWN, body('f4')), { status: 403 });
// D1 の表の企業（企業数の拡張・登録解除）
await check('D1', '表だけに登録した企業の署名受付は通る', signed(body('d1'), { keyid: 'stg-d1-1', key: KB }), { status: 200, receipt: true });
await check('D2', '環境変数では有効でも表で停止した企業は拒否（表が優先、T02-11）', signed(body('d2'), { keyid: 'stg-off-1' }), { status: 401, codes: ['unknown-key'] });
writeFileSync(`${dir}/result.json`, JSON.stringify({ run, base: base.replace(/\/\/[^.]+\./, '//***.'), concKey: JSON.parse(body('conc')).submission_key, ownKey: JSON.parse(body('f1_' + win.i)).submission_key, receipts, results }, null, 1));
const fails = results.filter(r => !r.pass).length;
console.log(`summary: ${results.length - fails}/${results.length} PASS`);
process.exit(fails ? 1 : 0);
