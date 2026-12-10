import { normalizeLineEndings } from "../cosense/encode.ts";
import type { ClipSiteKind } from "./metadata.ts";

export function sanitizeClipTitle(
  rawTitle: string | null | undefined,
  rawUrl: string,
): string {
  const candidate = (rawTitle ?? "")
    .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, " ")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (candidate.length > 0 && candidate !== "." && candidate !== "..") {
    return candidate.length > 120 ? candidate.slice(0, 120).trimEnd() : candidate;
  }

  try {
    const parsed = new URL(rawUrl);
    const lastSeg = parsed.pathname
      .split("/")
      .filter(Boolean)
      .pop();
    const fallback = lastSeg ? `${parsed.hostname} - ${decodeURIComponent(lastSeg)}` : parsed.hostname;
    return fallback
      .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, " ")
      .replace(/\[/g, "(")
      .replace(/\]/g, ")")
      .trim()
      .slice(0, 120);
  } catch {
    return "Web Clip";
  }
}

export function formatJstDate(nowMs = Date.now()): string {
  // Format as YYYY-MM-DD in Asia/Tokyo (UTC+9)
  const jst = new Date(nowMs + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

export function parseOptionalTags(rawTags: string[] | string | undefined): string[] {
  const items = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === "string"
      ? rawTags.split(/[\s,、]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const cleaned = item
      .trim()
      .replace(/^#+/, "")
      .replace(/[\[\]\r\n\t]/g, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 10) break;
  }
  return out;
}

export interface FormatClipBodyParams {
  url: string;
  title: string;
  siteKind: ClipSiteKind;
  siteName?: string | null;
  author?: string | null;
  clippedDate?: string;
  note?: string | null;
  summary?: string | null;
  excerpt?: string | null;
  relatedPages?: string[];
  tags?: string[];
}

function indentMultiline(text: string, prefix: string): string[] {
  return normalizeLineEndings(text)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line, idx, arr) => {
      // Collapse leading/trailing blank lines
      if (line.trim() !== "") return true;
      return idx > 0 && idx < arr.length - 1 && arr[idx - 1]!.trim() !== "";
    })
    .map((line) => (line.trim() === "" ? "" : `${prefix}${line}`));
}

export function formatClipBody(params: FormatClipBodyParams): string {
  const lines: string[] = [];
  const dateStr = params.clippedDate ?? formatJstDate();
  const safeLinkLabel = params.title.replace(/\[/g, "(").replace(/\]/g, ")").trim();

  if (params.siteKind === "youtube") {
    // Bare YouTube URL lets Cosense embed the player directly
    lines.push(params.url);
  } else {
    lines.push(`[${safeLinkLabel} ${params.url}]`);
  }

  const metaParts: string[] = [];
  if (params.siteName) metaParts.push(params.siteName);
  if (params.author && params.author !== params.siteName) metaParts.push(params.author);
  metaParts.push(dateStr);
  lines.push(` ${metaParts.join(" / ")}`);

  const note = params.note?.trim();
  if (note) {
    lines.push("");
    lines.push("メモ");
    lines.push(...indentMultiline(note, " "));
  }

  const summary = params.summary?.trim();
  if (summary) {
    lines.push("");
    lines.push("要約");
    lines.push(...indentMultiline(summary, " "));
  }

  const excerpt = params.excerpt?.trim();
  if (excerpt) {
    lines.push("");
    lines.push("抜粋");
    lines.push(...indentMultiline(excerpt, " > "));
  }

  const related = (params.relatedPages ?? [])
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/[\[\]\r\n]/.test(t));
  if (related.length > 0) {
    lines.push("");
    lines.push(`関連: ${related.map((t) => `[${t}]`).join(" ")}`);
  }

  const tags = parseOptionalTags(params.tags);
  if (tags.length > 0) {
    lines.push("");
    lines.push(tags.map((t) => `#${t}`).join(" "));
  }

  return lines.join("\n");
}

/**
 * Formats supplemental sections (note, AI summary, related pages, tags) to append
 * to a page that was just quick-saved, without duplicating the URL or excerpt.
 */
export function formatSupplementBody(params: {
  note?: string | null;
  summary?: string | null;
  relatedPages?: string[];
  tags?: string[];
}): string {
  const lines: string[] = [];

  const note = params.note?.trim();
  if (note) {
    lines.push("メモ");
    lines.push(...indentMultiline(note, " "));
  }

  const summary = params.summary?.trim();
  if (summary) {
    if (lines.length > 0) lines.push("");
    lines.push("要約");
    lines.push(...indentMultiline(summary, " "));
  }

  const related = (params.relatedPages ?? [])
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/[\[\]\r\n]/.test(t));
  if (related.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`関連: ${related.map((t) => `[${t}]`).join(" ")}`);
  }

  const tags = parseOptionalTags(params.tags);
  if (tags.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(tags.map((t) => `#${t}`).join(" "));
  }

  return lines.join("\n");
}

/**
 * Formats a clipped block with a visual separator when appending to an existing page.
 */
export function formatAppendWithSeparator(body: string, includeSeparator = true): string {
  const normalized = normalizeLineEndings(body).trim();
  return includeSeparator ? `\n---\n${normalized}` : `\n${normalized}`;
}
