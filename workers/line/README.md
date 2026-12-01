# REYZ LINE 受け口 Worker（reyz.inc/api/line/*）

CEO（HØLY）が REYZ の LINE 公式アカウントへ送ったメッセージで、Claude の作業を即時に起動する社内用の受け口。サイトの導線ではない（DEC-20261027-18 とは別）。依存ライブラリなし。

CEO の指示（2026-12-01）: 「LINEを途切れることなく監視し、基本的には俺のアカウント(HØLY）に対してのみ自動で対応せよ」「即レスだ」「俺がチャットしたら自動で挙動できるようにしろ」。

## 流れ

```
HØLY → LINE 公式アカウント → LINE が Webhook を送る
POST /api/line/webhook
  → x-line-signature を検証（HMAC-SHA256、チャネルシークレット、生のボディ）。違えば 401
  → 送信者が OWNER_USER_ID（HØLY）のテキストだけを扱う。ほかの人・画像など・グループ・再送は何もしない（返信もしない）
  → 200 を先に返し、続けて
       ① Reply API で「受け取りました。対応します。」（Reply は無料枠に数えない）
       ② Claude の定期タスクを /fire で起動し、本文を渡す
Claude の作業 → POST /api/line/push（Authorization: Bearer PUSH_TOKEN）→ Push API で HØLY に結果（送り先は HØLY に固定）
GET  /api/line/health → { ok:true, ready }   ready = 6 つの secret がすべてある
```

記録（Workers Logs）には本文を残さない。種別・結果・文字数・所要時間だけ。

## 設定（秘密はすべて GitHub Secrets が正本。environment `cloudflare`）

| GitHub Secret | Worker secret | 中身 | 用意する人 |
|---|---|---|---|
| `LINE_CHANNEL_SECRET` | `LINE_CHANNEL_SECRET` | Messaging API チャネルのチャネルシークレット | CEO |
| `LINE_CHANNEL_ACCESS_TOKEN` | `LINE_CHANNEL_ACCESS_TOKEN` | チャネルアクセストークン（長期） | CEO |
| `LINE_OWNER_USER_ID` | `OWNER_USER_ID` | HØLY の userId（U で始まる 33 文字） | CEO |
| `CLAUDE_ROUTINE_ID` | `CLAUDE_ROUTINE_ID` | 起動する定期タスクの ID（`trig_…`） | Claude が作成済み |
| `CLAUDE_ROUTINE_TOKEN` | `CLAUDE_ROUTINE_TOKEN` | その定期タスクの API トークン（`sk-ant-oat01-…`、表示は 1 回だけ） | CEO |
| `LINE_PUSH_TOKEN` | `PUSH_TOKEN` | Claude の作業が結果を返すときの鍵（長いランダム文字列）。Claude の環境の秘密 `LINE_PUSH_TOKEN` にも同じ値 | CEO |

1 つでも欠けると `ready=false` で、Webhook は 503 を返し何もしない（Fail-Closed）。

## 手順

1. LINE 公式アカウントを作り、LINE Official Account Manager で Messaging API を有効にする（LINE ビジネス ID が要る。LINE Developers コンソールから直接は作れない）。
2. LINE Developers コンソールのチャネルで、チャネルシークレットとチャネルアクセストークン（長期）を GitHub Secrets に登録する。
3. Webhook URL に `https://reyz.inc/api/line/webhook` を入れ、「Webhook の利用」をオン。LINE Official Account Manager の応答設定で「応答メッセージ」をオフ（自動の定型返信と二重にしない）。
4. claude.ai/code/routines で定期タスク「LINE（HØLY）からの即時起動」を開き、トリガーに API を追加してトークンを生成し、`CLAUDE_ROUTINE_TOKEN` に登録する。
5. HØLY の userId を `LINE_OWNER_USER_ID` に登録する（取り方は下の未確認を参照）。
6. このディレクトリの変更が main に入ると `.github/workflows/line-worker.yml` が配備し、secret を同期し、health を確かめる。

## 未確認（確かめる作業として残す）

- HØLY の userId の取り方: LINE Developers コンソールのチャネル基本設定に、管理者本人の「あなたのユーザー ID」が出ると理解しているが、2026-12-01 時点で画面では未確認。
- 応答トークン（replyToken）の有効時間の数値: 公式リファレンスの該当節を未読。期限切れ・使用済みは無効になることだけ確認済み。
- /fire から Claude の作業が始まるまでの秒数: 公式に記載なし。/fire は試験提供（experimental-cc-routine-2026-04-01）。1 つの定期タスクで 1 時間 30 回、アカウントで 1 時間 100 回まで。
- この定期タスクは既存のセッションに結び付けてある。/fire が既存のセッションを再開するのか、新しいセッションを作るのかは、配備後の 1 回目で確かめる。
- LINE 公式アカウントの料金: コミュニケーションプランは月 0 円・200 通（Push は数える、Reply は数えない）。2026-12-01 に lycbiz.com で確認。

## テスト

```
cd workers/line && node --test        # 署名・HØLY 限定・再送・push の送り先固定・未設定時 503 など 9 件
npx --yes wrangler@4.142.0 deploy --dry-run --outdir /tmp/wr-out
```
