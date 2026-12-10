import type { CosenseClient } from "../cosense/client.ts";
import type { GatewayRepository } from "../db/repository.ts";
import { searchNotesUnified } from "../search/hybrid.ts";

export const DEFAULT_MAX_INLINE_LINKS = 5;
export const DEFAULT_MAX_RELATED_PAGES = 3;
export const DEFAULT_RELATED_MIN_SCORE = 0.72;
export const DEFAULT_RELATED_AUTO_SELECT_SCORE = 0.75;

const GENERIC_STOPWORDS = new Set([
  "メモ",
  "まとめ",
  "リンク",
  "トップ",
  "一覧",
  "日記",
  "テスト",
  "設定",
  "使い方",
  "概要",
  "課題",
  "質問",
  "検討",
  "アイデア",
  "タスク",
  "参考",
  "その他",
  "ページ",
  "記事",
  "ノート",
  "資料",
  "目次",
  "readme",
  "home",
  "index",
  "inbox",
  "note",
  "notes",
  "memo",
  "test",
  "todo",
  "clip",
  "webclip",
  "link",
  "links",
  "draft",
  "archive",
  "daily",
  "journal",
  "log",
  "logs",
  "blog",
  "article",
  "page",
  "pages",
  "doc",
  "docs",
  "info",
  "about",
  "help",
  "untitled",
]);

const DATE_TITLE_RE =
  /^(?:\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?|\d{8}|\d{4}[-/]\d{2})$/;
const ASCII_ONLY_RE = /^[\x20-\x7E]+$/;
const ASCII_ACRONYM_RE = /^[A-Z][A-Z0-9._+-]{2,}$/;
const ASCII_WORD_CHAR_RE = /^[A-Za-z0-9_]$/;

export function isEligibleAutoLinkTitle(title: string, selfTitle?: string): boolean {
  const trimmed = title.trim();
  if (!trimmed || trimmed !== title) return false;
  if (selfTitle && trimmed.toLowerCase() === selfTitle.trim().toLowerCase()) {
    return false;
  }
  if (/[\[\]\r\n\t]/.test(trimmed)) return false;
  if (trimmed.startsWith("#") || /^https?:\/\//i.test(trimmed)) return false;
  if (DATE_TITLE_RE.test(trimmed)) return false;

  const charLen = Array.from(trimmed).length;
  if (charLen > 40) return false;

  if (GENERIC_STOPWORDS.has(trimmed.toLowerCase())) {
    return false;
  }

  if (ASCII_ONLY_RE.test(trimmed)) {
    if (ASCII_ACRONYM_RE.test(trimmed)) {
      return charLen >= 3;
    }
    return charLen >= 4;
  }

  // Japanese / non-ASCII titles: require at least 3 characters to avoid noisy 1-2 char words
  return charLen >= 3;
}

interface TextSegment {
  text: string;
  protected: boolean;
}

/**
 * Splits a single line into protected spans (existing Cosense brackets, URLs, inline code, hashtags)
 * and linkable plain-text spans.
 */
function splitLineProtectedSpans(line: string): TextSegment[] {
  const protectedRe =
    /\[[^\[\]\r\n]+\]|https?:\/\/[^\s\]]+|`[^`\r\n]+`|(?<=^|\s)#[^\s\[\]]+/g;
  const segments: TextSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = protectedRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: line.slice(lastIndex, match.index), protected: false });
    }
    segments.push({ text: match[0], protected: true });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < line.length) {
    segments.push({ text: line.slice(lastIndex), protected: false });
  }
  return segments;
}

function hasValidBoundaries(segment: string, idx: number, title: string): boolean {
  const firstChar = title[0] ?? "";
  const lastChar = title[title.length - 1] ?? "";
  if (ASCII_WORD_CHAR_RE.test(firstChar) && idx > 0) {
    const prev = segment[idx - 1] ?? "";
    if (ASCII_WORD_CHAR_RE.test(prev)) return false;
  }
  if (ASCII_WORD_CHAR_RE.test(lastChar) && idx + title.length < segment.length) {
    const next = segment[idx + title.length] ?? "";
    if (ASCII_WORD_CHAR_RE.test(next)) return false;
  }
  return true;
}

function findValidMatchIndex(segment: string, title: string): number {
  let start = 0;
  while (start <= segment.length - title.length) {
    const idx = segment.indexOf(title, start);
    if (idx === -1) return -1;
    if (hasValidBoundaries(segment, idx, title)) {
      return idx;
    }
    start = idx + 1;
  }
  return -1;
}

export interface AutoLinkResult {
  text: string;
  appliedLinks: string[];
  candidateLinks: string[];
}

/**
 * Applies conservative, high-precision Cosense [bracket links] for existing page titles:
 * - Longest title wins
 * - First occurrence only per title across the whole text
 * - Skips URLs, existing [...], inline code, code blocks, and hashtags
 * - Caps total links to avoid noisy over-linking
 */
export function applyConservativeAutoLinks(
  rawText: string,
  existingTitles: string[],
  options?: {
    selfTitle?: string;
    maxLinks?: number;
    enabled?: boolean;
    disabledTitles?: ReadonlySet<string>;
  },
): AutoLinkResult {
  const maxLinks = Math.max(0, options?.maxLinks ?? DEFAULT_MAX_INLINE_LINKS);
  const enabled = options?.enabled ?? true;
  const disabledTitles = options?.disabledTitles ?? new Set<string>();

  if (!rawText || maxLinks === 0 || existingTitles.length === 0) {
    return { text: rawText, appliedLinks: [], candidateLinks: [] };
  }

  // Fast pre-filter: only keep eligible titles that actually appear somewhere in rawText
  const uniqueEligible: string[] = [];
  const seen = new Set<string>();
  for (const title of existingTitles) {
    if (seen.has(title)) continue;
    if (!isEligibleAutoLinkTitle(title, options?.selfTitle)) continue;
    if (!rawText.includes(title)) continue;
    seen.add(title);
    uniqueEligible.push(title);
  }

  if (uniqueEligible.length === 0) {
    return { text: rawText, appliedLinks: [], candidateLinks: [] };
  }

  // Longest title first so "Cloudflare Workers" wins over "Cloudflare"
  uniqueEligible.sort((a, b) => b.length - a.length || a.localeCompare(b));

  const lines = rawText.split("\n");
  const candidateLinks: string[] = [];
  const appliedLinks: string[] = [];
  const consumedTitles = new Set<string>();
  let inCodeBlockIndent: number | null = null;

  const outLines = lines.map((line) => {
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trimStart();

    // Skip Cosense code blocks (`code:filename` and its indented body)
    if (inCodeBlockIndent !== null) {
      if (trimmed.length === 0 || indent > inCodeBlockIndent) {
        return line;
      }
      inCodeBlockIndent = null;
    }
    if (trimmed.startsWith("code:")) {
      inCodeBlockIndent = indent;
      return line;
    }

    if (candidateLinks.length >= maxLinks) {
      return line;
    }

    const segments = splitLineProtectedSpans(line);
    const rebuilt = segments.map((seg) => {
      if (seg.protected || candidateLinks.length >= maxLinks) {
        return seg.text;
      }

      // Iteratively find matches within this unprotected segment without re-matching inside newly inserted brackets
      const pieces: Array<{ text: string; locked: boolean }> = [{ text: seg.text, locked: false }];

      for (const title of uniqueEligible) {
        if (candidateLinks.length >= maxLinks) break;
        if (consumedTitles.has(title)) continue;

        for (let i = 0; i < pieces.length; i++) {
          const piece = pieces[i]!;
          if (piece.locked) continue;
          const idx = findValidMatchIndex(piece.text, title);
          if (idx === -1) continue;

          consumedTitles.add(title);
          candidateLinks.push(title);

          const shouldBracket = enabled && !disabledTitles.has(title);
          if (shouldBracket) {
            appliedLinks.push(title);
            const before = piece.text.slice(0, idx);
            const after = piece.text.slice(idx + title.length);
            const replacement: Array<{ text: string; locked: boolean }> = [];
            if (before) replacement.push({ text: before, locked: false });
            replacement.push({ text: `[${title}]`, locked: true });
            if (after) replacement.push({ text: after, locked: false });
            pieces.splice(i, 1, ...replacement);
          }
          break;
        }
      }

      return pieces.map((p) => p.text).join("");
    });

    return rebuilt.join("");
  });

  return {
    text: outLines.join("\n"),
    appliedLinks,
    candidateLinks,
  };
}

export interface RelatedPageCandidate {
  title: string;
  url: string;
  score: number;
  defaultSelected: boolean;
}

/**
 * Finds semantically related existing pages via Vectorize.
 * Only returns high-confidence semantic matches (>= minScore).
 * Returns an empty array when no strong matches exist or semantic search is unavailable.
 */
export async function findStrictRelatedPages(params: {
  ai: Ai;
  vectorize: VectorizeIndex;
  repo: GatewayRepository;
  cosense: CosenseClient;
  queryText: string;
  selfTitle?: string;
  excludeTitles?: ReadonlySet<string>;
  minScore?: number;
  maxResults?: number;
}): Promise<{ candidates: RelatedPageCandidate[]; notice?: string }> {
  const query = params.queryText.trim().slice(0, 300);
  if (query.length < 4) {
    return { candidates: [] };
  }

  const minScore = params.minScore ?? DEFAULT_RELATED_MIN_SCORE;
  const maxResults = params.maxResults ?? DEFAULT_MAX_RELATED_PAGES;
  const selfLower = params.selfTitle?.trim().toLowerCase() ?? "";

  try {
    const res = await searchNotesUnified({
      ai: params.ai,
      vectorize: params.vectorize,
      repo: params.repo,
      cosense: params.cosense,
      query,
      mode: "semantic",
      limit: 8,
    });

    // Do not fall back to noisy keyword matches for automatic related-page linking
    if (res.effectiveMode !== "semantic") {
      return { candidates: [], notice: res.notice };
    }

    const candidates: RelatedPageCandidate[] = [];
    for (const hit of res.results) {
      if (hit.score < minScore) continue;
      if (selfLower && hit.title.trim().toLowerCase() === selfLower) continue;
      if (params.excludeTitles?.has(hit.title)) continue;
      candidates.push({
        title: hit.title,
        url: hit.url,
        score: hit.score,
        defaultSelected: hit.score >= DEFAULT_RELATED_AUTO_SELECT_SCORE,
      });
      if (candidates.length >= maxResults) break;
    }

    return { candidates };
  } catch {
    return { candidates: [] };
  }
}
