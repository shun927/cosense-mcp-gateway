import { buildGenerationVectorIds } from "../search/chunker.ts";

export interface PageLedgerRow {
  page_id: string;
  title: string;
  updated_at: number;
  commit_id: string | null;
  content_hash: string;
  active_gen: number;
  chunk_count: number;
  truncated: number;
  is_pinned: number;
  missing_scans: number;
  deleted_at: number | null;
  indexed_at: number;
}

export interface SyncQueueRow {
  page_id: string;
  title: string;
  target_updated_at: number;
  priority: number;
  enqueued_at: number;
  not_before: number;
  lease_owner: string | null;
  lease_until: number | null;
  attempts: number;
  last_error: string | null;
}

export interface SyncStateRow {
  id: number;
  status: string;
  lock_owner: string | null;
  lock_expires_at: number | null;
  heartbeat_at: number | null;
  scan_id: string | null;
  chain_depth: number;
  last_scan_at: number | null;
  last_completed_at: number | null;
  total_pages_seen: number;
  total_vectors_est: number;
  last_error: string | null;
}

export interface WriteIdempotencyRow {
  actor_id: string;
  idempotency_key: string;
  operation: string;
  title: string;
  request_hash: string;
  status: "pending" | "done" | "failed";
  planned_line_ids_json: string | null;
  response_json: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

export function getUtcDateString(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export class GatewayRepository {
  readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async isWriteEnabled(): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT value FROM runtime_config WHERE key = 'write_enabled'")
      .first<{ value: string }>();
    return row ? row.value === "true" : true;
  }

  async setWriteEnabled(enabled: boolean, nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO runtime_config (key, value, updated_at)
         VALUES ('write_enabled', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(enabled ? "true" : "false", nowSec)
      .run();
  }

  async getSyncState(): Promise<SyncStateRow> {
    const row = await this.db
      .prepare("SELECT * FROM sync_state WHERE id = 1")
      .first<SyncStateRow>();
    if (!row) {
      await this.db.prepare("INSERT OR IGNORE INTO sync_state (id, status) VALUES (1, 'idle')").run();
      return {
        id: 1,
        status: "idle",
        lock_owner: null,
        lock_expires_at: null,
        heartbeat_at: null,
        scan_id: null,
        chain_depth: 0,
        last_scan_at: null,
        last_completed_at: null,
        total_pages_seen: 0,
        total_vectors_est: 0,
        last_error: null,
      };
    }
    return row;
  }

  /**
   * Atomic CAS lock acquisition for ScanSyncWorkflow.
   */
  async acquireSyncLock(params: {
    lockOwner: string;
    scanId: string;
    ttlSeconds: number;
    nowSec: number;
  }): Promise<boolean> {
    const expiresAt = params.nowSec + params.ttlSeconds;
    const res = await this.db
      .prepare(
        `UPDATE sync_state
         SET status = 'scanning',
             lock_owner = ?,
             lock_expires_at = ?,
             heartbeat_at = ?,
             scan_id = ?,
             chain_depth = 0,
             last_scan_at = ?,
             last_error = NULL
         WHERE id = 1
           AND (status = 'idle' OR status = 'error' OR lock_expires_at IS NULL OR lock_expires_at < ?)`,
      )
      .bind(
        params.lockOwner,
        expiresAt,
        params.nowSec,
        params.scanId,
        params.nowSec,
        params.nowSec,
      )
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  async heartbeatSyncLock(params: {
    lockOwner: string;
    status: "scanning" | "indexing";
    chainDepth?: number;
    ttlSeconds: number;
    nowSec: number;
  }): Promise<void> {
    const expiresAt = params.nowSec + params.ttlSeconds;
    await this.db
      .prepare(
        `UPDATE sync_state
         SET status = ?,
             lock_owner = ?,
             lock_expires_at = ?,
             heartbeat_at = ?,
             chain_depth = COALESCE(?, chain_depth)
         WHERE id = 1`,
      )
      .bind(params.status, params.lockOwner, expiresAt, params.nowSec, params.chainDepth ?? null)
      .run();
  }

  async releaseSyncLock(params: {
    status: "idle" | "error";
    totalVectorsEst?: number;
    lastError?: string | null;
    nowSec: number;
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE sync_state
         SET status = ?,
             lock_owner = NULL,
             lock_expires_at = NULL,
             heartbeat_at = ?,
             last_completed_at = CASE WHEN ? = 'idle' THEN ? ELSE last_completed_at END,
             total_vectors_est = COALESCE(?, total_vectors_est),
             last_error = ?
         WHERE id = 1`,
      )
      .bind(
        params.status,
        params.nowSec,
        params.status,
        params.nowSec,
        params.totalVectorsEst ?? null,
        params.lastError ?? null,
      )
      .run();
  }

  async listAllActivePages(): Promise<PageLedgerRow[]> {
    const res = await this.db
      .prepare("SELECT * FROM pages WHERE deleted_at IS NULL")
      .all<PageLedgerRow>();
    return res.results;
  }

  async listActivePageTitles(limit = 5000): Promise<string[]> {
    const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 10000);
    const res = await this.db
      .prepare(
        "SELECT title FROM pages WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?",
      )
      .bind(safeLimit)
      .all<{ title: string }>();
    return res.results.map((r) => r.title);
  }

  async getPageById(pageId: string): Promise<PageLedgerRow | null> {
    return (
      (await this.db
        .prepare("SELECT * FROM pages WHERE page_id = ?")
        .bind(pageId)
        .first<PageLedgerRow>()) ?? null
    );
  }

  async getActiveGenerationsByPageIds(pageIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (pageIds.length === 0) return map;

    const unique = Array.from(new Set(pageIds));
    const placeholders = unique.map(() => "?").join(",");
    const res = await this.db
      .prepare(
        `SELECT page_id, active_gen FROM pages
         WHERE deleted_at IS NULL AND page_id IN (${placeholders})`,
      )
      .bind(...unique)
      .all<{ page_id: string; active_gen: number }>();

    for (const row of res.results) {
      map.set(row.page_id, row.active_gen);
    }
    return map;
  }

  async getTotalVectorEstimate(): Promise<number> {
    const row = await this.db
      .prepare("SELECT COALESCE(SUM(chunk_count), 0) AS total FROM pages WHERE deleted_at IS NULL")
      .first<{ total: number }>();
    return Number(row?.total ?? 0);
  }

  async enqueuePagesForSync(
    items: Array<{ pageId: string; title: string; updatedAt: number; priority?: number }>,
    options: { resetAttempts?: boolean; nowSec: number },
  ): Promise<void> {
    if (items.length === 0) return;

    const BATCH_LIMIT = 40;
    for (let i = 0; i < items.length; i += BATCH_LIMIT) {
      const slice = items.slice(i, i + BATCH_LIMIT);
      const stmts = slice.map((item) =>
        this.db
          .prepare(
            options.resetAttempts
              ? `INSERT INTO sync_queue (page_id, title, target_updated_at, priority, enqueued_at, not_before, attempts, last_error)
                 VALUES (?, ?, ?, ?, ?, 0, 0, NULL)
                 ON CONFLICT(page_id) DO UPDATE SET
                   title = excluded.title,
                   target_updated_at = MAX(sync_queue.target_updated_at, excluded.target_updated_at),
                   priority = MAX(sync_queue.priority, excluded.priority),
                   not_before = 0,
                   attempts = 0,
                   last_error = NULL`
              : `INSERT INTO sync_queue (page_id, title, target_updated_at, priority, enqueued_at, not_before)
                 VALUES (?, ?, ?, ?, ?, 0)
                 ON CONFLICT(page_id) DO UPDATE SET
                   title = excluded.title,
                   target_updated_at = MAX(sync_queue.target_updated_at, excluded.target_updated_at),
                   priority = MAX(sync_queue.priority, excluded.priority)`,
          )
          .bind(item.pageId, item.title, item.updatedAt, item.priority ?? 0, options.nowSec),
      );
      await this.db.batch(stmts);
    }
  }

  async claimSyncQueueBatch(params: {
    leaseOwner: string;
    leaseSeconds: number;
    limit: number;
    nowSec: number;
  }): Promise<SyncQueueRow[]> {
    const leaseUntil = params.nowSec + params.leaseSeconds;
    const res = await this.db
      .prepare(
        `UPDATE sync_queue
         SET lease_owner = ?, lease_until = ?
         WHERE page_id IN (
           SELECT page_id FROM sync_queue
           WHERE attempts < 3
             AND not_before <= ?
             AND (lease_until IS NULL OR lease_until < ?)
           ORDER BY priority DESC, enqueued_at ASC
           LIMIT ?
         )
         RETURNING *`,
      )
      .bind(params.leaseOwner, leaseUntil, params.nowSec, params.nowSec, params.limit)
      .all<SyncQueueRow>();
    return res.results;
  }

  async releaseSyncQueueLease(pageIds: string[]): Promise<void> {
    if (pageIds.length === 0) return;
    const stmts = pageIds.map((id) =>
      this.db
        .prepare("UPDATE sync_queue SET lease_owner = NULL, lease_until = NULL WHERE page_id = ?")
        .bind(id),
    );
    await this.db.batch(stmts);
  }

  async markSyncQueueItemFailed(params: {
    pageId: string;
    error: string;
    backoffSeconds: number;
    nowSec: number;
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE sync_queue
         SET attempts = attempts + 1,
             not_before = ?,
             lease_owner = NULL,
             lease_until = NULL,
             last_error = ?
         WHERE page_id = ?`,
      )
      .bind(params.nowSec + params.backoffSeconds, params.error.slice(0, 300), params.pageId)
      .run();
  }

  async completeIndexedPage(params: {
    pageId: string;
    title: string;
    updatedAt: number;
    commitId: string | null;
    contentHash: string;
    nextGen: number;
    previousGen: number | null;
    chunkCount: number;
    truncated: boolean;
    isPinned: boolean;
    nowSec: number;
  }): Promise<void> {
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO pages (
             page_id, title, updated_at, commit_id, content_hash,
             active_gen, chunk_count, truncated, is_pinned, missing_scans, deleted_at, indexed_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
           ON CONFLICT(page_id) DO UPDATE SET
             title = excluded.title,
             updated_at = excluded.updated_at,
             commit_id = excluded.commit_id,
             content_hash = excluded.content_hash,
             active_gen = excluded.active_gen,
             chunk_count = excluded.chunk_count,
             truncated = excluded.truncated,
             is_pinned = excluded.is_pinned,
             missing_scans = 0,
             deleted_at = NULL,
             indexed_at = excluded.indexed_at`,
        )
        .bind(
          params.pageId,
          params.title,
          params.updatedAt,
          params.commitId,
          params.contentHash,
          params.nextGen,
          params.chunkCount,
          params.truncated ? 1 : 0,
          params.isPinned ? 1 : 0,
          params.nowSec,
        ),
      this.db.prepare("DELETE FROM sync_queue WHERE page_id = ?").bind(params.pageId),
    ];

    if (params.previousGen !== null && params.previousGen !== params.nextGen) {
      const oldIds = buildGenerationVectorIds(params.pageId, params.previousGen);
      for (const vid of oldIds) {
        stmts.push(
          this.db
            .prepare(
              "INSERT OR IGNORE INTO vector_delete_queue (vector_id, enqueued_at, attempts) VALUES (?, ?, 0)",
            )
            .bind(vid, params.nowSec),
        );
      }
    }

    await this.db.batch(stmts);
  }

  async markPageDeletedAndQueueVectorCleanup(params: {
    pageId: string;
    activeGen: number;
    nowSec: number;
  }): Promise<void> {
    const oldIds = buildGenerationVectorIds(params.pageId, params.activeGen);
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare("UPDATE pages SET deleted_at = ?, chunk_count = 0 WHERE page_id = ?")
        .bind(params.nowSec, params.pageId),
      this.db.prepare("DELETE FROM sync_queue WHERE page_id = ?").bind(params.pageId),
    ];
    for (const vid of oldIds) {
      stmts.push(
        this.db
          .prepare(
            "INSERT OR IGNORE INTO vector_delete_queue (vector_id, enqueued_at, attempts) VALUES (?, ?, 0)",
          )
          .bind(vid, params.nowSec),
      );
    }
    await this.db.batch(stmts);
  }

  async getPendingQueueCounts(nowSec: number): Promise<{ ready: number; failed: number; total: number }> {
    const row = await this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN attempts < 3 AND not_before <= ? THEN 1 ELSE 0 END) AS ready,
           SUM(CASE WHEN attempts >= 3 THEN 1 ELSE 0 END) AS failed,
           COUNT(*) AS total
         FROM sync_queue`,
      )
      .bind(nowSec)
      .first<{ ready: number | null; failed: number | null; total: number | null }>();
    return {
      ready: Number(row?.ready ?? 0),
      failed: Number(row?.failed ?? 0),
      total: Number(row?.total ?? 0),
    };
  }

  async getVectorDeleteBatch(limit = 200): Promise<string[]> {
    const res = await this.db
      .prepare("SELECT vector_id FROM vector_delete_queue ORDER BY enqueued_at ASC LIMIT ?")
      .bind(limit)
      .all<{ vector_id: string }>();
    return res.results.map((r) => r.vector_id);
  }

  async removeVectorDeleteIds(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const BATCH = 40;
    for (let i = 0; i < ids.length; i += BATCH) {
      const slice = ids.slice(i, i + BATCH);
      await this.db.batch(
        slice.map((id) =>
          this.db.prepare("DELETE FROM vector_delete_queue WHERE vector_id = ?").bind(id),
        ),
      );
    }
  }

  async cleanupExpiredRecords(nowSec: number): Promise<void> {
    const ninetyDaysAgo = nowSec - 90 * 24 * 60 * 60;
    await this.db.batch([
      this.db.prepare("DELETE FROM write_idempotency WHERE expires_at < ?").bind(nowSec),
      this.db.prepare("DELETE FROM write_audit_log WHERE created_at < ?").bind(ninetyDaysAgo),
    ]);
  }
}
