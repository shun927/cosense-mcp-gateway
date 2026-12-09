# セットアップ・運用ガイド

このドキュメントでは、Cosense Remote MCP Gateway をご自身の Cloudflare アカウント（Free プラン）へ構築し、ChatGPT / Claude / CLI から接続するまでの手順を解説します。

---

## 前提条件

- Node.js 22 以上
- Cloudflare アカウント（Free プランで動作します）
- Google Cloud アカウント（OAuth 認証用・無料）
- Cosense アカウントおよび Personal Access Token（書き込みを行う場合）

---

## Step 1: 依存関係のインストールと設定ファイルの準備

```bash
npm install
npx wrangler login
```

テンプレートからローカル用の `wrangler.jsonc` を作成します（`apps/*/wrangler.jsonc` は `.gitignore` 対象のため Git には入りません）。

```bash
cp apps/auth-server/wrangler.example.jsonc apps/auth-server/wrangler.jsonc
cp apps/mcp-server/wrangler.example.jsonc apps/mcp-server/wrangler.jsonc
```

---

## Step 2: Cloudflare リソース作成（KV / D1 / Vectorize）

本番用（必要に応じて dev 用も）に KV・D1・Vectorize を作成します。

```bash
# 1. OAuth 用 KV Namespace
npx wrangler kv namespace create OAUTH_KV --cwd apps/auth-server

# 2. 台帳・キュー・監査ログ用 D1 Database（日本から近い APAC を推奨）
npx wrangler d1 create cosense-mcp-db --location apac

# 3. 埋め込み検索用 Vectorize インデックス（@cf/baai/bge-m3 準拠: 1024次元・cosine）
npx wrangler vectorize create cosense-mcp-bge-m3 --dimensions=1024 --metric=cosine
```

発行された ID およびご自身の `*.workers.dev` サブドメイン、対象 Cosense プロジェクト名を `apps/auth-server/wrangler.jsonc` と `apps/mcp-server/wrangler.jsonc` へ反映します。

続いて、D1 マイグレーションを適用します。

```bash
npx wrangler d1 migrations apply cosense-mcp-db --remote --cwd apps/mcp-server
```

---

## Step 3: Google OAuth クライアントの作成

1. [Google Auth Platform（対象）](https://console.cloud.google.com/auth/audience) を開きます。
   - **ユーザーの種類**: **「外部」**（テストモードのままで構いません。Google の審査は不要です）
   - **テストユーザー**: ログインに使うご自身の Gmail アドレスを追加して保存します。
     > **注意**: 「内部（組織内のみ）」のままだと個人 Gmail でログイン時に `403: org_internal` エラーになります。
2. [Google Auth Platform（クライアント）](https://console.cloud.google.com/auth/clients) → **「+ クライアントを作成」** を開きます。
   - **アプリケーションの種類**: 必ず **「ウェブ アプリケーション」** を選択してください（「デスクトップ」ではリダイレクト URI を設定できず `400: redirect_uri_mismatch` になります）。
   - **承認済みのリダイレクト URI** に Auth Server の `/callback` URL を完全一致で登録します（末尾 `/` なし）：
     - 本番: `https://cosense-auth-server.<YOUR_SUBDOMAIN>.workers.dev/callback`
     - 検証（使う場合）: `https://cosense-auth-server-dev.<YOUR_SUBDOMAIN>.workers.dev/callback`
3. 発行された **クライアント ID**（`GOOGLE_CLIENT_ID`）と **クライアント シークレット**（`GOOGLE_CLIENT_SECRET`）を控えます。

### ご自身の Google 固有 ID（`ALLOWED_GOOGLE_SUB`）の取得

1. [Google OAuth 2.0 Playground](https://developers.google.com/oauthplayground/) を開きます。
2. `Google OAuth2 API v2` から `openid` と `https://www.googleapis.com/auth/userinfo.email` を選択 → **Authorize APIs** → ご自身のアカウントでログイン。
3. **Exchange authorization code for tokens** をクリック。
4. Request URI に `https://www.googleapis.com/oauth2/v3/userinfo` を入力して **Send the request** → 返却 JSON の `"sub"`（数字文字列）を控えます。

---

## Step 4: シークレット登録とデプロイ

管理 API 用トークン（`AUTH_ADMIN_TOKEN`, `ADMIN_ACCESS_TOKEN`）には 32 バイト以上のランダム文字列を用意します。
また、書き込み機能を使う場合は [Cosense Access Tokens](https://scrapbox.io/settings/access-tokens) で Personal Access Token（`COSENSE_PAT`）を発行します。

**必ず `auth-server` を先にデプロイ**してから `mcp-server` をデプロイしてください（Service Binding の解決に必要です）。

### 一括シークレット投入付きデプロイ（推奨）

一時 JSON ファイル（例: `auth-secrets.json` / `mcp-secrets.json`、デプロイ後に削除）を用意して `--secrets-file` で初回デプロイと同時に登録できます。

```bash
# 1. Auth Server デプロイ
# auth-secrets.json: { "GOOGLE_CLIENT_ID": "...", "GOOGLE_CLIENT_SECRET": "...", "ALLOWED_GOOGLE_SUB": "...", "ALLOWED_GOOGLE_EMAIL": "...", "AUTH_ADMIN_TOKEN": "..." }
npx wrangler deploy --cwd apps/auth-server --env="" --secrets-file /path/to/auth-secrets.json

# 2. MCP Server デプロイ
# mcp-secrets.json: { "COSENSE_PAT": "pat_...", "ADMIN_ACCESS_TOKEN": "..." }
npx wrangler deploy --cwd apps/mcp-server --env="" --secrets-file /path/to/mcp-secrets.json
```

> デプロイ完了後、一時 JSON ファイルは必ず削除してください。個別の更新は `npx wrangler secret put <KEY>` でも行えます。

---

## Step 5: 初回全件同期と動作確認

デプロイ後、管理 API から初回全件同期を起動します。

```bash
# 初回全件同期をトリガー
curl -X POST "https://cosense-mcp-server.<YOUR_SUBDOMAIN>.workers.dev/admin/sync" \
  -H "Authorization: Bearer <ADMIN_ACCESS_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"forceFullSync":true}'

# 同期進捗・ベクトル数の確認
curl "https://cosense-mcp-server.<YOUR_SUBDOMAIN>.workers.dev/admin/status" \
  -H "Authorization: Bearer <ADMIN_ACCESS_TOKEN>"
```

`syncState.status` が `"idle"`、`queue.total` が `0` になれば初回同期完了です。以降は Cron（既定 6 時間ごと `0 */6 * * *`）で差分同期が自動実行されます。

---

## Step 6: AI クライアントからの接続

### ChatGPT（Web / モバイル）

1. PC ブラウザで ChatGPT の **プラグイン** 画面を開き、**カスタム MCP サーバーを追加** を選択します。
2. 以下を入力します：
   - **名前**: 任意（例: `Cosense`）
   - **サーバー URL**: `https://cosense-mcp-server.<YOUR_SUBDOMAIN>.workers.dev/mcp`
   - **認証**: `OAuth`
   - **OAuth の詳細設定 → 登録方法**: **動的クライアント登録（DCR）** を選択
3. リスク同意にチェックを入れて作成し、接続ボタンから承認画面 → Google ログインを完了します。
   - テストモードの警告画面が出た場合は「続行」で進みます。
   - 一度 Web で接続すると、モバイルアプリからもログイン不要で利用できます。

### Claude（Web / モバイル）

1. PC ブラウザで `https://claude.ai/settings/connectors` を開き、カスタムコネクタを追加します（Pro 以上）。
2. MCP URL に `https://cosense-mcp-server.<YOUR_SUBDOMAIN>.workers.dev/mcp` を入力し、Google ログインと承認を完了します。

### Claude Code / Codex / Gemini CLI

HTTP リモート MCP サーバーとして同じ URL を登録します（`http://localhost:*` / `http://127.0.0.1:*` は既定で許可リストに含まれています）。

```bash
# Claude Code の例
claude mcp add --transport http cosense https://cosense-mcp-server.<YOUR_SUBDOMAIN>.workers.dev/mcp
```

### ヘッドレス VM / ブラウザなし環境（任意）

`cmcp_vm_` プレフィックス + 32 バイト乱数（base64url、計 51 文字以上）を生成して `VM_READ_TOKEN`（必要に応じて `VM_WRITE_TOKEN`）を Secret 登録すると、OAuth なしで接続できます。

```bash
npx wrangler secret put VM_READ_TOKEN --cwd apps/mcp-server --env=""
```

クライアント側は `Authorization: Bearer <VM_READ_TOKEN>` ヘッダーを付与して接続します。

---

## 運用操作

### 書き込み機能の有効化

初期設定では安全のため本番の `ENABLE_WRITE` は `"false"` になっています。検索・閲覧の動作確認後、書き込みを有効にする場合は `apps/mcp-server/wrangler.jsonc` の `"ENABLE_WRITE": "true"` に変更して再デプロイしてください。

### 緊急停止（無デプロイでの書き込み遮断）

```bash
# 書き込みを即時停止（D1 フラグを更新）
curl -X POST "https://cosense-mcp-server.<YOUR_SUBDOMAIN>.workers.dev/admin/write-disable" \
  -H "Authorization: Bearer <ADMIN_ACCESS_TOKEN>"

# 再開
curl -X POST "https://cosense-mcp-server.<YOUR_SUBDOMAIN>.workers.dev/admin/write-enable" \
  -H "Authorization: Bearer <ADMIN_ACCESS_TOKEN>"
```

### OAuth 認可（Grant）の確認・失効

```bash
# 発行済みクライアント認可一覧
curl "https://cosense-auth-server.<YOUR_SUBDOMAIN>.workers.dev/admin/grants" \
  -H "Authorization: Bearer <AUTH_ADMIN_TOKEN>"

# 特定クライアントの認可を失効
curl -X DELETE "https://cosense-auth-server.<YOUR_SUBDOMAIN>.workers.dev/admin/grants/<GRANT_ID>" \
  -H "Authorization: Bearer <AUTH_ADMIN_TOKEN>"
```

### 非公開 Cosense プロジェクトの追加（横展開）

1 Worker = 1 プロジェクト固定の設計のため、別プロジェクト（非公開プロジェクト含む）を追加する場合は以下で横展開できます：

1. 新しい D1 / Vectorize を作成し、別の MCP Worker としてデプロイ（`COSENSE_READ_MODE="service_account"` または `"pat"` を指定し、対応する Secret を設定）。
2. 既存の `cosense-auth-server` の `ALLOWED_RESOURCES` に新しい MCP URL をカンマ区切りで追記して再デプロイ（Auth Server は共有可能）。
