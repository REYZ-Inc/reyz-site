-- 段階2a AI 返信下書き（段階2_AI返信下書き_実装設計 3.1〜3.3、停止条件は 2者合意 2026-12-13）。本番では AI_DRAFTS=on にするまで使われない。
-- 承認済み案内文: AI は「どの案内文が合うか」を返し、下書きは案内文を土台にする。取消は行を消さず revoked_at を入れる。
CREATE TABLE IF NOT EXISTS guides (
  id          TEXT PRIMARY KEY,
  tenant      TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  conditions  TEXT NOT NULL DEFAULT '',        -- 適用条件（人が読む文）
  version     INTEGER NOT NULL DEFAULT 1,
  approved_by TEXT NOT NULL,                   -- 企業の権限者のメール
  approved_at INTEGER NOT NULL,
  revoked_at  INTEGER
);
CREATE INDEX IF NOT EXISTS guides_tenant ON guides(tenant, revoked_at);
-- 下書き: 送らない。担当者の採否（used / edited / rejected）と直した量を記録して、比較と停止判断に使う。
CREATE TABLE IF NOT EXISTS ai_drafts (
  id          TEXT PRIMARY KEY,
  case_id     TEXT NOT NULL,
  tenant      TEXT NOT NULL,
  model       TEXT NOT NULL,                   -- 出所（担当者には伏せる場合も記録は残す）
  guide_id    TEXT,                            -- 土台にした案内文（無ければ NULL＝「担当者が判断」）
  draft       TEXT NOT NULL,
  reasons     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  created_by  TEXT NOT NULL,                   -- 下書きを作らせた担当者
  outcome     TEXT,                            -- used / edited / rejected
  edited_chars INTEGER,
  decided_by  TEXT,
  decided_at  INTEGER
);
CREATE INDEX IF NOT EXISTS ai_drafts_case ON ai_drafts(case_id, created_at);
-- 停止: 重大な誤りの報告1件で即時停止。scope は企業 ID、全企業は '*'。再開は原因・是正・反証試験・証拠・承認者がそろった時だけ。
CREATE TABLE IF NOT EXISTS ai_stops (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  scope       TEXT NOT NULL,
  stopped_at  INTEGER NOT NULL,
  reported_by TEXT NOT NULL,
  case_id     TEXT,
  draft_id    TEXT,
  reason      TEXT NOT NULL,
  resumed_at  INTEGER,
  resumed_by  TEXT,
  resume_evidence TEXT                          -- JSON: {cause, fix, test, evidence}
);
CREATE INDEX IF NOT EXISTS ai_stops_scope ON ai_stops(scope, resumed_at);
