export type CosenseReadMode = "public" | "service_account" | "pat";

export interface CosensePageSummary {
  id: string;
  title: string;
  updated: number;
  created: number;
  views?: number;
  linked?: number;
  pin?: number;
  descriptions?: string[];
}

export interface CosenseListPagesResponse {
  projectName: string;
  count: number;
  skip: number;
  limit: number;
  pages: CosensePageSummary[];
}

export interface CosenseLine {
  id?: string;
  text: string;
  created?: number;
  updated?: number;
}

export interface CosensePageV2 {
  id?: string;
  title: string;
  persistent: boolean;
  commitId?: string;
  updated?: number;
  created?: number;
  pin?: number;
  lines: CosenseLine[];
  descriptions?: string[];
}

export interface CosensePersistentPage extends CosensePageV2 {
  id: string;
  persistent: true;
  updated: number;
}

export interface CosenseRelatedLink {
  id?: string;
  title: string;
  descriptions?: string[];
  linked?: number;
}

export interface CosenseLinks1HopResponse {
  links1hop?: CosenseRelatedLink[];
}

export interface CosenseLinks2HopResponse {
  links2hop?: CosenseRelatedLink[];
}

export interface CosenseSearchHit {
  id: string;
  title: string;
  lines: string[];
  words: string[];
  updated?: number;
}

export interface CosenseSearchResponse {
  projectName: string;
  searchQuery: string;
  count: number;
  pages: CosenseSearchHit[];
}

export interface CosenseRawInsertChange {
  _insert: string;
  lines: { id: string; text: string };
}

export interface CosensePreviewEditResponse {
  previewId: string;
  expireAt: string;
  pagePreview: {
    title?: string;
    persistent?: boolean;
    commitId?: string;
    lines?: Array<{ id: string; text: string }>;
  } | null;
  changedLinks?: string[];
}

export interface CosenseSubmitEditResponse {
  commitId: string;
  page: { title?: string } | null;
  titleChanged?: { from?: string; to?: string };
}

export class SubrequestBudget {
  private used = 0;
  readonly maxAttempts: number;
  readonly reserveMargin: number;

  constructor(maxAttempts = 45, reserveMargin = 10) {
    this.maxAttempts = maxAttempts;
    this.reserveMargin = reserveMargin;
  }

  consume(label = "fetch"): void {
    if (this.used >= this.maxAttempts) {
      throw new BudgetExhaustedError(
        `Subrequest budget exhausted (${this.used}/${this.maxAttempts}) before ${label}`,
      );
    }
    this.used += 1;
  }

  get consumed(): number {
    return this.used;
  }

  get remaining(): number {
    return Math.max(0, this.maxAttempts - this.used);
  }

  hasHeadroom(needed = this.reserveMargin): boolean {
    return this.remaining >= needed;
  }
}

export class BudgetExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}

export class CosenseApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    code: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CosenseApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
