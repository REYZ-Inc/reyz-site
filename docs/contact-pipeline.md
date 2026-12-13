# 問い合わせ受付の標準型 v2（設計書・正本）

対象: reyz.inc の問い合わせフォーム（受付・ボット対策・メール送信・検証・運用）。今後の顧客サイトにそのまま複製する「型」。
更新日: 2026-10-01（v2.5: 旧トークンの失効を削除。v2.4: 前提の検査 ops-check を追加。v2.3: 段階 0 の強化 — PKCE、本番トークンプローブの毎日実行、Turnstile 回転の無人化、アクションの SHA 固定、Scorecard）。変更はこの文書を PR で更新してから実装する。

## 1. 目的と要件

| # | 要件 | 判定方法 |
|---|---|---|
| R1 | 送信者の環境（拡張機能・企業ネットワーク・端末）に依存せず、内容が REYZ に届く | 未検証経路（fail-open）の e2e が通る |
| R2 | ボットの大量送信を抑える | Turnstile 照合 ＋ レート制限 ＋ honeypot ＋ ヒューリスティック。単体テストと e2e |
| R3 | 未確認の宛先へ自動返信しない（なりすまし・バックスキャッター防止） | 未検証時は確認メールを送らない（単体テスト） |
| R4 | 変更を本番に出す前に、本物の部品で通しの動作を確認する | PR 関門 `stack-e2e`（本物 Turnstile＝公式テストキー、Google のアクセストークン取得） |
| R5 | 状態が人手なしで分かる | 記録は PII なしの構造化ログ。`contact-logs` / `contact-watch` / `contact-e2e` を AI が API で読む |
| R6 | 秘密はリポジトリ・チャット・ログに出さない | GitHub Secrets → Worker secret（配備のたびに宣言的に同期。管理対象外は削除）。CI では一時ファイルに展開し必ず削除 |
| R7 | 追加インフラ・費用なし、専用環境を常設しない | Workers / Actions の無料枠。CI 内で起動して終わったら破棄 |
| R8 | 人が行うのは本人確認と承認だけ。値の転記・確認は機械が行う | 秘密の転記が手順に無い。同意した口座は workflow が検証し、違えば保存しない（`infra/oauth` のテスト） |

## 2. 構成

```
訪問者のブラウザ ── contact.html（GitHub Pages を Cloudflare が配信）
   │  Turnstile（読めたら使う。appearance=interaction-only）
   ▼ POST /api/contact（同一 origin。JSON: 入力値 ＋ honeypot ＋ Turnstile トークン ＋ client.turnstile=フォーム側の状態）
Cloudflare Worker reyz-contact
   Origin 検査 → 入力検証 → レート制限（同一 IP 60 秒 5 回）→ Turnstile 照合 → honeypot 判定 → 未検証方針
   → Google アクセストークン（送信専用ユーザー no-reply@ 本人の OAuth、scope gmail.send）
   → Gmail API: ① contact@ へ控え ② 検証済みの送信者へ確認メール（差出人 no-reply@reyz.inc ＝ 送信専用ユーザー本人）
   → 構造化ログ（結果・検証状態・Gmail 受理 ID・種別・国・Ray。本文・氏名・メールアドレスは記録しない）
```

同意の更新（運用）: `reyz.inc/oauth/callback.html`（静的・秘密なし。PKCE S256）→ Google の同意 → 表示された `コード~verifier` を Actions `oauth-consent` に貼る → workflow が交換・口座検証・Secret 更新・配備・記録（ADR-0008。古いトークンは失効させない: Google の失効はグラント単位）。

送信者に見える挙動: 「送信しました。」。未検証で受け付けた場合は「確認メールの自動送信は行われませんでしたが、内容は届いています。」を追記。送れなかった場合は文面コピー ＋「メールアプリで送る」（contact@reyz.inc）を必ず表示。

### 送信の継続と結果不明（2026-11-19、ADR-0016）

確認画面に表示した内容を送信対象として固定し、送信中の再入・修正操作を抑止する。API応答の期限は20秒。通信断・サーバーエラー・応答期限では、サーバーが既に受け付けた可能性があるためアプリケーションから自動再送せず、「送信結果を確認できませんでした」と入力・文面コピー・メール経路を残す。ブラウザで要求を中断しても受付が取り消されたとは表示しない。処理前に明示的に拒否されたTurnstileトークンの取り直しは従来どおり行う。

入力上限はWorkerの契約に合わせ、名前100文字、ご担当者100文字、メール254文字、内容5,000文字とする。別ページから引き継いだ内容が上限を超えるときは全文を残し、編集を求める。`qa/refinement_check.js` がChromium・WebKitで二重操作、通信断、応答期限、長文保持を検査し、外部へメールを送らない。

この改修の保証範囲は、送信中の一操作とアプリケーションによる自動再送の抑止である。ネットワーク上の要求やメール配送が必ず一回だけになる保証ではない。CI run `44365994314` の応答ヘッダー前に接続を切る試験では、Chromium側の模擬受付に同じ内容が6回到着した。Chromiumの[公式実装](https://chromium.googlesource.com/chromium/src/+/main/net/http/http_network_transaction.cc)には、再利用した接続で応答をまだ受信していない場合に要求を再送する処理がある。検査ではアプリのfetch呼出しと模擬サーバーの受信を別々に観測し、接続切断、応答本文の途中断、HTTP 502を区別する。利用者向けには受付不明という事実を伝え、輸送層を含む再送の不在を断言しない。

未検証タスク `CONTACT-RECEIPT-01`：受付側で永続的に重複を排除する契約を検証する。現在のWorkerに永続的な受付識別子の保管はなく、レート制限は同一受付の重複排除ではない。利用可能な保存先の原子的な確保、確認済み内容と受付識別子の対応、並行要求・Worker再起動・メールAPI応答喪失時の照合を実機で確認し、結果不明を自動再送しない運用と合わせて設計する。確認前に「必ず一回だけ届く」と承認・表示しない。このサイト表示改修では新しい保存基盤を仮定して追加しない。

## 3. 環境と関門

| 段階 | 起動するもの | 自動で通す関門 | 人 |
|---|---|---|---|
| PR | CI 内: サイト生成物のコピー ＋ Worker（本番と同じコード。設定は `wrangler.toml` から生成、差分 5 点のみ）を同一 origin で起動。本物の Turnstile を**公式テストキー**で。Google は no-reply@ の OAuth でアクセストークン取得まで。メールは送らない | `worker-tests`（単体 11 件 ＋ dry-run）、`stack-e2e`（4 ケース: pass / fail-widget / interactive / fail-secret。初回実測 2026-09-29: pass=検証済み＋Google トークン取得、fail-widget=error-callback → fail-open、interactive=送信が待つ、fail-secret=照合不合格を未検証受付として記録）、`site-verify`（サイト全検証） | マージ承認 |
| 本番 | main へのマージで配備（Worker: `contact-worker` deploy → secret 同期 → 疎通、サイト: `verify-and-deploy`） | 配備後の疎通（405）→ `contact-e2e`（本物キー。Turnstile トークンの有無は情報、エラーと **Google トークン取得の失敗** は失敗）| なし |
| 運用 | `contact-e2e`（毎日 09:07 JST、本番から Google トークン取得＝同意の生存を事前検知）、`contact-watch`（毎日 09:37 JST）、`contact-logs`（手動）、`turnstile-rotate`（四半期）、`scorecard`（毎週）、`ops-check`（毎週。前提＝Secret・トークン・OAuth クライアント・GitHub App の有効性を、何も変更せず判定） | 異常（e2e 失敗・エラー応答・未検証の急増）だけ `noc@reyz.inc` へメール。平常時は無通知 | 通知を受けて判断 |

Turnstile テストキーの事実（Cloudflare 公式）: 常に合格 `1x00000000000000000000AA`、常に不合格 `2x00000000000000000000AB`、必ず対話式 `3x00000000000000000000FF`（サイトキー）、常に合格 / 常に不合格（秘密キー）。localhost を含むどのドメインでも使え、本番の秘密キーはテスト用トークンを拒否する（混在事故が起きない）。

CI 用設定の差分（`workers/contact/ci/make_ci_config.py` が生成。手で複製しない）: name / routes 削除 / assets（`html_handling=none`） / ALLOWED_ORIGINS / TURNSTILE_HOSTNAMES（テストキーの siteverify は `example.com` を返す＝初回 CI で実測） / レート制限上限 100。

## 4. 未検証（fail-open）方針

| 状態 | 受付 | 控え | 確認メール |
|---|---|---|---|
| Turnstile 検証済み | する | 通常 | 送る |
| 未検証（読めない・失敗・不合格）かつ内容が通常 | する（`UNVERIFIED_POLICY=accept-flagged`） | 件名 `[未検証]`、本文にフォーム側の状態と照合コード | 送らない |
| 未検証かつ疑わしい（リンク 3 本以上、名前に URL） | 拒否 403 `suspicious` | — | — |
| honeypot に値 ＋ 検証済み | する（自動入力とみなす） | 注記付き | 送る |
| honeypot に値 ＋ 未検証 | 成功を装って捨てる | — | — |
| `UNVERIFIED_POLICY=reject` | 未検証は 403 `turnstile` | — | — |

## 5. 秘密と権限

| 秘密 | 置き場 | 権限 | 寿命 |
|---|---|---|---|
| OAuth クライアント `GMAIL_OAUTH_CLIENT_ID` / `GMAIL_OAUTH_CLIENT_SECRET` | GitHub Secrets → Worker secret / CI の一時ファイル | 内部アプリ（reyz.inc のユーザーのみ同意可） | 漏えい時に「シークレットを追加」で再発行し古いものを削除（クライアント作成は Google の API では不可＝コンソールのみ） |
| リフレッシュトークン `GMAIL_OAUTH_REFRESH_TOKEN`（no-reply@ 本人の同意） | 同上。**人は貼らない**: `oauth-consent` workflow が交換・口座検証・登録まで行う（旧トークンは失効させない。失効は口座 × クライアントのグラント単位で、新しい鍵も消えるため） | scope `gmail.send` のみ（ID トークン用に `openid email` を併せて許可）。影響範囲は no-reply@ の送信だけ | 失効条件: 取り消し／no-reply のパスワード変更／6 か月未使用。失効は送信失敗として `contact-watch` と `stack-e2e` が検知。取り直しは受け取りページ → workflow（ADR-0008） |
| GitHub App「REYZ Ops」の秘密鍵 `OPS_APP_PRIVATE_KEY`（ID は変数 `OPS_APP_ID`） | GitHub Secrets | この repo のみ。Secrets 書き込み・Actions 書き込み・Issues 書き込み | 漏えい時は App の鍵を再生成して差し替え |
| Turnstile 秘密キー | 同上。回転は `turnstile-rotate` が API で行い人は値を見ない | — | 四半期ごとに自動回転。漏えい時は Run workflow（2026-09-29 の露出事故はこの無人化で再発防止） |
| Cloudflare トークン `CLOUDFLARE_WORKERS_TOKEN` | GitHub Secrets | Workers スクリプト編集・ルート編集（reyz.inc 限定）・可観測性 | 必要時に再発行 |

AI は秘密の値を持たない。読むのは配備結果・記録・e2e の結果のみ。受信箱の中身は読まない（DECISION: 権限設計を別途判断）。

秘密の正本は GitHub Secrets。Worker secret は配備のたびに `wrangler secret list` → `secret bulk`（JSON merge-patch）で同期し、管理対象 4 件は値があれば設定・空なら削除、管理対象外の名前は削除する。手で入れた値は次の配備で消える（意図的）。

## 6. 役割アドレス（RFC 2142 準拠）

| アドレス | 用途 |
|---|---|
| `contact@` | 対外窓口（控えの宛先・確認メールの返信先） |
| `noc@` | 稼働・障害の通知先（`contact-watch` / `contact-e2e` の異常通知。変数 `NOC_EMAIL`） |
| `hostmaster@` | DNS・ドメインの責任者（レジストラの登録者連絡先） |
| `dmarc@` | DMARC 集計の受け口 |
| `security@` | 脆弱性報告（`/.well-known/security.txt`、次の小 PR） |

## 7. 参照した標準・実務

- Cloudflare Turnstile: Testing（公式テストキー）、Server-side validation（siteverify）、Workers Rate Limiting binding、Workers Logs / Observability API
- Google: OAuth 2.0 for Web Server Applications（refresh_token grant）、Manage OAuth Clients（シークレットは作成時のみ表示）、Gmail API `users.messages.send`、送信者ガイドライン（SPF/DKIM/DMARC）、Workspace 2 段階認証の展開（新規ユーザーの登録期間）
- RFC 2142（役割メールボックス名）、RFC 9116（security.txt）、RFC 7489（DMARC）
- OWASP Automated Threats to Web Applications（多層のボット対策）、WCAG 2.2（CAPTCHA の代替手段）
- DORA / Continuous Delivery（自動テスト・継続的インテグレーション・配備前検証・小さなバッチ）

## 8. 意図的に含めないもの

- staging 環境の常設（CI 内起動で代替。理由: 本番ドメインに試験用の入口を置かない、費用と名前を増やさない）
- 受信箱の自動検査（AI にメール読み取り権限を渡さない。専用の受付台帳と担当画面で扱う: §12）
- 鍵なし認証（Cloudflare Workers → Google では不可。ローテーションで代替）

## 9. 運用手順

| したいこと | 手順 |
|---|---|
| 状態を知る | Actions → `contact-logs` → Run workflow（直近 N 時間）。AI が起動して読む |
| 異常通知が来た | 本文の記録を見る → `contact-logs` で詳細 → 必要なら `UNVERIFIED_POLICY` 変更や鍵の再発行（PR） |
| 送信の認証情報を更新 | https://reyz.inc/oauth/callback.html → 「同意を開始する」→ no-reply@ で許可 → 表示された同意コードを Actions `oauth-consent` に貼って実行（検証・Secret 更新・配備・記録は workflow）。詳細は `workers/contact/README.md` の「認証情報の更新」 |
| 型を新規サイトに設定（1 回） | `workers/contact/README.md` の「設定手順」。各設定の完了確認は Actions → `ops-check` → Run workflow（変更なし。Summary の表で PASS / FAIL と「次にやること」） |
| Turnstile 秘密キーをローテーション | Actions → `turnstile-rotate` → Run workflow（無人。四半期ごとは自動） |
| 型を別サイトへ複製 | `workers/contact/` と `qa/e2e_contact.js`、workflow 3 本をコピーし、vars（origin・宛先）と secrets を差し替える |

## 10. 関連する決定記録
ADR-0001（Cloudflare 出口）、0003（プロビジョニング層）、0004（役割アドレス）、0005（fail-open）、0006（CI 内フルスタック関門）、0007（送信主体の分離と OAuth。実施済み）、0008（同意の自動化。採用）。

## 11. 変更履歴

- 2026-12-01 v3.0: 受付台帳（D1）と担当画面の段階1（ADR-0017、§12）。Worker は binding `LEDGER` があるとき受付を確定してから受付番号を返し、同じ送信操作の再到着でメールを再送しない。binding が無ければ従来動作。

- 2026-09-29 v1: 初版。障害（`#turnstile` id 衝突、`turnstile.ready()`）を機に、PR 関門を CI 内フルスタック化。
- 2026-09-29 v2: 送信主体を `no-reply@` 実ユーザーに分離し、ドメイン全体の委任を OAuth 同意に置き換え（ADR-0007）。Worker の secret を GitHub Secrets から宣言的に同期。段階 2（MTA-STS / TLS-RPT / Postmaster Tools / security.txt）と段階 3（証跡の日次保管、AI 専用 GitHub App）は次版。
- 2026-09-30 v2.1: OAuth へ切替完了（実送信で差出人・受信トレイ・記録を確認）。サービスアカウント経路を Worker・workflow から削除。secret 同期を完全宣言型（管理対象外の削除）に。記録に認証方式 `auth`。同意を個人口座で行った事故（`docs/incidents/2026-09-30-…`）の再発防止として同意の自動化を ADR-0008 で扱う。
- 2026-10-01 v2.5: 同意の自動化から「旧トークンの失効」を削除（Google の失効はグラント単位で、初回実行で新しい鍵まで無効になった。[事故記録](incidents/2026-10-01-oauth-consent-revoke.md)）。失効は別の口座が同意したときだけ。
- 2026-09-30 v2.4: 前提の検査 `ops-check`（`infra/ops/check.mjs`）: 1 回設定の完了確認と週 1 の定期確認を、何も変更しない検査で機械化（Cloudflare トークンの権限、Turnstile 秘密キー、OAuth クライアント・リダイレクト URI・シークレット、リフレッシュトークンと同意した口座、GitHub App の鍵・権限・インストール先、受け取りページの公開値）。
- 2026-09-30 v2.3: 段階 0 の強化（ADR-0009 段階 0）: PKCE（RFC 9700 の推奨。貼る文字列に verifier を同梱し手順は不変）、本番 e2e を `dry_run='token'` にして毎日実行（同意の失効を送信前に検知）、Turnstile 回転の無人化（`turnstile-rotate`）、全アクションの SHA 固定＋Dependabot、OpenSSF Scorecard の常設、`contact-worker` の起動条件に関門が読む全ファイルを追加、運用 workflow 共通スクリプト `infra/ops/`。
- 2026-09-30 v2.2: 同意の自動化（ADR-0008）: 受け取りページ `site/oauth/callback.html`、`infra/oauth/consent.mjs`、workflow `oauth-consent`（口座の機械検証・Secret 更新・配備・旧トークン失効・issue への記録）、GitHub App「REYZ Ops」。Worker は Gmail の 401 で 1 回だけ取り直す。要件 R8 を追加。

## 12. 受付台帳と担当画面（v3 段階1、ADR-0017）

CEO 承認（2026-12-01）の合意案・段階1。AI は使わない。

| 項目 | 内容 |
|---|---|
| 正本 | Cloudflare D1（binding `LEDGER`）。表 `cases`（受付）と `case_events`（監査イベント）。定義は `workers/contact/migrations/0001_ledger.sql` |
| 確定 | 受付と `received` イベントを `batch`（1 トランザクション）で確定してから受付番号 `R-YYYYMMDD-XXXXXXXX` を返す。控えメールの結果（`accepted:<Gmail ID>` / `failed` / `unknown`）を追記する。Gmail の受理は受信トレイ到達とは別 |
| 重複 | フォームが確認ごとに `submission_key`（16〜64 文字、英数 `_-`）を送る。同じキー・同じ内容 → 同じ受付番号、メールを再送しない。重複照会は読むだけでレート制限より前に行う（再到着を 429 にしない）。控えは `pending`（未着手）か `failed` のときだけ、条件付き UPDATE で送信権（`sending`）を 1 回だけ取ってから送る。`sending` が 10 分続けば `unknown` にし、再送せず担当画面と contact-watch（`mail_unknown`）に出す。同じキーで内容が違う → 409 `conflict`。並行到着は UNIQUE 制約で 1 件に確定（`CONTACT-RECEIPT-01` の受付側の解） |
| 台帳の障害 | 台帳に書けなくても、メールで受付を続ける（`ledger_error` をログ）。binding が無い環境は従来動作 |
| 個人情報 | 本文・連絡先は台帳にだけ保存し、ログに書かない。解決後 90 日で本文・連絡先を消す（`scheduled` の `purgeExpired`。行と `purged` イベントは残す） |
| 担当画面 | `/api/desk`（`src/desk.js`）。Cloudflare Access（Google Workspace SSO・多要素認証）＋ Worker 側で JWT（RS256・kid・iss・aud・exp）を検証。設定 `ACCESS_TEAM_DOMAIN`・`ACCESS_AUD`・`DESK_MEMBERS`（担当者のメール→企業 ID の配列）が無ければ 503。一覧・詳細・担当・返信・解決・メモ・効果欄（直近 30 日の受付件数・未解決・初回返信と解決の中央値）。変更は同一 origin・JSON・`X-Desk: 1` のときだけ、状態更新と記録を 1 トランザクションで行い、同時操作は 409。記録欄は日本語で表示（台帳の値は英語のまま: `received`→受付、`assigned`→担当、`system`→自動 など、表示だけの対応表）。「返信した」は返信済みの印を付けるだけで、画面からメールは送らない。段階2a の AI 返信下書き（`src/drafts.js`、表は migrations/0003）: `AI_DRAFTS=on` と AI の接続がある時だけ「下書きを作る」が出る（既定はオフ＝表も読まない）。AI へは `redact()` で置き換えた本文と承認済み案内文だけを渡し、下書きは送らない。採否（そのまま／直して／使わない）と直した量を記録。「重大な誤りを報告」1 件でその企業の下書きを即時停止（全企業の停止も可）、再開は `AI_RESUMERS` の承認者が原因・是正・反証試験・証拠をそろえた時だけ（全企業は CEO） |
| 利用企業（他社提供） | 表 `cases.tenant`。自社サイト（`ALLOWED_ORIGINS`）は `TENANT`（既定 `reyz`）。他社サイトは `TENANTS`（JSON: 企業 ID → `origins`・`mail_to`・`name`）に登録したサイトだけ受け付け、その企業の宛先へ控えを送り、CORS はそのサイトにだけ許す。他社サイトの受付では REYZ の名前で確認メールを送らない（受付番号はフォームに表示）。担当者は所属企業の受付だけ読める。Origin はブラウザ外から偽れるため、それだけで企業を決めない: 他社サイトは Turnstile の検証が必須で、siteverify のホスト名がその企業の登録サイト（https のみ）と一致した時だけ受け付ける。未検証受付（accept-flagged）と CI 用の `TURNSTILE_HOSTNAMES` は自社にだけ効く。企業ごとの秘密鍵は `secret_env`（`TURNSTILE_SECRET_*`、未設定なら 503）。Turnstile の再利用検知は即時でない（公式: eventually consistent）ため、検証済みトークンの SHA-256 を `cases.token_hash`（UNIQUE）に入れ、同じトークンでの 2 件目は台帳で原子的に拒む（403 `token-reused`）。他社サイトは台帳が無い・確定できない時は受け付けない（503）。ウィジェットの `action` は企業ごとの登録値（既定 `contact`）と一致が必要、`disabled: true` の企業は新しい受付を拒む。サーバー間受付: `Signature-Input`/`Signature`（RFC 9421、Ed25519、要素は `"@method" "@target-uri" "content-digest"` 固定、`created`・`expires`（300 秒以内）・`nonce`・`keyid`・`alg="ed25519"`・`tag="reyz-contact"` 必須）と `Content-Digest`（RFC 9530 sha-256）。REYZ は公開鍵だけを持つ（`TENANTS[企業].server_keys = [{kid, x, revoked?}]`）。企業は鍵から決め、Origin・Turnstile は使わない。nonce は表 `nonces` に UNIQUE で記録し再利用を拒む（1 日で削除）。台帳が無ければ 503。控えの送信が失敗した受付の再到着（同じ送信キー・同じ内容・同じ企業）は Turnstile を再検証せず初回の検証結果を引き継ぎ、控えは 1 回だけ送る（トークンは 1 回しか使えないため）。別企業の送信キーは 409。企業の登録の正本は D1 の表 `tenants`（1 社 1 行、`data` は上の 1 社分と同じ JSON、`migrations/0002_tenants.sql`）。環境変数 `TENANTS` は 1 変数 5 KB の上限（公式 limits）で数十社しか入らないため移行期間の読み先とし、同じ ID は表が優先。表は isolate ごとに 30 秒覚える＝登録解除・鍵の取消は最長 30 秒で効く。壊れた行はその企業を止める。表は配備の前に `d1 migrations apply` で適用 |
| 控えの縮小 | 担当画面の稼働後、`contact@` への控えは受付番号・種別・担当画面へのリンクのみにする |

導入の順序: (a) Worker の台帳対応（済） → (c) フォームの `submission_key` と受付番号表示（済） → (d) 担当画面・利用企業の分離（済、設定が無い間は閉じたまま） → (b) D1 作成・移行・binding・cron・Access アプリケーション（Cloudflare の鍵に D1 の権限が要る。本番配備は CEO 承認）。

(b) の状態（2026-12-13）: D1 `reyz-contact-ledger`（APAC）を作成し表を適用（本物の Cloudflare での試験 12/12 合格、run 49086381985）。`wrangler.toml` に binding `LEDGER` と毎時 cron（`23 * * * *`）を追加。Access アプリケーションは未作成のため担当画面は 503 で閉じたまま（鍵に Access の権限が無い）。

本番反映の確かめ方と切り戻し:
- 確かめ方: 配備後に本物のフォームから 1 件送り、受付番号が表示され、`cases` に 1 行・`mail_copy` が `accepted:` になることを読むだけの照会で確かめる。毎時の cron は Workers Logs の `ledger_stale` / `ledger_purge` で確かめる。
- 切り戻し: main で該当マージを revert（contact-worker が binding なしで再配備＝従来動作）。急ぐ時は Cloudflare の Workers → reyz-contact → Deployments から前の版へ戻す。台帳のデータは D1 に残る（消さない）。台帳に書けない障害では受付はメールで続く（上の「台帳の障害」）。
