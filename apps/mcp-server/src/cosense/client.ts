import { buildPageUrl, encodePathSegment, encodeTitleForUrl, validateTitle } from "./encode.ts";
import {
  CosenseApiError,
  SubrequestBudget,
  type CosenseLinks1HopResponse,
  type CosenseLinks2HopResponse,
  type CosenseListPagesResponse,
  type CosensePageV2,
  type CosensePersistentPage,
  type CosensePreviewEditResponse,
  type CosenseRawInsertChange,
  type CosenseReadMode,
  type CosenseSearchResponse,
  type CosenseSubmitEditResponse,
} from "./types.ts";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_GET_STATUSES = new Set([429, 502, 503, 504]);
const MAX_REDIRECTS = 5;
const MAX_GET_RETRIES = 2;
const REQUEST_TIMEOUT_MS = 10_000;

export interface CosenseClientConfig {
  origin: string;
  project: string;
  readMode: CosenseReadMode;
  pat?: string;
  serviceAccountKey?: string;
  budget?: SubrequestBudget;
  fetcher?: typeof fetch;
}

type PathKind = "list" | "page_v2" | "links1hop" | "links2hop" | "search" | "edit";

function matchesSamePathKind(pathname: string, project: string, kind: PathKind): boolean {
  const encProject = encodePathSegment(project);
  const v1Prefix = `/api/pages/${encProject}/`;
  const v2Prefix = `/api/pages/v2/${encProject}/`;

  switch (kind) {
    case "list":
      return pathname === `/api/pages/${encProject}` || pathname === v1Prefix;
    case "search":
      return pathname === `/api/pages/${encProject}/search/query`;
    case "links1hop":
      return pathname.startsWith(v2Prefix) && pathname.endsWith("/links1hop");
    case "links2hop":
      return pathname.startsWith(v2Prefix) && pathname.endsWith("/links2hop");
    case "page_v2":
      return (
        pathname.startsWith(v2Prefix) &&
        !pathname.endsWith("/links1hop") &&
        !pathname.endsWith("/links2hop") &&
        !pathname.includes("/page-edit-for-ai/")
      );
    case "edit":
      return pathname.startsWith(`${v2Prefix}page-edit-for-ai/`);
  }
}

function parseRetryAfterMs(headerVal: string | null, attempt: number): number {
  if (headerVal) {
    const secs = Number(headerVal);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(secs * 1000, 2000);
    }
  }
  return Math.min(300 * 2 ** attempt, 2000);
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class CosenseClient {
  readonly origin: string;
  readonly project: string;
  readonly readMode: CosenseReadMode;
  private readonly pat?: string;
  private readonly serviceAccountKey?: string;
  readonly budget: SubrequestBudget;
  private readonly fetcher: typeof fetch;

  constructor(config: CosenseClientConfig) {
    this.origin = config.origin.replace(/\/+$/, "");
    this.project = config.project;
    this.readMode = config.readMode;
    this.pat = config.pat;
    this.serviceAccountKey = config.serviceAccountKey;
    this.budget = config.budget ?? new SubrequestBudget();
    this.fetcher = config.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  }

  pageUrl(title: string): string {
    return buildPageUrl(this.origin, this.project, title);
  }

  private buildHeaders(auth: "read" | "write", hasJsonBody: boolean): Headers {
    const headers = new Headers();
    headers.set("Accept", "application/json");
    if (hasJsonBody) {
      headers.set("Content-Type", "application/json");
    }

    if (auth === "write") {
      if (!this.pat || this.pat.trim().length === 0) {
        throw new CosenseApiError("COSENSE_PAT is not configured for write operations", 503, "PAT_NOT_CONFIGURED");
      }
      headers.set("x-personal-access-token", this.pat);
      return headers;
    }

    if (this.readMode === "service_account") {
      if (!this.serviceAccountKey || this.serviceAccountKey.trim().length === 0) {
        throw new CosenseApiError(
          "COSENSE_SERVICE_ACCOUNT_KEY is required when COSENSE_READ_MODE=service_account",
          503,
          "SERVICE_ACCOUNT_NOT_CONFIGURED",
        );
      }
      headers.set("x-service-account-access-key", this.serviceAccountKey);
    } else if (this.readMode === "pat") {
      if (!this.pat || this.pat.trim().length === 0) {
        throw new CosenseApiError(
          "COSENSE_PAT is required when COSENSE_READ_MODE=pat",
          503,
          "PAT_NOT_CONFIGURED",
        );
      }
      headers.set("x-personal-access-token", this.pat);
    }

    return headers;
  }

  private async requestJson<T>(params: {
    path: string;
    method: "GET" | "POST";
    auth: "read" | "write";
    pathKind: PathKind;
    body?: unknown;
    allowNotFound?: boolean;
  }): Promise<{ status: number; data: T | null }> {
    const expectedOrigin = new URL(this.origin).origin;
    const headers = this.buildHeaders(params.auth, params.body !== undefined);
    const serializedBody = params.body !== undefined ? JSON.stringify(params.body) : undefined;
    const maxAttempts = params.method === "GET" ? MAX_GET_RETRIES + 1 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let currentUrl = `${this.origin}${params.path}`;

      for (let redirects = 0; ; redirects++) {
        this.budget.consume(`${params.method} ${params.pathKind}`);
        const fetcher = this.fetcher;
        const res = await fetcher(currentUrl, {
          method: params.method,
          headers,
          body: serializedBody,
          redirect: "manual",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (REDIRECT_STATUSES.has(res.status)) {
          const location = res.headers.get("Location");
          await res.body?.cancel().catch(() => {});

          if (params.method !== "GET") {
            throw new CosenseApiError(
              `Unexpected redirect (${res.status}) on ${params.method} request`,
              502,
              "REDIRECT_DISALLOWED",
            );
          }
          if (!location) {
            throw new CosenseApiError(
              `Redirect (${res.status}) missing Location header`,
              502,
              "INVALID_REDIRECT",
            );
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            throw new CosenseApiError("Invalid redirect Location URL", 502, "INVALID_REDIRECT");
          }
          if (nextUrl.origin !== expectedOrigin) {
            throw new CosenseApiError(
              "Cross-origin redirect blocked by policy",
              502,
              "CROSS_ORIGIN_REDIRECT",
            );
          }
          if (!matchesSamePathKind(nextUrl.pathname, this.project, params.pathKind)) {
            throw new CosenseApiError(
              "Cross-project or mismatched path redirect blocked by policy",
              502,
              "CROSS_PROJECT_REDIRECT",
            );
          }
          if (redirects >= MAX_REDIRECTS) {
            throw new CosenseApiError("Too many redirects from Cosense API", 502, "TOO_MANY_REDIRECTS");
          }
          currentUrl = nextUrl.href;
          continue;
        }

        if (params.method === "GET" && RETRYABLE_GET_STATUSES.has(res.status) && attempt + 1 < maxAttempts) {
          const delayMs = parseRetryAfterMs(res.headers.get("Retry-After"), attempt);
          await res.body?.cancel().catch(() => {});
          await sleep(delayMs);
          break;
        }

        if (res.status === 404 && params.allowNotFound) {
          await res.body?.cancel().catch(() => {});
          return { status: 404, data: null };
        }

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          let parsedErr: Record<string, unknown> | undefined;
          try {
            parsedErr = JSON.parse(text) as Record<string, unknown>;
          } catch {
            parsedErr = undefined;
          }
          const code =
            typeof parsedErr?.error === "string"
              ? parsedErr.error
              : `HTTP_${res.status}`;
          throw new CosenseApiError(
            `Cosense API request failed (${res.status} ${code})`,
            res.status,
            code,
            parsedErr,
          );
        }

        const data = (await res.json()) as T;
        return { status: res.status, data };
      }
    }

    throw new CosenseApiError("Cosense API request exhausted retries", 502, "RETRIES_EXHAUSTED");
  }

  async listPages(params?: {
    limit?: number;
    skip?: number;
    sort?: "updated" | "created" | "accessed" | "linked" | "views" | "title";
  }): Promise<CosenseListPagesResponse> {
    const limit = Math.min(Math.max(Math.floor(params?.limit ?? 200), 1), 1000);
    const skip = Math.max(Math.floor(params?.skip ?? 0), 0);
    const sort = params?.sort ?? "updated";
    const qs = new URLSearchParams({
      limit: String(limit),
      skip: String(skip),
      sort,
    });
    const { data } = await this.requestJson<CosenseListPagesResponse>({
      path: `/api/pages/${encodePathSegment(this.project)}/?${qs.toString()}`,
      method: "GET",
      auth: "read",
      pathKind: "list",
    });
    return data!;
  }

  /**
   * Fetches a page via v2 API. Returns null when the page does not exist (HTTP 404 or persistent=false template).
   */
  async getPage(rawTitle: string): Promise<CosensePersistentPage | null> {
    const title = validateTitle(rawTitle);
    const encodedTitle = encodeTitleForUrl(title);
    const { data } = await this.requestJson<CosensePageV2>({
      path: `/api/pages/v2/${encodePathSegment(this.project)}/${encodedTitle}`,
      method: "GET",
      auth: "read",
      pathKind: "page_v2",
      allowNotFound: true,
    });

    if (!data || data.persistent !== true || !data.id) {
      return null;
    }

    return {
      ...data,
      id: data.id,
      persistent: true,
      updated: typeof data.updated === "number" ? data.updated : 0,
      lines: Array.isArray(data.lines) ? data.lines : [],
    };
  }

  async getLinks1Hop(rawTitle: string): Promise<CosenseLinks1HopResponse> {
    const title = validateTitle(rawTitle);
    const encodedTitle = encodeTitleForUrl(title);
    const { data } = await this.requestJson<CosenseLinks1HopResponse>({
      path: `/api/pages/v2/${encodePathSegment(this.project)}/${encodedTitle}/links1hop`,
      method: "GET",
      auth: "read",
      pathKind: "links1hop",
      allowNotFound: true,
    });
    return data ?? { links1hop: [] };
  }

  async getLinks2Hop(rawTitle: string): Promise<CosenseLinks2HopResponse> {
    const title = validateTitle(rawTitle);
    const encodedTitle = encodeTitleForUrl(title);
    const { data } = await this.requestJson<CosenseLinks2HopResponse>({
      path: `/api/pages/v2/${encodePathSegment(this.project)}/${encodedTitle}/links2hop`,
      method: "GET",
      auth: "read",
      pathKind: "links2hop",
      allowNotFound: true,
    });
    return data ?? { links2hop: [] };
  }

  async searchKeyword(query: string, options?: { or?: boolean; sort?: "pageRank" | "updated" }): Promise<CosenseSearchResponse> {
    const qs = new URLSearchParams({ q: query });
    if (options?.or) qs.set("op", "or");
    if (options?.sort) qs.set("sort", options.sort);
    const { data } = await this.requestJson<CosenseSearchResponse>({
      path: `/api/pages/${encodePathSegment(this.project)}/search/query?${qs.toString()}`,
      method: "GET",
      auth: "read",
      pathKind: "search",
    });
    return data!;
  }

  async previewEdit(params: {
    pageId?: string;
    changes: CosenseRawInsertChange[];
  }): Promise<CosensePreviewEditResponse> {
    const body = params.pageId
      ? { pageId: params.pageId, changes: params.changes }
      : { changes: params.changes };

    const byteLength = new TextEncoder().encode(JSON.stringify(body)).byteLength;
    if (byteLength > 90 * 1024) {
      throw new CosenseApiError(
        `Edit payload (${byteLength} bytes) exceeds 90 KB safety limit; split into smaller writes.`,
        413,
        "PAYLOAD_TOO_LARGE",
      );
    }

    try {
      const { data } = await this.requestJson<CosensePreviewEditResponse>({
        path: `/api/pages/v2/${encodePathSegment(this.project)}/page-edit-for-ai/preview`,
        method: "POST",
        auth: "write",
        pathKind: "edit",
        body,
      });
      return data!;
    } catch (err) {
      if (err instanceof CosenseApiError && err.status === 422) {
        throw new CosenseApiError("Cosense rejected edit operations (HTTP 422)", 422, "INVALID_EDIT_OPS", err.details);
      }
      throw err;
    }
  }

  async submitEdit(previewId: string): Promise<CosenseSubmitEditResponse> {
    try {
      const { data } = await this.requestJson<CosenseSubmitEditResponse>({
        path: `/api/pages/v2/${encodePathSegment(this.project)}/page-edit-for-ai/submit`,
        method: "POST",
        auth: "write",
        pathKind: "edit",
        body: { previewId },
      });
      return data!;
    } catch (err) {
      if (err instanceof CosenseApiError) {
        if (err.status === 404) {
          throw new CosenseApiError(
            "Edit preview expired or was already consumed (submit HTTP 404)",
            404,
            "PREVIEW_EXPIRED",
            err.details,
          );
        }
        if (err.status === 409 && err.code === "NotFastForward") {
          const latest = err.details?.latest;
          if (latest === null) {
            throw new CosenseApiError(
              "Target page was deleted before edit could be committed",
              409,
              "PAGE_DELETED",
              err.details,
            );
          }
        }
      }
      throw err;
    }
  }
}
