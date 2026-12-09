import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CosenseClient } from "../src/cosense/client.ts";
import { CosenseApiError } from "../src/cosense/types.ts";
import { GatewayRepository } from "../src/db/repository.ts";
import { WriteGuard } from "../src/db/write-guard.ts";

const currentDir = dirname(fileURLToPath(import.meta.url));

/**
 * Minimal faithful D1Database adapter backed by Node's real in-memory SQLite (`node:sqlite`).
 * Runs the exact `migrations/0001_init.sql` schema and executes all prepared statements & batches.
 */
function createSqliteD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const migrationSql = readFileSync(resolve(currentDir, "../migrations/0001_init.sql"), "utf8");
  sqlite.exec(migrationSql);

  class FakePreparedStatement {
    private readonly sql: string;
    private readonly params: SQLInputValue[];

    constructor(sql: string, params: SQLInputValue[] = []) {
      this.sql = sql;
      this.params = params;
    }

    bind(...values: unknown[]): FakePreparedStatement {
      return new FakePreparedStatement(
        this.sql,
        values.map((v) => (v === undefined ? null : (v as SQLInputValue))),
      );
    }

    private execAll<T>(): { results: T[]; changes: number } {
      const stmt = sqlite.prepare(this.sql);
      const isReturningOrSelect =
        /^\s*(SELECT|WITH|PRAGMA)\b/i.test(this.sql) || /\bRETURNING\b/i.test(this.sql);
      if (isReturningOrSelect) {
        const rows = stmt.all(...this.params) as T[];
        const ch = sqlite.prepare("SELECT changes() AS c").get() as { c: number };
        return { results: rows, changes: Number(ch.c ?? rows.length) };
      }
      const res = stmt.run(...this.params);
      return { results: [], changes: Number(res.changes ?? 0) };
    }

    async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
      const { results } = this.execAll<Record<string, unknown>>();
      const row = results[0];
      if (!row) return null;
      if (col) return (row[col] as T) ?? null;
      return row as T;
    }

    async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const { results, changes } = this.execAll<T>();
      return {
        results,
        success: true,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: results.length,
          rows_written: changes,
          last_row_id: 0,
          changed_db: changes > 0,
          changes,
        },
      };
    }

    async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      return this.all<T>();
    }
  }

  return {
    prepare(sql: string) {
      return new FakePreparedStatement(sql) as unknown as D1PreparedStatement;
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN");
      try {
        const out: D1Result<T>[] = [];
        for (const s of statements) {
          out.push(await (s as unknown as FakePreparedStatement).all<T>());
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;
}

describe("WriteGuard & GatewayRepository with real SQLite D1 schema", () => {
  it("reserves quota + idempotency + audit before Cosense call, handles dedupe and key reuse", async () => {
    const db = createSqliteD1();
    const repo = new GatewayRepository(db);
    const guard = new WriteGuard(repo);
    const cosense = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "cosense-mcp-gateway",
      readMode: "public",
      fetcher: async () => new Response("Not Found", { status: 404 }),
    });

    const actor = { actorId: "google-sub-1", clientId: "claude", authMethod: "oauth" as const };
    const limits = { maxDailyGlobal: 2, maxDailyVm: 1, isPublicProject: true };

    // 1. First reservation succeeds
    const r1 = await guard.reserveWrite({
      actor,
      operation: "create_note",
      title: "Test Page",
      rawContent: "Hello world",
      explicitIdempotencyKey: "idem-key-1234",
      limits,
      cosense,
      nowSec: 1_700_000_000,
    });
    expect(r1.kind).toBe("reserved");
    if (r1.kind !== "reserved") throw new Error("expected reserved");
    expect(r1.dailyWritesRemaining).toBe(1);
    expect(r1.plannedLineIds.length).toBe(2); // title + 1 body line

    // 2. Finalize success
    await guard.finalizeSuccess({
      reservation: r1,
      actor,
      actualTitle: "Test Page",
      pageId: "p-1",
      commitId: "c-1",
      response: { status: "created", title: "Test Page", commitId: "c-1" },
      written: true,
      nowSec: 1_700_000_005,
    });

    // 3. Same key + same payload => deduped without consuming quota
    const r2 = await guard.reserveWrite({
      actor,
      operation: "create_note",
      title: "Test Page",
      rawContent: "Hello world",
      explicitIdempotencyKey: "idem-key-1234",
      limits,
      cosense,
      nowSec: 1_700_000_010,
    });
    expect(r2.kind).toBe("deduped");
    if (r2.kind === "deduped") {
      expect(r2.response.status).toBe("deduped");
    }

    // 4. Same key + different payload => IDEMPOTENCY_KEY_REUSED
    await expect(
      guard.reserveWrite({
        actor,
        operation: "create_note",
        title: "Test Page",
        rawContent: "Different body",
        explicitIdempotencyKey: "idem-key-1234",
        limits,
        cosense,
        nowSec: 1_700_000_015,
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });

    // 5. Definite Cosense failure refunds daily quota
    const r3 = await guard.reserveWrite({
      actor,
      operation: "append_to_note",
      title: "Missing",
      rawContent: "appended",
      explicitIdempotencyKey: "idem-key-5678",
      limits,
      cosense,
      nowSec: 1_700_000_020,
    });
    expect(r3.kind).toBe("reserved");
    if (r3.kind !== "reserved") throw new Error("expected reserved");
    expect(r3.dailyWritesRemaining).toBe(0);

    await guard.finalizeFailure({
      reservation: r3,
      actor,
      error: new CosenseApiError("Not found", 404, "NOT_FOUND"),
      nowSec: 1_700_000_025,
    });

    // Quota was refunded back to 1 used out of 2, so another write succeeds
    const r4 = await guard.reserveWrite({
      actor,
      operation: "create_note",
      title: "Another Page",
      rawContent: "body",
      explicitIdempotencyKey: "idem-key-9999",
      limits,
      cosense,
      nowSec: 1_700_000_030,
    });
    expect(r4.kind).toBe("reserved");
  });

  it("recovers pending write after lost response by matching plannedLineIds on Cosense", async () => {
    const db = createSqliteD1();
    const repo = new GatewayRepository(db);
    const guard = new WriteGuard(repo);
    const actor = { actorId: "google-sub-1", clientId: "claude", authMethod: "oauth" as const };
    const limits = { maxDailyGlobal: 10, maxDailyVm: 5, isPublicProject: true };

    let injectedLineId = "";
    const cosense = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "cosense-mcp-gateway",
      readMode: "public",
      fetcher: async () =>
        new Response(
          JSON.stringify({
            id: "page-1",
            title: "My Page",
            persistent: true,
            commitId: "commit-recovered",
            updated: 1_700_000_100,
            lines: [
              { id: "line-0", text: "My Page" },
              { id: injectedLineId, text: "Appended text" },
            ],
          }),
          { status: 200 },
        ),
    });

    const r1 = await guard.reserveWrite({
      actor,
      operation: "append_to_note",
      title: "My Page",
      rawContent: "Appended text",
      explicitIdempotencyKey: "lost-resp-key-1",
      limits,
      cosense,
      nowSec: 1_700_000_000,
    });
    expect(r1.kind).toBe("reserved");
    if (r1.kind !== "reserved") throw new Error("expected reserved");
    injectedLineId = r1.plannedLineIds[0]!;

    // Simulate network timeout (unknown outcome) -> stays pending
    await guard.finalizeFailure({
      reservation: r1,
      actor,
      error: new Error("socket timeout"),
      nowSec: 1_700_000_005,
    });

    // Retry with same key -> detects plannedLineId on Cosense and recovers as deduped!
    const r2 = await guard.reserveWrite({
      actor,
      operation: "append_to_note",
      title: "My Page",
      rawContent: "Appended text",
      explicitIdempotencyKey: "lost-resp-key-1",
      limits,
      cosense,
      nowSec: 1_700_000_020,
    });
    expect(r2.kind).toBe("deduped");
    if (r2.kind === "deduped") {
      expect(r2.response.recoveredFromPending).toBe(true);
      expect(r2.response.commitId).toBe("commit-recovered");
    }
  });

  it("enforces runtime kill-switch, DLP rejection, and CAS sync lock + atomic queue claim", async () => {
    const db = createSqliteD1();
    const repo = new GatewayRepository(db);
    const guard = new WriteGuard(repo);
    const cosense = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "cosense-mcp-gateway",
      readMode: "public",
      fetcher: async () => new Response("Not Found", { status: 404 }),
    });
    const actor = { actorId: "vm-write", clientId: "vm-write", authMethod: "vm_token" as const };
    const limits = { maxDailyGlobal: 30, maxDailyVm: 2, isPublicProject: true };

    // DLP blocks secrets
    await expect(
      guard.reserveWrite({
        actor,
        operation: "create_note",
        title: "Leak",
        rawContent: "my token is pat_superSecretToken12345",
        limits,
        cosense,
      }),
    ).rejects.toMatchObject({ code: "DLP_REJECTED" });

    // Kill-switch blocks writes immediately without redeploy
    await repo.setWriteEnabled(false);
    await expect(
      guard.reserveWrite({
        actor,
        operation: "create_note",
        title: "Safe Note",
        rawContent: "normal text",
        limits,
        cosense,
      }),
    ).rejects.toMatchObject({ code: "WRITE_DISABLED" });

    // CAS sync lock prevents double acquisition until TTL expires
    expect(
      await repo.acquireSyncLock({ lockOwner: "w1", scanId: "s1", ttlSeconds: 600, nowSec: 1000 }),
    ).toBe(true);
    expect(
      await repo.acquireSyncLock({ lockOwner: "w2", scanId: "s2", ttlSeconds: 600, nowSec: 1100 }),
    ).toBe(false);
    // Expired lock can be reclaimed
    expect(
      await repo.acquireSyncLock({ lockOwner: "w2", scanId: "s2", ttlSeconds: 600, nowSec: 1700 }),
    ).toBe(true);

    // Atomic queue claim + generation vector cleanup queue
    await repo.enqueuePagesForSync(
      [{ pageId: "p1", title: "Page 1", updatedAt: 500, priority: 1 }],
      { nowSec: 1700 },
    );
    const claimed1 = await repo.claimSyncQueueBatch({
      leaseOwner: "batch-1",
      leaseSeconds: 300,
      limit: 10,
      nowSec: 1700,
    });
    expect(claimed1.length).toBe(1);
    // Second concurrent claim sees empty while lease is active
    const claimed2 = await repo.claimSyncQueueBatch({
      leaseOwner: "batch-2",
      leaseSeconds: 300,
      limit: 10,
      nowSec: 1710,
    });
    expect(claimed2.length).toBe(0);

    // Complete page with gen 2 queues old gen 1 vector IDs for deletion
    await repo.completeIndexedPage({
      pageId: "p1",
      title: "Page 1",
      updatedAt: 500,
      commitId: "c1",
      contentHash: "hash1",
      nextGen: 2,
      previousGen: 1,
      chunkCount: 2,
      truncated: false,
      isPinned: false,
      nowSec: 1720,
    });
    const toDelete = await repo.getVectorDeleteBatch(20);
    expect(toDelete).toEqual(["p1:1:0", "p1:1:1", "p1:1:2", "p1:1:3"]);
    const activeGens = await repo.getActiveGenerationsByPageIds(["p1"]);
    expect(activeGens.get("p1")).toBe(2);
  });
});
