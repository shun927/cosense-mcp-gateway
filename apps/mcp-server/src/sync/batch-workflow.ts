import { logError, logInfo, logWarn, sha256Hex } from "@cosense-mcp/shared";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { CosenseClient } from "../cosense/client.ts";
import {
  BudgetExhaustedError,
  SubrequestBudget,
  type CosenseReadMode,
} from "../cosense/types.ts";
import { GatewayRepository, type SyncQueueRow } from "../db/repository.ts";
import { buildVectorId, chunkPageContent } from "../search/chunker.ts";
import { AiQuotaExceededError, embedTexts, isAiQuotaError } from "../search/embeddings.ts";

export interface BatchIndexParams {
  scanId: string;
  depth: number;
}

const CLAIM_LIMIT = 10;
const INSTANCE_SUBREQUEST_BUDGET = 42;
const RESERVE_BUDGET_MARGIN = 8;
const MAX_CHAIN_DEPTH = 60;
const LOCK_TTL_SECONDS = 15 * 60;
const LEASE_SECONDS = 5 * 60;

function nextUtcMidnightDate(nowMs = Date.now()): Date {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 5, 0));
}

export class BatchIndexWorkflow extends WorkflowEntrypoint<Env, BatchIndexParams> {
  override async run(event: WorkflowEvent<BatchIndexParams>, step: WorkflowStep): Promise<void> {
    const repo = new GatewayRepository(this.env.DB);
    const scanId = event.payload.scanId || `batch-${Date.now()}`;
    const depth = event.payload.depth ?? 0;
    const lockOwner = event.instanceId;
    const maxVectors = Math.max(100, Number(this.env.MAX_VECTORS || 4000));
    const subbatchSize = Math.min(Math.max(Number(this.env.SUBBATCH_SIZE || 2), 1), 5);

    const claimResult = await step.do("claim-and-heartbeat", async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      await repo.heartbeatSyncLock({
        lockOwner,
        status: "indexing",
        chainDepth: depth,
        ttlSeconds: LOCK_TTL_SECONDS,
        nowSec,
      });

      const currentEst = await repo.getTotalVectorEstimate();
      if (currentEst >= maxVectors) {
        logWarn("vectorize_hard_cap_reached", {
          currentEst,
          maxVectors,
          scanId,
        });
        return { capped: true as const, items: [] as SyncQueueRow[] };
      }

      const items = await repo.claimSyncQueueBatch({
        leaseOwner: lockOwner,
        leaseSeconds: LEASE_SECONDS,
        limit: CLAIM_LIMIT,
        nowSec,
      });
      return { capped: false as const, items };
    });

    if (claimResult.capped) {
      await step.do("finish-hard-capped", async () => {
        const totalVec = await repo.getTotalVectorEstimate();
        await repo.releaseSyncLock({
          status: "idle",
          totalVectorsEst: totalVec,
          lastError: `Vectorize hard cap reached (${totalVec}/${maxVectors})`,
          nowSec: Math.floor(Date.now() / 1000),
        });
      });
      return;
    }

    let remainingBudget = INSTANCE_SUBREQUEST_BUDGET;
    let aiQuotaHit = false;
    const processedIds = new Set<string>();

    for (let i = 0; i < claimResult.items.length; i += subbatchSize) {
      if (remainingBudget < RESERVE_BUDGET_MARGIN) {
        logInfo("batch_budget_headroom_reached", {
          scanId,
          depth,
          remainingBudget,
          remainingItems: claimResult.items.length - i,
        });
        break;
      }

      const slice = claimResult.items.slice(i, i + subbatchSize);
      const subResult = await step.do(
        `process-subbatch-${i}`,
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

          const nowSec = Math.floor(Date.now() / 1000);
          let hitAiQuota = false;
          const doneIds: string[] = [];

          for (const item of slice) {
            if (!budget.hasHeadroom(3)) {
              break;
            }
            try {
              const existing = await repo.getPageById(item.page_id);
              const fetched = await client.getPage(item.title);

              if (!fetched) {
                // Confirmed 404 or persistent=false -> mark deleted and queue vector cleanup
                if (existing && existing.deleted_at === null) {
                  await repo.markPageDeletedAndQueueVectorCleanup({
                    pageId: existing.page_id,
                    activeGen: existing.active_gen,
                    nowSec,
                  });
                } else {
                  await this.env.DB.prepare("DELETE FROM sync_queue WHERE page_id = ?")
                    .bind(item.page_id)
                    .run();
                }
                doneIds.push(item.page_id);
                continue;
              }

              // Guard against rename + recreate under same title
              if (fetched.id !== item.page_id) {
                logWarn("sync_page_id_mismatch", {
                  queuedPageId: item.page_id,
                  fetchedPageId: fetched.id,
                  title: item.title,
                });
                await this.env.DB.prepare("DELETE FROM sync_queue WHERE page_id = ?")
                  .bind(item.page_id)
                  .run();
                doneIds.push(item.page_id);
                continue;
              }

              // Skip stale fetch if ledger already holds a newer version
              if (
                existing &&
                existing.deleted_at === null &&
                existing.updated_at > fetched.updated
              ) {
                await this.env.DB.prepare("DELETE FROM sync_queue WHERE page_id = ?")
                  .bind(item.page_id)
                  .run();
                doneIds.push(item.page_id);
                continue;
              }

              const lineTexts = fetched.lines.map((l) => l.text);
              const contentHash = await sha256Hex(`${fetched.title}\n${lineTexts.join("\n")}`);

              // If content & commit unchanged, skip embedding to conserve Workers AI Neurons
              if (
                existing &&
                existing.deleted_at === null &&
                existing.content_hash === contentHash &&
                existing.commit_id === (fetched.commitId ?? null) &&
                existing.chunk_count > 0
              ) {
                await repo.completeIndexedPage({
                  pageId: fetched.id,
                  title: fetched.title,
                  updatedAt: fetched.updated,
                  commitId: fetched.commitId ?? null,
                  contentHash,
                  nextGen: existing.active_gen,
                  previousGen: existing.active_gen,
                  chunkCount: existing.chunk_count,
                  truncated: existing.truncated === 1,
                  isPinned: (fetched.pin ?? 0) > 0,
                  nowSec,
                });
                doneIds.push(item.page_id);
                continue;
              }

              const { chunks, truncated } = chunkPageContent(fetched.title, lineTexts);
              const vectors = await embedTexts(
                this.env.AI,
                chunks.map((c) => c.text),
              );

              const previousGen = existing ? existing.active_gen : null;
              const nextGen = (existing ? existing.active_gen : 0) + 1;

              const records: VectorizeVector[] = chunks.map((chunk, idx) => ({
                id: buildVectorId(fetched.id, nextGen, chunk.chunkIndex),
                values: vectors[idx]!,
                metadata: {
                  pageId: fetched.id,
                  gen: nextGen,
                  title: fetched.title,
                  chunkIndex: chunk.chunkIndex,
                  updated: fetched.updated,
                  snippet: chunk.snippet,
                },
              }));

              await this.env.VECTORIZE.upsert(records);

              await repo.completeIndexedPage({
                pageId: fetched.id,
                title: fetched.title,
                updatedAt: fetched.updated,
                commitId: fetched.commitId ?? null,
                contentHash,
                nextGen,
                previousGen,
                chunkCount: chunks.length,
                truncated,
                isPinned: (fetched.pin ?? 0) > 0,
                nowSec,
              });
              doneIds.push(item.page_id);
            } catch (err) {
              if (err instanceof BudgetExhaustedError) {
                break;
              }
              if (err instanceof AiQuotaExceededError || isAiQuotaError(err)) {
                hitAiQuota = true;
                break;
              }
              const msg = err instanceof Error ? err.message : String(err);
              const backoff = Math.min(60 * 2 ** item.attempts, 1800);
              logError("batch_index_page_failed", {
                pageId: item.page_id,
                attempts: item.attempts + 1,
                error: msg,
              });
              await repo.markSyncQueueItemFailed({
                pageId: item.page_id,
                error: msg,
                backoffSeconds: backoff,
                nowSec,
              });
              doneIds.push(item.page_id);
            }
          }

          return {
            consumed: budget.consumed,
            hitAiQuota,
            doneIds,
          };
        },
      );

      remainingBudget -= subResult.consumed;
      for (const id of subResult.doneIds) processedIds.add(id);
      if (subResult.hitAiQuota) {
        aiQuotaHit = true;
        break;
      }
    }

    // Release leases for any claimed items not processed in this invocation
    const unprocessedIds = claimResult.items
      .map((item) => item.page_id)
      .filter((id) => !processedIds.has(id));

    if (unprocessedIds.length > 0) {
      await step.do("release-unprocessed-leases", async () => {
        await repo.releaseSyncQueueLease(unprocessedIds);
      });
    }

    if (aiQuotaHit) {
      const wakeAt = nextUtcMidnightDate();
      logWarn("workers_ai_daily_quota_sleeping", {
        scanId,
        depth,
        wakeAt: wakeAt.toISOString(),
      });
      await step.sleepUntil("wait-ai-quota-reset", wakeAt);
    }

    await step.do("flush-deletes-and-continue", async () => {
      const nowSec = Math.floor(Date.now() / 1000);

      // Flush queued stale/deleted vector IDs (retryable cleanup)
      const deleteIds = await repo.getVectorDeleteBatch(200);
      if (deleteIds.length > 0) {
        try {
          await this.env.VECTORIZE.deleteByIds(deleteIds);
          await repo.removeVectorDeleteIds(deleteIds);
        } catch (err) {
          logWarn("vector_delete_flush_failed", {
            count: deleteIds.length,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const totalVec = await repo.getTotalVectorEstimate();
      if (totalVec >= Math.floor(maxVectors * 0.8)) {
        logWarn("vectorize_usage_high", {
          totalVectorsEst: totalVec,
          maxVectors,
          percent: Math.round((totalVec / maxVectors) * 100),
        });
      }

      const queueCounts = await repo.getPendingQueueCounts(nowSec);
      if (queueCounts.ready > 0 && depth < MAX_CHAIN_DEPTH) {
        const nextDepth = depth + 1;
        const nextId = `batch-${scanId}-${nextDepth}`.slice(0, 100);
        try {
          await this.env.BATCH_INDEX_WORKFLOW.create({
            id: nextId,
            params: { scanId, depth: nextDepth },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.toLowerCase().includes("already exists")) {
            throw err;
          }
        }
        await repo.heartbeatSyncLock({
          lockOwner,
          status: "indexing",
          chainDepth: nextDepth,
          ttlSeconds: LOCK_TTL_SECONDS,
          nowSec,
        });
        logInfo("batch_chained_next", {
          scanId,
          nextDepth,
          remainingReady: queueCounts.ready,
          totalVectorsEst: totalVec,
        });
      } else {
        await repo.releaseSyncLock({
          status: "idle",
          totalVectorsEst: totalVec,
          lastError:
            queueCounts.failed > 0
              ? `${queueCounts.failed} page(s) failed after max retries`
              : null,
          nowSec,
        });
        logInfo("batch_sync_finished", {
          scanId,
          depth,
          failedCount: queueCounts.failed,
          totalVectorsEst: totalVec,
        });
      }
    });
  }
}
