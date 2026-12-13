-- 利用企業の登録（2者合意版 5章「企業数の拡張」）。環境変数 TENANTS（1 変数 5 KB の上限＝数十社で尽きる）に代わる正本。
-- data は環境変数 TENANTS の 1 社分と同じ形の JSON: {"origins": [...], "mail_to": "...", "name": "...", "secret_env": "...", "action": "...", "disabled": true?, "server_keys": [{"kid","x","revoked"?}]}
-- 同じ ID が環境変数にもあれば、この表が優先（環境変数は移行期間の読み先）。値の検証は Worker 側（resolveTenant / findKey）で毎回行う。
CREATE TABLE IF NOT EXISTS tenants (
  id         TEXT PRIMARY KEY,                -- 企業 ID（英小文字・数字・-、2〜40 文字）
  data       TEXT NOT NULL,                   -- 1 社分の設定（JSON）
  updated_at INTEGER NOT NULL                 -- epoch ms
);
CREATE TABLE IF NOT EXISTS tenant_events (
  tenant_id TEXT NOT NULL,
  at        INTEGER NOT NULL,
  actor     TEXT NOT NULL,                    -- 変更した人・仕組み
  kind      TEXT NOT NULL,                    -- created / updated / disabled / key_added / key_revoked
  detail    TEXT NOT NULL DEFAULT ''          -- 秘密は書かない（公開鍵の kid・変更した項目名だけ）
);
CREATE INDEX IF NOT EXISTS tenant_events_tenant ON tenant_events(tenant_id, at);
