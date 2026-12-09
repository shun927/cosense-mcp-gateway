import {
  logError,
  logInfo,
  SCOPE_READ,
  SCOPE_WRITE,
  type VerifiedMcpAuth,
} from "@cosense-mcp/shared";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CosenseClient } from "../cosense/client.ts";
import { appendCosenseLines, createCosensePage } from "../cosense/edit.ts";
import { validateTitle } from "../cosense/encode.ts";
import { CosenseApiError, type CosenseReadMode } from "../cosense/types.ts";
import { GatewayRepository } from "../db/repository.ts";
import { WriteGuard, WriteGuardError } from "../db/write-guard.ts";
import { searchNotesUnified } from "../search/hybrid.ts";

function buildCosenseClient(env: Env): CosenseClient {
  return new CosenseClient({
    origin: env.COSENSE_ORIGIN,
    project: env.COSENSE_PROJECT,
    readMode: env.COSENSE_READ_MODE as CosenseReadMode,
    pat: env.COSENSE_PAT,
    serviceAccountKey: (env as unknown as Record<string, string | undefined>)
      .COSENSE_SERVICE_ACCOUNT_KEY,
  });
}

async function checkLimiter(limiter: RateLimit | undefined, key: string): Promise<void> {
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) {
    throw new WriteGuardError("RATE_LIMITED", "Rate limit exceeded. Retry in a minute.", 429);
  }
}

function formatSafeToolError(toolName: string, err: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  const requestId = crypto.randomUUID();
  if (err instanceof WriteGuardError) {
    logInfo("mcp_tool_guard_rejected", {
      requestId,
      tool: toolName,
      code: err.code,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `${err.code}: ${err.message} (requestId: ${requestId})`,
        },
      ],
    };
  }
  if (err instanceof CosenseApiError) {
    logError("mcp_tool_cosense_error", {
      requestId,
      tool: toolName,
      status: err.status,
      code: err.code,
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `COSENSE_ERROR (${err.code}): ${err.message} (requestId: ${requestId})`,
        },
      ],
    };
  }

  logError("mcp_tool_unexpected_error", {
    requestId,
    tool: toolName,
    message: err instanceof Error ? err.message : String(err),
  });
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `INTERNAL_ERROR: Tool "${toolName}" failed unexpectedly. (requestId: ${requestId})`,
      },
    ],
  };
}

async function enqueuePostWriteIndex(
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

export function createCosenseMcpServer(params: {
  env: Env;
  auth: VerifiedMcpAuth;
  writeEnabledRuntime: boolean;
}): McpServer {
  const { env, auth, writeEnabledRuntime } = params;
  const server = new McpServer({
    name: `cosense-${env.COSENSE_PROJECT}`,
    version: "2.1.0",
  });

  const repo = new GatewayRepository(env.DB);
  const cosense = buildCosenseClient(env);
  const readKey = `${auth.userId}:${auth.clientId}`;
  const writeKey = `${auth.userId}:${auth.clientId}`;
  const canRead = auth.scopes.includes(SCOPE_READ);
  const canWrite =
    env.ENABLE_WRITE === "true" && writeEnabledRuntime && auth.scopes.includes(SCOPE_WRITE);

  // 1. search_notes
  server.registerTool(
    "search_notes",
    {
      description:
        "Cosenseプロジェクト内のノートを検索します。既定の hybrid は意味検索（Vectorize）と全文キーワード検索を RRF 統合します。曖昧な概念検索は semantic、厳密語句検索は keyword を指定できます。",
      inputSchema: z.object({
        query: z.string().min(1).max(300).describe("検索クエリまたは探したい内容の説明"),
        mode: z.enum(["hybrid", "semantic", "keyword"]).default("hybrid"),
        limit: z.number().int().min(1).max(20).default(5),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, mode, limit }) => {
      try {
        if (!canRead) {
          throw new WriteGuardError("INSUFFICIENT_SCOPE", "Requires mcp:read scope.", 403);
        }
        await checkLimiter(env.MCP_READ_LIMITER, readKey);
        const output = await searchNotesUnified({
          ai: env.AI,
          vectorize: env.VECTORIZE,
          repo,
          cosense,
          query,
          mode,
          limit,
        });
        return {
          structuredContent: output as unknown as Record<string, unknown>,
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        };
      } catch (err) {
        return formatSafeToolError("search_notes", err);
      }
    },
  );

  // 2. get_note
  server.registerTool(
    "get_note",
    {
      description:
        "指定タイトルのCosenseページ本文を取得します。長文ページは offset / maxChars で分割取得でき、includeLinks=true で 1hop/2hop 関連ページ一覧も取得できます。",
      inputSchema: z.object({
        title: z.string().min(1).max(200).describe("取得するページタイトル"),
        offset: z.number().int().min(0).default(0).describe("本文取得開始の文字オフセット"),
        maxChars: z.number().int().min(500).max(30000).default(12000).describe("最大取得文字数"),
        includeLinks: z
          .boolean()
          .default(false)
          .describe("true の場合、1hop / 2hop 関連ページ一覧（各最大15件）も取得する"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ title, offset, maxChars, includeLinks }) => {
      try {
        if (!canRead) {
          throw new WriteGuardError("INSUFFICIENT_SCOPE", "Requires mcp:read scope.", 403);
        }
        await checkLimiter(env.MCP_READ_LIMITER, readKey);
        const validTitle = validateTitle(title);
        const page = await cosense.getPage(validTitle);
        if (!page) {
          return {
            isError: true,
            content: [{ type: "text", text: `NOT_FOUND: ページ "${validTitle}" は存在しません。` }],
          };
        }

        const fullBody = page.lines.map((l) => l.text).join("\n");
        const sliced = fullBody.slice(offset, offset + maxChars);
        const truncated = offset + sliced.length < fullBody.length;

        let links1hop: string[] | undefined;
        let links2hop: string[] | undefined;
        if (includeLinks) {
          const [l1, l2] = await Promise.all([
            cosense.getLinks1Hop(page.title).catch(() => ({ links1hop: [] })),
            cosense.getLinks2Hop(page.title).catch(() => ({ links2hop: [] })),
          ]);
          links1hop = (l1.links1hop ?? []).slice(0, 15).map((p) => p.title);
          links2hop = (l2.links2hop ?? []).slice(0, 15).map((p) => p.title);
        }

        const payload = {
          pageId: page.id,
          title: page.title,
          url: cosense.pageUrl(page.title),
          updated: new Date(page.updated * 1000).toISOString(),
          totalChars: fullBody.length,
          offset,
          returnedChars: sliced.length,
          truncated,
          body: sliced,
          ...(links1hop !== undefined ? { links1hop } : {}),
          ...(links2hop !== undefined ? { links2hop } : {}),
        };

        return {
          structuredContent: payload as unknown as Record<string, unknown>,
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        };
      } catch (err) {
        return formatSafeToolError("get_note", err);
      }
    },
  );

  // 3. list_recent_notes
  server.registerTool(
    "list_recent_notes",
    {
      description:
        "最近更新されたCosenseページの一覧を取得します。既定ではピン留めページを除外し、上限付きページングで必要件数を収集します。",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20),
        excludePinned: z.boolean().default(true),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, excludePinned }) => {
      try {
        if (!canRead) {
          throw new WriteGuardError("INSUFFICIENT_SCOPE", "Requires mcp:read scope.", 403);
        }
        await checkLimiter(env.MCP_READ_LIMITER, readKey);

        const collected: Array<{
          pageId: string;
          title: string;
          url: string;
          updated: string;
          pinned: boolean;
          snippet: string;
        }> = [];
        const MAX_LIST_PAGES_CALLS = 3;
        const PAGE_BATCH = Math.max(limit, 50);
        let skip = 0;
        let truncated = false;

        for (let call = 0; call < MAX_LIST_PAGES_CALLS; call++) {
          const res = await cosense.listPages({
            limit: PAGE_BATCH,
            skip,
            sort: "updated",
          });
          for (const p of res.pages) {
            const isPinned = (p.pin ?? 0) > 0;
            if (excludePinned && isPinned) continue;
            collected.push({
              pageId: p.id,
              title: p.title,
              url: cosense.pageUrl(p.title),
              updated: new Date(p.updated * 1000).toISOString(),
              pinned: isPinned,
              snippet: (p.descriptions ?? []).slice(0, 2).join(" ").slice(0, 240),
            });
            if (collected.length >= limit) break;
          }

          if (collected.length >= limit) break;
          if (res.pages.length < PAGE_BATCH || skip + res.pages.length >= res.count) {
            break;
          }
          skip += PAGE_BATCH;
          if (call === MAX_LIST_PAGES_CALLS - 1) {
            truncated = true;
          }
        }

        const payload = {
          items: collected.slice(0, limit),
          truncated,
        };
        return {
          structuredContent: payload as unknown as Record<string, unknown>,
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        };
      } catch (err) {
        return formatSafeToolError("list_recent_notes", err);
      }
    },
  );

  // Write tools are only registered when ENABLE_WRITE=true, runtime kill-switch is on, and token holds mcp:write
  if (canWrite) {
    const guard = new WriteGuard(repo);
    const limits = {
      maxDailyGlobal: Math.max(1, Number(env.MAX_DAILY_WRITES || 30)),
      maxDailyVm: Math.max(1, Number(env.MAX_DAILY_VM_WRITES || 5)),
      isPublicProject: env.COSENSE_READ_MODE === "public",
    };
    const actor = {
      actorId: auth.userId,
      clientId: auth.clientId,
      authMethod: auth.authMethod,
    };

    // 4. create_note
    server.registerTool(
      "create_note",
      {
        description:
          "新しいCosenseページを作成します。同名ページが既に存在する場合は上書きせずエラーになります（公開プロジェクトでは即座に公開されます）。",
        inputSchema: z.object({
          title: z.string().min(1).max(200).describe("新規ページのタイトル"),
          body: z.string().min(1).max(20000).describe("Cosense記法の本文（タイトル行は不要）"),
          idempotencyKey: z
            .string()
            .min(8)
            .max(128)
            .optional()
            .describe("リトライ時の重複作成を防ぐための任意の一意キー"),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ title, body, idempotencyKey }) => {
        try {
          if (env.ENABLE_WRITE !== "true" || !auth.scopes.includes(SCOPE_WRITE)) {
            throw new WriteGuardError("INSUFFICIENT_SCOPE", "Write permission not granted.", 403);
          }
          await checkLimiter(env.MCP_WRITE_LIMITER, writeKey);
          const validTitle = validateTitle(title);

          const reservation = await guard.reserveWrite({
            actor,
            operation: "create_note",
            title: validTitle,
            rawContent: body,
            explicitIdempotencyKey: idempotencyKey,
            limits,
            cosense,
          });

          if (reservation.kind === "deduped") {
            return {
              structuredContent: reservation.response,
              content: [{ type: "text", text: JSON.stringify(reservation.response, null, 2) }],
            };
          }

          try {
            const created = await createCosensePage(cosense, {
              title: validTitle,
              body,
              plannedLineIds: reservation.plannedLineIds,
            });
            const output = {
              status: "created",
              title: created.actualTitle,
              requestedTitle: created.requestedTitle,
              titleRenamed: created.titleRenamed,
              url: created.url,
              commitId: created.commitId,
              dailyWritesRemaining: reservation.dailyWritesRemaining,
            };
            await guard.finalizeSuccess({
              reservation,
              actor,
              actualTitle: created.actualTitle,
              pageId: created.pageId,
              commitId: created.commitId,
              response: output,
              written: true,
            });
            await enqueuePostWriteIndex(env, repo, {
              pageId: created.pageId,
              title: created.actualTitle,
              commitId: created.commitId,
            });
            return {
              structuredContent: output,
              content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            };
          } catch (err) {
            await guard.finalizeFailure({ reservation, actor, error: err }).catch(() => {});
            throw err;
          }
        } catch (err) {
          return formatSafeToolError("create_note", err);
        }
      },
    );

    // 5. append_to_note
    server.registerTool(
      "append_to_note",
      {
        description:
          "既存のCosenseページの末尾にテキストを追記します。未存在ページはエラーとなり暗黙作成しません。既存の文章は変更・削除しません。",
        inputSchema: z.object({
          title: z.string().min(1).max(200).describe("追記対象の既存ページタイトル"),
          text: z.string().min(1).max(10000).describe("末尾に追加するCosense記法のテキスト"),
          idempotencyKey: z
            .string()
            .min(8)
            .max(128)
            .optional()
            .describe("リトライ時の二重追記を防ぐための任意の一意キー"),
          allowDuplicateTail: z
            .boolean()
            .default(false)
            .describe("末尾と同一内容の追記を明示的に許可する場合のみ true"),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ title, text, idempotencyKey, allowDuplicateTail }) => {
        try {
          if (env.ENABLE_WRITE !== "true" || !auth.scopes.includes(SCOPE_WRITE)) {
            throw new WriteGuardError("INSUFFICIENT_SCOPE", "Write permission not granted.", 403);
          }
          await checkLimiter(env.MCP_WRITE_LIMITER, writeKey);
          const validTitle = validateTitle(title);

          const reservation = await guard.reserveWrite({
            actor,
            operation: "append_to_note",
            title: validTitle,
            rawContent: text,
            explicitIdempotencyKey: idempotencyKey,
            limits,
            cosense,
          });

          if (reservation.kind === "deduped") {
            return {
              structuredContent: reservation.response,
              content: [{ type: "text", text: JSON.stringify(reservation.response, null, 2) }],
            };
          }

          // Only enable tail-dedupe heuristic when no explicit idempotencyKey was given
          // and payload is non-trivial (>= 2 lines or >= 20 chars) to avoid false positives on short items
          const lineCount = text.replace(/\r\n/g, "\n").split("\n").length;
          const checkTailDedupe =
            !allowDuplicateTail &&
            reservation.usedAutoKey &&
            (lineCount >= 2 || text.trim().length >= 20);

          try {
            const appended = await appendCosenseLines(cosense, {
              title: validTitle,
              text,
              plannedLineIds: reservation.plannedLineIds,
              checkTailDedupe,
            });
            const output = {
              status: appended.status,
              written: appended.written,
              title: appended.title,
              url: appended.url,
              ...(appended.commitId ? { commitId: appended.commitId } : {}),
              linesAdded: appended.linesAdded,
              dailyWritesRemaining: appended.written
                ? reservation.dailyWritesRemaining
                : reservation.dailyWritesRemaining + 1,
            };
            await guard.finalizeSuccess({
              reservation,
              actor,
              actualTitle: appended.title,
              pageId: appended.pageId,
              commitId: appended.commitId ?? null,
              response: output,
              written: appended.written,
            });
            if (appended.written) {
              await enqueuePostWriteIndex(env, repo, {
                pageId: appended.pageId,
                title: appended.title,
                commitId: appended.commitId ?? null,
              });
            }
            return {
              structuredContent: output,
              content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            };
          } catch (err) {
            await guard.finalizeFailure({ reservation, actor, error: err }).catch(() => {});
            throw err;
          }
        } catch (err) {
          return formatSafeToolError("append_to_note", err);
        }
      },
    );
  }

  return server;
}
