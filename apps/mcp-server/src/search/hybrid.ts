import { logWarn } from "@cosense-mcp/shared";
import type { CosenseClient } from "../cosense/client.ts";
import type { GatewayRepository } from "../db/repository.ts";
import { embedTexts, isAiQuotaError } from "./embeddings.ts";

export type SearchMode = "hybrid" | "semantic" | "keyword";
export type ScoreType = "rrf" | "cosine" | "keyword_rank";

export interface UnifiedSearchHit {
  pageId: string;
  title: string;
  url: string;
  score: number;
  updated?: string;
  snippet: string;
  sources: Array<"semantic" | "keyword">;
}

export interface SearchNotesOutput {
  mode: SearchMode;
  effectiveMode: SearchMode;
  scoreType: ScoreType;
  degraded: boolean;
  notice?: string;
  results: UnifiedSearchHit[];
}

interface SemanticCandidate {
  pageId: string;
  title: string;
  score: number;
  updated: number;
  snippet: string;
}

const RRF_K = 60;

async function runSemanticCandidates(params: {
  ai: Ai;
  vectorize: VectorizeIndex;
  repo: GatewayRepository;
  query: string;
  limit: number;
}): Promise<{ candidates: SemanticCandidate[]; indexEmpty: boolean }> {
  const syncState = await params.repo.getSyncState();
  if (syncState.total_vectors_est === 0) {
    const est = await params.repo.getTotalVectorEstimate();
    if (est === 0) {
      return { candidates: [], indexEmpty: true };
    }
  }

  const [vector] = await embedTexts(params.ai, [params.query]);
  if (!vector) return { candidates: [], indexEmpty: false };

  // Vectorize topK with returnMetadata:"all" is kept <= 20 for Free-tier compatibility
  const topK = Math.min(Math.max(params.limit * 2, 10), 20);
  const res = await params.vectorize.query(vector, {
    topK,
    returnMetadata: "all",
  });

  const rawMatches = res.matches
    .map((m) => {
      const meta = (m.metadata ?? {}) as Record<string, unknown>;
      const pageId = typeof meta.pageId === "string" ? meta.pageId : m.id.split(":")[0] ?? "";
      const gen = typeof meta.gen === "number" ? meta.gen : Number(m.id.split(":")[1] ?? 0);
      return {
        pageId,
        gen,
        score: m.score,
        title: typeof meta.title === "string" ? meta.title : "",
        updated: typeof meta.updated === "number" ? meta.updated : 0,
        snippet: typeof meta.snippet === "string" ? meta.snippet : "",
      };
    })
    .filter((m) => m.pageId.length > 0 && m.title.length > 0);

  if (rawMatches.length === 0) {
    return { candidates: [], indexEmpty: false };
  }

  // Filter out stale generations or deleted pages via D1 active_gen verification
  const activeGens = await params.repo.getActiveGenerationsByPageIds(
    rawMatches.map((m) => m.pageId),
  );

  const byPage = new Map<string, SemanticCandidate>();
  for (const match of rawMatches) {
    const activeGen = activeGens.get(match.pageId);
    if (activeGen === undefined || activeGen !== match.gen) {
      continue;
    }
    const existing = byPage.get(match.pageId);
    if (!existing || match.score > existing.score) {
      byPage.set(match.pageId, {
        pageId: match.pageId,
        title: match.title,
        score: match.score,
        updated: match.updated,
        snippet: match.snippet,
      });
    }
  }

  const candidates = Array.from(byPage.values()).sort((a, b) => b.score - a.score);
  return { candidates, indexEmpty: false };
}

export function fuseRrfResults(params: {
  semantic: SemanticCandidate[];
  keyword: Array<{ id: string; title: string; lines: string[]; updated?: number }>;
  pageUrl: (title: string) => string;
  limit: number;
}): UnifiedSearchHit[] {
  const fused = new Map<
    string,
    {
      pageId: string;
      title: string;
      score: number;
      updated?: number;
      snippet: string;
      sources: Set<"semantic" | "keyword">;
    }
  >();

  params.semantic.forEach((hit, idx) => {
    const rank = idx + 1;
    const rrfScore = 1 / (RRF_K + rank);
    fused.set(hit.pageId, {
      pageId: hit.pageId,
      title: hit.title,
      score: rrfScore,
      updated: hit.updated > 0 ? hit.updated : undefined,
      snippet: hit.snippet,
      sources: new Set(["semantic"]),
    });
  });

  params.keyword.forEach((hit, idx) => {
    const rank = idx + 1;
    const rrfScore = 1 / (RRF_K + rank);
    const snippet = hit.lines.slice(0, 3).join(" ").slice(0, 240);
    const existing = fused.get(hit.id);
    if (existing) {
      existing.score += rrfScore;
      existing.sources.add("keyword");
      if (!existing.snippet && snippet) existing.snippet = snippet;
      if (!existing.updated && hit.updated) existing.updated = hit.updated;
    } else {
      fused.set(hit.id, {
        pageId: hit.id,
        title: hit.title,
        score: rrfScore,
        updated: hit.updated,
        snippet,
        sources: new Set(["keyword"]),
      });
    }
  });

  return Array.from(fused.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, params.limit)
    .map((item) => ({
      pageId: item.pageId,
      title: item.title,
      url: params.pageUrl(item.title),
      score: Number(item.score.toFixed(5)),
      updated: item.updated ? new Date(item.updated * 1000).toISOString() : undefined,
      snippet: item.snippet,
      sources: Array.from(item.sources),
    }));
}

export async function searchNotesUnified(params: {
  ai: Ai;
  vectorize: VectorizeIndex;
  repo: GatewayRepository;
  cosense: CosenseClient;
  query: string;
  mode: SearchMode;
  limit: number;
}): Promise<SearchNotesOutput> {
  const toKeywordHits = async (): Promise<UnifiedSearchHit[]> => {
    const kw = await params.cosense.searchKeyword(params.query);
    return kw.pages.slice(0, params.limit).map((p, idx) => ({
      pageId: p.id,
      title: p.title,
      url: params.cosense.pageUrl(p.title),
      score: Number((1 / (idx + 1)).toFixed(4)),
      updated: p.updated ? new Date(p.updated * 1000).toISOString() : undefined,
      snippet: p.lines.slice(0, 3).join(" ").slice(0, 240),
      sources: ["keyword"],
    }));
  };

  if (params.mode === "keyword") {
    return {
      mode: "keyword",
      effectiveMode: "keyword",
      scoreType: "keyword_rank",
      degraded: false,
      results: await toKeywordHits(),
    };
  }

  let semanticCandidates: SemanticCandidate[] = [];
  let semanticDegradedReason: string | null = null;

  try {
    const sem = await runSemanticCandidates({
      ai: params.ai,
      vectorize: params.vectorize,
      repo: params.repo,
      query: params.query,
      limit: params.limit,
    });
    if (sem.indexEmpty) {
      semanticDegradedReason =
        "Semantic index has not been built yet; fell back to Cosense keyword search.";
    } else {
      semanticCandidates = sem.candidates;
    }
  } catch (err) {
    const reason = isAiQuotaError(err)
      ? "Workers AI daily free quota reached; fell back to Cosense keyword search."
      : "Semantic search temporarily unavailable; fell back to Cosense keyword search.";
    logWarn("semantic_search_degraded", {
      reason,
      error: err instanceof Error ? err.message : String(err),
    });
    semanticDegradedReason = reason;
  }

  if (semanticDegradedReason) {
    return {
      mode: params.mode,
      effectiveMode: "keyword",
      scoreType: "keyword_rank",
      degraded: true,
      notice: semanticDegradedReason,
      results: await toKeywordHits(),
    };
  }

  if (params.mode === "semantic") {
    return {
      mode: "semantic",
      effectiveMode: "semantic",
      scoreType: "cosine",
      degraded: false,
      results: semanticCandidates.slice(0, params.limit).map((hit) => ({
        pageId: hit.pageId,
        title: hit.title,
        url: params.cosense.pageUrl(hit.title),
        score: Number(hit.score.toFixed(4)),
        updated: hit.updated > 0 ? new Date(hit.updated * 1000).toISOString() : undefined,
        snippet: hit.snippet,
        sources: ["semantic"],
      })),
    };
  }

  // Hybrid mode: RRF fusion of semantic + keyword
  const kwRes = await params.cosense.searchKeyword(params.query).catch((err) => {
    logWarn("keyword_search_failed_in_hybrid", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  });

  if (!kwRes) {
    return {
      mode: "hybrid",
      effectiveMode: "semantic",
      scoreType: "cosine",
      degraded: true,
      notice: "Cosense keyword search unavailable; returning semantic results only.",
      results: semanticCandidates.slice(0, params.limit).map((hit) => ({
        pageId: hit.pageId,
        title: hit.title,
        url: params.cosense.pageUrl(hit.title),
        score: Number(hit.score.toFixed(4)),
        updated: hit.updated > 0 ? new Date(hit.updated * 1000).toISOString() : undefined,
        snippet: hit.snippet,
        sources: ["semantic"],
      })),
    };
  }

  return {
    mode: "hybrid",
    effectiveMode: "hybrid",
    scoreType: "rrf",
    degraded: false,
    results: fuseRrfResults({
      semantic: semanticCandidates,
      keyword: kwRes.pages,
      pageUrl: (t) => params.cosense.pageUrl(t),
      limit: params.limit,
    }),
  };
}
