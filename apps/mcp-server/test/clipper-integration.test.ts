import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { CLIPPER_TOKEN_PREFIX } from "@cosense-mcp/shared";
import { describe, expect, it } from "vitest";
import { CLIPPER_CSRF_HEADER, CLIPPER_CSRF_VALUE } from "../src/clipper/auth.ts";
import { generateClipPreview, saveClip } from "../src/clipper/service.ts";
import { CosenseClient } from "../src/cosense/client.ts";
import { scanPublicWritePayload } from "../src/db/dlp.ts";
import { GatewayRepository } from "../src/db/repository.ts";
import worker from "../src/index.ts";

const currentDir = dirname(fileURLToPath(import.meta.url));
const VALID_CLIPPER_TOKEN = `${CLIPPER_TOKEN_PREFIX}${"C".repeat(43)}`;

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

function makeMockEnv(db: D1Database, overrides: Partial<Record<string, unknown>> = {}): Env {
  const zeroVec = new Array<number>(1024).fill(0.1);
  return {
    DB: db,
    AI: {
      async run(model: string) {
        if (model === "@cf/baai/bge-m3") {
          return { data: [zeroVec] };
        }
        return { response: "- Workers と D1 の構成\n- 無料枠での運用ポイント" };
      },
    },
    VECTORIZE: {
      async query() {
        return {
          matches: [
            {
              id: "p-high:1:0",
              score: 0.81,
              metadata: { pageId: "p-high", gen: 1, title: "Cloudflare D1 運用メモ", updated: 1000, snippet: "..." },
            },
            {
              id: "p-low:1:0",
              score: 0.55,
              metadata: { pageId: "p-low", gen: 1, title: "無関係な料理レシピ", updated: 1000, snippet: "..." },
            },
          ],
        };
      },
    },
    BATCH_INDEX_WORKFLOW: {
      async create() {
        return { id: "wf-1" };
      },
    },
    COSENSE_ORIGIN: "https://scrapbox.io",
    COSENSE_PROJECT: "demo-project",
    COSENSE_READ_MODE: "public",
    ENABLE_WRITE: "true",
    MAX_DAILY_WRITES: "30",
    MAX_DAILY_VM_WRITES: "5",
    MAX_VECTORS: "200",
    SUBBATCH_SIZE: "2",
    AUTH_SERVER_URL: "https://cosense-auth-server-dev.example.workers.dev",
    MCP_SERVER_URL: "https://cosense-mcp-gateway-dev.example.workers.dev/mcp",
    ALLOWED_ORIGINS: "https://claude.ai",
    COSENSE_PAT: "pat_test_secret_1234567890",
    ADMIN_ACCESS_TOKEN: "a".repeat(40),
    CLIPPER_TOKEN: VALID_CLIPPER_TOKEN,
    ...overrides,
  } as unknown as Env;
}

const dummyCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

async function seedActivePages(repo: GatewayRepository): Promise<void> {
  await repo.completeIndexedPage({
    pageId: "p-high",
    title: "Cloudflare D1 運用メモ",
    updatedAt: 1_700_000_000,
    commitId: "c1",
    contentHash: "h1",
    nextGen: 1,
    previousGen: null,
    chunkCount: 1,
    truncated: false,
    isPinned: false,
    nowSec: 1_700_000_000,
  });
  await repo.completeIndexedPage({
    pageId: "p-low",
    title: "無関係な料理レシピ",
    updatedAt: 1_700_000_000,
    commitId: "c2",
    contentHash: "h2",
    nextGen: 1,
    previousGen: null,
    chunkCount: 1,
    truncated: false,
    isPinned: false,
    nowSec: 1_700_000_000,
  });
  await repo.completeIndexedPage({
    pageId: "p-workers",
    title: "Cloudflare Workers",
    updatedAt: 1_700_000_010,
    commitId: "c3",
    contentHash: "h3",
    nextGen: 1,
    previousGen: null,
    chunkCount: 1,
    truncated: false,
    isPinned: false,
    nowSec: 1_700_000_010,
  });
}

describe("Web Clipper HTTP routes, auth, and security boundary", () => {
  it("fails closed when CLIPPER_TOKEN is missing and hides project name on unauthenticated /clip", async () => {
    const db = createSqliteD1();
    const unconfiguredEnv = makeMockEnv(db, { CLIPPER_TOKEN: undefined });

    const apiRes = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/clip/api/preview", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${VALID_CLIPPER_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url: "https://example.com" }),
      }),
      unconfiguredEnv,
      dummyCtx,
    );
    expect(apiRes.status).toBe(503);

    const uiRes = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/clip"),
      makeMockEnv(db),
      dummyCtx,
    );
    expect(uiRes.status).toBe(200);
    const html = await uiRes.text();
    expect(html).toContain("クリッパートークン");
    expect(html).not.toContain("demo-project");
  });

  it("logs in via POST /clip/api/login, sets signed HttpOnly cookie, enforces CSRF and origin checks", async () => {
    const db = createSqliteD1();
    const env = makeMockEnv(db);

    // Cross-origin rejected
    const badOrigin = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/clip/api/login", {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "Content-Type": "application/json",
          [CLIPPER_CSRF_HEADER]: CLIPPER_CSRF_VALUE,
        },
        body: JSON.stringify({ token: VALID_CLIPPER_TOKEN }),
      }),
      env,
      dummyCtx,
    );
    expect(badOrigin.status).toBe(403);

    // Valid same-origin login issues __Host-clipper_session cookie
    const loginRes = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/clip/api/login", {
        method: "POST",
        headers: {
          Origin: "https://cosense-mcp-gateway-dev.example.workers.dev",
          "Content-Type": "application/json",
          [CLIPPER_CSRF_HEADER]: CLIPPER_CSRF_VALUE,
        },
        body: JSON.stringify({ token: VALID_CLIPPER_TOKEN }),
      }),
      env,
      dummyCtx,
    );
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("__Host-clipper_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    const cookiePair = setCookie.split(";")[0]!;

    // Cookie unlocks GET /clip app UI
    const appRes = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/clip?url=https://example.com"),
      env,
      dummyCtx,
    );
    expect(await appRes.text()).toContain("loginForm");

    const authedAppRes = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/clip?url=https://example.com", {
        headers: { Cookie: cookiePair },
      }),
      env,
      dummyCtx,
    );
    expect(authedAppRes.status).toBe(200);
    expect(await authedAppRes.text()).toContain("demo-project");

    // Quick-save auto=close renders minimal auto-save HUD instead of full form
    const quickRes = await worker.fetch(
      new Request(
        "https://cosense-mcp-gateway-dev.example.workers.dev/clip?url=https://example.com&auto=close",
        { headers: { Cookie: cookiePair } },
      ),
      env,
      dummyCtx,
    );
    expect(quickRes.status).toBe(200);
    const quickText = await quickRes.text();
    expect(quickText).toContain("Cosense に保存しています...");
    expect(quickText).not.toContain("bodyPreview");

    // Cookie-authenticated POST without CSRF header is rejected
    const noCsrf = await worker.fetch(
      new Request("https://cosense-mcp-gateway-dev.example.workers.dev/clip/api/preview", {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com", fetchMetadata: false }),
      }),
      env,
      dummyCtx,
    );
    expect(noCsrf.status).toBe(403);
  });

  it("blocks clipper token leakage in public DLP scan", () => {
    const violation = scanPublicWritePayload("Note", `leak ${VALID_CLIPPER_TOKEN}`);
    expect(violation?.rule).toBe("gateway_clipper_token");
  });
});

describe("Web Clipper preview & save pipeline (create + append-on-duplicate)", () => {
  it("builds preview with conservative inline links, strict Vectorize related pages, optional AI summary, and DLP warning", async () => {
    const db = createSqliteD1();
    const repo = new GatewayRepository(db);
    await seedActivePages(repo);
    const env = makeMockEnv(db);

    const cosense = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "demo-project",
      readMode: "public",
      pat: "pat_test_secret_1234567890",
      fetcher: async () => new Response("Not Found", { status: 404 }),
    });

    const preview = await generateClipPreview(
      {
        url: "https://example.com/workers-guide",
        title: "Workers 入門記事",
        selection: "Cloudflare Workers の実践テクニック。連絡先: alice@example.com",
        fetchMetadata: false,
        summarize: false,
      },
      { env, repo, cosense, nowMs: Date.UTC(2026, 11, 10, 0, 0, 0) },
    );

    expect(preview.plannedAction).toBe("create");
    expect(preview.appliedInlineLinks).toEqual(["Cloudflare Workers"]);
    // Only high-score match (0.81 >= 0.72) included; 0.55 excluded
    expect(preview.relatedCandidates.map((c) => c.title)).toEqual(["Cloudflare D1 運用メモ"]);
    expect(preview.selectedRelatedPages).toEqual(["Cloudflare D1 運用メモ"]);
    expect(preview.summary).toBeNull();
    expect(preview.body).toContain("[Cloudflare Workers]");
    expect(preview.body).toContain("関連: [Cloudflare D1 運用メモ]");
    expect(preview.dlpWarning?.rule).toBe("email_address");

    // Enabling summarize triggers Workers AI summary
    const withSummary = await generateClipPreview(
      {
        url: "https://example.com/workers-guide",
        title: "Workers 入門記事",
        selection: "Cloudflare Workers と D1 を使った軽量なバックエンド構成の解説記事です。",
        fetchMetadata: false,
        summarize: true,
      },
      { env, repo, cosense, nowMs: Date.UTC(2026, 11, 10, 0, 0, 0) },
    );
    expect(withSummary.summary).toContain("Workers と D1 の構成");
    expect(withSummary.body).toContain("要約\n Workers と D1 の構成");
  });

  it("creates new page when absent, and appends below separator when same title already exists", async () => {
    const db = createSqliteD1();
    const repo = new GatewayRepository(db);
    await seedActivePages(repo);
    const env = makeMockEnv(db);

    const pages = new Map<
      string,
      { id: string; title: string; lines: Array<{ id: string; text: string }> }
    >();
    const submittedEdits: Array<{ pageId?: string; lines: string[] }> = [];

    const cosense = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "demo-project",
      readMode: "public",
      pat: "pat_test_secret_1234567890",
      fetcher: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/page-edit-for-ai/preview")) {
          const body = JSON.parse(String(init?.body)) as {
            pageId?: string;
            changes: Array<{ lines: { id: string; text: string } }>;
          };
          submittedEdits.push({
            pageId: body.pageId,
            lines: body.changes.map((c) => c.lines.text),
          });
          if (!body.pageId) {
            const title = body.changes[0]!.lines.text;
            pages.set(title, {
              id: "page-created-1",
              title,
              lines: body.changes.map((c) => c.lines),
            });
          } else {
            for (const p of pages.values()) {
              if (p.id === body.pageId) {
                p.lines.push(...body.changes.map((c) => c.lines));
              }
            }
          }
          return new Response(JSON.stringify({ previewId: "prev-1" }), { status: 200 });
        }
        if (url.pathname.endsWith("/page-edit-for-ai/submit")) {
          const last = submittedEdits[submittedEdits.length - 1]!;
          const title = last.pageId
            ? Array.from(pages.values()).find((p) => p.id === last.pageId)?.title ?? ""
            : last.lines[0]!;
          return new Response(
            JSON.stringify({ commitId: `commit-${submittedEdits.length}`, page: { title } }),
            { status: 200 },
          );
        }
        if (url.pathname.includes("/api/pages/v2/demo-project/")) {
          const rawTitle = decodeURIComponent(url.pathname.split("/").pop() ?? "").replace(/_/g, " ");
          const found = pages.get(rawTitle);
          if (!found) return new Response("Not Found", { status: 404 });
          return new Response(
            JSON.stringify({
              id: found.id,
              title: found.title,
              persistent: true,
              updated: 1_700_000_000,
              lines: found.lines,
            }),
            { status: 200 },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    // 1. First save creates a new page (iOS Shortcut direct mode without pre-built body)
    const created = await saveClip(
      {
        url: "https://example.com/article-1",
        title: "Cloudflare Workers メモ",
        selection: "Cloudflare Workers で動くWebクリッパー",
        fetchMetadata: false,
      },
      { env, repo, cosense, nowMs: Date.UTC(2026, 11, 10, 0, 0, 0) },
    );
    expect(created.status).toBe("created");
    expect(created.action).toBe("created");
    expect(created.written).toBe(true);
    expect(created.appliedInlineLinks).toEqual(["Cloudflare Workers"]);

    // Verify audit log recorded clipper_token
    const auditRow = await db
      .prepare("SELECT actor_id, auth_method, operation, status FROM write_audit_log ORDER BY id DESC LIMIT 1")
      .first<{ actor_id: string; auth_method: string; operation: string; status: string }>();
    expect(auditRow).toEqual({
      actor_id: "clipper",
      auth_method: "clipper_token",
      operation: "create_note",
      status: "succeeded",
    });

    // 2. Second save with the SAME title automatically appends below "---" separator
    const appended = await saveClip(
      {
        url: "https://example.com/article-2",
        title: "Cloudflare Workers メモ",
        body: "[別記事 https://example.com/article-2]\n 2026-12-10\n\nメモ\n 追記分",
      },
      { env, repo, cosense },
    );
    expect(appended.status).toBe("appended");
    expect(appended.action).toBe("appended_existing");
    expect(appended.written).toBe(true);

    const storedPage = pages.get("Cloudflare Workers メモ");
    const fullText = storedPage!.lines.map((l) => l.text).join("\n");
    expect(fullText).toContain("\n---\n[別記事 https://example.com/article-2]");

    // 3. Post-quick-save supplement append adds only memo/tags without duplicating URL or "---"
    const suppPreview = await generateClipPreview(
      {
        url: "https://example.com/article-1",
        title: "Cloudflare Workers メモ",
        note: "あとから足した感想",
        tags: ["メモ"],
        fetchMetadata: false,
        includeRelated: false,
        mode: "append",
        targetTitle: "Cloudflare Workers メモ",
        supplementOnly: true,
      },
      { env, repo, cosense },
    );
    expect(suppPreview.body).toBe("メモ\n あとから足した感想\n\n#メモ");
    expect(suppPreview.appendBodyPreview).toBe("\nメモ\n あとから足した感想\n\n#メモ");
  });
});
