/**
 * Consistent retry engine + blocklist for OpenNeuro imports (epic #967 Phase
 * 2, issue #969).
 *
 * A prod-only daily cron sweep (see index.ts scheduled()) that:
 *   1. Reclassifies falsely-`complete` import_jobs rows (S3 objects
 *      missing/0-byte, the #967 bug) to `incomplete`, bounded and resumable
 *      via `integrity_checked_at` (reclassifyCompleteRows).
 *   2. Retries every `incomplete` / `failed` / `quarantined`-but-not-human-
 *      review row on a backed-off ~2-week window by re-dispatching
 *      onboard-openneuro.yml (sweepImportRetries), within the dispatch budget
 *      the auto-import tick also obeys (ADR 0158); the tick sends the first
 *      retry of a failure itself (runFastFirstRetries).
 *   3. Blocklists a row whose OpenNeuro source stays inaccessible past the
 *      window, and re-checks blocklisted rows on a slow cadence so access
 *      restoration auto-resumes the import.
 *
 * Execution model: the copy itself is a server-side S3 copy running in
 * GitHub Actions (batchServerSideCopy, src/lib/s3-server-copy.ts) -- this
 * Worker cron only DISPATCHES that workflow (dispatchOnboard, one id each); it
 * never copies bytes itself and there is no Hallu path.
 *
 * Decision functions are pure and separated from I/O (mirrors
 * pickEligibleDatasets/decideAutoImportGate in auto-import.ts and
 * decideArchiveRetry in archive-retry.ts) so the retry/blocklist/backoff
 * logic is exhaustively unit-tested without D1 or GitHub.
 */

import { OPENNEURO_MIRROR_LAG_MARKER } from "../../../shared/import-markers.js";
import { UPSTREAM_REFUSAL_PHRASE } from "../../../shared/upstream-refusal.js";
import { auditLogStatement } from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import {
  GitHubRefusal,
  dispatchOnboard,
  isClientRefusal,
  parseSqliteUtc,
  readDispatchBudget,
  recordBackoff,
} from "./auto-import.js";
import { stampDatasetIntegrity } from "./dataset-metadata-columns.js";
import { isMailConfigured, resolveEmailConfig, sendOpenNeuroMaintainerReport } from "./email.js";
import { isNonProductionEnv } from "./environment.js";
import { getDatasetsToken } from "./github-auth.js";
import { classifyImportFailure, isDeterministicScrubRefusal } from "./import-failure-cause.js";
import {
  type ImportFailureIssueDeps,
  fileImportFailureIssueIfNeeded,
} from "./import-failure-issue.js";
import { mirrorGapCovered } from "./import-gap.js";
import type { DatasetVersionIntegrityResult } from "./import-integrity.js";
import {
  ManifestTooLargeError,
  SCHEDULED_VERSION_READ,
  integrityAuditSummary,
  verifyImportJobS3,
} from "./import-integrity.js";
import {
  ATTEMPT_START_SET_SQL,
  NOT_FOUND_UPSTREAM_NOTE_SQL,
  OPENNEURO_UPSTREAM_MARKER,
  attemptStartedAfterFailureSql,
  classifyQuarantineCause,
  notFoundUpstreamNote,
  quarantineNote,
} from "./import-recovery.js";

/** ~2 weeks: the window an incomplete/failed import is retried before an
 *  upstream-inaccessible row is parked on the blocklist. */
export const RETRY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Exponential-ish backoff between re-dispatches, capped at 48h so a
 *  long-stuck dataset still gets re-tried a few times a week inside the
 *  2-week window rather than falling silent. */
const RETRY_BACKOFF_BASE_MS = 6 * 60 * 60 * 1000;
const RETRY_BACKOFF_CAP_MS = 48 * 60 * 60 * 1000;
/** A rate safeguard on GitHub dispatches per sweep tick, not a pace (ADR 0158). GitHub's
 *  secondary rate limit (403) fires on a burst of API calls in a short window regardless of the
 *  primary quota headroom; a large retry backlog dispatching all at once would trip it, so this
 *  bounds how many onboard-openneuro dispatches one daily sweep can fire, leaving the rest for the
 *  next one. 25 is the candidate batch ({@link IMPORT_RETRY_BATCH}), so a full batch can go. */
export const MAX_RECOVERY_DISPATCHES_PER_TICK = 25;
/** Slow re-verify cadence for blocklisted rows -- cheap (S3 listing only, no
 *  GitHub dispatch), so this can be gentler than the active retry backoff. */
export const BLOCKLIST_RECHECK_MS = 3 * 24 * 60 * 60 * 1000;
/** Bounded batch for both the reclassification sweep and each candidate
 *  query, so one tick stays cheap and resumable. */
export const RECLASSIFY_BATCH = 10;
export const IMPORT_RETRY_BATCH = 25;

/** Exponential backoff before the Nth re-dispatch (N = recoveryAttempts after
 *  incrementing), capped at RETRY_BACKOFF_CAP_MS. Exported for tests. */
export function retryBackoffMs(attempt: number): number {
  return Math.min(RETRY_BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1), RETRY_BACKOFF_CAP_MS);
}

export type RetryDecision =
  | { action: "recover" }
  | {
      action: "blocklist";
      reason:
        | "upstream_403_after_window"
        | "no_source"
        | "identifier_scrub_refused"
        | "upstream_moved"
        | "annex_uuid_conflict"
        | "mirror_lag";
    }
  | { action: "dispatch"; nextRecoveryAttempt: number; nextRetryAt: number };

/**
 * Core per-candidate decision, first match wins:
 *   1. Verified complete now (upstream came back, a prior dispatch landed
 *      after the row was queried) -> recover, no dispatch.
 *   2. No source_id at all -> nothing can ever be dispatched -> blocklist
 *      immediately (`no_source`), independent of the window. Defensive: not
 *      currently reachable given import_jobs.source_id is TEXT NOT NULL
 *      (migration 0044) and every write path validates it non-empty; kept so
 *      the function still has a sane, terminal answer if that constraint
 *      ever weakens instead of dispatching with an empty source_id.
 *   3. A refusal no retry can clear -> blocklist at once, whatever the
 *      window: a deterministic scrub refusal (`identifier_scrub_refused`), an
 *      upstream move of a released mirror (`upstream_moved`), an annex-uuid
 *      conflict (`annex_uuid_conflict`).
 *   4. Past the window AND upstream-inaccessible -> park on the blocklist
 *      (`upstream_403_after_window`) instead of dispatching forever against a
 *      dataset OpenNeuro itself can't serve.
 *   5. Past the window AND still refused for a mirror lag (ADR 0111 decision
 *      10) -> park as `mirror_lag`. A lag is transient and retried, but a tag
 *      that has not reached OpenNeuro's GitHub mirror in 14 days is not going
 *      to by itself; the sweep files one admin issue when it parks one (lead
 *      ruling, 2026-10-23). The window starts at the engine's first retry of
 *      the row (see retryCandidateInput).
 *   6. Anything else -> dispatch (bump recovery_attempts, backoff).
 *
 * Pure -- `firstIncompleteAtMs` and `now` are both resolved by the caller
 * (COALESCE(first_incomplete_at, now) parsed to epoch ms) so the window
 * boundary is exact and independently testable.
 */
export function decideRetryAction(args: {
  now: number;
  verified: { complete: boolean };
  firstIncompleteAtMs: number;
  lastError: string | null;
  recoveryAttempts: number;
  hasSourceId: boolean;
}): RetryDecision {
  if (args.verified.complete) return { action: "recover" };
  if (!args.hasSourceId) return { action: "blocklist", reason: "no_source" };
  // A refusal of the import's identifier scrub that a retry cannot clear (ADR 0089): parked for a
  // person instead of re-dispatched to refuse again. The blocklist's slow re-check still recovers
  // the row if the import is completed another way (a host with a larger bound, say).
  if (isDeterministicScrubRefusal(args.lastError)) {
    return { action: "blocklist", reason: "identifier_scrub_refused" };
  }
  // Two more failures a retry cannot clear, parked the same way and read through the classifier, so
  // the park and the tracking issue's label never disagree about what the message says:
  //   - a released mirror whose upstream moved (ADR 0111 decision 10): moving it to the new tag is a
  //     re-pull's job, and every re-dispatch refuses again before writing anything;
  //   - a bucket annex-uuid the dataset's git-annex branch does not record as nemar-s3 (#1320, lead
  //     ruling 2026-10-23): every attempt fails the same way and burns retry budget a transient
  //     failure needs.
  // classifyRecovery has no rule for either marker: a failure callback usually quarantines the row
  // first by the dataset's state (has_doi for a released mirror, not_found_dataset or an orphan for
  // a first import), and a quarantined row is no candidate unless it carries the upstream or the
  // mirror-lag marker. This park is the backstop for a `failed` or `incomplete` row that still
  // carries one of these messages and so reaches the sweep.
  const cause = classifyImportFailure({ stage: "prepare", lastError: args.lastError }).cause;
  if (cause === "upstream_moved") return { action: "blocklist", reason: "upstream_moved" };
  if (cause === "annex_uuid_conflict") {
    return { action: "blocklist", reason: "annex_uuid_conflict" };
  }

  const upstreamInaccessible = (args.lastError ?? "").includes(OPENNEURO_UPSTREAM_MARKER);
  const pastWindow = args.now - args.firstIncompleteAtMs >= RETRY_WINDOW_MS;
  if (pastWindow && upstreamInaccessible) {
    return { action: "blocklist", reason: "upstream_403_after_window" };
  }
  if (pastWindow && isMirrorLag(args.lastError)) {
    return { action: "blocklist", reason: "mirror_lag" };
  }

  const nextRecoveryAttempt = args.recoveryAttempts + 1;
  return {
    action: "dispatch",
    nextRecoveryAttempt,
    nextRetryAt: args.now + retryBackoffMs(nextRecoveryAttempt),
  };
}

/** True when `last_error` carries the tag pin's mirror-lag refusal (ADR 0111 decision 10). */
export function isMirrorLag(lastError: string | null | undefined): boolean {
  return (lastError ?? "").includes(OPENNEURO_MIRROR_LAG_MARKER);
}

export interface RetryCandidateInput {
  datasetId: string;
  sourceId: string | null;
  verified: { complete: boolean };
  firstIncompleteAtMs: number;
  lastError: string | null;
  recoveryAttempts: number;
}

export interface RetryPlanItem {
  datasetId: string;
  sourceId: string | null;
  decision: RetryDecision;
}

/**
 * Apply {@link decideRetryAction} across a tick's already-verified candidates
 * AND enforce the per-tick dispatch cap in one pure pass. A candidate whose
 * decision is `dispatch` but the cap is already spent is simply omitted from
 * the plan -- its D1 row is left untouched (next_retry_at unchanged), so it's
 * picked up again on the next tick. Pure -- no I/O, exhaustively testable.
 */
export function planRetryTick(
  candidates: RetryCandidateInput[],
  opts: { now: number; maxDispatches: number },
): RetryPlanItem[] {
  let dispatchCount = 0;
  const plan: RetryPlanItem[] = [];
  for (const c of candidates) {
    const decision = decideRetryAction({
      now: opts.now,
      verified: c.verified,
      firstIncompleteAtMs: c.firstIncompleteAtMs,
      lastError: c.lastError,
      recoveryAttempts: c.recoveryAttempts,
      hasSourceId: Boolean(c.sourceId),
    });
    if (decision.action === "dispatch") {
      if (dispatchCount >= opts.maxDispatches) continue; // deferred to next tick
      dispatchCount++;
    }
    plan.push({ datasetId: c.datasetId, sourceId: c.sourceId, decision });
  }
  return plan;
}

/**
 * Gate for the OpenNeuro maintainer report send. `alreadyNotified` (an
 * already-set maintainer_notified_at) always wins -- once per dataset, ever.
 * Otherwise: real send only when the flag is on AND a recipient is
 * configured; everything else is dry-run (compute + audit, no send). Pure.
 */
export function decideMaintainerNotification(args: {
  enabled: boolean;
  hasRecipient: boolean;
  alreadyNotified: boolean;
}): "send" | "dry_run" | "skip_already_notified" {
  if (args.alreadyNotified) return "skip_already_notified";
  if (args.enabled && args.hasRecipient) return "send";
  return "dry_run";
}

// ---------------------------------------------------------------------------
// Candidate queries -- exported so tests assert the exact WHERE logic against
// a real in-memory SQLite db (mirrors ARCHIVE_RETRY_SWEEP_QUERY).
// ---------------------------------------------------------------------------

/** The audit action of an auto-import dispatch: the slot reservation, and the lease it carries. */
export const AUTO_IMPORT_DISPATCH_ACTION = "auto_import_dispatch";

/** The audit action of a retry dispatch (the fast first retry or the daily engine): its lease. */
export const IMPORT_RETRY_DISPATCH_ACTION = "import_retry_dispatch";

/** The audit action of an operator's CLI dispatch (`POST /admin/imports/dispatch-lease`): its lease. */
export const MANUAL_IMPORT_DISPATCH_ACTION = "manual_import_dispatch";

/** The audit action of a dispatch GitHub refused with a 4xx: it queued no run, so it ends the
 *  lease the reservation took. Written by the tick and by the retry engine alike. */
export const AUTO_IMPORT_DISPATCH_REFUSED_ACTION = "auto_import_dispatch_refused";

/** The words that mark a copy OpenNeuro refused: in {@link UPSTREAM_OBJECT_REFUSAL_NOTE}, and in
 *  the marker line the CLI's copy phase prints. Defined once in `shared/upstream-refusal.ts`, which
 *  the CLI imports too. */
export { UPSTREAM_REFUSAL_PHRASE };

/** How long an auto-import dispatch leases its dataset (ADR 0158): the longest a run is expected
 *  to wait in GitHub's queue before its first callback. */
export const DISPATCH_LEASE_MS = 3 * 60 * 60 * 1000;

/**
 * The source ids under a dispatch lease at `now` (ADR 0158), as a subquery. `now` is an SQL
 * expression (a parameter, never input), compared with the `dispatched_until` the dispatch wrote
 * into its reservation row (`audit_log`, keyed by source id): the tick's
 * {@link AUTO_IMPORT_DISPATCH_ACTION}, a retry's {@link IMPORT_RETRY_DISPATCH_ACTION}, or an
 * operator's {@link MANUAL_IMPORT_DISPATCH_ACTION}.
 *
 * A lease ends early when a callback of the dispatched run arrives: every import-state callback
 * the workflow posts carries its run's URL, and the dispatch cleared `workflow_run_url` when it
 * stamped the attempt, so a job written at or after the dispatch with a run URL has heard from a
 * run. It also ends when GitHub refused the dispatch with a 4xx (a later
 * {@link AUTO_IMPORT_DISPATCH_REFUSED_ACTION} row): no run was queued. A dispatch that failed
 * without an answer, or with a 5xx, keeps its lease, since GitHub may have queued the run. A
 * dispatch whose job write failed leaves the job older than the reservation, so its lease holds.
 * `json_valid` first: one malformed `details` must not fail the query for every row.
 */
export function leasedSourceIdsSql(now: string): string {
  return `SELECT a.resource_id FROM audit_log a
           WHERE a.action IN ('${AUTO_IMPORT_DISPATCH_ACTION}', '${IMPORT_RETRY_DISPATCH_ACTION}',
                              '${MANUAL_IMPORT_DISPATCH_ACTION}')
             AND (CASE WHEN json_valid(a.details)
                       THEN json_extract(a.details, '$.dispatched_until') END) > ${now}
             AND NOT EXISTS (SELECT 1 FROM import_jobs lj
                              WHERE lj.source_id = a.resource_id
                                AND lj.workflow_run_url IS NOT NULL
                                AND lj.updated_at >= a.timestamp)
             AND NOT EXISTS (SELECT 1 FROM audit_log r
                              WHERE r.action = '${AUTO_IMPORT_DISPATCH_REFUSED_ACTION}'
                                AND r.resource_id = a.resource_id
                                AND r.id > a.id)`;
}

/** The source ids under a dispatch lease at `?1` (now, SQLite text). ADR 0158. */
export const LEASED_SOURCE_IDS_QUERY = leasedSourceIdsSql("?1");

/** How long an attempt that started after its job's failure keeps the job out of the retry
 *  lanes: the stuck sweep's horizon. A dispatch whose run never called back is retried after it. */
export const ATTEMPT_IN_PROGRESS_MS = 6 * 60 * 60 * 1000;

/**
 * The retry lane (see {@link IMPORT_RETRY_CANDIDATES_QUERY}), at `now` (an SQL expression). Left
 * out (ADR 0158): a leased dataset, whose run is still queued; and a job whose attempt started
 * after its failure (`attempt_started_at > COALESCE(completed_at, updated_at)`), within
 * {@link ATTEMPT_IN_PROGRESS_MS}: another dispatch already went for it.
 */
function retryLaneWhere(now: string): string {
  return `blocklisted = 0
     AND status IN ('incomplete', 'failed', 'quarantined')
     AND (next_retry_at IS NULL OR next_retry_at <= ${now})
     AND (status != 'quarantined'
          OR last_error LIKE '%${OPENNEURO_UPSTREAM_MARKER}%'
          OR last_error LIKE '%${OPENNEURO_MIRROR_LAG_MARKER}%')
     AND NOT (${attemptStartedAfterFailureSql()}
              AND attempt_started_at > datetime(${now}, '-${ATTEMPT_IN_PROGRESS_MS / 3_600_000} hours'))
     AND source_id NOT IN (${leasedSourceIdsSql(now)})`;
}

/**
 * Retry candidates: `incomplete` / `failed` rows always qualify; `quarantined`
 * rows qualify ONLY when last_error carries the upstream-inaccessible marker
 * or the mirror-lag marker -- every other quarantine reason (has_doi,
 * made_public, system_owned, has_version, reached_complete,
 * not_found_dataset, or a partial-cascade rollback failure) means something
 * real already exists or NEMAR-side state needs a human, so those are left for
 * manual review, never auto-retried. `rolled_back` and `complete` are excluded
 * by the status IN list; blocklisted rows are excluded (they live in
 * BLOCKLIST_RECHECK_QUERY instead).
 *
 * Both markers are matched in `last_error`, never in the quarantine reason: a
 * row an older Worker quarantined as `not_found_dataset` while it carried the
 * mirror-lag marker (a CLI released before its Worker) is picked up all the
 * same once this query is deployed. Neither marker holds `%` or `_`, so LIKE
 * reads both literally.
 */
export const IMPORT_RETRY_CANDIDATES_QUERY = `
  SELECT dataset_id, source_id, recovery_attempts, first_incomplete_at, last_error
    FROM import_jobs
   WHERE ${retryLaneWhere("?1")}
   ORDER BY updated_at ASC
   LIMIT ?2`;

/** How long a failed import waits before its first retry, which the 30-minute tick dispatches
 *  (ADR 0158): with the tick's cadence, 30 to 60 minutes after the failure. */
export const FAST_FIRST_RETRY_DELAY_MS = 30 * 60 * 1000;

/**
 * The fast first retry (ADR 0158): retry-lane jobs the engine has never retried
 * (`recovery_attempts = 0`) whose failure landed at least {@link FAST_FIRST_RETRY_DELAY_MS} ago
 * (`?3`, as SQLite text; `completed_at` is the failure's own time, which the quarantine-recovery
 * pass leaves alone). `incomplete` is left to the daily engine, which reads the bucket before it
 * re-sends anything: those jobs reached `complete` once. A copy OpenNeuro refused is left to the
 * daily engine too: only OpenNeuro can change that, so it is not retried fast. Such a job carries
 * the refusal phrase either from the quarantine-recovery pass or straight from the CLI's own
 * marker line. Later retries keep the daily engine. Parameters: `?1` now, `?2` the limit, `?3` the
 * delay's cut-off.
 */
export const FAST_FIRST_RETRY_QUERY = `
  SELECT dataset_id, source_id, recovery_attempts, first_incomplete_at, last_error
    FROM import_jobs
   WHERE ${retryLaneWhere("?1")}
     AND status != 'incomplete'
     AND COALESCE(last_error, '') NOT LIKE '%${UPSTREAM_REFUSAL_PHRASE}%'
     AND recovery_attempts = 0
     AND COALESCE(completed_at, updated_at) <= ?3
   ORDER BY COALESCE(completed_at, updated_at) ASC
   LIMIT ?2`;

/** Slow re-verify cadence for already-blocklisted rows. */
export const BLOCKLIST_RECHECK_QUERY = `
  SELECT dataset_id, source_id, recovery_attempts, first_incomplete_at, last_error
    FROM import_jobs
   WHERE blocklisted = 1
     AND (next_retry_at IS NULL OR next_retry_at <= ?)
   ORDER BY updated_at ASC
   LIMIT ?`;

/** Bounded, resumable reclassification candidates: `complete` rows never
 *  re-verified. Once every complete row has been checked once,
 *  integrity_checked_at IS NULL drains to empty and the sweep is a no-op
 *  fast query until new imports finalize.
 *
 *  Excludes rows whose dataset was withdrawn (migration 0060,
 *  `datasets.withdrawn_at`, issue #1141): withdrawal is a deliberate,
 *  terminal call on a dataset whose content could not be recovered (see
 *  0060's module doc) -- reclassifying its import_jobs row back to
 *  `incomplete` would re-arm the retry sweep against a dataset NEMAR has
 *  already declared undeliverable, dispatching GitHub work for nothing and
 *  fighting the withdrawal instead of respecting it. NOT EXISTS, not a JOIN
 *  or `dataset_id NOT IN (...)`: import_jobs deliberately outlives its
 *  datasets row (0044's module doc -- deleteDatasetCascade drops `datasets`
 *  but never `import_jobs`, so a rolled-back/deleted import's row has no
 *  match here at all), and NOT EXISTS keeps such a row a candidate exactly
 *  as before, only excluding a row whose dataset ROW EXISTS AND is
 *  withdrawn. */
export const RECLASSIFY_CANDIDATES_QUERY = `
  SELECT dataset_id
    FROM import_jobs
   WHERE status = 'complete'
     AND integrity_checked_at IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM datasets d
        WHERE d.dataset_id = import_jobs.dataset_id
          AND d.withdrawn_at IS NOT NULL
     )
   ORDER BY updated_at ASC
   LIMIT ?`;

/** A row of {@link IMPORT_RETRY_CANDIDATES_QUERY} or {@link BLOCKLIST_RECHECK_QUERY}. */
export interface CandidateRow {
  dataset_id: string;
  source_id: string | null;
  recovery_attempts: number;
  first_incomplete_at: string | null;
  last_error: string | null;
}

/**
 * A candidate row and its fresh S3 verdict as the decision reads them. `first_incomplete_at` is a
 * SQLite `datetime('now')` string, read as UTC; a row the engine has not yet retried has none and
 * its window starts now. That is where the 14-day mirror-lag window is anchored (lead ruling,
 * 2026-10-23): at the engine's first retry of the row, not at the lag's first occurrence. A row
 * whose window was opened by an earlier, unrelated retry and never closed (a row that failed,
 * was retried, then completed without its window being cleared, say) therefore parks at its
 * first mirror lag, with its one admin issue.
 */
export function retryCandidateInput(
  row: CandidateRow,
  verified: { complete: boolean },
  now: number,
): RetryCandidateInput {
  return {
    datasetId: row.dataset_id,
    sourceId: row.source_id,
    verified,
    firstIncompleteAtMs: parseSqliteUtc(row.first_incomplete_at) ?? now,
    lastError: row.last_error,
    recoveryAttempts: row.recovery_attempts,
  };
}

/**
 * Plan a tick over its verified candidates and act on the plan: the part of the sweep after its
 * S3 reads. Split out so a test can run it on real SQLite; the sweep itself runs only in
 * production, where the S3 reads it starts with cannot be pointed at a stand-in.
 */
export async function runRetryTick(
  env: Bindings,
  inputs: RetryCandidateInput[],
  now: number,
  deps: RetryPlanDeps = {},
  maxDispatches: number = MAX_RECOVERY_DISPATCHES_PER_TICK,
): Promise<Awaited<ReturnType<typeof applyRetryPlan>>> {
  const plan = planRetryTick(inputs, { now, maxDispatches });
  return applyRetryPlan(env, plan, now, deps);
}

function nowSqlite(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, "");
}

/**
 * An integrity read as the retry engine judges it: `complete` when the bucket holds every key, and
 * also when the dataset is an OpenNeuro mirror whose missing keys are exactly its recorded,
 * report-covered gap (`mirrorGapCovered`, ADR 0164). Every lane that would otherwise read a gap as
 * an incomplete import asks here: the reclassify sweep, the retry candidates, the blocklist
 * re-check, and the forced verify route. Throws when the gap could not be read; the caller then
 * decides nothing.
 */
export async function judgedIntegrity(
  db: D1Database,
  datasetId: string,
  verified: { complete: boolean; missingKeys: readonly string[] },
): Promise<{ complete: boolean }> {
  if (verified.complete) return { complete: true };
  return { complete: await mirrorGapCovered(db, datasetId, verified.missingKeys) };
}

async function writeAudit(
  db: D1Database,
  action: string,
  datasetId: string,
  details: unknown,
): Promise<void> {
  try {
    // Through auditLogStatement, not a hand-rolled INSERT, so these writes
    // inherit the shared details size bound (#1189) -- the retry engine is
    // one of the two writers of integrity-result payloads that made the
    // backup unrestorable (#1188). userId null = system-initiated.
    await auditLogStatement(db, {
      userId: null,
      action,
      resourceId: datasetId,
      details: JSON.stringify(details),
    }).run();
  } catch (err) {
    console.error(`[import-retry] audit_log write failed for ${datasetId}:`, err);
  }
}

/**
 * The bucket read every daily-engine lane makes for one row: the scheduled version read, capped and
 * bounded in time (SCHEDULED_VERSION_READ, #3300). A test passes the same comparison over a bucket
 * stand-in.
 */
export type ScheduledVerify = (
  env: Bindings,
  datasetId: string,
  version?: string,
  limits?: typeof SCHEDULED_VERSION_READ,
) => Promise<DatasetVersionIntegrityResult>;

/**
 * The reclassify lane's claim, written BEFORE the row's bucket read (#3300): the row's own check
 * stamp, which is what makes it a candidate (`integrity_checked_at IS NULL`). A row that settles
 * writes it again; an ordinary failure releases it ({@link RECLASSIFY_RELEASE_SQL}), so the read is
 * retried next tick as before. A row whose read ends the run, or is refused as
 * `manifest_too_large`, keeps it: this lane never re-reads that row, permanently, so it cannot hold
 * the front of the lane. Its `complete` status stands unverified here. The backstop is the
 * operator-run data-integrity sweep (`nemar admin fleet sweep data-integrity`, `POST
 * /admin/datasets/data-integrity-sweep`), which reads uncapped in a request's own invocation; for
 * the largest manifests (over about 50,000 files) that read is itself past 128 MB, so those rows
 * have no automatic re-check at all (the gap #3303 tracks for the availability report).
 */
export const RECLASSIFY_CLAIM_SQL =
  "UPDATE import_jobs SET integrity_checked_at = datetime('now') WHERE dataset_id = ? AND integrity_checked_at IS NULL";

/** Releases {@link RECLASSIFY_CLAIM_SQL}: the row is a reclassify candidate again. */
export const RECLASSIFY_RELEASE_SQL =
  "UPDATE import_jobs SET integrity_checked_at = NULL WHERE dataset_id = ?";

/**
 * How long a retry-lane or blocklist row is put back when its bucket read starts: the claim
 * {@link verifyClaimedRow} writes to `next_retry_at` before the read, and keeps when the read is
 * refused as `manifest_too_large` or never finishes (#3300). The blocklist's own re-check interval,
 * so such a row is read again every three days instead of first on every tick.
 */
export const VERIFY_CLAIM_DEFER_MS = BLOCKLIST_RECHECK_MS;

/**
 * One retry-lane or blocklist row's bucket read, for the daily engine (#3300). Both lanes are
 * ordered by `updated_at`, which the dispatch lease and the attempt guard read, so the read cannot
 * be ordered by touching it; the claim is the row's `next_retry_at` instead:
 *  1. before the read, `next_retry_at` is put back by {@link VERIFY_CLAIM_DEFER_MS}, so a read that
 *     ends the run leaves the row out of both lanes until then, not first on the next tick;
 *  2. a read that answers, or fails for any other reason, restores the value it had (only if the
 *     claim is still there), and the lane goes on exactly as before: the decision writes its own;
 *  3. a manifest over SCHEDULED_MANIFEST_MAX_BYTES is unknown, never complete or incomplete: the row
 *     keeps the claim, nothing is decided, and the refusal is logged as `manifest_too_large` with
 *     its byte size.
 * Returns the integrity, or null when there is nothing to decide on this tick. The claim and its
 * release are best-effort: a failure is logged and the read goes on.
 */
export async function verifyClaimedRow(
  env: Bindings,
  datasetId: string,
  now: number,
  what: string,
  verify: ScheduledVerify = verifyImportJobS3,
): Promise<DatasetVersionIntegrityResult | null> {
  const claim = nowSqlite(now + VERIFY_CLAIM_DEFER_MS);
  let previous: string | null = null;
  let claimed = false;
  try {
    const [read] = await env.DB.batch([
      env.DB.prepare("SELECT next_retry_at FROM import_jobs WHERE dataset_id = ?").bind(datasetId),
      env.DB.prepare("UPDATE import_jobs SET next_retry_at = ? WHERE dataset_id = ?").bind(
        claim,
        datasetId,
      ),
    ]);
    previous =
      (read?.results?.[0] as { next_retry_at: string | null } | undefined)?.next_retry_at ?? null;
    claimed = true;
  } catch (err) {
    console.error(
      `[import-retry] ${what} claim failed for ${datasetId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
  const release = async () => {
    if (!claimed) return;
    try {
      await env.DB.prepare(
        "UPDATE import_jobs SET next_retry_at = ? WHERE dataset_id = ? AND next_retry_at = ?",
      )
        .bind(previous, datasetId, claim)
        .run();
    } catch (err) {
      console.error(
        `[import-retry] ${what} claim release failed for ${datasetId} (deferred to ${claim}):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  let verified: DatasetVersionIntegrityResult;
  try {
    verified = await verify(env, datasetId, undefined, SCHEDULED_VERSION_READ);
  } catch (err) {
    if (err instanceof ManifestTooLargeError) {
      console.error(
        `[import-retry] ${what} for ${datasetId}: ${err.message}; undecided, next read at ${claimed ? claim : "the next tick"}`,
      );
      return null;
    }
    await release();
    console.error(
      `[import-retry] ${what} failed for ${datasetId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
  await release();
  return verified;
}

/**
 * Bounded, resumable sweep: re-verify up to RECLASSIFY_BATCH `complete` rows
 * that have never been integrity-checked. A row whose S3 content turns out
 * incomplete flips to `status='incomplete'`, becomes immediately eligible for
 * the retry sweep (`next_retry_at = now`), and is audited
 * (`import_reclassified_incomplete`). A healthy row just gets
 * integrity_checked_at stamped so it's never re-walked. Feeds
 * sweepImportRetries; also callable standalone (e.g. from a future backfill).
 *
 * The check stamp is claimed before the row's read ({@link RECLASSIFY_CLAIM_SQL}, #3300), and a
 * manifest over SCHEDULED_MANIFEST_MAX_BYTES is unknown: the row keeps its `complete` status and
 * the claim, nothing is stamped on the dataset, and the refusal is logged as `manifest_too_large`.
 */
export async function reclassifyCompleteRows(
  env: Bindings,
  batchSize: number = RECLASSIFY_BATCH,
  /** The integrity read: the bucket's, or, in a test, the same comparison over a bucket stand-in. */
  deps: { verify?: ScheduledVerify } = {},
): Promise<{ checked: number; reclassified: number }> {
  if (isNonProductionEnv(env)) {
    console.log("[import-retry] reclassifyCompleteRows skipped (non-production)");
    return { checked: 0, reclassified: 0 };
  }

  let rows: { dataset_id: string }[];
  try {
    const res = await env.DB.prepare(RECLASSIFY_CANDIDATES_QUERY)
      .bind(batchSize)
      .all<{ dataset_id: string }>();
    rows = res.results ?? [];
  } catch (err) {
    console.error(
      "[import-retry] reclassify candidate query failed:",
      err instanceof Error ? err.message : String(err),
    );
    return { checked: 0, reclassified: 0 };
  }
  let reclassified = 0;

  for (const row of rows) {
    // Best-effort, like the other claims: a failed claim costs one unfair tick, never a verdict.
    try {
      await env.DB.prepare(RECLASSIFY_CLAIM_SQL).bind(row.dataset_id).run();
    } catch (err) {
      console.error(
        `[import-retry] reclassify claim failed for ${row.dataset_id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    const outcome = await reclassifyOne(env, row.dataset_id, deps.verify ?? verifyImportJobS3);
    if (outcome === "reclassified") reclassified++;
    else if (outcome === "unsettled") {
      // Left as a candidate, as before the claim: retried next tick.
      try {
        await env.DB.prepare(RECLASSIFY_RELEASE_SQL).bind(row.dataset_id).run();
      } catch (err) {
        console.error(
          `[import-retry] reclassify claim release failed for ${row.dataset_id}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  return { checked: rows.length, reclassified };
}

/** One reclassify row, claimed by the caller. `unsettled`: nothing was decided, release the claim. */
async function reclassifyOne(
  env: Bindings,
  datasetId: string,
  verify: ScheduledVerify,
): Promise<"reclassified" | "settled" | "manifest_too_large" | "unsettled"> {
  let verified: DatasetVersionIntegrityResult;
  try {
    verified = await verify(env, datasetId, undefined, SCHEDULED_VERSION_READ);
  } catch (err) {
    if (err instanceof ManifestTooLargeError) {
      console.error(
        `[import-retry] reclassify for ${datasetId}: ${err.message}; left complete, its check stamp kept, so this lane does not read it again`,
      );
      return "manifest_too_large";
    }
    console.error(
      `[import-retry] reclassify verify failed for ${datasetId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return "unsettled"; // integrity_checked_at released -- retried next tick
  }

  // Stamp datasets/dataset_versions from this same verification (#980):
  // this is precisely where the #967 bug (a false-`complete` import_jobs
  // row hiding a 0-byte S3 object) gets caught, so the catalog should
  // reflect the honest result the moment it's known rather than waiting for
  // the separate data-integrity-sweep to independently reach the dataset.
  // A stamp failure (D1 error) must not abort the whole batch and starve
  // sibling rows -- log and move on; the row stays a reclassify candidate
  // for the next tick since its claim is released.
  try {
    await stampDatasetIntegrity(env.DB, datasetId, verified);
  } catch (err) {
    console.error(
      `[import-retry] reclassify stamp failed for ${datasetId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return "unsettled";
  }

  // A mirror whose missing keys are exactly the gap its finalize recorded, covered by its
  // recovery report, is as complete as its source allows (ADR 0164): left `complete`, or the
  // retry engine would re-dispatch a published mirror forever. The stamp above still says what
  // is missing. A read that fails decides nothing: the row is tried again next tick.
  let judged: { complete: boolean };
  try {
    judged = await judgedIntegrity(env.DB, datasetId, verified);
  } catch (err) {
    console.error(
      `[import-retry] reclassify gap read failed for ${datasetId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return "unsettled";
  }
  if (judged.complete) {
    await env.DB.prepare(
      "UPDATE import_jobs SET integrity_checked_at = datetime('now') WHERE dataset_id = ?",
    )
      .bind(datasetId)
      .run();
    return "settled";
  }

  const upd = await env.DB.prepare(
    `UPDATE import_jobs
        SET status = 'incomplete',
            first_incomplete_at = COALESCE(first_incomplete_at, datetime('now')),
            next_retry_at = datetime('now'),
            integrity_checked_at = datetime('now'),
            updated_at = datetime('now')
      WHERE dataset_id = ?`,
  )
    .bind(datasetId)
    .run();
  if ((upd.meta.changes ?? 0) === 0) {
    console.error(`[import-retry] reclassify-to-incomplete UPDATE matched 0 rows for ${datasetId}`);
  }
  // The bounded summary (#1189), never the raw `verified`: its inlined
  // key arrays are the same unbounded shape that made import_verify_forced
  // rows unrestorable (#1188). The per-path detail belongs to the
  // availability report the summary points at.
  await writeAudit(
    env.DB,
    "import_reclassified_incomplete",
    datasetId,
    integrityAuditSummary(verified),
  );
  return "reclassified";
}

/** What {@link recoverRow} appends to a job's `last_error` (ADR 0158). */
export const RECOVERED_NOTE = "recovered";

/**
 * Un-park a row back to healthy: clears blocklist/incomplete state, marks
 * `complete`, audits `import_recovered`. UNCONDITIONAL -- it does not check
 * (or preserve) the row's prior status, so it works whether the row was
 * `incomplete`, `failed`, or a blocklisted `quarantined`/`failed` (the
 * engine blocklists WITHOUT changing status; see decideRetryAction). Shared
 * by the main sweep's verify-first step, the blocklist slow re-check, and
 * the POST /admin/imports/:id/verify route's verified-complete branch.
 *
 * The bucket holds the whole version, so the stage that completed is the last one: `stage`
 * becomes `finalize` rather than keeping the stage an old failure stopped at. The old error is
 * kept, as ADR 0051 asks, with {@link RECOVERED_NOTE} appended once, so it no longer reads as the
 * job's current state (ADR 0158).
 */
export async function recoverRow(db: D1Database, datasetId: string): Promise<void> {
  const upd = await db
    .prepare(
      `UPDATE import_jobs
          SET status = 'complete',
              stage = 'finalize',
              last_error = CASE
                WHEN last_error IS NULL OR TRIM(last_error) = '' THEN last_error
                WHEN last_error LIKE '%; ' || ?2 THEN last_error
                ELSE last_error || '; ' || ?2 END,
              blocklisted = 0,
              blocklist_reason = NULL,
              first_incomplete_at = NULL,
              next_retry_at = NULL,
              integrity_checked_at = datetime('now'),
              updated_at = datetime('now')
        WHERE dataset_id = ?1`,
    )
    .bind(datasetId, RECOVERED_NOTE)
    .run();
  if ((upd.meta.changes ?? 0) === 0) {
    console.error(`[import-retry] recoverRow UPDATE matched 0 rows for ${datasetId}`);
  }
  await writeAudit(db, "import_recovered", datasetId, {});
}

/**
 * The retry claim (see {@link applyRetryPlan}). `?1` dataset, `?2` the `recovery_attempts` the lane
 * read, `?3` the next attempt, `?4` its `next_retry_at`, `?5` now. The job must still be in a retry
 * status: an import that started meanwhile (`preparing` and on) is not claimed. Exported for the test.
 */
export const RETRY_CLAIM_SQL = `UPDATE import_jobs
    SET recovery_attempts = ?3,
        first_incomplete_at = COALESCE(first_incomplete_at, ?5),
        next_retry_at = ?4,
        status = CASE WHEN status = 'quarantined' THEN 'failed' ELSE status END,
        workflow_run_url = NULL,
        updated_at = ?5
  WHERE dataset_id = ?1
    AND recovery_attempts = ?2
    AND status IN ('failed', 'incomplete', 'quarantined')
    AND blocklisted = 0
    AND source_id NOT IN (${leasedSourceIdsSql("?5")})`;

/**
 * Transport seams for {@link applyRetryPlan}, for tests: the dispatch and the
 * issue write reach GitHub, and nothing else is replaced. The one real caller
 * (`sweepImportRetries`) omits them.
 */
export interface RetryPlanDeps {
  token?: (env: Bindings) => Promise<string>;
  dispatch?: (sourceId: string, pat: string) => Promise<void>;
  issueDeps?: ImportFailureIssueDeps;
  /** Stop at the first dispatch that fails and return its error, instead of logging it and going
   *  on: the rule of the 30-minute tick and of the daily sweep, which back off on a rate signal
   *  (ADR 0158). */
  stopOnDispatchFailure?: boolean;
}

/**
 * Act on a tick's plan: recover, park (blocklist), or re-dispatch each item, and
 * file the one admin issue a parked mirror lag gets. Split out of
 * {@link sweepImportRetries} so the decisions' effects on D1 are testable: the
 * sweep itself runs only in production, where the S3 reads it starts with cannot
 * be pointed at a stand-in.
 */
export async function applyRetryPlan(
  env: Bindings,
  plan: RetryPlanItem[],
  now: number,
  deps: RetryPlanDeps = {},
): Promise<{
  recovered: number;
  blocklisted: number;
  dispatched: number;
  newlyBlocklisted: Array<{ datasetId: string; sourceId: string | null }>;
  /** The error of the dispatch that stopped the plan, with `stopOnDispatchFailure` only. */
  dispatchError?: unknown;
}> {
  const token = deps.token ?? getDatasetsToken;
  const dispatch =
    deps.dispatch ?? ((sourceId: string, pat: string) => dispatchOnboard(sourceId, pat));
  const newlyBlocklisted: Array<{ datasetId: string; sourceId: string | null }> = [];
  const newlyParkedMirrorLag: Array<{ datasetId: string; sourceId: string }> = [];
  let recovered = 0;
  let blocklisted = 0;
  let dispatched = 0;
  let dispatchError: unknown;

  let pat: string | null = null;
  for (const item of plan) {
    if (item.decision.action === "recover") {
      // Already stamped at verify time, by the sweep that built the plan (#980) -- no re-stamp here.
      await recoverRow(env.DB, item.datasetId);
      recovered++;
      continue;
    }
    if (item.decision.action === "blocklist") {
      const upd = await env.DB.prepare(
        `UPDATE import_jobs
            SET blocklisted = 1,
                blocklist_reason = ?,
                next_retry_at = ?,
                updated_at = datetime('now')
          WHERE dataset_id = ?`,
      )
        .bind(item.decision.reason, nowSqlite(now + BLOCKLIST_RECHECK_MS), item.datasetId)
        .run();
      if ((upd.meta.changes ?? 0) === 0) {
        console.error(`[import-retry] blocklist UPDATE matched 0 rows for ${item.datasetId}`);
      }
      await writeAudit(env.DB, "import_blocklisted", item.datasetId, {
        reason: item.decision.reason,
      });
      blocklisted++;
      if (item.decision.reason === "upstream_403_after_window") {
        newlyBlocklisted.push({ datasetId: item.datasetId, sourceId: item.sourceId });
      }
      if (item.decision.reason === "mirror_lag" && item.sourceId) {
        newlyParkedMirrorLag.push({ datasetId: item.datasetId, sourceId: item.sourceId });
      }
      continue;
    }
    // dispatch
    if (!item.sourceId) continue; // planRetryTick never emits dispatch without a source_id
    // CLAIM BEFORE SENDING (ADR 0158): one conditional UPDATE that only the lane which read this
    // `recovery_attempts` and finds the dataset unleased can win. The daily sweep and the tick's
    // fast first retry may read the same job; whichever claims second changes no row and sends
    // nothing. The claim advances the retry bookkeeping, clears the run URL (the run's first
    // callback sets it, which ends the lease), and moves a quarantined job to `failed`, so the
    // retried run's own failure lands on the row (the import-state callback refuses to write over
    // a quarantine) and recovery, the park rules and the failure issue all see it (#2161).
    let claimed = false;
    try {
      const claim = await env.DB.prepare(RETRY_CLAIM_SQL)
        .bind(
          item.datasetId,
          item.decision.nextRecoveryAttempt - 1,
          item.decision.nextRecoveryAttempt,
          nowSqlite(item.decision.nextRetryAt),
          nowSqlite(now),
        )
        .run();
      claimed = (claim.meta.changes ?? 0) === 1;
    } catch (err) {
      console.error(
        `[import-retry] claim failed for ${item.datasetId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    if (!claimed) {
      console.warn(`[import-retry] ${item.datasetId} was claimed elsewhere or is leased; not sent`);
      continue;
    }
    // The lease, as the tick writes one: until dispatched_until or the run's first callback, no
    // lane sends this dataset again. A failed write is logged; the claim already guards the lanes.
    // `prior_upstream` records whether the job's error before this retry carried the upstream
    // marker: recovery reads it to send no second mail for a retry that fails upstream again.
    try {
      await env.DB.prepare(
        `INSERT INTO audit_log (action, resource_id, details)
         SELECT ?1, ?2, json_object('dataset_id', ?3, 'attempt', ?4, 'dispatched_until', ?5,
                                    'prior_upstream',
                                    CASE WHEN last_error LIKE '%${OPENNEURO_UPSTREAM_MARKER}%' THEN 1 ELSE 0 END)
           FROM import_jobs WHERE dataset_id = ?3`,
      )
        .bind(
          IMPORT_RETRY_DISPATCH_ACTION,
          item.sourceId,
          item.datasetId,
          item.decision.nextRecoveryAttempt,
          nowSqlite(now + DISPATCH_LEASE_MS),
        )
        .run();
    } catch (err) {
      console.error(
        `[import-retry] lease write failed for ${item.datasetId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    try {
      pat ??= await token(env);
      await dispatch(item.sourceId, pat);
    } catch (err) {
      console.error(
        `[import-retry] dispatch failed for ${item.datasetId}:`,
        err instanceof Error ? err.message : String(err),
      );
      // An answered 4xx queued no run: the lease ends. The claim stands (the attempt is counted
      // and backed off), so a refused retry waits its back-off like a failed one.
      if (isClientRefusal(err)) {
        await writeAudit(env.DB, AUTO_IMPORT_DISPATCH_REFUSED_ACTION, item.sourceId, {
          dataset_id: item.datasetId,
        });
      }
      if (deps.stopOnDispatchFailure) {
        dispatchError = err;
        break;
      }
      continue;
    }
    // The dispatch starts an attempt (ADR 0156).
    const upd = await env.DB.prepare(
      `UPDATE import_jobs SET updated_at = datetime('now'), ${ATTEMPT_START_SET_SQL} WHERE dataset_id = ?`,
    )
      .bind(item.datasetId)
      .run();
    if ((upd.meta.changes ?? 0) === 0) {
      console.error(`[import-retry] attempt stamp matched 0 rows for ${item.datasetId}`);
    }
    await writeAudit(env.DB, "import_retry_dispatched", item.datasetId, {
      attempt: item.decision.nextRecoveryAttempt,
    });
    dispatched++;
  }

  // A parked mirror lag gets its one admin issue here: the failure callback deliberately files
  // none for it (shouldFileImportFailureIssue), and no mail goes out per attempt. Best-effort, as
  // every issue write is; the row is parked whether or not the issue lands, and the blocklist is
  // listed by `nemar admin import status --blocklisted`.
  for (const parked of newlyParkedMirrorLag) {
    try {
      await fileImportFailureIssueIfNeeded(
        env.DB,
        env,
        {
          datasetId: parked.datasetId,
          sourceId: parked.sourceId,
          stage: "prepare",
          errorMessage: null,
          workflowRunUrl: null,
          resultingStatus: "blocklisted",
          parked: true,
        },
        deps.issueDeps,
      );
    } catch (err) {
      console.error(
        `[import-retry] mirror-lag issue for ${parked.datasetId} failed:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return dispatchError === undefined
    ? { recovered, blocklisted, dispatched, newlyBlocklisted }
    : { recovered, blocklisted, dispatched, newlyBlocklisted, dispatchError };
}

/**
 * The first retry of a failed import is not read from the bucket first (ADR 0158): it comes 30 to
 * 60 minutes after a failure that copied, at most, part of the data, so it is dispatched, and the
 * daily engine reads the bucket before every later retry. This is that decision's input, not a
 * measurement; nothing stamps it.
 */
const FIRST_RETRY_NOT_READ = { complete: false } as const;

/**
 * The fast first retry (ADR 0158), run by the 30-minute auto-import tick: up to `budget` retry-lane
 * jobs from {@link FAST_FIRST_RETRY_QUERY}, decided and dispatched as the daily engine does
 * ({@link runRetryTick}: one id per dispatch, `recovery_attempts` and `next_retry_at` advanced, the
 * attempt stamped), but stopping at the first dispatch that fails, whose error is returned for the
 * tick's back-off.
 */
export async function runFastFirstRetries(
  env: Bindings,
  opts: { now: number; budget: number },
  deps: RetryPlanDeps = {},
): Promise<Awaited<ReturnType<typeof applyRetryPlan>>> {
  const none = { recovered: 0, blocklisted: 0, dispatched: 0, newlyBlocklisted: [] };
  if (opts.budget <= 0) return none;
  const res = await env.DB.prepare(FAST_FIRST_RETRY_QUERY)
    .bind(nowSqlite(opts.now), opts.budget, nowSqlite(opts.now - FAST_FIRST_RETRY_DELAY_MS))
    .all<CandidateRow>();
  if (!res.results) {
    console.error("[import-retry] fast first retry: D1 returned null results; none sent");
    return none;
  }
  const rows = res.results;
  if (rows.length === 0) return none;
  const inputs = rows.map((row) => retryCandidateInput(row, FIRST_RETRY_NOT_READ, opts.now));
  return runRetryTick(env, inputs, opts.now, { ...deps, stopOnDispatchFailure: true }, opts.budget);
}

/** The audit action that records a quarantine-recovery decision, and makes it once per job. */
export const QUARANTINE_RECOVERED_ACTION = "import_quarantine_recovered";

/** At most this many quarantined jobs are changed per pass. */
export const QUARANTINE_RECOVERY_BATCH = 25;

/**
 * Quarantined jobs the recovery pass has not acted on yet (ADR 0158). A blocklisted job is the
 * engine's; a job with a recorded decision is never decided again, so a recovered job that fails
 * the same way is listed for a person rather than retried in a loop. The read keeps only the texts
 * a cause can act on (a marker job stays in its lane, a specific error is a person's), so rows the
 * pass leaves alone never fill its bound; {@link classifyQuarantineCause} decides each row it gets.
 * A refused copy is read by the signed half of its object text (HeadObject 403), which the legacy
 * text (`curl exit 22`, CLIs before nemar-cli #2641) and the texts that name the anonymous status
 * share; `isUpstreamObjectRefusal` then tells a refusal from a 5xx.
 */
export const QUARANTINE_RECOVERY_CANDIDATES_QUERY = `
  SELECT dataset_id, source_id, stage, last_error
    FROM import_jobs j
   WHERE status = 'quarantined'
     AND blocklisted = 0
     AND last_error NOT LIKE '%${OPENNEURO_UPSTREAM_MARKER}%'
     AND last_error NOT LIKE '%${OPENNEURO_MIRROR_LAG_MARKER}%'
     AND (last_error LIKE '${quarantineNote("reached_complete")}%'
          OR (last_error LIKE '${quarantineNote("not_found_dataset")}%'
              AND last_error NOT LIKE '%${NOT_FOUND_UPSTREAM_NOTE_SQL}%')
          OR (last_error LIKE '[copy %' AND last_error LIKE '%(403) when calling the HeadObject%')
          OR last_error LIKE '%failed with no CLI failure line captured%'
          OR last_error LIKE '${quarantineNote("unambiguous_orphan")}%')
     AND NOT EXISTS (SELECT 1 FROM audit_log a
                      WHERE a.action = '${QUARANTINE_RECOVERED_ACTION}'
                        AND a.resource_id = j.dataset_id)
   ORDER BY updated_at ASC
   LIMIT 500`;

/**
 * What a copy OpenNeuro refused gets appended (ADR 0158). It carries the upstream marker, so the job
 * is listed as `upstream_inaccessible` and kept in that marker's lane: retried within the window,
 * then parked with the maintainer report.
 */
export const UPSTREAM_OBJECT_REFUSAL_NOTE = `${OPENNEURO_UPSTREAM_MARKER} ${UPSTREAM_REFUSAL_PHRASE} to a signed read of the current key and to an anonymous read of the versioned URL; a retry succeeds only once OpenNeuro serves them`;

/** Counts of the quarantine-recovery pass, by what it did. */
export interface QuarantineRecoveryResult {
  /** `reached_complete` sent back through the verify path (`incomplete`). */
  toVerify: number;
  /** Put in the retry lane (`failed`): a `not_found_dataset` discovery lists again, or a job with
   *  no diagnosis. */
  toRetry: number;
  /** `not_found_dataset` that discovery does not list: the note appended. */
  notFoundUpstream: number;
  /** A copy OpenNeuro refused: the upstream note appended. */
  upstreamRefused: number;
}

/**
 * Under "The importer has no pace cap, and quarantined imports recover by cause", this pass
 * retries, reclassifies, or annotates quarantined jobs by {@link classifyQuarantineCause}:
 *   - `reached_complete` -> `incomplete` with `integrity_checked_at` cleared and `next_retry_at`
 *     now, so the daily engine reads the bucket (the import verify path) and recovers it or
 *     re-sends it; never straight to `complete`;
 *   - `not_found_dataset` -> a listing from any completed scan moves the job to `failed`.
 *     An unlisted id gets the discovery note appended only with matching counts, zero unresolved
 *     GraphQL errors, and no uncertainty about that id. Other jobs stay eligible for a later scan.
 *   - `upstream_object_refused` -> {@link UPSTREAM_OBJECT_REFUSAL_NOTE} appended;
 *   - `no_failure_line` -> `failed`, into the retry lane;
 *   - `stays`, `listed` -> nothing.
 * At most `limit` jobs are changed; each change is audited as {@link QUARANTINE_RECOVERED_ACTION},
 * which also makes it once. Every write is guarded by `status = 'quarantined'`, so a job a callback
 * moved meanwhile is left alone. A failed write is logged and the pass goes on.
 */
export async function recoverQuarantinedImports(
  db: D1Database,
  opts: {
    now: number;
    discovered: {
      listed: ReadonlySet<string>;
      unsettled: ReadonlySet<string>;
      countsExact: boolean;
      unresolvedErrors: number;
    } | null;
    limit?: number;
  },
): Promise<QuarantineRecoveryResult> {
  const result: QuarantineRecoveryResult = {
    toVerify: 0,
    toRetry: 0,
    notFoundUpstream: 0,
    upstreamRefused: 0,
  };
  const limit = opts.limit ?? QUARANTINE_RECOVERY_BATCH;
  const read = await db.prepare(QUARANTINE_RECOVERY_CANDIDATES_QUERY).all<{
    dataset_id: string;
    source_id: string | null;
    stage: string | null;
    last_error: string | null;
  }>();
  // A null result would look like "nothing quarantined": throw, as the other reads do.
  if (!read.results)
    throw new Error("[import-retry] quarantine recovery: D1 returned null results");
  const rows = read.results;
  const nowSql = nowSqlite(opts.now);
  let changed = 0;
  for (const row of rows) {
    if (changed >= limit) break;
    const cause = classifyQuarantineCause({ stage: row.stage, lastError: row.last_error });
    let action: keyof QuarantineRecoveryResult | null = null;
    let stmt: D1PreparedStatement | null = null;
    if (cause === "reached_complete") {
      action = "toVerify";
      stmt = db
        .prepare(
          `UPDATE import_jobs
              SET status = 'incomplete', integrity_checked_at = NULL,
                  first_incomplete_at = COALESCE(first_incomplete_at, ?2),
                  next_retry_at = ?2, updated_at = ?2
            WHERE dataset_id = ?1 AND status = 'quarantined'`,
        )
        .bind(row.dataset_id, nowSql);
    } else if (cause === "no_failure_line" || cause === "not_found_dataset") {
      if (cause === "not_found_dataset") {
        const { discovered } = opts;
        if (!row.source_id || discovered === null) continue;
        if (!discovered.listed.has(row.source_id)) {
          if (!discovered.countsExact) continue;
          if (discovered.unresolvedErrors > 0) continue;
          if (discovered.unsettled.has(row.source_id)) continue;
          action = "notFoundUpstream";
          stmt = appendNote(db, row.dataset_id, " ", notFoundUpstreamNote(new Date(opts.now)));
        }
      }
      if (stmt === null) {
        action = "toRetry";
        stmt = db
          .prepare(
            `UPDATE import_jobs
                SET status = 'failed', next_retry_at = NULL, updated_at = ?2
              WHERE dataset_id = ?1 AND status = 'quarantined'`,
          )
          .bind(row.dataset_id, nowSql);
      }
    } else if (cause === "upstream_object_refused") {
      // Listed with its upstream cause, and not retried before the engine's base back-off: only
      // OpenNeuro can change what it refuses, so the fast first retry never takes it either.
      action = "upstreamRefused";
      stmt = db
        .prepare(
          `UPDATE import_jobs
              SET last_error = CASE WHEN last_error IS NULL OR TRIM(last_error) = '' THEN ?2
                                    ELSE last_error || '; ' || ?2 END,
                  next_retry_at = ?3, updated_at = datetime('now')
            WHERE dataset_id = ?1 AND status = 'quarantined'`,
        )
        .bind(
          row.dataset_id,
          UPSTREAM_OBJECT_REFUSAL_NOTE,
          nowSqlite(opts.now + RETRY_BACKOFF_BASE_MS),
        );
    }
    if (action === null || stmt === null) continue;
    try {
      const upd = await stmt.run();
      if ((upd.meta.changes ?? 0) === 0) continue;
      await writeAudit(db, QUARANTINE_RECOVERED_ACTION, row.dataset_id, { cause, action });
      result[action]++;
      changed++;
    } catch (err) {
      console.error(
        `[import-retry] quarantine recovery (${cause}) failed for ${row.dataset_id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return result;
}

/** Append `note` to a quarantined job's `last_error` after `separator` (ADR 0051: never replace). */
function appendNote(
  db: D1Database,
  datasetId: string,
  separator: string,
  note: string,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE import_jobs
          SET last_error = CASE WHEN last_error IS NULL OR TRIM(last_error) = '' THEN ?3
                                ELSE last_error || ?2 || ?3 END,
              updated_at = datetime('now')
        WHERE dataset_id = ?1 AND status = 'quarantined'`,
    )
    .bind(datasetId, separator, note);
}

/**
 * The daily sweep's plan over its verified candidates, within the dispatch budget the tick obeys
 * (ADR 0158): a running back-off, an unread or full queue, or no headroom sends nothing (recover
 * and blocklist decisions still apply); at most {@link MAX_RECOVERY_DISPATCHES_PER_TICK} and the
 * budget go; the first failed dispatch stops the sweep, and a GitHub rate signal there records a
 * back-off. Split out of {@link sweepImportRetries}, whose S3 reads cannot be pointed at a
 * stand-in, so a test drives it.
 */
export async function runDailyRetryTick(
  env: Bindings,
  inputs: RetryCandidateInput[],
  now: number,
  deps: RetryPlanDeps = {},
): Promise<Awaited<ReturnType<typeof applyRetryPlan>>> {
  let maxDispatches = 0;
  let backoffState: Awaited<ReturnType<typeof readDispatchBudget>> | null = null;
  try {
    const token = await (deps.token ?? getDatasetsToken)(env);
    backoffState = await readDispatchBudget(env, token, now);
    if (backoffState.ok) {
      maxDispatches = Math.min(backoffState.budget, MAX_RECOVERY_DISPATCHES_PER_TICK);
    } else {
      console.log(`[import-retry] no dispatches this sweep: ${backoffState.skipped}`);
    }
  } catch (err) {
    console.error(
      "[import-retry] dispatch budget unread; no dispatches this sweep:",
      err instanceof Error ? err.message : String(err),
    );
  }
  const result = await runRetryTick(
    env,
    inputs,
    now,
    { ...deps, stopOnDispatchFailure: true },
    maxDispatches,
  );
  const signal =
    result.dispatchError instanceof GitHubRefusal ? result.dispatchError.rateSignal : null;
  if (signal && backoffState?.ok) {
    await recordBackoff(env.DB, now, backoffState.backoffState, signal);
  }
  return result;
}

/**
 * Prod-only cron sweep: reclassify, then retry/blocklist eligible candidates,
 * then re-check blocklisted rows. Defense-in-depth guard mirrors
 * archiveRetrySweep/reconcileReservedVersionDois -- the dev/staging D1 is a
 * partial PRODUCTION MIRROR and this sweep dispatches GitHub work against the
 * shared nemarDatasets org, so it must never run off-prod even if the cron
 * allowlist in index.ts is ever miswired.
 */
export async function sweepImportRetries(
  env: Bindings,
  /** The bucket read of every lane: the real one, or, in a test, the same read over a stand-in.
   *  Every real caller omits it. */
  deps: { verify?: ScheduledVerify } = {},
): Promise<void> {
  if (isNonProductionEnv(env)) {
    console.log("[import-retry] sweepImportRetries skipped (non-production)");
    return;
  }

  const reclassified = await reclassifyCompleteRows(env, RECLASSIFY_BATCH, deps);

  const now = Date.now();
  const nowSql = nowSqlite(now);

  let candidateRows: CandidateRow[];
  try {
    const res = await env.DB.prepare(IMPORT_RETRY_CANDIDATES_QUERY)
      .bind(nowSql, IMPORT_RETRY_BATCH)
      .all<CandidateRow>();
    candidateRows = res.results ?? [];
  } catch (err) {
    console.error(
      "[import-retry] candidate query failed:",
      err instanceof Error ? err.message : String(err),
    );
    candidateRows = [];
  }

  const inputs: RetryCandidateInput[] = [];
  for (const row of candidateRows) {
    const verified = await verifyClaimedRow(env, row.dataset_id, now, "verify", deps.verify);
    if (verified === null) continue;
    // Stamp datasets/dataset_versions HERE, for every candidate regardless of
    // which decision it ends up with (#980 review fix): stamping only on the
    // `recover` branch below missed `dispatch`/`blocklist` candidates -- the
    // ones just freshly confirmed INCOMPLETE, exactly the #967 signature this
    // whole sweep exists to catch. Per-row isolation, like the sweep route: a
    // stamp failure must not abort the batch and starve sibling datasets.
    try {
      await stampDatasetIntegrity(env.DB, row.dataset_id, verified);
    } catch (err) {
      console.error(
        `[import-retry] stamp failed for ${row.dataset_id}:`,
        err instanceof Error ? err.message : String(err),
      );
      continue;
    }
    // Decided on the judged reading (ADR 0164): a mirror's covered gap is `recover`, not a dispatch.
    let judged: { complete: boolean };
    try {
      judged = await judgedIntegrity(env.DB, row.dataset_id, verified);
    } catch (err) {
      console.error(
        `[import-retry] gap read failed for ${row.dataset_id}:`,
        err instanceof Error ? err.message : String(err),
      );
      continue;
    }
    inputs.push(retryCandidateInput(row, judged, now));
  }

  const { recovered, blocklisted, dispatched, newlyBlocklisted } = await runDailyRetryTick(
    env,
    inputs,
    now,
  );

  // Blocklist slow re-check: cheap S3-only re-verify, no GitHub dispatch.
  let recheckRows: CandidateRow[] = [];
  try {
    const res = await env.DB.prepare(BLOCKLIST_RECHECK_QUERY)
      .bind(nowSql, IMPORT_RETRY_BATCH)
      .all<CandidateRow>();
    recheckRows = res.results ?? [];
  } catch (err) {
    console.error(
      "[import-retry] blocklist recheck query failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
  let blocklistRecovered = 0;
  for (const row of recheckRows) {
    const verified = await verifyClaimedRow(
      env,
      row.dataset_id,
      now,
      "blocklist recheck verify",
      deps.verify,
    );
    if (verified === null) continue;
    // Same stamp as the reclassify/recover paths above (#980): a blocklisted
    // row un-parking here is exactly as informative as any other recover, and
    // an access-restored dataset should not have to wait for the general
    // sweep to reflect it. Isolated the same way -- a stamp failure must not
    // abort the recheck batch and starve sibling rows.
    try {
      await stampDatasetIntegrity(env.DB, row.dataset_id, verified);
    } catch (err) {
      console.error(
        `[import-retry] blocklist recheck stamp failed for ${row.dataset_id}:`,
        err instanceof Error ? err.message : String(err),
      );
      continue;
    }
    let judged: { complete: boolean };
    try {
      judged = await judgedIntegrity(env.DB, row.dataset_id, verified);
    } catch (err) {
      console.error(
        `[import-retry] blocklist recheck gap read failed for ${row.dataset_id}:`,
        err instanceof Error ? err.message : String(err),
      );
      continue;
    }
    if (judged.complete) {
      await recoverRow(env.DB, row.dataset_id);
      blocklistRecovered++;
      continue;
    }
    const upd = await env.DB.prepare(
      "UPDATE import_jobs SET next_retry_at = ?, integrity_checked_at = datetime('now') WHERE dataset_id = ?",
    )
      .bind(nowSqlite(now + BLOCKLIST_RECHECK_MS), row.dataset_id)
      .run();
    if ((upd.meta.changes ?? 0) === 0) {
      console.error(`[import-retry] blocklist-recheck UPDATE matched 0 rows for ${row.dataset_id}`);
    }
  }

  if (newlyBlocklisted.length > 0) {
    await sendMaintainerReportIfDue(env, newlyBlocklisted);
  }

  console.log(
    `[import-retry] reclassified=${reclassified.reclassified}/${reclassified.checked} candidates=${candidateRows.length} recovered=${recovered} blocklisted=${blocklisted} dispatched=${dispatched} blocklistRecovered=${blocklistRecovered}/${recheckRows.length}`,
  );
}

/**
 * Batch the newly-blocklisted (upstream-inaccessible) datasets from this tick
 * into one OpenNeuro maintainer report email, gated by
 * OPENNEURO_MAINTAINER_EMAIL_ENABLED (see decideMaintainerNotification). The
 * report is always computed and audit-logged; `maintainer_notified_at` is
 * only stamped -- and the once-per-dataset guard only satisfied -- on a real
 * send, so a dry-run tick never silently marks a dataset "notified".
 */
export async function sendMaintainerReportIfDue(
  env: Bindings,
  candidates: Array<{ datasetId: string; sourceId: string | null }>,
): Promise<void> {
  // Re-query maintainer_notified_at fresh rather than trusting the in-memory
  // list: defensive against this function being invoked twice for the same
  // tick (it isn't, today, but the guard should hold on its own).
  const candidatePlaceholders = candidates.map(() => "?").join(",");
  const res = await env.DB.prepare(
    `SELECT dataset_id, source_id, first_incomplete_at, recovery_attempts
       FROM import_jobs
      WHERE dataset_id IN (${candidatePlaceholders}) AND maintainer_notified_at IS NULL`,
  )
    .bind(...candidates.map((c) => c.datasetId))
    .all<{
      dataset_id: string;
      source_id: string | null;
      first_incomplete_at: string | null;
      recovery_attempts: number;
    }>();
  const due = res.results ?? [];
  if (due.length === 0) return;

  const enabled = (env.OPENNEURO_MAINTAINER_EMAIL_ENABLED ?? "").trim().toLowerCase() === "true";
  const recipient = env.OPENNEURO_SUPPORT_EMAIL?.trim();
  const decision = decideMaintainerNotification({
    enabled,
    hasRecipient: Boolean(recipient),
    alreadyNotified: false, // the query above already filters those out
  });

  await writeAudit(env.DB, "import_maintainer_report_computed", "batch", {
    decision,
    datasets: due.map((d) => d.dataset_id),
  });

  if (decision !== "send") {
    console.log(
      `[import-retry] maintainer report dry-run (${decision}): ${due.length} dataset(s) would be reported`,
    );
    return;
  }
  if (!recipient) {
    // decision === "send" implies hasRecipient was true, so this is
    // unreachable in practice; kept as a real narrowing check (not an
    // assertion) so TypeScript proves `recipient` is a string below.
    console.error("[import-retry] maintainer report send skipped: no recipient configured");
    return;
  }
  if (!isMailConfigured(env)) {
    console.error(
      "[import-retry] maintainer report send skipped: the EMAIL send_email binding is not configured",
    );
    return;
  }

  const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
  try {
    await sendOpenNeuroMaintainerReport(
      recipient,
      due.map((d) => ({
        datasetId: d.dataset_id,
        sourceId: d.source_id ?? "unknown",
        firstIncompleteAt: d.first_incomplete_at,
        recoveryAttempts: d.recovery_attempts,
      })),
      fromEmail,
      replyTo,
      isDev,
      env,
    );
    await stampMaintainerNotified(
      env.DB,
      due.map((d) => d.dataset_id),
    );
  } catch (err) {
    console.error(
      "[import-retry] maintainer report send failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Stamp `maintainer_notified_at` for exactly the dataset ids given -- called
 * after a successful send. Extracted so its placeholder/bind count is a
 * self-contained invariant of ITS OWN argument, not something a caller can
 * accidentally source from a differently-sized array: `datasetIds` here is
 * `due` (the subset of `candidates` still needing notification after the
 * maintainer_notified_at IS NULL filter), and reusing a `candidates`-sized
 * placeholder string for it was exactly the #969 review bug -- D1 throws
 * "wrong number of parameter bindings" whenever the two lengths differ,
 * which fires AFTER the email already sent, silently losing the stamp and
 * breaking the once-per-dataset guarantee on the next tick. Exported for a
 * direct, network-free test of this exact invariant.
 */
export async function stampMaintainerNotified(db: D1Database, datasetIds: string[]): Promise<void> {
  if (datasetIds.length === 0) return;
  const duePlaceholders = datasetIds.map(() => "?").join(",");
  const upd = await db
    .prepare(
      `UPDATE import_jobs SET maintainer_notified_at = datetime('now') WHERE dataset_id IN (${duePlaceholders})`,
    )
    .bind(...datasetIds)
    .run();
  if ((upd.meta.changes ?? 0) !== datasetIds.length) {
    // Best-effort even after this fix: a D1 error surfaces via the caller's
    // catch, but a SUCCESSFUL write that matches fewer rows than expected
    // (e.g. a concurrent write already touched a row) still means some
    // recipients are unstamped -- worst case a later duplicate report, not
    // a lost/incorrect one, so this only logs rather than retrying.
    console.error(
      `[import-retry] maintainer_notified_at UPDATE matched ${upd.meta.changes ?? 0} of ${datasetIds.length} expected rows`,
    );
  }
}
