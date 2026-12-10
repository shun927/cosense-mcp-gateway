import { logInfo } from "@cosense-mcp/shared";
import type { CosenseClient } from "../cosense/client.ts";
import { appendCosenseLines, createCosensePage } from "../cosense/edit.ts";
import { validateTitle } from "../cosense/encode.ts";
import { buildCosenseClient, enqueuePostWriteIndex } from "../cosense/runtime.ts";
import { CosenseApiError } from "../cosense/types.ts";
import { scanPublicWritePayload, type DlpViolation } from "../db/dlp.ts";
import { GatewayRepository } from "../db/repository.ts";
import { WriteGuard, WriteGuardError } from "../db/write-guard.ts";
import {
  formatAppendWithSeparator,
  formatClipBody,
  formatJstDate,
  formatSupplementBody,
  parseOptionalTags,
  sanitizeClipTitle,
} from "./formatter.ts";
import {
  applyConservativeAutoLinks,
  DEFAULT_MAX_INLINE_LINKS,
  findStrictRelatedPages,
  type RelatedPageCandidate,
} from "./linker.ts";
import {
  detectSiteKind,
  fetchClipMetadata,
  isPublicHttpUrl,
  type ClipMetadata,
  type ClipSiteKind,
} from "./metadata.ts";
import { summarizeClipContent } from "./summarize.ts";

export interface ClipPreviewRequest {
  url: string;
  title?: string;
  selection?: string;
  note?: string;
  tags?: string[] | string;
  fetchMetadata?: boolean;
  summarize?: boolean;
  autoLink?: boolean;
  disabledInlineLinks?: string[];
  includeRelated?: boolean;
  selectedRelatedPages?: string[];
  mode?: "auto" | "append";
  targetTitle?: string;
  /** When true, only formats newly added note/summary/related/tags (for post-quick-save editing). */
  supplementOnly?: boolean;
}

export interface ClipPreviewResponse {
  url: string;
  canonicalUrl: string;
  siteKind: ClipSiteKind;
  siteName: string | null;
  author: string | null;
  title: string;
  targetTitle: string;
  existingPageFound: boolean;
  plannedAction: "create" | "append_existing" | "append_target";
  note: string;
  summary: string | null;
  excerpt: string;
  tags: string[];
  autoLinkEnabled: boolean;
  inlineLinkCandidates: string[];
  appliedInlineLinks: string[];
  relatedCandidates: RelatedPageCandidate[];
  selectedRelatedPages: string[];
  body: string;
  appendBodyPreview: string | null;
  dlpWarning: DlpViolation | null;
  warnings: string[];
  writeEnabled: boolean;
}

export interface ClipSaveRequest extends ClipPreviewRequest {
  /** When provided (from the preview UI), saves this exact body instead of regenerating. */
  body?: string;
  idempotencyKey?: string;
}

export interface ClipSaveResponse {
  status: "created" | "appended" | "already_present" | "deduped";
  action: "created" | "appended_existing" | "appended_target";
  title: string;
  url: string;
  commitId?: string | null;
  written: boolean;
  appliedInlineLinks?: string[];
  relatedPages?: string[];
  warnings?: string[];
  dailyWritesRemaining?: number;
}

export interface ClipperServiceDeps {
  env: Env;
  repo?: GatewayRepository;
  cosense?: CosenseClient;
  fetcher?: typeof fetch;
  nowMs?: number;
}

function buildFallbackMetadata(rawUrl: string): ClipMetadata {
  const check = isPublicHttpUrl(rawUrl);
  if (!check.ok) {
    throw new WriteGuardError("INVALID_URL", check.reason, 400);
  }
  const siteKind = detectSiteKind(check.url);
  return {
    url: check.url.href,
    canonicalUrl: check.url.href,
    siteKind,
    title: null,
    description: null,
    siteName: siteKind === "youtube" ? "YouTube" : siteKind === "x" ? "X" : check.url.hostname,
    author: null,
    excerpt: null,
    warnings: [],
  };
}

export async function generateClipPreview(
  input: ClipPreviewRequest,
  deps: ClipperServiceDeps,
): Promise<ClipPreviewResponse> {
  const urlCheck = isPublicHttpUrl(input.url);
  if (!urlCheck.ok) {
    throw new WriteGuardError("INVALID_URL", urlCheck.reason, 400);
  }

  const repo = deps.repo ?? new GatewayRepository(deps.env.DB);
  const cosense = deps.cosense ?? buildCosenseClient(deps.env);
  const shouldFetchMeta = input.fetchMetadata !== false;
  const shouldSummarize = input.summarize === true;
  const autoLinkEnabled = input.autoLink !== false;
  const includeRelated = input.includeRelated !== false;
  const mode = input.mode === "append" ? "append" : "auto";

  // Run metadata fetch, D1 active titles, and runtime write status in parallel
  const [meta, existingTitles, writeEnabledRuntime] = await Promise.all([
    shouldFetchMeta
      ? fetchClipMetadata(urlCheck.url.href, { fetcher: deps.fetcher })
      : Promise.resolve(buildFallbackMetadata(urlCheck.url.href)),
    repo.listActivePageTitles(5000).catch(() => [] as string[]),
    repo.isWriteEnabled().catch(() => false),
  ]);

  const warnings = [...meta.warnings];
  const rawInputTitle = input.title?.trim() ?? "";
  const isGenericXTitle =
    meta.siteKind === "x" && /^(?:x|home \/ x|ホーム \/ x|twitter)$/i.test(rawInputTitle);
  const preferredTitle = isGenericXTitle
    ? meta.title || rawInputTitle
    : rawInputTitle || meta.title;
  const resolvedTitle = sanitizeClipTitle(preferredTitle, meta.canonicalUrl);
  const targetTitle =
    mode === "append" && input.targetTitle?.trim()
      ? validateTitle(input.targetTitle.trim())
      : resolvedTitle;

  const rawNote = (input.note ?? "").trim();
  const rawSelection = (input.selection ?? "").trim();
  const rawExcerpt = rawSelection || meta.excerpt || meta.description || "";
  const tags = parseOptionalTags(input.tags);

  // Optional AI summary (off by default to protect Workers AI free tier)
  let summaryText: string | null = null;
  if (shouldSummarize) {
    const summarySource = [rawSelection, meta.excerpt, meta.description, rawNote]
      .filter(Boolean)
      .join("\n\n");
    const sumRes = await summarizeClipContent({
      ai: deps.env.AI,
      env: deps.env,
      title: resolvedTitle,
      url: meta.canonicalUrl,
      sourceText: summarySource,
    });
    summaryText = sumRes.summary;
    if (sumRes.warning) warnings.push(sumRes.warning);
  }

  // Apply conservative inline auto-links ONLY to prose blocks (never to URLs / metadata)
  const disabledSet = new Set(input.disabledInlineLinks ?? []);
  let remainingBudget = DEFAULT_MAX_INLINE_LINKS;
  const candidateLinks: string[] = [];
  const appliedLinks: string[] = [];
  const alreadyMatched = new Set<string>();

  const linkProse = (text: string): string => {
    if (!text || remainingBudget <= 0) return text;
    const availableTitles = existingTitles.filter((t) => !alreadyMatched.has(t));
    const res = applyConservativeAutoLinks(text, availableTitles, {
      selfTitle: targetTitle,
      maxLinks: remainingBudget,
      enabled: autoLinkEnabled,
      disabledTitles: disabledSet,
    });
    for (const c of res.candidateLinks) {
      if (!alreadyMatched.has(c)) {
        alreadyMatched.add(c);
        candidateLinks.push(c);
      }
    }
    for (const a of res.appliedLinks) {
      if (!appliedLinks.includes(a)) {
        appliedLinks.push(a);
      }
    }
    remainingBudget = Math.max(0, DEFAULT_MAX_INLINE_LINKS - candidateLinks.length);
    return res.text;
  };

  const linkedNote = linkProse(rawNote);
  const linkedSummary = summaryText ? linkProse(summaryText) : null;
  const linkedExcerpt = linkProse(rawExcerpt);

  // High-precision semantic related pages + existing page check in parallel
  const queryForRelated = [resolvedTitle, linkedSummary ?? "", rawExcerpt.slice(0, 220)]
    .filter(Boolean)
    .join(" ");

  const [relatedRes, existingPage] = await Promise.all([
    includeRelated
      ? findStrictRelatedPages({
          ai: deps.env.AI,
          vectorize: deps.env.VECTORIZE,
          repo,
          cosense,
          queryText: queryForRelated,
          selfTitle: targetTitle,
          excludeTitles: new Set(appliedLinks),
        })
      : Promise.resolve({ candidates: [] as RelatedPageCandidate[] }),
    cosense.getPage(targetTitle).catch(() => null),
  ]);

  const selectedRelatedPages =
    input.selectedRelatedPages !== undefined
      ? input.selectedRelatedPages
          .map((t) => t.trim())
          .filter((t) => t.length > 0 && t !== targetTitle)
      : relatedRes.candidates.filter((c) => c.defaultSelected).map((c) => c.title);

  const body = input.supplementOnly
    ? formatSupplementBody({
        note: linkedNote || null,
        summary: linkedSummary,
        relatedPages: selectedRelatedPages,
        tags,
      })
    : formatClipBody({
        url: meta.canonicalUrl,
        title: resolvedTitle,
        siteKind: meta.siteKind,
        siteName: meta.siteName,
        author: meta.author,
        clippedDate: formatJstDate(deps.nowMs),
        note: linkedNote || null,
        summary: linkedSummary,
        excerpt: linkedExcerpt || null,
        relatedPages: selectedRelatedPages,
        tags,
      });

  const existingPageFound = existingPage !== null;
  const plannedAction =
    mode === "append"
      ? "append_target"
      : existingPageFound
        ? "append_existing"
        : "create";

  const appendBodyPreview =
    plannedAction === "create" || !body
      ? null
      : formatAppendWithSeparator(body, !input.supplementOnly);

  const dlpWarning =
    deps.env.COSENSE_READ_MODE === "public"
      ? scanPublicWritePayload(targetTitle, appendBodyPreview ?? body)
      : null;

  return {
    url: meta.url,
    canonicalUrl: meta.canonicalUrl,
    siteKind: meta.siteKind,
    siteName: meta.siteName,
    author: meta.author,
    title: resolvedTitle,
    targetTitle,
    existingPageFound,
    plannedAction,
    note: rawNote,
    summary: summaryText,
    excerpt: rawExcerpt,
    tags,
    autoLinkEnabled,
    inlineLinkCandidates: candidateLinks,
    appliedInlineLinks: appliedLinks,
    relatedCandidates: relatedRes.candidates,
    selectedRelatedPages,
    body,
    appendBodyPreview,
    dlpWarning,
    warnings,
    writeEnabled: deps.env.ENABLE_WRITE === "true" && writeEnabledRuntime,
  };
}

export async function saveClip(
  input: ClipSaveRequest,
  deps: ClipperServiceDeps,
): Promise<ClipSaveResponse> {
  if (deps.env.ENABLE_WRITE !== "true") {
    throw new WriteGuardError(
      "WRITE_DISABLED",
      "Write operations are disabled (ENABLE_WRITE is not true).",
      503,
    );
  }

  const repo = deps.repo ?? new GatewayRepository(deps.env.DB);
  const cosense = deps.cosense ?? buildCosenseClient(deps.env);
  const guard = new WriteGuard(repo);
  const mode = input.mode === "append" ? "append" : "auto";

  let finalTitle: string;
  let finalBody: string;
  let appliedInlineLinks: string[] | undefined;
  let relatedPages: string[] | undefined;
  let warnings: string[] | undefined;

  if (typeof input.body === "string" && input.body.trim().length > 0) {
    // Save user-reviewed body from the Web UI
    const rawTarget =
      mode === "append" && input.targetTitle?.trim()
        ? input.targetTitle.trim()
        : input.title?.trim();
    if (!rawTarget) {
      throw new WriteGuardError("INVALID_TITLE", "Page title is required.", 400);
    }
    finalTitle = validateTitle(rawTarget);
    finalBody = input.body.trim();
  } else {
    // One-tap direct save (iOS Shortcut / API)
    const preview = await generateClipPreview(input, { ...deps, repo, cosense });
    finalTitle = validateTitle(preview.targetTitle);
    finalBody = preview.body;
    appliedInlineLinks = preview.appliedInlineLinks;
    relatedPages = preview.selectedRelatedPages;
    warnings = preview.warnings;
  }

  const actor = {
    actorId: "clipper",
    clientId: "web-clipper",
    authMethod: "clipper_token" as const,
  };
  const limits = {
    maxDailyGlobal: Math.max(1, Number(deps.env.MAX_DAILY_WRITES || 30)),
    maxDailyVm: Math.max(1, Number(deps.env.MAX_DAILY_VM_WRITES || 5)),
    isPublicProject: deps.env.COSENSE_READ_MODE === "public",
  };

  const executeAppend = async (
    action: "appended_existing" | "appended_target",
    idempotencyKey?: string,
  ): Promise<ClipSaveResponse> => {
    const appendText = formatAppendWithSeparator(finalBody, !input.supplementOnly);
    const reservation = await guard.reserveWrite({
      actor,
      operation: "append_to_note",
      title: finalTitle,
      rawContent: appendText,
      explicitIdempotencyKey: idempotencyKey,
      limits,
      cosense,
    });

    if (reservation.kind === "deduped") {
      const resp = reservation.response;
      return {
        status: "deduped",
        action,
        title: String(resp.title ?? finalTitle),
        url: String(resp.url ?? cosense.pageUrl(finalTitle)),
        commitId: (resp.commitId as string | null | undefined) ?? null,
        written: false,
        appliedInlineLinks,
        relatedPages,
        warnings,
      };
    }

    try {
      const appended = await appendCosenseLines(cosense, {
        title: finalTitle,
        text: appendText,
        plannedLineIds: reservation.plannedLineIds,
        checkTailDedupe: true,
      });
      const output: ClipSaveResponse = {
        status: appended.status,
        action,
        title: appended.title,
        url: appended.url,
        commitId: appended.commitId ?? null,
        written: appended.written,
        appliedInlineLinks,
        relatedPages,
        warnings,
        dailyWritesRemaining: appended.written
          ? reservation.dailyWritesRemaining
          : reservation.dailyWritesRemaining + 1,
      };
      await guard.finalizeSuccess({
        reservation,
        actor,
        actualTitle: appended.title,
        pageId: appended.pageId,
        commitId: appended.commitId ?? null,
        response: output as unknown as Record<string, unknown>,
        written: appended.written,
      });
      if (appended.written) {
        await enqueuePostWriteIndex(deps.env, repo, {
          pageId: appended.pageId,
          title: appended.title,
          commitId: appended.commitId ?? null,
        });
      }
      logInfo("clipper_page_appended", { title: appended.title, action, written: appended.written });
      return output;
    } catch (err) {
      await guard.finalizeFailure({ reservation, actor, error: err }).catch(() => {});
      throw err;
    }
  };

  if (mode === "append") {
    return executeAppend("appended_target", input.idempotencyKey);
  }

  // mode === "auto": create new page, or if same title already exists, append below a separator
  const existingPage = await cosense.getPage(finalTitle);
  if (existingPage) {
    return executeAppend("appended_existing", input.idempotencyKey);
  }

  const reservation = await guard.reserveWrite({
    actor,
    operation: "create_note",
    title: finalTitle,
    rawContent: finalBody,
    explicitIdempotencyKey: input.idempotencyKey,
    limits,
    cosense,
  });

  if (reservation.kind === "deduped") {
    const resp = reservation.response;
    return {
      status: "deduped",
      action: "created",
      title: String(resp.title ?? finalTitle),
      url: String(resp.url ?? cosense.pageUrl(finalTitle)),
      commitId: (resp.commitId as string | null | undefined) ?? null,
      written: false,
      appliedInlineLinks,
      relatedPages,
      warnings,
    };
  }

  try {
    const created = await createCosensePage(cosense, {
      title: finalTitle,
      body: finalBody,
      plannedLineIds: reservation.plannedLineIds,
    });
    const output: ClipSaveResponse = {
      status: "created",
      action: "created",
      title: created.actualTitle,
      url: created.url,
      commitId: created.commitId,
      written: true,
      appliedInlineLinks,
      relatedPages,
      warnings,
      dailyWritesRemaining: reservation.dailyWritesRemaining,
    };
    await guard.finalizeSuccess({
      reservation,
      actor,
      actualTitle: created.actualTitle,
      pageId: created.pageId,
      commitId: created.commitId,
      response: output as unknown as Record<string, unknown>,
      written: true,
    });
    await enqueuePostWriteIndex(deps.env, repo, {
      pageId: created.pageId,
      title: created.actualTitle,
      commitId: created.commitId,
    });
    logInfo("clipper_page_created", { title: created.actualTitle });
    return output;
  } catch (err) {
    await guard.finalizeFailure({ reservation, actor, error: err }).catch(() => {});
    // Handle race where page was created between getPage and createCosensePage
    if (err instanceof CosenseApiError && err.code === "ALREADY_EXISTS") {
      const fallbackKey = input.idempotencyKey ? `${input.idempotencyKey}:append` : undefined;
      return executeAppend("appended_existing", fallbackKey);
    }
    throw err;
  }
}
