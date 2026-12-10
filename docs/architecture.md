# アーキテクチャ設計

本プロジェクトは **Cloudflare Workers Free プラン（$0/月）** の制約下で、セキュリティと長期運用性を両立させるための設計を採用しています。

---

## 1. 2-Worker 分離と認証・認可設計

認証基盤（`cosense-auth-server`）と業務ロジック（`cosense-mcp-server`）を分離し、Service Binding RPC（`AUTH_SERVER.validateToken()`）でトークン検証を行います。

### OAuth 2.1 セキュリティ不変条件

- **本人固定認証**: Google OIDC ID トークンを Google JWKS（RS256）で署名検証し、`iss` / `aud` / `exp` / `iat` / `nonce` / `email_verified` をチェックした上で、`ALLOWED_GOOGLE_SUB` と `ALLOWED_GOOGLE_EMAIL` の両方を定数時間比較で照合します。
- **`redirect_uri` 許可リスト**: `ALLOWED_REDIRECT_PATTERNS` を DCR（`clientRegistrationCallback`）・CIMD・`/authorize`・`/callback` の全段階で強制し、オープンリダイレクトやフィッシングを防止します。
- **PKCE `S256` 強制**: パブリック／機密クライアントを問わず全クライアントに PKCE `S256` を要求します。
- **RFC 8707 Resource Indicators**: `resource` パラメータを正規化して `ALLOWED_RESOURCES` と厳格照合し、発行トークンの audience を MCP サーバーへ束縛します。
- **最小権限の同意画面**: 承認画面（`consent.ts`）では完全な `redirect_uri` を明示し、`mcp:write` スコープは既定 OFF とします。実行時の権限判定はキャッシュ済み `props` ではなく、検証済み `ctx.auth.scope` のみを信頼します。
- **境界防御**: MCP サーバー外側ルーターで `Host` ヘッダー検証（DNS リバインディング対策）、`Origin` 検証、CORS プリフライト（認証前）、128 KB ボディサイズ上限（`Content-Length` なしストリームでも実測）、および用途別 Rate Limiting を実施します。

### ヘッドレス環境向けスコープ限定トークン

- `cmcp_vm_` プレフィックス＋暗号論的乱数 32 バイト（base64url、計 51 文字以上）の Secret（`VM_READ_TOKEN` / `VM_WRITE_TOKEN`）を設定した場合のみ有効化されます（未設定時はフェイルクローズ）。
- `VM_WRITE_TOKEN` には通常 OAuth 枠とは独立した厳しめの日次書き込み上限（`MAX_DAILY_VM_WRITES`）を適用します。

---

## 2. Cloudflare Free プラン（$0/月）最適化

| サービス | Free プラン主な制約 | 本プロジェクトの適合設計 |
| :--- | :--- | :--- |
| **Workers** | CPU 10 ms / invocation、サブリクエスト 50 / invocation | 同期一覧取得を `limit=250` に分割、サブバッチ既定 `SUBBATCH_SIZE=2`、`get_note` のリンク取得を既定 `false` にして CPU を抑制。 |
| **Workflows** | 外部サブリクエスト 50 / instance | `SubrequestBudget` でリトライ・リダイレクト込みの実 HTTP 試行回数を計測。残予算が少なくなったら次 `BatchIndexWorkflow` を決定的 ID で自動チェーン起動。 |
| **Vectorize** | 500 万 Stored 次元 / アカウント共有（1024d で約 4,882 ベクトル） | チャンク長 1,600 文字・オーバーラップ 150 文字・1 ページ最大 4 チャンクに制限。`MAX_VECTORS` ハードキャップと `VECTORIZE.describe()` 突き合わせ、障害/上限時はキーワード検索へ自動縮退。 |
| **Workers AI** | 10,000 Neurons / 日 | コンテンツハッシュ＋`commitId` が不変なページは再埋め込みをスキップ。日次上限（4006 等）検知時は `step.sleep` で次 UTC 日へ自動繰り越し。 |
| **Workers KV** | 1,000 writes / 日（アカウント共有） | KV は OAuth 2.1 専用に限定し、CIMD の KV キャッシュは無効化。同期台帳・キュー・冪等予約・監査ログはすべて D1（10 万 writes / 日）へ集約。 |
| **D1** | 50 クエリ / invocation、500 MB / DB | `db.batch()` でクエリを集約。冪等キーや古い監査ログの肥大化を防ぐ構成。 |

---

## 3. 同期・世代付きベクトル管理

インデックスへの書き込み経路を `BatchIndexWorkflow` の 1 本に集約し、並行書き込みによる古いデータの上書きや削除復活を構造的に防止しています。

- **CAS ロック + Lease**: `sync_state` で `lock_owner` / `lock_expires_at` / `heartbeat_at` を管理し、`sync_queue` は `UPDATE ... RETURNING *` で原子的に claim します。
- **世代付きベクトル ID**: ベクトル ID を `${pageId}:${gen}:${chunkIndex}` とし、D1 `pages.active_gen` に現行世代を記録します。検索時は D1 の `active_gen` と一致するヒットのみを採用し、旧世代ベクトルは `vector_deletes` キュー経由で非同期削除します。
- **削除健全性ガード**: 一覧ページングの揺れによる誤削除を防ぐため、取得件数がローカル比で急減した場合は削除を見送り、不在カウンタ（`missing_scans`）が 2 回連続または個別 `getPage` 404 で削除を確定します。

---

## 4. 書き込み安全機構（WriteGuard）

1. **実行時キルスイッチ**: `ENABLE_WRITE` 環境変数と D1 `runtime_config.write_enabled` の両方が有効な場合のみ書き込みを許可。
2. **公開プロジェクト DLP**: `COSENSE_READ_MODE="public"` 時、送信前にタイトル・本文を検査し、API キー・Cosense PAT・VM トークン・PEM 秘密鍵・JWT・メールアドレス・電話番号・Luhn 通過カード番号を検出したら Cosense を叩かず拒否します。
3. **送信前 D1 原子予約**: Cosense API を呼ぶ前に `db.batch()` で「日次枠確保（`daily_write_counts`）」「冪等レコード `pending` 予約（`write_idempotency`、事前生成行 ID・入力ハッシュ保存）」「監査ログ記録（`write_audit_log`、失敗時フェイルクローズ）」を一括実行します。
4. **応答喪失からの復旧**: Cosense への `submit` 後に通信断等で結果が不明になった場合、事前生成した行 ID を Cosense 側から照合して反映済みか未反映かを判定し、二重追記を防ぎます。
5. **Cosense API 契約**: `page-edit-for-ai/preview` → `/submit` フローを実装し、`NotFastForward` の競合リトライ、90 KB ペイロードガード、自動サフィックス付与検知、リダイレクト先プロジェクト検証を行います。

---

## 5. D1 データベーススキーマ概要

[apps/mcp-server/migrations/0001_init.sql](../apps/mcp-server/migrations/0001_init.sql) で以下のテーブルを管理します：

- `pages`: 同期済みページ台帳（`active_gen`, `chunk_count`, `content_hash`, `commit_id`, `missing_scans`, `deleted_at`）
- `sync_queue`: インデックス待ちキュー（`lease_owner`, `lease_until`, `not_before`, `attempts`, `last_error`）
- `vector_deletes`: 旧世代・削除ページ用ベクトル削除キュー
- `sync_state`: 同期ロック・進捗・ハートビート管理
- `runtime_config`: 書き込み緊急停止フラグ（`write_enabled`）
- `daily_write_counts`: 日次書き込み上限カウンタ（全体枠・VM 枠）
- `write_idempotency`: 送信前予約・結果キャッシュ・応答喪失復旧用テーブル
- `write_audit_log`: 全書き込み試行の監査ログ

---

## 6. Web クリッパー設計（`/clip`・`/clip/api/*`）

`cosense-mcp-server` に同居させることで、追加 Worker や KV 書き込みを増やさずに既存の D1 台帳・Vectorize・WriteGuard・即時再インデックス基盤を再利用します。

- **認証と境界防御**: `CLIPPER_TOKEN`（32 文字以上、未設定時フェイルクローズ）による `Authorization: Bearer`（iOS ショートカット向け）と、HMAC-SHA256 署名付き HttpOnly Cookie（`__Host-clipper_session`、KV 書き込み 0、ブラウザ向け）の 2 方式をサポート。`/clip/api/*` は同一オリジン制限に加え、Cookie 認証時の POST にカスタムヘッダー（`X-Requested-With: cosense-clipper`）を要求し CSRF を防止します。
- **SSRF 対策付きメタ情報取得**: URL は `http/https` の公開ホストのみ許可し、プライベート IP・ループバック・IPv4-mapped IPv6・数値 IP 難読化・内部ホストおよびリダイレクト先を遮断します。HTML 読み取りは 128 KB ストリーミング上限＋タイムアウトで保護し、YouTube / X は公式 oEmbed API を使用します。
- **控えめな自動リンクと関連ページ**:
  - 本文中の既存ページ名自動リンクは D1 `pages` テーブルを辞書とし、短い語（日本語 2 文字以下・英数字 3 文字以下）・日付・汎用ストップワード・URL/既存ブラケット/コードブロック内を除外、最長一致・初回出現のみ・最大 5 件に抑制します。
  - 関連ページ候補は Vectorize のセマンティック検索で高類似度（`>= 0.72`）のみ最大 3 件を提示し、該当なしの場合は関連欄を出力しません。
- **安全な書き込みと追記フォールバック**: 全書き込みが `WriteGuard`（キルスイッチ・公開 DLP・日次上限・冪等・監査ログ `auth_method='clipper_token'`）を経由し、同名ページが既に存在する場合はエラーにせず `---` 区切り線付きで末尾追記します。書き込み成功後は即座に `BatchIndexWorkflow` へキュー投入します。
