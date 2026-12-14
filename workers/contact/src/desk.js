/* 担当画面（ADR-0017 段階1d、docs/contact-pipeline.md §12）: https://reyz.inc/api/desk
   - 入口は Cloudflare Access（Google Workspace SSO・多要素認証）。Worker でも Access の JWT（RS256）を必ず検証する。
     設定（ACCESS_TEAM_DOMAIN / ACCESS_AUD / DESK_MEMBERS）が無ければ 503 で閉じる（開いたままにしない）。
   - DESK_MEMBERS（JSON）: {"担当者のメール": ["企業ID", ...]}。担当者は所属企業の受付だけ読める・変えられる（他社提供時の分離）。
   - 変更は POST（JSON・X-Desk: 1・同一 origin）だけ。すべて case_events に担当者のメール付きで追記する。
   - 本文・連絡先はログに書かない。AI 下書き（段階2a、src/drafts.js）は AI_DRAFTS=on と AI の接続がある時だけ動き、送らない。 */
import { aiStatus, makeDraft, decideDraft, reportSerious, resume } from './drafts.js';

export const DESK_PATH = '/api/desk';
const STATUSES = ['new', 'assigned', 'replied', 'resolved'];
const ACTIONS = { assign: 'assigned', reply: 'replied', resolve: 'resolved', reopen: 'new', note: null };
const NOTE_MAX = 2000;
let certCache = { url: '', keys: null, exp: 0 };
export function resetCertCache() { certCache = { url: '', keys: null, exp: 0 }; }

const b64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const dec = s => JSON.parse(new TextDecoder().decode(b64url(s)));

/* Access の JWT を検証し、担当者のメールを返す。失敗は null（理由はログ用に code）。 */
export async function verifyAccess(request, env, deps) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || '';
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, code: 'no_token' };
  let head, claims;
  try { head = dec(parts[0]); claims = dec(parts[1]); } catch (err) { return { ok: false, code: 'malformed' }; }
  if (head.alg !== 'RS256' || !head.kid) return { ok: false, code: 'alg' };
  const team = String(env.ACCESS_TEAM_DOMAIN).replace(/\/+$/, '');
  const now = Math.floor(deps.now() / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== team) return { ok: false, code: 'iss' };
  if (!aud.includes(env.ACCESS_AUD)) return { ok: false, code: 'aud' };
  if (!(claims.exp > now) || (claims.nbf && claims.nbf > now + 60)) return { ok: false, code: 'exp' };
  const keys = await certs(team, deps);
  const jwk = keys && keys.find(k => k.kid === head.kid);
  if (!jwk) return { ok: false, code: 'kid' };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const good = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!good) return { ok: false, code: 'sig' };
  const email = String(claims.email || '').toLowerCase();
  if (!email) return { ok: false, code: 'email' };
  return { ok: true, email };
}

async function certs(team, deps) {
  const url = team + '/cdn-cgi/access/certs';
  if (certCache.url === url && certCache.keys && certCache.exp > deps.now()) return certCache.keys;
  try {
    const r = await deps.fetch(url, { headers: { Accept: 'application/json' } });
    if (!r.ok) return null;
    const j = await r.json();
    certCache = { url, keys: j.keys || [], exp: deps.now() + 10 * 60_000 };
    return certCache.keys;
  } catch (err) { return null; }
}

export function membersOf(env, email) {
  try { const m = JSON.parse(env.DESK_MEMBERS || '{}'); const t = m[email]; return Array.isArray(t) ? t.filter(x => typeof x === 'string' && x) : []; }
  catch (err) { return []; }
}

export async function handleDesk(request, env, deps) {
  if (!env.LEDGER || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !env.DESK_MEMBERS) return text('担当画面は未設定です。', 503);
  const who = await verifyAccess(request, env, deps);
  if (!who.ok) { log({ event: 'desk', ok: false, error: 'auth', code: who.code }); return text('認証が必要です。', 401); }
  const tenants = membersOf(env, who.email);
  if (!tenants.length) { log({ event: 'desk', ok: false, error: 'forbidden' }); return text('この担当画面の利用者として登録されていません。', 403); }
  const url = new URL(request.url);
  const rest = url.pathname.slice(DESK_PATH.length);
  const db = env.LEDGER;

  if (request.method === 'GET' && (rest === '' || rest === '/')) return new Response(PAGE, { headers: headers({ 'Content-Type': 'text/html; charset=utf-8' }) });
  if (request.method === 'GET' && rest === '/cases') {
    const status = url.searchParams.get('status') || '';
    if (status && !STATUSES.includes(status)) return json({ ok: false, error: 'status' }, 400);
    const ph = tenants.map(() => '?').join(',');
    const sql = `SELECT id, tenant, created_at, type, name, status, assignee, verified, mail_copy FROM cases WHERE tenant IN (${ph})` + (status ? ' AND status = ?' : '') + ' ORDER BY created_at DESC LIMIT 200';
    const rows = await db.prepare(sql).bind(...tenants, ...(status ? [status] : [])).all();
    return json({ ok: true, me: who.email, cases: rows.results || [] });
  }
  if (request.method === 'GET' && rest === '/metrics') return json({ ok: true, ...(await metrics(db, tenants, deps.now())) });
  if (request.method === 'GET' && rest === '/ai-status') return json({ ok: true, status: await aiStatus(db, env, deps, tenants) });
  if (request.method === 'POST' && rest === '/ai/resume') {
    const b = await mutating(request, url); if (b.error) return json({ ok: false, error: b.error }, b.status);
    const r = await resume(db, env, deps, who.email, b.body || {});
    log({ event: 'desk', ok: r.ok, action: 'ai_resume', error: r.error });
    return json(r, r.ok ? 200 : r.error === 'not_authorized' ? 403 : 400);
  }
  const m = /^\/cases\/(R-\d{8}-[A-Z2-9]{8})(\/ai)?$/.exec(rest);
  if (!m) return json({ ok: false, error: 'not_found' }, 404);
  const row = await db.prepare('SELECT * FROM cases WHERE id = ?').bind(m[1]).first();
  if (!row || !tenants.includes(row.tenant)) return json({ ok: false, error: 'not_found' }, 404);   // 他社の受付は存在も明かさない
  if (m[2]) {   // AI 下書き（段階2a）
    if (request.method === 'GET') {
      if (env.AI_DRAFTS !== 'on') return json({ ok: true, drafts: [] });   // 機能オフの間は表を読まない
      const d = await db.prepare('SELECT id, model, guide_id, draft, reasons, created_at, created_by, outcome, edited_chars FROM ai_drafts WHERE case_id = ? ORDER BY created_at').bind(row.id).all();
      return json({ ok: true, drafts: d.results || [] });
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
    const b = await mutating(request, url); if (b.error) return json({ ok: false, error: b.error }, b.status);
    const op = b.body && b.body.op; let r;
    if (op === 'draft') r = await makeDraft(db, env, deps, row, who.email);
    else if (op === 'decide') r = await decideDraft(db, deps, row, String(b.body.draft_id || ''), who.email, b.body.outcome, b.body.edited_chars);
    else if (op === 'report') r = await reportSerious(db, deps, row, who.email, b.body);
    else return json({ ok: false, error: 'op' }, 400);
    log({ event: 'desk', ok: r.ok, action: 'ai_' + op, case: row.id, error: r.error });
    return json(r, r.ok ? 200 : r.error === 'stale' || r.error === 'ai_stopped' || r.error === 'ai_off' || r.error === 'purged' ? 409 : 400);
  }
  if (request.method === 'GET') {
    const ev = await db.prepare('SELECT at, actor, kind, detail FROM case_events WHERE case_id = ? ORDER BY at, rowid').bind(row.id).all();
    return json({ ok: true, case: row, events: ev.results || [] });
  }
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
  const mb = await mutating(request, url); if (mb.error) return json({ ok: false, error: mb.error }, mb.status);
  const body = mb.body;
  const action = body && body.action;
  if (!Object.prototype.hasOwnProperty.call(ACTIONS, action)) return json({ ok: false, error: 'action' }, 400);
  const note = typeof body.note === 'string' ? body.note.slice(0, NOTE_MAX) : '';
  if (action === 'note' && !note.trim()) return json({ ok: false, error: 'note' }, 400);
  if (row.purged_at && action !== 'note') return json({ ok: false, error: 'purged' }, 409);
  const now = deps.now();
  const next = ACTIONS[action];
  const stmts = [];
  if (next) {
    const assignee = action === 'assign' ? who.email : row.assignee;
    // 楽観ロック: 画面で見た状態から変わっていなければ更新（同時に 2 人が操作しても後の人は 409）
    stmts.push(db.prepare('UPDATE cases SET status = ?, assignee = ?, resolved_at = ? WHERE id = ? AND status = ?')
      .bind(next, assignee, next === 'resolved' ? now : null, row.id, String(body.expect || row.status)));
  }
  // 記録は同じトランザクションで、状態の更新が 1 行効いたときだけ追記する（changes() = 直前の UPDATE の件数）
  stmts.push(next
    ? db.prepare('INSERT INTO case_events (case_id, at, actor, kind, detail) SELECT ?, ?, ?, ?, ? WHERE changes() = 1').bind(row.id, now, who.email, next, note)
    : db.prepare('INSERT INTO case_events (case_id, at, actor, kind, detail) VALUES (?, ?, ?, ?, ?)').bind(row.id, now, who.email, 'note', note));
  const out = await db.batch(stmts);
  if (next && Number((out[0] && out[0].meta && out[0].meta.changes) ?? (out[0] && out[0].changes) ?? 0) !== 1) return json({ ok: false, error: 'stale' }, 409);
  log({ event: 'desk', ok: true, action, case: row.id });
  return json({ ok: true });
}

// 変更は同一 origin・JSON・独自ヘッダの 3 つがそろったときだけ（他サイトからの送信を拒否）
async function mutating(request, url) {
  if (request.headers.get('X-Desk') !== '1' || request.headers.get('Origin') !== url.origin || !(request.headers.get('Content-Type') || '').startsWith('application/json')) return { error: 'csrf', status: 403 };
  try { return { body: await request.json() }; } catch (err) { return { error: 'json', status: 400 }; }
}

/* 効果（買い手が自分の数字で価値を確かめる欄、売れる構造 S5）。直近 30 日、所属企業の受付だけ。
   受付件数 / 未解決 / 控えの結果不明 / 初回返信までの中央値（受付→最初の「返信した」記録）/ 解決までの中央値。 */
export async function metrics(db, tenants, now, days = 30) {
  const since = now - days * 86_400_000; const ph = tenants.map(() => '?').join(',');
  const rows = (await db.prepare(`SELECT c.id, c.created_at, c.status, c.mail_copy, c.resolved_at,
      (SELECT MIN(at) FROM case_events e WHERE e.case_id = c.id AND e.kind = 'replied') AS first_reply
    FROM cases c WHERE c.tenant IN (${ph}) AND c.created_at >= ?`).bind(...tenants, since).all()).results || [];
  const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const h = s.length >> 1; return s.length % 2 ? s[h] : Math.round((s[h - 1] + s[h]) / 2); };
  return {
    days, received: rows.length,
    open: rows.filter(r => r.status !== 'resolved').length,
    mail_unknown: rows.filter(r => r.mail_copy === 'unknown').length,
    replied: rows.filter(r => r.first_reply).length,
    first_reply_median_ms: med(rows.filter(r => r.first_reply).map(r => r.first_reply - r.created_at)),
    resolve_median_ms: med(rows.filter(r => r.resolved_at).map(r => r.resolved_at - r.created_at))
  };
}

function headers(extra = {}) {
  return { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", ...extra };
}
function json(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: headers({ 'Content-Type': 'application/json; charset=utf-8' }) }); }
function text(s, status) { return new Response(s, { status, headers: headers({ 'Content-Type': 'text/plain; charset=utf-8' }) }); }
function log(o) { try { console.log(JSON.stringify(o)); } catch (err) { /* ignore */ } }

/* 画面（依存なし）。文字は textContent だけで入れる（受付本文に HTML があっても実行しない）。 */
const PAGE = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>受付台帳</title>
<style>body{margin:0;font:15px/1.6 Inter,"Noto Sans JP",system-ui,sans-serif;background:#FAFAFA;color:#0A0A0A}header{padding:14px 20px;background:#0A0A0A;color:#FAFAFA;display:flex;gap:12px;align-items:center}header b{font-weight:700}header b i{color:#F715AC;font-style:normal}main{display:grid;grid-template-columns:minmax(280px,380px) 1fr;min-height:calc(100vh - 54px)}nav{border-right:1px solid #0A0A0A22;overflow:auto}nav .f{display:flex;gap:6px;padding:10px}nav .f button{border:1px solid #0A0A0A;background:#FAFAFA;border-radius:16px;padding:2px 10px;cursor:pointer}nav .f button[aria-pressed=true]{background:#0A0A0A;color:#FAFAFA}ul{list-style:none;margin:0;padding:0}li button{all:unset;display:block;box-sizing:border-box;width:100%;padding:10px 14px;border-top:1px solid #0A0A0A14;cursor:pointer}li button:hover,li button[aria-current=true]{background:#F9C6D9}li small{display:block}section{padding:20px;overflow:auto}pre{white-space:pre-wrap;background:#fff;border:1px solid #0A0A0A22;padding:12px;border-radius:8px}.acts{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.acts button{background:#0A0A0A;color:#FAFAFA;border:0;border-radius:6px;padding:6px 12px;cursor:pointer}.acts button.pk{background:#F715AC}textarea{width:100%;min-height:70px;box-sizing:border-box}.warn{color:#C10E89;font-weight:700}@media(max-width:760px){main{grid-template-columns:1fr}}</style></head>
<body><header><b>REY<i>Z</i> 受付台帳</b><span id="me"></span><span id="kpi" style="margin-left:auto"></span></header><main><nav><div class="f" id="filters"></div><ul id="list"></ul></nav><section id="detail"><p>左の一覧から受付を選んでください。</p></section></main>
<script>
const S={new:'新規',assigned:'対応中',replied:'返信済み',resolved:'解決'};let cur='',filter='';
const el=(t,p={},...c)=>{const e=document.createElement(t);for(const[k,v]of Object.entries(p))k==='on'?e.addEventListener('click',v):e.setAttribute(k,v);for(const x of c)e.append(x);return e};
const at=ms=>new Date(ms).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'});
const mail=v=>v.startsWith('accepted')?'控え送信済み':v==='unknown'?'控えの結果不明（受信箱を確認）':v==='failed'?'控え送信失敗':v==='sending'?'控え送信中':'控え未送信';
async function api(p,o){const r=await fetch('/api/desk'+p,o);return r.json()}
function filters(){const f=document.getElementById('filters');f.textContent='';for(const[k,v]of[['','すべて'],...Object.entries(S)])f.append(el('button',{'aria-pressed':String(filter===k),on:()=>{filter=k;filters();list()}},v))}
async function list(){const j=await api('/cases'+(filter?'?status='+filter:''));document.getElementById('me').textContent=j.me||'';const ul=document.getElementById('list');ul.textContent='';for(const c of j.cases||[]){const b=el('button',{'aria-current':String(c.id===cur),on:()=>show(c.id)},c.id+'　'+S[c.status],el('small',{},at(c.created_at)+'　'+c.type+'　'+c.name+(c.verified?'':'（未検証）')));if(c.mail_copy==='unknown'){b.append(el('small',{class:'warn'},mail(c.mail_copy)))}ul.append(el('li',{},b))}}
async function show(id){cur=id;list();const j=await api('/cases/'+id);if(!j.ok)return;const c=j.case,d=document.getElementById('detail');d.textContent='';
d.append(el('h2',{},c.id+'　'+S[c.status]),el('p',{},at(c.created_at)+'　'+c.type+(c.verified?'':'（未検証: 差出人は未確認）')),el('p',{class:c.mail_copy==='unknown'?'warn':''},mail(c.mail_copy)),
el('p',{},'お名前: '+c.name+(c.person?'　ご担当者: '+c.person:'')),el('p',{},'メール: '+c.email),el('pre',{},c.message||'（保持期間を過ぎたため削除済み）'),el('p',{},'担当: '+(c.assignee||'未割当')));
const note=el('textarea',{'aria-label':'メモ'});const acts=el('div',{class:'acts'});
const go=a=>async()=>{const r=await api('/cases/'+c.id,{method:'POST',headers:{'Content-Type':'application/json','X-Desk':'1'},body:JSON.stringify({action:a,expect:c.status,note:note.value})});if(!r.ok)alert(r.error==='stale'?'ほかの人が先に更新しました。表示を更新します。':'操作できませんでした: '+r.error);show(c.id)};
acts.append(el('button',{class:'pk',on:go('assign')},'自分が担当する'),el('button',{on:go('reply')},'返信した'),el('button',{on:go('resolve')},'解決'),el('button',{on:go('reopen')},'新規に戻す'),el('button',{on:go('note')},'メモを残す'));
d.append(note,acts,el('h3',{},'記録'));const ol=el('ol');for(const e of j.events)ol.append(el('li',{},at(e.at)+'　'+(e.actor==='system'?'自動':e.actor)+'　'+(K[e.kind]||e.kind)+(e.detail?'　'+(e.actor==='system'?dt(e.detail):e.detail):'')));d.append(ol);ai(c,d)}
const AS={on:'利用できます',off:'使っていません',stopped:'停止中（重大な誤りの報告による）'},OC={used:'そのまま使った',edited:'直して使った',rejected:'使わなかった'};
const post=(p,b)=>api(p,{method:'POST',headers:{'Content-Type':'application/json','X-Desk':'1'},body:JSON.stringify(b)});
async function ai(c,d){const st=(await api('/ai-status')).status||{};const s=st[c.tenant]||{state:'off'};const box=el('div');d.append(el('h3',{},'AI の返信下書き（送信はしません）'),el('p',{class:s.state==='stopped'?'warn':''},'状態: '+AS[s.state]+(s.state==='stopped'?'　'+at(s.since)+'から　範囲: '+(s.scope==='*'?'全企業':s.scope):'')),box);
const j=await api('/cases/'+c.id+'/ai');for(const x of j.drafts||[]){const t=el('textarea',{'aria-label':'下書き'});t.value=x.draft;const a=el('div',{class:'acts'});
if(!x.outcome)for(const o of['used','edited','rejected'])a.append(el('button',{on:async()=>{const r=await post('/cases/'+c.id+'/ai',{op:'decide',draft_id:x.id,outcome:o,edited_chars:o==='edited'?Math.abs(t.value.length-x.draft.length):0});if(!r.ok)alert('記録できませんでした: '+r.error);show(c.id)}},OC[o]));
a.append(el('button',{class:'pk',on:async()=>{const why=prompt('重大な誤りの内容（AI の下書きは直ちにこの企業で止まります）');if(!why)return;const r=await post('/cases/'+c.id+'/ai',{op:'report',draft_id:x.id,reason:why});if(!r.ok)alert('報告できませんでした: '+r.error);show(c.id)}},'重大な誤りを報告'));
box.append(el('p',{},at(x.created_at)+'　'+(x.guide_id?'案内文 '+x.guide_id+' を土台':'案内文なし（担当者が判断）')+(x.outcome?'　'+OC[x.outcome]:'')),t,el('p',{class:/^要確認/.test(x.reasons||'')?'warn':''},'根拠: '+(x.reasons||'—')),a)}
if(s.state==='on'&&c.message)box.append(el('div',{class:'acts'},el('button',{on:async()=>{const r=await post('/cases/'+c.id+'/ai',{op:'draft'});if(!r.ok)alert('下書きを作れませんでした: '+r.error);show(c.id)}},'下書きを作る')))}
const K={received:'受付',mail_copy:'控えメール',assigned:'担当',replied:'返信済み',resolved:'解決',note:'メモ',purged:'本文・連絡先を削除',ai_draft:'AI 下書き',ai_outcome:'AI 下書きの採否',ai_stop:'AI 下書きを停止'};
const dt=v=>v==='verified'?'検証済み':v==='unverified'?'未検証':v.startsWith('accepted')?'送信を受理':v==='failed'?'送信失敗':v==='unknown'?'結果不明':v==='unknown:stale'?'結果不明（送信中のまま10分）':v.startsWith('retention ')?'保持期間 '+v.slice(10).replace('d','日')+' 経過':v;
const dur=ms=>ms==null?'—':ms<3600000?Math.round(ms/60000)+'分':(ms/3600000).toFixed(1)+'時間';
async function kpi(){const k=await api('/metrics');if(!k.ok)return;document.getElementById('kpi').textContent='直近'+k.days+'日　受付 '+k.received+'件　未解決 '+k.open+'件　初回返信 中央値 '+dur(k.first_reply_median_ms)+'　解決 中央値 '+dur(k.resolve_median_ms)+(k.mail_unknown?'　控え結果不明 '+k.mail_unknown+'件':'')}
filters();list();kpi();
</script></body></html>`;
