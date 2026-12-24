/**
 * The server publishes a held OpenNeuro mirror import when its verdict arrives (ADR 0156, #2714).
 *
 * Finalize no longer approves a mirror. It checks that every annexed key of the committed tree has
 * an object of its declared size in the bucket, reports that check (`import_jobs.data_verified_*`),
 * requests publication and exits. From then on this module decides, each time something that can
 * change the answer happens:
 *
 *   - the identifier screen's callback stores a result (`routes/callbacks/identifier-screen.ts`);
 *   - an administrator acknowledges the screen without approving (the batch acknowledgment's
 *     route calls it with `acknowledgment` for every mirror it acknowledged);
 *   - the release sweep (`sweepHeldImports`), every 30 minutes on its own production-only cron
 *     ({@link HELD_IMPORT_SWEEP_CRON}), which also releases a request blocked on BIDS validation (a
 *     mirror skips it, ADR 0179) and re-dispatches a server-started run whose lease lapsed on an
 *     error.
 *
 * It publishes ONLY through the approve-dispatch path (`claimAndDispatchApproval`): the claim on the
 * lease, the dispatch token, the executor's run of `/approve`. Never `runPublicationApproval` in the
 * Worker: Object Lock pages through the bucket after the irreversible DOI publish, and only a caller
 * that loops on `hasMore` can finish it (ADR 0080). The lease is the only claim, so a callback, the
 * sweep and an administrator's own approval racing on one request give one run.
 *
 * Who the run is attributed to: the request's `requested_by` (the import's admin account), or, for a
 * screen that needed an acknowledgment, the administrator who recorded it, because the approval's
 * screen gate honors an acknowledgment only for its recorder. Either is re-checked as an active
 * administrator here, and again by the orchestrator at every call of the run.
 *
 * A screen that needs an acknowledgment nobody gave is offered to the server's own acknowledgment
 * first (ADR 0157, `import-auto-ack.ts`): a mirror held only for unread formats or image and
 * document files on a public upstream is acknowledged under `requested_by` and released at once.
 * Every outcome that holds a request stamps its cause (`held_cause`, migration 0182).
 *
 * Every trigger is PRODUCTION ONLY: the dev Worker shares the `nemarDatasets` organization, and its
 * dispatch id pattern accepts `on` ids (`APPROVAL_DISPATCH_ID_RE.dev`).
 */

import type { HeldCause } from "../../../shared/contract/publish-metrics.js";
import { type ScreenState, screenGate } from "../../../shared/identifier-screen-report.js";
import { publishingStanding } from "../../../shared/publication-steps.js";
import { LEDGER_REPO_PATH } from "../../../shared/repull-merge-acceptance.js";
import { auditLogParams, auditLogStatement } from "../db/audit-log";
import type { Bindings } from "../types/bindings";
import {
  ACTIVE_REQUEST_TAIL_SQL,
  type DispatchableRequest,
  approvalInFlightSql,
  claimAndDispatchApproval,
} from "./approval-dispatch";
import { isNonProductionEnv } from "./environment";
import { getDatasetsToken } from "./github-auth";
import { approvalDispatchEnvironment } from "./github/dispatch";
import {
  RERUN_GUARD_SQL,
  RESET_SCREEN_COLUMNS_SQL,
  approvalContentGate,
  screenStateGate,
  startIdentifierScreen,
  startScreenAndNotify,
  verifyScreenHead,
} from "./identifier-screen";
import { readStoredReport, readStoredState } from "./identifier-screen-stored";
import {
  ACKNOWLEDGE_STATES_SQL,
  IMPORTER_HOLD_PREFIX,
  LEGACY_NO_SNAPSHOT_DETAIL_PREFIX,
  MIRROR_ID_RE,
  RETRY_DETAIL_PREFIX,
  autoAcknowledgeMirror,
  importerHeld,
  isActiveAdmin,
  stampHeldCause,
} from "./import-auto-ack";
import { partialDataCheckAllowed, readJobCheck } from "./import-gap";
import { bidsValidationGatesPublication } from "./mirror-bids-validation";
import { type ReviewGateResult, evaluateApprovalReviewGate } from "./publication-review-gate";
import { BIDS_VALIDATION_BLOCK_REASONS } from "./publication-sweep";
import { errorMessage } from "./repo-metadata";
import { checkSubmissionGate } from "./submission-gate";
import { githubRead, isObject } from "./upstream-repull-github";

/** An OpenNeuro mirror's id. Only these are ever released by the server. */
export { MIRROR_ID_RE };

// The mirror's recovery report and recorded gap (ADR 0164) live in `import-gap.ts`, which loads no
// re-pull or GitHub module so the retry engine can read them; re-exported for this module's callers.
export {
  isMirrorDataset,
  mirrorGapCovered,
  partialDataCheckAllowed,
  readRecoveryReport,
} from "./import-gap";

/** What started a release attempt; recorded on its audit row. */
export type ReleaseTrigger = "screen-callback" | "acknowledgment" | "sweep" | "redispatch";

/**
 * The cron string of the release sweep's own invocation, in production's `[triggers]` only: every
 * 30 minutes, at a quarter past and a quarter to the hour, so it never shares an invocation (and its
 * allowances) with the auto-import tick on the hour and the half hour, and misses the daily jobs at
 * 03:00, the D1 export at 04:40, the MeSH sync at 05:20 and the citation run near 06:18. Its
 * worst case is counted in `lib/invocation-budget.ts` and `services/compute-derivatives.ts`.
 */
export const HELD_IMPORT_SWEEP_CRON = "15,45 * * * *";

/** Held requests the sweep tries, at most. */
export const RELEASE_SWEEP_LIMIT = 20;
/**
 * A mirror whose automatic acknowledgment could not be decided because a read failed (a held
 * detail that starts `retry:`) is evaluated again at most this often by the sweep.
 */
export const AUTO_ACK_RETRY_HOURS = 6;
/** Lapsed, errored server runs the sweep re-dispatches, at most. */
export const REDISPATCH_SWEEP_LIMIT = 10;
/** Mirror requests blocked on BIDS validation the sweep releases, at most (ADR 0179). */
export const BIDS_RELEASE_LIMIT = 20;
/** GitHub's comparison lists at most this many files: a list this long may not be all of them. */
const COMPARE_FILES_MAX = 300;
/** More commits than NEMAR's own writes make after an import is not NEMAR's own writes. */
const COMPARE_COMMITS_MAX = 20;

/** The audit actions this module writes. */
export const RELEASE_AUDIT_ACTION = "import_auto_release";
export const RESCREEN_AUDIT_ACTION = "import_auto_rescreen";
export const REDISPATCH_AUDIT_ACTION = "import_auto_redispatch";
export const RESCREEN_FAILED_AUDIT_ACTION = "import_auto_rescreen_failed";

/**
 * A re-screen whose start keeps failing (a dispatch outage) is spent after this many failed starts,
 * or this long after the first, whichever comes first. Each failed start is stored as the screen's
 * `error` result, which the watchdog mails, so this bounds that mail to a few per held mirror.
 */
export const RESCREEN_MAX_FAILED_STARTS = 3;
export const RESCREEN_FAILED_WINDOW_HOURS = 6;

/** Why a release did or did not happen, as one fixed word. */
export type ReleaseOutcome =
  | "released"
  | "non-production"
  | "not-mirror"
  | "no-request"
  | "not-requested"
  | "in-flight"
  | "job-not-complete"
  | "data-unverified"
  | "data-moved"
  | "screen-pending"
  | "screen-blocks"
  | "acknowledgment-needed"
  | "rescreened"
  | "rescreen-spent"
  | "rescreen-failed"
  | "redispatch-spent"
  | "not-server-started"
  | "importer-held"
  | "clicker-not-admin"
  | "gate-refused"
  | "head-unverified"
  | `dispatch-${string}`
  | "error";

// ============================================================================
// The data gate (the approval's `data_unverified` refusal)
// ============================================================================

/** The refusal word of an approval of a mirror whose data this attempt never verified. */
export const DATA_UNVERIFIED = "data_unverified";

export const DATA_UNVERIFIED_MESSAGE =
  "The data of this import was not verified: its finalize did not report the check that every annexed key of the tree has an object of its declared size in the bucket, or it reported keys missing that no content-recovery report on record covers (ADR 0164: only an OpenNeuro mirror, and only for the keys an applied recovery run reported unrecoverable). Run the import's finalize again (nemar admin import openneuro <ds id> --phase finalize), which checks the bucket and reports it; for missing keys, run nemar admin rework annex content-recovery <on id> --apply first.";

/**
 * Does the approval refuse this dataset as `data_unverified`?
 *
 * A job whose recorded tree check found keys missing (`data_keys_missing`, ADR 0164) is refused
 * unless {@link partialDataCheckAllowed} says the gap is a mirror's, reported by content recovery;
 * this is asked for every dataset, so a deposit that is not a mirror never passes with a gap.
 *
 * Otherwise: only an `on` dataset whose import job's current attempt began after migration 0181
 * (it carries `attempt_started_at`, which no row had before) and has no recorded tree check. A job
 * older than that keeps the manual approval it has today; a dataset with no import job is not an
 * import.
 */
export async function importDataUnverified(db: D1Database, datasetId: string): Promise<boolean> {
  const check = await readJobCheck(db, datasetId);
  if (check === null) return false;
  if (check.gap) {
    return !(await partialDataCheckAllowed(db, datasetId, check.gap.missing, check.gap.tree));
  }
  if (!MIRROR_ID_RE.test(datasetId)) return false;
  return check.attemptStartedAt !== null && check.verifiedCommit === null;
}

/**
 * The paths NEMAR itself writes after an import, none of which holds annexed data: the CI
 * workflows (`.github/`), enrichment's `.nemar/` files but the privacy ledger, and `.bidsignore`.
 * Narrower than `isEnrichmentPath`, which also takes `participants.tsv`, a table a dataset's own
 * data may carry (ADR 0156).
 */
export function isNemarWrittenPath(path: string): boolean {
  if (path === LEDGER_REPO_PATH) return false;
  return path.startsWith(".github/") || path.startsWith(".nemar/") || path === ".bidsignore";
}

/** A change that names an annex key: a symlink or pointer file to an annex object, or a key itself. */
const ANNEX_KEY_IN_PATCH = /\.git\/annex\/objects\/|\/annex\/objects\/|\b[A-Z0-9]+E?-s\d+--/;

/**
 * Does the tree check of `verified` hold for `head`, the commit the screen read? Yes when they are
 * the same commit, or when `head` is a descendant of `verified` by at most
 * {@link COMPARE_COMMITS_MAX} commits whose every changed path is one NEMAR itself writes
 * ({@link isNemarWrittenPath}) and whose every change GitHub shows as a text diff naming no annex
 * object or key: an annexed symlink or pointer file, or a key change, is refused wherever it is,
 * and a change GitHub gives no diff for (binary, too large, a pure rename) cannot be read and is
 * refused too. Anything else, or a comparison GitHub could not give in full, is "no": the release
 * waits for an administrator. The publisher can also account for the text files it edits before
 * tagging, and retry the tag step if the comparison itself could not be read.
 */
export async function dataCoversHead(
  env: Bindings,
  datasetId: string,
  verified: string,
  head: string,
  options: { additionalPath?: (path: string) => boolean; failOnReadError?: boolean } = {},
): Promise<boolean> {
  if (verified === head) return true;
  const read = await githubRead(env, datasetId, `/compare/${verified}...${head}`);
  if (!read.ok && options.failOnReadError) throw new Error(read.refusal.message);
  if (!read.ok || read.status !== 200 || !isObject(read.body)) return false;
  const b = read.body;
  if (b.status !== "ahead") return false;
  if (typeof b.total_commits !== "number" || b.total_commits > COMPARE_COMMITS_MAX) return false;
  if (!Array.isArray(b.files) || b.files.length >= COMPARE_FILES_MAX) return false;
  return b.files.every((f) => {
    if (!isObject(f)) return false;
    const ok = (p: unknown) =>
      typeof p === "string" && (isNemarWrittenPath(p) || options.additionalPath?.(p) === true);
    if (!ok(f.filename)) return false;
    if (f.previous_filename !== undefined && !ok(f.previous_filename)) return false;
    // The diff is what says the change is text that names no annex object.
    return typeof f.patch === "string" && !ANNEX_KEY_IN_PATCH.test(f.patch);
  });
}

/**
 * The importer's hold words and the check for one, and the active-administrator test: declared in
 * `import-auto-ack.ts`, which needs them too, and re-exported here for every existing importer.
 */
export { IMPORTER_HOLD_PREFIX };

// ============================================================================
// The release
// ============================================================================

interface RequestRow extends DispatchableRequest {
  requested_by: number;
  approved_by: number | null;
  approval_requested_by: number | null;
  steps_completed: string | null;
  block_reason: string | null;
  /** The paced re-screen batch whose dispatch ran the stored screen, or null. */
  identifier_screen_batch_id: number | null;
  in_flight: number;
}

const REQUEST_COLUMNS = `id, status, last_error, updated_at, requested_by, approved_by,
  approval_requested_by, steps_completed, block_reason, identifier_screen_status,
  identifier_screen_report, identifier_screen_ack_at, identifier_screen_ack_by,
  identifier_screen_batch_id, ${approvalInFlightSql()} AS in_flight`;

async function readRequestInForce(db: D1Database, datasetId: string): Promise<RequestRow | null> {
  return db
    .prepare(`SELECT ${REQUEST_COLUMNS} ${ACTIVE_REQUEST_TAIL_SQL}`)
    .bind(datasetId)
    .first<RequestRow>();
}

/** The held detail of a mirror still short on time or unread recordings after its re-screen. */
export const TRANSIENT_SPENT_DETAIL_PREFIX = "screen_incomplete:";

/** Has this request's one automatic `action` (a re-screen, a re-dispatch) been spent? */
async function onceSpent(
  db: D1Database,
  action: string,
  datasetId: string,
  requestId: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS done FROM audit_log
        WHERE action = ? AND resource_id = ? AND json_extract(details, '$.request_id') = ? LIMIT 1`,
    )
    .bind(action, datasetId, requestId)
    .first<{ done: number }>();
  return row !== null;
}

/**
 * Spend this request's one automatic `action`: an audit row written only when none exists for the
 * request, in one statement, so two triggers racing cannot both spend it. True when this call did.
 */
async function claimOnce(
  db: D1Database,
  action: string,
  datasetId: string,
  requestId: number,
  details: Record<string, unknown>,
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
       SELECT ?, ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM audit_log
           WHERE action = ? AND resource_id = ? AND json_extract(details, '$.request_id') = ?)`,
    )
    .bind(
      ...auditLogParams({
        userId: null,
        action,
        resourceType: "dataset",
        resourceId: datasetId,
        details: JSON.stringify({ request_id: requestId, ...details }),
      }),
      action,
      datasetId,
      requestId,
    )
    .run();
  return (res.meta.changes ?? 0) === 1;
}

/**
 * Re-run the request's screen once; a second non-clear stays held. The one re-screen is shared by
 * every cause: a stale screen, a screen with no verdict, and a mirror short on time or unread
 * recordings (ADR 0157). For that transient gap only, a paced screen batch's screen counts as the
 * re-screen; a stale batch screen still gets its own.
 * The single re-screen is spent only by a screen that was dispatched: a start that failed (the
 * Worker could not mint a token, GitHub refused) or one the re-run guard refused (a fresh screen is
 * already running) leaves it for the next trigger. The guard is what keeps two triggers from both
 * dispatching one.
 */
async function rescreenOnce(
  env: Bindings,
  datasetId: string,
  requestId: number,
  trigger: ReleaseTrigger,
  why: string,
): Promise<ReleaseOutcome> {
  if (await onceSpent(env.DB, RESCREEN_AUDIT_ACTION, datasetId, requestId)) return "rescreen-spent";
  const failures = await env.DB.prepare(
    `SELECT COUNT(*) AS n,
            MIN(timestamp) < datetime('now', '-${RESCREEN_FAILED_WINDOW_HOURS} hours') AS expired
       FROM audit_log
      WHERE action = ? AND resource_id = ? AND json_extract(details, '$.request_id') = ?`,
  )
    .bind(RESCREEN_FAILED_AUDIT_ACTION, datasetId, requestId)
    .first<{ n: number; expired: number | null }>();
  if ((failures?.n ?? 0) >= RESCREEN_MAX_FAILED_STARTS || failures?.expired === 1) {
    return "rescreen-spent";
  }
  const ds = await env.DB.prepare("SELECT github_repo FROM datasets WHERE dataset_id = ?")
    .bind(datasetId)
    .first<{ github_repo: string | null }>();
  const started = await startIdentifierScreen(
    env,
    { requestId, datasetId, githubRepo: ds?.github_repo ?? null },
    RERUN_GUARD_SQL,
  );
  if (started === null) return "screen-pending";
  // A failed start is stored as the screen's `error` result, which the watchdog mails; it is
  // counted, so an outage spends the re-screen after a few (a guard-refused start, null above,
  // is not counted).
  if (started.kind === "failed") {
    try {
      await auditLogStatement(env.DB, {
        userId: null,
        action: RESCREEN_FAILED_AUDIT_ACTION,
        resourceType: "dataset",
        resourceId: datasetId,
        details: JSON.stringify({ request_id: requestId, trigger, why, error: started.error }),
      }).run();
    } catch (err) {
      console.error(
        `[import-release] could not count the failed re-screen of ${datasetId}: ${errorMessage(err)}`,
      );
    }
    return "rescreen-failed";
  }
  await claimOnce(env.DB, RESCREEN_AUDIT_ACTION, datasetId, requestId, { trigger, why });
  console.log(`[import-release] ${datasetId} request ${requestId}: re-screened (${why})`);
  return "rescreened";
}

/**
 * The checks every server dispatch of a mirror makes before it claims: the job, the data, the
 * screen with the run's attributed account, the review, the head and the data at the head. Returns
 * the account to attribute the run to, or why there is none.
 */
async function decideDispatch(
  env: Bindings,
  datasetId: string,
  request: RequestRow,
  trigger: ReleaseTrigger,
  gated: boolean,
  attributed: number,
): Promise<{ ok: true; review: ReviewGateResult } | { ok: false; outcome: ReleaseOutcome }> {
  const db = env.DB;
  const job = await db
    .prepare("SELECT status, data_verified_commit FROM import_jobs WHERE dataset_id = ?")
    .bind(datasetId)
    .first<{ status: string; data_verified_commit: string | null }>();
  if (!job || job.status !== "complete") return { ok: false, outcome: "job-not-complete" };
  if (job.data_verified_commit === null) return { ok: false, outcome: "data-unverified" };
  if (!(await isActiveAdmin(db, attributed))) return { ok: false, outcome: "clicker-not-admin" };
  // A run that has started publishing passed its gates when it started (the orchestrator skips
  // them for it too); its review result is not asked again.
  if (!gated) return { ok: true, review: { ok: true, state: "n/a" } };

  // The same state rule the route and the orchestrator apply, for the account the run is
  // attributed to: never a way past it.
  const state = screenStateGate(datasetId, request, false, attributed);
  if (!state.ok) return { ok: false, outcome: "gate-refused" };
  const review = await evaluateApprovalReviewGate(env, {
    requestId: request.id,
    datasetId,
    approverId: attributed,
    requireRow: true,
  });
  if (!review.ok) return { ok: false, outcome: "gate-refused" };

  const head = await verifyScreenHead(env, datasetId, request);
  if (!head.ok) {
    if (head.refusal.gate === "stale") {
      return {
        ok: false,
        outcome: await rescreenOnce(env, datasetId, request.id, trigger, "stale"),
      };
    }
    return { ok: false, outcome: "head-unverified" };
  }
  const screened = readStoredReport(request.identifier_screen_report)?.head;
  if (!screened || !(await dataCoversHead(env, datasetId, job.data_verified_commit, screened))) {
    return { ok: false, outcome: "data-moved" };
  }
  return { ok: true, review };
}

/**
 * Publish a held mirror import if every gate is clear now. Never throws; the outcome is a word.
 */
export async function releaseHeldImport(
  env: Bindings,
  datasetId: string,
  trigger: ReleaseTrigger,
): Promise<ReleaseOutcome> {
  const outcome = await decideRelease(env, datasetId, trigger);
  logHeld(datasetId, trigger, outcome);
  await stampOutcomeCause(env, datasetId, outcome);
  return outcome;
}

/**
 * The held cause each holding outcome names (ADR 0157); the outcome itself is the stamp's detail.
 * `acknowledgment-needed` is absent: the automatic acknowledgment stamps the screen's own cause. An
 * outcome absent here, and not a dispatch refusal, holds nothing or says nothing new (in flight,
 * not yet, not here, an error).
 */
const OUTCOME_CAUSES: Partial<Record<ReleaseOutcome, HeldCause>> = {
  "screen-blocks": "direct-identifier",
  "importer-held": "scrub-needed",
  rescreened: "screen-missing",
  "rescreen-spent": "screen-missing",
  "rescreen-failed": "screen-missing",
  "head-unverified": "screen-missing",
  "job-not-complete": "release-gate",
  "data-unverified": "release-gate",
  "data-moved": "release-gate",
  "clicker-not-admin": "release-gate",
  "gate-refused": "release-gate",
};

/** The cause of a holding outcome, or null for one that holds nothing new. */
export function causeOfOutcome(outcome: ReleaseOutcome): HeldCause | null {
  if (outcome.startsWith("dispatch-")) return "release-gate";
  return OUTCOME_CAUSES[outcome] ?? null;
}

/** Stamp the cause of a holding outcome on the request in force. Never throws. */
async function stampOutcomeCause(
  env: Bindings,
  datasetId: string,
  outcome: ReleaseOutcome,
): Promise<void> {
  const cause = causeOfOutcome(outcome);
  if (cause === null || !MIRROR_ID_RE.test(datasetId) || isNonProductionEnv(env)) return;
  try {
    const row = await env.DB.prepare(`SELECT id ${ACTIVE_REQUEST_TAIL_SQL}`)
      .bind(datasetId)
      .first<{ id: number }>();
    // A re-screen is waiting for a verdict, not a refusal: the tick takes the request again.
    const detail = outcome === "rescreened" ? `${RETRY_DETAIL_PREFIX} rescreened` : outcome;
    if (row) await stampHeldCause(env.DB, row.id, cause, detail);
  } catch (err) {
    console.error(`[import-release] held cause of ${datasetId}: ${errorMessage(err)}`);
  }
}

/**
 * Outcomes that say nothing is wrong, only not yet or not here: not logged, so a log line is always
 * a request someone may need to look at. `released` and `rescreened` log their own line, `error` its
 * cause.
 */
const QUIET_OUTCOMES: ReadonlySet<ReleaseOutcome> = new Set<ReleaseOutcome>([
  "released",
  "rescreened",
  "error",
  "non-production",
  "not-mirror",
  "in-flight",
  "screen-pending",
]);

/** Every outcome that holds a request for a reason is logged with the dataset and the reason. */
function logHeld(datasetId: string, trigger: ReleaseTrigger, outcome: ReleaseOutcome): void {
  if (QUIET_OUTCOMES.has(outcome)) return;
  console.log(`[import-release] ${datasetId} (${trigger}): held, ${outcome}`);
}

async function decideRelease(
  env: Bindings,
  datasetId: string,
  trigger: ReleaseTrigger,
): Promise<ReleaseOutcome> {
  if (isNonProductionEnv(env)) return "non-production";
  if (!MIRROR_ID_RE.test(datasetId)) return "not-mirror";
  try {
    let request = await readRequestInForce(env.DB, datasetId);
    if (!request) return "no-request";
    if (request.status !== "requested") return "not-requested";
    if (request.in_flight === 1) return "in-flight";
    // The importer held this attempt's publication: only a person's approval publishes it.
    if (await importerHeld(env.DB, datasetId)) return "importer-held";

    // Who the run is attributed to follows from the screen's gate.
    const gate = screenGate(
      readStoredState(request.identifier_screen_status) as ScreenState | null,
    );
    let attributed: number;
    switch (gate) {
      case "wait":
        return "screen-pending";
      case "blocks":
        return "screen-blocks";
      case "rerun": {
        // The screen did not report or failed: one automatic re-run per request, only for an
        // import whose data is in place (a re-run costs a workflow run).
        const job = await env.DB.prepare(
          "SELECT status, data_verified_commit FROM import_jobs WHERE dataset_id = ?",
        )
          .bind(datasetId)
          .first<{ status: string; data_verified_commit: string | null }>();
        if (!job || job.status !== "complete") return "job-not-complete";
        if (job.data_verified_commit === null) return "data-unverified";
        return rescreenOnce(env, datasetId, request.id, trigger, "no-verdict");
      }
      case "acknowledge": {
        if (
          request.identifier_screen_ack_at !== null &&
          request.identifier_screen_ack_by !== null
        ) {
          attributed = request.identifier_screen_ack_by;
          break;
        }
        // Nobody acknowledged it: the server's own acknowledgment, for what the batch rule covers
        // on a public upstream (ADR 0157). Recorded under `requested_by`; anything else is held,
        // its cause stamped.
        const auto = await autoAcknowledgeMirror(env, datasetId, request);
        if (auto.kind === "stale")
          return rescreenOnce(env, datasetId, request.id, trigger, "stale");
        // Short on time or unread recordings, and nothing else holds it: the request's one
        // re-screen, if it is not spent. A paced batch's screen (`identifier_screen_batch_id`) was
        // that re-screen already. Once spent, it is held for a person and never re-screened again.
        if (auto.kind === "transient") {
          const requestId = request.id;
          const heldAfterRescreen = async (): Promise<ReleaseOutcome> => {
            const detail = `${TRANSIENT_SPENT_DETAIL_PREFIX} ${auto.reasons.join("+")}, re-screened`;
            await stampHeldCause(env.DB, requestId, "no-rule", detail);
            return "acknowledgment-needed";
          };
          if (
            request.identifier_screen_batch_id !== null ||
            (await onceSpent(env.DB, RESCREEN_AUDIT_ACTION, datasetId, request.id))
          ) {
            return heldAfterRescreen();
          }
          const outcome = await rescreenOnce(env, datasetId, request.id, trigger, "transient");
          // Its starts failed too often: spent all the same.
          return outcome === "rescreen-spent" ? heldAfterRescreen() : outcome;
        }
        if (auto.kind !== "acknowledged") return "acknowledgment-needed";
        // The gates below read the acknowledgment from the row, as the orchestrator will.
        const acked = await readRequestInForce(env.DB, datasetId);
        if (!acked || acked.id !== request.id || acked.identifier_screen_ack_by !== auto.clicker) {
          return "acknowledgment-needed";
        }
        request = acked;
        attributed = auto.clicker;
        break;
      }
      case "clear":
        attributed = request.requested_by;
        break;
    }

    const decided = await decideDispatch(env, datasetId, request, trigger, true, attributed);
    if (!decided.ok) return decided.outcome;
    return dispatch(env, datasetId, request, trigger, attributed, {
      resume: false,
      gated: true,
      review: decided.review,
      action: RELEASE_AUDIT_ACTION,
      record: true,
    });
  } catch (err) {
    console.error(`[import-release] ${datasetId} (${trigger}): ${errorMessage(err)}`);
    return "error";
  }
}

async function dispatch(
  env: Bindings,
  datasetId: string,
  request: RequestRow,
  trigger: ReleaseTrigger,
  attributed: number,
  opts: {
    resume: boolean;
    gated: boolean;
    review: ReviewGateResult;
    /** The audit action this dispatch is recorded under. */
    action: string;
    /** False when the action's row was written before the dispatch, as its claim. */
    record: boolean;
  },
): Promise<ReleaseOutcome> {
  const { resume, gated, review, action } = opts;
  const answer = await claimAndDispatchApproval(env, {
    datasetId,
    request,
    clicker: { id: attributed },
    resume,
    environment: approvalDispatchEnvironment(env),
    contentGate: gated
      ? approvalContentGate(env, { datasetId, request, approverId: attributed, review })
      : null,
    auditDetails: { via: action, trigger },
  });
  if (answer.status !== 202) {
    const code = typeof answer.body.error === "string" ? answer.body.error : "refused";
    // Another trigger claimed the run between the read and the claim: the same state the read
    // would have shown as in flight, so not a refusal, a release gate or a warning.
    if (code === "already_in_flight") return "in-flight";
    console.warn(`[import-release] ${datasetId} request ${request.id}: dispatch ${code}`);
    return `dispatch-${code}`;
  }
  if (!opts.record) {
    console.log(`[import-release] ${datasetId} request ${request.id}: dispatched (${trigger})`);
    return "released";
  }
  try {
    await auditLogStatement(env.DB, {
      userId: null,
      action,
      resourceType: "dataset",
      resourceId: datasetId,
      details: JSON.stringify({
        request_id: request.id,
        trigger,
        attributed_to: attributed,
        resume,
      }),
    }).run();
  } catch (err) {
    console.error(`[import-release] audit write for ${datasetId} failed: ${errorMessage(err)}`);
  }
  console.log(`[import-release] ${datasetId} request ${request.id}: dispatched (${trigger})`);
  return "released";
}

// ============================================================================
// Re-dispatch of a lapsed, errored server run
// ============================================================================

/** The request's run was started by the server's release (an `import_auto_release` row names it). */
async function serverStarted(db: D1Database, datasetId: string, requestId: number) {
  return onceSpent(db, RELEASE_AUDIT_ACTION, datasetId, requestId);
}

/**
 * Re-dispatch, once, a mirror request left `approving` whose lease lapsed after a step errored,
 * ONLY when the server's release started the run (an `import_auto_release` audit row for the
 * request): a run a person started at a terminal or on the website is theirs to resume. The
 * executor resumes from `steps_completed`. Attributed to the run's approver of record, which must
 * still be an active administrator; a run that has not started publishing is gated again. The
 * single re-dispatch is claimed (an `import_auto_redispatch` row written only when none exists)
 * BEFORE the dispatch, so an unconfirmed dispatch or a lost audit write can never let a later tick
 * dispatch again.
 */
export async function redispatchLapsedRun(
  env: Bindings,
  datasetId: string,
): Promise<ReleaseOutcome> {
  if (isNonProductionEnv(env)) return "non-production";
  if (!MIRROR_ID_RE.test(datasetId)) return "not-mirror";
  let outcome: ReleaseOutcome;
  try {
    outcome = await decideRedispatch(env, datasetId);
  } catch (err) {
    console.error(`[import-release] re-dispatch of ${datasetId}: ${errorMessage(err)}`);
    return "error";
  }
  logHeld(datasetId, "redispatch", outcome);
  return outcome;
}

async function decideRedispatch(env: Bindings, datasetId: string): Promise<ReleaseOutcome> {
  const request = await readRequestInForce(env.DB, datasetId);
  if (!request) return "no-request";
  if (request.status !== "approving" || request.last_error === null) return "not-requested";
  if (request.in_flight === 1) return "in-flight";
  if (!(await serverStarted(env.DB, datasetId, request.id))) return "not-server-started";
  if (await onceSpent(env.DB, REDISPATCH_AUDIT_ACTION, datasetId, request.id)) {
    return "redispatch-spent";
  }
  const attributed = request.approved_by ?? request.approval_requested_by ?? request.requested_by;
  const gated = publishingStanding(request) !== "publishing";
  const decided = await decideDispatch(env, datasetId, request, "redispatch", gated, attributed);
  if (!decided.ok) return decided.outcome;
  if (
    !(await claimOnce(env.DB, REDISPATCH_AUDIT_ACTION, datasetId, request.id, {
      trigger: "redispatch",
      attributed_to: attributed,
      resume: true,
    }))
  ) {
    return "redispatch-spent";
  }
  return dispatch(env, datasetId, request, "redispatch", attributed, {
    resume: true,
    gated,
    review: decided.review,
    action: REDISPATCH_AUDIT_ACTION,
    record: false,
  });
}

// ============================================================================
// BIDS validation: a mirror skips it (ADR 0179)
// ============================================================================

interface BidsBlockedCandidate {
  id: number;
  dataset_id: string;
  block_reason: string;
  anonymous: number | null;
  updated_at: string;
  github_repo: string | null;
  source: string | null;
  is_exemplar: number | null;
}

/** The request as it was read, as a WHERE clause, so a verdict about it never lands on another. */
const AS_READ_SQL =
  "id = ? AND status = 'blocked' AND anonymous IS ? AND block_reason IS ? AND updated_at IS ?";

/**
 * Release mirror requests blocked on BIDS validation (ADR 0179). An OpenNeuro mirror skips NEMAR's
 * own validation: a request blocked on any of its reasons (`bids_validation_pending`,
 * `bids_validation_in_progress`, `bids_validation_failed`, the last one a hold an earlier rule put
 * there) goes back to `requested` and its identifier screen starts, as an unblock always has. No
 * run is read, so a validation that fails, never runs or cannot be read never holds a mirror. What
 * still applies is the submission gate (`checkSubmissionGate`): a mirror is exempt from the
 * minimums, so for a native request it reads nothing, and an anonymous one is still released only
 * on a blind it verified (a token that cannot be had leaves that one blocked for the next try).
 *
 * Rotated as the release half is, by `auto_release_tried_at` (the sweep's last try of the request,
 * migration 0181), stamped on every request it reads whatever the outcome: a request left blocked
 * goes to the back, so {@link BIDS_RELEASE_LIMIT} requests that stay blocked never starve the ones
 * behind them. Never tried comes first. A request released to `requested` has the stamp cleared,
 * so the release half takes it first.
 */
export async function releaseBidsBlockedMirrors(
  env: Bindings,
): Promise<{ checked: number; unblocked: number; errors: number }> {
  const tally = { checked: 0, unblocked: 0, errors: 0 };
  if (isNonProductionEnv(env)) return tally;
  const db = env.DB;
  const reasons = BIDS_VALIDATION_BLOCK_REASONS.map((r) => `'${r}'`).join(", ");
  const rows = (
    await db
      .prepare(
        `SELECT pr.id, pr.dataset_id, pr.block_reason, pr.anonymous, pr.updated_at,
                d.github_repo, d.source, d.is_exemplar
           FROM publication_requests pr JOIN datasets d ON d.dataset_id = pr.dataset_id
          WHERE pr.status = 'blocked' AND pr.block_reason IN (${reasons})
            AND pr.dataset_id LIKE 'on%'
          ORDER BY pr.auto_release_tried_at IS NOT NULL, pr.auto_release_tried_at ASC,
                   pr.updated_at ASC
          LIMIT ?`,
      )
      .bind(BIDS_RELEASE_LIMIT)
      .all<BidsBlockedCandidate>()
  ).results.filter((r) => MIRROR_ID_RE.test(r.dataset_id));
  if (rows.length === 0) return tally;
  // Only an anonymous request's blind check reads the repository; a token that cannot be had
  // holds that one alone, never a native mirror.
  let pat: string | null = null;
  try {
    pat = await getDatasetsToken(env);
  } catch (err) {
    console.error(`[import-release] BIDS release: no GitHub token: ${errorMessage(err)}`);
  }
  for (const row of rows) {
    tally.checked++;
    // Its own fault: a failed stamp costs this request its place in the rotation, never the rest.
    try {
      await db
        .prepare(
          "UPDATE publication_requests SET auto_release_tried_at = datetime('now') WHERE id = ?",
        )
        .bind(row.id)
        .run();
    } catch (err) {
      tally.errors++;
      console.error(
        `[import-release] could not stamp the BIDS release of ${row.dataset_id}: ${errorMessage(err)}`,
      );
    }
    // A row whose `source` disagrees with its `on` id is not a mirror (ADR 0164): its block stands.
    if (bidsValidationGatesPublication(row)) continue;
    const repoName = row.github_repo?.split("/")[1];
    if (!repoName) continue;
    try {
      const gate = await checkSubmissionGate({
        datasetId: row.dataset_id,
        repoName,
        pat,
        dataset: row,
        anonymous: row.anonymous === 1,
        caller: "publish-sweep",
      });
      // Not clear only for an anonymous request: the daily sweep re-blocks a blind that names
      // someone with its reasons; one that could not be read waits for the next try.
      if (gate.kind !== "clear") continue;
      const asRead = [row.id, row.anonymous, row.block_reason, row.updated_at];
      const upd = await db
        .prepare(
          `UPDATE publication_requests
              SET status = 'requested', block_reason = NULL, min_requirements_reasons = NULL,
                  prescreen_status = NULL, prescreen_nonce = NULL,
                  prescreen_issue_url = NULL, prescreen_reasons = NULL,
                  ${RESET_SCREEN_COLUMNS_SQL},
                  auto_release_tried_at = NULL,
                  updated_at = datetime('now')
            WHERE ${AS_READ_SQL}`,
        )
        .bind(...asRead)
        .run();
      if ((upd.meta.changes ?? 0) === 0) continue;
      tally.unblocked++;
      console.log(
        `[import-release] ${row.dataset_id}: OpenNeuro mirror, BIDS validation skipped (ADR 0179); request ${row.id} ${row.block_reason} -> requested`,
      );
      await startScreenAndNotify(env, {
        requestId: row.id,
        datasetId: row.dataset_id,
        githubRepo: row.github_repo,
      });
    } catch (err) {
      tally.errors++;
      console.error(`[import-release] BIDS release of ${row.dataset_id}: ${errorMessage(err)}`);
    }
  }
  return tally;
}

// ============================================================================
// The release sweep, on its own cron
// ============================================================================

export interface HeldImportSweepResult {
  skipped: boolean;
  bids: { checked: number; unblocked: number; errors: number };
  tried: number;
  released: number;
  redispatched: number;
  errors: number;
}

/**
 * The release sweep (production only, {@link HELD_IMPORT_SWEEP_CRON}): the release of mirror
 * requests blocked on BIDS validation (ADR 0179), then up to
 * {@link RELEASE_SWEEP_LIMIT} held mirror requests whose job is complete and whose data is verified
 * and whose screen can lead somewhere (a clear verdict, an acknowledged one, or one that asks for
 * the re-run not yet spent), then up to {@link REDISPATCH_SWEEP_LIMIT} lapsed, errored server
 * runs. Never throws.
 */
export async function sweepHeldImports(env: Bindings): Promise<HeldImportSweepResult> {
  const result: HeldImportSweepResult = {
    skipped: false,
    bids: { checked: 0, unblocked: 0, errors: 0 },
    tried: 0,
    released: 0,
    redispatched: 0,
    errors: 0,
  };
  if (isNonProductionEnv(env)) {
    result.skipped = true;
    return result;
  }
  try {
    result.bids = await releaseBidsBlockedMirrors(env);
  } catch (err) {
    result.errors++;
    console.error(`[import-release] BIDS release failed: ${errorMessage(err)}`);
  }
  try {
    // Rotated by the last attempt (`auto_release_tried_at`, migration 0181): a request whose
    // outcome cannot change soon (an acknowledgment nobody gave, a check of another commit) goes to
    // the back once tried, so it never holds the window against the requests behind it. Never tried
    // comes first. `updated_at` is not touched: it is the approval's heartbeat.
    // `+h.status` keeps SQLite on the dataset's index: by status it reads every denied request each time.
    const held = await env.DB.prepare(
      `SELECT pr.id, pr.dataset_id FROM publication_requests pr
         JOIN import_jobs j ON j.dataset_id = pr.dataset_id
        WHERE pr.status = 'requested' AND pr.dataset_id LIKE 'on%'
          AND j.status = 'complete' AND j.data_verified_commit IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM publication_requests h
             WHERE h.dataset_id = pr.dataset_id AND +h.status = 'denied'
               AND substr(h.denied_reason, 1, ${IMPORTER_HOLD_PREFIX.length}) = '${IMPORTER_HOLD_PREFIX}'
               AND j.attempt_started_at IS NOT NULL AND h.requested_at >= j.attempt_started_at)
          AND (pr.identifier_screen_status IN ('clean', 'dates-only', 'no-recordings')
               OR pr.identifier_screen_ack_at IS NOT NULL
               -- ADR 0157: a screen awaiting an acknowledgment the server has not decided, whose
               -- cause was stamped before the screen it now holds (as heldCauseOf reads it), or
               -- that could not be decided because a read failed (a detail that starts 'retry:'),
               -- at most every six hours. A refusal on what was read is final until the screen
               -- changes, which clears or outdates the cause; a license-unknown hold stamped
               -- before the recorded OpenNeuro snapshots were read is the exception ("An OpenNeuro
               -- mirror's license is its upstream's"), evaluated again once.
               OR (pr.identifier_screen_status IN (${ACKNOWLEDGE_STATES_SQL})
                   AND pr.identifier_screen_ack_at IS NULL
                   AND (pr.held_cause IS NULL
                        OR pr.held_at < pr.identifier_screen_at
                        OR (pr.held_cause = 'license-unknown'
                            AND pr.held_detail LIKE '${LEGACY_NO_SNAPSHOT_DETAIL_PREFIX}%')
                        OR (substr(pr.held_detail, 1, ${RETRY_DETAIL_PREFIX.length}) = '${RETRY_DETAIL_PREFIX}'
                            AND (pr.auto_release_tried_at IS NULL
                                 OR pr.auto_release_tried_at < datetime('now', '-${AUTO_ACK_RETRY_HOURS} hours')))))
               OR ((pr.identifier_screen_status IS NULL
                    OR pr.identifier_screen_status IN ('error', 'unreported'))
                   AND NOT EXISTS (
                     SELECT 1 FROM audit_log a
                      WHERE a.action = '${RESCREEN_AUDIT_ACTION}' AND a.resource_id = pr.dataset_id
                        AND json_extract(a.details, '$.request_id') = pr.id)))
        ORDER BY pr.auto_release_tried_at IS NOT NULL, pr.auto_release_tried_at ASC,
                 pr.requested_at ASC
        LIMIT ?`,
    )
      .bind(RELEASE_SWEEP_LIMIT)
      .all<{ id: number; dataset_id: string }>();
    for (const row of held.results) {
      result.tried++;
      // Its own fault: a failed stamp costs this request its place in the rotation, never the
      // rest of the sweep.
      try {
        await env.DB.prepare(
          "UPDATE publication_requests SET auto_release_tried_at = datetime('now') WHERE id = ?",
        )
          .bind(row.id)
          .run();
      } catch (err) {
        result.errors++;
        console.error(
          `[import-release] could not stamp the try of ${row.dataset_id}: ${errorMessage(err)}`,
        );
      }
      const outcome = await releaseHeldImport(env, row.dataset_id, "sweep");
      if (outcome === "released") result.released++;
      else if (outcome === "error") result.errors++;
    }
  } catch (err) {
    result.errors++;
    console.error(`[import-release] held query failed: ${errorMessage(err)}`);
  }
  try {
    const lapsed = await env.DB.prepare(
      `SELECT pr.dataset_id FROM publication_requests pr
         JOIN import_jobs j ON j.dataset_id = pr.dataset_id
        WHERE pr.status = 'approving' AND pr.dataset_id LIKE 'on%'
          AND pr.last_error IS NOT NULL AND NOT ${approvalInFlightSql("pr.")}
          AND j.status = 'complete'
          AND EXISTS (
            SELECT 1 FROM audit_log r
             WHERE r.action = '${RELEASE_AUDIT_ACTION}' AND r.resource_id = pr.dataset_id
               AND json_extract(r.details, '$.request_id') = pr.id)
          AND NOT EXISTS (
            SELECT 1 FROM audit_log a
             WHERE a.action = '${REDISPATCH_AUDIT_ACTION}' AND a.resource_id = pr.dataset_id
               AND json_extract(a.details, '$.request_id') = pr.id)
        ORDER BY pr.updated_at ASC LIMIT ?`,
    )
      .bind(REDISPATCH_SWEEP_LIMIT)
      .all<{ dataset_id: string }>();
    for (const row of lapsed.results) {
      const outcome = await redispatchLapsedRun(env, row.dataset_id);
      if (outcome === "released") result.redispatched++;
      else if (outcome === "error") result.errors++;
    }
  } catch (err) {
    result.errors++;
    console.error(`[import-release] lapsed-run query failed: ${errorMessage(err)}`);
  }
  return result;
}
