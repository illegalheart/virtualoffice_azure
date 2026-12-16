# Azure App Service 版

Node.js 22.20 以降の単一プロセスと Python 3.10 以降を使います。サーバーの起動に Python は不要です。
Workers の画面と業務処理を共用し、SQLite・WebSocket・定期処理を server.cjs で提供します。

1. npm ci --omit=dev --ignore-scripts で依存を取得し、python -X utf8 azure.py で配信用ファイルを作成します。
2. 新規の検証ディレクトリで node smoke.cjs を実行します。テストは local-data にダミーのDBを作るため、既存DBがあれば停止します。
3. ランダムな共有パスワードと初回登録コードを別々に生成します。UTF-8で SHA-256 を計算し、前者は小文字hexで OFFICE_GATE_HASH、後者はパディングなしのbase64urlで OFFICE_SETUP_HASH に設定します。どちらも秘密として保管してください。
4. Linux App Service の Node 22、HTTPSのみ、起動コマンド node server.cjs、WebSocket有効、インスタンス1台で運用します。ZIP直下には server.cjs、office.mjs、images、node_modules、package.json、package-lock.json のみを入れます。ビルド済みZIPなのでサーバーでのビルドは不要です。
5. /health で起動を確認し、トップで共有パスワードを入力します。初回登録コードで作成したユーザーがマスターです。以降の登録には管理画面から招待コードを発行します。

ローカルは http://localhost:5186、Azure は WEBSITE_HOSTNAME のHTTPSに限定しています。
DBは Azure の /home/data/muse/office.sqlite を使います。旧版やCloudflare側のデータは移行しません。
F1は休止や処理上限がある試用向けです。常時接続や複数インスタンスでの書き込みは想定していません。データのバックアップは別途必要です。

外部連携を有効にする場合は workers/worker/main.js の providers に対応した OAUTH_サービス名_ID と OAUTH_サービス名_SECRET をアプリ設定に登録し、各サービスのコールバックURLをAzureのドメインに合わせます。未設定でも社内チャットは利用できます。
通常フロアは既存のドット絵を同梱し、大型・共有フロアは scenery.py で生成しています。Cloudflare KV は参照しません。
