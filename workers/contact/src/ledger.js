/* 受付台帳（Cloudflare D1, binding LEDGER）。docs/contact-pipeline.md §12、ADR-0017。
   - 受付と初期イベントを db.batch（D1 では 1 トランザクション）で一括確定してから受付番号を返す。
   - 同じ submission_key の再到着: 内容が同じなら同じ受付番号を返し、メールを再送しない。内容が違えば競合。
   - binding が無い環境では何もしない（従来どおりメールのみ。段階 1 の移行期間）。
   - 本文・連絡先はここにだけ保存し、ログには書かない。解決後 RETENTION_DAYS で本文・連絡先を消す（行と監査イベントは残す）。 */

export const KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const RETENTION_DAYS = 90;
const DAY = 86_400_000;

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
export async function recordCase(db, f, { now, verified, honeypot, rand }) {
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
      db.prepare('INSERT INTO cases (id, submission_key, content_hash, created_at, type, name, person, email, message, verified, honeypot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, key, hash, now, f.type, f.name, f.person, f.email, f.message, verified ? 1 : 0, honeypot ? 1 : 0),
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
    return { stored: false, error: String(err).slice(0, 200) };
  }
}

// 再到着の判定。控えが明示的に失敗していた受付だけ、呼び出し側が控えを送り直す（unknown は送信済みの可能性があるので送らない）
function same(prior, hash) {
  if (prior.content_hash !== hash) return { stored: false, conflict: true };
  return { stored: true, receipt: prior.id, duplicate: true, resend: prior.mail_copy === 'failed' };
}

// 控えメールの送信結果を記録する（accepted = Gmail が受理。受信トレイ到達とは別）
export async function recordMail(db, id, now, result) {
  if (!db || !id) return;
  const v = result.ok ? `accepted:${result.id || ''}` : (result.status ? 'failed' : 'unknown');
  try {
    await db.batch([
      db.prepare('UPDATE cases SET mail_copy = ? WHERE id = ?').bind(v, id),
      db.prepare("INSERT INTO case_events (case_id, at, actor, kind, detail) VALUES (?, ?, 'system', 'mail_copy', ?)").bind(id, now, v)
    ]);
  } catch (err) { /* 台帳の追記失敗は受付を止めない（ログは呼び出し側） */ }
}

// 保持期間を過ぎた解決済み案件の本文・連絡先を消す（scheduled）。行と監査イベントは残す
export async function purgeExpired(db, now) {
  if (!db) return { purged: 0 };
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
