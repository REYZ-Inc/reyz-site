-- 受付台帳（docs/contact-pipeline.md §12、ADR-0017）。正本はこの D1。本文・連絡先は解決後 90 日で削除（scheduled）。
CREATE TABLE IF NOT EXISTS cases (
  id             TEXT PRIMARY KEY,               -- 受付番号（R-YYYYMMDD-XXXXXXXX）
  tenant         TEXT NOT NULL DEFAULT 'reyz',   -- 利用企業（同じ型を他社サイトへ提供するときの分離単位。担当画面は所属企業の行だけ見せる）
  submission_key TEXT UNIQUE,                    -- フォームの送信操作ごとのキー（同じ操作の再到着を同じ受付にする）
  content_hash   TEXT NOT NULL,                  -- 確認済み内容の SHA-256（同じキーで内容が違えば競合）
  token_hash     TEXT UNIQUE,                    -- 検証済み Turnstile トークンの SHA-256。同じトークンでの 2 件目の受付を台帳で原子的に拒む（Turnstile の再利用検知は即時でないため）
  created_at     INTEGER NOT NULL,               -- epoch ms
  type           TEXT NOT NULL,
  name           TEXT NOT NULL,
  person         TEXT NOT NULL DEFAULT '',
  email          TEXT NOT NULL,
  message        TEXT NOT NULL,
  verified       INTEGER NOT NULL,               -- Turnstile 検証済み 1 / 未検証 0（メール所有確認とは別）
  honeypot       INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'new',    -- new / assigned / replied / resolved
  assignee       TEXT NOT NULL DEFAULT '',
  mail_copy      TEXT NOT NULL DEFAULT 'pending',-- pending（未着手）/ sending（送信権取得済み）/ accepted:<gmail id> / failed / unknown（結果不明。再送しない）
  mail_at        INTEGER,                        -- mail_copy を最後に変えた時刻（sending の滞留判定）
  resolved_at    INTEGER,
  purged_at      INTEGER                         -- 本文・連絡先を削除した時刻（行は監査のため残す）
);
CREATE INDEX IF NOT EXISTS cases_status ON cases(tenant, status, created_at);
CREATE TABLE IF NOT EXISTS case_events (
  case_id  TEXT NOT NULL REFERENCES cases(id),
  at       INTEGER NOT NULL,
  actor    TEXT NOT NULL,                        -- system / 担当者の識別子
  kind     TEXT NOT NULL,                        -- received / mail_copy / assigned / replied / resolved / purged
  detail   TEXT NOT NULL DEFAULT ''              -- 本文・連絡先は書かない
);
CREATE INDEX IF NOT EXISTS case_events_case ON case_events(case_id, at);
CREATE TABLE IF NOT EXISTS nonces (
  tenant TEXT NOT NULL,                          -- サーバー間受付（RFC 9421 署名）の企業
  nonce  TEXT NOT NULL,                          -- 署名パラメータの nonce。同じ nonce の 2 回目は拒む
  at     INTEGER NOT NULL,                       -- 消費した時刻（1 日より古いものは scheduled で削除。署名の有効期間は最大 300 秒）
  PRIMARY KEY (tenant, nonce)
);
