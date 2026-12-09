import { randomHex } from "@cosense-mcp/shared";
import type { CosenseClient } from "./client.ts";
import { normalizeLineEndings, validateTitle } from "./encode.ts";
import { CosenseApiError, type CosenseRawInsertChange } from "./types.ts";

const MAX_NOT_FAST_FORWARD_RETRIES = 2;

export function generatePlannedLineIds(lineCount: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < lineCount; i++) {
    ids.push(randomHex(12));
  }
  return ids;
}

export function buildInsertChanges(
  lines: string[],
  plannedLineIds: string[],
): CosenseRawInsertChange[] {
  if (lines.length !== plannedLineIds.length) {
    throw new Error("plannedLineIds length must match lines length");
  }
  return lines.map((text, idx) => ({
    _insert: "_end",
    lines: {
      id: plannedLineIds[idx]!,
      text,
    },
  }));
}

export interface CreatePageResult {
  status: "created";
  requestedTitle: string;
  actualTitle: string;
  titleRenamed: boolean;
  pageId: string | null;
  commitId: string;
  url: string;
  lineCount: number;
}

export interface AppendLinesResult {
  status: "appended" | "already_present";
  written: boolean;
  title: string;
  pageId: string;
  commitId?: string;
  url: string;
  linesAdded: number;
}

function isDuplicateTailMatch(existingLines: string[], appendLines: string[]): boolean {
  const trimmedAppend = appendLines.map((l) => l.trimEnd());
  while (trimmedAppend.length > 0 && trimmedAppend[trimmedAppend.length - 1] === "") {
    trimmedAppend.pop();
  }
  if (trimmedAppend.length === 0) return false;

  const trimmedExisting = existingLines.map((l) => l.trimEnd());
  while (trimmedExisting.length > 0 && trimmedExisting[trimmedExisting.length - 1] === "") {
    trimmedExisting.pop();
  }

  if (trimmedExisting.length < trimmedAppend.length) return false;
  const start = trimmedExisting.length - trimmedAppend.length;
  for (let i = 0; i < trimmedAppend.length; i++) {
    if (trimmedExisting[start + i] !== trimmedAppend[i]) {
      return false;
    }
  }
  return true;
}

export async function createCosensePage(
  client: CosenseClient,
  params: {
    title: string;
    body: string;
    plannedLineIds: string[];
  },
): Promise<CreatePageResult> {
  const title = validateTitle(params.title);
  const normalizedBody = normalizeLineEndings(params.body);

  const existing = await client.getPage(title);
  if (existing) {
    throw new CosenseApiError(
      `Page "${title}" already exists. Use append_to_note instead of overwriting.`,
      409,
      "ALREADY_EXISTS",
    );
  }

  const allLines = [title, ...normalizedBody.split("\n")];
  const changes = buildInsertChanges(allLines, params.plannedLineIds);
  const preview = await client.previewEdit({ changes });
  const submitted = await client.submitEdit(preview.previewId);

  const actualTitle = submitted.page?.title ?? title;
  const fetchedAfter = await client.getPage(actualTitle).catch(() => null);

  return {
    status: "created",
    requestedTitle: title,
    actualTitle,
    titleRenamed: actualTitle !== title,
    pageId: fetchedAfter?.id ?? null,
    commitId: submitted.commitId,
    url: client.pageUrl(actualTitle),
    lineCount: allLines.length,
  };
}

export async function appendCosenseLines(
  client: CosenseClient,
  params: {
    title: string;
    text: string;
    plannedLineIds: string[];
    checkTailDedupe: boolean;
  },
): Promise<AppendLinesResult> {
  const title = validateTitle(params.title);
  const normalizedText = normalizeLineEndings(params.text);
  const appendLines = normalizedText.split("\n");

  const initialPage = await client.getPage(title);
  if (!initialPage) {
    throw new CosenseApiError(
      `Page "${title}" does not exist. Use create_note to create a new page.`,
      404,
      "NOT_FOUND",
    );
  }

  const lockedPageId = initialPage.id;
  let currentPage = initialPage;

  for (let attempt = 0; attempt <= MAX_NOT_FAST_FORWARD_RETRIES; attempt++) {
    if (
      params.checkTailDedupe &&
      isDuplicateTailMatch(
        currentPage.lines.map((l) => l.text),
        appendLines,
      )
    ) {
      return {
        status: "already_present",
        written: false,
        title: currentPage.title,
        pageId: lockedPageId,
        url: client.pageUrl(currentPage.title),
        linesAdded: 0,
      };
    }

    const changes = buildInsertChanges(appendLines, params.plannedLineIds);
    try {
      const preview = await client.previewEdit({ pageId: lockedPageId, changes });
      const submitted = await client.submitEdit(preview.previewId);
      const actualTitle = submitted.page?.title ?? currentPage.title;
      return {
        status: "appended",
        written: true,
        title: actualTitle,
        pageId: lockedPageId,
        commitId: submitted.commitId,
        url: client.pageUrl(actualTitle),
        linesAdded: appendLines.length,
      };
    } catch (err) {
      if (
        err instanceof CosenseApiError &&
        err.status === 409 &&
        err.code === "NotFastForward" &&
        attempt < MAX_NOT_FAST_FORWARD_RETRIES
      ) {
        const refreshed = await client.getPage(currentPage.title);
        if (!refreshed || refreshed.id !== lockedPageId) {
          throw new CosenseApiError(
            "Target page changed identity or was deleted during concurrent edit",
            409,
            "PAGE_DELETED",
          );
        }
        currentPage = refreshed;
        continue;
      }
      throw err;
    }
  }

  throw new CosenseApiError("Append edit failed after NotFastForward retries", 409, "NotFastForward");
}
