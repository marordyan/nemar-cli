/**
 * The automatic denial of a publication request, Worker side (ADR 0139, decisions 1 to 4).
 *
 * After a review's result is stored ({@link afterPublicationReviewStored}, called by the result
 * callback before the request's mail):
 *
 *  1. A first run whose `fail` is eligible (`autoDenyEligibility`) starts a confirming run on the
 *     confirming model over the same inputs (`startConfirmingReview`), unless the mode is `off`.
 *     Its live row holds the administrators' mail until it decides.
 *  2. A confirming run's result decides. It confirms when it is eligible too, its input digest is
 *     the first run's, and it names at least one eligible code the first run named; otherwise the
 *     first run is marked `disagreed` and the request goes to the administrators as before. A
 *     request that changed since (no longer waiting, the review no longer in force, anonymous, two
 *     earlier automatic denials) is `not_eligible`.
 *  3. A confirmation claims a place under the cap, atomically, BEFORE anything is recorded as
 *     denied or as would-deny. The cap counts the previous 24 hours, a rolling window, not a UTC
 *     day. Past it the first run is `capped`, with the mode it was capped in, and the
 *     administrators' mail says "recommended: deny".
 *  4. In `shadow`, the claim records `would_deny` and nothing else happens. In `on`, and only in
 *     exactly `on`, the shared deny function (`denyPublicationRequest`) denies the request as the
 *     nemarAdmin service account, with the claim, the write, `auto_denied = 1` and the audit row in
 *     ONE batch. The write is guarded on the request still waiting, no approval in flight, the
 *     review still the one in force and the claim just taken; a lost race takes the claim back and
 *     records `not_eligible`. The depositor and the dataset's owner are then mailed.
 *
 * The mode is read from the environment at each step, so switching it off stops a confirmation
 * already running from denying anything. Nothing here throws to its caller but a database fault,
 * which the store logs; the mail follows whatever happened.
 *
 * A request capped in `on` is resumed by the publication cron tick ({@link resumeCappedDenials}):
 * oldest first, while the window has room, it is checked again without a new model call and
 * denied exactly as a confirmed agreement is, or marked `not_eligible` with the reason a person
 * decides (ADR 0139, as amended by the owner on 2026-11-28).
 *
 * The administrators' daily digest ({@link sendAutoDenyDigest}) and the reversal
 * ({@link restorePublicationRequest}) are here too.
 */

import { isOneOf } from "../../../shared/pr-review.js";
import {
  AUTO_DENY_REASON_CODES,
  AUTO_DENY_RESUME_BATCH,
  AUTO_DENY_RESUME_MAX_HOURS,
  type AutoDenyCode,
  type AutoDenyMode,
  type AutoDenyReasonCode,
  type AutoDenyResumeWhy,
  type AutoDenyState,
  CAPPED_STATES,
  DENIAL_MAIL_MAX_ATTEMPTS,
  DIGEST_STATES,
  type DenialMailState,
  type Eligibility,
  MAX_EARLIER_AUTO_DENIALS,
  RESUME_WHY_OF_INELIGIBLE,
  type RestoreRefusal,
  autoDenyCodesColumn,
  autoDenyCodesOf,
  autoDenyDailyCapOf,
  autoDenyEligibility,
  autoDenyModeOf,
  autoDenyResumeWhyOf,
  confirmationOf,
  deniedReasonOf,
  eligibleCodesOf,
  reasonOfCode,
} from "../../../shared/publication-auto-deny.js";
import {
  type PublicationReviewReproducibility,
  reproducibilityOf,
} from "../../../shared/publication-review.js";
import { AUTO_DENY_AUDIT_ACTION } from "../../../shared/resubmission-note.js";
import { AUDIT_IF_PREVIOUS_CHANGED_SQL, auditLogParams } from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import { nameFollowsASourceOfSnapshot, parseServedMetadata } from "./decision-card.js";
import {
  type AutoDenyDigestRow,
  DevEmailFenceError,
  getAdminEmailsForCategory,
  resolveEmailConfig,
  sendAutoDeniedEmail,
  sendAutoDenyDigestEmail,
} from "./email.js";
import { isNonProductionEnv } from "./environment.js";
import { LOOKUP_ONCE } from "./github/contents.js";
import { readStoredReport } from "./identifier-screen-stored.js";
import { verifyScreenHead } from "./identifier-screen.js";
import { denyPublicationRequest } from "./publication-deny.js";
import { errorWords } from "./publication-review-log.js";
import {
  type PublicationReviewRow,
  ROW_COLUMNS,
  readReview,
  readReviewByKey,
  rowViewOf,
  screenedHeadSql,
  toRow,
} from "./publication-review-rows.js";
import { startConfirmingReview } from "./publication-review.js";

type Db = D1Database;

/** The service account an automatic denial is made as (migration 0009); looked up, never hard-coded. */
export const SERVICE_ACCOUNT_USERNAME = "nemarAdmin";

/** The mode, as the Worker reads `PUBLICATION_AUTO_DENY_MODE` now. */
export function autoDenyMode(env: Pick<Bindings, "PUBLICATION_AUTO_DENY_MODE">): AutoDenyMode {
  return autoDenyModeOf(env.PUBLICATION_AUTO_DENY_MODE);
}

/**
 * The cap, as the Worker reads `PUBLICATION_AUTO_DENY_DAILY_CAP` now: the most automatic denials
 * (and shadow agreements) in the previous 24 hours, a rolling window, whatever the variable's name.
 */
export function autoDenyDailyCap(env: Pick<Bindings, "PUBLICATION_AUTO_DENY_DAILY_CAP">): number {
  return autoDenyDailyCapOf(env.PUBLICATION_AUTO_DENY_DAILY_CAP);
}

function sqlList(words: readonly string[]): string {
  return words
    .map((w) => {
      if (!/^[a-z_]+$/.test(w)) throw new Error("not a plain word");
      return `'${w}'`;
    })
    .join(", ");
}

// ---------------------------------------------------------------------------------------------
// Eligibility, read now
// ---------------------------------------------------------------------------------------------

interface RequestNow {
  id: number;
  dataset_id: string;
  status: string;
  anonymous: number;
  requested_by: number;
  identifier_screen_report: string | null;
}

/** The request of a review as it stands now, and its dataset's earlier automatic denials. */
async function requestNow(
  db: Db,
  row: PublicationReviewRow,
): Promise<{ request: RequestNow; earlier: number } | null> {
  const request = await db
    .prepare(
      `SELECT id, dataset_id, status, anonymous, requested_by, identifier_screen_report
         FROM publication_requests WHERE id = ? AND dataset_id = ?`,
    )
    .bind(row.requestId, row.datasetId)
    .first<RequestNow>();
  if (!request) return null;
  const earlier = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM publication_requests
        WHERE dataset_id = ? AND id < ? AND auto_denied = 1`,
    )
    .bind(row.datasetId, row.requestId)
    .first<{ n: number }>();
  return { request, earlier: Number(earlier?.n ?? 0) };
}

/**
 * A row's eligibility against its request now. `first` is the first run whose currency decides:
 * the review in force is the first run of the request's screened head and flag, and a confirming
 * row is about that same commit and kind.
 */
async function eligibilityOf(
  db: Db,
  row: PublicationReviewRow,
  first: PublicationReviewRow,
  now: { request: RequestNow; earlier: number },
): Promise<Eligibility> {
  const view = rowViewOf(row, Date.now());
  const report = view.kind === "reported" ? view.report : null;
  const head = readStoredReport(now.request.identifier_screen_report)?.head ?? null;
  const anonymous = now.request.anonymous === 1;
  let current = head === first.headSha && anonymous === first.anonymous;
  if (current) {
    const inForce = await readReviewByKey(db, first.requestId, first.headSha, first.anonymous);
    current = inForce?.id === first.id;
  }
  return autoDenyEligibility({
    state: row.state,
    report,
    current,
    requestStatus: now.request.status,
    anonymous,
    earlierAutoDenials: now.earlier,
    nameFollowsASource: await nameFollowsASourceOf(db, first),
  });
}

/**
 * Whether the reviewed Name follows the title of a declared source, a publication included, from
 * the snapshot of what the first run was served (migration 0163): its `Name` and `Authors` and the
 * declared sources' titles. Null when the snapshot, its description or its titles were not kept
 * (a review served before the titles were, or a snapshot too long for its column), or when some
 * declared source has no whole title on record, which protects the Name: a person decides.
 */
async function nameFollowsASourceOf(db: Db, first: PublicationReviewRow): Promise<boolean | null> {
  const r = await db
    .prepare("SELECT served_metadata FROM publication_reviews WHERE id = ?")
    .bind(first.id)
    .first<{ served_metadata: string | null }>();
  return nameFollowsASourceOfSnapshot(parseServedMetadata(r?.served_metadata ?? null));
}

/** The reasons that say the request changed, not that the reviews disagree. */
const REQUEST_CHANGED: readonly string[] = [
  "not_current",
  "not_requested",
  "anonymous",
  "earlier_auto_denials",
];

// ---------------------------------------------------------------------------------------------
// After a result is stored
// ---------------------------------------------------------------------------------------------

/** What the step did, for the log and the tests. */
export type AfterStoreOutcome =
  | "off"
  | "no_row"
  | "not_eligible"
  | "confirming"
  | "confirm_not_started"
  /** A resumed claim found the row already denied by another tick: nothing was done here. */
  | "taken"
  /** The resume could not read the repository's `main` (no credential, GitHub failed): nothing was decided. */
  | "head_unverified"
  | AutoDenyState;

/**
 * The automatic denial's step after a review's result is stored. A first run's eligible fail
 * starts its confirming run; a confirming run's result decides. Off: nothing at all.
 */
export async function afterPublicationReviewStored(env: Bindings, reviewId: number): Promise<void> {
  const outcome = await autoDenyStep(env, reviewId);
  if (outcome !== "off" && outcome !== "no_row" && outcome !== "not_eligible") {
    console.log(`[auto-deny] review ${reviewId}: ${outcome}`);
  }
}

/** {@link afterPublicationReviewStored}, with what it did. */
export async function autoDenyStep(env: Bindings, reviewId: number): Promise<AfterStoreOutcome> {
  if (autoDenyMode(env) === "off") return "off";
  const db = env.DB;
  const row = await readReview(db, reviewId);
  if (!row) return "no_row";
  if (row.confirmOf === null) {
    const now = await requestNow(db, row);
    if (!now) return "no_row";
    // A first run the automatic denial already acted on (a restore among them) never starts
    // another confirming run: a restored commit is not denied automatically again.
    if (row.autoDenyState !== "none") return "not_eligible";
    const eligibility = await eligibilityOf(db, row, row, now);
    if (!eligibility.eligible) return "not_eligible";
    const started = await startConfirmingReview(env, row);
    if (started.started) return "confirming";
    // A second start of the same confirmation is not a failure of it.
    if (started.reason === "duplicate") return "confirm_not_started";
    // The request stopped waiting between the store and the start: it changed, not the reviews.
    if (started.reason === "request_not_requested") {
      await markFirst(db, row.id, "not_eligible");
      return "not_eligible";
    }
    // Nothing will confirm this fail. EVERY other `started: false` reason lands here on purpose,
    // `running` and `has_result` included (the dispatch failed, the Worker could not hand it over,
    // the platform's allowance declined it, the review is off or not this Worker's, or anything a
    // start may answer later): it fails closed, never toward a deny, and a person decides.
    await markFirst(db, row.id, "confirm_failed");
    return "confirm_failed";
  }
  const first = await readReview(db, row.confirmOf);
  if (!first || first.confirmOf !== null) return "no_row";
  return decide(env, first, row);
}

/**
 * Write a first run's word, once, while it still says `none`. `codes` are an agreement's codes
 * (migration 0164), for the states that record one; null for every other state.
 */
async function markFirst(
  db: Db,
  firstId: number,
  state: AutoDenyState,
  codes: readonly AutoDenyCode[] | null = null,
  cappedMode: "shadow" | "on" | null = null,
): Promise<boolean> {
  const r = await db
    .prepare(
      `UPDATE publication_reviews SET auto_deny_state = ?, auto_deny_codes = ?,
              auto_deny_capped_mode = ?, auto_deny_at = datetime('now')
        WHERE id = ? AND confirm_of IS NULL AND auto_deny_state = 'none'`,
    )
    .bind(
      state,
      codes === null ? null : autoDenyCodesColumn(codes),
      state === "capped" ? cappedMode : null,
      firstId,
    )
    .run();
  return (r.meta.changes ?? 0) === 1;
}

/**
 * The first runs the cap counts now: every one recorded {@link CAPPED_STATES} in the previous 24
 * hours, a rolling window (not a UTC day).
 */
const IN_CAP_WINDOW_SQL = `SELECT COUNT(*) FROM publication_reviews AS c
             WHERE c.auto_deny_state IN (${sqlList(CAPPED_STATES)})
               AND c.auto_deny_at >= datetime('now', '-1 day')`;

/**
 * The cap's claim: one conditional write that records `state` and the agreement's codes on the
 * first run only while it still holds `from` and fewer than `cap` first runs were counted in the
 * window ({@link IN_CAP_WINDOW_SQL}). One statement, so two claims that race cannot both take the
 * last place, and two resumes of the same capped row cannot both take it. A claim from `capped`
 * also requires no override on record. Binds: the state, the codes (`autoDenyCodesColumn`), the id
 * and the cap. Exported for the tests that run two claims against one row.
 */
export function claimSql(from: "none" | "capped" = "none"): string {
  // A resumed claim also requires that no administrator recorded an override (an approval over the
  // fail) since the row was read: an administrator's decision always wins.
  const override = from === "capped" ? " AND override_by IS NULL" : "";
  return `UPDATE publication_reviews SET auto_deny_state = ?, auto_deny_codes = ?,
            auto_deny_at = datetime('now')
     WHERE id = ? AND confirm_of IS NULL AND auto_deny_state = '${from}'${override}
       AND (${IN_CAP_WINDOW_SQL}) < ?`;
}

async function stateOf(db: Db, id: number): Promise<string | null> {
  const r = await db
    .prepare("SELECT auto_deny_state FROM publication_reviews WHERE id = ?")
    .bind(id)
    .first<{ auto_deny_state: string }>();
  return r?.auto_deny_state ?? null;
}

/** The confirming run's result decides what the first run's fail does. */
async function decide(
  env: Bindings,
  first: PublicationReviewRow,
  confirm: PublicationReviewRow,
): Promise<AfterStoreOutcome> {
  const db = env.DB;
  if (first.autoDenyState !== "none") return first.autoDenyState as AutoDenyState;
  const now = await requestNow(db, first);
  if (!now) return "no_row";
  // A confirming run that reported nothing confirms nothing: a state of its own, never a deny.
  if (confirm.state !== "reported") {
    await markFirst(db, first.id, "confirm_failed");
    return "confirm_failed";
  }
  const a = await eligibilityOf(db, first, first, now);
  const b = await eligibilityOf(db, confirm, first, now);
  const changed = [a, b].some((e) => !e.eligible && REQUEST_CHANGED.includes(e.why));
  if (changed) {
    await markFirst(db, first.id, "not_eligible");
    return "not_eligible";
  }
  const agreement = confirmationOf(
    { eligibility: a, inputDigest: first.inputDigest, promptVersion: first.promptVersion },
    { eligibility: b, inputDigest: confirm.inputDigest, promptVersion: confirm.promptVersion },
  );
  if (!agreement.agrees) {
    await markFirst(db, first.id, "disagreed");
    return "disagreed";
  }

  // Read again here, at the moment of acting: only exactly `on` denies.
  const mode = autoDenyMode(env);
  const cap = autoDenyDailyCap(env);
  if (mode === "off") return "none";
  if (mode === "shadow") {
    const claimed = await db
      .prepare(claimSql())
      .bind("would_deny", autoDenyCodesColumn(agreement.codes), first.id, cap)
      .run();
    if ((claimed.meta.changes ?? 0) === 1) return "would_deny";
    if (await markFirst(db, first.id, "capped", agreement.codes, "shadow")) return "capped";
    return ((await stateOf(db, first.id)) ?? "none") as AutoDenyState;
  }
  return denyAutomatically(env, first, confirm, agreement.codes, agreement.reasons, cap);
}

/**
 * Mode `on`: claim, deny, mark and audit in one batch, then mail. `from` is the word the claim
 * takes the first run from: `none` for an agreement just made, `capped` for one the resume takes
 * up ({@link resumeCappedDenials}); the denial, its audit row and its mail are the same.
 */
async function denyAutomatically(
  env: Bindings,
  first: PublicationReviewRow,
  confirm: PublicationReviewRow,
  codes: AutoDenyCode[],
  reasons: AutoDenyReasonCode[],
  cap: number,
  from: "none" | "capped" = "none",
): Promise<AfterStoreOutcome> {
  const db = env.DB;
  const service = await db
    .prepare("SELECT id FROM users WHERE username = ? AND deleted_at IS NULL")
    .bind(SERVICE_ACCOUNT_USERNAME)
    .first<{ id: number }>();
  if (!service) {
    // Nobody to deny as: a configuration fault, which leaves the request to a person.
    console.error(`[auto-deny] review ${first.id}: the service account is missing; nothing denied`);
    await markFirst(db, first.id, "no_service_account", codes);
    return "no_service_account";
  }
  const details = JSON.stringify({
    request_id: first.requestId,
    review_ids: [first.id, confirm.id],
    head: first.headSha,
    models: [first.models, confirm.models].map((m) => {
      try {
        return m === null ? null : JSON.parse(m);
      } catch {
        return null;
      }
    }),
    prompt_version: first.promptVersion,
    input_digest: first.inputDigest,
    codes,
    reasons,
  });
  const [userId, action, resourceType, resourceId, boundDetails] = auditLogParams({
    userId: service.id,
    action: AUTO_DENY_AUDIT_ACTION,
    resourceType: "dataset",
    resourceId: first.datasetId,
    details,
  });

  // Whether the deny function reached its batch (the claim and the write) or refused before it.
  let batched = false;
  const outcome = await denyPublicationRequest(db, {
    datasetId: first.datasetId,
    requestId: first.requestId,
    deniedBy: service.id,
    reason: deniedReasonOf(reasons),
    set: "auto_denied = 1",
    // The request is still waiting, named, the review's commit is still the screened one, the
    // dataset still has fewer than two earlier automatic denials, and the cap's claim (the first
    // statement of the batch) took the place.
    guard: {
      sql: `status = 'requested' AND anonymous = 0
        AND ${screenedHeadSql("publication_requests")} = ?
        AND (SELECT COUNT(*) FROM publication_requests AS e
              WHERE e.dataset_id = publication_requests.dataset_id
                AND e.id < publication_requests.id AND e.auto_denied = 1) < ?
        AND EXISTS (SELECT 1 FROM publication_reviews AS r
                     WHERE r.id = ? AND r.auto_deny_state = 'denied')`,
      binds: [first.headSha, MAX_EARLIER_AUTO_DENIALS, first.id],
    },
    before: () => {
      batched = true;
      return [db.prepare(claimSql(from)).bind("denied", autoDenyCodesColumn(codes), first.id, cap)];
    },
    after: (requestId) => [
      db
        .prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL)
        .bind(userId, action, resourceType, resourceId, boundDetails),
      // A claim whose write did not land is taken back, in the same transaction.
      db
        .prepare(
          `UPDATE publication_reviews SET auto_deny_state = 'not_eligible'
            WHERE id = ? AND auto_deny_state = 'denied'
              AND NOT EXISTS (SELECT 1 FROM publication_requests
                               WHERE id = ? AND status = 'denied' AND auto_denied = 1)`,
        )
        .bind(first.id, requestId),
    ],
  });

  if (outcome.kind === "denied") {
    await mailDepositor(env, first, confirm, codes);
    return "denied";
  }
  // Refused before the batch (the request moved, an approval runs, it started publishing): no
  // claim was made, and the request changed. Refused by the batch: a claim that took a place was
  // taken back in the same transaction (`not_eligible`, a lost race), and one that took none was
  // past the cap (`none` still).
  if (from === "capped") return resumeRefused(db, first.id, batched);
  if (!batched) {
    await markFirst(db, first.id, "not_eligible");
    return "not_eligible";
  }
  const state = await stateOf(db, first.id);
  if (state === "none") {
    await markFirst(db, first.id, "capped", codes, "on");
    return "capped";
  }
  return (state ?? "none") as AutoDenyState;
}

/**
 * A resumed denial the deny function refused. Before its batch: the request moved (it is no longer
 * waiting, an approval runs, it started publishing), so the row ends `not_eligible`. In the batch:
 * a claim that took the place and lost the write was taken back to `not_eligible` in the same
 * transaction and is given its word here; a claim that took no place leaves the row `capped` (the
 * window is full, or an override landed, which ends it); a row another tick denied first is `taken`.
 */
async function resumeRefused(db: Db, id: number, batched: boolean): Promise<AfterStoreOutcome> {
  if (!batched) {
    await endResume(db, id, "not_requested");
    return "not_eligible";
  }
  const state = await stateOf(db, id);
  if (state === "not_eligible") {
    await db
      .prepare(
        `UPDATE publication_reviews SET auto_deny_resume_why = 'not_requested'
          WHERE id = ? AND auto_deny_state = 'not_eligible' AND auto_deny_resume_why IS NULL`,
      )
      .bind(id)
      .run();
    return "not_eligible";
  }
  if (state === "denied") return "taken";
  // Still capped: no place was free, or an administrator recorded an override between the read and
  // the claim (the claim requires none). The override ends the wait; a full window does not.
  if (state === "capped") {
    const r = await db
      .prepare("SELECT override_by FROM publication_reviews WHERE id = ?")
      .bind(id)
      .first<{ override_by: number | null }>();
    if (r?.override_by !== null && r?.override_by !== undefined) {
      await endResume(db, id, "administrator_decided");
      return "not_eligible";
    }
  }
  return (state ?? "none") as AutoDenyState;
}

// ---------------------------------------------------------------------------------------------
// The resume of a capped request (ADR 0139, as amended by the owner on 2026-11-28)
// ---------------------------------------------------------------------------------------------

/** Consecutive rows whose `main` could not be read after which a tick stops (GitHub is likely down). */
export const RESUME_MAX_UNVERIFIED_IN_A_ROW = 3;

/** How many capped rows one tick reads at most; rows it ends without a denial cost no room. */
const RESUME_SCAN_LIMIT = 50;

/** End a capped row's wait: `not_eligible`, with why, while it is still `capped`. */
async function endResume(db: Db, id: number, why: AutoDenyResumeWhy): Promise<boolean> {
  const r = await db
    .prepare(
      `UPDATE publication_reviews SET auto_deny_state = 'not_eligible', auto_deny_resume_why = ?,
              auto_deny_at = datetime('now')
        WHERE id = ? AND confirm_of IS NULL AND auto_deny_state = 'capped'`,
    )
    .bind(why, id)
    .run();
  return (r.meta.changes ?? 0) === 1;
}

export interface ResumeResult {
  /** Not production, or the mode is not exactly `on`: nothing was read. */
  skipped: boolean;
  /** The free places in the window when the tick began. */
  room: number;
  /** Capped rows read. */
  read: number;
  denied: number;
  /** Rows ended `not_eligible`, a person to decide. */
  ended: number;
  /** Rows skipped because their repository's `main` could not be read; they stay capped. */
  unverified: number;
}

/**
 * The resume of capped requests. PRODUCTION-ONLY (AGENTS.md's default for a new cron job: it
 * denies requests and mails depositors, and the dev database shares real users), and only in mode
 * exactly `on`: in `shadow` a capped row is never resumed into a denial, and only rows capped in
 * `on` (`auto_deny_capped_mode`) are read.
 *
 * Oldest first (by when they were capped), it denies at most the window's free places and at most
 * {@link AUTO_DENY_RESUME_BATCH} a tick, to pace the mail. Each row is checked again without a new
 * model call ({@link resumeOne}); one that no longer holds ends `not_eligible` with why. The claim
 * of each denial is the cap's own guarded write from `capped`, so concurrent ticks deny a row once
 * and never past the cap.
 */
export async function resumeCappedDenials(
  env: Bindings,
  batch: number = AUTO_DENY_RESUME_BATCH,
): Promise<ResumeResult> {
  const result: ResumeResult = {
    skipped: true,
    room: 0,
    read: 0,
    denied: 0,
    ended: 0,
    unverified: 0,
  };
  if (isNonProductionEnv(env) || autoDenyMode(env) !== "on") return result;
  result.skipped = false;
  const db = env.DB;
  const cap = autoDenyDailyCap(env);
  const counted = await db.prepare(`SELECT (${IN_CAP_WINDOW_SQL}) AS n`).first<{ n: number }>();
  result.room = Math.max(0, cap - Number(counted?.n ?? 0));
  const most = Math.min(result.room, batch);
  if (most === 0) return result;
  const { results } = await db
    .prepare(
      `SELECT ${ROW_COLUMNS}, (auto_deny_at < datetime('now', ?)) AS resume_expired
         FROM publication_reviews
        WHERE confirm_of IS NULL AND auto_deny_state = 'capped' AND auto_deny_capped_mode = 'on'
        ORDER BY auto_deny_at, id LIMIT ?`,
    )
    .bind(`-${AUTO_DENY_RESUME_MAX_HOURS} hours`, RESUME_SCAN_LIMIT)
    .all<Record<string, unknown>>();
  let unverifiedInARow = 0;
  for (const raw of results ?? []) {
    if (result.denied >= most) break;
    result.read++;
    const outcome = await resumeOne(env, toRow(raw), cap, Number(raw.resume_expired) === 1);
    // One repository whose `main` could not be read is skipped (left capped, read again next
    // tick); several in a row look like a GitHub outage, and the tick stops.
    if (outcome === "head_unverified") {
      result.unverified++;
      unverifiedInARow++;
      if (unverifiedInARow >= RESUME_MAX_UNVERIFIED_IN_A_ROW) break;
      continue;
    }
    unverifiedInARow = 0;
    if (outcome === "denied") result.denied++;
    else if (outcome === "not_eligible") result.ended++;
    // The window filled (another denial took the place), the mode changed, or the service account
    // is missing: nothing more this tick.
    else if (outcome === "capped" || outcome === "off" || outcome === "no_service_account") break;
  }
  return result;
}

/**
 * One capped row, checked again now, without a new model call: no administrator recorded an
 * override over the review; the confirming row is still the one
 * on record, reported over the first run's input digest; the request is still `requested`, named,
 * on the reviewed commit, with fewer than two earlier automatic denials, and this review is still
 * the one in force (`eligibilityOf`, the rule a confirmation is decided by); both reports, read by
 * today's rules, still agree; and every stored agreed code is still among the codes they agree on.
 * Then it is denied as {@link decide} denies, with the stored codes; otherwise it ends
 * `not_eligible` with why.
 */
async function resumeOne(
  env: Bindings,
  first: PublicationReviewRow,
  cap: number,
  expired: boolean,
): Promise<AfterStoreOutcome> {
  const db = env.DB;
  const confirm = toRowOrNull(
    await db
      .prepare(`SELECT ${ROW_COLUMNS} FROM publication_reviews WHERE confirm_of = ?`)
      .bind(first.id)
      .first<Record<string, unknown>>(),
  );
  const end = async (why: AutoDenyResumeWhy): Promise<AfterStoreOutcome> => {
    await endResume(db, first.id, why);
    return "not_eligible";
  };
  // An administrator recorded a decision over this review (an approval over its fail, whose
  // dispatch may have failed and left the request waiting): it wins, and nothing denies.
  if (first.overrideBy !== null || first.overrideAt !== null) return end("administrator_decided");
  // An identifier-screen acknowledgment recorded after the row was capped is an administrator's
  // act on the request too.
  const acked = await db
    .prepare(
      `SELECT 1 AS found FROM publication_requests
        WHERE id = ? AND identifier_screen_ack_at IS NOT NULL AND identifier_screen_ack_at > ?`,
    )
    .bind(first.requestId, first.autoDenyAt)
    .first<{ found: number }>();
  if (acked !== null) return end("administrator_decided");
  if (
    confirm === null ||
    confirm.state !== "reported" ||
    first.inputDigest === null ||
    confirm.inputDigest !== first.inputDigest
  ) {
    return end("review_changed");
  }
  const stored = autoDenyCodesOf(first.autoDenyCodes);
  if (stored === null) return end("rules_changed");
  const now = await requestNow(db, first);
  if (!now) return end("not_requested");
  const a = await eligibilityOf(db, first, first, now);
  const b = await eligibilityOf(db, confirm, first, now);
  for (const e of [a, b]) {
    if (!e.eligible) return end(RESUME_WHY_OF_INELIGIBLE[e.why]);
  }
  // Capped too long ago: never resumed, so switching the mode back to `on` denies no old request.
  // Checked after the request's currency, so a request already decided or moved is recorded as
  // such, not as merely old.
  if (expired) return end("expired");
  const agreement = confirmationOf(
    { eligibility: a, inputDigest: first.inputDigest, promptVersion: first.promptVersion },
    { eligibility: b, inputDigest: confirm.inputDigest, promptVersion: confirm.promptVersion },
  );
  if (!agreement.agrees || !stored.every((c) => agreement.codes.includes(c))) {
    return end("rules_changed");
  }
  // The repository's `main` must still be the reviewed commit (the approval gate's own read,
  // `verifyScreenHead`, once, with no sleep): a moved head ends the wait, and a read that fails
  // decides nothing and denies nothing, so the next tick tries again.
  const head = await resumeHeadCheck(env, first);
  if (head === "moved") return end("head_moved");
  if (head === "unverified") return "head_unverified";
  // Read again at the moment of acting: only exactly `on` denies.
  if (autoDenyMode(env) !== "on") return "off";
  const under = new Set(stored.map(reasonOfCode));
  const reasons = AUTO_DENY_REASON_CODES.filter((r) => under.has(r));
  return denyAutomatically(env, first, confirm, stored, reasons, cap, "capped");
}

/**
 * Whether the dataset repository's `main` is still the commit the request's identifier screen read
 * (which the re-check has just found to be the reviewed commit): `current`, `moved`, or `unverified`
 * when the stored screen names no commit, no GitHub credential is available or the read failed.
 */
async function resumeHeadCheck(
  env: Bindings,
  first: PublicationReviewRow,
): Promise<"current" | "moved" | "unverified"> {
  const row = await env.DB.prepare(
    `SELECT identifier_screen_status, identifier_screen_report, identifier_screen_ack_at,
            identifier_screen_ack_by
       FROM publication_requests WHERE id = ?`,
  )
    .bind(first.requestId)
    .first<{
      identifier_screen_status: string | null;
      identifier_screen_report: string | null;
      identifier_screen_ack_at: string | null;
      identifier_screen_ack_by: number | null;
    }>();
  if (!row) return "unverified";
  const outcome = await verifyScreenHead(env, first.datasetId, row, undefined, LOOKUP_ONCE);
  if (outcome.ok) return "current";
  return outcome.refusal.gate === "stale" ? "moved" : "unverified";
}

// ---------------------------------------------------------------------------------------------
// The depositor's mail
// ---------------------------------------------------------------------------------------------

/**
 * The denial mail's recipients: the requester and every account with owner rights on the dataset,
 * once each. The rights the backend grants on a dataset's repository come from two places
 * (`repo-spec.ts`): `datasets.owner_user_id` (maintain) and `dataset_collaborators` (write, with
 * no role column). So the owner is the one account with owner rights, and a collaborator, who can
 * push but not decide on the dataset, is not mailed. A deleted account is never mailed.
 */
const RECIPIENTS_SQL = `SELECT u.email, u.username FROM users u
  WHERE u.deleted_at IS NULL AND u.email IS NOT NULL
    AND (u.id = (SELECT requested_by FROM publication_requests WHERE id = ?)
         OR u.id = (SELECT owner_user_id FROM datasets WHERE dataset_id = ?))
  ORDER BY u.id`;

/**
 * Mail the recipients the transparent account of the denial, and record what became of it on the
 * first run (`denial_mail_state`, one more `denial_mail_attempts`): `failed` when any send failed
 * other than by the dev fence, else `sent` when one went, else `fenced`. Never throws: a mail that
 * could not even be built is `failed`, so the daily tick retries it and the digest shows it.
 */
async function mailDepositor(
  env: Bindings,
  first: PublicationReviewRow,
  confirm: PublicationReviewRow,
  codes: readonly AutoDenyCode[],
): Promise<DenialMailState> {
  let state: DenialMailState = "failed";
  try {
    const { results } = await env.DB.prepare(RECIPIENTS_SQL)
      .bind(first.requestId, first.datasetId)
      .all<{ email: string; username: string }>();
    const records: { kind: "first" | "confirming"; record: PublicationReviewReproducibility }[] =
      [];
    const a = reproducibilityOf(first);
    const b = reproducibilityOf(confirm);
    if (a) records.push({ kind: "first", record: a });
    if (b) records.push({ kind: "confirming", record: b });
    const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
    const seen = new Set<string>();
    let sent = 0;
    let failed = 0;
    for (const r of results ?? []) {
      const key = r.email.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        await sendAutoDeniedEmail(
          r.email,
          r.username,
          first.datasetId,
          codes,
          records,
          fromEmail,
          replyTo,
          isDev,
          env,
        );
        sent++;
      } catch (err) {
        if (!(err instanceof DevEmailFenceError)) failed++;
        console.error(
          `[auto-deny] request ${first.requestId}: denial mail not sent (${errorWords(err)})`,
        );
      }
    }
    state = failed > 0 || seen.size === 0 ? "failed" : sent > 0 ? "sent" : "fenced";
  } catch (err) {
    console.error(
      `[auto-deny] request ${first.requestId}: denial mail not read (${errorWords(err)})`,
    );
  }
  try {
    await env.DB.prepare(
      `UPDATE publication_reviews
          SET denial_mail_state = ?, denial_mail_attempts = denial_mail_attempts + 1
        WHERE id = ?`,
    )
      .bind(state, first.id)
      .run();
  } catch (err) {
    console.error(
      `[auto-deny] review ${first.id}: denial mail state not recorded (${errorWords(err)})`,
    );
  }
  return state;
}

/**
 * Try once more each denial mail that failed. Only a mail tried once: a second failure stays
 * `failed` and the digest lists it. It runs ONLY in the production digest tick
 * ({@link sendAutoDenyDigest}, after its day claim and before it reads its rows), so a mail is retried
 * at most once a day and never from the dev Worker, which shares real addresses.
 */
export async function retryFailedDenialMails(env: Bindings): Promise<number> {
  const db = env.DB;
  const { results } = await db
    .prepare(
      `SELECT ${ROW_COLUMNS} FROM publication_reviews
        WHERE confirm_of IS NULL AND auto_deny_state = 'denied' AND denial_mail_state = 'failed'
          AND denial_mail_attempts < ? ORDER BY id LIMIT 50`,
    )
    .bind(DENIAL_MAIL_MAX_ATTEMPTS)
    .all<Record<string, unknown>>();
  let retried = 0;
  for (const raw of results ?? []) {
    const first = toRow(raw);
    const confirm = toRowOrNull(
      await db
        .prepare(`SELECT ${ROW_COLUMNS} FROM publication_reviews WHERE confirm_of = ?`)
        .bind(first.id)
        .first<Record<string, unknown>>(),
    );
    // The codes recorded with the denial name exactly what the first mail did; a denial recorded
    // before migration 0164 recomputes them from the two reports, as before.
    const stored = autoDenyCodesOf(first.autoDenyCodes);
    if (stored !== null) {
      await mailDepositor(env, first, confirm ?? first, stored);
      retried++;
      continue;
    }
    const view = rowViewOf(first, Date.now());
    const codes = view.kind === "reported" && view.report ? eligibleCodesOf(view.report).codes : [];
    const sharedCodes =
      confirm === null
        ? codes
        : (() => {
            const v = rowViewOf(confirm, Date.now());
            const theirs = v.kind === "reported" && v.report ? eligibleCodesOf(v.report).codes : [];
            return codes.filter((c) => theirs.includes(c));
          })();
    await mailDepositor(env, first, confirm ?? first, sharedCodes.length > 0 ? sharedCodes : codes);
    retried++;
  }
  return retried;
}

function toRowOrNull(raw: Record<string, unknown> | null): PublicationReviewRow | null {
  return raw ? toRow(raw) : null;
}

// ---------------------------------------------------------------------------------------------
// The administrators' daily digest
// ---------------------------------------------------------------------------------------------

export interface AutoDenyDigestResult {
  skipped: boolean;
  claimed: boolean;
  /** Rows the digest listed. */
  rows: number;
  /** Rows held back past the limit, for the next digest. */
  more: number;
  /** Denials whose mail reached nobody after its retry. */
  undelivered: number;
  /** Denial mails tried again before the digest. */
  retried: number;
  delivered: number;
}

/** The most rows one digest lists; the rest wait for the next one. */
export const DIGEST_ROW_LIMIT = 500;

/**
 * The administrators' daily digest of what the automatic denial did (every word of
 * `DIGEST_STATES`) since the last digest that was sent, and of the denials whose mail reached
 * nobody. PRODUCTION-ONLY (AGENTS.md's default for a new cron job; the recipients come from
 * `getAdminEmailsForCategory`, which is fenced too).
 *
 * Claimed once per UTC day by an insert, so two ticks cannot both send it. Then, in order: the
 * denial mails that failed once are tried again; the rows of the window are counted; at most
 * {@link DIGEST_ROW_LIMIT} are listed, and when there are more, the window closes at the last row
 * listed (rows with the same instant included) and the digest says how many wait, so the window
 * never passes a row nobody was told about. A digest that reached nobody leaves its window open:
 * the next one starts where the last SENT one ended. If anything after the claim throws, the claim
 * is deleted so the next tick tries again.
 */
export async function sendAutoDenyDigest(env: Bindings): Promise<AutoDenyDigestResult> {
  const result: AutoDenyDigestResult = {
    skipped: false,
    claimed: false,
    rows: 0,
    more: 0,
    undelivered: 0,
    retried: 0,
    delivered: 0,
  };
  if (isNonProductionEnv(env)) {
    result.skipped = true;
    return result;
  }
  const db = env.DB;
  const claim = await db
    .prepare(
      `INSERT INTO publication_auto_deny_digests (day, window_end)
       VALUES (date('now'), datetime('now')) ON CONFLICT (day) DO NOTHING`,
    )
    .run();
  if ((claim.meta.changes ?? 0) !== 1) return result;
  result.claimed = true;
  const digestId = Number(claim.meta.last_row_id);
  try {
    await digestAfterClaim(env, digestId, result);
  } catch (err) {
    console.error(`[auto-deny-digest] failed after its claim (${errorWords(err)}); released`);
    try {
      await db
        .prepare("DELETE FROM publication_auto_deny_digests WHERE id = ? AND sent_at IS NULL")
        .bind(digestId)
        .run();
    } catch (inner) {
      console.error(`[auto-deny-digest] claim not released (${errorWords(inner)})`);
    }
    throw err;
  }
  return result;
}

/**
 * The digest's rows: every word of `DIGEST_STATES`, and the capped rows the resume ended
 * `not_eligible` (with a `auto_deny_resume_why`), whose administrators were told NEMAR would deny
 * them and must now be told a person decides.
 */
const IN_WINDOW = `confirm_of IS NULL
  AND (auto_deny_state IN (${sqlList(DIGEST_STATES)})
       OR (auto_deny_state = 'not_eligible' AND auto_deny_resume_why IS NOT NULL))
  AND auto_deny_at > ? AND auto_deny_at <= ?`;

async function digestAfterClaim(
  env: Bindings,
  digestId: number,
  result: AutoDenyDigestResult,
): Promise<void> {
  const db = env.DB;
  result.retried = await retryFailedDenialMails(env);
  const window = await db
    .prepare(
      `SELECT (SELECT window_end FROM publication_auto_deny_digests WHERE id = ?) AS until,
              COALESCE((SELECT MAX(window_end) FROM publication_auto_deny_digests
                         WHERE id <> ? AND sent_at IS NOT NULL),
                       datetime('now', '-1 day')) AS since`,
    )
    .bind(digestId, digestId)
    .first<{ until: string; since: string }>();
  const since = window?.since ?? "";
  let until = window?.until ?? "";
  const total = Number(
    (
      await db
        .prepare(`SELECT COUNT(*) AS n FROM publication_reviews WHERE ${IN_WINDOW}`)
        .bind(since, until)
        .first<{ n: number }>()
    )?.n ?? 0,
  );
  if (total > DIGEST_ROW_LIMIT) {
    // Close the window at the instant of the last row listed, so every row after it is the next
    // digest's; the rows of that same instant are listed with it.
    const last = await db
      .prepare(
        `SELECT auto_deny_at AS at FROM publication_reviews WHERE ${IN_WINDOW}
          ORDER BY auto_deny_at, id LIMIT 1 OFFSET ?`,
      )
      .bind(since, until, DIGEST_ROW_LIMIT - 1)
      .first<{ at: string }>();
    if (last?.at) until = last.at;
  }
  const { results } = await db
    .prepare(
      `SELECT ${ROW_COLUMNS} FROM publication_reviews WHERE ${IN_WINDOW}
        ORDER BY auto_deny_at, id`,
    )
    .bind(since, until)
    .all<Record<string, unknown>>();
  const rows: AutoDenyDigestRow[] = [];
  for (const raw of results ?? []) {
    const review = toRow(raw);
    const why = autoDenyResumeWhyOf(review.autoDenyResumeWhy);
    const state =
      review.autoDenyState === "not_eligible" && why !== null
        ? ("not_resumed" as const)
        : review.autoDenyState;
    if (state !== "not_resumed" && !isOneOf(DIGEST_STATES, state)) continue;
    const view = rowViewOf(review, Date.now());
    const report = view.kind === "reported" ? view.report : null;
    rows.push({
      state,
      datasetId: review.datasetId,
      requestId: review.requestId,
      why,
      cappedMode: review.autoDenyCappedMode,
      // An agreement's codes as recorded with it; a row without them (one that did not agree, or
      // one recorded before migration 0164) shows what its first run's report gives now.
      codes:
        autoDenyCodesOf(review.autoDenyCodes) ??
        (report === null ? [] : eligibleCodesOf(report).codes),
    });
  }
  result.rows = rows.length;
  result.more = Math.max(0, total - rows.length);
  // The denials whose mail failed at the denial and again on its retry, chosen by their mail state
  // and never by the window: every one not yet listed, each listed once (marked below, only once
  // a digest carrying it reached an administrator).
  const undeliveredRows = (
    await db
      .prepare(
        `SELECT id, dataset_id, request_id FROM publication_reviews
          WHERE confirm_of IS NULL AND denial_mail_state = 'failed'
            AND denial_mail_attempts >= ? AND denial_mail_listed_at IS NULL
          ORDER BY auto_deny_at, id LIMIT ?`,
      )
      .bind(DENIAL_MAIL_MAX_ATTEMPTS, DIGEST_ROW_LIMIT)
      .all<{ id: number; dataset_id: string; request_id: number }>()
  ).results;
  const undelivered = undeliveredRows.map((r) => ({
    datasetId: String(r.dataset_id),
    requestId: Number(r.request_id),
  }));
  result.undelivered = undelivered.length;
  await db
    .prepare("UPDATE publication_auto_deny_digests SET window_end = ? WHERE id = ?")
    .bind(until, digestId)
    .run();
  if (rows.length === 0 && undelivered.length === 0) {
    await markDigestSent(db, digestId);
    return;
  }
  const admins = await getAdminEmailsForCategory(db, "publication_request", env);
  const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
  const outcome = await sendAutoDenyDigestEmail(
    admins,
    rows,
    { more: result.more, undelivered },
    autoDenyMode(env),
    autoDenyDailyCap(env),
    fromEmail,
    replyTo,
    isDev,
    env,
  );
  result.delivered = outcome.delivered;
  if (outcome.delivered > 0) {
    await markDigestSent(db, digestId);
    for (const r of undeliveredRows) {
      await db
        .prepare(
          `UPDATE publication_reviews SET denial_mail_listed_at = datetime('now')
            WHERE id = ? AND denial_mail_listed_at IS NULL`,
        )
        .bind(r.id)
        .run();
    }
  }
}

async function markDigestSent(db: Db, id: number): Promise<void> {
  await db
    .prepare("UPDATE publication_auto_deny_digests SET sent_at = datetime('now') WHERE id = ?")
    .bind(id)
    .run();
}

// ---------------------------------------------------------------------------------------------
// The reversal
// ---------------------------------------------------------------------------------------------

export type RestoreOutcome =
  | { kind: "restored"; requestId: number }
  | { kind: "refused"; refusal: RestoreRefusal };

/** The audit action of a restore. */
export const RESTORE_AUDIT_ACTION = "publication_restore";

/**
 * Restore a denied request to `requested` (ADR 0139, decision 4): the dataset's newest request,
 * denied and not withdrawn, with no newer request. One batch: the guarded write, an audit row that
 * exists only if the write changed the request, and the automatic denial's review marked
 * `restored` (never denied automatically again for that commit; its place under the 24-hour cap
 * stays counted). `auto_denied` goes back to 0, so a denial that
 * was reversed does not count toward the dataset's two. A request closed for license evidence
 * (`closed_outcome`, migration 0165) is restored the same way, and its `closed_outcome` goes back to
 * NULL; its next review closes it again unless a permission recorded meanwhile covers it.
 */
export async function restorePublicationRequest(
  db: Db,
  args: { datasetId: string; adminId: number; requestId?: number },
): Promise<RestoreOutcome> {
  const newest = await db
    .prepare(
      `SELECT id, status, withdrawn_at, auto_denied, closed_outcome FROM publication_requests
        WHERE dataset_id = ? ORDER BY requested_at DESC, id DESC LIMIT 1`,
    )
    .bind(args.datasetId)
    .first<{
      id: number;
      status: string;
      withdrawn_at: string | null;
      auto_denied: number;
      closed_outcome: string | null;
    }>();
  if (!newest) return { kind: "refused", refusal: "not_found" };
  if (args.requestId !== undefined && args.requestId !== newest.id) {
    return { kind: "refused", refusal: "newer_request" };
  }
  if (newest.status !== "denied") return { kind: "refused", refusal: "not_denied" };
  if (newest.withdrawn_at !== null) return { kind: "refused", refusal: "withdrawn" };

  const details = JSON.stringify({
    request_id: newest.id,
    auto_denied: newest.auto_denied === 1,
    // A request closed for license evidence (migration 0165) is restored like a denial.
    ...(newest.closed_outcome === null ? {} : { closed_outcome: newest.closed_outcome }),
  });
  const results = await db.batch([
    db
      .prepare(
        `UPDATE publication_requests
            SET status = 'requested', denied_at = NULL, denied_by = NULL, denied_reason = NULL,
                auto_denied = 0, closed_outcome = NULL, updated_at = datetime('now')
          WHERE id = ? AND dataset_id = ? AND status = 'denied' AND withdrawn_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM publication_requests AS n
                             WHERE n.dataset_id = publication_requests.dataset_id
                               AND n.id <> publication_requests.id
                               AND (n.requested_at > publication_requests.requested_at
                                    OR (n.requested_at = publication_requests.requested_at
                                        AND n.id > publication_requests.id)))`,
      )
      .bind(newest.id, args.datasetId),
    db.prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL).bind(
      ...auditLogParams({
        userId: args.adminId,
        action: RESTORE_AUDIT_ACTION,
        resourceType: "dataset",
        resourceId: args.datasetId,
        details,
      }),
    ),
    // The review the automatic denial acted on says it was restored. Its `auto_deny_at` is kept,
    // so its place under the 24-hour cap stays counted (`CAPPED_STATES`), and a first run that is no
    // longer `none` never starts another confirming run: this commit is not denied again.
    db
      .prepare(
        `UPDATE publication_reviews SET auto_deny_state = 'restored'
          WHERE request_id = ? AND confirm_of IS NULL AND auto_deny_state = 'denied'
            AND EXISTS (SELECT 1 FROM publication_requests
                         WHERE id = ? AND status = 'requested' AND denied_at IS NULL)`,
      )
      .bind(newest.id, newest.id),
    // An administrator's decision wins over the resume (ADR 0139, as amended on 2026-11-28): a
    // capped review of the request, denied by a person and now restored, is never resumed into an
    // automatic denial; a person decides it.
    db
      .prepare(
        `UPDATE publication_reviews SET auto_deny_state = 'not_eligible',
                auto_deny_resume_why = 'decided', auto_deny_at = datetime('now')
          WHERE request_id = ? AND confirm_of IS NULL AND auto_deny_state = 'capped'
            AND EXISTS (SELECT 1 FROM publication_requests
                         WHERE id = ? AND status = 'requested' AND denied_at IS NULL)`,
      )
      .bind(newest.id, newest.id),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    // It moved between the read and the write: say why, by the same rule.
    return restoreRefusalNow(db, args.datasetId, newest.id);
  }
  return { kind: "restored", requestId: newest.id };
}

async function restoreRefusalNow(db: Db, datasetId: string, id: number): Promise<RestoreOutcome> {
  const newest = await db
    .prepare(
      `SELECT id, status, withdrawn_at FROM publication_requests
        WHERE dataset_id = ? ORDER BY requested_at DESC, id DESC LIMIT 1`,
    )
    .bind(datasetId)
    .first<{ id: number; status: string; withdrawn_at: string | null }>();
  if (!newest) return { kind: "refused", refusal: "not_found" };
  if (newest.id !== id) return { kind: "refused", refusal: "newer_request" };
  if (newest.withdrawn_at !== null) return { kind: "refused", refusal: "withdrawn" };
  return { kind: "refused", refusal: "not_denied" };
}
