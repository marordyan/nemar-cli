/**
 * Import recovery service (#754, epic #749 Phase 5).
 *
 * On a terminal import failure, decide whether the leftover is an unambiguous
 * orphan (safe to delete) or something that must be kept for a human to look at,
 * and act on it: QUARANTINE (mark + alert admins) by default, or ROLL BACK
 * (deleteDatasetCascade) only when the orphan is unambiguous AND the
 * IMPORT_AUTO_ROLLBACK flag is on. The pure decision functions are unit-tested
 * without DB/network.
 */

import { OPENNEURO_MIRROR_LAG_MARKER } from "../../../shared/import-markers.js";
import {
  UPSTREAM_OBJECT_REFUSAL,
  UPSTREAM_OBJECT_REFUSAL_TEXTS,
  isUpstreamObjectRefusal,
} from "../../../shared/upstream-refusal.js";
import { auditLogStatement } from "../db/audit-log.js";
import { SYSTEM_USER_ID } from "../lib/constants.js";
import type { Bindings } from "../types/bindings.js";
import { deleteDatasetCascade } from "./deletion.js";
import {
  getAdminEmailsForCategory,
  isMailConfigured,
  resolveEmailConfig,
  sendImportQuarantineEmail,
} from "./email.js";
import { isGenericImportError, lastErrorAssignmentSql } from "./import-error.js";
import type { GateDefer } from "./public-gate.js";

export type ImportStatus =
  | "preparing"
  | "copying"
  | "finalizing"
  | "complete"
  | "incomplete"
  | "failed"
  | "quarantined"
  | "rolled_back";
export type ImportStage = "prepare" | "copy" | "finalize";

export const IMPORT_STATUSES: ImportStatus[] = [
  "preparing",
  "copying",
  "finalizing",
  "complete",
  "incomplete",
  "failed",
  "quarantined",
  "rolled_back",
];
/** Terminal statuses a monotonic state update must never regress past.
 *  `incomplete` (#969) is deliberately NOT terminal -- it means the import
 *  reached `complete` once but S3 is missing keys, and the retry engine
 *  (services/import-retry.ts) actively retries it back to `complete`. */
export const TERMINAL_IMPORT_STATUSES: ImportStatus[] = ["complete", "rolled_back", "quarantined"];

export interface ImportGuardState {
  /** false when the datasets row is already gone (nothing to roll back). */
  exists: boolean;
  visibility: string;
  conceptDoi: string | null;
  latestVersionDoi: string | null;
  versionCount: number;
  ownerUserId: number | null;
  /** Did the import ever reach `complete`? Belt-and-suspenders; see runner. */
  importReachedComplete: boolean;
  /**
   * What the awaiting-publication rule reads (ADR 0156). Left out, the rule cannot hold, and the
   * decision is the leftover-state one alone.
   */
  awaiting?: {
    /** The job's last observed stage. */
    stage: string | null;
    /** The job's `last_error`. */
    lastError: string | null;
    /** When this attempt's `preparing` callback stamped the row (migration 0181). */
    attemptStartedAt: string | null;
    /** When the dataset's newest open publication request was filed, if it has one. */
    openRequestAt: string | null;
    /**
     * The commit finalize's data check read (`data_verified_commit`), or null when this attempt
     * recorded none: every statement that starts an attempt clears it ({@link ATTEMPT_START_SET_SQL}).
     */
    dataVerifiedCommit: string | null;
    /**
     * When recovery last left this job `failed` for want of a data check (the newest
     * {@link FINALIZE_UNVERIFIED_AUDIT_ACTION} row), or null. Its retry re-runs the whole import
     * and its finalize reuses the open request, which then predates the attempt.
     */
    finalizeUnverifiedAt: string | null;
  };
}

export type ImportRecoveryDecision =
  | { action: "rollback"; reason: "unambiguous_orphan" }
  | { action: "awaiting_publication"; reason: "awaiting_publication" }
  /** Died after requesting publication but before recording its data check (ADR 0156). */
  | { action: "retry_finalize"; reason: "data_unverified" }
  | {
      action: "quarantine";
      reason:
        | "not_found_dataset"
        | "system_owned"
        | "reached_complete"
        | "has_doi"
        | "made_public"
        | "has_version"
        | "upstream_inaccessible"
        | "mirror_lag"
        /** Awaiting publication, but the job could not be left `complete` (ADR 0156). */
        | "awaiting_publication_unrecorded";
    };

/**
 * Marker the import CLI emits (and the onboard prepare step forwards into the
 * import-state callback's error_message) when OpenNeuro's own data can't be
 * fetched -- objects not anonymously readable and NEMAR has no signed OpenNeuro
 * login. Mirrors OPENNEURO_UPSTREAM_MARKER in src/lib/import-markers.ts: this
 * marker predates `shared/import-markers.ts` and keeps its own copy, pinned to the
 * CLI's by a test, while the tag pin's markers are imported from `shared/`. When present
 * in last_error, recovery records a distinct `upstream_inaccessible` quarantine
 * so these OpenNeuro-side failures are listable, not mistaken for NEMAR bugs.
 */
export const OPENNEURO_UPSTREAM_MARKER = "[openneuro-upstream-inaccessible]";

/**
 * Decide rollback vs quarantine. Auto-rollback fires ONLY for the unambiguous
 * orphan (the on004395 signature): the datasets row exists, is private, has no
 * concept/version DOI, has zero dataset_versions, never reached complete, and
 * is not a system-owned catalog row. Anything that looks even slightly real is
 * quarantined for a human. Pure — no I/O.
 */
export function decideImportRecovery(s: ImportGuardState): ImportRecoveryDecision {
  if (!s.exists) return { action: "quarantine", reason: "not_found_dataset" };
  if (isAwaitingPublication(s)) {
    return { action: "awaiting_publication", reason: "awaiting_publication" };
  }
  if (isFinalizeWithoutDataCheck(s)) return { action: "retry_finalize", reason: "data_unverified" };
  if (s.ownerUserId === SYSTEM_USER_ID) return { action: "quarantine", reason: "system_owned" };
  if (s.importReachedComplete) return { action: "quarantine", reason: "reached_complete" };
  if (s.conceptDoi !== null || s.latestVersionDoi !== null) {
    return { action: "quarantine", reason: "has_doi" };
  }
  if (s.visibility !== "private") return { action: "quarantine", reason: "made_public" };
  if (s.versionCount > 0) return { action: "quarantine", reason: "has_version" };
  return { action: "rollback", reason: "unambiguous_orphan" };
}

/**
 * The words the onboard workflow's finalize reporter posts when the run's log has no failure
 * line (`.github/dataset-workflows/onboard-openneuro.yml`): a finalize killed or cancelled
 * after it requested publication says nothing more specific.
 */
export const FINALIZE_NO_FAILURE_LINE = "finalize failed with no CLI failure line captured";

/**
 * The SET fragment every statement that STARTS an import attempt carries (ADR 0156): the attempt is
 * stamped, and the previous attempt's data check is cleared (the availability recorded with it
 * included, ADR 0164), because it proved another run's copy.
 * The import route's seed, the retry route, the auto-import's re-dispatch, the retry engine's
 * dispatch and the import-state `preparing` callback all start one. Recovery reads the stamp to
 * tell this attempt's publication request from an older one, and the approval's data gate applies
 * to the jobs that carry it. No trailing comma; a module constant, never input.
 */
export const ATTEMPT_START_SET_SQL =
  "attempt_started_at = datetime('now'), data_verified_at = NULL, data_verified_commit = NULL, data_verified_keys = NULL, data_keys_missing = NULL, data_missing_digest = NULL, data_tree_digest = NULL, scrub_unchecked = NULL, scrub_unchecked_total = NULL, scrub_unchecked_keys = NULL, scrub_unchecked_digest = NULL";

/**
 * SQL boolean: the job's attempt started after its recorded failure, so what the row holds
 * (`last_error`, `completed_at`) is an EARLIER attempt's. `completed_at` is the failure's own time
 * and `updated_at` stands in for a row that has none; a row with no stamp predates stamping and
 * counts as not started after. The retry lanes read it to leave a job alone while another dispatch
 * is out for it (`retryLaneWhere` in import-retry.ts, ADR 0158), and the import-state callback
 * negates it to tell a stored error of the current attempt from a stale one. `prefix` qualifies
 * the columns (`import_jobs.` inside an upsert); a module constant, never input.
 */
export function attemptStartedAfterFailureSql(prefix = ""): string {
  return `(${prefix}attempt_started_at IS NOT NULL
              AND ${prefix}attempt_started_at > COALESCE(${prefix}completed_at, ${prefix}updated_at))`;
}

/** What recovery appends to a job it leaves `complete` for the server's release. */
export const AWAITING_PUBLICATION_NOTE = "awaiting publication";

/**
 * What recovery appends to a job it leaves `failed` because finalize requested publication but
 * recorded no data check (ADR 0156): the retry lane re-runs the import, and its finalize reports
 * the check.
 */
export const DATA_UNVERIFIED_NOTE =
  "publication requested but no data check recorded; the retry re-runs the import; its finalize reuses the open request";

/** The audit action recovery writes when it leaves a job `failed` for want of a data check. */
export const FINALIZE_UNVERIFIED_AUDIT_ACTION = "import_finalize_unverified";

/**
 * A job that failed only AFTER it requested publication (ADR 0156): the stage is `finalize`, the
 * error says nothing specific (a generic orphan: the report job's roll-up, the stuck sweep's
 * words, none; or the reporter's "no failure line"), and the dataset's open request was filed
 * in THIS attempt, at or after its `attempt_started_at`. A failure in prepare or copy, a specific
 * error, or an open request older than the attempt is not this.
 *
 * With one exception, the retry of such a job (lead ruling, 2026-12-04): recovery left it `failed`
 * without a data check ({@link FINALIZE_UNVERIFIED_AUDIT_ACTION}, written after the open request),
 * and the retry re-runs the whole import, whose finalize reuses that request. The request then
 * predates the attempt, and the retry may fail anywhere, so whatever the stage or the error, the
 * request is still the server's: never rolled back or quarantined.
 */
function failedAfterRequest(s: ImportGuardState): boolean {
  const a = s.awaiting;
  if (!a) return false;
  if (a.attemptStartedAt === null || a.openRequestAt === null) return false;
  if (a.openRequestAt < a.attemptStartedAt) {
    return a.finalizeUnverifiedAt !== null && a.finalizeUnverifiedAt >= a.openRequestAt;
  }
  if (a.stage !== "finalize") return false;
  return (
    isGenericImportError(a.lastError) || (a.lastError ?? "").includes(FINALIZE_NO_FAILURE_LINE)
  );
}

/**
 * A job that failed after it requested publication AND recorded its data check for this attempt
 * (ADR 0156): its data was copied and proven, and its request is the server's to release;
 * quarantining it is what stranded four mirrors. Without the check the release can never take it
 * ({@link isFinalizeWithoutDataCheck}).
 */
export function isAwaitingPublication(s: ImportGuardState): boolean {
  return failedAfterRequest(s) && s.awaiting?.dataVerifiedCommit != null;
}

/**
 * A job that failed after it requested publication but before it recorded its data check (ADR
 * 0156): finalize died between the two. Left `complete`, the release would wait forever for a check
 * nobody sends; so it stays `failed`, its cause recorded, and the retry lane re-runs finalize.
 */
export function isFinalizeWithoutDataCheck(s: ImportGuardState): boolean {
  return failedAfterRequest(s) && s.awaiting?.dataVerifiedCommit == null;
}

/**
 * Final recovery decision: an OpenNeuro upstream-inaccessibility (the CLI's
 * marker forwarded into last_error by the onboard prepare callback) overrides
 * the leftover-state classification -- always quarantine with a distinct,
 * listable `upstream_inaccessible` reason rather than roll back or mislabel it
 * as a generic prepare miss, since it is an OpenNeuro-side problem, not a NEMAR
 * bug. Otherwise defer to decideImportRecovery. Pure -- no I/O.
 *
 * A mirror lag (ADR 0111 decision 10) overrides it the same way, as
 * `mirror_lag`. It matters more here than for the upstream case: prepare
 * refuses a lagging tag BEFORE it creates the dataset, so the leftover-state
 * rule would answer `not_found_dataset`, which no engine retries -- and a
 * transient refusal would be parked on its first occurrence.
 *
 * The override also bypasses `has_doi`, `made_public` and `has_version` for a
 * dataset that already exists, on purpose: the refusal came before this run
 * reset, copied or pushed anything, so whatever state those reasons protect
 * was left by earlier runs and is untouched, and only a quarantine that stays
 * retryable lets the lag clear. The retry that follows meets the same guards
 * any import does (a released mirror whose upstream moved refuses and parks).
 */
export function classifyRecovery(
  lastError: string | null,
  state: ImportGuardState,
): ImportRecoveryDecision {
  if ((lastError ?? "").includes(OPENNEURO_UPSTREAM_MARKER)) {
    return { action: "quarantine", reason: "upstream_inaccessible" };
  }
  if ((lastError ?? "").includes(OPENNEURO_MIRROR_LAG_MARKER)) {
    return { action: "quarantine", reason: "mirror_lag" };
  }
  return decideImportRecovery(state);
}

/**
 * The bookkeeping text recovery writes for a quarantine whose job carried nothing more specific
 * (`markImportStatus` below keeps a specific error instead, ADR 0051). The quarantine-recovery pass
 * (ADR 0158) reads a quarantine's reason from it, so the two are declared here together.
 */
export function quarantineNote(reason: string): string {
  return `quarantined: ${reason}`;
}

/**
 * What the quarantine-recovery pass appends to a `not_found_dataset` row that an EXACT discovery
 * scan does not list (ADR 0158): " (not listed by OpenNeuro's in-scope discovery on YYYY-MM-DD)",
 * the UTC date of the scan. It says what was measured: the dataset may exist upstream outside
 * NEMAR's modalities, which the in-scope scan cannot tell apart from a deletion (ADR 0053: silence
 * is evidence only where there was work to do).
 */
export const NOT_FOUND_UPSTREAM_NOTE = "(not listed by OpenNeuro's in-scope discovery on";

/** The note's words free of the apostrophe, for an SQL LIKE pattern. */
export const NOT_FOUND_UPSTREAM_NOTE_SQL = "(not listed by OpenNeuro";

/** The note for a scan at `at`. */
export function notFoundUpstreamNote(at: Date): string {
  return `${NOT_FOUND_UPSTREAM_NOTE} ${at.toISOString().slice(0, 10)})`;
}

// The refused-object texts and the rule that reads them (ADR 0158) live in
// `shared/upstream-refusal.ts`, beside the CLI code that writes the texts.
export { UPSTREAM_OBJECT_REFUSAL, UPSTREAM_OBJECT_REFUSAL_TEXTS, isUpstreamObjectRefusal };

/**
 * What the quarantine-recovery pass does with a quarantined job (ADR 0158), by its cause:
 *   - `reached_complete`: back through the import verify path (status `incomplete`), never
 *     straight to `complete`;
 *   - `not_found_dataset`: re-checked once against discovery;
 *   - `upstream_object_refused`: a copy OpenNeuro refused; listed with the upstream marker;
 *   - `no_failure_line`: a prepare or copy failure with no diagnosis (the reporter's "no failure
 *     line", or recovery's generic `unambiguous_orphan`); into the retry lane;
 *   - `stays`: an upstream or mirror-lag quarantine, already in its own lane;
 *   - `listed`: everything else, left for a person (a specific error, a finalize-stage job, which
 *     ADR 0156's recovery owns, or a reason that protects real state).
 * Pure; `stage` is the job's last observed stage.
 */
export type QuarantineCause =
  | "reached_complete"
  | "not_found_dataset"
  | "upstream_object_refused"
  | "no_failure_line"
  | "stays"
  | "listed";

export function classifyQuarantineCause(job: {
  stage: string | null;
  lastError: string | null;
}): QuarantineCause {
  const msg = job.lastError ?? "";
  if (msg.includes(OPENNEURO_UPSTREAM_MARKER) || msg.includes(OPENNEURO_MIRROR_LAG_MARKER)) {
    return "stays";
  }
  if (msg.startsWith(quarantineNote("reached_complete"))) return "reached_complete";
  if (msg.startsWith(quarantineNote("not_found_dataset"))) {
    return msg.includes(NOT_FOUND_UPSTREAM_NOTE) ? "listed" : "not_found_dataset";
  }
  if (isUpstreamObjectRefusal(msg)) return "upstream_object_refused";
  if (
    job.stage !== "finalize" &&
    (msg.includes("failed with no CLI failure line captured") ||
      msg.startsWith(quarantineNote("unambiguous_orphan")))
  ) {
    return "no_failure_line";
  }
  return "listed";
}

/**
 * Quarantine reasons that send no admin mail. A mirror lag usually clears within minutes of a new
 * snapshot and is retried by the retry engine for its whole window; mailing every occurrence would
 * be mail about nothing. The one signal it gets is an issue when the engine parks it (lead ruling,
 * 2026-10-23). Exported for the test that pins it.
 */
export const QUARANTINE_REASONS_WITHOUT_MAIL: ReadonlySet<string> = new Set(["mirror_lag"]);

/**
 * Whether a quarantine mails the admins. Never for {@link QUARANTINE_REASONS_WITHOUT_MAIL}; and not
 * for a retry that fails upstream again when the error before it already carried the upstream
 * marker (`priorUpstream`, recorded on the retry's lease row): the retry claim moves a quarantined
 * job to `failed` so its run's failure is recorded (ADR 0158), and that earlier upstream quarantine
 * already mailed. Any other cause a retry meets (an annex-uuid conflict, #2161) mails.
 */
export function shouldMailQuarantine(reason: string, priorUpstream: boolean): boolean {
  if (QUARANTINE_REASONS_WITHOUT_MAIL.has(reason)) return false;
  return !(reason === "upstream_inaccessible" && priorUpstream);
}

function isAutoRollbackEnabled(env: Bindings): boolean {
  return (env.IMPORT_AUTO_ROLLBACK ?? "").trim().toLowerCase() === "true";
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function writeAudit(
  db: D1Database,
  action: string,
  datasetId: string,
  details: unknown,
): Promise<void> {
  try {
    // Through auditLogStatement so these writes inherit the shared details
    // size bound (#1189). userId null = system-initiated.
    await auditLogStatement(db, {
      userId: null,
      action,
      resourceId: datasetId,
      details: JSON.stringify(details),
    }).run();
  } catch (err) {
    console.error(`[import-recovery] audit_log write failed for ${datasetId}:`, err);
  }
}

async function alertAdmins(
  db: D1Database,
  env: Bindings,
  datasetId: string,
  reason: string,
  job: { source_id: string | null; stage: string | null; workflow_run_url: string | null } | null,
): Promise<void> {
  if (!isMailConfigured(env)) return; // best-effort; audit_log is the durable record
  try {
    const adminEmails = await getAdminEmailsForCategory(db, "publication_request", env);
    if (adminEmails.length === 0) return;
    const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
    await sendImportQuarantineEmail(
      adminEmails,
      {
        datasetId,
        sourceId: job?.source_id ?? "unknown",
        stage: job?.stage ?? "unknown",
        reason,
        workflowRunUrl: job?.workflow_run_url ?? null,
      },
      fromEmail,
      replyTo,
      isDev,
      env,
    );
  } catch (err) {
    console.error(`[import-recovery] admin alert failed for ${datasetId}:`, err);
  }
}

async function markImportStatus(
  db: D1Database,
  datasetId: string,
  status: ImportStatus,
  lastError: string,
): Promise<void> {
  // Never throw out of recovery: on a D1 hiccup the row stays visible as
  // `failed` in the admin view (not a silent orphan), and the audit/alert
  // writes below still run.
  //
  // `lastError` here is bookkeeping (`quarantined: <reason>` / `auto-rollback:
  // <reason>`), never a diagnosis, so it must not erase a specific message the
  // failing job recorded (ADR 0051). This used to be a plain overwrite, and it
  // destroyed the `[openneuro-upstream-inaccessible]` marker that
  // IMPORT_RETRY_CANDIDATES_QUERY requires to re-select a quarantined row --
  // stranding exactly the datasets the retry engine exists to recover. The
  // decision itself is not lost: the caller writes it to audit_log.
  try {
    await db
      .prepare(
        `UPDATE import_jobs
           SET status = ?,
               last_error = ${lastErrorAssignmentSql(isGenericImportError(lastError), "last_error", "?")},
               completed_at = datetime('now'), updated_at = datetime('now')
         WHERE dataset_id = ?`,
      )
      .bind(status, lastError, datasetId)
      .run();
  } catch (err) {
    console.error(`[import-recovery] markImportStatus(${status}) failed for ${datasetId}:`, err);
  }
}

/**
 * Run the rollback-or-quarantine decision for a dataset whose import_jobs row is
 * already `failed`. Returns the terminal status it landed on. Shared by the
 * import-state webhook and the scheduled stuck-import sweep.
 */
export async function runImportRecovery(
  db: D1Database,
  env: Bindings,
  datasetId: string,
  /** `defer`: the caller's `waitUntil`, for the gate purge's delayed second attempt (ADR 0173). */
  opts: { defer?: GateDefer } = {},
): Promise<"rolled_back" | "quarantined" | "awaiting_publication" | "failed"> {
  const job = await db
    .prepare(
      `SELECT source_id, stage, workflow_run_url, last_error, attempt_started_at, data_verified_commit,
              (SELECT json_extract(a.details, '$.prior_upstream') FROM audit_log a
                WHERE a.action = 'import_retry_dispatch' AND a.resource_id = import_jobs.source_id
                  AND json_valid(a.details)
                ORDER BY a.id DESC LIMIT 1) AS retry_prior_upstream,
              (SELECT MAX(f.timestamp) FROM audit_log f
                WHERE f.action = '${FINALIZE_UNVERIFIED_AUDIT_ACTION}'
                  AND f.resource_id = import_jobs.dataset_id) AS finalize_unverified_at,
              (SELECT MAX(pr.requested_at) FROM publication_requests pr
                WHERE pr.dataset_id = import_jobs.dataset_id
                  AND pr.status IN ('requested', 'approving', 'blocked')) AS open_request_at
         FROM import_jobs WHERE dataset_id = ?`,
    )
    .bind(datasetId)
    .first<{
      source_id: string | null;
      stage: string | null;
      workflow_run_url: string | null;
      last_error: string | null;
      attempt_started_at: string | null;
      data_verified_commit: string | null;
      finalize_unverified_at: string | null;
      retry_prior_upstream: number | null;
      open_request_at: string | null;
    }>();

  // `+pr.status` keeps SQLite on the dataset's index: by status it reads every published request.
  const row = await db
    .prepare(
      `SELECT d.visibility, d.concept_doi, d.latest_version_doi, d.owner_user_id,
              (SELECT COUNT(*) FROM dataset_versions v WHERE v.dataset_id = d.dataset_id) AS version_count,
              EXISTS(SELECT 1 FROM publication_requests pr
                     WHERE pr.dataset_id = d.dataset_id AND +pr.status = 'published') AS published
         FROM datasets d WHERE d.dataset_id = ?`,
    )
    .bind(datasetId)
    .first<{
      visibility: string;
      concept_doi: string | null;
      latest_version_doi: string | null;
      owner_user_id: number | null;
      version_count: number;
      published: number;
    }>();

  const state: ImportGuardState = row
    ? {
        exists: true,
        visibility: row.visibility,
        conceptDoi: row.concept_doi,
        latestVersionDoi: row.latest_version_doi,
        versionCount: row.version_count,
        ownerUserId: row.owner_user_id,
        // A finalized import published the dataset (publication_requests row),
        // a durable signal that survives even if DOI/version aren't minted yet.
        importReachedComplete: row.published === 1,
      }
    : {
        exists: false,
        visibility: "",
        conceptDoi: null,
        latestVersionDoi: null,
        versionCount: 0,
        ownerUserId: null,
        importReachedComplete: false,
      };

  if (job) {
    state.awaiting = {
      stage: job.stage,
      lastError: job.last_error,
      attemptStartedAt: job.attempt_started_at,
      openRequestAt: job.open_request_at,
      dataVerifiedCommit: job.data_verified_commit,
      finalizeUnverifiedAt: job.finalize_unverified_at,
    };
  }
  let decision = classifyRecovery(job?.last_error ?? null, state);

  if (decision.action === "retry_finalize") {
    // Left `failed`, in the retry lane (ADR 0158's fast first retry reads `completed_at`), with the
    // cause appended to `last_error` (ADR 0051: a generic error is kept, never replaced). Never
    // quarantined, never rolled back: the request is this attempt's. A failed write leaves the job
    // `failed` all the same, so the retry still comes; only the note is missing.
    try {
      await db
        .prepare(
          `UPDATE import_jobs
              SET last_error = CASE WHEN last_error IS NULL OR TRIM(last_error) = '' THEN ?
                                    ELSE last_error || '; ' || ? END,
                  completed_at = datetime('now'), updated_at = datetime('now')
            WHERE dataset_id = ? AND status = 'failed'`,
        )
        .bind(DATA_UNVERIFIED_NOTE, DATA_UNVERIFIED_NOTE, datasetId)
        .run();
    } catch (err) {
      console.error(`[import-recovery] could not record ${datasetId}'s missing data check:`, err);
    }
    await writeAudit(db, FINALIZE_UNVERIFIED_AUDIT_ACTION, datasetId, { decision });
    console.warn(`[import-recovery] ${datasetId}: no data check recorded; left failed for a retry`);
    return "failed";
  }

  if (decision.action === "awaiting_publication") {
    // Left `complete` at `finalize` for the server's release (ADR 0156). `last_error` is KEPT, with
    // the note appended, so what happened to the run stays readable; `integrity_checked_at` is
    // cleared so the integrity check reads the bucket again for this attempt.
    try {
      await db
        .prepare(
          `UPDATE import_jobs
              SET status = 'complete', stage = 'finalize',
                  last_error = CASE WHEN last_error IS NULL OR TRIM(last_error) = '' THEN ?
                                    ELSE last_error || '; ' || ? END,
                  integrity_checked_at = NULL,
                  completed_at = datetime('now'), updated_at = datetime('now')
            WHERE dataset_id = ? AND status = 'failed'`,
        )
        .bind(AWAITING_PUBLICATION_NOTE, AWAITING_PUBLICATION_NOTE, datasetId)
        .run();
      await writeAudit(db, "import_awaiting_publication", datasetId, { decision });
      console.log(`[import-recovery] ${datasetId}: awaiting publication (left complete)`);
      return "awaiting_publication";
    } catch (err) {
      // The job could not be left `complete`: it is still `failed`, so it is QUARANTINED for a
      // person, never rolled back (its publication request is this attempt's), with a reason of
      // its own, and the caller files the failure issue as for any quarantine. No awaiting row is
      // written for a state that was not reached.
      console.error(`[import-recovery] could not mark ${datasetId} awaiting publication:`, err);
      decision = { action: "quarantine", reason: "awaiting_publication_unrecorded" };
    }
  }

  if (decision.action === "rollback" && isAutoRollbackEnabled(env)) {
    try {
      const result = await deleteDatasetCascade(db, env, datasetId, { defer: opts.defer });
      if (!result.deleted) {
        // Partial cascade (a D1/GitHub/S3 step failed): the orphan may still
        // exist, so do NOT mark rolled_back (that would hide it). Quarantine so
        // it stays surfaced + alerted for a human to finish.
        const warn = result.warnings.join("; ");
        const msg = `auto-rollback incomplete (partial cascade): ${warn}`;
        await markImportStatus(db, datasetId, "quarantined", msg);
        await writeAudit(db, "import_rollback_failed", datasetId, { decision, result });
        await alertAdmins(db, env, datasetId, msg, job);
        console.error(`[import-recovery] partial cascade for ${datasetId}; quarantined: ${warn}`);
        return "quarantined";
      }
      await markImportStatus(db, datasetId, "rolled_back", `auto-rollback: ${decision.reason}`);
      await writeAudit(db, "import_auto_rollback", datasetId, { decision, result });
      console.log(`[import-recovery] auto-rolled-back orphan ${datasetId} (${decision.reason})`);
      return "rolled_back";
    } catch (err) {
      // Cascade threw: fall through to quarantine so the orphan is still
      // surfaced and alerted rather than left half-deleted and silent.
      const msg = `auto-rollback failed: ${errMsg(err)}`;
      await markImportStatus(db, datasetId, "quarantined", msg);
      await writeAudit(db, "import_rollback_failed", datasetId, { decision, error: errMsg(err) });
      await alertAdmins(db, env, datasetId, msg, job);
      console.error(`[import-recovery] auto-rollback of ${datasetId} threw; quarantined:`, err);
      return "quarantined";
    }
  }

  await markImportStatus(db, datasetId, "quarantined", quarantineNote(decision.reason));
  await writeAudit(db, "import_quarantined", datasetId, {
    decision,
    autoRollbackEnabled: isAutoRollbackEnabled(env),
  });
  if (shouldMailQuarantine(decision.reason, job?.retry_prior_upstream === 1)) {
    await alertAdmins(db, env, datasetId, decision.reason, job);
  }
  console.warn(`[import-recovery] quarantined ${datasetId} (${decision.reason})`);
  return "quarantined";
}
