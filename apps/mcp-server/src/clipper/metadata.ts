export type ClipSiteKind = "youtube" | "x" | "web";

export interface ClipMetadata {
  url: string;
  canonicalUrl: string;
  siteKind: ClipSiteKind;
  title: string | null;
  description: string | null;
  siteName: string | null;
  author: string | null;
  excerpt: string | null;
  warnings: string[];
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
const DEFAULT_HTML_MAX_BYTES = 128 * 1024;
const DEFAULT_OEMBED_MAX_BYTES = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 6_000;

function isPrivateIpv4(hostname: string): boolean {
  const match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isPrivateIpv6(hostname: string): boolean {
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) return false;
  const inner = hostname.slice(1, -1).toLowerCase();
  if (inner === "::" || inner === "::1" || inner === "0:0:0:0:0:0:0:1") return true;
  if (inner.startsWith("fc") || inner.startsWith("fd")) return true; // ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(inner) || /^fe[89ab]$/.test(inner)) return true; // Link-local fe80::/10
  if (inner.startsWith("::ffff:")) return true; // IPv4-mapped IPv6
  if (inner.startsWith("ff")) return true; // Multicast
  return false;
}

export function isPublicHttpUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "Invalid URL format" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "Only http and https URLs are allowed" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Credentials in URL are not allowed" };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) {
    return { ok: false, reason: "Missing hostname" };
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return { ok: false, reason: "Local or internal hostnames are not allowed" };
  }

  // Reject integer / hex / octal IPv4 obfuscations (e.g., http://2130706433 or 0x7f000001)
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return { ok: false, reason: "Numeric IP literal is not allowed" };
  }
  if (/^[0-9.]+$/.test(host) && host.split(".").some((p) => p.length > 1 && p.startsWith("0"))) {
    return { ok: false, reason: "Octal IPv4 literal is not allowed" };
  }

  if (isPrivateIpv4(host) || isPrivateIpv6(host)) {
    return { ok: false, reason: "Private or loopback IP address is not allowed" };
  }

  return { ok: true, url: parsed };
}

export function detectSiteKind(url: URL): ClipSiteKind {
  const host = url.hostname.toLowerCase();
  if (
    host === "youtu.be" ||
    host === "youtube.com" ||
    host === "www.youtube.com" ||
    host === "m.youtube.com"
  ) {
    return "youtube";
  }
  if (
    (host === "x.com" ||
      host === "www.x.com" ||
      host === "mobile.x.com" ||
      host === "twitter.com" ||
      host === "www.twitter.com" ||
      host === "mobile.twitter.com") &&
    /\/status\/\d+/.test(url.pathname)
  ) {
    return "x";
  }
  return "web";
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function decodeHtmlBytes(bytes: Uint8Array, contentType: string | null): string {
  const ctMatch = contentType?.match(/charset=([^\s;]+)/i);
  const declared = ctMatch?.[1]?.replace(/['"]/g, "").trim().toLowerCase();
  const tryDecode = (label: string): string | null => {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      return null;
    }
  };

  if (declared && declared !== "utf-8" && declared !== "utf8") {
    const decoded = tryDecode(declared);
    if (decoded !== null) return decoded;
  }

  const utf8 = new TextDecoder("utf-8").decode(bytes);
  // Check HTML meta charset if Content-Type did not specify one
  if (!declared) {
    const metaCharset =
      utf8.match(/<meta[^>]+charset=["']?\s*([a-zA-Z0-9_-]+)/i)?.[1]?.toLowerCase() ?? null;
    if (metaCharset && metaCharset !== "utf-8" && metaCharset !== "utf8") {
      const decoded = tryDecode(metaCharset);
      if (decoded !== null) return decoded;
    }
  }
  return utf8;
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#0*39;|&#x0*27;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

function cleanText(raw: string | null | undefined, maxLen = 500): string | null {
  if (!raw) return null;
  const cleaned = decodeHtmlEntities(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}…` : cleaned;
}

function extractMetaMap(html: string): {
  title: string | null;
  description: string | null;
  siteName: string | null;
  author: string | null;
  canonicalUrl: string | null;
} {
  // Limit scanning to the head (or first 64KB) for CPU safety
  const headEnd = html.search(/<\/head>/i);
  const head = headEnd > 0 ? html.slice(0, Math.min(headEnd, 64 * 1024)) : html.slice(0, 64 * 1024);

  const metaByKey = new Map<string, string>();
  const metaTagRe = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaTagRe.exec(head)) !== null) {
    const tag = match[0];
    const attrs = new Map<string, string>();
    const attrRe = /([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(tag)) !== null) {
      const key = am[1]!.toLowerCase();
      const val = am[2] ?? am[3] ?? am[4] ?? "";
      attrs.set(key, val);
    }
    const content = attrs.get("content");
    const name = (attrs.get("property") ?? attrs.get("name") ?? "").toLowerCase();
    if (name && content && !metaByKey.has(name)) {
      metaByKey.set(name, content);
    }
  }

  const titleTagMatch = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = cleanText(
    metaByKey.get("og:title") ?? metaByKey.get("twitter:title") ?? titleTagMatch?.[1],
    200,
  );
  const description = cleanText(
    metaByKey.get("og:description") ??
      metaByKey.get("twitter:description") ??
      metaByKey.get("description"),
    600,
  );
  const siteName = cleanText(metaByKey.get("og:site_name"), 100);
  const author = cleanText(metaByKey.get("author") ?? metaByKey.get("article:author"), 100);

  let canonicalUrl: string | null = null;
  const linkCanonicalRe = /<link\b[^>]*\brel\s*=\s*["']?canonical["']?[^>]*>/i;
  const linkMatch = head.match(linkCanonicalRe)?.[0];
  if (linkMatch) {
    const hrefMatch = linkMatch.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    canonicalUrl = hrefMatch?.[1] ?? hrefMatch?.[2] ?? null;
  }

  return { title, description, siteName, author, canonicalUrl };
}

async function fetchSafePublic(
  rawUrl: string,
  options: {
    maxBytes: number;
    accept: string;
    timeoutMs?: number;
    fetcher?: typeof fetch;
  },
): Promise<{ finalUrl: string; contentType: string | null; bytes: Uint8Array }> {
  const fetcher = options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let currentUrl = rawUrl;

  for (let redirects = 0; ; redirects++) {
    const check = isPublicHttpUrl(currentUrl);
    if (!check.ok) {
      throw new Error(`Blocked URL: ${check.reason}`);
    }

    const res = await fetcher(check.url.href, {
      method: "GET",
      headers: {
        Accept: options.accept,
        "Accept-Language": "ja,en;q=0.8",
        "User-Agent": "CosenseClipperBot/1.0 (+https://scrapbox.io)",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("Location");
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`Redirect (${res.status}) missing Location header`);
      }
      if (redirects >= MAX_REDIRECTS) {
        throw new Error("Too many redirects");
      }
      const next = new URL(location, check.url.href);
      currentUrl = next.href;
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Upstream HTTP ${res.status}`);
    }

    const bytes = await readBoundedBytes(res, options.maxBytes);
    return {
      finalUrl: check.url.href,
      contentType: res.headers.get("Content-Type"),
      bytes,
    };
  }
}

function extractTweetTextFromOembedHtml(html: string): string | null {
  const pMatch = html.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
  if (!pMatch) return null;
  const withBreaks = pMatch[1]!.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
  const decoded = decodeHtmlEntities(withBreaks)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  return decoded.length > 0 ? decoded.slice(0, 1200) : null;
}

export async function fetchClipMetadata(
  rawUrl: string,
  options?: { fetcher?: typeof fetch; timeoutMs?: number },
): Promise<ClipMetadata> {
  const check = isPublicHttpUrl(rawUrl);
  if (!check.ok) {
    throw new Error(check.reason);
  }

  const url = check.url;
  const siteKind = detectSiteKind(url);
  const warnings: string[] = [];

  if (siteKind === "youtube") {
    try {
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url.href)}&format=json`;
      const res = await fetchSafePublic(oembedUrl, {
        maxBytes: DEFAULT_OEMBED_MAX_BYTES,
        accept: "application/json",
        timeoutMs: options?.timeoutMs,
        fetcher: options?.fetcher,
      });
      const json = JSON.parse(new TextDecoder("utf-8").decode(res.bytes)) as {
        title?: string;
        author_name?: string;
      };
      return {
        url: url.href,
        canonicalUrl: url.href,
        siteKind: "youtube",
        title: cleanText(json.title, 200),
        description: null,
        siteName: "YouTube",
        author: cleanText(json.author_name, 100),
        excerpt: null,
        warnings,
      };
    } catch (err) {
      warnings.push(
        `YouTube oEmbed の取得に失敗しました (${err instanceof Error ? err.message : "unknown"})`,
      );
      return {
        url: url.href,
        canonicalUrl: url.href,
        siteKind: "youtube",
        title: null,
        description: null,
        siteName: "YouTube",
        author: null,
        excerpt: null,
        warnings,
      };
    }
  }

  if (siteKind === "x") {
    try {
      const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(url.href)}&omit_script=true`;
      const res = await fetchSafePublic(oembedUrl, {
        maxBytes: DEFAULT_OEMBED_MAX_BYTES,
        accept: "application/json",
        timeoutMs: options?.timeoutMs,
        fetcher: options?.fetcher,
      });
      const json = JSON.parse(new TextDecoder("utf-8").decode(res.bytes)) as {
        author_name?: string;
        html?: string;
      };
      const author = cleanText(json.author_name, 100);
      const tweetText = json.html ? extractTweetTextFromOembedHtml(json.html) : null;
      const shortSnippet = tweetText
        ? tweetText.replace(/\s+/g, " ").slice(0, 60)
        : null;
      const computedTitle =
        author && shortSnippet
          ? `${author} (X): ${shortSnippet}`
          : author
            ? `${author} のポスト (X)`
            : null;
      return {
        url: url.href,
        canonicalUrl: url.href,
        siteKind: "x",
        title: computedTitle,
        description: null,
        siteName: "X",
        author,
        excerpt: tweetText,
        warnings,
      };
    } catch (err) {
      warnings.push(
        `X の投稿情報取得に失敗しました (${err instanceof Error ? err.message : "unknown"})`,
      );
      return {
        url: url.href,
        canonicalUrl: url.href,
        siteKind: "x",
        title: null,
        description: null,
        siteName: "X",
        author: null,
        excerpt: null,
        warnings,
      };
    }
  }

  // Standard web article OGP / meta fetch
  try {
    const res = await fetchSafePublic(url.href, {
      maxBytes: DEFAULT_HTML_MAX_BYTES,
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
      timeoutMs: options?.timeoutMs,
      fetcher: options?.fetcher,
    });

    const ct = (res.contentType ?? "").toLowerCase();
    if (ct && !ct.includes("text/html") && !ct.includes("application/xhtml")) {
      return {
        url: url.href,
        canonicalUrl: res.finalUrl,
        siteKind: "web",
        title: null,
        description: null,
        siteName: url.hostname,
        author: null,
        excerpt: null,
        warnings: ["HTML以外のコンテンツのためメタ情報抽出をスキップしました"],
      };
    }

    const html = decodeHtmlBytes(res.bytes, res.contentType);
    const meta = extractMetaMap(html);

    let canonicalUrl = res.finalUrl;
    if (meta.canonicalUrl) {
      try {
        const resolved = new URL(meta.canonicalUrl, res.finalUrl);
        if (isPublicHttpUrl(resolved.href).ok) {
          canonicalUrl = resolved.href;
        }
      } catch {
        // ignore invalid canonical link
      }
    }

    return {
      url: url.href,
      canonicalUrl,
      siteKind: "web",
      title: meta.title,
      description: meta.description,
      siteName: meta.siteName ?? url.hostname,
      author: meta.author,
      excerpt: null,
      warnings,
    };
  } catch (err) {
    warnings.push(
      `ページ情報の自動取得に失敗しました (${err instanceof Error ? err.message : "unknown"})`,
    );
    return {
      url: url.href,
      canonicalUrl: url.href,
      siteKind: "web",
      title: null,
      description: null,
      siteName: url.hostname,
      author: null,
      excerpt: null,
      warnings,
    };
  }
}
