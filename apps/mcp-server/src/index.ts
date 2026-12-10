import {
  applyCorsHeaders,
  checkOrigin,
  isAllowedHost,
  logError,
  logInfo,
  normalizeResourceUrl,
  SCOPE_READ,
  SCOPE_WRITE,
} from "@cosense-mcp/shared";
import { getResourceServer, verifyAdminToken } from "./auth.ts";
import { handleClipperRoutes } from "./clipper/routes.ts";
import { GatewayRepository } from "./db/repository.ts";
import { BatchIndexWorkflow } from "./sync/batch-workflow.ts";
import { ScanSyncWorkflow } from "./sync/scan-workflow.ts";

export { BatchIndexWorkflow, ScanSyncWorkflow };

function getClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

function withCors(response: Response, allowedOrigin: string | null): Response {
  if (!allowedOrigin) return response;
  const headers = new Headers(response.headers);
  applyCorsHeaders(headers, allowedOrigin);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...(extraHeaders ?? {}),
    },
  });
}

function buildProtectedResourceMetadataResponse(env: Env): Response {
  const resource = normalizeResourceUrl(env.MCP_SERVER_URL);
  const authServer = env.AUTH_SERVER_URL.replace(/\/+$/, "");
  return jsonResponse({
    resource,
    authorization_servers: [authServer],
    scopes_supported: [SCOPE_READ, SCOPE_WRITE],
    bearer_methods_supported: ["header"],
    resource_name: `Cosense Remote MCP (${env.COSENSE_PROJECT})`,
  });
}

async function handleAdminRoutes(request: Request, env: Env): Promise<Response> {
  if (env.ADMIN_LIMITER) {
    const { success } = await env.ADMIN_LIMITER.limit({ key: `admin:${getClientIp(request)}` });
    if (!success) {
      return jsonResponse({ error: "too_many_requests" }, 429, { "Retry-After": "60" });
    }
  }

  const authError = await verifyAdminToken(request, env);
  if (authError) return authError;

  const url = new URL(request.url);
  const repo = new GatewayRepository(env.DB);

  if (request.method === "POST" && url.pathname === "/admin/sync") {
    let body: { forceFullSync?: boolean; resetFailed?: boolean } = {};
    try {
      const text = await request.text();
      if (text.trim().length > 0) {
        body = JSON.parse(text) as { forceFullSync?: boolean; resetFailed?: boolean };
      }
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }

    const bucket = Math.floor(Date.now() / 60_000);
    const scanId = `manual-${bucket}${body.forceFullSync ? "-full" : ""}`;
    const workflowId = `scan-${scanId}`.slice(0, 100);
    try {
      await env.SCAN_SYNC_WORKFLOW.create({
        id: workflowId,
        params: {
          scanId,
          forceFullSync: Boolean(body.forceFullSync),
          resetFailed: Boolean(body.resetFailed),
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes("already exists")) {
        throw err;
      }
    }
    logInfo("admin_sync_triggered", { workflowId, scanId });
    return jsonResponse({ accepted: true, workflowId, scanId }, 202);
  }

  if (request.method === "GET" && url.pathname === "/admin/status") {
    const nowSec = Math.floor(Date.now() / 1000);
    const [syncState, queueCounts, writeEnabled, totalVecEst, vecDescribe] = await Promise.all([
      repo.getSyncState(),
      repo.getPendingQueueCounts(nowSec),
      repo.isWriteEnabled(),
      repo.getTotalVectorEstimate(),
      env.VECTORIZE.describe().catch(() => null),
    ]);

    const staleLock =
      syncState.status !== "idle" &&
      syncState.lock_expires_at !== null &&
      syncState.lock_expires_at < nowSec;

    return jsonResponse({
      project: env.COSENSE_PROJECT,
      enableWriteEnv: env.ENABLE_WRITE === "true",
      writeEnabledRuntime: writeEnabled,
      maxVectorsCap: Number(env.MAX_VECTORS || 4000),
      totalVectorsEstD1: totalVecEst,
      vectorizeActualCount:
        vecDescribe?.vectorsCount ??
        (vecDescribe as { vectorCount?: number } | null)?.vectorCount ??
        null,
      syncState,
      staleLock,
      queue: queueCounts,
    });
  }

  if (request.method === "POST" && url.pathname === "/admin/write-disable") {
    await repo.setWriteEnabled(false);
    logInfo("admin_write_disabled");
    return jsonResponse({ writeEnabledRuntime: false });
  }

  if (request.method === "POST" && url.pathname === "/admin/write-enable") {
    await repo.setWriteEnabled(true);
    logInfo("admin_write_enabled");
    return jsonResponse({ writeEnabledRuntime: true });
  }

  return jsonResponse({ error: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // 1. Host header validation (DNS rebinding guard)
    if (!isAllowedHost(request, env.MCP_SERVER_URL)) {
      return jsonResponse({ error: "forbidden_host" }, 403);
    }

    const url = new URL(request.url);

    // 1.5. Web Clipper routes (/clip and /clip/api/*) use dedicated same-origin & CSRF policy
    if (url.pathname === "/clip" || url.pathname.startsWith("/clip/")) {
      return handleClipperRoutes(request, env);
    }

    // 2. Origin header validation (CLI / server-to-server without Origin allowed)
    const originCheck = checkOrigin(request, env.ALLOWED_ORIGINS, env.MCP_SERVER_URL);
    if (!originCheck.allowed) {
      return jsonResponse({ error: "forbidden_origin" }, 403);
    }

    // 3. CORS preflight before auth
    if (request.method === "OPTIONS") {
      const headers = new Headers();
      applyCorsHeaders(headers, originCheck.origin);
      return new Response(null, { status: 204, headers });
    }

    // 4. Unauthenticated health check (no project/config disclosure)
    if (request.method === "GET" && url.pathname === "/health") {
      return withCors(jsonResponse({ ok: true }), originCheck.origin);
    }

    // 5. Unauthenticated RFC 9728 Protected Resource Metadata
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      return withCors(buildProtectedResourceMetadataResponse(env), originCheck.origin);
    }

    // 6. Admin endpoints
    if (url.pathname.startsWith("/admin/")) {
      const res = await handleAdminRoutes(request, env);
      return withCors(res, originCheck.origin);
    }

    // 7. MCP endpoint
    // Allow GET through OAuthResourceServer so unauthenticated GET /mcp probes still receive
    // RFC 9728 401 + WWW-Authenticate (authenticated GET /mcp returns 405 inside auth.ts).
    if (url.pathname === "/mcp") {
      if (request.method !== "POST" && request.method !== "GET") {
        return withCors(
          new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: "POST, OPTIONS" },
          }),
          originCheck.origin,
        );
      }

      // Rate-limit unauthenticated probing before RPC / KV lookups
      const authHeader = request.headers.get("Authorization");
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        if (env.UNAUTH_LIMITER) {
          const { success } = await env.UNAUTH_LIMITER.limit({
            key: `unauth:${getClientIp(request)}`,
          });
          if (!success) {
            return withCors(
              jsonResponse({ error: "too_many_requests" }, 429, { "Retry-After": "60" }),
              originCheck.origin,
            );
          }
        }
      }

      const rs = getResourceServer(env);
      const res = await rs.fetch(request, env, ctx);
      return withCors(res, originCheck.origin);
    }

    return withCors(jsonResponse({ error: "not_found" }, 404), originCheck.origin);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const slot = Math.floor(controller.scheduledTime / (60 * 60 * 1000));
    const scanId = `cron-${slot}`;
    const workflowId = `scan-${scanId}`.slice(0, 100);
    try {
      await env.SCAN_SYNC_WORKFLOW.create({
        id: workflowId,
        params: { scanId, forceFullSync: false, resetFailed: false },
      });
      logInfo("cron_scan_sync_dispatched", { workflowId, scanId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("already exists")) {
        logInfo("cron_scan_sync_already_exists", { workflowId });
        return;
      }
      logError("cron_scan_sync_failed", { workflowId, error: msg });
      throw err;
    }
  },
} satisfies ExportedHandler<Env>;
