# Cosense Remote MCP Gateway

Cloudflare Workers の **Free プラン（$0/月）** で運用できる、個人用 [Cosense](https://scrapbox.io/)（旧 Scrapbox）向けリモート MCP（Model Context Protocol）ゲートウェイです。

Cosense の認証情報（PAT / Service Account Key）を Cloudflare Workers Secret に隔離したまま、**ChatGPT / Claude / CLI（Claude Code・Codex・Gemini CLI）/ ヘッドレス VM** から安全にノートの検索・閲覧・作成・追記を行えます。

## 主な特徴

- **月額 $0（Cloudflare Free プラン）で長期運用可能**
  - Workers / Workflows / D1 / Vectorize / Workers AI（`@cf/baai/bge-m3`）/ KV / Rate Limiting をすべて Free 枠内で収まるよう最適化（チェーン型バッチ同期、外部サブリクエスト予算管理、ベクトル世代管理・ハードキャップ）。
- **ハイブリッド検索（意味検索 + キーワード検索）**
  - Workers AI `bge-m3`（多言語 1024 次元）× Cloudflare Vectorize によるセマンティック検索と、Cosense 公式検索 API を RRF（Reciprocal Rank Fusion）で統合。Vectorize / AI 障害や枠上限時は自動でキーワード検索へ縮退します。
- **本人専用の OAuth 2.1 + Google ログイン認証**
  - 認可サーバーと MCP サーバーを 2-Worker 分離。Google OIDC の RS256 JWKS 署名検証＋本人アカウント（`sub` + `email`）完全一致許可リスト、`redirect_uri` 許可リスト、PKCE `S256`、RFC 8707 `resource` 検証を強制します。
  - ブラウザが使えないヘッドレス VM / CI 向けに、スコープ限定 Bearer トークン（`VM_READ_TOKEN` / `VM_WRITE_TOKEN`）の併用にも対応。
- **多層ガード付きの安全な書き込み**
  - 既定は読み取り専用（`ENABLE_WRITE="false"`）。有効化時も「公開プロジェクト向け DLP 検査（API キー・秘密鍵・JWT・PII 検出時拒否）」「送信前 D1 原子予約（日次上限・冪等キー・監査ログ）」「二重追記防止」「無デプロイ緊急停止（`/admin/write-disable`）」で保護します。
- **控えめな自動 `[ブラケットリンク]` 付き Cosense Web クリッパー（`/clip`）**
  - PC ブラウザ（Edge / Chrome / Safari 共通ブックマークレット）と iPhone（共有シート用 iOS ショートカット：確認なし即保存 / Safari プレビューの両対応）から記事・YouTube・X ポストを保存可能。
  - D1 ページ台帳を使った高精度・控えめな既存タイトル自動リンク、Vectorize の高類似度マッチのみの関連ページ提案、任意の Workers AI 要約（既定 OFF）、同名ページ存在時の区切り線付き自動追記に対応します。
- **1 Worker = 1 プロジェクト固定 & 非公開プロジェクト拡張性**
  - 公開プロジェクト（`COSENSE_READ_MODE="public"`）のほか、将来的に非公開プロジェクト（`service_account` / `pat`）を別 MCP Worker として追加する際も Auth Server を共有して横展開できます。

## Web クリッパー動作イメージ

### 1. 操作フロー（PC ブックマークレット / iPhone 共有シート）

PC はブックマークレットで小窓即保存（放置で約 5 秒後に自動クローズ、タップで詳細追記）、iPhone は共有シートからアプリを切り替えず裏で即保存し、上に表示されるメニューからそのまま完了またはメモ追記へ進めます。

| PC（小窓で即保存 → メモ・関連ページ追記 → 生成された Cosense ページ） | iPhone（共有シート → 裏で即保存 → メニューから追記） |
| :---: | :---: |
| <img src="./docs/assets/clipper-flow.gif" alt="PC Web クリッパー操作フロー（保存から生成された Cosense ページまで）" width="560"> | <img src="./docs/assets/clipper-iphone-flow.gif" alt="iPhone 共有シートからのクリップ操作フロー" width="220"> |

### 2. プレビュー編集画面（PC）＆ モバイル追記画面（iPhone）

| PC プレビュー編集（自動 `[リンク]` 候補・関連ページ・Cosense 記法） | モバイル（自動 `[リンク]`・関連ページチップ表示） |
| :---: | :---: |
| <img src="./docs/assets/clipper-preview-pc.png" alt="PC プレビュー編集画面" width="430"> | <img src="./docs/assets/clipper-mobile.png" alt="iPhone モバイル表示画面" width="240"> |

## アーキテクチャ

```mermaid
flowchart LR
  Client["AI クライアント\n(ChatGPT / Claude / CLI / VM)"]
  Auth["cosense-auth-server\n(OAuth 2.1 AS + Google OIDC)"]
  Google["Google Identity\n(OIDC / JWKS)"]
  MCP["cosense-mcp-server\n(MCP Resource Server)"]
  WF["Cloudflare Workflows\n(ScanSync + BatchIndex)"]
  D1["Cloudflare D1\n(台帳 / キュー / 監査 / 冪等)"]
  Vec["Cloudflare Vectorize\n(bge-m3 1024d)"]
  AI["Workers AI\n(@cf/baai/bge-m3)"]
  Cosense["Cosense API\n(v1 / v2 / page-edit-for-ai)"]

  Client -->|"OAuth 2.1 (PKCE S256)"| Auth
  Auth <-->|"OIDC + RS256 検証"| Google
  Client -->|"POST /mcp (Bearer)"| MCP
  MCP -->|"Service Binding RPC\nvalidateToken()"| Auth
  MCP <--> D1
  MCP <--> Vec
  MCP <--> AI
  MCP <--> Cosense
  WF <--> D1
  WF --> AI
  WF --> Vec
  WF --> Cosense
```

詳細な設計（Free プラン上限への適合戦略・DB スキーマ・セキュリティ不変条件）は [docs/architecture.md](./docs/architecture.md) を参照してください。

## 提供 MCP ツール

| ツール名 | 必要スコープ | 用途 | 主な安全機構 |
| :--- | :--- | :--- | :--- |
| `search_notes` | `mcp:read` | ハイブリッド / 意味 / キーワード検索 | D1 現行世代フィルタ、障害時キーワード自動縮退 |
| `get_note` | `mcp:read` | ページ本文取得（＋任意の 1hop/2hop リンク） | タイトル検証、同一プロジェクト外リダイレクト遮断、`maxChars` 分割 |
| `list_recent_notes` | `mcp:read` | 最近更新されたページ一覧 | ピン留め除外対応（上限付きページング） |
| `create_note` | `mcp:write` | 新規ページ作成 | 既存上書き防止、DLP 検査、送信前 D1 冪等予約、日次上限、監査ログ |
| `append_to_note` | `mcp:write` | 既存ページ末尾への追記 | 末尾重複検知、競合リトライ（`NotFastForward`）、DLP、冪等予約、日次上限 |

## ディレクトリ構成

```text
.
├── apps/
│   ├── auth-server/                 # OAuth 2.1 Authorization Server (Worker)
│   │   ├── src/
│   │   │   ├── index.ts             # OAuthAuthorizationServer + validateToken RPC + /admin/grants
│   │   │   ├── google.ts            # Google OIDC + RS256 JWKS 署名検証 + 本人許可リスト
│   │   │   ├── redirect-policy.ts   # redirect_uri 許可リスト / PKCE / RFC 8707 検証
│   │   │   └── consent.ts           # XSS 対策済み承認画面
│   │   ├── test/
│   │   ├── wrangler.example.jsonc   # 設定テンプレート（ローカルで wrangler.jsonc へコピー）
│   │   └── .dev.vars.example
│   └── mcp-server/                  # MCP Resource Server + 同期 Workflows (Worker)
│       ├── migrations/0001_init.sql # D1 スキーマ
│       ├── src/
│       │   ├── index.ts             # HTTP ルーター / RFC 9728 / /admin/* / /clip / Cron
│       │   ├── auth.ts              # OAuthResourceServer + VM 限定 Bearer + 128KB 制限
│       │   ├── clipper/             # Web クリッパー（認証・OGP/oEmbed・自動リンク・要約・UI）
│       │   ├── mcp/server.ts        # 5 MCP ツール定義
│       │   ├── cosense/             # Cosense API クライアント・URL エンコード・編集 API
│       │   ├── db/                  # D1 リポジトリ・WriteGuard・公開 DLP
│       │   ├── search/              # チャンク分割・bge-m3 埋め込み・RRF ハイブリッド検索
│       │   └── sync/                # ScanSyncWorkflow / BatchIndexWorkflow
│       ├── test/
│       ├── wrangler.example.jsonc   # 設定テンプレート（ローカルで wrangler.jsonc へコピー）
│       └── .dev.vars.example
├── packages/
│   └── shared/                      # 共通型・定数時間比較・Host/Origin/CORS・構造化ロガー
└── docs/
    ├── assets/                      # README 掲載用の動作イメージ GIF・スクリーンショット
    ├── setup.md                     # 環境構築・デプロイ・クライアント接続・運用ガイド
    └── architecture.md              # アーキテクチャ・Free プラン最適化・セキュリティ設計
```

## クイックスタート

完全な手順（Google Cloud Console の注意点やクライアント別接続手順を含む）は **[docs/setup.md](./docs/setup.md)** を参照してください。

```bash
# 1. 依存関係インストール
npm install

# 2. テンプレートからローカル用の Wrangler 設定を作成（.gitignore 済み）
cp apps/auth-server/wrangler.example.jsonc apps/auth-server/wrangler.jsonc
cp apps/mcp-server/wrangler.example.jsonc apps/mcp-server/wrangler.jsonc
# -> 両ファイルの <YOUR_*> をご自身の Cloudflare リソース ID・サブドメイン・プロジェクト名へ置換

# 3. 型生成・型チェック・自動テスト
npm run typegen
npm run typecheck
npm test
```

> **重要**: 実環境のリソース ID や `*.workers.dev` URL を記載する `apps/*/wrangler.jsonc` およびローカルの `.env.*` / `.dev.vars` は `.gitignore` で除外されています。Git へコミットしないでください。

## クライアント接続の要点

| クライアント | 接続 URL | ポイント |
| :--- | :--- | :--- |
| **ChatGPT（Web / モバイル）** | `https://<your-mcp-worker>.workers.dev/mcp` | PC Web のプラグイン → カスタム MCP 追加で登録。OAuth 詳細設定の登録方法は **動的クライアント登録（DCR）** を推奨。一度登録すればモバイルアプリでも利用可能。 |
| **Claude（Web / モバイル）** | 同上 | PC Web の設定 → コネクタ → カスタムコネクタを追加（Pro 以上）。 |
| **Meta Muse（スマホアプリ / Web）** | 同上 | OAuth 2.1（DCR + `https://agent.meta.ai/api/hatch/oauth/callback`）および Bearer トークン（`VM_READ_TOKEN` / `VM_WRITE_TOKEN`）の両方に対応。チャットからカスタムコネクター作成を指示して接続可能。 |
| **Claude Code / Codex / Gemini CLI** | 同上 | HTTP リモート MCP として登録（ローカルループバック `http://localhost:*` を許可済み）。 |
| **ヘッドレス VM / 自動化** | 同上 | 必要に応じて `VM_READ_TOKEN`（任意で `VM_WRITE_TOKEN`）を Secret 登録し、`Authorization: Bearer <TOKEN>` で接続。 |
| **Web クリッパー（PC / iPhone）** | `https://<your-mcp-worker>.workers.dev/clip` | `CLIPPER_TOKEN` を Secret 登録。PC は Edge/Chrome/Safari 共通ブックマークレット、iPhone は共有シート用ショートカット（即保存 / プレビュー確認）に対応。 |

## 開発・検証コマンド

```bash
# 全ワークスペースの型定義生成（wrangler.jsonc 作成後）
npm run typegen

# 全ワークスペースの TypeScript チェック
npm run typecheck

# 全自動テスト実行（auth-server + mcp-server）
npm test
```

## ライセンス

Private / Personal Use
