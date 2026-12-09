import { logWarn, sha256Hex, type AuthMethod } from "@cosense-mcp/shared";
import type { CosenseClient } from "../cosense/client.ts";
import { normalizeLineEndings } from "../cosense/encode.ts";
import { generatePlannedLineIds } from "../cosense/edit.ts";
import { CosenseApiError } from "../cosense/types.ts";
import { scanPublicWritePayload } from "./dlp.ts";
import {
  GatewayRepository,
  getUtcDateString,
  type WriteIdempotencyRow,
} from "./repository.ts";

export interface WriteActor {
  actorId: string;
  clientId: string;
  authMethod: AuthMethod;
}

export interface WriteGuardLimits {
  maxDailyGlobal: number;
  maxDailyVm: number;
  isPublicProject: boolean;
}

export interface WriteReservationSuccess {
  kind: "reserved";
  requestId: string;
  idempotencyKey: string;
  requestHash: string;
  contentSha256: string;
  plannedLineIds: string[];
  utcDate: string;
  dailyWritesRemaining: number;
  usedAutoKey: boolean;
}

export interface WriteReservationDeduped {
  kind: "deduped";
  response: Record<string, unknown>;
}

export type WriteReservationResult = WriteReservationSuccess | WriteReservationDeduped;

export class WriteGuardError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "WriteGuardError";
    this.code = code;
    this.status = status;
  }
}

export class WriteGuard {
  private readonly repo: GatewayRepository;

  constructor(repo: GatewayRepository) {
    this.repo = repo;
  }

  /**
   * Executes full pre-flight checks and atomic D1 reservation before contacting Cosense:
   * 1. Runtime kill-switch (`runtime_config.write_enabled`).
   * 2. Public-project DLP heuristic scan.
   * 3. Idempotency check + pending recovery via planned line ID verification.
   * 4. Atomic daily quota reservation + pending idempotency insert + pending audit log insert (fail-closed).
   */
  async reserveWrite(params: {
    actor: WriteActor;
    operation: "create_note" | "append_to_note";
    title: string;
    rawContent: string;
    explicitIdempotencyKey?: string;
    limits: WriteGuardLimits;
    cosense: CosenseClient;
    nowSec?: number;
  }): Promise<WriteReservationResult> {
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    const requestId = crypto.randomUUID();
    const normalizedContent = normalizeLineEndings(params.rawContent);
    const lines =
      params.operation === "create_note"
        ? [params.title, ...normalizedContent.split("\n")]
        : normalizedContent.split("\n");
    const contentSha256 = await sha256Hex(normalizedContent);
    const requestHash = await sha256Hex(`${params.operation}\0${params.title}\0${normalizedContent}`);

    const usedAutoKey = !params.explicitIdempotencyKey;
    const idempotencyKey =
      params.explicitIdempotencyKey ??
      `auto:${(await sha256Hex(`${params.actor.actorId}\0${requestHash}`)).slice(0, 40)}`;
    const idempotencyTtlSec = usedAutoKey ? 10 * 60 : 24 * 60 * 60;

    // 1. Runtime kill-switch
    const runtimeEnabled = await this.repo.isWriteEnabled();
    if (!runtimeEnabled) {
      await this.recordRejectedAudit({
        requestId,
        nowSec,
        actor: params.actor,
        operation: params.operation,
        idempotencyKey,
        title: params.title,
        contentSha256,
        lineCount: lines.length,
        charCount: normalizedContent.length,
        errorCode: "WRITE_DISABLED",
      });
      throw new WriteGuardError(
        "WRITE_DISABLED",
        "Write operations are currently disabled by administrator kill-switch.",
        503,
      );
    }

    // 2. DLP heuristic for public projects
    if (params.limits.isPublicProject) {
      const violation = scanPublicWritePayload(params.title, normalizedContent);
      if (violation) {
        await this.recordRejectedAudit({
          requestId,
          nowSec,
          actor: params.actor,
          operation: params.operation,
          idempotencyKey,
          title: params.title,
          contentSha256,
          lineCount: lines.length,
          charCount: normalizedContent.length,
          errorCode: `DLP_${violation.rule.toUpperCase()}`,
        });
        logWarn("write_rejected_dlp", {
          requestId,
          rule: violation.rule,
          operation: params.operation,
        });
        throw new WriteGuardError(
          "DLP_REJECTED",
          `Blocked by public-project DLP policy (${violation.rule}): ${violation.reason}`,
          400,
        );
      }
    }

    // 3. Existing idempotency check
    const existing = await this.repo.db
      .prepare(
        `SELECT * FROM write_idempotency
         WHERE actor_id = ? AND idempotency_key = ? AND expires_at >= ?`,
      )
      .bind(params.actor.actorId, idempotencyKey, nowSec)
      .first<WriteIdempotencyRow>();

    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new WriteGuardError(
          "IDEMPOTENCY_KEY_REUSED",
          "The supplied idempotencyKey was already used with a different payload.",
          409,
        );
      }

      if (existing.status === "done" && existing.response_json) {
        const saved = JSON.parse(existing.response_json) as Record<string, unknown>;
        return {
          kind: "deduped",
          response: { ...saved, status: "deduped" },
        };
      }

      if (existing.status === "pending") {
        const recovered = await this.tryRecoverPendingWrite({
          existing,
          cosense: params.cosense,
          operation: params.operation,
          title: params.title,
          nowSec,
        });
        if (recovered) {
          return { kind: "deduped", response: recovered };
        }
        // Still in-flight or unverified; hold retries to prevent duplicate write
        throw new WriteGuardError(
          "WRITE_IN_FLIGHT_OR_UNKNOWN",
          "A previous write with this idempotencyKey is in-flight or its commit status could not be confirmed yet. Check the page before retrying.",
          409,
        );
      }
      // status === 'failed': allow fresh retry by overwriting expired/failed row below
    }

    // 4. Atomic daily quota + pending idempotency + pending audit log (fail-closed)
    const utcDate = getUtcDateString(nowSec * 1000);
    const plannedLineIds = generatePlannedLineIds(lines.length);
    const isVm = params.actor.authMethod === "vm_token";
    const actorScopeKey = `actor:${params.actor.actorId}`;

    // Reserve global quota atomically
    const globalRes = await this.repo.db
      .prepare(
        `INSERT INTO daily_write_counts (utc_date, scope_key, count, updated_at)
         VALUES (?, 'global', 1, ?)
         ON CONFLICT(utc_date, scope_key) DO UPDATE SET
           count = count + 1,
           updated_at = excluded.updated_at
         WHERE count < ?
         RETURNING count`,
      )
      .bind(utcDate, nowSec, params.limits.maxDailyGlobal)
      .first<{ count: number }>();

    if (!globalRes) {
      await this.recordRejectedAudit({
        requestId,
        nowSec,
        actor: params.actor,
        operation: params.operation,
        idempotencyKey,
        title: params.title,
        contentSha256,
        lineCount: lines.length,
        charCount: normalizedContent.length,
        errorCode: "DAILY_GLOBAL_LIMIT_EXCEEDED",
      });
      throw new WriteGuardError(
        "DAILY_LIMIT_EXCEEDED",
        `Daily global write limit (${params.limits.maxDailyGlobal}/day UTC) has been reached.`,
        429,
      );
    }

    if (isVm) {
      const vmRes = await this.repo.db
        .prepare(
          `INSERT INTO daily_write_counts (utc_date, scope_key, count, updated_at)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(utc_date, scope_key) DO UPDATE SET
             count = count + 1,
             updated_at = excluded.updated_at
           WHERE count < ?
           RETURNING count`,
        )
        .bind(utcDate, actorScopeKey, nowSec, params.limits.maxDailyVm)
        .first<{ count: number }>();

      if (!vmRes) {
        // Refund global slot
        await this.refundQuota(utcDate, false, actorScopeKey, nowSec);
        await this.recordRejectedAudit({
          requestId,
          nowSec,
          actor: params.actor,
          operation: params.operation,
          idempotencyKey,
          title: params.title,
          contentSha256,
          lineCount: lines.length,
          charCount: normalizedContent.length,
          errorCode: "DAILY_VM_LIMIT_EXCEEDED",
        });
        throw new WriteGuardError(
          "DAILY_VM_LIMIT_EXCEEDED",
          `Daily VM write limit (${params.limits.maxDailyVm}/day UTC) has been reached.`,
          429,
        );
      }
    }

    try {
      const batchResults = await this.repo.db.batch([
        this.repo.db
          .prepare(
            `INSERT INTO write_idempotency (
               actor_id, idempotency_key, operation, title, request_hash,
               status, planned_line_ids_json, response_json, created_at, updated_at, expires_at
             )
             VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, ?, ?, ?)
             ON CONFLICT(actor_id, idempotency_key) DO UPDATE SET
               operation = excluded.operation,
               title = excluded.title,
               request_hash = excluded.request_hash,
               status = 'pending',
               planned_line_ids_json = excluded.planned_line_ids_json,
               response_json = NULL,
               updated_at = excluded.updated_at,
               expires_at = excluded.expires_at
             WHERE write_idempotency.status = 'failed' OR write_idempotency.expires_at < ?`,
          )
          .bind(
            params.actor.actorId,
            idempotencyKey,
            params.operation,
            params.title,
            requestHash,
            JSON.stringify(plannedLineIds),
            nowSec,
            nowSec,
            nowSec + idempotencyTtlSec,
            nowSec,
          ),
        this.repo.db
          .prepare(
            `INSERT INTO write_audit_log (
               request_id, created_at, updated_at, actor_id, client_id, auth_method,
               operation, idempotency_key, requested_title, content_sha256,
               line_count, char_count, status
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          )
          .bind(
            requestId,
            nowSec,
            nowSec,
            params.actor.actorId,
            params.actor.clientId,
            params.actor.authMethod,
            params.operation,
            idempotencyKey,
            params.title,
            contentSha256,
            lines.length,
            normalizedContent.length,
          ),
      ]);
      const idempotencyChanges = batchResults[0]?.meta?.changes ?? 0;
      if (idempotencyChanges !== 1) {
        await this.refundQuota(utcDate, isVm, actorScopeKey, nowSec).catch(() => {});
        throw new WriteGuardError(
          "WRITE_IN_FLIGHT_OR_UNKNOWN",
          "Concurrent write detected with the same idempotencyKey.",
          409,
        );
      }
    } catch (err) {
      if (err instanceof WriteGuardError) throw err;
      await this.refundQuota(utcDate, isVm, actorScopeKey, nowSec).catch(() => {});
      throw new WriteGuardError(
        "AUDIT_RESERVATION_FAILED",
        `Failed to reserve audit/idempotency record (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        503,
      );
    }

    return {
      kind: "reserved",
      requestId,
      idempotencyKey,
      requestHash,
      contentSha256,
      plannedLineIds,
      utcDate,
      dailyWritesRemaining: Math.max(0, params.limits.maxDailyGlobal - globalRes.count),
      usedAutoKey,
    };
  }

  private async tryRecoverPendingWrite(params: {
    existing: WriteIdempotencyRow;
    cosense: CosenseClient;
    operation: "create_note" | "append_to_note";
    title: string;
    nowSec: number;
  }): Promise<Record<string, unknown> | null> {
    const plannedIds: string[] = params.existing.planned_line_ids_json
      ? (JSON.parse(params.existing.planned_line_ids_json) as string[])
      : [];
    if (plannedIds.length === 0) return null;

    const page = await params.cosense.getPage(params.title).catch(() => null);
    if (!page) return null;

    const pageLineIds = new Set(page.lines.map((l) => l.id).filter(Boolean));
    const matchedByLineId = plannedIds.some((id) => pageLineIds.has(id));
    const matchedByCreateTitle =
      params.operation === "create_note" &&
      page.lines.length > 0 &&
      page.lines[0]?.text === params.title;

    if (!matchedByLineId && !matchedByCreateTitle) {
      return null;
    }

    const recoveredResponse: Record<string, unknown> = {
      status: "deduped",
      recoveredFromPending: true,
      title: page.title,
      url: params.cosense.pageUrl(page.title),
      commitId: page.commitId ?? null,
    };

    await this.repo.db
      .prepare(
        `UPDATE write_idempotency
         SET status = 'done', response_json = ?, updated_at = ?
         WHERE actor_id = ? AND idempotency_key = ?`,
      )
      .bind(
        JSON.stringify(recoveredResponse),
        params.nowSec,
        params.existing.actor_id,
        params.existing.idempotency_key,
      )
      .run();

    return recoveredResponse;
  }

  async finalizeSuccess(params: {
    reservation: WriteReservationSuccess;
    actor: WriteActor;
    actualTitle: string;
    pageId: string | null;
    commitId: string | null;
    response: Record<string, unknown>;
    written: boolean;
    nowSec?: number;
  }): Promise<void> {
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    const stmts: D1PreparedStatement[] = [
      this.repo.db
        .prepare(
          `UPDATE write_idempotency
           SET status = 'done', response_json = ?, updated_at = ?
           WHERE actor_id = ? AND idempotency_key = ?`,
        )
        .bind(
          JSON.stringify(params.response),
          nowSec,
          params.actor.actorId,
          params.reservation.idempotencyKey,
        ),
      this.repo.db
        .prepare(
          `UPDATE write_audit_log
           SET status = ?, actual_title = ?, page_id = ?, commit_id = ?, updated_at = ?
           WHERE request_id = ?`,
        )
        .bind(
          params.written ? "succeeded" : "deduped",
          params.actualTitle,
          params.pageId,
          params.commitId,
          nowSec,
          params.reservation.requestId,
        ),
    ];

    // If not actually written (e.g., already_present), refund daily quota
    if (!params.written) {
      stmts.push(
        this.repo.db
          .prepare(
            `UPDATE daily_write_counts
             SET count = MAX(0, count - 1), updated_at = ?
             WHERE utc_date = ? AND scope_key = 'global'`,
          )
          .bind(nowSec, params.reservation.utcDate),
      );
      if (params.actor.authMethod === "vm_token") {
        stmts.push(
          this.repo.db
            .prepare(
              `UPDATE daily_write_counts
               SET count = MAX(0, count - 1), updated_at = ?
               WHERE utc_date = ? AND scope_key = ?`,
            )
            .bind(nowSec, params.reservation.utcDate, `actor:${params.actor.actorId}`),
        );
      }
    }

    await this.repo.db.batch(stmts);
  }

  /**
   * Finalizes a failed write.
   * Only refunds daily quota & marks idempotency as 'failed' when Cosense definitely did not commit.
   * For unknown/timeout failures, leaves idempotency 'pending' so future retries verify via plannedLineIds.
   */
  async finalizeFailure(params: {
    reservation: WriteReservationSuccess;
    actor: WriteActor;
    error: unknown;
    nowSec?: number;
  }): Promise<void> {
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    const definiteNotCommitted =
      params.error instanceof CosenseApiError &&
      [
        "ALREADY_EXISTS",
        "NOT_FOUND",
        "DuplicateTitle",
        "PAYLOAD_TOO_LARGE",
        "INVALID_EDIT_OPS",
        "PAGE_DELETED",
        "PAT_NOT_CONFIGURED",
        "PREVIEW_EXPIRED",
      ].includes(params.error.code);

    const errorCode =
      params.error instanceof CosenseApiError
        ? params.error.code
        : params.error instanceof WriteGuardError
          ? params.error.code
          : "UNKNOWN_ERROR";

    if (definiteNotCommitted) {
      const stmts: D1PreparedStatement[] = [
        this.repo.db
          .prepare(
            `UPDATE write_idempotency
             SET status = 'failed', updated_at = ?
             WHERE actor_id = ? AND idempotency_key = ?`,
          )
          .bind(nowSec, params.actor.actorId, params.reservation.idempotencyKey),
        this.repo.db
          .prepare(
            `UPDATE write_audit_log
             SET status = 'failed', error_code = ?, updated_at = ?
             WHERE request_id = ?`,
          )
          .bind(errorCode, nowSec, params.reservation.requestId),
        this.repo.db
          .prepare(
            `UPDATE daily_write_counts
             SET count = MAX(0, count - 1), updated_at = ?
             WHERE utc_date = ? AND scope_key = 'global'`,
          )
          .bind(nowSec, params.reservation.utcDate),
      ];
      if (params.actor.authMethod === "vm_token") {
        stmts.push(
          this.repo.db
            .prepare(
              `UPDATE daily_write_counts
               SET count = MAX(0, count - 1), updated_at = ?
               WHERE utc_date = ? AND scope_key = ?`,
            )
            .bind(nowSec, params.reservation.utcDate, `actor:${params.actor.actorId}`),
        );
      }
      await this.repo.db.batch(stmts);
      return;
    }

    // Outcome unknown (network timeout / 5xx after submit): keep idempotency pending & do not refund quota
    await this.repo.db
      .prepare(
        `UPDATE write_audit_log
         SET status = 'unknown', error_code = ?, updated_at = ?
         WHERE request_id = ?`,
      )
      .bind(errorCode, nowSec, params.reservation.requestId)
      .run();
  }

  private async refundQuota(
    utcDate: string,
    isVm: boolean,
    actorScopeKey: string,
    nowSec: number,
  ): Promise<void> {
    const stmts: D1PreparedStatement[] = [
      this.repo.db
        .prepare(
          `UPDATE daily_write_counts
           SET count = MAX(0, count - 1), updated_at = ?
           WHERE utc_date = ? AND scope_key = 'global'`,
        )
        .bind(nowSec, utcDate),
    ];
    if (isVm) {
      stmts.push(
        this.repo.db
          .prepare(
            `UPDATE daily_write_counts
             SET count = MAX(0, count - 1), updated_at = ?
             WHERE utc_date = ? AND scope_key = ?`,
          )
          .bind(nowSec, utcDate, actorScopeKey),
      );
    }
    await this.repo.db.batch(stmts);
  }

  private async recordRejectedAudit(params: {
    requestId: string;
    nowSec: number;
    actor: WriteActor;
    operation: string;
    idempotencyKey: string;
    title: string;
    contentSha256: string;
    lineCount: number;
    charCount: number;
    errorCode: string;
  }): Promise<void> {
    await this.repo.db
      .prepare(
        `INSERT INTO write_audit_log (
           request_id, created_at, updated_at, actor_id, client_id, auth_method,
           operation, idempotency_key, requested_title, content_sha256,
           line_count, char_count, status, error_code
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?)`,
      )
      .bind(
        params.requestId,
        params.nowSec,
        params.nowSec,
        params.actor.actorId,
        params.actor.clientId,
        params.actor.authMethod,
        params.operation,
        params.idempotencyKey,
        params.title,
        params.contentSha256,
        params.lineCount,
        params.charCount,
        params.errorCode,
      )
      .run()
      .catch(() => {});
  }
}
