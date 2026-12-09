import { describe, expect, it } from "vitest";
import { scanPublicWritePayload } from "../src/db/dlp.ts";
import {
  buildGenerationVectorIds,
  buildVectorId,
  chunkPageContent,
  MAX_CHUNKS_PER_PAGE,
} from "../src/search/chunker.ts";
import { fuseRrfResults } from "../src/search/hybrid.ts";

describe("public write DLP heuristic", () => {
  it("blocks API keys, PEM keys, JWTs, Cosense PATs, emails, phone numbers, and card numbers", () => {
    expect(scanPublicWritePayload("Note", "key=sk-proj-abcdefghijklmnopqrstuvwxyz1234")?.rule).toBe(
      "openai_like_key",
    );
    expect(scanPublicWritePayload("Note", "ghp_1234567890abcdefghij1234567890abcd")?.rule).toBe(
      "github_token",
    );
    expect(scanPublicWritePayload("Note", "AKIAIOSFODNN7EXAMPLE")?.rule).toBe("aws_access_key");
    expect(scanPublicWritePayload("Note", "pat_secretTokenValue123456")?.rule).toBe("cosense_pat");
    expect(
      scanPublicWritePayload("Note", "-----BEGIN RSA PRIVATE KEY-----\nMIIE..."),
    )?.toMatchObject({ rule: "private_key_pem" });
    expect(
      scanPublicWritePayload("Note", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456"),
    )?.toMatchObject({ rule: "jwt_token" });
    expect(scanPublicWritePayload("Note", "contact me at user@example.com")?.rule).toBe(
      "email_address",
    );
    expect(scanPublicWritePayload("Note", "tel: 090-1234-5678")?.rule).toBe("jp_phone_number");
    // Valid Luhn test card number (Stripe standard test Visa)
    expect(scanPublicWritePayload("Note", "card 4242 4242 4242 4242")?.rule).toBe(
      "credit_card_number",
    );
  });

  it("allows normal technical notes and Cosense bracket links", () => {
    const body = [
      "[Cloudflare Workers] の設計メモ",
      " Vectorize は 1024 次元で 5,000,000 次元まで Free 枠",
      " 参考: https://scrapbox.io/example-public/MCP",
      " #設計 #MCP",
    ].join("\n");
    expect(scanPublicWritePayload("Cloudflare Workers メモ", body)).toBeNull();
  });
});

describe("chunker & generation vector IDs", () => {
  it("builds deterministic generation-tagged vector IDs", () => {
    expect(buildVectorId("page1", 3, 0)).toBe("page1:3:0");
    expect(buildGenerationVectorIds("page1", 2)).toEqual([
      "page1:2:0",
      "page1:2:1",
      "page1:2:2",
      "page1:2:3",
    ]);
  });

  it("caps chunks at MAX_CHUNKS_PER_PAGE and marks truncated=true on huge pages", () => {
    const longLines = Array.from({ length: 400 }, (_, i) => `行 ${i}: ${"あ".repeat(40)}`);
    const { chunks, truncated } = chunkPageContent("巨大ページ", ["巨大ページ", ...longLines]);
    expect(chunks.length).toBe(MAX_CHUNKS_PER_PAGE);
    expect(truncated).toBe(true);
    expect(chunks[0]?.text.startsWith("タイトル: 巨大ページ\n")).toBe(true);
  });

  it("handles title-only pages gracefully without truncation", () => {
    const { chunks, truncated } = chunkPageContent("空のページ", ["空のページ"]);
    expect(chunks.length).toBe(1);
    expect(truncated).toBe(false);
    expect(chunks[0]?.text).toBe("タイトル: 空のページ");
  });
});

describe("RRF hybrid search fusion", () => {
  it("merges semantic and keyword hits by pageId and boosts dual-matched pages", () => {
    const results = fuseRrfResults({
      semantic: [
        { pageId: "p1", title: "Semantic Top", score: 0.92, updated: 1000, snippet: "sem1" },
        { pageId: "p2", title: "Both Match", score: 0.85, updated: 2000, snippet: "sem2" },
      ],
      keyword: [
        { id: "p2", title: "Both Match", lines: ["kw2"], updated: 2000 },
        { id: "p3", title: "Keyword Only", lines: ["kw3"], updated: 3000 },
      ],
      pageUrl: (t) => `https://scrapbox.io/example-public/${encodeURIComponent(t)}`,
      limit: 5,
    });

    expect(results[0]?.pageId).toBe("p2");
    expect(results[0]?.sources).toEqual(["semantic", "keyword"]);
    expect(results.map((r) => r.pageId)).toEqual(["p2", "p1", "p3"]);
    expect(results.every((r) => r.url.startsWith("https://scrapbox.io/example-public/"))).toBe(true);
  });
});
