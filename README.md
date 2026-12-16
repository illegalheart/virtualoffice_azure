[Azure版の構築・運用手順](AZURE.md)　以下は移植元の説明です。

# ドットオフィス (virtualoffice)

ドット絵キャラクターで在席状況を表示するバーチャルオフィス。
ログイン・招待制の参加・マスター/管理者権限・グループチャット・個別メッセージ・
集中タイマー・外部サービス連携 (Google / Microsoft / LINE WORKS / LINE の在席同期、任意) を備えたチーム試用版。

## 構成

- `team/` — 元の Node.js 版。追加パッケージ不要、`start.cmd` で起動し
  http://127.0.0.1:5197 を開く。詳細は [team/README.md](team/README.md)。
  背景画像 `0.png` / `1.png` はこのフォルダに置く (リポジトリ未収録)。
- `workers/` — Cloudflare Workers 移植版。Worker + Durable Object 内蔵 SQLite で、
  元と同じテーブル・SQLのまま動作する。詳細は [workers/README.md](workers/README.md)。
  稼働中: https://virtualoffice.kantagames.workers.dev/

## 注意

- `office.sqlite` (ユーザー・パスワードハッシュ・メッセージを含むDB)、
  `config.json` (OAuth secret)、セットアップコードはコミットしない (.gitignore 済み)。
- 実データでの社内運用前に、削除ルール・利用停止・復旧・監査・バックアップ・
  権限管理を整備すること (team/README.md の「保存範囲」参照)。

