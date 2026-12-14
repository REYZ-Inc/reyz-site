# ADR-0017: 問い合わせを受付台帳で確定し、担当画面で対応する

## 文脈

2026-12-01（JST）、CEOは問い合わせ対応の構造について、Claude と ChatGPT の2者がそれぞれ単独で起案し、相互に批判して全項目で合意した案を承認した（「ではそれで進める」）。合意案の段階1（1〜2か月目）は「受付の永続化と有人対応」で、AIは使わない。

現行（[設計書](../contact-pipeline.md)）は、フォーム → Worker → Gmail API で `contact@` へ控えを送るだけで、受付の永続記録がない。未検証タスク `CONTACT-RECEIPT-01` のとおり、通信断の試験では同じ送信が模擬受付に6回届いた。担当者は個人の受信箱で対応しており、誰が対応中か・いつ返信したかを機械的に追えない。

## 選択肢

1. 現行のまま、受信箱での運用を続ける。
2. 既製のヘルプデスク（Intercom、Zendesk 等）を導入し、フォームから転送する。
3. 既存 Worker に Cloudflare D1 の受付台帳を加え、REYZ 専用の担当画面で対応する。

## 決定

3を採用する。理由: 現行の受付（Turnstile・レート制限・honeypot・fail-open・試験一式）を保ったまま、同じ配備単位・同じ秘密管理で受付を確定でき、他サイトへ複製する「型」の方針（[site-factory](../site-factory.md)）と一致する。2 は早く始められるが、REYZ 固有の応募導線・承認・送信履歴の一体管理と、顧客サイトへの複製で不利（両起案の比較）。

- 受付と初期イベントを D1 の `batch`（1 トランザクション）で確定してから受付番号を返す。
- フォームは送信操作ごとのキー `submission_key` を送る。同じキー・同じ内容の再到着は同じ受付番号を返し、メールを再送しない。同じキーで内容が違えば 409。キーが無い送信も保存する（移行期間）。
- 台帳に書けない場合も、メールで受付を続ける（受付を落とさない。既存の fail-open 方針と同じ考え方）。
- 本文・連絡先は台帳にだけ保存し、ログには書かない。解決後 90 日で本文・連絡先を削除し、行と監査イベントは残す（保持期間は合意案の初期値。運用実態を確認して CEO が決裁）。
- 担当画面 `/desk` は Cloudflare Access（Google Workspace SSO・多要素認証）で保護し、Worker でも Access の JWT を検証する。AI は段階1では使わない。
- 追記（2026-12-14、ChatGPT との 2者合意 R2 確定）: Google Workspace とのつなぎ方は SAML 2.0（Google 管理コンソールのカスタム SAML アプリ）。秘密の受け渡しが無く、OIDC のクライアントシークレットを人が移す手順が要らないため。Access アプリのログイン方法は SAML だけ（ワンタイム PIN・別の IdP・Bypass は使わない）。担当者を外す時は `DESK_MEMBERS` から外し、Access の既存セッションも失効させる。署名証明書は期限の 60 日前に更新を始め、新旧を並べて登録し 30 日前までに終える（期限は台帳と見張りの対象）。本番採用は試験 T01〜T06 の合格後。照合の記録はプロジェクト共有の design/inquiry_platform/担当画面ログイン/照合_SAML切替_20261214/。

## 帰結

- 段階1は次の順で出す: (a) Worker の台帳対応とテスト（この ADR と同時。binding が無ければ従来動作） (b) D1 の作成・移行・binding・cron の設定 (c) フォームの `submission_key` 送信と受付番号表示 (d) 担当画面。
- (b) と (d) には Cloudflare 側の設定が要る（D1 の作成権限、Access アプリケーション）。トークンの権限追加はロウ（CEO）の操作。
- 担当画面が稼働したら、`contact@` への控えは「受付番号・種別・担当画面へのリンク」だけに切り替え、本文を受信箱に複製しない（合意案）。
- 段階2以降（AI の下書き・限定自動送信・LINE 受付）は、別の ADR と CEO 承認で行う。

## 参照

- [問い合わせ受付の標準型](../contact-pipeline.md) §12
- Cloudflare D1 Worker API（`batch` はトランザクションとして実行され、途中で失敗すれば全体を取り消す）: https://developers.cloudflare.com/d1/worker-api/d1-database/
- Cloudflare Access の JWT 検証: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
- 個人情報保護委員会 ガイドライン（通則編）: https://www.ppc.go.jp/personalinfo/legal/guidelines_tsusoku/
