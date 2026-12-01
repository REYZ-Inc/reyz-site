# 決定記録（ADR）

形式は MADR（文脈 / 選択肢 / 決定 / 帰結 / 参照）。1 決定 1 ファイル、番号は増えるのみ。決定を覆すときは新しい ADR を書き、古い ADR の状態を「置き換え済み（→ NNNN）」にする。

| 番号 | 決定 | 状態 |
|---|---|---|
| [0001](0001-cloudflare-front-github-pages-origin.md) | 公開サイトの出口を Cloudflare に置き、GitHub Pages を配信元にする | 採用 |
| [0002](0002-core-domains-independent-registrar.md) | 中核ドメインは独立レジストラに置き、DNS は宣言（コード）で管理する | 採用 |
| [0003](0003-provisioning-layer-principle.md) | 宣言は自社、事業者は差し替え可能な adapter（プロビジョニング層の原則） | 採用 |
| [0004](0004-role-addresses-rfc2142.md) | 役割メールアドレスは RFC 2142 に合わせる | 採用 |
| [0005](0005-contact-form-fail-open-turnstile.md) | 問い合わせフォームのボット対策は fail-open（未検証受付・確認メールなし）とする | 採用 |
| [0006](0006-ci-full-stack-gate-no-staging.md) | 配備前検証は CI 内フルスタック（公式テストキー）で行い、staging を常設しない | 採用 |
| [0007](0007-system-sender-identity-oauth.md) | システムメールの送信主体を `no-reply@` 実ユーザーにし、ドメイン全体の委任を OAuth 同意に置き換える | 実施済み（2026-09-30） |
| [0008](0008-oauth-consent-automation.md) | 送信専用ユーザーの OAuth 同意を自動化し、人の操作を「許可」と「コードを 1 回貼る」だけにする | 採用（初回実行で確定） |
| [0009](0009-site-factory-declarative-provisioning.md) | サイトの制作・運用は宣言と workflow で行い、人の操作は承認・本人確認・支払い・契約に限定する | 提案（D1〜D5 の決定で採用） |
| [0010](0010-reyz-consensus-page-and-naming.md) | REYZ CONSENSUS の公開ページ `/consensus` を設け、サイト上の製品名を NAMING-001 に合わせる | 提案（PR のマージで採用） |
| [0011](0011-consensus-entry-on-home-map.md) | REYZ CONSENSUS の入口を Home の「あなたの地図」の続きに置き、入口の契約を先に固定する | 提案（PR のマージで採用） |
| [0012](0012-browser-manual-download.md) | 配信マニュアルの名称・配色をブラウザ内でカスタマイズして保存する | 採用（2026-11-16 ユーザー実装指示） |
| [0013](0013-authored-site-experience.md) | 独自のWebGL描画・CG素材・実原稿の閲覧を既存サイトの構造へ統合する | 採用（2026-11-16 ユーザー実装指示） |
| [0014](0014-content-versioned-site-assets.md) | CSS・JavaScriptの6入口を内容hash付きURLで配信する | 採用（公開後に観測した版の不一致の是正） |
| [0015](0015-customer-led-site-structure.md) | 顧客の判断順に全体構造を整理し、3D動画・実写・操作見本の役割を集約する | 採用（2026-11-18 ユーザー実装指示。公開はPRのマージ時） |
| [0016](0016-site-refinement.md) | 全ページの表示と説明を仕上げ、相談の継続・非同期応答・送信の境界を整える | 採用（2026-11-19 ユーザー実装指示。公開はPRのマージ時） |
| [0017](0017-inquiry-ledger-and-desk.md) | 問い合わせを受付台帳（D1）で確定し、担当画面で対応する（AIなしの段階1） | 採用（2026-12-01 CEO承認「ではそれで進める」。Claude・ChatGPTの2者合意案） |
