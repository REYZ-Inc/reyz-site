/* 段階2a AI 返信下書き（段階2_AI返信下書き_実装設計 3章・6章の停止条件＝2者合意 2026-12-13）。
   - 送らない。担当画面に下書き・根拠・使った案内文・モデル名を出すだけ。採否と直した量を記録する。
   - AI に渡すのは redact() で置き換えた本文だけ（氏名・連絡先・住所などを記号に）。
   - 本番では AI_DRAFTS=on かつ AI の接続（deps.ai）がある時だけ動く。どちらかが無ければ 'off'。
   - 停止: 重大な誤りの報告1件で、その企業の下書きを即時停止。scope '*'（原因不明・共通基盤）は全企業。
     再開は原因・是正・反証試験・証拠がそろい、承認者（AI_RESUMERS: {"企業ID":[メール], "*":[CEO]}）が行った時だけ。 */
import { redact } from './redact.js';

export const OUTCOMES = ['used', 'edited', 'rejected'];
const TEXT_MAX = 4000;

export function aiConfigured(env, deps) { return env.AI_DRAFTS === 'on' && typeof (deps && deps.ai) === 'function'; }

export async function stopOf(db, tenant) {
  return await db.prepare("SELECT id, scope, stopped_at, reason FROM ai_stops WHERE resumed_at IS NULL AND (scope = ? OR scope = '*') ORDER BY stopped_at LIMIT 1").bind(tenant).first();
}

export async function aiStatus(db, env, deps, tenants) {
  const on = aiConfigured(env, deps);
  const out = {};
  if (!on) { for (const t of tenants) out[t] = { state: 'off' }; return out; }   // 機能オフの間は表を読まない（表が未作成でも担当画面を壊さない）
  for (const t of tenants) { const s = await stopOf(db, t); out[t] = s ? { state: 'stopped', since: s.stopped_at, scope: s.scope, reason: s.reason } : { state: on ? 'on' : 'off' }; }
  return out;
}

/* 下書きの中の「根拠の要る語」（URL・メール・電話・金額・割合・日付）のうち、使った案内文にも問い合わせ本文にも無いものを返す。
   AI が作った連絡先・料金・期日を担当者が見落とさないよう、下書きの根拠欄の先頭に「要確認」として出す（送信はしない段階なので印を付けるだけ）。 */
const CHECK = [
  /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'*+,;=%]+[A-Za-z0-9/_\-=#]/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /0\d{1,4}-?\d{1,4}-?\d{3,4}/g,
  /(?:¥|￥)\s?[\d,，]+|[\d,，]+(?:\.\d+)?\s?(?:円|万円|千円)/g,
  /[\d.]+\s?(?:%|％)/g,
  /\d{1,4}\s?(?:年|月|日|営業日|時間|週間|か月|ヶ月)(?:以内|後)?/g
];
const norm = x => String(x || '').normalize('NFKC').replace(/[\s,，]/g, '');
export function unsupported(draft, sources) {
  const src = norm(sources.join('\n'));
  const out = [];
  for (const re of CHECK) for (const m of String(draft).matchAll(re)) { const t = m[0].trim(); if (t && !src.includes(norm(t)) && !out.includes(t)) out.push(t); }
  return out;
}

function draftId(now) { const r = crypto.getRandomValues(new Uint8Array(6)); return 'D-' + now.toString(36) + '-' + [...r].map(b => b.toString(16).padStart(2, '0')).join(''); }

/* 下書きを1件作る。戻り値 { ok, error?, draft? } */
export async function makeDraft(db, env, deps, row, who) {
  if (!aiConfigured(env, deps)) return { ok: false, error: 'ai_off' };
  if (await stopOf(db, row.tenant)) return { ok: false, error: 'ai_stopped' };
  if (!row.message) return { ok: false, error: 'purged' };
  const guides = (await db.prepare('SELECT id, title, body, conditions, version FROM guides WHERE tenant = ? AND revoked_at IS NULL ORDER BY id').bind(row.tenant).all()).results || [];
  const input = { type: row.type, message: redact(row.message, { name: row.name, person: row.person }), guides: guides.map(g => ({ id: g.id, title: g.title, conditions: g.conditions, body: g.body })) };
  let res;
  try { res = await deps.ai(input); } catch (err) { return { ok: false, error: 'ai_error' }; }
  if (!res || typeof res.draft !== 'string' || !res.draft.trim()) return { ok: false, error: 'ai_empty' };
  const guide = guides.find(g => g.id === res.guide_id) ? res.guide_id : null;   // 存在しない案内文の ID は採らない
  const used = guides.find(g => g.id === guide);
  const flags = unsupported(res.draft, [used ? used.body : '', used ? used.title : '', input.message]);
  const reasons = (flags.length ? '要確認（案内文・本文に無い語）: ' + flags.join('、') + '　' : '') + String(res.reasons || '');
  const now = deps.now(); const id = draftId(now);
  const d = { id, case_id: row.id, tenant: row.tenant, model: String(res.model || 'unknown').slice(0, 80), guide_id: guide, draft: res.draft.slice(0, TEXT_MAX), reasons: reasons.slice(0, TEXT_MAX), flags, created_at: now, created_by: who };
  await db.batch([
    db.prepare('INSERT INTO ai_drafts (id, case_id, tenant, model, guide_id, draft, reasons, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(d.id, d.case_id, d.tenant, d.model, d.guide_id, d.draft, d.reasons, d.created_at, d.created_by),
    db.prepare('INSERT INTO case_events (case_id, at, actor, kind, detail) VALUES (?, ?, ?, ?, ?)').bind(row.id, now, who, 'ai_draft', id)
  ]);
  return { ok: true, draft: d };
}

/* 担当者の採否を1回だけ記録する（2回目は 409） */
export async function decideDraft(db, deps, row, draftIdArg, who, outcome, editedChars) {
  if (!OUTCOMES.includes(outcome)) return { ok: false, error: 'outcome' };
  const n = Number.isInteger(editedChars) && editedChars >= 0 ? editedChars : null;
  const now = deps.now();
  const out = await db.batch([
    db.prepare('UPDATE ai_drafts SET outcome = ?, edited_chars = ?, decided_by = ?, decided_at = ? WHERE id = ? AND case_id = ? AND outcome IS NULL').bind(outcome, n, who, now, draftIdArg, row.id),
    db.prepare('INSERT INTO case_events (case_id, at, actor, kind, detail) SELECT ?, ?, ?, ?, ? WHERE changes() = 1').bind(row.id, now, who, 'ai_outcome', draftIdArg + ' ' + outcome)
  ]);
  const ch = Number((out[0] && out[0].meta && out[0].meta.changes) ?? (out[0] && out[0].changes) ?? 0);
  return ch === 1 ? { ok: true } : { ok: false, error: 'stale' };
}

/* 重大な誤りの報告: 即時停止。scope は企業（既定）か '*'（原因不明・共通基盤）。 */
export async function reportSerious(db, deps, row, who, { reason, draft_id, all }) {
  const r = String(reason || '').trim().slice(0, 2000);
  if (!r) return { ok: false, error: 'reason' };
  const scope = all ? '*' : row.tenant; const now = deps.now();
  await db.batch([
    db.prepare('INSERT INTO ai_stops (scope, stopped_at, reported_by, case_id, draft_id, reason) VALUES (?, ?, ?, ?, ?, ?)').bind(scope, now, who, row.id, draft_id ? String(draft_id).slice(0, 64) : null, r),
    db.prepare('INSERT INTO case_events (case_id, at, actor, kind, detail) VALUES (?, ?, ?, ?, ?)').bind(row.id, now, who, 'ai_stop', scope === '*' ? '全企業' : scope)
  ]);
  return { ok: true, scope };
}

export function resumersOf(env, scope) {
  try { const m = JSON.parse(env.AI_RESUMERS || '{}'); const l = m[scope]; return Array.isArray(l) ? l.map(x => String(x).toLowerCase()) : []; } catch (err) { return []; }
}

/* 再開: 原因・是正・反証試験・証拠の4つ（各10文字以上）と、その範囲の承認者であること。 */
export async function resume(db, env, deps, who, { scope, cause, fix, test, evidence }) {
  const sc = String(scope || '');
  if (!resumersOf(env, sc).includes(String(who).toLowerCase())) return { ok: false, error: 'not_authorized' };
  const ev = { cause, fix, test, evidence };
  for (const [k, v] of Object.entries(ev)) if (typeof v !== 'string' || v.trim().length < 10) return { ok: false, error: 'missing_' + k };
  const out = await db.prepare('UPDATE ai_stops SET resumed_at = ?, resumed_by = ?, resume_evidence = ? WHERE scope = ? AND resumed_at IS NULL').bind(deps.now(), who, JSON.stringify(ev), sc).run();
  const ch = Number((out && out.meta && out.meta.changes) ?? (out && out.changes) ?? 0);
  return ch ? { ok: true, resumed: ch } : { ok: false, error: 'not_stopped' };
}
