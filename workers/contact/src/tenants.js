/* 利用企業の登録の読み先（2者合意版 5章「企業数の拡張」）。
   正本は D1 の表 tenants（migrations/0002_tenants.sql）。環境変数 TENANTS（JSON）は移行期間の読み先で、同じ ID は表が優先。
   表は isolate ごとに TTL_MS だけ覚える（登録解除・鍵の取消は最長 TTL_MS で効く）。表が無い・読めない時は環境変数だけで動く。 */
export const TTL_MS = 30_000;
let cache = { at: 0, rows: null };
export function resetTenantCache() { cache = { at: 0, rows: null }; }

export function tenantMap(env) {
  if (env.TENANTS_MAP && typeof env.TENANTS_MAP === 'object') return env.TENANTS_MAP;
  try { const m = JSON.parse(env.TENANTS || '{}'); return m && typeof m === 'object' ? m : {}; } catch (err) { return {}; }
}

export async function withTenants(env, now) {
  let base = {}; try { const m = JSON.parse(env.TENANTS || '{}'); if (m && typeof m === 'object') base = m; } catch (err) { /* 壊れた環境変数は空として扱う */ }
  let rows = cache.rows;
  if (env.LEDGER && (!rows || now - cache.at >= TTL_MS)) {
    try {
      const r = await env.LEDGER.prepare('SELECT id, data FROM tenants').all();
      rows = (r && r.results) || [];
      cache = { at: now, rows };
    } catch (err) {
      // 表がまだ無い（移行前）なら環境変数だけ。それ以外の失敗は直前の表を使い続ける（無ければ環境変数だけ）
      if (!/no such table/i.test(String(err))) rows = cache.rows; else { rows = []; cache = { at: now, rows }; }
    }
  }
  const map = { ...base };
  for (const row of rows || []) {
    try { const t = JSON.parse(row.data); if (t && typeof t === 'object') map[row.id] = t; } catch (err) { map[row.id] = { disabled: true }; }   // 壊れた行はその企業を止める（環境変数の古い設定へ戻さない）
  }
  return { ...env, TENANTS_MAP: map };
}
