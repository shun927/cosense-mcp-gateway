import { describe, expect, it } from "vitest";
import {
  formatAppendWithSeparator,
  formatClipBody,
  formatSupplementBody,
  sanitizeClipTitle,
} from "../src/clipper/formatter.ts";
import { applyConservativeAutoLinks, isEligibleAutoLinkTitle } from "../src/clipper/linker.ts";
import { fetchClipMetadata, isPublicHttpUrl } from "../src/clipper/metadata.ts";
import {
  renderClipperAppPage,
  renderClipperLoginPage,
  renderClipperQuickSavePage,
} from "../src/clipper/ui.ts";

describe("Clipper URL SSRF guard & metadata extraction", () => {
  it("blocks private/loopback/internal URLs and allows public http(s) URLs", () => {
    const blocked = [
      "http://localhost:8787/test",
      "http://127.0.0.1/admin",
      "http://10.0.0.5/internal",
      "http://172.16.1.1/secret",
      "http://192.168.1.10/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/test",
      "http://[::ffff:127.0.0.1]/test",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://user:pass@example.com/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://service.internal/api",
    ];
    for (const u of blocked) {
      expect(isPublicHttpUrl(u).ok, `expected blocked: ${u}`).toBe(false);
    }

    expect(isPublicHttpUrl("https://example.com/articles/1?ref=top").ok).toBe(true);
    expect(isPublicHttpUrl("http://developers.cloudflare.com/workers/").ok).toBe(true);
  });

  it("extracts OGP metadata from standard web pages and decodes HTML entities", async () => {
    const html = `<!doctype html><html><head>
      <title>Fallback Title</title>
      <meta property="og:title" content="Cloudflare Workers &amp; D1 ガイド">
      <meta property="og:description" content="無料枠で動かす&#x27;実践&#x27;ノウハウ">
      <meta property="og:site_name" content="Example Tech">
      <link rel="canonical" href="https://example.com/posts/workers-d1">
    </head><body><p>Hello</p></body></html>`;

    const meta = await fetchClipMetadata("https://example.com/posts/workers-d1?utm=1", {
      fetcher: async () =>
        new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    });

    expect(meta.siteKind).toBe("web");
    expect(meta.title).toBe("Cloudflare Workers & D1 ガイド");
    expect(meta.description).toBe("無料枠で動かす'実践'ノウハウ");
    expect(meta.siteName).toBe("Example Tech");
    expect(meta.canonicalUrl).toBe("https://example.com/posts/workers-d1");
    expect(meta.warnings).toEqual([]);
  });

  it("uses oEmbed for YouTube and X URLs", async () => {
    const ytMeta = await fetchClipMetadata("https://www.youtube.com/watch?v=dQw4w9WgXcQ", {
      fetcher: async (input) => {
        expect(String(input)).toContain("https://www.youtube.com/oembed");
        return new Response(
          JSON.stringify({ title: "Workers Deep Dive", author_name: "Cloudflare Dev" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    expect(ytMeta.siteKind).toBe("youtube");
    expect(ytMeta.title).toBe("Workers Deep Dive");
    expect(ytMeta.author).toBe("Cloudflare Dev");
    expect(ytMeta.siteName).toBe("YouTube");

    const xMeta = await fetchClipMetadata("https://x.com/example/status/1234567890", {
      fetcher: async (input) => {
        expect(String(input)).toContain("https://publish.twitter.com/oembed");
        return new Response(
          JSON.stringify({
            author_name: "Alice",
            html: '<blockquote><p>Cosense &amp; MCP連携を試してみた<br>すごく快適！</p></blockquote>',
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    expect(xMeta.siteKind).toBe("x");
    expect(xMeta.author).toBe("Alice");
    expect(xMeta.excerpt).toBe("Cosense & MCP連携を試してみた\nすごく快適！");
    expect(xMeta.title).toContain("Alice (X):");
  });

  it("blocks SSRF redirects safely and falls back with warning instead of crashing", async () => {
    const meta = await fetchClipMetadata("https://example.com/redir", {
      fetcher: async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "http://127.0.0.1/secret" },
        }),
    });
    expect(meta.title).toBeNull();
    expect(meta.warnings.length).toBe(1);
    expect(meta.warnings[0]).toContain("Blocked URL");
  });
});

describe("Conservative auto [bracket linking]", () => {
  it("filters out noisy short, generic, date, and self titles", () => {
    expect(isEligibleAutoLinkTitle("AI")).toBe(false);
    expect(isEligibleAutoLinkTitle("Go")).toBe(false);
    expect(isEligibleAutoLinkTitle("メモ")).toBe(false);
    expect(isEligibleAutoLinkTitle("設定")).toBe(false);
    expect(isEligibleAutoLinkTitle("まとめ")).toBe(false);
    expect(isEligibleAutoLinkTitle("README")).toBe(false);
    expect(isEligibleAutoLinkTitle("2026-12-10")).toBe(false);
    expect(isEligibleAutoLinkTitle("Cloudflare Workers", "Cloudflare Workers")).toBe(false);

    expect(isEligibleAutoLinkTitle("MCP")).toBe(true);
    expect(isEligibleAutoLinkTitle("Cloudflare Workers")).toBe(true);
    expect(isEligibleAutoLinkTitle("分散システム")).toBe(true);
    expect(isEligibleAutoLinkTitle("TypeScript")).toBe(true);
  });

  it("links longest matches first, once only, respecting boundaries and protected spans", () => {
    const titles = [
      "Cloudflare",
      "Cloudflare Workers",
      "Rust",
      "TypeScript",
      "MCP",
      "メモ",
    ];
    const input = [
      "Cloudflare Workers と Cloudflare を組み合わせた Trusted な Rust 入門。",
      "2回目の Cloudflare Workers や TypeScript はリンクしない。",
      "URL https://example.com/TypeScript や [TypeScript] や `MCP` や #Rust は保護する。",
      "code:sample.ts",
      " const x = 'MCP';",
      "最後の行で MCP と TypeScript を使う。",
    ].join("\n");

    const res = applyConservativeAutoLinks(input, titles, { maxLinks: 5 });

    // Cloudflare Workers matched once (longer than Cloudflare); Cloudflare matched separately on first remaining occurrence
    expect(res.appliedLinks).toEqual([
      "Cloudflare Workers",
      "Cloudflare",
      "Rust",
      "TypeScript",
      "MCP",
    ]);
    expect(res.text).toContain("[Cloudflare Workers] と [Cloudflare] を組み合わせた Trusted な [Rust] 入門。");
    // Second occurrence stays plain text
    expect(res.text).toContain("2回目の Cloudflare Workers や [TypeScript] はリンクしない。");
    // URL / existing bracket / inline code / hashtag untouched
    expect(res.text).toContain("https://example.com/TypeScript や [TypeScript] や `MCP` や #Rust は保護する。");
    // Code block untouched, MCP linked only after code block ends
    expect(res.text).toContain(" const x = 'MCP';");
    expect(res.text).toContain("最後の行で [MCP] と TypeScript を使う。");
  });

  it("supports per-title disabling and global disable while preserving candidate list", () => {
    const res = applyConservativeAutoLinks(
      "Cloudflare Workers と TypeScript の記事",
      ["Cloudflare Workers", "TypeScript"],
      { disabledTitles: new Set(["TypeScript"]) },
    );
    expect(res.candidateLinks).toEqual(["Cloudflare Workers", "TypeScript"]);
    expect(res.appliedLinks).toEqual(["Cloudflare Workers"]);
    expect(res.text).toBe("[Cloudflare Workers] と TypeScript の記事");

    const disabledAll = applyConservativeAutoLinks(
      "Cloudflare Workers と TypeScript の記事",
      ["Cloudflare Workers", "TypeScript"],
      { enabled: false },
    );
    expect(disabledAll.candidateLinks).toEqual(["Cloudflare Workers", "TypeScript"]);
    expect(disabledAll.appliedLinks).toEqual([]);
    expect(disabledAll.text).toBe("Cloudflare Workers と TypeScript の記事");
  });
});

describe("Cosense formatter & Web UI script integrity", () => {
  it("sanitizes titles and formats clean Cosense body without forced tags or empty sections", () => {
    expect(sanitizeClipTitle("[速報] Test\nTitle", "https://example.com/a")).toBe("(速報) Test Title");

    const webBody = formatClipBody({
      url: "https://example.com/post",
      title: "Sample Article",
      siteKind: "web",
      siteName: "Example",
      clippedDate: "2026-12-10",
      excerpt: "概要テキスト",
    });
    expect(webBody).toBe(
      ["[Sample Article https://example.com/post]", " Example / 2026-12-10", "", "抜粋", " > 概要テキスト"].join(
        "\n",
      ),
    );
    expect(webBody).not.toContain("関連:");
    expect(webBody).not.toContain("#WebClip");

    const ytBody = formatClipBody({
      url: "https://www.youtube.com/watch?v=abc",
      title: "Demo Video",
      siteKind: "youtube",
      siteName: "YouTube",
      author: "Channel",
      clippedDate: "2026-12-10",
      relatedPages: ["Cloudflare Workers"],
    });
    expect(ytBody.startsWith("https://www.youtube.com/watch?v=abc\n")).toBe(true);
    expect(ytBody).toContain("関連: [Cloudflare Workers]");

    expect(formatAppendWithSeparator(webBody).startsWith("\n---\n")).toBe(true);
    expect(formatAppendWithSeparator(webBody, false).startsWith("\n[Sample Article")).toBe(true);

    const supp = formatSupplementBody({
      note: "あとから追記したメモ",
      relatedPages: ["Cloudflare Workers"],
      tags: ["WebClip"],
    });
    expect(supp).toBe("メモ\n あとから追記したメモ\n\n関連: [Cloudflare Workers]\n\n#WebClip");
    expect(formatSupplementBody({})).toBe("");
  });

  it("renders syntactically valid inline JS and escapes XSS payloads in HTML", () => {
    const loginHtml = renderClipperLoginPage({
      configured: true,
      initialQuery: "?url=https://example.com/</script><script>alert(1)</script>",
    });
    expect(loginHtml).not.toContain("</script><script>alert(1)");
    const loginScript = loginHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(loginScript).toBeTruthy();
    expect(() => new Function(loginScript!)).not.toThrow();

    const appHtml = renderClipperAppPage({
      project: "demo-project",
      writeEnabled: true,
      initialUrl: "https://example.com/a",
      initialTitle: 'Title </script>"quote"',
      initialSelection: "selected text",
      initialNote: "",
    });
    expect(appHtml).not.toContain('</script>"quote"');
    const appScript = appHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(appScript).toBeTruthy();
    expect(() => new Function(appScript!)).not.toThrow();

    const quickHtml = renderClipperQuickSavePage({
      autoMode: "close",
      url: "https://example.com/quick",
      title: 'Quick </script>"title"',
      selection: "excerpt",
      note: "",
    });
    expect(quickHtml).not.toContain('</script>"title"');
    const quickScript = quickHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(quickScript).toBeTruthy();
    expect(() => new Function(quickScript!)).not.toThrow();
  });
});
