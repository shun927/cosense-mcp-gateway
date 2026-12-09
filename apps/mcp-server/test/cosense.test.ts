import { describe, expect, it } from "vitest";
import { CosenseClient } from "../src/cosense/client.ts";
import { appendCosenseLines, createCosensePage, generatePlannedLineIds } from "../src/cosense/edit.ts";
import { buildPageUrl, encodeTitleForUrl, validateTitle } from "../src/cosense/encode.ts";
import { BudgetExhaustedError, CosenseApiError, SubrequestBudget } from "../src/cosense/types.ts";

describe("cosense title validation & encoding", () => {
  it("converts spaces to underscores and escapes RFC 3986 reserved characters", () => {
    expect(encodeTitleForUrl("Hello World")).toBe("Hello_World");
    expect(encodeTitleForUrl("A/B (test) 'quote'!")).toBe("A%2FB_%28test%29_%27quote%27%21");
    expect(buildPageUrl("https://scrapbox.io", "example-public", "日本語 テスト")).toBe(
      "https://scrapbox.io/example-public/%E6%97%A5%E6%9C%AC%E8%AA%9E_%E3%83%86%E3%82%B9%E3%83%88",
    );
    // Lone surrogate handled cleanly via toWellFormed()
    expect(() => encodeTitleForUrl("bad\uD800title")).not.toThrow();
  });

  it("rejects dot segments, leading/trailing whitespace, newlines, and control chars", () => {
    expect(() => validateTitle(".")).toThrow();
    expect(() => validateTitle("..")).toThrow();
    expect(() => validateTitle(" leading")).toThrow();
    expect(() => validateTitle("trailing ")).toThrow();
    expect(() => validateTitle("line1\nline2")).toThrow();
    expect(() => validateTitle("bad\u0000char")).toThrow();
    expect(validateTitle("Normal Title / 2026")).toBe("Normal Title / 2026");
  });
});

describe("CosenseClient contract & redirect security", () => {
  it("separates read credentials by mode and uses x-personal-access-token for writes", async () => {
    const seenHeaders: Array<{ url: string; pat: string | null; sa: string | null; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const h = new Headers(init?.headers);
      seenHeaders.push({
        url,
        pat: h.get("x-personal-access-token"),
        sa: h.get("x-service-account-access-key"),
        auth: h.get("Authorization"),
      });
      if (url.includes("preview")) {
        return new Response(
          JSON.stringify({ previewId: "prev-1", expireAt: "2026-12-08T15:00:00Z", pagePreview: null }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ projectName: "example-public", count: 0, skip: 0, limit: 10, pages: [] }), {
        status: 200,
      });
    };

    const publicClient = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "example-public",
      readMode: "public",
      pat: "pat_secret_123",
      fetcher: mockFetch,
    });

    await publicClient.listPages({ limit: 10 });
    expect(seenHeaders[0]?.pat).toBeNull();
    expect(seenHeaders[0]?.auth).toBeNull();

    await publicClient.previewEdit({
      changes: [{ _insert: "_end", lines: { id: "a".repeat(24), text: "hello" } }],
    });
    expect(seenHeaders[1]?.pat).toBe("pat_secret_123");
    expect(seenHeaders[1]?.auth).toBeNull();

    const saClient = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "example-private",
      readMode: "service_account",
      serviceAccountKey: "sa_key_999",
      fetcher: mockFetch,
    });
    await saClient.listPages({ limit: 5 });
    expect(seenHeaders[2]?.sa).toBe("sa_key_999");
    expect(seenHeaders[2]?.pat).toBeNull();
  });

  it("treats both HTTP 404 and 200 persistent:false templates as null", async () => {
    let call = 0;
    const mockFetch: typeof fetch = async () => {
      call += 1;
      if (call === 1) return new Response("Not Found", { status: 404 });
      return new Response(
        JSON.stringify({
          id: "fake_template_id",
          title: "TemplatePage",
          persistent: false,
          lines: [{ id: "fake_line_id", text: "TemplatePage" }],
        }),
        { status: 200 },
      );
    };

    const client = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "example-public",
      readMode: "public",
      fetcher: mockFetch,
    });

    expect(await client.getPage("Missing")).toBeNull();
    expect(await client.getPage("TemplatePage")).toBeNull();
  });

  it("follows same-project v2 rename redirects on GET, but blocks cross-project & cross-origin redirects", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/Old_Name")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "/api/pages/v2/example-public/New_Name" },
        });
      }
      if (url.endsWith("/New_Name")) {
        return new Response(
          JSON.stringify({ id: "page-1", title: "New Name", persistent: true, updated: 100, lines: [] }),
          { status: 200 },
        );
      }
      if (url.endsWith("/Cross_Project")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "/api/pages/v2/other-project/Secret" },
        });
      }
      if (url.endsWith("/Cross_Origin")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/api/pages/v2/example-public/X" },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const client = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "example-public",
      readMode: "public",
      fetcher: mockFetch,
    });

    const renamed = await client.getPage("Old Name");
    expect(renamed?.title).toBe("New Name");

    await expect(client.getPage("Cross Project")).rejects.toMatchObject({
      code: "CROSS_PROJECT_REDIRECT",
    });
    await expect(client.getPage("Cross Origin")).rejects.toMatchObject({
      code: "CROSS_ORIGIN_REDIRECT",
    });
  });

  it("enforces SubrequestBudget across attempts", async () => {
    const budget = new SubrequestBudget(2, 1);
    const client = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "example-public",
      readMode: "public",
      budget,
      fetcher: async () => new Response("Not Found", { status: 404 }),
    });

    await client.getPage("P1");
    await client.getPage("P2");
    await expect(client.getPage("P3")).rejects.toBeInstanceOf(BudgetExhaustedError);
  });
});

describe("Cosense edit API (preview -> submit)", () => {
  it("creates new page, detects auto-suffix rename, and blocks existing page overwrite", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/Existing")) {
        return new Response(
          JSON.stringify({ id: "p-existing", title: "Existing", persistent: true, updated: 1, lines: [] }),
          { status: 200 },
        );
      }
      if (url.endsWith("/New_Note")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/New_Note_%281%29")) {
        return new Response(
          JSON.stringify({ id: "p-created", title: "New Note (1)", persistent: true, updated: 2, lines: [] }),
          { status: 200 },
        );
      }
      if (url.includes("/page-edit-for-ai/preview")) {
        return new Response(
          JSON.stringify({ previewId: "pv-1", expireAt: "2026-12-08T15:00:00Z", pagePreview: null }),
          { status: 200 },
        );
      }
      if (url.includes("/page-edit-for-ai/submit")) {
        return new Response(
          JSON.stringify({ commitId: "commit-abc", page: { title: "New Note (1)" } }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const client = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "cosense-mcp-gateway",
      readMode: "public",
      pat: "pat_valid_token",
      fetcher: mockFetch,
    });

    await expect(
      createCosensePage(client, {
        title: "Existing",
        body: "hello",
        plannedLineIds: generatePlannedLineIds(2),
      }),
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });

    const created = await createCosensePage(client, {
      title: "New Note",
      body: "line 1\nline 2",
      plannedLineIds: generatePlannedLineIds(3),
    });
    expect(created.titleRenamed).toBe(true);
    expect(created.actualTitle).toBe("New Note (1)");
    expect(created.commitId).toBe("commit-abc");
    expect(created.pageId).toBe("p-created");
  });

  it("refuses implicit creation in appendCosenseLines and retries NotFastForward", async () => {
    let submitCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/Missing_Note")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/Existing_Note")) {
        return new Response(
          JSON.stringify({
            id: "page-42",
            title: "Existing Note",
            persistent: true,
            updated: 100,
            lines: [
              { id: "l0", text: "Existing Note" },
              { id: "l1", text: "First line" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/preview")) {
        return new Response(
          JSON.stringify({ previewId: `pv-${submitCalls}`, expireAt: "2026-12-08T15:00:00Z", pagePreview: null }),
          { status: 200 },
        );
      }
      if (url.includes("/submit")) {
        submitCalls += 1;
        if (submitCalls === 1) {
          return new Response(
            JSON.stringify({ error: "NotFastForward", latest: { commitId: "newer" } }),
            { status: 409 },
          );
        }
        return new Response(
          JSON.stringify({ commitId: "commit-retry-ok", page: { title: "Existing Note" } }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const client = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "cosense-mcp-gateway",
      readMode: "public",
      pat: "pat_valid_token",
      fetcher: mockFetch,
    });

    await expect(
      appendCosenseLines(client, {
        title: "Missing Note",
        text: "appended line",
        plannedLineIds: generatePlannedLineIds(1),
        checkTailDedupe: false,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const appended = await appendCosenseLines(client, {
      title: "Existing Note",
      text: "Second line",
      plannedLineIds: generatePlannedLineIds(1),
      checkTailDedupe: true,
    });
    expect(appended.status).toBe("appended");
    expect(appended.written).toBe(true);
    expect(appended.commitId).toBe("commit-retry-ok");
    expect(submitCalls).toBe(2);
  });

  it("distinguishes submit 404 (PREVIEW_EXPIRED) and NotFastForward latest:null (PAGE_DELETED)", async () => {
    const client1 = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "cosense-mcp-gateway",
      readMode: "public",
      pat: "pat_valid",
      fetcher: async () => new Response("Not Found", { status: 404 }),
    });
    await expect(client1.submitEdit("expired-id")).rejects.toBeInstanceOf(CosenseApiError);
    await expect(client1.submitEdit("expired-id")).rejects.toMatchObject({
      code: "PREVIEW_EXPIRED",
    });

    const client2 = new CosenseClient({
      origin: "https://scrapbox.io",
      project: "cosense-mcp-gateway",
      readMode: "public",
      pat: "pat_valid",
      fetcher: async () =>
        new Response(JSON.stringify({ error: "NotFastForward", latest: null }), { status: 409 }),
    });
    await expect(client2.submitEdit("deleted-id")).rejects.toMatchObject({
      code: "PAGE_DELETED",
    });
  });
});
