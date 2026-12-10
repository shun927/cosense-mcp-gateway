import { logError, logInfo, timingSafeEqualString } from "@cosense-mcp/shared";
import { z } from "zod";
import { MAX_MCP_BODY_BYTES, readBoundedBody } from "../auth.ts";
import { CosenseApiError } from "../cosense/types.ts";
import { GatewayRepository } from "../db/repository.ts";
import { WriteGuardError } from "../db/write-guard.ts";
import {
  clearClipperSessionCookie,
  CLIPPER_CSRF_HEADER,
  CLIPPER_CSRF_VALUE,
  createClipperSessionCookie,
  getConfiguredClipperToken,
  isAllowedClipperOrigin,
  verifyClipperRequest,
} from "./auth.ts";
import { generateClipPreview, saveClip } from "./service.ts";
import {
  renderClipperAppPage,
  renderClipperLoginPage,
  renderClipperQuickSavePage,
} from "./ui.ts";

const CLIPPER_HTML_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const loginSchema = z.object({
  token: z.string().min(1).max(256),
});

const previewSchema = z.object({
  url: z.string().min(1).max(2048),
  title: z.string().max(300).optional(),
  selection: z.string().max(8000).optional(),
  note: z.string().max(8000).optional(),
  tags: z.union([z.string().max(300), z.array(z.string().max(60)).max(10)]).optional(),
  fetchMetadata: z.boolean().optional(),
  summarize: z.boolean().optional(),
  autoLink: z.boolean().optional(),
  disabledInlineLinks: z.array(z.string().max(200)).max(50).optional(),
  includeRelated: z.boolean().optional(),
  selectedRelatedPages: z.array(z.string().max(200)).max(10).optional(),
  mode: z.enum(["auto", "append"]).optional(),
  targetTitle: z.string().max(200).optional(),
  supplementOnly: z.boolean().optional(),
});

const saveSchema = previewSchema.extend({
  body: z.string().max(20000).optional(),
  idempotencyKey: z.string().min(8).max(128).optional(),
});

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(extraHeaders ?? {}),
    },
  });
}

function getClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

async function parseBoundedJson(
  request: Request,
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const bytes = await readBoundedBody(request, MAX_MCP_BODY_BYTES);
  if (bytes === null) {
    return {
      ok: false,
      response: jsonResponse(
        { error: "payload_too_large", message: "リクエストサイズが大きすぎます" },
        413,
      ),
    };
  }
  try {
    const text = new TextDecoder("utf-8").decode(bytes);
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: jsonResponse(
        { error: "invalid_json", message: "JSON の形式が不正です" },
        400,
      ),
    };
  }
}

function mapClipperError(err: unknown): Response {
  if (err instanceof WriteGuardError) {
    return jsonResponse({ error: err.code, message: err.message }, err.status);
  }
  if (err instanceof CosenseApiError) {
    return jsonResponse(
      { error: err.code, message: err.message },
      err.status >= 400 && err.status < 600 ? err.status : 502,
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  logError("clipper_unhandled_error", { message: msg });
  return jsonResponse(
    { error: "internal_error", message: "処理中に予期しないエラーが発生しました" },
    500,
  );
}

export async function handleClipperRoutes(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!isAllowedClipperOrigin(request, env.MCP_SERVER_URL)) {
    return jsonResponse({ error: "forbidden_origin", message: "許可されていない Origin です" }, 403);
  }

  const url = new URL(request.url);
  const ip = getClientIp(request);

  // 1. Lightweight Web UI: GET /clip
  if (request.method === "GET" && (url.pathname === "/clip" || url.pathname === "/clip/")) {
    const configured = getConfiguredClipperToken(env) !== null;
    const auth = await verifyClipperRequest(request, env);

    if (!auth.ok) {
      return new Response(
        renderClipperLoginPage({
          configured,
          initialQuery: url.search,
        }),
        { status: 200, headers: CLIPPER_HTML_HEADERS },
      );
    }

    const initialUrl = (url.searchParams.get("url") ?? "").slice(0, 2048);
    const initialTitle = (url.searchParams.get("title") ?? "").slice(0, 300);
    const initialSelection = (
      url.searchParams.get("selection") ??
      url.searchParams.get("quote") ??
      ""
    ).slice(0, 4000);
    const initialNote = (url.searchParams.get("note") ?? "").slice(0, 4000);
    const autoParam = url.searchParams.get("auto");

    if (initialUrl && (autoParam === "close" || autoParam === "open")) {
      const quickHtml = renderClipperQuickSavePage({
        autoMode: autoParam,
        url: initialUrl,
        title: initialTitle,
        selection: initialSelection,
        note: initialNote,
      });
      return new Response(quickHtml, { status: 200, headers: CLIPPER_HTML_HEADERS });
    }

    const repo = new GatewayRepository(env.DB);
    const writeEnabledRuntime = await repo.isWriteEnabled().catch(() => false);
    const initialMode = url.searchParams.get("mode") === "append" ? "append" : "auto";
    const initialTargetTitle = (url.searchParams.get("targetTitle") ?? "").slice(0, 200);
    const afterQuickSave = url.searchParams.get("afterQuickSave") === "1";
    const rawSavedUrl = (url.searchParams.get("savedUrl") ?? "").slice(0, 2048);
    const expectedCosenseOrigin = env.COSENSE_ORIGIN.replace(/\/+$/, "");
    const savedPageUrl =
      rawSavedUrl.startsWith(`${expectedCosenseOrigin}/`) ? rawSavedUrl : "";

    const html = renderClipperAppPage({
      project: env.COSENSE_PROJECT,
      writeEnabled: env.ENABLE_WRITE === "true" && writeEnabledRuntime,
      initialUrl,
      initialTitle,
      initialSelection,
      initialNote,
      initialMode,
      initialTargetTitle,
      afterQuickSave,
      savedPageUrl,
    });
    return new Response(html, { status: 200, headers: CLIPPER_HTML_HEADERS });
  }

  // 2. Session Login: POST /clip/api/login
  if (request.method === "POST" && url.pathname === "/clip/api/login") {
    if (request.headers.get(CLIPPER_CSRF_HEADER) !== CLIPPER_CSRF_VALUE) {
      return jsonResponse({ error: "csrf_header_required", message: "不正なリクエストです" }, 403);
    }
    const expected = getConfiguredClipperToken(env);
    if (!expected) {
      return jsonResponse(
        { error: "clipper_not_configured", message: "CLIPPER_TOKEN が設定されていません" },
        503,
      );
    }
    if (env.UNAUTH_LIMITER) {
      const { success } = await env.UNAUTH_LIMITER.limit({ key: `clipper-login:${ip}` });
      if (!success) {
        return jsonResponse(
          { error: "too_many_requests", message: "試行回数が多すぎます。1分後に再試行してください" },
          429,
          { "Retry-After": "60" },
        );
      }
    }

    const parsed = await parseBoundedJson(request);
    if (!parsed.ok) return parsed.response;
    const bodyRes = loginSchema.safeParse(parsed.data);
    if (!bodyRes.success) {
      return jsonResponse({ error: "invalid_request", message: "トークンを入力してください" }, 400);
    }

    const ok = await timingSafeEqualString(bodyRes.data.token.trim(), expected);
    if (!ok) {
      return jsonResponse({ error: "unauthorized", message: "トークンが正しくありません" }, 401);
    }

    const cookie = await createClipperSessionCookie(request, expected);
    logInfo("clipper_login_succeeded", {});
    return jsonResponse({ ok: true }, 200, { "Set-Cookie": cookie });
  }

  // 3. Session Logout: POST /clip/api/logout
  if (request.method === "POST" && url.pathname === "/clip/api/logout") {
    if (request.headers.get(CLIPPER_CSRF_HEADER) !== CLIPPER_CSRF_VALUE) {
      return jsonResponse({ error: "csrf_header_required", message: "不正なリクエストです" }, 403);
    }
    return jsonResponse({ ok: true }, 200, {
      "Set-Cookie": clearClipperSessionCookie(request),
    });
  }

  // 4. Authenticated Clipper APIs: POST /clip/api/preview & POST /clip/api/save
  if (
    request.method === "POST" &&
    (url.pathname === "/clip/api/preview" || url.pathname === "/clip/api/save")
  ) {
    const auth = await verifyClipperRequest(request, env);
    if (!auth.ok) {
      if (auth.status === 401 && env.UNAUTH_LIMITER) {
        await env.UNAUTH_LIMITER.limit({ key: `clipper-unauth:${ip}` }).catch(() => {});
      }
      return jsonResponse(
        {
          error: auth.error,
          message:
            auth.status === 503
              ? "CLIPPER_TOKEN が設定されていません"
              : "認証が必要です",
        },
        auth.status,
      );
    }

    // Cookie-authenticated POST requests must include the custom header to prevent CSRF
    if (
      auth.method === "cookie" &&
      request.headers.get(CLIPPER_CSRF_HEADER) !== CLIPPER_CSRF_VALUE
    ) {
      return jsonResponse({ error: "csrf_header_required", message: "不正なリクエストです" }, 403);
    }

    const parsed = await parseBoundedJson(request);
    if (!parsed.ok) return parsed.response;

    if (url.pathname === "/clip/api/preview") {
      if (env.MCP_READ_LIMITER) {
        const { success } = await env.MCP_READ_LIMITER.limit({ key: `clipper:read:${ip}` });
        if (!success) {
          return jsonResponse(
            { error: "too_many_requests", message: "リクエストが多すぎます。少し待ってから再試行してください" },
            429,
            { "Retry-After": "60" },
          );
        }
      }
      const validated = previewSchema.safeParse(parsed.data);
      if (!validated.success) {
        return jsonResponse(
          { error: "invalid_request", message: "入力パラメータが不正です" },
          400,
        );
      }
      try {
        const preview = await generateClipPreview(validated.data, { env });
        return jsonResponse(preview, 200);
      } catch (err) {
        return mapClipperError(err);
      }
    }

    // POST /clip/api/save
    if (env.MCP_WRITE_LIMITER) {
      const { success } = await env.MCP_WRITE_LIMITER.limit({ key: "clipper:write" });
      if (!success) {
        return jsonResponse(
          { error: "too_many_requests", message: "書き込みレート制限に達しました。1分後に再試行してください" },
          429,
          { "Retry-After": "60" },
        );
      }
    }
    const validated = saveSchema.safeParse(parsed.data);
    if (!validated.success) {
      return jsonResponse(
        { error: "invalid_request", message: "保存パラメータが不正です" },
        400,
      );
    }
    try {
      const saved = await saveClip(validated.data, { env });
      const detailQs = new URLSearchParams();
      detailQs.set("url", validated.data.url);
      detailQs.set("title", saved.title);
      if (validated.data.selection) detailQs.set("selection", validated.data.selection);
      if (validated.data.note) detailQs.set("note", validated.data.note);
      detailQs.set("mode", "append");
      detailQs.set("targetTitle", saved.title);
      detailQs.set("afterQuickSave", "1");
      if (saved.url) detailQs.set("savedUrl", saved.url);
      const detailUrl = `${url.origin}/clip?${detailQs.toString()}`;
      return jsonResponse(
        { ...saved, detailUrl },
        saved.action === "created" && saved.written ? 201 : 200,
      );
    } catch (err) {
      return mapClipperError(err);
    }
  }

  return jsonResponse({ error: "not_found" }, 404);
}
