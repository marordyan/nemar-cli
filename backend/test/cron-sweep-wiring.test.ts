/**
 * Cron wiring pin for the sweep services (#1164).
 *
 * A sweep service is only half a feature. The other half is the recurring
 * driver that drains it, and nothing in this repo asserted the two were ever
 * connected. Epic #1144 Phase 2b shipped `runSignalDefaultsSweep` with a
 * service, an admin endpoint and its own tests, and never added it to
 * `scheduled()`. Its Phase 2 sibling `runRecordingStatsSweep` WAS wired, so the
 * omission looked like nothing: the sweep's `signal_defaults_at` stamp simply
 * never advanced outside a manual admin call, so the batch never converged.
 *
 * WHAT THIS TEST DOES AND DOES NOT PROVE. It reads the production source and
 * checks that each sweep has a call site in the region it is declared to belong
 * to. It does NOT prove the sweep runs. Three regressions pass every assertion
 * here and were each demonstrated against this file during review:
 *   - `prodOnlyJobs` being computed with the wrong polarity, which would run the
 *     prod-only jobs ONLY outside production (partly covered now, see the
 *     polarity test below, but only for this one spelling)
 *   - the `AUTO_IMPORT_CRON` branch above returning unconditionally, so no daily
 *     job runs at all
 *   - a throw in an earlier statement aborting `scheduled()` before the call
 * Closing those needs a behavioural test that invokes `scheduled()` itself, or
 * an internal `isNonProductionEnv` guard in each sweep of the kind
 * `archive-retry.ts`, `manifest-sweep.ts`, `doi-reconcile.ts` and
 * `import-retry.ts` already carry and `cron-dev-safety.test.ts` probes at
 * runtime.
 *
 * The three sweeps with admin backfill endpoints (`runAvailabilityReportSweep`,
 * `runRecordingStatsSweep`, `runSignalDefaultsSweep`) deliberately do NOT
 * self-guard, because the same exported function serves the admin route that
 * staging needs for manual backfill (issue #1166, Option 2). Instead each has
 * a same-module `<name>Cron` wrapper that carries the `isNonProductionEnv`
 * guard, and it is the WRAPPER that `scheduled()` calls -- see
 * `runAvailabilityReportSweepCron` and friends. The "cron-wrapped" kind below
 * enforces the asymmetry from this side (the raw sweep must never be called
 * directly from `scheduled()`, and its wrapper must be the one wired
 * prod-only); `cron-dev-safety.test.ts`-style tests enforce it from the
 * runtime side (the wrapper never reaches D1 outside production, the raw
 * sweep still does).
 *
 * An earlier version of this file claimed to match the
 * `admin-route-inventory` / `api-export-surface` convention. It does not, and
 * the claim is removed rather than repaired: both of those import the real
 * module and assert on live runtime objects (`adminRoutes.routes`,
 * `Object.keys(m)`), which is strictly stronger than reading text. There is no
 * runtime object to introspect for "which functions does this handler call"
 * without invoking the handler, which is why this is textual, but borrowing
 * their credibility for a weaker technique was wrong.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { AUTO_IMPORT_CRON } from "../src/services/auto-import";
import { AVAILABILITY_REPORT_SWEEP_CRON } from "../src/services/availability-report";
import { RUNNER_FEED_CRON } from "../src/services/compute-pipeline-runner-queue";
import { HELD_IMPORT_SWEEP_CRON } from "../src/services/import-release";
import { MESH_SYNC_CRON } from "../src/services/mesh/cron";

const SERVICES_DIR = join(import.meta.dir, "../src/services");
const INDEX_PATH = join(import.meta.dir, "../src/index.ts");

/**
 * Where each sweep-shaped export is expected to be driven from. A new sweep
 * with no entry fails the declaration test below, which is the #1164 class:
 * the point is that adding a service without deciding how it recurs is the
 * error, not merely forgetting one particular call.
 *
 *  - `prod-only`    driven from the `if (prodOnlyJobs)` block in `scheduled()`
 *  - `all-envs`     driven unconditionally (scoped internally instead; see
 *                   `sweepBlockedBidsValidationRequests`, which narrows to the
 *                   dev id range rather than skipping, per cron-dev-safety)
 *  - `cron-wrapped` NOT called directly from `scheduled()` at all (issue
 *                   #1166, Option 2): the exported sweep stays unguarded so
 *                   the admin backfill route can still call it on staging,
 *                   and a same-module `<name>Cron` wrapper -- itself declared
 *                   `prod-only` above -- carries the guard and is what
 *                   `scheduled()` actually calls.
 *  - `helper`       not a sweep at all: a SQL/query builder, or an output
 *                   formatter for a sweep's result, that happens to carry the
 *                   word in its name
 *  - `nonprod-only` the inverse of `prod-only`: it must run ONLY outside production, and is
 *                   driven from a section of `scheduledCleanup` (via a section function in its own
 *                   service file), not called by name from `scheduled()`. Its placement is pinned
 *                   by the dedicated block at the foot of this file, not by the generic loops.
 *  - `tick-and-daily-prod-only` driven from BOTH production-only places, once each, with different
 *                   arguments: the 30-minute tick's guard and the daily `prodOnlyJobs` block (the
 *                   tenant sweep's `live` and `week` modes). Wrapped in `ctx.waitUntil` in each, and
 *                   called nowhere else.
 *  - `tick-prod-only` driven from the 30-minute `AUTO_IMPORT_CRON` branch of
 *                   `scheduled()` (which returns before the daily block), inside
 *                   that branch's own `if (!isNonProductionEnv(env)) {` guard: a
 *                   production-only job whose cadence the daily tick cannot meet
 *  - `own-cron-prod-only` driven from a branch of `scheduled()` keyed on the job's OWN cron
 *                   string (named in {@link OWN_CRON_BRANCH}), inside its declared production
 *                   guard; the branch returns before the daily
 *                   section, so the job gets an invocation (and a subrequest budget) to itself
 */
const SWEEP_WIRING: Record<
  string,
  | "prod-only"
  | "all-envs"
  | "cron-wrapped"
  | "helper"
  | "tick-prod-only"
  | "nonprod-only"
  | "tick-and-daily-prod-only"
  | "own-cron-prod-only"
> = {
  archiveRetrySweep: "prod-only",
  manifestIntegritySweep: "prod-only",
  sweepImportRetries: "prod-only",
  runAvailabilityReportSweep: "cron-wrapped",
  // Its own production trigger since #3300: in the shared daily invocation its manifest read and
  // report write ended every job with it (`exceededMemory`).
  runAvailabilityReportSweepCron: "own-cron-prod-only",
  runRecordingStatsSweep: "cron-wrapped",
  runRecordingStatsSweepCron: "prod-only",
  runSignalDefaultsSweep: "cron-wrapped",
  runSignalDefaultsSweepCron: "prod-only",
  runZarrFidelitySweep: "all-envs",
  // Silent Zarr conversions are checked on the 30-minute production tick.
  runZarrStaleConversionSweep: "tick-prod-only",
  // #1409: mints a GitHub App token against the shared nemarDatasets org
  // to read PRIVATE dataset repositories, and emails a real depositor when
  // it finds something. Either disqualifies it from the dev tick.
  runAnonymitySweep: "cron-wrapped",
  runAnonymitySweepCron: "prod-only",
  runImportIssueSweep: "cron-wrapped",
  runImportIssueSweepCron: "prod-only",
  runImportCoverageSweep: "cron-wrapped",
  runImportCoverageSweepCron: "prod-only",
  runWeeklyImportSummaryCron: "prod-only",
  // Epic #1586 phase 4 (ADR 0084): the Neurobagel artifact reconcile reads dataset
  // repositories through the shared nemarDatasets org and writes the store, so it is
  // production-only by default and absent from DEV_CRON_ALLOWLIST.
  runNeurobagelReconcileCron: "prod-only",
  // Epic #1586 phase 6 (ADR 0067's amendment): the verification sweep reads the store, a node
  // and the public federation and writes only its heartbeat. Production-only by default and
  // absent from DEV_CRON_ALLOWLIST; the raw sweep stays unguarded for the admin route.
  runNeurobagelVerificationSweep: "cron-wrapped",
  runNeurobagelVerificationSweepCron: "prod-only",
  // ADR 0092: the pull-request review watchdog. Its deadline is 30 minutes, so it rides
  // the 30-minute tick; it writes check-runs and comments to the shared nemarDatasets org,
  // so it is production-only there and absent from DEV_CRON_ALLOWLIST. It also refuses
  // outside production on its own. It deliberately ignores PR_REVIEW_ENABLED, so switching the
  // review off does not strand the checks of reviews already in flight.
  sweepStalePrReviews: "tick-prod-only",
  // ADR 0102: the publication-review watchdog. Its deadline is 30 minutes, so it rides the
  // 30-minute tick; it mails administrators (the request's mail waits for the review), so it
  // is production-only there and absent from DEV_CRON_ALLOWLIST. It also refuses outside
  // production on its own. It deliberately ignores PUBLICATION_REVIEW_ENABLED, so switching
  // the review off does not strand a request whose mail waits on a review already in flight.
  sweepPublicationReviews: "tick-prod-only",
  // ADR 0111, the Phase 7b slice: the automatic re-pull's dispatch watchdog. It ends a live
  // dispatch that said nothing in eight hours, so its dataset's one live slot is not held for
  // good. It is production-only, reads no switch (turning them off must not strand a live row) and
  // refuses outside exact production on its own; it is absent from DEV_CRON_ALLOWLIST because
  // only the production Worker makes dispatch rows.
  sweepUnreportedDispatches: "prod-only",
  // ADR 0111, the Phase 7c slice: the automatic re-pull's scheduler. It dispatches the central
  // re-pull workflow against the shared nemarDatasets org, so it is production-only and absent
  // from DEV_CRON_ALLOWLIST; it also refuses outside exact production on its own, and acts only
  // while AUTO_REPULL_ENABLED is exactly "1".
  runRepullSchedulerCron: "prod-only",
  sweepStuckPullRequestChecks: "prod-only",
  // The merged-but-untagged backstop: it reads the shared nemarDatasets org and, only under the
  // owner's PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED switch, dispatches run-pr-merge there, so it is
  // production-only, absent from DEV_CRON_ALLOWLIST and self-fenced to exact production.
  sweepUntaggedMerges: "prod-only",
  // Its publication check: a D1 read the sweep calls, never a cron entry point.
  isPublishedForSweep: "helper",
  // ADR 0111, the Phase 7f and 7g slices: the automatic re-pull's advance tick. It reads and acts
  // on the automatic re-pulls' pull requests in the shared nemarDatasets org every 30 minutes, and
  // merges a machine-clean one there, so it rides that tick's production guard and is absent from
  // DEV_CRON_ALLOWLIST; it also refuses outside exact production on its own, and while
  // AUTO_REPULL_ENABLED is not "1" only resolves a held claim and finishes a merged re-pull.
  runRepullAdvanceCron: "tick-prod-only",
  // Epic #2005 phase A5 (#2010, ADR 0118): the compute gateway's backstop and its cancel retry. The
  // first reads each live job back from Tapis in rotation, submits a created job, repairs a terminal
  // one whose settlement or copy is owed and clears expired webhook nonces; the second cancels at
  // Tapis every job with a recorded cancel. Both act on a Tapis tenant and move the allocation
  // ledger, so each rides the 30-minute tick's production guard and is absent from
  // DEV_CRON_ALLOWLIST; each also refuses outside exact production on its own, and neither reads a
  // switch, so turning compute off never strands a live job.
  runComputeAdvanceCron: "tick-prod-only",
  sweepComputeCancellations: "tick-prod-only",
  // Portable compute (card DM-07, ADR 0121): the runner queue's lease rules. It rides the 30-minute tick's
  // production guard and is absent from DEV_CRON_ALLOWLIST; it ALSO runs on every runner claim (the claim
  // route calls it, in every environment, so the local stack and staging get it whenever a runner polls),
  // which is why it carries no environment guard of its own. It reads no switch, so turning runners off never
  // strands a claimed job.
  sweepRunnerLeases: "tick-prod-only",
  // Epic #2005 phase A8 (#2013, ADR 0118 decision 9): the ACCESS gateway-attributes reporter. It sends
  // each Slurm job's pseudonymous gateway user to a third party with an owner-set key, so it rides the
  // 30-minute tick's production guard and is absent from DEV_CRON_ALLOWLIST; it also refuses outside
  // exact production on its own, and reads no switch (a job that ran is owed its report).
  runAccessReportCron: "tick-prod-only",
  runHeartbeatCheckCron: "tick-prod-only",
  // Epic #2021 phase D3 (#2024, ADR 0118): the release of abandoned uploads. It fails a person's job
  // whose code bundle was never finalized within the hour (`upload_expired`) and releases its hold, so
  // it moves the allocation ledger: it rides the 30-minute tick's production guard and is absent from
  // DEV_CRON_ALLOWLIST; it also refuses outside exact production on its own, and reads no switch.
  runUploadExpiryCron: "tick-prod-only",
  // Epic #2021 phase D4 (#2025, ADR 0118): the partner's hold reaper. It looks a reservation up in Tapis by
  // its tag and releases it only when nothing is found (never on a Tapis error), verifies a report that
  // could not be read back, and carries out a refusal (cancels in a tenant, moves the ledger), so it rides
  // the 30-minute tick's production guard and is absent from DEV_CRON_ALLOWLIST; it also refuses outside
  // exact production on its own, and reads no switch.
  reapExpiredHolds: "tick-prod-only",
  // Its one log line: a pure formatter the tick prints, never an entry point of its own.
  holdReaperLogLine: "helper",
  // Epic #2005 phase A6 (#2011, ADR 0118): NEMAR's own pipelines. The daily dispatcher makes jobs that
  // take the allocation ledger's holds and reach a Tapis tenant, so it is production-only and absent
  // from DEV_CRON_ALLOWLIST; it also refuses outside exact production on its own, and does nothing
  // (it touches no table) until compute and COMPUTE_PIPELINES_DISPATCH_ENABLED are both "1".
  runComputePipelineDispatchCron: "prod-only",
  // Epic #2005 phase A7 (#2012, ADR 0118): the tenant sweep. `live` rides the 30-minute tick and `week` the
  // daily block, both production-only and absent from DEV_CRON_ALLOWLIST, both self-fenced and acting
  // only while COMPUTE_ENABLED is exactly "1": it cancels jobs in a tenant and moves the ledger.
  sweepTenantJobs: "tick-and-daily-prod-only",
  // The retention sweep deletes from the two private compute buckets, so it is production-only, absent
  // from DEV_CRON_ALLOWLIST and self-fenced; it reads no switch (a record that is due goes).
  runComputeRetentionSweep: "prod-only",
  // Portable compute (card V1b, ADR 0123): the derivative store's daily pass copies into and deletes from a
  // private bucket, so it is production-only, absent from DEV_CRON_ALLOWLIST and self-fenced to exact
  // production; with the bucket unbound it does nothing, and it reads no switch.
  runComputeDerivativesCron: "prod-only",
  // Card C2 of the floor-then-ICA plan (#2584, ADR 0148 decision 9): the derivative store's storing tick, a
  // smaller keying-and-copy pass every 30 minutes so a large product is stored in hours. It copies into and
  // deletes from the same private bucket, so it rides the 30-minute tick's production guard, is absent from
  // DEV_CRON_ALLOWLIST and is self-fenced to exact production.
  runComputeDerivativesTickCron: "tick-prod-only",
  sweepBlockedBidsValidationRequests: "all-envs",
  // The MeSH mirror's sync: its download and parse run in an invocation of their own
  // (production's "20 5 * * *"), not in the daily or 30-minute tick, whose subrequest budgets
  // other jobs depend on. Its alert mails the admins, so it is production-only there and absent
  // from DEV_CRON_ALLOWLIST; it also refuses outside production on its own.
  runMeshSyncCron: "own-cron-prod-only",
  // #1789: tombstones the live integration tests' accounts. It runs ONLY outside production,
  // from a section of scheduledCleanup (`cleanUpLiveTestAccounts`); the dedicated block at the
  // foot of this file pins the call site, the section function and the sweep's own guard.
  sweepCiTestAccounts: "nonprod-only",
  // Epic #1610 phase 4: the identifier-screen watchdog. Its deadline is 50
  // minutes, so it rides the 30-minute tick; it mails admins, so it is
  // production-only there and absent from DEV_CRON_ALLOWLIST.
  sweepIdentifierScreens: "tick-prod-only",
  // ADR 0156: held OpenNeuro mirror imports, released through the approve-dispatch path. Its
  // releases, CI re-checks and re-dispatches run in an invocation of their own (production's
  // "15,45 * * * *"), off the 30-minute tick, whose allowances other jobs depend on. It dispatches
  // approvals against the shared nemarDatasets org, so it is production-only there and absent from
  // DEV_CRON_ALLOWLIST; it also refuses outside production on its own.
  sweepHeldImports: "own-cron-prod-only",
  // The automatic runner feed has its own exact-production trigger and invocation budget.
  runComputeRunnerFeedCron: "own-cron-prod-only",
  // Epic #1610 phase 5 (ADR 0088): the scheduled identifier sweep and its weekly
  // report. Both ride the 30-minute tick: the sweep's deadline is the screen's 50
  // minutes, and the report retries on a later tick when a send reached nobody. The
  // sweep dispatches against the shared nemarDatasets org and the report mails
  // admins, so both are production-only there and absent from DEV_CRON_ALLOWLIST;
  // each also refuses outside production on its own.
  runIdentifierSweepTick: "tick-prod-only",
  sendIdentifierSweepWeeklyReport: "tick-prod-only",
  // The sweep callback's store, called by POST /webhooks/identifier-sweep-result;
  // not a cron entry point.
  storeSweepResult: "helper",
  // The sweep's mail body sender and its callback token's pair; called by the weekly
  // report, the tick and the callback route, never cron entry points themselves.
  sendIdentifierSweepReportEmail: "helper",
  signIdentifierSweepCallbackToken: "helper",
  verifyIdentifierSweepCallbackToken: "helper",
  // #1440: the non-production scope clause for sweepBlockedBidsValidationRequests,
  // exported so the test imports the REAL clause rather than retyping it. Pure,
  // driven only by the sweep above, and never a cron entry point of its own.
  blockedSweepScope: "helper",
  // #1514: a pure decision function (S3 size + row totals -> ready/skip/
  // absent) that the admin archive-sweep ROUTE calls; not a cron entry point
  // of its own, same shape as blockedSweepScope.
  decideArchiveSweepOutcome: "helper",
  importIssueSweepLogLines: "helper",
  importCoverageSweepSummary: "helper",
  availabilityReportSweepWhere: "helper",
  availabilityReportSweepCandidateQuery: "helper",
  availabilityReportSweepRemainingQuery: "helper",
};

/** Each dedicated job's cron constant and the production guard inside its branch. */
const OWN_CRON_BRANCH: Record<string, { constant: string; guard: string }> = {
  runMeshSyncCron: { constant: "MESH_SYNC_CRON", guard: "!isNonProductionEnv" },
  sweepHeldImports: { constant: "HELD_IMPORT_SWEEP_CRON", guard: "!isNonProductionEnv" },
  runComputeRunnerFeedCron: { constant: "RUNNER_FEED_CRON", guard: "isExactProduction" },
  runAvailabilityReportSweepCron: {
    constant: "AVAILABILITY_REPORT_SWEEP_CRON",
    guard: "!isNonProductionEnv",
  },
};

/** Each own-cron constant's value, imported from its module, for the trigger tests below. */
const OWN_CRON_VALUE: Record<string, string> = {
  MESH_SYNC_CRON,
  HELD_IMPORT_SWEEP_CRON,
  RUNNER_FEED_CRON,
  AVAILABILITY_REPORT_SWEEP_CRON,
};

/** The committed triggers: production's `[triggers]` and staging's `[env.dev.triggers]`. */
const WRANGLER = Bun.TOML.parse(
  readFileSync(join(import.meta.dir, "../wrangler-sccn.toml"), "utf8"),
) as {
  triggers?: { crons?: string[] };
  env?: { dev?: { triggers?: { crons?: string[] } } };
};

/**
 * Every sweep-shaped export in `src/services`. Matches on the word "sweep"
 * anywhere in the name rather than a `run<X>Sweep` prefix: the first version of
 * this test used the narrow pattern and silently missed `archiveRetrySweep`,
 * `sweepImportRetries`, `manifestIntegritySweep` and
 * `sweepBlockedBidsValidationRequests` -- four wired, production-critical
 * sweeps, one of which exists to prevent recurrence of the nm000225 incident.
 * Deleting any of their call sites left the suite green.
 */
/**
 * Every service file, RECURSIVELY.
 *
 * The scan used to be one `readdirSync` of `services/`, so
 * `backend/src/services/github/*.ts` -- a directory this epic edits -- was invisible
 * to both the discovery above and the wiring check below. A `*Cron` export placed in
 * a subdirectory left the whole suite green.
 */
function serviceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name.endsWith(".ts")) out.push(join(dir, e.name));
    }
  };
  walk(SERVICES_DIR);
  return out;
}

function discoverSweepExports(): string[] {
  const names = new Set<string>();
  const patterns = [
    /^export\s+(?:async\s+)?function\s+(\w*[Ss]weep\w*)\s*\(/gm,
    /^export\s+const\s+(\w*[Ss]weep\w*)\s*=/gm,
    // ...and a reaper (epic #2021 phase D4, #2025): `reapExpiredHolds` is a cron entry point that carries
    // neither "sweep" nor "Cron" in its name, which is the shape this test exists to catch.
    /^export\s+(?:async\s+)?function\s+(\w*[Rr]eap\w*)\s*\(/gm,
    // ...and anything named *Cron, which by construction IS a cron entry point.
    // Added for #1312, whose job is a weekly REPORT rather than a sweep and so
    // carries no "sweep" in any of its names -- exactly the #1164 shape this test
    // exists to catch, arriving from a different direction. Deliberately narrower
    // than matching "Summary", which would pull in buildApiKeySummary,
    // integrityAuditSummary, probeSummary and loadSummary: four unrelated exports
    // to declare as helpers, which is the dilution that makes a trip-wire stop
    // being read.
    /^export\s+(?:async\s+)?function\s+(\w*Cron)\s*\(/gm,
    // The `export const` counterpart, which the two sweep patterns have and this one
    // did not: `export const newThingCron = async (env) => ...` was invisible, so the
    // trip-wire could be walked past by choosing an arrow function.
    /^export\s+const\s+(\w*Cron)\s*=/gm,
  ];
  for (const file of serviceFiles()) {
    const src = readFileSync(file, "utf-8");
    for (const re of patterns) {
      for (const m of src.matchAll(re)) names.add(m[1]);
    }
  }
  return [...names].sort();
}

/**
 * Drop whole comment lines. Deliberately line-based, matching
 * `cron-dev-safety.test.ts`'s `line.startsWith("//")` filter rather than a
 * regex over the whole text: an earlier version stripped from the first `//`
 * to end of line, which ate the real call when a `https://` URL appeared
 * earlier on the same line and failed a correctly-wired sweep. A trailing
 * comment on a line that also holds code is left intact, which is the
 * accepted residual: it can only cause a false PASS if someone writes a call
 * site verbatim in a trailing comment, which is far less likely than a URL.
 */
function codeLines(lines: string[]): string[] {
  return lines.filter((l) => {
    const t = l.trim();
    return !(t.startsWith("//") || t.startsWith("*") || t.startsWith("/*"));
  });
}

/**
 * The `if (prodOnlyJobs) { ... }` body, delimited by INDENTATION rather than by
 * brace counting. The first version counted braces over raw text; a single
 * regex literal containing `{` elsewhere in the guard silently swallowed the
 * rest of `scheduled()` into the "guarded" region, and stacking that with a
 * genuine "call moved out of the guard" regression turned three caught
 * failures into a clean pass. Biome enforces the formatting this relies on.
 */
function prodOnlyBlockLines(lines: string[]): string[] {
  const start = lines.findIndex((l) => l.trim() === "if (prodOnlyJobs) {");
  if (start === -1) throw new Error("prod-only cron block not found in index.ts");
  const indent = " ".repeat(lines[start].length - lines[start].trimStart().length);
  const end = lines.findIndex((l, i) => i > start && l === `${indent}}`);
  if (end === -1) throw new Error("prod-only cron block has no closing brace at its indent");
  return lines.slice(start + 1, end);
}

/**
 * The lines of the block that opens with `opener` (trimmed), delimited by
 * indentation the same way {@link prodOnlyBlockLines} is, searching from
 * `from`. Returns the body lines and the index of the opener.
 */
function blockAfter(lines: string[], opener: string, from = 0): { body: string[]; start: number } {
  const start = lines.findIndex((l, i) => i >= from && l.trim() === opener);
  if (start === -1) throw new Error(`block "${opener}" not found in index.ts`);
  const indent = " ".repeat(lines[start].length - lines[start].trimStart().length);
  const end = lines.findIndex((l, i) => i > start && l === `${indent}}`);
  if (end === -1) throw new Error(`block "${opener}" has no closing brace at its indent`);
  return { body: lines.slice(start + 1, end), start };
}

/**
 * The production-only guard INSIDE the 30-minute tick's branch. The branch
 * returns before `prodOnlyJobs` is computed, so a production-only job on this
 * tick needs a guard of its own, and this is the region that guard encloses.
 */
function tickProdOnlyBlockLines(lines: string[]): string[] {
  const branch = blockAfter(lines, "if (event.cron === AUTO_IMPORT_CRON) {");
  return blockAfter(branch.body, "if (!isNonProductionEnv(env)) {").body;
}

/**
 * A job's own cron branch, `if (event.cron === <constant>) {`: its body, the code inside its
 * production guard, and where it opens.
 */
function ownCronBranch(
  lines: string[],
  { constant, guard }: { constant: string; guard: string },
): { body: string[]; guarded: string[]; start: number } {
  const branch = blockAfter(lines, `if (event.cron === ${constant}) {`);
  return {
    body: branch.body,
    guarded: blockAfter(branch.body, `if (${guard}(env)) {`).body,
    start: branch.start,
  };
}

const indexLines = readFileSync(INDEX_PATH, "utf-8").split("\n");
const allCode = codeLines(indexLines).join("\n");
// DEV_CRON_ALLOWLIST lives in services/cron-safety.ts: index.ts exports only its default handler (#1324).
const allowlistCode = codeLines(
  readFileSync(join(SERVICES_DIR, "cron-safety.ts"), "utf-8").split("\n"),
).join("\n");
const prodOnlyCode = codeLines(prodOnlyBlockLines(indexLines)).join("\n");
const tickProdOnlyCode = codeLines(tickProdOnlyBlockLines(indexLines)).join("\n");

const OPTIONAL_BEAT = /(?:beat\("[a-z0-9-]+",\s*\(\)\s*=>\s*)?/.source;

/** A call that is actually scheduled: `ctx.waitUntil(` wrapping it, possibly
 *  across a line break. An async call in `scheduled()` that is NOT handed to
 *  `ctx.waitUntil` can be cancelled when the handler returns, so a bare
 *  statement is not a wired sweep even though the name is present. */
function isScheduled(code: string, name: string): boolean {
  return new RegExp(`ctx\\.waitUntil\\(\\s*${OPTIONAL_BEAT}${name}\\(env[),]`).test(code);
}

/**
 * Calls of the form `name(env)` or `name(env, ...)`. The trailing delimiter is
 * matched rather than a bare `(env)` so a sweep that takes options -- as
 * `runImportIssueSweep(env, { apply: true })` does -- still counts. `env` must
 * still be the first argument, so this is no weaker: it cannot match a
 * same-named call on some other value.
 */
function callCount(code: string, name: string): number {
  return [...code.matchAll(new RegExp(`\\b${name}\\(env[),]`, "g"))].length;
}

/**
 * The non-comment source lines of whichever `src/services/*.ts` file
 * declares `export function <exportName>(` or `export const <exportName> =`,
 * or null if none does. Used to check that a `<name>Cron` wrapper's own
 * defining file actually calls the raw sweep it is supposed to wrap --
 * declaring the wrapper `prod-only` above proves nothing about whether it
 * delegates to anything.
 */
function serviceFileCodeLinesDefining(exportName: string): string[] | null {
  const patterns = [
    new RegExp(`^export\\s+(?:async\\s+)?function\\s+${exportName}\\s*\\(`),
    new RegExp(`^export\\s+const\\s+${exportName}\\s*=`),
  ];
  for (const file of serviceFiles()) {
    const lines = readFileSync(file, "utf-8").split("\n");
    if (lines.some((l) => patterns.some((re) => re.test(l.trim())))) {
      return codeLines(lines);
    }
  }
  return null;
}

describe("every sweep service is declared and driven", () => {
  const sweeps = discoverSweepExports();

  test("discovery finds every sweep-shaped export, so nothing passes vacuously", () => {
    // A trip-wire, not a buffer: if the patterns stop matching, "every sweep is
    // wired" becomes trivially true over an empty list.
    expect(sweeps).toEqual(Object.keys(SWEEP_WIRING).sort());
  });

  for (const name of discoverSweepExports()) {
    test(`${name} declares where it is driven from`, () => {
      expect(SWEEP_WIRING[name]).toBeDefined();
    });
  }

  for (const [name, kind] of Object.entries(SWEEP_WIRING)) {
    if (kind === "helper" || kind === "cron-wrapped" || kind === "nonprod-only") continue;

    if (kind === "own-cron-prod-only") {
      const branchSpec = OWN_CRON_BRANCH[name];

      test(`${name} names the cron constant its own branch is keyed on`, () => {
        expect(branchSpec?.constant).toBeDefined();
      });

      test(`${name} is wrapped in ctx.waitUntil inside its own cron branch's production guard`, () => {
        const guarded = codeLines(ownCronBranch(indexLines, branchSpec).guarded).join("\n");
        expect(isScheduled(guarded, name)).toBe(true);
      });

      test(`${name} is called ONLY inside its own cron branch's production guard`, () => {
        const guarded = codeLines(ownCronBranch(indexLines, branchSpec).guarded).join("\n");
        expect(callCount(guarded, name)).toBe(1);
        expect(callCount(allCode, name)).toBe(1);
      });

      test(`${name}'s branch returns before the daily section, which every other cron string reaches`, () => {
        const branch = ownCronBranch(indexLines, branchSpec);
        const indent = " ".repeat(
          indexLines[branch.start].length - indexLines[branch.start].trimStart().length + 2,
        );
        expect(branch.body.at(-1)).toBe(`${indent}return;`);
        const daily = indexLines.findIndex(
          (l) => l.trim() === "const prodOnlyJobs = !isNonProductionEnv(env);",
        );
        expect(daily).toBeGreaterThan(branch.start);
      });

      test(`${name} is NOT in DEV_CRON_ALLOWLIST`, () => {
        const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
        expect(allowlist).toContain("DEV_CRON_ALLOWLIST");
        expect(allowlist).not.toContain(`"${name}"`);
      });

      test(`${name} is not called on the 30-minute tick or in the daily block`, () => {
        expect(callCount(tickProdOnlyCode, name)).toBe(0);
        expect(callCount(prodOnlyCode, name)).toBe(0);
      });

      test(`${name}'s cron fires in production only, and is neither the tick's nor the daily one`, () => {
        const value = OWN_CRON_VALUE[branchSpec.constant];
        expect(value).toBeDefined();
        expect(WRANGLER.triggers?.crons?.filter((cron) => cron === value)).toEqual([value]);
        expect(WRANGLER.env?.dev?.triggers?.crons ?? []).not.toContain(value);
        expect(value).not.toBe(AUTO_IMPORT_CRON);
        expect(WRANGLER.env?.dev?.triggers?.crons ?? []).not.toContain(AUTO_IMPORT_CRON);
      });
      continue;
    }

    if (kind === "tick-and-daily-prod-only") {
      test(`${name} is wrapped in ctx.waitUntil in BOTH the tick's guard and the prod-only block`, () => {
        expect(isScheduled(tickProdOnlyCode, name)).toBe(true);
        expect(isScheduled(prodOnlyCode, name)).toBe(true);
      });

      test(`${name} is called once in each production-only place and nowhere else`, () => {
        expect(callCount(tickProdOnlyCode, name)).toBe(1);
        expect(callCount(prodOnlyCode, name)).toBe(1);
        expect(callCount(allCode, name)).toBe(2);
      });

      test(`${name} is NOT in DEV_CRON_ALLOWLIST`, () => {
        const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
        expect(allowlist).not.toContain(`"${name}"`);
      });

      if (name === "sweepTenantJobs") {
        test("sweepTenantJobs runs `live` on the tick and `week` in the daily block, and neither the other (MUTATION: swap the modes)", () => {
          expect(tickProdOnlyCode).toContain('sweepTenantJobs(env, "live")');
          expect(tickProdOnlyCode).not.toContain('sweepTenantJobs(env, "week")');
          expect(prodOnlyCode).toContain('sweepTenantJobs(env, "week")');
          expect(prodOnlyCode).not.toContain('sweepTenantJobs(env, "live")');
        });
      }
      continue;
    }

    test(`${name} is actually called in scheduled()`, () => {
      expect(callCount(allCode, name)).toBeGreaterThanOrEqual(1);
    });

    if (kind === "tick-prod-only") {
      test(`${name} is wrapped in ctx.waitUntil inside the 30-minute tick's production guard`, () => {
        expect(isScheduled(tickProdOnlyCode, name)).toBe(true);
      });

      test(`${name} is called ONLY inside the 30-minute tick's production guard`, () => {
        // Anywhere else it would either run on the dev worker's tick or, in the
        // daily block, miss the deadline it exists to meet.
        expect(callCount(allCode, name)).toBe(callCount(tickProdOnlyCode, name));
      });

      test(`${name} is NOT in DEV_CRON_ALLOWLIST`, () => {
        const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
        expect(allowlist).not.toContain(name);
      });
    }

    if (kind === "prod-only") {
      test(`${name} is wrapped in ctx.waitUntil inside the prod-only block`, () => {
        expect(isScheduled(prodOnlyCode, name)).toBe(true);
      });

      test(`${name} is called ONLY inside the prod-only block`, () => {
        // MOST of these reach the shared, hardcoded `nemarDatasets` org
        // (ORG_NAME in services/github/shared.ts is not environment-scoped) or
        // the prod EZID shoulder, so a call site outside the guard would run
        // them from the dev worker against that same shared org. The D1 and S3
        // halves are NOT the risk anywhere: S3_BUCKET is env-scoped to
        // nemar-dev, and per .rules/environments.md the dev catalog was purged
        // to fixtures and is no longer a production mirror.
        //
        // `runRecordingStatsSweepCron` is the exception and this assertion is
        // weaker for it: that sweep touches ONLY S3 and D1 (index.ts says so
        // where it is wired), so it has no shared-org exposure to fence. It is
        // held to the same rule for consistency and because the prod-only
        // default in AGENTS.md applies regardless, not because an escape would
        // be dangerous. Do not read this comment as evidence that it would.
        // #1167 review, finding 3.
        expect(callCount(allCode, name)).toBe(callCount(prodOnlyCode, name));
      });

      test(`${name} is NOT in DEV_CRON_ALLOWLIST`, () => {
        // The allowlist is the declared set of daily jobs safe on the dev worker; a prod-only
        // job named there would be a declaration that contradicts its call site (#1913).
        const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
        expect(allowlist).toContain("DEV_CRON_ALLOWLIST");
        expect(allowlist).not.toContain(`"${name}"`);
      });
    }
  }

  for (const [name, kind] of Object.entries(SWEEP_WIRING)) {
    if (kind !== "cron-wrapped") continue;
    const cronName = `${name}Cron`;

    test(`${name} is never called directly in scheduled() (bypasses its wrapper's guard)`, () => {
      // The raw sweep has no internal isNonProductionEnv guard, by design --
      // the admin backfill route needs it callable on staging (issue #1166,
      // Option 2). A direct call here would run it from the dev/staging
      // worker unguarded, defeating the entire reason the wrapper exists.
      expect(callCount(allCode, name)).toBe(0);
    });

    test(`${name} declares a cron wrapper that is itself wired prod-only`, () => {
      // On the daily tick's production block, or on a production-only trigger of its own.
      expect(["prod-only", "own-cron-prod-only"]).toContain(SWEEP_WIRING[cronName]);
    });

    test(`${cronName} actually delegates to ${name}`, () => {
      // Declaring the wrapper prod-only proves it is CALLED from the right
      // place; it proves nothing about whether it calls the sweep it is
      // named after. A wrapper that only logs and returns would pass every
      // other assertion in this file.
      const code = serviceFileCodeLinesDefining(cronName)?.join("\n") ?? null;
      expect(code).not.toBeNull();
      // `callCount` rather than a literal `name(env)` substring, so a wrapper
      // that passes options through -- the cron's `apply` flag, say -- still
      // counts as delegating.
      expect(callCount(code ?? "", name)).toBeGreaterThanOrEqual(1);
    });
  }
});

describe("the prod-only gate keeps its polarity", () => {
  test("the 30-minute tick's production guard is the negation of isNonProductionEnv", () => {
    // `tickProdOnlyBlockLines` finds the guard by this exact text, so an
    // inverted guard (`if (isNonProductionEnv(env))`) is not found at all and
    // fails the whole file loudly; this states the expectation by name.
    const branch = blockAfter(indexLines, "if (event.cron === AUTO_IMPORT_CRON) {");
    expect(branch.body.map((l) => l.trim())).toContain("if (!isNonProductionEnv(env)) {");
  });

  test("prodOnlyJobs is the negation of isNonProductionEnv", () => {
    // Inverting this runs every prod-only job ONLY outside production, which
    // no call-site assertion can see. `isNonProductionEnv` is itself an
    // allow-list that fails closed, so the negation is what makes an unset or
    // typo'd ENVIRONMENT behave as production.
    expect(allCode).toContain("const prodOnlyJobs = !isNonProductionEnv(env);");
  });
});

/**
 * `publishZarrCatalog` (#1062, epic #1181 phase 2; PR #1201 review, item 6)
 * is not sweep-shaped -- its name carries no "sweep" substring, so it falls
 * outside `discoverSweepExports()`'s pattern and outside `SWEEP_WIRING`'s
 * declared-vs-discovered symmetry check above by design (that machinery is
 * documented, in this file's own header, as sweep-specific -- forcing an
 * unrelated export through it would make the "every sweep is wired"
 * trip-wire test spuriously fail for a change to `discoverSweepExports()`'s
 * regex having nothing to do with sweeps). It gets its own targeted
 * assertions instead, over the same `allCode`/`prodOnlyCode`/`isScheduled`/
 * `callCount` machinery every sweep above is checked with.
 */
describe("publishZarrCatalog is wired into the daily cron (outside the sweep framework)", () => {
  const NAME = "publishZarrCatalog";

  test("is declared in the DEV_CRON_ALLOWLIST named constant in cron-safety.ts", () => {
    // The constant is the greppable, human-visible form of the dev-cron
    // decision (PR #1201 review, item 6); this pins that the decision was
    // actually recorded, not just made in someone's head.
    expect(allowlistCode).toContain("DEV_CRON_ALLOWLIST");
    expect(allowlistCode).toContain(`"${NAME}"`);
  });

  test("is called at least once in scheduled()", () => {
    expect(callCount(allCode, NAME)).toBeGreaterThanOrEqual(1);
  });

  test("is wrapped in ctx.waitUntil", () => {
    expect(isScheduled(allCode, NAME)).toBe(true);
  });

  test("is called OUTSIDE the prod-only block -- it also runs on the dev cron", () => {
    expect(callCount(prodOnlyCode, NAME)).toBe(0);
    expect(callCount(allCode, NAME)).toBeGreaterThan(callCount(prodOnlyCode, NAME));
  });

  test("its ctx.waitUntil chain includes a .catch (a rejection must never crash scheduled())", () => {
    const idx = allCode.indexOf(`${NAME}(env)`);
    expect(idx).toBeGreaterThanOrEqual(0);
    // A generous window: the real call chains `.then(...).catch(...)` across
    // several lines, but this is not meant to prove exact adjacency, only
    // that a .catch exists for THIS call and not some unrelated one --
    // `NAME` appears nowhere else in index.ts (the declaration test above
    // already pins that as a side effect of checking the allowlist quote).
    const window = allCode.slice(idx, idx + 400);
    expect(window).toContain(".catch(");
  });
});

/**
 * `runZarrFidelitySweep` (issue #1068, epic #1181 phase 8) mirrors
 * `publishZarrCatalog`'s dev-safe shape immediately above -- it is
 * sweep-shaped (so `discoverSweepExports()` finds it and `SWEEP_WIRING`
 * declares it "all-envs" above), but it ALSO belongs in `DEV_CRON_ALLOWLIST`
 * (it runs unconditionally, not narrowed internally like
 * `sweepBlockedBidsValidationRequests`), so it gets the same dedicated,
 * stronger checks `publishZarrCatalog` gets rather than only the generic
 * "all-envs" callCount>=1 check above.
 */
describe("runZarrFidelitySweep is wired into the daily cron (outside the sweep framework)", () => {
  const NAME = "runZarrFidelitySweep";

  test("is declared in the DEV_CRON_ALLOWLIST named constant in cron-safety.ts", () => {
    expect(allowlistCode).toContain("DEV_CRON_ALLOWLIST");
    expect(allowlistCode).toContain(`"${NAME}"`);
  });

  test("is called at least once in scheduled()", () => {
    expect(callCount(allCode, NAME)).toBeGreaterThanOrEqual(1);
  });

  test("is wrapped in ctx.waitUntil", () => {
    expect(isScheduled(allCode, NAME)).toBe(true);
  });

  test("is called OUTSIDE the prod-only block -- it also runs on the dev cron", () => {
    expect(callCount(prodOnlyCode, NAME)).toBe(0);
    expect(callCount(allCode, NAME)).toBeGreaterThan(callCount(prodOnlyCode, NAME));
  });

  test("its ctx.waitUntil chain includes a .catch (a rejection must never crash scheduled())", () => {
    const idx = allCode.indexOf(`${NAME}(env)`);
    expect(idx).toBeGreaterThanOrEqual(0);
    // A wider window than publishZarrCatalog's: this call's `.then()` builds
    // a summary line with the failed-dataset ids, so there is
    // more code between the call and its `.catch(`.
    const window = allCode.slice(idx, idx + 2000);
    expect(window).toContain(".catch(");
  });
});

describe("the weekly summary's UNGUARDED entry point is never called from scheduled()", () => {
  /**
   * `runWeeklyImportSummary` has the same shape as every raw sweep -- unguarded, with
   * the `isNonProductionEnv` fence living in its `*Cron` wrapper -- but its name is
   * neither sweep-shaped nor `*Cron`-suffixed, so `SWEEP_WIRING`'s symmetry check
   * cannot declare it and the "cron-wrapped" assertion never reaches it.
   *
   * Review proved the consequence: adding `ctx.waitUntil(runWeeklyImportSummary(env,
   * { apply: true }))` OUTSIDE the prod-only guard left all 2832 tests green. That is
   * a change which would make the dev worker file and close real issues on the shared
   * nemarDatasets org every day, invisible to the entire suite.
   *
   * Declaring it in SWEEP_WIRING would break the discovery trip-wire, so this uses the
   * same standalone form as the publishZarrCatalog and runZarrFidelitySweep blocks
   * above.
   */
  test("only the guarded wrapper is called", () => {
    // callCount matches `name(` exactly, so the wrapper's own calls do not count
    // toward the raw name -- verified by the second assertion below being non-zero
    // while this one is zero.
    expect(callCount(allCode, "runWeeklyImportSummary")).toBe(0);
    expect(callCount(allCode, "runWeeklyImportSummaryCron")).toBeGreaterThanOrEqual(1);
  });

  test("the wrapper is inside the prod-only block, not merely in the file", () => {
    // It files and closes real issues on an org dev shares with production, so it
    // must never ride the non-prod daily tick.
    expect(callCount(prodOnlyCode, "runWeeklyImportSummaryCron")).toBeGreaterThanOrEqual(1);
  });

  test("it is NOT in DEV_CRON_ALLOWLIST", () => {
    const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
    expect(allowlist).not.toContain("WeeklyImportSummary");
  });

  /**
   * The day guard is the ONLY thing making this weekly rather than daily -- the
   * service's own gate is week-based and would happily allow Tue-Sun -- and nothing
   * pinned it at the call site. Rewriting `if (shouldRunWeeklySummary(new Date()))`
   * to `if (true)` left the whole suite green, which would file a report every day
   * until the gate row caught up.
   */
  test("the call is guarded by shouldRunWeeklySummary at the call site", () => {
    const idx = allCode.indexOf("runWeeklyImportSummaryCron(");
    expect(idx).toBeGreaterThanOrEqual(0);
    // Look backwards from the call to the enclosing condition.
    const before = allCode.slice(Math.max(0, idx - 600), idx);
    expect(before).toContain("shouldRunWeeklySummary(");
  });
});

/**
 * `fetchAndSyncDataPapers` (ADR 0077) pulls the citations dashboard's
 * data-papers manifest into `datasets.data_papers`. It is not sweep-shaped
 * either, so it gets the same targeted assertions `publishZarrCatalog` gets.
 * It is allowed on the dev cron because it only GETs a public manifest and
 * writes the calling env's own D1.
 */
describe("fetchAndSyncDataPapers is wired into the daily cron (outside the sweep framework)", () => {
  const NAME = "fetchAndSyncDataPapers";

  test("is declared in the DEV_CRON_ALLOWLIST named constant in cron-safety.ts", () => {
    const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
    expect(allowlist).toContain(`"${NAME}"`);
  });

  test("is called at least once in scheduled()", () => {
    expect(callCount(allCode, NAME)).toBeGreaterThanOrEqual(1);
  });

  test("is wrapped in ctx.waitUntil", () => {
    expect(isScheduled(allCode, NAME)).toBe(true);
  });

  test("is called OUTSIDE the prod-only block, so it also runs on the dev cron", () => {
    expect(callCount(prodOnlyCode, NAME)).toBe(0);
    expect(callCount(allCode, NAME)).toBeGreaterThan(callCount(prodOnlyCode, NAME));
  });

  test("its own ctx.waitUntil call contains its own .catch, so a rejection can neither crash nor block the counts sync", () => {
    const body = waitUntilBody(allCode, `${NAME}(env)`);
    expect(body).toContain(`${NAME}(env)`);
    // Inside THIS call: the next job's .catch sits just past its closing paren
    // and must not be able to satisfy this.
    expect(body).toContain(".catch(");
  });

  test("the counts sync and this one are separate scheduled calls", () => {
    // One waitUntil each: a shared chain would let one failure skip the other.
    const counts = waitUntilBody(allCode, "fetchAndSyncCitationCounts(env.DB)");
    const papers = waitUntilBody(allCode, `${NAME}(env)`);
    expect(counts).not.toContain(NAME);
    expect(papers).not.toContain("fetchAndSyncCitationCounts");
    expect(counts).toContain(".catch(");
  });
});

/**
 * `purgeExpiredTickets` (epic #1893 phase 6a, ADR 0112) deletes support tickets past
 * `MAIL_RETENTION_DAYS`, keeping each one's summary. It is not sweep-shaped, so it gets targeted
 * assertions like `fetchAndSyncDataPapers`. It is allowed on the dev cron because it reads and
 * writes only the calling env's own mail tables: no mail, no GitHub, no DOI, no R2.
 */
describe("purgeExpiredTickets is wired into the daily cron (outside the sweep framework)", () => {
  const NAME = "purgeExpiredTickets";

  test("is declared in the DEV_CRON_ALLOWLIST named constant in cron-safety.ts", () => {
    const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
    expect(allowlist).toContain(`"${NAME}"`);
  });

  test("is called at least once in scheduled()", () => {
    expect(callCount(allCode, NAME)).toBeGreaterThanOrEqual(1);
  });

  test("is wrapped in ctx.waitUntil", () => {
    expect(isScheduled(allCode, NAME)).toBe(true);
  });

  test("is called OUTSIDE the prod-only block, so it also runs on the dev cron", () => {
    expect(callCount(prodOnlyCode, NAME)).toBe(0);
    expect(callCount(allCode, NAME)).toBeGreaterThan(callCount(prodOnlyCode, NAME));
  });

  test("its own ctx.waitUntil call contains its own .catch", () => {
    const body = waitUntilBody(allCode, `${NAME}(env)`);
    expect(body).toContain(".catch(");
  });

  test("the service neither sends mail nor reaches R2, GitHub or the DOI registrar", () => {
    const src = readFileSync(join(SERVICES_DIR, "ticket-retention.ts"), "utf-8");
    const code = src
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    for (const forbidden of [
      "sendEmail",
      "MAIL_INBOUND",
      "S3_BUCKET",
      "github",
      "ezid",
      "fetch(",
    ]) {
      expect(code.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});

/**
 * The text inside the `ctx.waitUntil( ... )` call that hands off `call` directly or
 * through `beat`, found by matching parentheses (string and template literals
 * skipped). An assertion about a chain cannot be satisfied by the next job.
 */
function waitUntilBody(code: string, call: string): string {
  const idx = code.indexOf(call);
  if (idx < 0) throw new Error(`${call} not found`);
  const opener = "ctx.waitUntil(";
  const start = code.lastIndexOf(opener, idx);
  const workPrefix = new RegExp(`^\\s*${OPTIONAL_BEAT}$`);
  if (start < 0 || !workPrefix.test(code.slice(start + opener.length, idx))) {
    throw new Error(`${call} is not the work handed to ctx.waitUntil(`);
  }
  const open = start + opener.length - 1;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < code.length && code[i] !== c; i++) if (code[i] === "\\") i++;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return code.slice(open + 1, i);
  }
  throw new Error(`unbalanced parentheses after ${call}`);
}

/**
 * `sweepCiTestAccounts` (#1789) is the inverse of every prod-only sweep above: it must run
 * ONLY outside production. It tombstones accounts, which on the production database could only
 * ever be a real person's, so a call site without a guard is the failure to pin. Three guards
 * are required and checked from each side: the call site in `scheduledCleanup`, the section
 * function it calls, and the sweep's own first statement. The behavioural half (production does
 * nothing, however `ENVIRONMENT` is spelled) lives in `test-account-sweep.test.ts`.
 */
describe("sweepCiTestAccounts is wired non-production only", () => {
  const SECTION = "cleanUpLiveTestAccounts";
  const NAME = "sweepCiTestAccounts";

  /** The body of the guard that opens section 6 of scheduledCleanup, found by indentation. */
  function section6Guard(): string[] {
    const marker = indexLines.findIndex((l) => l.trim().startsWith("// 6. Tombstone the accounts"));
    expect(marker).toBeGreaterThanOrEqual(0);
    const guard = blockAfter(indexLines, "if (isNonProductionEnv(env)) {", marker);
    // The guard must be section 6's own, not some later one in the file.
    expect(guard.start - marker).toBeLessThan(15);
    return guard.body;
  }

  test("the section function is called from scheduledCleanup, outside the prod-only block", () => {
    expect(callCount(allCode, SECTION)).toBe(1);
    expect(callCount(prodOnlyCode, SECTION)).toBe(0);
  });

  test("the call is INSIDE the body of section 6's isNonProductionEnv guard", () => {
    const body = codeLines(section6Guard()).join("\n");
    expect(callCount(body, SECTION)).toBe(1);
  });

  test("the sweep itself is not called from index.ts by name", () => {
    expect(callCount(allCode, NAME)).toBe(0);
  });

  test("the section function guards, then calls the sweep", () => {
    const code = serviceFileCodeLinesDefining(SECTION)?.join("\n") ?? "";
    const start = code.indexOf(`export async function ${SECTION}(`);
    expect(start).toBeGreaterThanOrEqual(0);
    const guard = code.indexOf("if (!isNonProductionEnv(env)) return", start);
    const call = code.indexOf(`${NAME}(env`, start);
    expect(guard).toBeGreaterThan(start);
    expect(call).toBeGreaterThan(guard);
  });

  test("the sweep refuses in production before it reads or writes anything", () => {
    const code = serviceFileCodeLinesDefining(NAME)?.join("\n") ?? "";
    const body = code.indexOf(`export async function ${NAME}(`);
    const guard = code.indexOf("if (!isNonProductionEnv(env)) return", body);
    expect(body).toBeGreaterThanOrEqual(0);
    expect(guard).toBeGreaterThan(body);
    expect(guard).toBeLessThan(code.indexOf(".prepare(", body));
    expect(guard).toBeLessThan(code.indexOf("tombstoneUserCascade(db", body));
  });

  test("it is not in the daily-job allowlist, which names jobs driven directly", () => {
    const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
    expect(allowlist).not.toContain(NAME);
    expect(allowlist).not.toContain(SECTION);
  });
});

// The collaborator reconcile (#2196): a daily job whose name carries neither "sweep" nor "Cron", so
// the discovery above never sees it and its wiring is pinned here. It reads repositories of the
// shared nemarDatasets organization for rows of real people, so it is production-only twice over:
// inside the daily production-only block, and refusing on its own (cron-dev-safety.test.ts and
// collaborator-reconcile.test.ts prove the second at run time).
describe("runCollaboratorReconcile is wired production-only, on the daily tick", () => {
  const NAME = "runCollaboratorReconcile";

  test("is called exactly once in scheduled(), inside the prod-only block", () => {
    expect(callCount(allCode, NAME)).toBe(1);
    expect(callCount(prodOnlyCode, NAME)).toBe(1);
  });

  test("reports under its heartbeat id, with the raw job inside beat and the handler after it", () => {
    const body = waitUntilBody(prodOnlyCode, `beat("collaborator-reconcile"`);
    expect(body).toMatch(
      /beat\("collaborator-reconcile",\s*\(\)\s*=>\s*runCollaboratorReconcile\(env\)\)/,
    );
    // The handler is chained AFTER beat: a `.catch` inside it would record every failure as ok.
    expect(body).toMatch(/runCollaboratorReconcile\(env\)\)\s*\.catch\(/);
  });

  test("it is NOT in DEV_CRON_ALLOWLIST", () => {
    const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
    expect(allowlist).not.toContain(NAME);
  });

  test("it adds no trigger: production's and staging's cron strings are the ones already there", () => {
    expect(WRANGLER.triggers?.crons).toEqual([
      "0 3 * * *",
      "*/30 * * * *",
      "20 5 * * *",
      "15,45 * * * *",
      // Dedicated production runner feed.
      RUNNER_FEED_CRON,
      // Dedicated production availability report sweep (#3300).
      AVAILABILITY_REPORT_SWEEP_CRON,
    ]);
    expect(WRANGLER.env?.dev?.triggers?.crons).toEqual(["0 4 * * *"]);
  });

  test("the service imports only readers, pure role checks and the stamp statement", () => {
    // An allowlist, not a list of forbidden names: a writer exported under a new name, or a new
    // module with one, fails here until someone adds it to this list on purpose.
    const ALLOWED: Record<string, string[]> = {
      "../../../shared/contract/collaborators.js": ["CollaboratorGithubState"],
      "../types/bindings": ["Bindings"],
      "./collaborator-grants": [
        "GrantGithubSeen",
        "RepoGrantLists", // Type-only result of reading the repository grant lists.
        "isGrantAccount",
        "matchGrant",
        "readRepoGrantLists",
        "stampStatement",
      ],
      "./github-auth": ["getDatasetsTokenWithRefresher"],
      "./github/collaborators": [
        "DirectCollaborator",
        "GRANT_LIST_MAX_PAGES",
        "GrantAuth",
        "githubRoleForTier",
        "readOrgOwners",
        "roleRank",
      ],
      "./github/shared": ["errText"],
      "./repull-switches": ["isExactProduction"],
    };
    const source = readFileSync(join(SERVICES_DIR, "collaborator-reconcile.ts"), "utf8");
    const imports = [...source.matchAll(/^import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)";/gm)];
    // Every import statement of the file is one this pattern reads (no default, namespace or
    // side-effect import, and no dynamic one).
    expect(imports.length).toBe(source.match(/^import\b/gm)?.length ?? -1);
    expect(source).not.toMatch(/\bimport\(|\brequire\(/);
    const seen: Record<string, string[]> = {};
    for (const [, names, from] of imports) {
      seen[from as string] = (names as string)
        .split(",")
        .map((n) => n.trim().replace(/^type\s+/, ""))
        .filter(Boolean)
        .sort();
    }
    expect(seen).toEqual(
      Object.fromEntries(Object.entries(ALLOWED).map(([from, names]) => [from, [...names].sort()])),
    );
    // And it makes no request of its own: every one goes through an imported reader.
    expect(codeLines(source.split("\n")).join("\n")).not.toMatch(/\bfetch\s*\(/);
  });

  test("the service sends GitHub no write or mail and never changes upload permissions", () => {
    const code = serviceFileCodeLinesDefining(NAME)?.join("\n") ?? "";
    expect(code).not.toBe("");
    for (const forbidden of [
      "putCollaborator",
      "patchRepoInvitationPermission",
      "deleteRepoInvitation",
      "addCollaborator",
      "removeCollaborator",
      "ensureCollaboratorGrant",
      "sendEmail",
      'method: "PUT"',
      'method: "PATCH"',
      'method: "DELETE"',
      'method: "POST"',
    ]) {
      expect(code).not.toContain(forbidden);
    }
    expect(code).not.toMatch(
      /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["`[]?user_s3_permissions\b/i,
    );
  });
});

// The owed GitHub removals (#2196): a daily job whose name carries neither "sweep" nor "Cron", so
// the discovery above never sees it and its wiring is pinned here. It WRITES to GitHub (removes a
// collaborator, deletes an invitation) on repositories of the shared nemarDatasets organization, so
// it is production-only twice over: inside the daily production-only block, and refusing on its own
// (cron-dev-safety.test.ts and collaborator-removal-cancels-invitation.test.ts prove the second at
// run time).
describe("performOwedGithubRemovals is wired production-only, on the daily tick", () => {
  const NAME = "performOwedGithubRemovals";

  test("is called exactly once in scheduled(), inside the prod-only block", () => {
    expect(callCount(allCode, NAME)).toBe(1);
    expect(callCount(prodOnlyCode, NAME)).toBe(1);
  });

  test("reports under its heartbeat id, with the raw job inside beat and the handler after it", () => {
    const body = waitUntilBody(prodOnlyCode, `beat("github-removals-owed"`);
    expect(body).toMatch(
      /beat\("github-removals-owed",\s*\(\)\s*=>\s*performOwedGithubRemovals\(env\)\)/,
    );
    // The handler is chained AFTER beat: a `.catch` inside it would record every failure as ok.
    expect(body).toMatch(/performOwedGithubRemovals\(env\)\)\s*\.catch\(/);
  });

  test("it is NOT in DEV_CRON_ALLOWLIST", () => {
    const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
    expect(allowlist).not.toContain(NAME);
    expect(allowlist).not.toContain("github-removals-owed");
  });

  test("the function refuses outside exact production before it touches the database", () => {
    const source = readFileSync(join(SERVICES_DIR, "github-removals-owed.ts"), "utf8");
    const body = source.slice(source.indexOf("export async function performOwedGithubRemovals"));
    const refusal = body.indexOf("if (!isExactProduction(env))");
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(body.indexOf("env.DB"));
  });
});

// The delete of staged copies (#3323), another daily job without "sweep" or "Cron" in its name. It DELETES from
// the bucket and may write to a dataset's git-annex branch, so it is production-only twice over as well;
// staged-cleanup.test.ts runs its own refusal.
describe("runStagedCleanup is wired production-only, on the daily tick", () => {
  const NAME = "runStagedCleanup";

  test("is called exactly once in scheduled(), inside the prod-only block", () => {
    expect(callCount(allCode, NAME)).toBe(1);
    expect(callCount(prodOnlyCode, NAME)).toBe(1);
  });

  test("reports under its heartbeat id, with the raw job inside beat", () => {
    const body = waitUntilBody(prodOnlyCode, `beat("staged-copy-cleanup"`);
    expect(body).toMatch(/beat\("staged-copy-cleanup",\s*\(\)\s*=>\s*runStagedCleanup\(env\)\)/);
  });

  test("it is NOT in DEV_CRON_ALLOWLIST", () => {
    const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
    expect(allowlist).not.toContain(NAME);
    expect(allowlist).not.toContain("staged-copy-cleanup");
  });
});

// The look at datasets that moved to `prepublish/` (#3323), whose name carries neither word either. It writes the
// bucket policy, only to make something private again, and mails administrators; dataset-migration.test.ts runs
// its own refusal.
describe("runMovedDatasetsLook is wired production-only, on the daily tick", () => {
  const NAME = "runMovedDatasetsLook";

  test("is called exactly once in scheduled(), inside the prod-only block", () => {
    expect(callCount(allCode, NAME)).toBe(1);
    expect(callCount(prodOnlyCode, NAME)).toBe(1);
  });

  test("reports under its heartbeat id, with the raw job inside beat", () => {
    const body = waitUntilBody(prodOnlyCode, `beat("moved-datasets-look"`);
    expect(body).toMatch(
      /beat\("moved-datasets-look",\s*\(\)\s*=>\s*runMovedDatasetsLook\(env\)\)/,
    );
  });

  test("it is NOT in DEV_CRON_ALLOWLIST", () => {
    const allowlist = /DEV_CRON_ALLOWLIST[^;]*;/s.exec(allowlistCode)?.[0] ?? "";
    expect(allowlist).not.toContain(NAME);
    expect(allowlist).not.toContain("moved-datasets-look");
  });
});
