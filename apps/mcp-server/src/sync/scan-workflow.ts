import { logError, logInfo, logWarn } from "@cosense-mcp/shared";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { CosenseClient } from "../cosense/client.ts";
import { SubrequestBudget, type CosenseReadMode } from "../cosense/types.ts";
import { GatewayRepository } from "../db/repository.ts";

export interface ScanSyncParams {
  scanId: string;
  forceFullSync?: boolean;
  resetFailed?: boolean;
}

interface SlimRemotePage {
  id: string;
  title: string;
  updated: number;
  pin: number;
}

const LIST_PAGE_SIZE = 200;
const LOCK_TTL_SECONDS = 15 * 60;

export class ScanSyncWorkflow extends WorkflowEntrypoint<Env, ScanSyncParams> {
  override async run(event: WorkflowEvent<ScanSyncParams>, step: WorkflowStep): Promise<void> {
    const repo = new GatewayRepository(this.env.DB);
    const scanId = event.payload.scanId || `scan-${Date.now()}`;
    const lockOwner = event.instanceId;

    const acquired = await step.do("acquire-lock", async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      return repo.acquireSyncLock({
        lockOwner,
        scanId,
        ttlSeconds: LOCK_TTL_SECONDS,
        nowSec,
      });
    });

    if (!acquired) {
      logInfo("scan_sync_skipped_lock_busy", { scanId, instanceId: event.instanceId });
      return;
    }

    try {
      const allRemote: SlimRemotePage[] = [];
      let expectedTotalCount = 0;
      let skip = 0;
      let completedFullScan = false;
      let remainingBudget = 40;

      while (remainingBudget >= 5) {
        const pageBatch = await step.do(
          `fetch-list-${skip}`,
          { retries: { limit: 1, delay: "5 seconds", backoff: "exponential" } },
          async () => {
            const budget = new SubrequestBudget(remainingBudget, 2);
            const client = new CosenseClient({
              origin: this.env.COSENSE_ORIGIN,
              project: this.env.COSENSE_PROJECT,
              readMode: this.env.COSENSE_READ_MODE as CosenseReadMode,
              pat: this.env.COSENSE_PAT,
              serviceAccountKey: (this.env as unknown as Record<string, string | undefined>)
                .COSENSE_SERVICE_ACCOUNT_KEY,
              budget,
            });
            // Use sort=created so concurrent page edits do not shift skip boundaries
            const res = await client.listPages({
              limit: LIST_PAGE_SIZE,
              skip,
              sort: "created",
            });
            return {
              count: res.count,
              consumed: budget.consumed,
              pages: res.pages.map((p) => ({
                id: p.id,
                title: p.title,
                updated: p.updated,
                pin: p.pin ?? 0,
              })),
            };
          },
        );

        remainingBudget -= pageBatch.consumed;
        expectedTotalCount = pageBatch.count;
        allRemote.push(...pageBatch.pages);

        if (pageBatch.pages.length < LIST_PAGE_SIZE || allRemote.length >= expectedTotalCount) {
          completedFullScan = true;
          break;
        }
        skip += LIST_PAGE_SIZE;
      }

      const diffResult = await step.do("diff-and-enqueue", async () => {
        const nowSec = Math.floor(Date.now() / 1000);
        const localPages = await repo.listAllActivePages();
        const localById = new Map(localPages.map((p) => [p.page_id, p]));
        const remoteById = new Map<string, SlimRemotePage>();
        for (const p of allRemote) {
          remoteById.set(p.id, p);
        }

        const toEnqueue: Array<{ pageId: string; title: string; updatedAt: number; priority: number }> =
          [];
        const seenExistingIds: string[] = [];

        for (const remote of remoteById.values()) {
          const local = localById.get(remote.id);
          if (!local) {
            toEnqueue.push({
              pageId: remote.id,
              title: remote.title,
              updatedAt: remote.updated,
              priority: 0,
            });
          } else {
            seenExistingIds.push(remote.id);
            if (
              event.payload.forceFullSync ||
              remote.updated > local.updated_at ||
              remote.title !== local.title
            ) {
              toEnqueue.push({
                pageId: remote.id,
                title: remote.title,
                updatedAt: remote.updated,
                priority: 0,
              });
            }
          }
        }

        await repo.enqueuePagesForSync(toEnqueue, {
          resetAttempts: Boolean(event.payload.resetFailed),
          nowSec,
        });

        // Reset missing_scans for pages observed in this scan
        const RESET_BATCH = 40;
        for (let i = 0; i < seenExistingIds.length; i += RESET_BATCH) {
          const slice = seenExistingIds.slice(i, i + RESET_BATCH);
          await this.env.DB.batch(
            slice.map((id) =>
              this.env.DB.prepare(
                "UPDATE pages SET missing_scans = 0 WHERE page_id = ? AND missing_scans > 0",
              ).bind(id),
            ),
          );
        }

        // Deletion safety guard:
        // Only increment missing_scans when full scan completed cleanly and remote >= 90% of local count.
        const healthyScan =
          completedFullScan &&
          remoteById.size === expectedTotalCount &&
          (localPages.length === 0 || remoteById.size >= Math.floor(localPages.length * 0.9));

        let deletionCandidatesQueued = 0;
        if (healthyScan) {
          const missingLocal = localPages.filter((l) => !remoteById.has(l.page_id));
          if (missingLocal.length > 0) {
            for (let i = 0; i < missingLocal.length; i += RESET_BATCH) {
              const slice = missingLocal.slice(i, i + RESET_BATCH);
              await this.env.DB.batch(
                slice.map((p) =>
                  this.env.DB.prepare(
                    "UPDATE pages SET missing_scans = missing_scans + 1 WHERE page_id = ?",
                  ).bind(p.page_id),
                ),
              );
            }

            // Enqueue pages missing for >= 2 consecutive scans so BatchIndexWorkflow verifies 404 via getPage
            const confirmedCandidates = missingLocal
              .filter((p) => p.missing_scans + 1 >= 2)
              .map((p) => ({
                pageId: p.page_id,
                title: p.title,
                updatedAt: p.updated_at,
                priority: 0,
              }));
            if (confirmedCandidates.length > 0) {
              await repo.enqueuePagesForSync(confirmedCandidates, { nowSec });
              deletionCandidatesQueued = confirmedCandidates.length;
            }
          }
        } else {
          logWarn("scan_deletion_guard_triggered", {
            scanId,
            completedFullScan,
            remoteUnique: remoteById.size,
            expectedTotalCount,
            localActive: localPages.length,
          });
        }

        // Update total_pages_seen & cleanup expired idempotency/audit rows
        await this.env.DB.prepare("UPDATE sync_state SET total_pages_seen = ? WHERE id = 1")
          .bind(remoteById.size)
          .run();
        await repo.cleanupExpiredRecords(nowSec);

        const queueCounts = await repo.getPendingQueueCounts(nowSec);
        return {
          enqueued: toEnqueue.length,
          deletionCandidatesQueued,
          queueReady: queueCounts.ready,
          totalSeen: remoteById.size,
        };
      });

      await step.do("dispatch-batch", async () => {
        const nowSec = Math.floor(Date.now() / 1000);
        if (diffResult.queueReady > 0) {
          await repo.heartbeatSyncLock({
            lockOwner,
            status: "indexing",
            chainDepth: 0,
            ttlSeconds: LOCK_TTL_SECONDS,
            nowSec,
          });
          const batchId = `batch-${scanId}-0`.slice(0, 100);
          try {
            await this.env.BATCH_INDEX_WORKFLOW.create({
              id: batchId,
              params: { scanId, depth: 0 },
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.toLowerCase().includes("already exists")) {
              throw err;
            }
          }
          logInfo("scan_dispatched_batch", { scanId, batchId, ...diffResult });
        } else {
          const totalVec = await repo.getTotalVectorEstimate();
          await repo.releaseSyncLock({
            status: "idle",
            totalVectorsEst: totalVec,
            nowSec,
          });
          logInfo("scan_completed_no_changes", { scanId, ...diffResult });
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logError("scan_sync_failed", { scanId, error: msg });
      await step.do("release-lock-on-error", async () => {
        await repo.releaseSyncLock({
          status: "error",
          lastError: msg.slice(0, 300),
          nowSec: Math.floor(Date.now() / 1000),
        });
      });
      throw err;
    }
  }
}
