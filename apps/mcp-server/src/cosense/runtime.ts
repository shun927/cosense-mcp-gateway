import { logError } from "@cosense-mcp/shared";
import { CosenseClient } from "./client.ts";
import type { CosenseReadMode } from "./types.ts";
import type { GatewayRepository } from "../db/repository.ts";

export function buildCosenseClient(env: Env): CosenseClient {
  return new CosenseClient({
    origin: env.COSENSE_ORIGIN,
    project: env.COSENSE_PROJECT,
    readMode: env.COSENSE_READ_MODE as CosenseReadMode,
    pat: env.COSENSE_PAT,
    serviceAccountKey: (env as unknown as Record<string, string | undefined>)
      .COSENSE_SERVICE_ACCOUNT_KEY,
  });
}

export async function enqueuePostWriteIndex(
  env: Env,
  repo: GatewayRepository,
  params: { pageId: string | null; title: string; commitId: string | null },
): Promise<void> {
  if (!params.pageId) return;
  const nowSec = Math.floor(Date.now() / 1000);
  await repo.enqueuePagesForSync(
    [
      {
        pageId: params.pageId,
        title: params.title,
        updatedAt: nowSec,
        priority: 1,
      },
    ],
    { resetAttempts: true, nowSec },
  );

  const safeCommit = (params.commitId ?? String(nowSec)).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  const instanceId = `batch-write-${params.pageId}-${safeCommit}`.slice(0, 100);
  try {
    await env.BATCH_INDEX_WORKFLOW.create({
      id: instanceId,
      params: { scanId: `write-${params.pageId}-${safeCommit}`, depth: 0 },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes("already exists")) {
      logError("post_write_workflow_dispatch_failed", {
        pageId: params.pageId,
        error: msg,
      });
    }
  }
}
