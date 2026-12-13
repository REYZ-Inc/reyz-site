/* 受付台帳（Cloudflare D1, binding LEDGER）。docs/contact-pipeline.md §12、ADR-0017。
   - 受付と初期イベントを db.batch（D1 では 1 トランザクション）で一括確定してから受付番号を返す。
   - 同じ submission_key の再到着: 内容が同じなら同じ受付番号を返し、メールを再送しない。内容が違えば競合。
   - binding が無い環境では何もしない（従来どおりメールのみ。段階 1 の移行期間）。
   - 本文・連絡先はここにだけ保存し、ログには書かない。解決後 RETENTION_DAYS で本文・連絡先を消す（行と監査イベントは残す）。 */

export const KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const RETENTION_DAYS = 90;
export const STALE_MS = 10 * 60_000;   // 控えの送信を始めてから結果が記録されないまま 10 分 → 結果不明として担当画面・監視に出す（再送はしない）
const DAY = 86_400_000;
const changed = r => Number((r && r.meta && r.meta.changes) ?? (r && r.changes) ?? 0);   // D1 は meta.changes、node:sqlite は changes

export async function tokenDigest(token) {
  if (!token) return null;
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('turnstile:' + token));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function contentHash(f) {
  const s = JSON.stringify([f.type, f.name, f.person, f.email, f.message]);
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// 受付番号: R-YYYYMMDD-XXXXXXXX（JST 日付 ＋ 推測困難な 8 文字。紛らわしい文字を除いた 32 種）
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function newReceipt(ms, rand = n => crypto.getRandomValues(new Uint8Array(n))) {
  const d = new Date(ms + 9 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
  const r = [...rand(8)].map(b => ALPHA[b % 32]).join('');
  return `R-${d}-${r}`;
}

/* 受付を確定する。戻り値:
   { stored: true, receipt, duplicate: false }   新規に保存
   { stored: true, receipt, duplicate: true }    同じ送信操作の再到着（メールは送らない）
   { stored: false, conflict: true }             同じキーで内容が違う
   { stored: false, error }                      台帳に書けなかった（呼び出し側はメールで受付を続ける） */
export async function recordCase(db, f, { now, verified, honeypot, rand, tenant = 'reyz', tokenHash = null }) {
  if (!db) return { stored: false, skipped: true };
  const key = KEY_RE.test(f.submission_key || '') ? f.submission_key : null;
  const hash = await contentHash(f);
  try {
    if (key) {
      const prior = await db.prepare('SELECT id, content_hash, mail_copy FROM cases WHERE submission_key = ?').bind(key).first();
      if (prior) return same(prior, hash);
    }
    const id = newReceipt(now, rand);
    await db.batch([
      db.prepare('INSERT INTO cases (id, tenant, submission_key, content_hash, token_hash, created_at, type, name, person, email, message, verified, honeypot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, tenant, key, hash, tokenHash, now, f.type, f.name, f.person, f.email, f.message, verified ? 1 : 0, honeypot ? 1 : 0),
      db.prepare("INSERT INTO case_events (case_id, at, actor, kind, detail) VALUES (?, ?, 'system', 'received', ?)")
        .bind(id, now, verified ? 'verified' : 'unverified')
    ]);
    return { stored: true, receipt: id, duplicate: false };
  } catch (err) {
    // 並行して同じキーが先に確定した（UNIQUE 違反）: 確定済みの行で判定し直す
    if (key && /UNIQUE/i.test(String(err))) {
      const prior = await db.prepare('SELECT id, content_hash, mail_copy FROM cases WHERE submission_key = ?').bind(key).first().catch(() => null);
      if (prior) return same(prior, hash);
    }
    // 同じ検証済みトークンが別の受付で確定済み（再利用）: 受け付けない
    if (tokenHash && /UNIQUE/i.test(String(err))) {
      const used = await db.prepare('SELECT id FROM cases WHERE token_hash = ?').bind(tokenHash).first().catch(() => null);
      if (used) return { stored: false, replay: true };
    }
    return { stored: false, error: String(err).slice(0, 200) };
  }
}

/* 再到着の判定。控えの送信がまだ始まっていない（pending）か、明示的に失敗した（failed）受付だけ、呼び出し側が claimMail で
   送信権を取ってから控えを送る。sending / unknown は Gmail が受理済みの可能性があるので送らない（二重送信を起こさない）。 */
function same(prior, hash) {
  if (prior.content_hash !== hash) return { stored: false, conflict: true };
  return { stored: true, receipt: prior.id, duplicate: true, resend: prior.mail_copy === 'pending' || prior.mail_copy === 'failed' };
}

/* 読むだけの重複照会（レート制限より前に呼ぶ: 同じ送信操作の再到着が 429 にならないように）。
   戻り値: null（照会できない／該当なし） / { conflict: true } / { receipt, resend } */
export async function lookupDuplicate(db, f, tenant = 'reyz') {
  if (!db || !KEY_RE.test(f.submission_key || '')) return null;
  try {
    const prior = await db.prepare('SELECT id, tenant, content_hash, mail_copy, verified FROM cases WHERE submission_key = ?').bind(f.submission_key).first();
    if (!prior) return null;
    if (prior.tenant !== tenant) return { conflict: true };   // 別の企業の受付の送信キーは使えない
    const r = same(prior, await contentHash(f));
    return r.conflict ? { conflict: true } : { receipt: r.receipt, resend: r.resend, verified: prior.verified === 1 };
  } catch (err) { return null; }
}

/* 控えを送る権利を 1 回だけ取る（条件付き UPDATE。並行した再到着のうち 1 つだけが true）。
   true を得た呼び出しだけが Gmail へ送り、結果を recordMail で書く。 */
export async function claimMail(db, id, now) {
  if (!db || !id) return true;   // 台帳なし: 従来どおり送る
  try {
    const r = await db.prepare("UPDATE cases SET mail_copy = 'sending', mail_at = ? WHERE id = ? AND mail_copy IN ('pending', 'failed')").bind(now, id).run();
    return changed(r) === 1;
  } catch (err) { return true; }  // 台帳に書けないときは受付を落とさない方を選ぶ（従来動作と同じ）
}

// 控えメールの送信結果を記録する（accepted = Gmail が受理。受信トレイ到達とは別）
export async function recordMail(db, id, now, result) {
  if (!db || !id) return;
  const v = result.ok ? `accepted:${result.id || ''}` : (result.status ? 'failed' : 'unknown');
  try {
    await db.batch([
      db.prepare("UPDATE cases SET mail_copy = ?, mail_at = ? WHERE id = ? AND mail_copy = 'sending'").bind(v, now, id),
      db.prepare("INSERT INTO case_events (case_id, at, actor, kind, detail) VALUES (?, ?, 'system', 'mail_copy', ?)").bind(id, now, v)
    ]);
  } catch (err) { /* 台帳の追記失敗は受付を止めない（ログは呼び出し側） */ }
}

// 保持期間を過ぎた解決済み案件の本文・連絡先を消す（scheduled）。行と監査イベントは残す
export async function purgeExpired(db, now) {
  if (!db) return { purged: 0 };
  await db.prepare('DELETE FROM nonces WHERE at < ?').bind(now - DAY).run().catch(() => null);   // 署名の nonce（有効期間 300 秒）の記録は 1 日で消す
  const cutoff = now - RETENTION_DAYS * DAY;
  const rows = await db.prepare("SELECT id FROM cases WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ? AND purged_at IS NULL LIMIT 500").bind(cutoff).all();
  const ids = (rows.results || []).map(r => r.id);
  if (!ids.length) return { purged: 0 };
  const stmts = [];
  for (const id of ids) {
    stmts.push(db.prepare("UPDATE cases SET name = '', person = '', email = '', message = '', purged_at = ? WHERE id = ?").bind(now, id));
    stmts.push(db.prepare("INSERT INTO case_events (case_id, at, actor, kind, detail) VALUES (?, ?, 'system', 'purged', ?)").bind(id, now, `retention ${RETENTION_DAYS}d`));
  }
  await db.batch(stmts);
  return { purged: ids.length };
}

/* 控えの結果が分からない受付を見つける（scheduled）。sending のまま STALE_MS を過ぎた行を unknown にし、監査イベントを 1 回だけ残す。
   再送はしない（Gmail が受理済みの可能性がある）。担当画面と監視が件数を出し、人が受信箱を確かめる。 */
export async function flagStale(db, now) {
  if (!db) return { stale: 0, unknown: 0 };
  const rows = await db.prepare("SELECT id FROM cases WHERE mail_copy = 'sending' AND mail_at < ? LIMIT 500").bind(now - STALE_MS).all();
  const ids = (rows.results || []).map(r => r.id);
  if (ids.length) {
    const stmts = [];
    for (const id of ids) {
      stmts.push(db.prepare("UPDATE cases SET mail_copy = 'unknown' WHERE id = ? AND mail_copy = 'sending'").bind(id));
      stmts.push(db.prepare("INSERT INTO case_events (case_id, at, actor, kind, detail) VALUES (?, ?, 'system', 'mail_copy', 'unknown:stale')").bind(id, now));
    }
    await db.batch(stmts);
  }
  const u = await db.prepare("SELECT COUNT(*) AS n FROM cases WHERE mail_copy = 'unknown' AND status <> 'resolved'").first();
  return { stale: ids.length, unknown: Number(u && u.n || 0) };
}
