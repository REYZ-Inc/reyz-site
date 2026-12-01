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
       ② Claude の定期タスク「LINE（HØLY）からの即時対応」を /fire で起動し、本文を渡す（毎回新しい作業者が立つ）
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
| `CLAUDE_ROUTINE_ID` | `CLAUDE_ROUTINE_ID` | 起動する定期タスクの ID（`trig_01E9jHPZfV83GCuGXtZH7XTu`、ID は秘密ではない） | Claude が作成済み |
| `CLAUDE_ROUTINE_TOKEN` | `CLAUDE_ROUTINE_TOKEN` | その定期タスクの API トークン（`sk-ant-oat01-…`、表示は 1 回だけ） | CEO |
| `LINE_PUSH_TOKEN` | `PUSH_TOKEN` | Claude の作業が結果を返すときの鍵（長いランダム文字列）。Claude の環境の秘密 `LINE_PUSH_TOKEN` にも同じ値 | CEO |

1 つでも欠けると `ready=false` で、Webhook は 503 を返し何もしない（Fail-Closed）。

## 手順

1. LINE 公式アカウントを作り、LINE Official Account Manager で Messaging API を有効にする（LINE ビジネス ID が要る。LINE Developers コンソールから直接は作れない）。
2. LINE Developers コンソールのチャネルで、チャネルシークレットとチャネルアクセストークン（長期）を GitHub Secrets に登録する。
3. Webhook URL に `https://reyz.inc/api/line/webhook` を入れ、「Webhook の利用」をオン。LINE Official Account Manager の応答設定で「応答メッセージ」をオフ（自動の定型返信と二重にしない）。
4. claude.ai/code/routines で定期タスク「LINE（HØLY）からの即時対応」を開き、トリガーに API を追加してトークンを生成し、`CLAUDE_ROUTINE_TOKEN` に登録する。
5. HØLY の userId を `LINE_OWNER_USER_ID` に登録する（取り方は下の未確認を参照）。
6. このディレクトリの変更が main に入ると `.github/workflows/line-worker.yml` が配備し、secret を同期し、health を確かめる。

## 方式を選んだ理由（2026-12-01 比較と実測）

| 方式 | HØLY への速さ | HØLY 以外の受信 | Mac が止まった時 |
|---|---|---|---|
| 公式アカウント＋毎回新しい作業者（採用） | 起動から最初の返信まで約 20 秒（実測: 06:20:36Z 起動 → 06:20:56Z 返信） | 受け取れない | 動き続ける |
| 公式アカウント＋特定の 1 スレッドを起こす | 受け付けは 0.04 秒（実測）。そのスレッドが作業中なら終わるまで待つ | 受け取れない | 動き続ける |
| Mac 版 LINE の画面を見る | 確認は最短 1 分おき。2026-12-01 はバックグラウンドで画面が取れない | 受け取れる | 止まる |
| サブ iPhone のミラーリング | 確認は最短 1 分おき | 受け取れる | 止まる |
| Mac の通知を読み取る | 秒単位（推論） | 受け取れる | 止まる。macOS 15 から通知の記録は保護領域にあり、公式の読み方はない |

- 新しい作業者は、最初から Mac のアプリを操作できない（Chrome は使える）。Mac が要る依頼は、プロジェクトの LINE 監視スレッドへ渡す（定期タスクの指示に記載）。
- HØLY 以外の人からの受信は公式アカウントでは見えない。ほかの人への返信は CEO の承認が要るため、Mac 版 LINE・サブ iPhone の確認で受ける。
- 他社: OpenAI の Agents API（2026-09 公開ベータ）は外から起動できるが、OpenAI 側の環境で動き、このプロジェクトの Mac や記録には届かない。Codex・ChatGPT は 2026-04 時点で外部の通知から直接起動できなかった（OpenAI のコミュニティでの回答）。受け口は起動先を差し替えられる作りにしてある（`fireRoutine` の 1 か所）。

## 未確認（確かめる作業として残す）

- HØLY の userId の取り方: LINE Developers コンソールのチャネル基本設定に、管理者本人の「あなたのユーザー ID」が出ると理解しているが、2026-12-01 時点で画面では未確認。
- 応答トークン（replyToken）の有効時間の数値: 公式リファレンスの該当節を未読。期限切れ・使用済みは無効になることだけ確認済み。
- /fire から Claude の作業が始まるまでの秒数: 公式に記載なし。/fire は試験提供（experimental-cc-routine-2026-04-01）。1 つの定期タスクで 1 時間 30 回、アカウントで 1 時間 100 回まで。
- 新しい作業者が結果送信用の鍵（`LINE_PUSH_TOKEN`）を環境の秘密として受け取れるか。受け取れない場合、作業者は結果を自分のスレッドに書く。配備後の 1 回目で確かめる。
- LINE が Webhook を送るまでの秒数: 公式に記載なし。配備後の 1 回目で測る。
- LINE 公式アカウントの料金: コミュニケーションプランは月 0 円・200 通（Push は数える、Reply は数えない）。2026-12-01 に lycbiz.com で確認。

## テスト

```
cd workers/line && node --test        # 署名・HØLY 限定・再送・push の送り先固定・未設定時 503 など 9 件
npx --yes wrangler@4.142.0 deploy --dry-run --outdir /tmp/wr-out
```
