import { BIDS_CHECK_NAME, VERSION_CHECK_NAME } from "../../../shared/dataset-checks.js";
import { applyEditWithAudit } from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import { centralCheckDispatchOn } from "./central-check-dispatch.js";
import {
  getAdminEmailsForCategory,
  isMailConfigured,
  resolveEmailConfig,
  sendPrCheckRedispatchCappedEmail,
} from "./email.js";
import { getDatasetsToken } from "./github-auth.js";
import {
  type CentralCheckRun,
  buildBidsValidationDispatch,
  readCentralChecksAtSha,
  sendCentralCheck,
} from "./github.js";
import { buildVersionCheckDispatch } from "./github/dispatch.js";
import { type OpenPullRequest, fetchOpenPullRequests } from "./pr-review-queue.js";
import {
  BIDS_REDISPATCH_BACKOFF_MS,
  MAX_BIDS_REDISPATCHES_PER_HEAD,
  MAX_BIDS_REDISPATCHES_PER_SWEEP,
  centralBidsRedispatchReason,
} from "./publication-sweep.js";

/**
 * One REST read per head whose checks are not both green. With the search pages and at most ten
 * dispatches this keeps the run far under the per-invocation subrequest limit.
 */
export const MAX_PR_HEAD_READS_PER_SWEEP = 40;

export interface PrCheckSweepResult {
  ran: boolean;
  open: number;
  candidates: number;
  headsRead: number;
  readDeferred: number;
  redispatched: number;
  stuck: number;
  capped: number;
  deferred: number;
  errors: number;
  truncated: boolean;
}

type CheckName = typeof BIDS_CHECK_NAME | typeof VERSION_CHECK_NAME;
type CappedCheck = Parameters<typeof sendPrCheckRedispatchCappedEmail>[1][number];

interface RetryRow {
  count: number;
  last_at: string | null;
  seen_check_id: number | null;
  seen_at: string | null;
}

interface SweepState {
  result: PrCheckSweepResult;
  sent: number;
  budget: number;
  newlyCapped: CappedCheck[];
}

function isCandidate(env: Bindings, pr: OpenPullRequest): boolean {
  if (!centralCheckDispatchOn(env, pr.datasetId)) return false;
  if (pr.headRef === "") {
    console.warn(`[pr-check-sweep] Missing head ref for ${pr.datasetId}#${pr.prNumber}`);
    return false;
  }
  return pr.bids !== "pass" || pr.version !== "pass";
}

async function considerCheck(
  db: D1Database,
  pr: OpenPullRequest,
  check: CheckName,
  latest: CentralCheckRun,
  pat: string,
  state: SweepState,
): Promise<void> {
  const { datasetId, prNumber, headSha, headRef } = pr;
  const key = [datasetId, headSha, check] as const;
  const context = `${datasetId}#${prNumber} ${check} at ${headSha}`;
  const { result } = state;
  const now = Date.now();
  const at = new Date(now).toISOString();

  try {
    const row = await db
      .prepare(
        `SELECT count, last_at, seen_check_id, seen_at FROM pr_check_redispatches
         WHERE dataset_id = ? AND head_sha = ? AND check_name = ?`,
      )
      .bind(...key)
      .first<RetryRow>();
    const touch = () =>
      db
        .prepare(
          `UPDATE pr_check_redispatches SET updated_at = datetime('now')
           WHERE dataset_id = ? AND head_sha = ? AND check_name = ?`,
        )
        .bind(...key)
        .run();

    let seen: { check_id: number; at: string } | null = null;
    if (latest?.status === "in_progress" && !Number.isFinite(Date.parse(latest.started_at ?? ""))) {
      const id = latest.check_run_id;
      const seenAt = row?.seen_at;
      if (typeof id !== "number") {
        console.warn(`[pr-check-sweep] No start or check id for ${context}`);
      } else if (row?.seen_check_id === id && seenAt && Number.isFinite(Date.parse(seenAt))) {
        seen = { check_id: id, at: seenAt };
      } else {
        await db
          .prepare(
            `INSERT INTO pr_check_redispatches (dataset_id, head_sha, check_name, pr_number, seen_check_id, seen_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
             ON CONFLICT (dataset_id, head_sha, check_name) DO UPDATE SET
               seen_check_id = excluded.seen_check_id, seen_at = excluded.seen_at,
               updated_at = excluded.updated_at`,
          )
          .bind(...key, prNumber, id, at)
          .run();
        return;
      }
    }

    const reason = centralBidsRedispatchReason(latest, seen, now);
    if (!reason) {
      if (row) await touch();
      return;
    }
    if (reason === "stuck") result.stuck++;

    const prior = row?.count ?? 0;
    const checkUrl = latest?.html_url ?? null;
    if (prior >= MAX_BIDS_REDISPATCHES_PER_HEAD) {
      result.capped++;
      const update = db
        .prepare(
          `UPDATE pr_check_redispatches SET capped_at = ?, updated_at = datetime('now')
           WHERE dataset_id = ? AND head_sha = ? AND check_name = ? AND capped_at IS NULL`,
        )
        .bind(at, ...key);
      const applied = await applyEditWithAudit(db, update, {
        userId: null,
        action: "pr_check_redispatch_capped",
        resourceType: "dataset",
        resourceId: datasetId,
        details: JSON.stringify({
          pr_number: prNumber,
          head_sha: headSha,
          check,
          reason,
          check_url: checkUrl,
          attempts: prior,
        }),
      });
      if (applied) {
        state.newlyCapped.push({ datasetId, prNumber, check, headSha, reason, checkUrl });
        console.error(`[pr-check-sweep] Redispatch capped for ${context} (${reason})`);
      } else {
        await touch();
        console.warn(`[pr-check-sweep] Redispatch remains capped for ${context} (${reason})`);
      }
      return;
    }
    if (now - Date.parse(row?.last_at ?? "") < BIDS_REDISPATCH_BACKOFF_MS) return;
    if (state.sent >= state.budget) {
      result.deferred++;
      return;
    }

    const claim = await db
      .prepare(
        `INSERT INTO pr_check_redispatches (dataset_id, head_sha, check_name, pr_number, count, last_at, last_reason, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, datetime('now'))
         ON CONFLICT (dataset_id, head_sha, check_name) DO UPDATE SET
           count = pr_check_redispatches.count + 1, pr_number = excluded.pr_number,
           last_at = excluded.last_at, last_reason = excluded.last_reason,
           updated_at = excluded.updated_at
         WHERE pr_check_redispatches.count = ? AND pr_check_redispatches.capped_at IS NULL`,
      )
      .bind(...key, prNumber, at, reason, prior)
      .run();
    if (claim.meta.changes !== 1) {
      console.warn(`[pr-check-sweep] Redispatch for ${context} claimed elsewhere`);
      return;
    }

    state.sent++;
    const build =
      check === BIDS_CHECK_NAME ? buildBidsValidationDispatch : buildVersionCheckDispatch;
    // "Dataset repositories run no Actions jobs; the App webhook dispatches every check":
    // Past six hours no hosted job is running. Cancelling would need a workflow run id that the
    // check does not have and an extra Actions write. The workflow waits for any live run, and
    // each run completes its own check, so a late finish cannot replace a newer verdict.
    let status: number;
    try {
      status = await sendCentralCheck(build(datasetId, headSha, headRef, String(prNumber)), pat);
    } catch {
      result.errors++;
      console.error(`[pr-check-sweep] Dispatch failed for ${context} (no HTTP status)`);
      return;
    }
    if (status < 200 || status >= 300) {
      result.errors++;
      console.error(`[pr-check-sweep] Dispatch failed for ${context} (HTTP ${status})`);
      return;
    }

    result.redispatched++;
    if (reason === "stuck") {
      console.warn(
        `[pr-check-sweep] Redispatched stuck check for ${context} (start ${seen?.at ?? latest?.started_at}, check ${checkUrl ?? "unknown"}, attempt ${prior + 1} of ${MAX_BIDS_REDISPATCHES_PER_HEAD})`,
      );
    }
  } catch (error) {
    result.errors++;
    console.error(`[pr-check-sweep] Could not record check state for ${context}:`, error);
  }
}

/** The audit rows are durable. Delivery failure does not re-arm an alert. */
async function notifyCapped(env: Bindings, rows: CappedCheck[]): Promise<void> {
  if (!isMailConfigured(env)) throw new Error("the EMAIL send_email binding is not configured");
  const admins = await getAdminEmailsForCategory(env.DB, "publication_request", env);
  if (!admins.length) return;
  const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
  const delivered = await sendPrCheckRedispatchCappedEmail(
    admins,
    rows,
    fromEmail,
    replyTo,
    isDev,
    env,
  );
  if (delivered === 0) throw new Error("no alert was delivered");
}

export async function sweepStuckPullRequestChecks(
  env: Bindings,
  redispatchBudget = MAX_BIDS_REDISPATCHES_PER_SWEEP,
  readBudget = MAX_PR_HEAD_READS_PER_SWEEP,
  clock: () => number = Date.now,
): Promise<PrCheckSweepResult> {
  const result: PrCheckSweepResult = {
    ran: false,
    open: 0,
    candidates: 0,
    headsRead: 0,
    readDeferred: 0,
    redispatched: 0,
    stuck: 0,
    capped: 0,
    deferred: 0,
    errors: 0,
    truncated: false,
  };
  if (env.CENTRAL_CHECK_DISPATCH !== "1" || env.ENVIRONMENT !== "production") return result;
  result.ran = true;
  const state: SweepState = { result, sent: 0, budget: redispatchBudget, newlyCapped: [] };

  try {
    try {
      await env.DB.prepare(
        "DELETE FROM pr_check_redispatches WHERE updated_at < datetime('now', '-30 days')",
      ).run();
    } catch (error) {
      result.errors++;
      console.error("[pr-check-sweep] Could not prune redispatch records:", error);
    }

    const { prs, truncated } = await fetchOpenPullRequests(env);
    result.open = prs.length;
    result.truncated = truncated;
    if (truncated) console.warn("[pr-check-sweep] Open pull request search was truncated");
    // Window over a stable order: updatedAt moves when a PR is touched, which
    // would shift the window and could skip an older candidate indefinitely.
    const candidates = prs
      .filter((pr) => isCandidate(env, pr))
      .sort((a, b) => a.datasetId.localeCompare(b.datasetId) || a.prNumber - b.prNumber);
    result.candidates = candidates.length;
    const pat = await getDatasetsToken(env);

    // Advance the read window each UTC day so every candidate gets a turn.
    const day = Math.floor(clock() / 86_400_000);
    const start = candidates.length > readBudget ? (day * readBudget) % candidates.length : 0;
    for (let offset = 0; offset < candidates.length; offset++) {
      if (result.headsRead >= readBudget) {
        result.readDeferred = candidates.length - offset;
        break;
      }
      const pr = candidates[(start + offset) % candidates.length];
      result.headsRead++;
      const checks = await readCentralChecksAtSha(pr.datasetId, pr.headSha, pat);
      if (checks.kind === "fetch_error") {
        result.errors++;
        console.error(
          `[pr-check-sweep] Check lookup failed for ${pr.datasetId}#${pr.prNumber} at ${pr.headSha}: ${checks.detail}`,
        );
        continue;
      }
      await considerCheck(env.DB, pr, BIDS_CHECK_NAME, checks.bids, pat, state);
      await considerCheck(env.DB, pr, VERSION_CHECK_NAME, checks.version, pat, state);
    }

    if (state.newlyCapped.length) {
      try {
        await notifyCapped(env, state.newlyCapped);
      } catch (error) {
        result.errors++;
        const datasets = [...new Set(state.newlyCapped.map((row) => row.datasetId))].join(", ");
        console.error(`[pr-check-sweep] Cap alert failed for ${datasets}:`, error);
      }
    }
  } catch (error) {
    result.errors++;
    console.error("[pr-check-sweep] Could not evaluate open pull requests:", error);
  }

  const line = `[pr-check-sweep] open=${result.open} candidates=${result.candidates} read=${result.headsRead} readDeferred=${result.readDeferred} redispatched=${result.redispatched} stuck=${result.stuck} capped=${result.capped} deferred=${result.deferred} errors=${result.errors} truncated=${result.truncated}`;
  if (result.errors > 0) console.error(line);
  else if (result.capped + result.deferred + result.readDeferred > 0) console.warn(line);
  else if (result.redispatched > 0) console.log(line);
  return result;
}
