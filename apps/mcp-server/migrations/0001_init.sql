-- 0. Runtime config (emergency kill-switch without redeploy)
CREATE TABLE IF NOT EXISTS runtime_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO runtime_config (key, value, updated_at)
VALUES ('write_enabled', 'true', 0);

-- 1. Indexed pages ledger (active generation, deletion confirmation, version checks)
CREATE TABLE IF NOT EXISTS pages (
  page_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  commit_id TEXT,
  content_hash TEXT NOT NULL,
  active_gen INTEGER NOT NULL DEFAULT 1,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0,
  is_pinned INTEGER NOT NULL DEFAULT 0,
  missing_scans INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  indexed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pages_updated ON pages(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pages_title ON pages(title);
CREATE INDEX IF NOT EXISTS idx_pages_active ON pages(deleted_at, is_pinned);

-- 2. Vectorize stale/deleted ID deletion queue (retryable cleanup)
CREATE TABLE IF NOT EXISTS vector_delete_queue (
  vector_id TEXT PRIMARY KEY,
  enqueued_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

-- 3. Batch sync queue (atomic lease, backoff, preserved attempts)
CREATE TABLE IF NOT EXISTS sync_queue (
  page_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  target_updated_at INTEGER NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  enqueued_at INTEGER NOT NULL,
  not_before INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_queue_claim
  ON sync_queue(attempts, not_before, lease_until, priority DESC, enqueued_at ASC);

-- 4. Sync job state (CAS lock, heartbeat, TTL recovery)
CREATE TABLE IF NOT EXISTS sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'idle',
  lock_owner TEXT,
  lock_expires_at INTEGER,
  heartbeat_at INTEGER,
  scan_id TEXT,
  chain_depth INTEGER NOT NULL DEFAULT 0,
  last_scan_at INTEGER,
  last_completed_at INTEGER,
  total_pages_seen INTEGER NOT NULL DEFAULT 0,
  total_vectors_est INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

INSERT OR IGNORE INTO sync_state (id, status) VALUES (1, 'idle');

-- 5. Pre-flight write idempotency reservation
CREATE TABLE IF NOT EXISTS write_idempotency (
  actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  title TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  planned_line_ids_json TEXT,
  response_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON write_idempotency(expires_at);

-- 6. Daily write counters (atomic pre-reservation, UTC date)
CREATE TABLE IF NOT EXISTS daily_write_counts (
  utc_date TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (utc_date, scope_key)
);

-- 7. Write audit log (pre-inserted before Cosense call, fail-closed)
CREATE TABLE IF NOT EXISTS write_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  client_id TEXT,
  auth_method TEXT NOT NULL,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  requested_title TEXT NOT NULL,
  actual_title TEXT,
  page_id TEXT,
  commit_id TEXT,
  content_sha256 TEXT NOT NULL,
  line_count INTEGER NOT NULL,
  char_count INTEGER NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_created ON write_audit_log(created_at DESC);
