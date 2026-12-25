/**
 * Feed the promoted recipe's Zarr queue under the runner pool's live cap. See
 * “A job names its executor and its accounting class, and a workstation runner pulls its work”.
 *
 * COST: one bounded stamp sync on a live run, at most ceil(50/11) + 1 candidate calls
 * of up to 20 statements each, and at most 50 serving-index reads.
 * Each candidate uses the named run's source check (the index,
 * the tag and, for a differing commit, a bounded metadata delta). Live dispatch sizes
 * that same index before claiming. A dry run makes no writes.
 */

import {
  RECIPE_TRAITS,
  type RecipeTraits,
  defaultInput,
  findRecipe,
  placeholderRefusal,
  recipeRunsInput,
  recipeRunsOn,
  recipeTraits,
} from "../../../shared/compute-recipes.js";
import { COMPUTE_PIPELINE_RUN_PER_INVOCATION } from "../../../shared/contract/compute-admin.js";
import type { PipelineRecompute } from "../../../shared/contract/compute.js";
import type { Bindings } from "../types/bindings.js";
import {
  type DispatchResult,
  type DryRunResult,
  INDEX_UNSIZED_WORD,
  PIPELINE_RUN_EXTRA_TRIES,
  type PipelineActor,
  type PipelineRefusal,
  type RunnerRoom,
  SYNC_STAMPS_PER_CALL,
  dispatchPipelineJob,
  pipelineDryRunConfig,
  pipelinesAccountId,
  poolOfRecipe,
  readRecipeMemory,
  resolveRun,
  runnerCandidates,
  runnerRoom,
  signalSizing,
  stopsTheRun,
  syncPipelineStamps,
  tupleHeld,
} from "./compute-pipeline.js";
import { ComputePolicyUnreadable, getPolicy } from "./compute-policy.js";
import { largestLiveRunnerMemoryMb } from "./compute-runners.js";
import {
  computeEnabled,
  computeRunnerFeedEnabled,
  computeRunnersEnabled,
} from "./compute-switches.js";
import {
  type CurrentRelease,
  dispatchImage,
  dispatchReleaseWithPolicy,
  effectiveRecipe,
} from "./pipeline-release-resolve.js";
import { isExactProduction } from "./repull-switches.js";

const RUNNER_QUEUE_SCAN_BUDGET = 50;

type RunnerQueueInput = {
  recipe: string;
  limit: number;
  sync?: boolean;
  scanBudget?: number;
} & ({ dryRun: true; actor?: PipelineActor } | { dryRun?: false; actor: PipelineActor });

interface RunnerEligibleRun {
  results: DispatchResult[];
  dispatched: number;
  scanned: number;
  wouldDispatch: Array<{
    dataset_id: string;
    version: string;
    memory_mb?: number;
    memory_basis?: "sized" | "registry";
  }>;
  skipped: Partial<Record<PipelineRefusal, number>>;
  stoppedBy: PipelineRefusal | null;
  room: RunnerRoom | null;
}

/** The preview and live run use the same candidates and room. The job INSERT guards admission. */
export async function dispatchRunnerEligible(
  env: Bindings,
  input: RunnerQueueInput,
  release?: CurrentRelease,
): Promise<RunnerEligibleRun> {
  const run: RunnerEligibleRun = {
    results: [],
    dispatched: 0,
    scanned: 0,
    wouldDispatch: [],
    skipped: {},
    stoppedBy: null,
    room: null,
  };
  const stop = (word: PipelineRefusal): RunnerEligibleRun => {
    run.stoppedBy = word;
    return run;
  };
  const skip = (word: PipelineRefusal) => {
    run.skipped[word] = (run.skipped[word] ?? 0) + 1;
  };
  const traits = recipeTraits(input.recipe);
  if (traits === null) return stop("recipe_unknown");
  const recipeInput = defaultInput("runner");
  if (!recipeRunsOn(traits, "runner") || !recipeRunsInput(traits, recipeInput, "runner"))
    return stop("invalid_spec");
  const offer =
    findRecipe(input.recipe) === null
      ? await dispatchReleaseWithPolicy(env, undefined, release)
      : undefined;
  if (offer?.release.kind === "fallback") return stop("recipe_unknown");
  const placeholder = placeholderRefusal(traits);
  if (placeholder !== null) return stop(placeholder);
  if (!input.dryRun && !computeRunnersEnabled(env)) {
    const policy = offer?.policy ?? (await getPolicy(env.DB)).policy;
    if (policy.pipelines.release?.recompute === "none") return stop("recompute_none");
    return stop(computeEnabled(env) ? "runners_disabled" : "compute_disabled");
  }

  const { release: current, policy } =
    offer ?? (await dispatchReleaseWithPolicy(env, undefined, release));
  if (current.kind === "refused") return stop(current.word);
  const recompute: PipelineRecompute = current.kind === "release" ? current.recompute : "all";
  if (recompute === "none") return stop("recompute_none");
  const recipe = effectiveRecipe(input.recipe, current);
  if (recipe === null)
    return stop(current.kind === "fallback" ? "recipe_unknown" : "recipe_not_in_release");
  if (!recipeRunsInput(recipe, recipeInput, "runner")) return stop("invalid_spec");

  const db = env.DB;
  const releaseDigest = current.kind === "release" ? current.object.image.digest : null;
  const pool = poolOfRecipe(recipe);
  const served = (await largestLiveRunnerMemoryMb(db, pool)) !== null;
  try {
    if (served && !input.dryRun && input.sync !== false) await syncPipelineStamps(env);
    if (await tupleHeld(db, recipe, recipeInput, releaseDigest)) return stop("registry_drift");
    run.room = await runnerRoom(db, policy, pool);
    if (!served) return stop("no_runner");
    const attempts = Math.min(input.limit, COMPUTE_PIPELINE_RUN_PER_INVOCATION, run.room.live_left);
    if (run.room.live_left <= 0) return stop("live_cap");
    if (!input.dryRun) {
      if (dispatchImage(env, current).state !== "ok") return stop("runtime_unavailable");
      if ((await pipelinesAccountId(db)) === null) return stop("pipelines_account_missing");
    }

    const filled = () => run.dispatched + run.wouldDispatch.length;
    let after = "";
    let budget = input.scanBudget ?? RUNNER_QUEUE_SCAN_BUDGET;
    while (budget > 0 && filled() < attempts) {
      const take = Math.min(budget, attempts - filled() + PIPELINE_RUN_EXTRA_TRIES);
      const candidates = await runnerCandidates(
        env,
        recipe,
        take,
        after,
        recompute,
        policy.pipelines.revoked ?? [],
      );
      for (const { dataset_id: datasetId, tag } of candidates) {
        if (filled() >= attempts) break;
        after = datasetId;
        budget--;
        run.scanned++;
        if (input.dryRun) {
          const resolved = await resolveRun(db, datasetId, tag, recipe, env, recipeInput);
          if (!resolved.ok) {
            skip(resolved.code);
            continue;
          }
          const sizing = signalSizing(recipe, recipeInput, resolved.storeSizes);
          if (sizing.kind === "unsized") {
            skip(INDEX_UNSIZED_WORD);
            continue;
          }
          const memory = await readRecipeMemory(db, recipe, recipeInput, resolved.storeSizes);
          if (memory.basis === "needs_runner") {
            skip("needs_runner_memory");
            continue;
          }
          run.wouldDispatch.push({
            dataset_id: datasetId,
            version: resolved.tag,
            ...(memory.memoryMb === undefined
              ? {}
              : { memory_mb: memory.memoryMb, memory_basis: memory.basis }),
          });
          continue;
        }
        const result = await dispatchPipelineJob(
          env,
          {
            recipe: recipe.name,
            datasetId,
            version: tag,
            executor: "runner",
            input: recipeInput,
            actor: input.actor,
            runnerQueue: true,
          },
          current,
        );
        // The dispatch boundary rechecks the cron switch before any claim.
        if (!result.ok && result.code === "runner_feed_off") return stop("run_failed");
        if (
          !result.ok &&
          (result.code === INDEX_UNSIZED_WORD || result.code === "needs_runner_memory")
        ) {
          skip(result.code);
          continue;
        }
        run.results.push(result);
        if (result.ok) run.dispatched++;
        else if (
          result.code === "registry_drift" ||
          result.code === "runners_disabled" ||
          stopsTheRun(result)
        )
          return stop(result.code);
      }
      if (candidates.length < take) break;
    }
    if (filled() >= run.room.live_left) return stop("live_cap");
    if (budget === 0 && filled() < attempts) return stop("scan_budget");
  } catch (err) {
    console.error(
      `[compute-pipeline-runner-queue] run_failed recipe=${recipe.name} dispatched=${run.dispatched} error=${err instanceof Error ? err.name : "unknown"}`,
    );
    return stop("run_failed");
  }
  return run;
}

/** Preview the runner queue from the same release and candidate path as live dispatch. */
export async function previewRunnerEligible(
  env: Bindings,
  recipe: string,
  limit: number,
): Promise<DryRunResult> {
  const { release } = await dispatchReleaseWithPolicy(env);
  const preview =
    release.kind === "refused"
      ? null
      : await dispatchRunnerEligible(env, { recipe, limit, dryRun: true }, release);
  if (preview?.stoppedBy === "invalid_spec" || preview?.stoppedBy === "recipe_unknown")
    return { ok: false, code: preview.stoppedBy };
  const blocked =
    release.kind === "refused"
      ? release.word
      : preview?.stoppedBy === "live_cap"
        ? null
        : preview?.stoppedBy;
  return {
    ok: true,
    recipe,
    executor: "runner",
    input: defaultInput("runner"),
    estimate_milli_per_job: 0,
    estimate_milli_total: 0,
    config: await pipelineDryRunConfig(env, release.kind, "runner"),
    ...(release.kind === "refused"
      ? {}
      : { recompute: release.kind === "fallback" ? "all" : release.recompute }),
    would_dispatch: preview?.wouldDispatch ?? [],
    unsized: preview?.skipped.index_unsized ?? 0,
    skipped: preview?.skipped ?? {},
    ...(preview?.room ? { room: preview.room } : {}),
    ...(blocked ? { blocked: { code: blocked, blocked_by: [] } } : {}),
  };
}

export const RUNNER_FEED_CRON = "10,40 * * * *";
export const RUNNER_FEED_SCAN_BUDGET = 16;
export const RUNNER_FEED_RECIPES = RECIPE_TRAITS.filter(
  (recipe) => recipe.autoDispatch && recipeRunsOn(recipe, "runner"),
);
export const RUNNER_FEED_CANDIDATE_PAGE_D1_QUERIES = 20;
export const RUNNER_FEED_CANDIDATE_D1_QUERIES = 24;
export const RUNNER_FEED_CANDIDATE_DISPATCH_SUBREQUESTS = 26;
export const RUNNER_FEED_CANDIDATE_INDEX_READS = 1;
export const RUNNER_FEED_CANDIDATE_GITHUB_READS = 30;
const STAMP_SYNC_MAX = 1 + SYNC_STAMPS_PER_CALL * 9;
// Each nonfinal page in a recipe spends at least one remaining dispatch plus the extra tries.
const CANDIDATE_PAGE_MAX =
  RUNNER_FEED_CANDIDATE_PAGE_D1_QUERIES *
  (Math.floor(RUNNER_FEED_SCAN_BUDGET / (1 + PIPELINE_RUN_EXTRA_TRIES)) +
    RUNNER_FEED_RECIPES.length);
const HEARTBEAT_MAX = 4;

export const RUNNER_FEED_TICK_WORST_CASE = {
  subrequests:
    STAMP_SYNC_MAX +
    90 +
    HEARTBEAT_MAX +
    8 * RUNNER_FEED_RECIPES.length +
    CANDIDATE_PAGE_MAX +
    RUNNER_FEED_SCAN_BUDGET *
      (RUNNER_FEED_CANDIDATE_DISPATCH_SUBREQUESTS +
        RUNNER_FEED_CANDIDATE_INDEX_READS +
        RUNNER_FEED_CANDIDATE_GITHUB_READS),
  d1Queries:
    STAMP_SYNC_MAX +
    52 +
    HEARTBEAT_MAX +
    6 * RUNNER_FEED_RECIPES.length +
    CANDIDATE_PAGE_MAX +
    RUNNER_FEED_SCAN_BUDGET * RUNNER_FEED_CANDIDATE_D1_QUERIES,
};

type RunnerFeedRecipeOutcome = {
  recipe: string;
  dispatched: number;
  stoppedBy: PipelineRefusal | "tick_cap" | null;
  skipped: RunnerEligibleRun["skipped"];
};

type RunnerFeedOutcome =
  | null
  | { outcome: "off" }
  | {
      outcome: "ok" | "policy_unreadable" | "run_failed";
      dispatched: number;
      recipes: RunnerFeedRecipeOutcome[];
      error?: string;
    };

/**
 * Give automatic recipes a turn on the runner queue every 30 minutes in exact production.
 *
 * COST (computed from call sites, before transient transport retries). This trigger gets its own invocation.
 * Both budgets allow 1 stamp-list read plus 50 open stamps at up to 9 calls each (5–9 on the finished paths).
 * Progress reconciliation adds up to 90 subrequests and 52 D1 queries: 10 ended and 10 pending runs,
 * including candidate refills and counting each batch once. Allow 4 ledger statements in both budgets.
 * Per recipe, release, policy, account, tuple and room checks cost up to 8 subrequests and 6 D1 queries.
 * Candidate selection costs up to 20 D1 reads per page request, hence 20 × (floor(16 / 11) + recipes).
 *
 * At most 10 jobs dispatch. Each page can include up to 10 extra tries. Across all recipes, 16 candidates
 * share a separate scan cap (all 16 may reach admission). Allow 26 subrequests before source checks and
 * 24 D1 queries per candidate, including the runner records replay. Source checks add one serving-index
 * read and up to 30 GitHub calls per candidate for the tag and, when commits differ, the bounded metadata
 * delta. See “Every Worker-dispatched run of the archive is handed its tag’s commit, or waits for it”
 * and “A serving index ahead of its tag by NEMAR’s own metadata is staged, as the tag’s”.
 * With the current single recipe, the terms total 1,505 subrequests and 937 D1 queries.
 */
export async function runComputeRunnerFeedCron(
  env: Bindings,
  feedRecipes: readonly RecipeTraits[] = RUNNER_FEED_RECIPES,
): Promise<RunnerFeedOutcome> {
  if (!isExactProduction(env)) return null;
  if (!computeRunnerFeedEnabled(env)) return { outcome: "off" };

  const recipes: RunnerFeedRecipeOutcome[] = [];
  const fullPools = new Set<ReturnType<typeof poolOfRecipe>>();
  let dispatched = 0;
  let scanBudget = RUNNER_FEED_SCAN_BUDGET;
  try {
    const sync = await syncPipelineStamps(env);
    let failed = sync.errored + sync.reconcile_errored > 0;
    for (const recipe of feedRecipes) {
      const pool = poolOfRecipe(recipe);
      const limit = COMPUTE_PIPELINE_RUN_PER_INVOCATION - dispatched;
      const stoppedBy = fullPools.has(pool)
        ? "live_cap"
        : limit === 0
          ? "tick_cap"
          : scanBudget === 0
            ? "scan_budget"
            : null;
      if (stoppedBy !== null) {
        recipes.push({ recipe: recipe.name, dispatched: 0, stoppedBy, skipped: {} });
        continue;
      }

      const run = await dispatchRunnerEligible(env, {
        recipe: recipe.name,
        limit,
        scanBudget,
        sync: false,
        actor: { kind: "cron" },
      });
      dispatched += run.dispatched;
      scanBudget -= run.scanned;
      if (run.stoppedBy === "live_cap" || run.stoppedBy === "over_concurrency") fullPools.add(pool);
      if (run.stoppedBy === "run_failed" || run.stoppedBy === "create_failed") failed = true;
      recipes.push({
        recipe: recipe.name,
        dispatched: run.dispatched,
        stoppedBy: run.stoppedBy,
        skipped: run.skipped,
      });
    }
    return { outcome: failed ? "run_failed" : "ok", dispatched, recipes };
  } catch (err) {
    return {
      outcome: err instanceof ComputePolicyUnreadable ? "policy_unreadable" : "run_failed",
      error: err instanceof Error ? err.name : "unknown",
      dispatched,
      recipes,
    };
  }
}
