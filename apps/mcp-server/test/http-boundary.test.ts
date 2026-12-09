import { checkOrigin, isAllowedHost, VM_TOKEN_PREFIX } from "@cosense-mcp/shared";
import { describe, expect, it } from "vitest";
import { MAX_MCP_BODY_BYTES, readBoundedBody, validateVmScopedToken } from "../src/auth.ts";
import worker from "../src/index.ts";

function makeMockEnv(overrides: Partial<Record<string, unknown>> = {}): Env {
  return {
    COSENSE_ORIGIN: "https://scrapbox.io",
    COSENSE_PROJECT: "cosense-mcp-gateway",
    COSENSE_READ_MODE: "public",
    ENABLE_WRITE: "false",
    MAX_DAILY_WRITES: "30",
    MAX_DAILY_VM_WRITES: "5",
    MAX_VECTORS: "200",
    SUBBATCH_SIZE: "2",
    AUTH_SERVER_URL: "https://cosense-auth-server-dev.example.workers.dev",
    MCP_SERVER_URL: "https://cosense-mcp-gateway-dev.example.workers.dev/mcp",
    ALLOWED_ORIGINS: "https://claude.ai,https://chatgpt.com",
    COSENSE_PAT: "pat_test_secret_1234567890",
    ADMIN_ACCESS_TOKEN: "a".repeat(40),
    ...overrides,
  } as unknown as Env;
}

const dummyCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

describe("HTTP boundary & security checks", () => {
  it("allows /health without auth and does not disclose project name", async () => {
    const env = makeMockEnv();
    const res = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/health"),
      env,
      dummyCtx,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("publishes RFC 9728 Protected Resource Metadata without authentication", async () => {
    const env = makeMockEnv();
    const res = await worker.fetch(
      new Request(
        "https://cosense-mcp-gateway-dev.example.workers.dev/.well-known/oauth-protected-resource/mcp",
      ),
      env,
      dummyCtx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.resource).toBe("https://cosense-mcp-gateway-dev.example.workers.dev/mcp");
    expect(body.authorization_servers).toEqual([
      "https://cosense-auth-server-dev.example.workers.dev",
    ]);
  });

  it("returns 401 with resource_metadata on unauthenticated GET /mcp and 405 on DELETE /mcp", async () => {
    const env = makeMockEnv();
    const getRes = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/mcp", { method: "GET" }),
      env,
      dummyCtx,
    );
    expect(getRes.status).toBe(401);
    expect(getRes.headers.get("WWW-Authenticate")).toContain("resource_metadata=");

    const delRes = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/mcp", { method: "DELETE" }),
      env,
      dummyCtx,
    );
    expect(delRes.status).toBe(405);
  });

  it("rejects disallowed Host and Origin headers, allows CLI without Origin", async () => {
    const env = makeMockEnv();
    expect(
      isAllowedHost(
        new Request("https://evil.example/mcp", { headers: { Host: "evil.example" } }),
        env.MCP_SERVER_URL,
      ),
    ).toBe(false);

    const badOrigin = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/health", {
        headers: { Origin: "https://evil.example" },
      }),
      env,
      dummyCtx,
    );
    expect(badOrigin.status).toBe(403);

    const goodPreflight = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/mcp", {
        method: "OPTIONS",
        headers: { Origin: "https://claude.ai" },
      }),
      env,
      dummyCtx,
    );
    expect(goodPreflight.status).toBe(204);
    expect(goodPreflight.headers.get("Access-Control-Allow-Origin")).toBe("https://claude.ai");

    expect(
      checkOrigin(
        new Request("https://cosense-mcp-gateway-dev.example.workers.dev/mcp"),
        env.ALLOWED_ORIGINS,
        env.MCP_SERVER_URL,
      ),
    ).toEqual({ allowed: true, origin: null });
  });

  it("enforces bounded body size even without Content-Length header", async () => {
    const oversized = new Uint8Array(MAX_MCP_BODY_BYTES + 10);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversized);
        controller.close();
      },
    });
    const req = new Request("https://example.com/mcp", {
      method: "POST",
      body: stream,
      // @ts-expect-error duplex required by Node undici for streaming request bodies
      duplex: "half",
    });
    expect(await readBoundedBody(req, MAX_MCP_BODY_BYTES)).toBeNull();
  });

  it("validates VM scoped tokens with minimum entropy and fail-closed defaults", async () => {
    const validReadToken = `${VM_TOKEN_PREFIX}${"R".repeat(43)}`;
    const validWriteToken = `${VM_TOKEN_PREFIX}${"W".repeat(43)}`;
    const env = makeMockEnv({
      VM_READ_TOKEN: validReadToken,
      VM_WRITE_TOKEN: validWriteToken,
    });

    const readRes = await validateVmScopedToken(validReadToken, env.MCP_SERVER_URL, env);
    expect(readRes?.scope).toEqual(["mcp:read"]);
    expect(readRes?.userId).toBe("vm-read");

    const writeRes = await validateVmScopedToken(validWriteToken, env.MCP_SERVER_URL, env);
    expect(writeRes?.scope).toEqual(["mcp:read", "mcp:write"]);
    expect(writeRes?.userId).toBe("vm-write");

    // Too short token rejected even if configured
    const shortToken = `${VM_TOKEN_PREFIX}short`;
    const shortEnv = makeMockEnv({ VM_READ_TOKEN: shortToken });
    expect(await validateVmScopedToken(shortToken, env.MCP_SERVER_URL, shortEnv)).toBeNull();

    // Unconfigured VM tokens fail closed
    expect(await validateVmScopedToken(validReadToken, env.MCP_SERVER_URL, makeMockEnv())).toBeNull();
  });

  it("fails closed on /admin/status when ADMIN_ACCESS_TOKEN is missing or too short", async () => {
    const env = makeMockEnv({ ADMIN_ACCESS_TOKEN: "short" });
    const res = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/admin/status", {
        headers: { Authorization: "Bearer short" },
      }),
      env,
      dummyCtx,
    );
    expect(res.status).toBe(503);
  });
});
