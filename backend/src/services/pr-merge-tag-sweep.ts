/**
 * The merged-but-untagged backstop (issue #3228; the ADR "A Version-bump merge tags only a dataset that
 * has been published, and an early tag is removed by an audited admin route", amendment of 2026-12-18).
 *
 * WHY. A merge into a dataset's `main` is tagged, released and given a version DOI by the central
 * `run-pr-merge` workflow, which the repository's own merge shim starts. When the shim never starts (it
 * ended `startup_failure` on nemarDatasets/nm000103#2), nothing tags the merge and nothing says so. Once a
 * day this sweep finds such a merge and reports it.
 *
 * PRODUCTION ONLY, AND REPORT-ONLY BY DEFAULT. It returns before any read outside exact production (the
 * nemarDatasets org is shared with staging), it is wired only into the production-only daily block of
 * `scheduled()` and is absent from `DEV_CRON_ALLOWLIST`. It dispatches only while the owner's switch
 * `PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED` is exactly `"1"`; the switch is set in no table of
 * `backend/wrangler-sccn.toml` (`pr-merge-tag-sweep-switch-flag.test.ts`). EVERY DISPATCH MINTS A VERSION
 * DOI THAT CANNOT BE WITHDRAWN, which is why the switch is the owner's.
 *
 * WHAT COUNTS. One search for pull requests merged into `main` in the org over the last 72 hours, first
 * page of 100 only (`truncated` past it, or when GitHub calls the page incomplete). A merge younger than
 * 30 minutes is left to its own handler. The newest merge per dataset is kept; dev-owned ids and
 * `nm099999` are never read, nor is a repository outside the org. Each dataset, in order, each read
 * tri-state (an error or an unexpected answer defers that dataset and never dispatches it):
 *  1. D1: a catalog row with publication evidence, or it counts `notPublished` (never fails open);
 *  2. the pull request: its `merge_commit_sha` on `main`;
 *  3. `dataset_description.json` at that merge commit: `Version`, `1.0.0` when absent or empty, as the
 *     workflow reads it;
 *  4. the `v<Version>` tag ref: 200 counts `tagged`, 404 is untagged, anything else defers;
 *  5. `main`'s head: the central workflow tags the head it checks out from `main`, so a `main` that has
 *     moved past the merge counts `moved` and is never dispatched.
 * An untagged merge on an unmoved `main` counts `untagged` and writes one `pr_merge_untagged` audit row.
 *
 * THE CAPS. At most 40 candidates and 5 dispatches a run (more is `deferred`), and at most 2 dispatches a
 * merge, counted from its `pr_merge_redispatch` audit rows, a failed send included. A row is written for
 * every send that may have reached GitHub, and only then: the transport's pre-flight throttle refuses
 * before sending and writes none. One send makes at most 2 requests (`sendCentralCheck` tries twice), so
 * a merge receives at most 4 `repository_dispatch` requests over its 72 hours. `run-pr-merge` is safe to
 * repeat: it asks the Worker whether the dataset was published and creates `v<Version>` only when that
 * tag does not exist.
 *
 * FAILURE IS LOUD. A dataset's failed read is logged and deferred and the next dataset is processed. A
 * failed token or search logs the summary line and rethrows, so the heartbeat records the job failed: a
 * sweep that cannot look must not read green.
 *
 * COST (computed from call sites, not measured). D1: one publication read per candidate and one
 * `pr_merge_untagged` row per untagged one, so at most 80 with the switch off. With it on, the dispatch
 * count is read only while fewer than 5 sends have been tried, and each send writes one row: about 90
 * when nothing is capped, and 125 at the theoretical worst (35 capped merges read before the fifth send).
 * These are a share of D1_QUERIES_PER_INVOCATION (1,000), which the daily tick's other jobs share.
 * GitHub: one token, one search, 4 reads per candidate (160) and 5 sends of at most 2 requests (10),
 * about 172 requests. Each D1 call above is a subrequest as well. With them the sweep makes about 300
 * subrequests at the worst, of SUBREQUESTS_PER_INVOCATION (10,000).
 */

import { auditLogStatement } from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import { isDevOwnedDatasetId, isValidDatasetId } from "./datasetId.js";
import { getDatasetsToken } from "./github-auth.js";
import { LOOKUP_ONCE } from "./github/contents.js";
import { buildPrMergeDispatch, sendCentralCheck } from "./github/dispatch.js";
import { GITHUB_API, ORG_NAME, ghHeaders } from "./github/shared.js";
import { githubFetchWithRetry } from "./github/transport.js";
import { isPublishedForSweep } from "./publication-evidence.js";
import { isExactProduction } from "./repull-switches.js";
import { HttpError } from "./retry.js";

const MIN_MERGE_AGE_MS = 30 * 60_000;
const MAX_MERGE_AGE_MS = 72 * 60 * 60_000;
const SEARCH_PAGE_SIZE = 100;
const MAX_UNTAGGED_CANDIDATES = 40;
const MAX_DISPATCHES_PER_RUN = 5;
const MAX_DISPATCHES_PER_MERGE = 2;
const REPO_PATH = `/repos/${ORG_NAME}/`;

export interface PrMergeTagSweepResult {
  ran: boolean;
  dispatchEnabled: boolean;
  merged: number;
  candidates: number;
  tagged: number;
  moved: number;
  untagged: number;
  dispatched: number;
  capped: number;
  deferred: number;
  notPublished: number;
  errors: number;
  truncated: boolean;
}

interface Candidate {
  datasetId: string;
  pr: number;
  closedAt: number;
}

interface Untagged {
  datasetId: string;
  pr: number;
  version: string;
  resourceId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSha(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}

/**
 * One read, never retried and never following a redirect: `redirect: "manual"` hands back the 3xx,
 * which every read here treats as a failed one. NOT `redirect: "error"`: workerd refuses that value
 * with a TypeError before any request leaves, though Bun accepts it.
 */
function githubRead(path: string, token: string, accept?: string): Promise<Response> {
  const headers = ghHeaders(token);
  if (accept) headers.Accept = accept;
  return githubFetchWithRetry(
    `${GITHUB_API()}${path}`,
    { headers, redirect: "manual" },
    LOOKUP_ONCE,
  );
}

async function readObject(response: Response, what: string): Promise<Record<string, unknown>> {
  if (response.status !== 200) throw new Error(`${what}: HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error(`${what}: expected a JSON object`);
  return value;
}

function repositoryPath(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

async function findCandidates(token: string, now: number, result: PrMergeTagSweepResult) {
  const oldest = now - MAX_MERGE_AGE_MS;
  const newest = now - MIN_MERGE_AGE_MS;
  const since = new Date(oldest).toISOString().replace(/\.\d{3}Z$/, "+00:00");
  const query = new URLSearchParams({
    q: `org:${ORG_NAME} is:pr is:merged base:main merged:>=${since}`,
    sort: "updated",
    order: "desc",
    per_page: String(SEARCH_PAGE_SIZE),
  });
  const search = await readObject(
    await githubRead(`/search/issues?${query}`, token),
    "Merge search",
  );
  const { items, total_count: total } = search;
  if (
    !Array.isArray(items) ||
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < items.length
  ) {
    throw new Error("Merge search: invalid result page");
  }

  result.merged = total;
  result.truncated = total > SEARCH_PAGE_SIZE || search.incomplete_results === true;
  const latest = new Map<string, Candidate>();
  for (const item of items.slice(0, SEARCH_PAGE_SIZE)) {
    if (!isRecord(item) || typeof item.repository_url !== "string") continue;
    const repoPath = repositoryPath(item.repository_url);
    if (repoPath === null) continue;
    if (!repoPath.startsWith(REPO_PATH)) continue;
    const datasetId = repoPath.slice(REPO_PATH.length);
    if (!isValidDatasetId(datasetId) || datasetId === "nm099999" || isDevOwnedDatasetId(datasetId))
      continue;
    const { number: pr, closed_at: closed } = item;
    if (
      typeof pr !== "number" ||
      !Number.isSafeInteger(pr) ||
      pr <= 0 ||
      typeof closed !== "string"
    )
      continue;
    const closedAt = Date.parse(closed);
    if (!Number.isFinite(closedAt) || closedAt < oldest || closedAt > newest) continue;
    const prior = latest.get(datasetId);
    if (!prior || closedAt > prior.closedAt || (closedAt === prior.closedAt && pr > prior.pr))
      latest.set(datasetId, { datasetId, pr, closedAt });
  }

  const candidates = [...latest.values()].sort((a, b) => b.closedAt - a.closedAt);
  result.candidates = Math.min(candidates.length, MAX_UNTAGGED_CANDIDATES);
  result.truncated ||= candidates.length > MAX_UNTAGGED_CANDIDATES;
  return candidates.slice(0, MAX_UNTAGGED_CANDIDATES);
}

async function readMergeSha(repo: string, pr: number, token: string): Promise<string> {
  const pull = await readObject(await githubRead(`${repo}/pulls/${pr}`, token), "Pull request");
  const sha = pull.merge_commit_sha;
  if (!isSha(sha) || pull.merged !== true || !isRecord(pull.base) || pull.base.ref !== "main")
    throw new Error("Pull request: expected a merge commit on main");
  return sha;
}

/** `Version` as the merge commit holds it, read the way the workflow reads it. */
async function readVersion(repo: string, mergeSha: string, token: string): Promise<string> {
  const description = await readObject(
    await githubRead(
      `${repo}/contents/dataset_description.json?ref=${mergeSha}`,
      token,
      "application/vnd.github.raw+json",
    ),
    "Dataset description",
  );
  const { Version } = description;
  if (Version == null || Version === "") return "1.0.0";
  if (typeof Version !== "string") throw new Error("Dataset description: invalid Version");
  return Version;
}

function writeAudit(
  db: D1Database,
  action: "pr_merge_untagged" | "pr_merge_redispatch",
  resourceId: string,
  details: Record<string, unknown>,
) {
  return auditLogStatement(db, {
    userId: null,
    action,
    resourceType: "dataset_pr",
    resourceId,
    details: JSON.stringify(details),
  }).run();
}

/** Classify one candidate; an untagged merge on an unmoved `main` is reported and returned. */
async function checkCandidate(
  db: D1Database,
  { datasetId, pr }: Candidate,
  token: string,
  result: PrMergeTagSweepResult,
): Promise<Untagged | undefined> {
  if (!(await isPublishedForSweep(db, datasetId))) {
    result.notPublished++;
    return;
  }

  const repo = REPO_PATH + datasetId;
  const mergeSha = await readMergeSha(repo, pr, token);
  const version = await readVersion(repo, mergeSha, token);
  const tag = await githubRead(`${repo}/git/ref/tags/v${encodeURIComponent(version)}`, token);
  if (tag.status === 200) {
    result.tagged++;
    return;
  }
  if (tag.status !== 404) throw new Error(`Tag lookup: HTTP ${tag.status}`);

  // The central workflow tags the head it checks out from main.
  const { sha: mainSha } = await readObject(
    await githubRead(`${repo}/commits/main`, token),
    "Main commit",
  );
  if (!isSha(mainSha)) throw new Error("Main commit: invalid SHA");
  if (mainSha !== mergeSha) {
    result.moved++;
    return;
  }

  result.untagged++;
  const resourceId = `${datasetId}#${pr}`;
  await writeAudit(db, "pr_merge_untagged", resourceId, {
    pr,
    version,
    merge_commit_sha: mergeSha,
    dispatch_enabled: result.dispatchEnabled,
  });
  return { datasetId, pr, version, resourceId };
}

/** Earlier sends for this merge, a failed one included; the second makes it capped. */
async function priorDispatches(db: D1Database, resourceId: string): Promise<number> {
  const prior = await db
    .prepare(
      `SELECT COUNT(*) AS count FROM audit_log
       WHERE action = 'pr_merge_redispatch' AND resource_type = 'dataset_pr' AND resource_id = ?`,
    )
    .bind(resourceId)
    .first<{ count: number }>();
  if (!prior || !Number.isSafeInteger(prior.count)) throw new Error("Missing dispatch count");
  return prior.count;
}

/** Send `run-pr-merge`, recording every send that may have reached GitHub. */
async function redispatch(db: D1Database, ready: Untagged, token: string): Promise<void> {
  const { datasetId, pr, version, resourceId } = ready;
  let status: number | null = null;
  try {
    status = await sendCentralCheck(buildPrMergeDispatch(datasetId, String(pr)), token);
  } catch (error) {
    // The transport's pre-flight throttle refuses before any request leaves: nothing to record.
    if (!(error instanceof HttpError))
      await writeAudit(db, "pr_merge_redispatch", resourceId, { pr, version, status });
    throw error;
  }
  await writeAudit(db, "pr_merge_redispatch", resourceId, { pr, version, status });
  if (status < 200 || status >= 300) throw new Error(`Redispatch: HTTP ${status}`);
}

function logSummary(result: PrMergeTagSweepResult): void {
  const { merged, candidates, tagged, moved, untagged, dispatched, capped, deferred, errors } =
    result;
  if (untagged || moved || capped || deferred || errors || result.truncated)
    console.log(
      `[pr-merge-tag-sweep] merged=${merged} candidates=${candidates} tagged=${tagged} moved=${moved} untagged=${untagged} dispatched=${dispatched} capped=${capped} deferred=${deferred} not_published=${result.notPublished} errors=${errors} truncated=${result.truncated} dispatch_enabled=${result.dispatchEnabled}`,
    );
}

export async function sweepUntaggedMerges(
  env: Bindings,
  now = new Date(),
): Promise<PrMergeTagSweepResult> {
  const result: PrMergeTagSweepResult = {
    ran: false,
    dispatchEnabled: env.PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED === "1",
    merged: 0,
    candidates: 0,
    tagged: 0,
    moved: 0,
    untagged: 0,
    dispatched: 0,
    capped: 0,
    deferred: 0,
    notPublished: 0,
    errors: 0,
    truncated: false,
  };
  // Exact production only: it reads and dispatches against the org that staging shares.
  if (!isExactProduction(env)) return result;
  result.ran = true;

  let token: string;
  let candidates: Candidate[];
  try {
    token = await getDatasetsToken(env);
    candidates = await findCandidates(token, now.getTime(), result);
  } catch (error) {
    // A sweep that cannot look must not read green: rethrown, the heartbeat records it failed.
    result.errors++;
    console.error("[pr-merge-tag-sweep] Could not search merged pull requests:", error);
    logSummary(result);
    throw error;
  }

  let attempted = 0;
  for (const candidate of candidates) {
    try {
      const ready = await checkCandidate(env.DB, candidate, token, result);
      if (!ready || !result.dispatchEnabled) continue;
      if (attempted >= MAX_DISPATCHES_PER_RUN) {
        result.deferred++;
        continue;
      }
      if ((await priorDispatches(env.DB, ready.resourceId)) >= MAX_DISPATCHES_PER_MERGE) {
        result.capped++;
        console.warn(`[pr-merge-tag-sweep] Redispatch capped for ${ready.resourceId}`);
        continue;
      }
      attempted++;
      await redispatch(env.DB, ready, token);
      result.dispatched++;
    } catch (error) {
      result.errors++;
      result.deferred++;
      console.error(`[pr-merge-tag-sweep] ${candidate.datasetId}#${candidate.pr} deferred:`, error);
    }
  }

  logSummary(result);
  return result;
}
