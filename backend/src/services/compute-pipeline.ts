/**
 * NEMAR's own pipeline dispatch (epic #2005 phase A6, #2011; ADR 0118; design section 10): run a
 * processing recipe over one version of one public EEG dataset through the compute gateway, leave one
 * stamp per dataset version, recipe, recipe version, engine and input so the queue knows what is current,
 * and read the stamps back to their end.
 *
 *   `dispatchPipelineJob`   claim the stamp, resolve the recipe into a complete job, make the job and
 *                           its hold (`createJob`), link the stamp, and submit (`submitComputeJob`)
 *   `syncPipelineStamps`    move `dispatched` stamps to `succeeded` or `failed` from their job's end
 *   `listPipelineStamps`    a page of stamps, filtered, after a sync
 *   `pipelineCandidates`    the eligible datasets a recipe has not been run over at their newest version
 *   `dispatchEligible`      a run over the next `limit` of them, each through `dispatchPipelineJob`
 *   `pipelineDryRun`        what a run would dispatch, the estimated SU, and what blocks the rest; reads only
 *
 * THE RULES, each one deliberate:
 *  - THE WORKER SUPPLIES THE FACTS, NEVER THE REQUEST. The dataset row (eligibility, ADR 0065: the
 *    stored `anonymous` column and nothing a caller says), the version row, the service account, the
 *    pool and the runtime image all come from the Worker's own tables and configuration. A request names
 *    a recipe, a dataset and optionally a version; it names nothing else.
 *  - THE RECIPE IS RESOLVED BEFORE `createJob` (the phase's amendment of 2026-11-04). The job is made
 *    from a complete specification: the recipe's name beside the runtime (`image`), NEMAR's own runtime
 *    image (`COMPUTE_RUNTIME_IMAGE`, a digest-pinned reference), the command, and the arguments with
 *    the image digest. So `spec.json`, `spec_digest` and `launch_spec_digest` describe what actually
 *    ran, and no recipe job ever exists in a form the launch-specification builder would refuse. The
 *    recipe is never run with an image other than the one its `--image-digest` names: the digest is
 *    taken from the same reference the job's `image` is, and the Worker compares it with the
 *    launcher's provenance before it accepts a result (`verifyResults`).
 *  - THE STAMP IS CLAIMED FIRST. A `dispatched` row for the tuple is inserted before anything else is
 *    written, and a partial unique index refuses a second live or succeeded row for one tuple, so two
 *    runs racing for a tuple produce one stamp and one job. The tuple names the INPUT the run reads
 *    (`bids` or `zarr`, plan D12): a recipe's two inputs are two tuples, so a BIDS run and a Zarr run of
 *    one dataset version coexist. A refused hold ends the stamp `refused` with the ledger's word; nothing
 *    else is left (the job's creation is atomic with its hold).
 *  - ONE KEY FOR ONE ATTEMPT. The job's idempotency key is made from the tuple and the attempt number,
 *    so a crash between the job's creation and the stamp's link is found again by the key: the sync
 *    links the job instead of failing the stamp.
 *  - THE STAMP SAYS WHAT RAN. It is claimed with the recipe table's version and engine and, when the
 *    job succeeds, rewritten from the recipe's own dataset record (`readRecipeRecord`), which also gives it
 *    what the run READ: the reader, the Zarr engine and the input digest of a Zarr run, the source commit
 *    of a BIDS run (`stampInputFields`; a value that does not fit its column is never stored). A record
 *    that is missing, unreadable, or names another recipe ends the stamp `failed`; the job is untouched. A
 *    record that names another input than the stamp claimed ends the stamp `failed` with `tuple_mismatch`, which
 *    holds the claimed tuple (a stamp that says what ran never says "read zarr" of a run that read another input).
 *  - NOTHING TO PROCESS IS AN OUTCOME (#2065; ADR 0118, amendment of 2026-12-02). A failed job whose launcher
 *    said `runtime_error` / `entry_failed` and whose trusted `result.json` names an entry exit the recipe
 *    declares terminal (`terminalEntryExits`) ends its stamp `failed` with `nothing_to_process`: that tuple is
 *    not a candidate again (as a succeeded one is not), and the word never counts toward the cooldown or the
 *    cap, charged or not. A recipe-version bump is a new tuple and reopens it.
 *  - NOTHING HERE TOUCHES GITHUB OR MAIL. A run reaches D1, the compute buckets and Tapis, all through
 *    the gateway's own services.
 */

import {
  type ComputeRecipe,
  INPUT_DIGEST_SCHEME_V3,
  NOTHING_TO_PROCESS_WORD,
  RECIPE_TRAITS,
  type RecipeExecutor,
  type RecipeInput,
  type RecipeRecord,
  type RecipeTraits,
  type ZarrCommitAttestation,
  defaultInput,
  findRecipe,
  isNothingToProcess,
  placeholderRefusal,
  readRecipeRecord,
  recipeArguments,
  recipeCommand,
  recipeKeysServingIndex,
  recipeRequiredOutputs,
  recipeRunsInput,
  recipeRunsOn,
  recipeServingIndexArguments,
  recipeServingIndexAttestationArguments,
  recipeSignalBytes,
  recipeSourceCommitArguments,
  recipeTraits,
  recipeZarrArguments,
  recipeZarrBase,
  stampInputFields,
} from "../../../shared/compute-recipes.js";
import {
  PLATFORM_FAILURE_CODES,
  RUNNER_STOPPING_DETAIL,
  launcherDetailAttribution,
} from "../../../shared/compute-state.js";
import {
  COMPUTE_PIPELINE_RUN_PER_INVOCATION,
  type ComputePipelineLimitedBy,
} from "../../../shared/contract/compute-admin.js";
import { SERVING_INDEX_CONTAINER_PATH } from "../../../shared/contract/compute-launch.js";
import {
  PIPELINE_INTERRUPTION_WORDS,
  PLATFORM_FAILURE_WORD,
  RUNNER_INTERRUPTED_WORD,
} from "../../../shared/contract/compute-stamp.js";
import {
  COMPUTE_DATA_TAG_MAX,
  type ComputePolicy,
  type ComputePool,
  JobSpecSchema,
  PARTITIONS,
  PIPELINES_TAPIS_OWNER,
  type PartitionName,
  type PipelineRecompute,
  type ServingIndexAbsentReason,
  dataTagForVersion,
  estimateSuMilli,
  runnersPolicyOf,
} from "../../../shared/contract/compute.js";
import { isPrivate } from "../../../shared/contract/derivative-public-view.js";
import type { ReleaseManifest } from "../../../shared/contract/pipeline-release.js";
import type { Bindings } from "../types/bindings.js";
import {
  FLOOR_MEMORY_MAX_MB,
  type FloorStoreSize,
  recipeMemory,
  sizesRecipeMemory,
} from "./compute-floor-memory.js";
import { readInputStores } from "./compute-input-stores.js";
import {
  ComputeJobError,
  type ComputeJobRow,
  type CreateJobRefusal,
  JOB_BY_KEY_SQL,
  PIPELINE_LIVE_JOBS_SQL,
  RUNNER_LIVE_JOBS_SQL,
  createJob,
} from "./compute-jobs.js";
import {
  type SubmitOutcome,
  submitComputeJob,
  tapisSubmitConfigured,
} from "./compute-lifecycle.js";
import {
  NEWEST_VERSION_SQL,
  PIPELINE_ELIGIBLE_SQL,
  PIPELINE_ELIGIBLE_SQL_NONPROD,
  PIPELINE_ROW_COLUMNS,
  type PipelineRow,
  type PipelineTermId,
  type PipelineVersion,
  VERSIONS_OF_SQL,
  VERSION_TAG_SQL,
  failedPipelineTerms,
  isPipelineEligible,
  loadPipelineRow,
  pickVersion,
  pipelineTermsFor,
} from "./compute-pipeline-eligibility.js";
import { reconcilePipelineProgress } from "./compute-pipeline-progress.js";
import { getPolicy } from "./compute-policy.js";
import {
  headStoreObject,
  jobOutputRef,
  readJobProduct,
  readStoreObject,
} from "./compute-product-location.js";
import { sha256Hex } from "./compute-records.js";
import { largestLiveRunnerMemoryMb } from "./compute-runners.js";
import { readRuntimeImage } from "./compute-runtime-image.js";
import {
  computeEnabled,
  computeRunnerFeedEnabled,
  computeRunnersEnabled,
} from "./compute-switches.js";
import { tenantFacts, tenantRoom } from "./compute-tenant.js";
import { isNonProductionEnv } from "./environment.js";
import {
  type CurrentRelease,
  dispatchImage,
  dispatchReleaseWithPolicy,
  effectiveRecipe,
  runRecipe,
  runTerminalExits,
} from "./pipeline-release-resolve.js";
import {
  SERVING_INDEX_DEFER_MINUTES,
  type StagedServingIndex,
  ZARR_COPY_SQL,
  isServingIndexFault,
  stageServingIndex,
} from "./serving-index-staging.js";
import type { StorageLocationRow } from "./storage-root.js";
import {
  type VersionTagCommitReason,
  checkZarrSource,
  versionTagCommit,
} from "./zarr-source-check.js";

// --- Words ------------------------------------------------------------------------------------------

/** The username of the service account NEMAR's own jobs are made for: the same literal as the Tapis owner. */
export const PIPELINES_ACCOUNT_USERNAME = PIPELINES_TAPIS_OWNER;

/**
 * The most entries one dataset's manifest may hold for a launcher to stage it: the data plane's own
 * bound (`MAX_MANIFEST_JSON_ENTRIES` of routes/data.ts, which a test holds this to).
 */
export const PIPELINE_MANIFEST_MAX_ENTRIES = 38_000;

/** A stamp whose claim was never followed by a job is failed after this many minutes. */
export const STAMP_NO_JOB_MINUTES = 30;

/**
 * INITIAL values (the issue states none; the owner adjusts them with the pilot). A tuple whose stamp
 * failed is not a candidate of the queue for this many days, and not at all once it has failed this
 * many times, so a head of failing datasets cannot take every slot of every run.
 */
export const RETRY_COOLDOWN_DAYS = 7;
export const MAX_FAILED_ATTEMPTS = 3;

/**
 * Trade a short retry delay for a chance to ride out a host stop, then hold a repeatedly interrupted
 * tuple so a persistent platform fault cannot keep taking queue slots.
 */
export const PIPELINE_INTERRUPTION_BACKOFF_MINUTES = 60;
export const PIPELINE_INTERRUPTION_HOLD = 5;

/**
 * A job may have consumed units before its results or Tapis record were lost. The gateway ledger
 * decision of 2026-11-06 keeps these words subject to the dataset cooldown and cap.
 */
export const CONSUMED_FAILURE_WORDS: readonly string[] = [
  "result_upload_failed",
  "result_verification_failed",
  "tapis_record_lost",
];

/**
 * Words exempt by themselves. Submitter launcher codes, `job_failed` and recipe output faults
 * still count. The linked job's charge can also make a failure count (see COUNTS_AS_FAILURE_SQL).
 */
export const NON_DATASET_FAILURE_WORDS: readonly string[] = [
  ...PLATFORM_FAILURE_CODES.filter((w) => !CONSUMED_FAILURE_WORDS.includes(w)),
  ...PIPELINE_INTERRUPTION_WORDS,
  "job_cancelled",
  "no_job",
  "job_missing",
  "create_failed",
  "recipe_unknown",
  "tuple_mismatch",
  "tuple_already_stamped",
  "tuple_attempt_taken",
  // GitHub or the serving index could not be read: nothing was learned of the dataset (it is a pre-claim
  // refusal and writes no stamp today; the word is listed so that a path that did would not count it).
  "zarr_source_unverifiable",
  "image_missing",
  "image_unverified",
];

/** The list as SQL: fixed words of this tree, never a caller's. */
const NON_DATASET_FAILURE_SQL = NON_DATASET_FAILURE_WORDS.map((w) => `'${w}'`).join(", ");
/**
 * A failed stamp counts when its word is the dataset's or its linked job failed after a charge.
 * A runner stop is exempt (runner jobs settle at zero), and `nothing_to_process` is an outcome.
 * `x` is the stamp alias.
 */
export const COUNTS_AS_FAILURE_SQL = (x: string): string =>
  `(${x}.refusal_code IS NOT '${NOTHING_TO_PROCESS_WORD}'
    AND (${x}.refusal_code NOT IN (${NON_DATASET_FAILURE_SQL})
      OR (${x}.refusal_code IS NOT '${RUNNER_INTERRUPTED_WORD}'
        AND EXISTS (SELECT 1 FROM compute_jobs cj
                    WHERE cj.id = ${x}.job_id AND cj.state = 'failed' AND cj.charged_milli > 0))))`;

/** Stamps one sync examines at most. */
export const SYNC_STAMPS_PER_CALL = 50;

/** The words a dispatch refuses with, before or after the claim. The first group is `COMPUTE_REFUSAL_CODES`. */
export type PipelineRefusal =
  | "compute_disabled"
  | "recipe_unknown"
  | "dataset_not_eligible"
  | "pipelines_account_missing"
  | "live_attempt_exists"
  | "runtime_unavailable"
  | "release_unavailable"
  | "recompute_none"
  | "release_not_candidate"
  | "release_unknown"
  | "release_flavor"
  | "release_revoked"
  | "release_tuple_shared"
  | "recipe_not_in_release"
  | "version_not_found"
  | "version_untagged"
  | "too_many_files"
  | "zarr_version_not_newest"
  | "zarr_copy_not_ready"
  | "zarr_source_mismatch"
  | "zarr_source_unverifiable"
  | "serving_index_deferred"
  | "source_commit_deferred"
  | "version_tag_absent"
  | "recipe_not_automatic"
  | "recipe_placeholder"
  | "runners_disabled"
  | "no_runner"
  | "live_cap"
  | "scan_budget"
  | "tapis_unconfigured"
  | "registry_drift"
  | "daily_cap_reached"
  | "run_failed"
  | "create_failed"
  | "index_unsized"
  | "needs_runner_memory"
  // A pipeline job asks for no compute access (a service account, a platform pool).
  | Exclude<CreateJobRefusal, "no_compute_access">;

/** What the cron or an administrator is acting as. A cron may dispatch only an automatic recipe. */
export type PipelineActor = { kind: "admin"; userId: number } | { kind: "cron" };

export interface DispatchInput {
  recipe: string;
  datasetId: string;
  /** Any spelling the data plane takes (`1.0.2`, `v1.0.2`, `latest`); the newest version when absent. */
  version?: string;
  actor: PipelineActor;
  /**
   * Who runs the job (ADR 0121): `tapis` when absent. A recipe lists the executors it may be dispatched to
   * (`invalid_spec` for one it does not), and `runner` needs the runners switch (`runners_disabled`). A runner
   * job is made with no hold and no ledger entry, is never submitted, and waits for a runner to pull it.
   */
  executor?: RecipeExecutor;
  /**
   * What the run reads (plan D12): `bids` or `zarr`, the executor's default when absent (`defaultInput`:
   * `bids` for Tapis, `zarr` for a runner). An input the recipe does not list, or one the executor does not
   * run, is `invalid_spec` naming `input`, refused before anything is claimed.
   */
  input?: RecipeInput;
  /**
   * An administrator's rerun (ADR 0118, amendment of 2026-11-30): the claim passes a tuple whose newest stamps
   * are finished (`succeeded` or `failed`), and is still refused `live_attempt_exists` while one is `dispatched`.
   * The stamp records it in `rerun_of` and its attempt number. The cron never sets it: a cron dispatch that does
   * is `invalid_spec` naming `rerun`, before anything is read.
   */
  rerun?: boolean;
  /** One administrator-selected dataset under the owner-bound canary candidate. */
  releaseDigest?: string;
  /** Skip unsized indexes and avoid duplicate memory refusals when dispatching from the runner queue. */
  runnerQueue?: true;
}

export type DispatchResult =
  | {
      ok: true;
      stampId: number;
      jobId: string;
      datasetId: string;
      version: string;
      recipe: string;
      attempt: number;
      /** A rerun: the id of the succeeded stamp it follows; null for an ordinary claim. */
      rerunOf: number | null;
      /**
       * What the immediate submit said; a job that waits is submitted by the 30-minute tick. A runner job is
       * never submitted: `waiting_for_runner` says it waits to be pulled.
       */
      submit: SubmitOutcome | "waiting_for_runner" | "records_not_written";
      /**
       * A runner job only: whether its records (`spec.json`, `identity.json`) landed. False after a store
       * failure that a second try did not mend, and then `submit` says `records_not_written`: nothing here
       * repairs the records (a runner job is not submitted by the tick), so the claim must (DM-07).
       */
      recordsWritten?: boolean;
    }
  | {
      ok: false;
      code: PipelineRefusal;
      datasetId: string;
      version?: string;
      /** The terms of the eligibility predicate the dataset fails, for `dataset_not_eligible`. */
      blockedBy?: PipelineTermId[];
      /** The stamp the refusal ended, when one had been claimed. */
      stampId?: number;
      /** For `needs_runner_memory`, the MiB needed to run the largest recording at width one. */
      memoryMb?: number;
      /** The field of the specification that was invalid, for `invalid_spec`. */
      field?: string;
      /**
       * For a Zarr source refusal: one of `ZARR_SOURCE_REASONS`, a fixed word that says what was not shown; for
       * `serving_index_deferred` and `source_commit_deferred`, the fault's word.
       */
      reason?: string;
      /** `serving_index_deferred` only: when the run goes ahead without the index (ISO 8601, UTC). */
      runsWithoutIndexAfter?: string;
    };

// --- Rows -------------------------------------------------------------------------------------------

export interface StampRow {
  id: number;
  dataset_id: string;
  version: string;
  recipe: string;
  recipe_version: string;
  engine: string;
  /** What the run reads: the fifth word of the tuple's claim, `bids` for every stamp made before inputs existed. */
  input: RecipeInput;
  attempt: number;
  state: "dispatched" | "succeeded" | "failed" | "refused";
  job_id: string | null;
  refusal_code: string | null;
  /** A succeeded Zarr stamp: the reader that decoded the stores, from the recipe's record; null otherwise. */
  reader: string | null;
  /** A succeeded Zarr stamp: the Zarr engine version of the serving index the run read; null otherwise. */
  input_engine: string | null;
  /** A succeeded stamp: `sha256:` and what a Zarr run read, or `git:` and the commit a BIDS run read; null otherwise. */
  input_digest: string | null;
  /**
   * An administrator's rerun (migration 0169): the id of the newest succeeded stamp of the tuple when it was
   * claimed, and 0 for every ordinary claim. Part of the live index's key, so a rerun is not refused by the
   * success it follows, and an ordinary claim still is.
   */
  rerun_of: number;
  created_at: string;
  updated_at: string;
}

export const STAMP_COLUMNS = `id, dataset_id, version, recipe, recipe_version, engine, input, attempt,
  state, job_id, refusal_code, reader, input_engine, input_digest, rerun_of, created_at, updated_at`;

/**
 * Claim a tuple: `?1` dataset, `?2` version tag, `?3` recipe, `?4` recipe version, `?5` engine, `?6` input.
 * The attempt number is read INSIDE the statement, over the same tuple and input, so it is atomic with the
 * insert; a live or succeeded stamp for the tuple and input makes the insert fail on the partial unique index.
 */
export const CLAIM_STAMP_SQL = `INSERT INTO compute_pipeline_stamps
  (dataset_id, version, recipe, recipe_version, engine, input, attempt, state)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6,
         COALESCE((SELECT MAX(s.attempt) FROM compute_pipeline_stamps s
                    WHERE s.dataset_id = ?1 AND s.version = ?2 AND s.recipe = ?3
                      AND s.recipe_version = ?4 AND s.engine = ?5 AND s.input = ?6), 0) + 1,
         'dispatched'`;

// The runner queue rechecks memory on every run. Once the first memory refusal is recorded,
// further refusals for the same tuple skip only the stamp write.
const CLAIM_RUNNER_MEMORY_REFUSAL_SQL = `${CLAIM_STAMP_SQL}
 WHERE NOT EXISTS (
   SELECT 1 FROM compute_pipeline_stamps s
    WHERE s.dataset_id = ?1 AND s.version = ?2 AND s.recipe = ?3
      AND s.recipe_version = ?4 AND s.engine = ?5 AND s.input = ?6
      AND s.state = 'refused' AND s.refusal_code = 'needs_runner_memory')`;

/**
 * Claim a tuple for an administrator's RERUN (ADR 0118, amendment of 2026-11-30), with the binds of
 * {@link CLAIM_STAMP_SQL}. `rerun_of` is the id of the tuple's newest succeeded stamp, read inside the statement
 * (0 when there is none, and then this is an ordinary claim). A live stamp of the tuple holds the same key (it was
 * claimed when that stamp was the newest success), so the insert still fails on the live index while a run is in
 * flight; a finished one no longer refuses it.
 */
export const RERUN_CLAIM_STAMP_SQL = `INSERT INTO compute_pipeline_stamps
  (dataset_id, version, recipe, recipe_version, engine, input, attempt, state, rerun_of)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6,
         COALESCE((SELECT MAX(s.attempt) FROM compute_pipeline_stamps s
                    WHERE s.dataset_id = ?1 AND s.version = ?2 AND s.recipe = ?3
                      AND s.recipe_version = ?4 AND s.engine = ?5 AND s.input = ?6), 0) + 1,
         'dispatched',
         COALESCE((SELECT MAX(s.id) FROM compute_pipeline_stamps s
                    WHERE s.dataset_id = ?1 AND s.version = ?2 AND s.recipe = ?3
                      AND s.recipe_version = ?4 AND s.engine = ?5 AND s.input = ?6
                      AND s.state = 'succeeded'), 0)`;

/** A stamp's `rerun_of` as the answers show it: the stamp a rerun follows, or null for an ordinary run (0). */
export const rerunOfView = (rerunOf: number): number | null => (rerunOf === 0 ? null : rerunOf);

/** The claim statement of a dispatch: the rerun's only when an administrator asked for one. */
const claimSql = (rerun: boolean): string => (rerun ? RERUN_CLAIM_STAMP_SQL : CLAIM_STAMP_SQL);

const STAMP_BY_ID_SQL = `SELECT ${STAMP_COLUMNS} FROM compute_pipeline_stamps WHERE id = ?1`;

/**
 * Keep a signal recipe's bytes on the stamp it claimed (`?1` the stamp, `?2` the bytes; migration 0201): only while
 * the stamp is open and has no job yet, so the job never exists, and is never claimable, without its bound.
 * `updated_at` is not touched (the open-stamp queues are ordered by it).
 */
export const STAMP_SIGNAL_BYTES_SQL = `UPDATE compute_pipeline_stamps SET signal_bytes = ?2
 WHERE id = ?1 AND state = 'dispatched' AND job_id IS NULL`;

/** The word of a signal recipe's run whose serving index does not size every EEG store (card SIG1c). */
export const INDEX_UNSIZED_WORD = "index_unsized";

/**
 * What a run of `recipe` over `input` keeps for its signals (ADR 0176 decision 11): `none` for a recipe that writes
 * none or another input, `sized` with the bytes, or `unsized` when the index does not size every store, which no
 * run goes ahead with. The dispatch and the dry run read this one decision.
 */
export function signalSizing(
  recipe: ComputeRecipe,
  input: RecipeInput,
  storeSizes: readonly FloorStoreSize[] | null,
): { kind: "none" } | { kind: "sized"; bytes: number } | { kind: "unsized" } {
  const writes = recipeWritesSignals(recipe);
  if (!writes || input !== "zarr") return { kind: "none" };
  const bytes = recipeSignalBytes(recipe, input, storeSizes, writes);
  return bytes === null ? { kind: "unsized" } : { kind: "sized", bytes };
}

/**
 * Whether a recipe writes derivative signals: its entry's `signals`, or in a test also a name in the global
 * `NEMAR_SIGNAL_RECIPES` (the `NEMAR_CHECKSUM_RUNNER_VERSION` pattern: a deployed Worker cannot set a global). No
 * entry declares signals before nemar-floor `1.0.0-b6` (card B6), and a test must still drive that path.
 */
export function recipeWritesSignals(recipe: Pick<ComputeRecipe, "name" | "signals">): boolean {
  const extra = (globalThis as { NEMAR_SIGNAL_RECIPES?: unknown }).NEMAR_SIGNAL_RECIPES;
  return recipe.signals === true || (Array.isArray(extra) && extra.includes(recipe.name));
}

/** Link the job a claimed stamp made: only while the stamp is still open and has none. */
export const LINK_STAMP_SQL = `UPDATE compute_pipeline_stamps
   SET job_id = ?2, updated_at = datetime('now')
 WHERE id = ?1 AND state = 'dispatched' AND job_id IS NULL`;

/** End an open stamp `failed` or `refused` with a fixed word. `?2` the state, `?3` the word. */
export const END_STAMP_SQL = `UPDATE compute_pipeline_stamps
   SET state = ?2, refusal_code = ?3, updated_at = datetime('now')
 WHERE id = ?1 AND state = 'dispatched'`;

/**
 * End an open stamp `succeeded` with the recipe's own version and engine, and what the run read: `?2`
 * version, `?3` engine, `?4` reader, `?5` Zarr engine version, `?6` input digest (each of the last three NULL
 * or in the shape of its column: `stampInputFields` made it so). The stamp's `input` is the claim's and is
 * never rewritten. May meet the partial unique index, which the caller handles.
 *
 * A rerun stamp keeps its `rerun_of` while its record names the tuple it claimed. When the record names another
 * version or engine, `rerun_of` becomes 0, so the rewritten rerun meets the live index exactly as a rewritten
 * ordinary stamp does: it becomes that tuple's success, or ends `tuple_already_stamped` when the tuple already holds
 * a live or succeeded stamp. Nothing is recomputed against the other tuple, so no rerun key of it can be taken.
 */
export const SUCCEED_STAMP_SQL = `UPDATE compute_pipeline_stamps
   SET state = 'succeeded', recipe_version = ?2, engine = ?3, refusal_code = NULL,
       reader = ?4, input_engine = ?5, input_digest = ?6,
       rerun_of = CASE WHEN recipe_version = ?2 AND engine = ?3 THEN rerun_of ELSE 0 END,
       updated_at = datetime('now')
 WHERE id = ?1 AND state = 'dispatched' AND job_id IS NOT NULL`;

const looksUnique = (err: unknown) => /UNIQUE constraint failed/i.test(String(err));

/** The stamp of an id. */
export async function getStamp(db: D1Database, id: number): Promise<StampRow | null> {
  return db.prepare(STAMP_BY_ID_SQL).bind(id).first<StampRow>();
}

/**
 * The one key of an attempt: `pl:` and 40 hex digits of the SHA-256 of the tuple, the input and the attempt.
 * A pure function of the stamp, so the sync can find a job whose creation committed and whose link did not.
 * The input is part of the text for every input but `bids`: a `bids` stamp's key is what it was before
 * stamps had an input (a stamp claimed then still finds its job), and a `zarr` stamp of the same dataset,
 * version, recipe, recipe version, engine and attempt number gets a key of its own (the attempt numbers of
 * two inputs both start at 1).
 */
export async function pipelineKey(
  stamp: Pick<
    StampRow,
    "dataset_id" | "version" | "recipe" | "recipe_version" | "engine" | "input" | "attempt"
  >,
): Promise<string> {
  const text = [
    stamp.dataset_id,
    stamp.version,
    stamp.recipe,
    stamp.recipe_version,
    stamp.engine,
    ...(stamp.input === "bids" ? [] : [stamp.input]),
    String(stamp.attempt),
  ].join("|");
  return `pl:${(await sha256Hex(new TextEncoder().encode(text))).slice(0, 40)}`;
}

/** The service account jobs are made for, or null: approved, not deleted, and explicitly a service. */
export const PIPELINES_ACCOUNT_SQL = `SELECT id FROM users
  WHERE username = ?1 AND account_kind = 'service' AND status = 'approved' AND deleted_at IS NULL`;

export async function pipelinesAccountId(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare(PIPELINES_ACCOUNT_SQL)
    .bind(PIPELINES_ACCOUNT_USERNAME)
    .first<{ id: number }>();
  return row?.id ?? null;
}

// --- The job a recipe is ----------------------------------------------------------------------------

/**
 * The origin a Zarr recipe job reads in this environment (portable compute, plan S1 and D12): outside
 * production the Worker's own `ZARR_HOSTNAME` (a staging fixture is read from the staging copy), and in
 * production, for an unset or misspelled `ENVIRONMENT`, and for a host name that is not a bare lower-case
 * one, the production host. The classification is `isNonProductionEnv`'s, the one the eligibility predicate
 * uses.
 */
export function pipelineZarrBase(env: Pick<Bindings, "ENVIRONMENT" | "ZARR_HOSTNAME">): string {
  return recipeZarrBase({
    nonProduction: isNonProductionEnv(env),
    zarrHostname: env.ZARR_HOSTNAME,
  });
}

/** The partition of a recipe, as the type `JobSpecSchema` takes. */
const partitionOf = (recipe: ComputeRecipe) => recipe.partition as PartitionName;

/**
 * The complete job specification of a recipe over a dataset version, with NEMAR's runtime image: the
 * recipe's name beside an `image` runtime, the command and the arguments that carry the image digest.
 * Parsed with the strict schema, so a registry entry that is not a valid job is a programming error that
 * a test also catches.
 *
 * A `zarr` run stages no dataset (`datasets: []`): its command names the input (`nemar-recipe run <name> --input
 * zarr`, `recipeCommand`; a BIDS run's command is what it always was) and its arguments carry the commit
 * attestation that `resolveRun` verified (`zarrSource`: the serving index's commit, the tag's commit, how they
 * are equivalent and the paths between them) and the one origin it may read, which is the ENVIRONMENT's own
 * Zarr host ({@link pipelineZarrBase}, from `env`, never from a request or a dataset row). A `zarr` run with
 * no verified attestation is a programming error here, never a job, and so is an input the recipe does not
 * list.
 *
 * A `bids` run is handed the commit of its version's tag (`sourceCommit`, `--source-commit`, ADR 0143), which its
 * record states as the `git:` input digest its derivative is keyed by: alone when no serving index was staged, and
 * with a staged index as the index's own arguments end (ADR 0141). An index admitted ahead of the tag (ADR 0144)
 * changes none of that: the run is still the tag's, and the arguments then attest the index's own commit and every
 * changed path (`--serving-index-commit`, `--serving-index-delta-path`), which the record keeps as provenance. A `bids`
 * run with no commit, or an admitted index that names another tag commit than the one handed, or one whose index
 * commit is the tag's, is a programming error here.
 */
export function recipeJobSpec(
  recipe: RecipeTraits,
  input: {
    datasetId: string;
    tag: string;
    /** What the job reads; one the recipe lists (the stamp's claimed input, the dispatch's, or the default). */
    input: RecipeInput;
    image: { ref: string; digest: string };
    /** Required for a `zarr` input, never read for a `bids` one. */
    zarrSource?: ZarrCommitAttestation | null;
    /** The grant decided at dispatch or stored on a replayed job. Null records an omitted limit. */
    memoryMb?: number | null;
    /** The commit of the version's tag (`versionTagCommit`): required for a `bids` input, never read for a `zarr` one. */
    sourceCommit?: string;
    /** The Worker's bindings the Zarr origin is read from; only a `zarr` input reads them. */
    env: Pick<Bindings, "ENVIRONMENT" | "ZARR_HOSTNAME">;
    /**
     * What `stageServingIndex` staged (ADR 0141). Required for a recipe that keys the serving index on this
     * input (`recipeKeysServingIndex`), never read for any other.
     */
    servingIndex?: StagedServingIndex;
  },
) {
  if (!recipe.inputs.includes(input.input)) {
    throw new RangeError("the recipe does not read that input");
  }
  const zarr = input.input === "zarr";
  const keysIndex = recipeKeysServingIndex(recipe, input.input);
  if (keysIndex && input.servingIndex === undefined) {
    throw new RangeError("a recipe that keys the serving index needs what was staged");
  }
  const staged = keysIndex ? (input.servingIndex as StagedServingIndex) : null;
  if (!zarr && input.sourceCommit === undefined) {
    throw new RangeError("a run of the archive is handed the commit of its version's tag");
  }
  const ahead = staged?.staged === true ? staged.ahead : undefined;
  const { memoryMb = recipe.memoryMb } = input;
  if (ahead !== undefined) {
    // The admission was decided against the commit the run is handed, and names a commit ahead of it.
    if (ahead.tagCommit !== input.sourceCommit) {
      throw new RangeError(
        "an admitted index was compared with another tag commit than the one handed",
      );
    }
    if (ahead.indexCommit === ahead.tagCommit) {
      throw new RangeError("an index ahead of its tag names another commit than the tag's");
    }
  }
  return JobSpecSchema.parse({
    name: `${recipe.name} ${input.datasetId} ${input.tag}`.slice(0, 80),
    runtime: "image",
    image: input.image.ref,
    recipe: recipe.name,
    command: recipeCommand(recipe, input.input),
    args: zarr
      ? recipeZarrArguments({
          datasetId: input.datasetId,
          tag: input.tag,
          attestation: input.zarrSource as ZarrCommitAttestation,
          imageDigest: input.image.digest,
          zarrBase: pipelineZarrBase(input.env),
        })
      : [
          ...recipeArguments({
            datasetId: input.datasetId,
            tag: input.tag,
            imageDigest: input.image.digest,
          }),
          // The tag's commit, always (ADR 0143): after the staged index's file when one was staged (ADR 0141), and
          // alone otherwise. An index admitted ahead of the tag is still handed with the TAG's commit (ADR 0144).
          ...(staged?.staged === true
            ? recipeServingIndexArguments({
                path: SERVING_INDEX_CONTAINER_PATH,
                sourceCommit: input.sourceCommit as string,
              })
            : recipeSourceCommitArguments(input.sourceCommit as string)),
          // An index admitted ahead of the tag (ADR 0144): the commit it was built from and every changed path, so
          // the recipe uses its rows for the tag's commit (nemarOrg/nemar-process#108).
          ...(ahead === undefined
            ? []
            : recipeServingIndexAttestationArguments({
                tagCommit: ahead.tagCommit,
                indexCommit: ahead.indexCommit,
                deltaPaths: ahead.deltaPaths,
              })),
        ],
    ...(staged === null
      ? {}
      : {
          serving_index: staged.staged
            ? {
                sha256: staged.sha256,
                size: staged.size,
                ...(staged.ahead === undefined
                  ? {}
                  : {
                      ahead_of_tag: {
                        tag_commit: staged.ahead.tagCommit,
                        index_commit: staged.ahead.indexCommit,
                        changed_path_count: staged.ahead.deltaPaths.length,
                      },
                    }),
              }
            : { reason: staged.reason },
        }),
    datasets: zarr ? [] : [{ id: input.datasetId, version: input.tag }],
    partition: recipe.partition,
    nodes: recipe.nodes,
    cores: recipe.cores,
    ...(memoryMb === undefined || memoryMb === null ? {} : { memory_mb: memoryMb }),
    gpus: recipe.gpus,
    minutes: recipe.minutes,
  });
}

/** Read the live limit for the grant in “A floor runner job's memory is sized from its own dataset”. */
export async function readRecipeMemory(
  db: D1Database,
  recipe: ComputeRecipe,
  input: RecipeInput,
  storeSizes: readonly FloorStoreSize[] | null,
) {
  const runnerMaxMb = sizesRecipeMemory(recipe, input)
    ? ((await largestLiveRunnerMemoryMb(db, poolOfRecipe(recipe))) ?? FLOOR_MEMORY_MAX_MB)
    : undefined;
  return { ...recipeMemory(recipe, input, storeSizes, runnerMaxMb), runnerMaxMb };
}

/** What one job of a recipe is held for, in milli-SU: the hold `createJob` takes. */
export function recipeEstimateMilli(recipe: ComputeRecipe): number {
  return estimateSuMilli({
    partition: partitionOf(recipe),
    nodes: recipe.nodes,
    cores: recipe.cores,
    memory_mb: recipe.memoryMb,
    gpus: recipe.gpus,
    minutes: recipe.minutes,
  });
}

// --- What a run needs of the dataset ------------------------------------------------------------------

export type ResolvedRun =
  | {
      ok: true;
      tag: string;
      /** The dataset's row as loaded, for a later read of its objects. */
      dataset: StorageLocationRow;
      /**
       * For a recipe that reads the Zarr serving copy: the verified commit attestation of the tagged version
       * (`checkZarrSource`: the serving index's commit S, the tag's commit T, `exact` or `metadata_only`, the
       * paths between them); null for a `bids` recipe.
       */
      zarrSource: ZarrCommitAttestation | null;
      /**
       * From the same index read: the stores a floor run would run, by size (`checkZarrSource`'s `storeSizes`);
       * null for a `bids` recipe and for an index that lists no stores.
       */
      storeSizes: FloorStoreSize[] | null;
    }
  | {
      ok: false;
      code:
        | "dataset_not_eligible"
        | "version_not_found"
        | "version_untagged"
        | "too_many_files"
        | "zarr_version_not_newest"
        | "zarr_copy_not_ready"
        | "zarr_source_mismatch"
        | "zarr_source_unverifiable";
      extra: { version?: string; blockedBy?: PipelineTermId[]; reason?: string };
    };

/**
 * The part of a run that is decided from the dataset's own rows, in one place so the dry run and the
 * run cannot disagree: the eligibility predicate over the row (ADR 0065), the version row (the newest,
 * or the one named) with a data-plane tag, and the manifest bound. It is the one place a Zarr recipe's identity
 * is decided, so the dry run and the run cannot disagree.
 *
 * A run over the `zarr` input reads the dataset's ONE serving copy, which describes the NEWEST version, so it is run only for
 * the newest (`zarr_version_not_newest`) and only while the copy is `ready` with at least one store
 * (`zarr_copy_not_ready`: a `pending` or `failed` conversion leaves the previous copy's row values in place);
 * both refusals come before any index read or GitHub request. Then `checkZarrSource` proves the copy's own
 * commit S is the tag's commit T, or differs from it by metadata only (`zarr_source_mismatch` when it is
 * not, `zarr_source_unverifiable` when GitHub or the index could not be read), and the verified attestation is
 * what the recipe is given. Nothing is written by a refusal, so no stamp, hold or job comes of one. The manifest
 * bound (`too_many_files`) is a BIDS staging limit: a Zarr run stages no files. The input is the last
 * parameter but `except` (the order of the others is another card's merge checklist). A caller refuses an input
 * the recipe does not list before it gets here, so meeting one is a programming error and a throw.
 *
 * A PERSON's submission (phase D3, #2024) calls the same function, so the two front doors cannot disagree about
 * which datasets a job may read; it reads the `bids` input with no recipe and sets aside only the terms in
 * `PERSON_EXCEPT_TERMS` (the pipelines' modality).
 */
export async function resolveRun(
  db: D1Database,
  datasetId: string,
  wanted: string | undefined,
  recipe: ComputeRecipe | undefined,
  env: Bindings,
  input: RecipeInput,
  except: readonly PipelineTermId[] = [],
): Promise<ResolvedRun> {
  if (recipe !== undefined && !recipe.inputs.includes(input)) {
    throw new RangeError("the recipe does not read that input");
  }
  const loaded = await loadPipelineRow(db, datasetId, env, except);
  const dataset = loaded.row;
  if (!loaded.eligible || dataset === null) {
    return { ok: false, code: "dataset_not_eligible", extra: { blockedBy: loaded.blockedBy } };
  }
  const versions = (await db.prepare(VERSIONS_OF_SQL).bind(datasetId).all<PipelineVersion>())
    .results;
  const picked = pickVersion(versions, wanted);
  if (!picked.ok) return { ok: false, code: picked.code, extra: {} };
  const zarr = input === "zarr";
  if (
    !zarr &&
    picked.version.total_files !== null &&
    picked.version.total_files > PIPELINE_MANIFEST_MAX_ENTRIES
  ) {
    return { ok: false, code: "too_many_files", extra: { version: picked.tag } };
  }
  if (!zarr) return { ok: true, tag: picked.tag, dataset, zarrSource: null, storeSizes: null };
  if (picked.version.version !== versions[0]?.version) {
    return { ok: false, code: "zarr_version_not_newest", extra: { version: picked.tag } };
  }
  const copy = await db.prepare(ZARR_COPY_SQL).bind(datasetId).first<{
    zarr_status: string | null;
    zarr_store_count: number | null;
  }>();
  if (copy?.zarr_status !== "ready" || (copy.zarr_store_count ?? 0) <= 0) {
    return { ok: false, code: "zarr_copy_not_ready", extra: { version: picked.tag } };
  }
  const checked = await checkZarrSource(env, dataset, picked.tag);
  if (!checked.ok) {
    // The reason is one of this tree's fixed words (no path, address or token), for the operator's log.
    console.error(
      `[compute-pipeline] zarr_source dataset=${datasetId} code=${checked.code} reason=${checked.reason}`,
    );
    return {
      ok: false,
      code: checked.code,
      extra: { version: picked.tag, reason: checked.reason },
    };
  }
  return {
    ok: true,
    tag: picked.tag,
    dataset,
    zarrSource: {
      sourceCommit: checked.sourceCommit,
      tagCommit: checked.tagCommit,
      equivalence: checked.equivalence,
      deltaPaths: checked.deltaPaths,
    },
    storeSizes: checked.storeSizes,
  };
}

// --- A result that is not the tuple that was claimed ------------------------------------------------

/** The word of the stamp that holds a registry tuple: a finished result named another tuple than its stamp claimed. */
export const TUPLE_MISMATCH_WORD = "tuple_mismatch";

/**
 * Is a registry tuple (`?1` recipe, `?2` version, `?3` engine, `?4` input) held? A hold is a failed stamp with
 * the mismatch word. The input is part of the tuple: a Zarr run that showed a wrong engine or a wrong input
 * holds the Zarr tuple and leaves the BIDS tuple of the same recipe free. One runtime image serves both
 * executors (`COMPUTE_RUNTIME_IMAGE`), so a wrong image can show itself on either input; the hold is the
 * claimed input's alone, and a run that shows the drift on the other input holds that one when it finishes.
 */
export const TUPLE_HELD_SQL = `SELECT 1 FROM compute_pipeline_stamps
  WHERE recipe = ?1 AND recipe_version = ?2 AND engine = ?3 AND input = ?4
    AND state = 'failed' AND refusal_code = '${TUPLE_MISMATCH_WORD}' LIMIT 1`;

export const TUPLE_HELD_FOR_IMAGE_SQL = `SELECT 1 FROM compute_pipeline_stamps
  WHERE recipe = ?1 AND recipe_version = ?2 AND engine = ?3 AND input = ?4
    AND state = 'failed' AND refusal_code = '${TUPLE_MISMATCH_WORD}'
    AND EXISTS (SELECT 1 FROM compute_jobs j WHERE j.id = compute_pipeline_stamps.job_id AND j.image_digest = ?5)
  LIMIT 1`;

/**
 * Hold the tuple a stamp CLAIMED (`?1` dataset, `?2` version, `?3` recipe, `?4` claimed version, `?5`
 * claimed engine, `?6` the job, `?7` the claimed input). The hold is a `failed` stamp of the claimed tuple
 * with the job that showed the mismatch, and is written once per job. It does not clear by time. It clears
 * when the registry declares another tuple (a version bump), when a different release image is promoted,
 * or when its rows are deleted, which deleting the
 * dataset they name does (the cascade is the rule); the next mismatch on any dataset holds the tuple again.
 */
export const HOLD_TUPLE_SQL = `INSERT INTO compute_pipeline_stamps
  (dataset_id, version, recipe, recipe_version, engine, input, attempt, state, job_id, refusal_code)
  SELECT ?1, ?2, ?3, ?4, ?5, ?7,
         COALESCE((SELECT MAX(s.attempt) FROM compute_pipeline_stamps s
                    WHERE s.dataset_id = ?1 AND s.version = ?2 AND s.recipe = ?3
                      AND s.recipe_version = ?4 AND s.engine = ?5 AND s.input = ?7), 0) + 1,
         'failed', ?6, '${TUPLE_MISMATCH_WORD}'
   WHERE NOT EXISTS (SELECT 1 FROM compute_pipeline_stamps h
                      WHERE h.job_id = ?6 AND h.refusal_code = '${TUPLE_MISMATCH_WORD}')`;

/** Whether the registry's tuple for a recipe, over one input, is held. */
export async function tupleHeld(
  db: D1Database,
  recipe: ComputeRecipe,
  input: RecipeInput,
  imageDigest: string | null = null,
): Promise<boolean> {
  const tuple = [recipe.name, recipe.version, recipe.engine, input] as const;
  const statement =
    imageDigest === null
      ? db.prepare(TUPLE_HELD_SQL).bind(...tuple)
      : db.prepare(TUPLE_HELD_FOR_IMAGE_SQL).bind(...tuple, imageDigest);
  const row = await statement.first();
  return row !== null;
}

// --- A deferred run ------------------------------------------------------------------------------------------

/**
 * Record a deferral of the tuple (`?1` dataset to `?6` input) as a `refused` stamp with `word`, or say that a live or
 * succeeded stamp of the tuple refuses its claim (`null`), as the claim of a run would. A refused stamp holds no
 * slot (the partial unique index is over live and succeeded stamps), never counts toward the cooldown or the cap
 * (those read `failed` stamps), and is left out of the grid, so the dataset stays a candidate and the next dispatch
 * pass tries again. No migration: the stamp's own columns carry it.
 */
async function deferTuple(
  db: D1Database,
  tuple: readonly [string, string, string, string, string, RecipeInput],
  word: string,
  rerun: boolean,
): Promise<number | null> {
  let stampId: number;
  try {
    const claimed = await db
      .prepare(claimSql(rerun))
      .bind(...tuple)
      .run();
    const id = claimed.meta?.last_row_id;
    if (typeof id !== "number") throw new Error("a stamp that was just claimed has no id");
    stampId = id;
  } catch (err) {
    if (looksUnique(err)) return null;
    throw err;
  }
  await finishStamp(db, stampId, "refused", word);
  return stampId;
}

// --- The commit of a run of the archive (ADR 0143) -----------------------------------------------------------

/**
 * The word of a `refused` stamp that records a run of the archive deferred because GitHub could not give the commit
 * of its version's tag (`github_unreadable`, `token_mint_failed`, `no_github_credentials`). Like
 * {@link SERVING_INDEX_DEFERRED_WORD} it holds no slot and leaves the dataset a candidate, and unlike it it never
 * runs out: a run of the archive is never dispatched without its commit, because its derivative could never be
 * keyed (ADR 0143).
 */
export const SOURCE_COMMIT_DEFERRED_WORD = "source_commit_deferred";

export type SourceCommitDecision =
  | { kind: "commit"; commit: string }
  /** The repository has no tag for the version: refused, nothing written (`version_tag_absent`). */
  | { kind: "tag_absent" }
  | { kind: "deferred"; reason: Exclude<VersionTagCommitReason, "tag_absent">; stampId: number }
  | { kind: "live_attempt_exists" };

/**
 * The commit a run of the archive is handed (ADR 0143): the commit of its version's tag (`versionTagCommit`), read
 * on every dispatch of every recipe. A tag the repository does not have is `tag_absent`, which the dispatch refuses
 * with nothing written (a version the data plane serves whose tag is missing is an integrity fault an administrator
 * mends, and a run without its commit could never be stored); a fault of GitHub or its credentials DEFERS the run,
 * recorded as a `refused` stamp with {@link SOURCE_COMMIT_DEFERRED_WORD}, for as long as the fault lasts. A live or
 * succeeded stamp of the tuple makes the deferral's claim fail: `live_attempt_exists`.
 */
export async function sourceCommitForRun(
  env: Bindings,
  recipe: ComputeRecipe,
  input: RecipeInput,
  datasetId: string,
  tag: string,
  rerun = false,
): Promise<SourceCommitDecision> {
  const read = await versionTagCommit(env, datasetId, tag);
  if (read.ok) return { kind: "commit", commit: read.commit };
  if (read.reason === "tag_absent") {
    console.error(`[compute-pipeline] version_tag_absent dataset=${datasetId} version=${tag}`);
    return { kind: "tag_absent" };
  }
  const tuple = [datasetId, tag, recipe.name, recipe.version, recipe.engine, input] as const;
  const stampId = await deferTuple(env.DB, tuple, SOURCE_COMMIT_DEFERRED_WORD, rerun);
  if (stampId === null) return { kind: "live_attempt_exists" };
  console.error(
    `[compute-pipeline] source_commit_deferred dataset=${datasetId} reason=${read.reason} stamp=${stampId}`,
  );
  return { kind: "deferred", reason: read.reason, stampId };
}

/**
 * The dispatch's answer to a commit decision that does not run: `version_tag_absent` (409) with nothing written,
 * `source_commit_deferred` (503) with the fault's word and the stamp that records it, or `live_attempt_exists`.
 */
export function sourceCommitRefusal(
  decided: Exclude<SourceCommitDecision, { kind: "commit" }>,
  datasetId: string,
  tag: string,
): DispatchResult {
  if (decided.kind === "live_attempt_exists") {
    return fail("live_attempt_exists", datasetId, { version: tag });
  }
  if (decided.kind === "tag_absent") return fail("version_tag_absent", datasetId, { version: tag });
  return fail("source_commit_deferred", datasetId, {
    version: tag,
    reason: decided.reason,
    stampId: decided.stampId,
  });
}

// --- The serving index of a run of the archive (ADR 0141, amended) ----------------------------------------

/**
 * The word of a `refused` stamp that records a run deferred because its serving index could not be staged for
 * a fault (`isServingIndexFault`). It is the pending state of the deferral: a refused stamp holds no slot
 * (the partial unique index is over live and succeeded stamps), never counts toward the cooldown or the cap
 * (those read `failed` stamps), and is left out of the grid, so the dataset stays a candidate and the next
 * dispatch pass tries again. No migration: the stamp's own columns carry it.
 */
export const SERVING_INDEX_DEFERRED_WORD = "serving_index_deferred";

/**
 * Whole minutes (whole seconds divided by 60, so the 24-hour boundary is exact) since the FIRST deferral of a tuple's current run (`?1` dataset, `?2` version, `?3` recipe, `?4`
 * recipe version, `?5` engine, `?6` input), on SQLite's clock: the oldest deferred stamp newer than the
 * tuple's newest stamp of any other kind, so an earlier run's deferrals never shorten a later run's wait.
 * A deferral of the run's commit ({@link SOURCE_COMMIT_DEFERRED_WORD}, ADR 0143) is a pause of the same run,
 * not another kind: it does not restart the 24 hours. NULL when the run was never deferred.
 */
export const SERVING_INDEX_DEFERRAL_AGE_SQL = `SELECT (CAST(strftime('%s', 'now') AS INTEGER) - CAST(strftime('%s', MIN(d.created_at)) AS INTEGER)) / 60 AS minutes
  FROM compute_pipeline_stamps d
 WHERE d.dataset_id = ?1 AND d.version = ?2 AND d.recipe = ?3 AND d.recipe_version = ?4
   AND d.engine = ?5 AND d.input = ?6
   AND d.state = 'refused' AND d.refusal_code = '${SERVING_INDEX_DEFERRED_WORD}'
   AND d.id > COALESCE((SELECT MAX(o.id) FROM compute_pipeline_stamps o
                         WHERE o.dataset_id = ?1 AND o.version = ?2 AND o.recipe = ?3
                           AND o.recipe_version = ?4 AND o.engine = ?5 AND o.input = ?6
                           AND NOT (o.state = 'refused'
                                    AND o.refusal_code IN ('${SERVING_INDEX_DEFERRED_WORD}',
                                                           '${SOURCE_COMMIT_DEFERRED_WORD}'))), 0)`;

export type ServingIndexDecision =
  | { kind: "run"; servingIndex: StagedServingIndex }
  | {
      kind: "deferred";
      reason: ServingIndexAbsentReason;
      stampId: number;
      /** When the run goes ahead without the index: 24 hours after its first deferral. */
      runsWithoutIndexAfter: string;
    }
  | { kind: "live_attempt_exists" };

/**
 * The dispatch's answer to a serving index decision that does not run (ADR 0141, amended): a deferral is
 * `serving_index_deferred` (503) with the fault's word, the stamp that records it and when the run goes ahead
 * without the index, and a live stamp is `live_attempt_exists`. Typed to take only those two, so the call site
 * must narrow first and cannot read a run's index without having returned the refusal.
 */
export function servingIndexRefusal(
  decided: Exclude<ServingIndexDecision, { kind: "run" }>,
  datasetId: string,
  tag: string,
): DispatchResult {
  if (decided.kind === "live_attempt_exists") {
    return fail("live_attempt_exists", datasetId, { version: tag });
  }
  return fail("serving_index_deferred", datasetId, {
    version: tag,
    reason: decided.reason,
    stampId: decided.stampId,
    runsWithoutIndexAfter: decided.runsWithoutIndexAfter,
  });
}

/**
 * What a run of the archive by a recipe that keys the serving index is handed (ADR 0141, amended), given the commit
 * of its version's tag (`sourceCommitForRun`, read first, ADR 0143):
 *  - a staged index, or a word that is not a fault (no index, another commit, too large, unusable): run now;
 *  - a fault (the index could not be read, the copy could not be kept): the run is DEFERRED, recorded
 *    as a `refused` stamp with {@link SERVING_INDEX_DEFERRED_WORD}, and the dispatch refuses with
 *    `serving_index_deferred` and the fault's word, so a later pass tries again;
 *  - a fault {@link SERVING_INDEX_DEFER_MINUTES} or more after the run's first deferral: run without the index,
 *    and the specification records the fault's word; the run still has its commit.
 * A live or succeeded stamp of the tuple makes the deferral's claim fail: `live_attempt_exists`, as the claim
 * of a run would say.
 */
export async function servingIndexForRun(
  env: Bindings,
  recipe: ComputeRecipe,
  input: RecipeInput,
  dataset: StorageLocationRow,
  tag: string,
  tagCommit: string,
  rerun = false,
): Promise<ServingIndexDecision> {
  const datasetId = dataset.dataset_id;
  const staged = await stageServingIndex(env, dataset, tagCommit);
  if (staged.staged) return { kind: "run", servingIndex: staged };
  if (!isServingIndexFault(staged.reason)) {
    console.error(
      `[compute-pipeline] serving_index_absent dataset=${datasetId} reason=${staged.reason}`,
    );
    return { kind: "run", servingIndex: staged };
  }
  const tuple = [datasetId, tag, recipe.name, recipe.version, recipe.engine, input] as const;
  const age = await env.DB.prepare(SERVING_INDEX_DEFERRAL_AGE_SQL)
    .bind(...tuple)
    .first<{ minutes: number | null }>();
  const minutes = age?.minutes ?? null;
  if (minutes !== null && minutes >= SERVING_INDEX_DEFER_MINUTES) {
    console.error(
      `[compute-pipeline] serving_index_deferral_ended dataset=${datasetId} reason=${staged.reason}`,
    );
    return { kind: "run", servingIndex: staged };
  }
  const stampId = await deferTuple(env.DB, tuple, SERVING_INDEX_DEFERRED_WORD, rerun);
  if (stampId === null) return { kind: "live_attempt_exists" };
  console.error(
    `[compute-pipeline] serving_index_deferred dataset=${datasetId} reason=${staged.reason} stamp=${stampId}`,
  );
  // The first deferral is this one when there was none, else `minutes` ago, on the same clock.
  const firstMs = Date.now() - (minutes ?? 0) * 60_000;
  const runsWithoutIndexAfter = new Date(
    firstMs + SERVING_INDEX_DEFER_MINUTES * 60_000,
  ).toISOString();
  return { kind: "deferred", reason: staged.reason, stampId, runsWithoutIndexAfter };
}

// --- dispatchPipelineJob ----------------------------------------------------------------------------

const fail = (
  code: PipelineRefusal,
  datasetId: string,
  extra: Partial<Extract<DispatchResult, { ok: false }>> = {},
): DispatchResult => ({ ok: false, code, datasetId, ...extra });

async function finishStamp(
  db: D1Database,
  stampId: number,
  state: "failed" | "refused",
  word: string,
): Promise<void> {
  await db.prepare(END_STAMP_SQL).bind(stampId, state, word).run();
}

// The feed's refusal is internal to scheduled runner dispatches.
type RunnerFeedRefusal = Omit<Extract<DispatchResult, { ok: false }>, "code"> & {
  code: "runner_feed_off";
};
type NonFeedDispatch = DispatchInput &
  ({ actor: Extract<PipelineActor, { kind: "admin" }> } | { executor?: "tapis" });

/**
 * Run a recipe over one dataset version. Never throws for a refusal: every refusal is a word. See the
 * file's header for the rules.
 */
export function dispatchPipelineJob(
  env: Bindings,
  input: NonFeedDispatch,
  release?: CurrentRelease,
): Promise<DispatchResult>;
export function dispatchPipelineJob(
  env: Bindings,
  input: DispatchInput,
  release?: CurrentRelease,
): Promise<DispatchResult | RunnerFeedRefusal>;
export async function dispatchPipelineJob(
  env: Bindings,
  input: DispatchInput,
  release?: CurrentRelease,
): Promise<DispatchResult | RunnerFeedRefusal> {
  const { datasetId } = input;
  if (input.releaseDigest !== undefined && input.actor.kind !== "admin")
    return fail("invalid_spec", datasetId, { field: "release" });
  const db = env.DB;
  const traits = recipeTraits(input.recipe);
  if (traits === null) return fail("recipe_unknown", datasetId);
  // A name outside the registry needs a release before it can pass the unknown-recipe check.
  const offer =
    findRecipe(input.recipe) === null
      ? await dispatchReleaseWithPolicy(env, input.releaseDigest, release)
      : undefined;
  if (offer?.release.kind === "fallback") return fail("recipe_unknown", datasetId);
  if (!computeEnabled(env)) return fail("compute_disabled", datasetId);
  if (input.actor.kind === "cron" && !traits.autoDispatch) {
    return fail("recipe_not_automatic", datasetId);
  }
  // A rerun is an administrator's, of one named dataset: the daily dispatcher never passes a finished tuple
  // (ADR 0118, amendment of 2026-11-30). Before anything is read or written.
  const rerun = input.rerun === true;
  if (rerun && input.actor.kind !== "admin") {
    return fail("invalid_spec", datasetId, { field: "rerun" });
  }
  // The runner feed dispatches automatic recipes to runners under its own switch.
  // The daily dispatcher uses the default Tapis executor.
  const executor = input.executor ?? "tapis";
  if (input.actor.kind === "cron" && executor !== "tapis") {
    if (executor !== "runner") return fail("recipe_not_automatic", datasetId);
    if (!computeRunnerFeedEnabled(env)) return { ok: false, code: "runner_feed_off", datasetId };
  }
  // The executor must be listed before the placeholder is checked.
  if (!recipeRunsOn(traits, executor)) {
    return fail("invalid_spec", datasetId, { field: "executor" });
  }
  const placeholder = placeholderRefusal(traits);
  if (placeholder !== null) return fail(placeholder, datasetId);
  // The input, named or the executor's own: one the recipe does not list, or one the executor does not run
  // (`bids` on a runner, `zarr` on Tapis), is refused here, before any switch, read or claim.
  const recipeInput = input.input ?? defaultInput(executor);
  if (!recipeRunsInput(traits, recipeInput, executor)) {
    return fail("invalid_spec", datasetId, { field: "input" });
  }
  if (executor === "runner" && !computeRunnersEnabled(env)) {
    return fail("runners_disabled", datasetId);
  }
  // A Tapis job is made only where it can be submitted: with no usable Tapis configuration the hold, the
  // stamp and the job would wait for a submit that cannot happen, and nothing but a cancel would end them.
  // Before every read of the dataset and every write, for every caller (the route, the queue, the cron).
  if (executor === "tapis" && !tapisSubmitConfigured(env)) {
    return fail("tapis_unconfigured", datasetId);
  }
  const { release: current } =
    offer ?? (await dispatchReleaseWithPolicy(env, input.releaseDigest, release));
  if (current.kind === "refused") return fail(current.word, datasetId);
  const recipe = effectiveRecipe(input.recipe, current);
  if (recipe === null)
    return fail(
      current.kind === "fallback" ? "recipe_unknown" : "recipe_not_in_release",
      datasetId,
    );
  if (!recipeRunsInput(recipe, recipeInput, executor)) {
    return fail("invalid_spec", datasetId, { field: "input" });
  }
  const releaseDigest = current.kind === "release" ? current.object.image.digest : null;
  if (await tupleHeld(db, recipe, recipeInput, releaseDigest))
    return fail("registry_drift", datasetId);

  // The dataset and its version, decided from the rows (ADR 0065): nothing a caller said is read.
  const resolved = await resolveRun(db, datasetId, input.version, recipe, env, recipeInput);
  if (!resolved.ok) return fail(resolved.code, datasetId, resolved.extra);
  const { tag } = resolved;
  const sizing = signalSizing(recipe, recipeInput, resolved.storeSizes);
  if (input.runnerQueue && sizing.kind === "unsized")
    return fail(INDEX_UNSIZED_WORD, datasetId, { version: tag });

  const image = dispatchImage(env, current);
  if (image.state !== "ok") return fail("runtime_unavailable", datasetId, { version: tag });
  const accountId = await pipelinesAccountId(db);
  if (accountId === null) return fail("pipelines_account_missing", datasetId, { version: tag });

  // A run of the archive, of any recipe, is handed the commit of its version's tag, read now: a tag the repository
  // lacks is refused and a GitHub fault defers the run, so no run is spent that could never be keyed (ADR 0143).
  // A recipe that keys the serving index is then handed the index built from that commit, or none with the word
  // for why; an index fault defers it (ADR 0141, amended). Before the claim, like the specification.
  let sourceCommit: string | undefined;
  if (recipeInput === "bids") {
    const decided = await sourceCommitForRun(env, recipe, recipeInput, datasetId, tag, rerun);
    if (decided.kind !== "commit") return sourceCommitRefusal(decided, datasetId, tag);
    sourceCommit = decided.commit;
  }
  let servingIndex: StagedServingIndex | undefined;
  if (recipeKeysServingIndex(recipe, recipeInput)) {
    const decided = await servingIndexForRun(
      env,
      recipe,
      recipeInput,
      resolved.dataset,
      tag,
      sourceCommit as string,
      rerun,
    );
    if (decided.kind !== "run") return servingIndexRefusal(decided, datasetId, tag);
    servingIndex = decided.servingIndex;
  }

  const memory = await readRecipeMemory(db, recipe, recipeInput, resolved.storeSizes);
  // The specification, BEFORE the claim: a registry entry or an image the job schema refuses is a word
  // (`invalid_spec`) with nothing written, never a throw that leaves a claimed stamp and aborts a run.
  let prepared: { spec: ReturnType<typeof recipeJobSpec> } | { memoryMb: number };
  try {
    prepared =
      memory.basis === "needs_runner"
        ? memory
        : {
            spec: recipeJobSpec(recipe, {
              datasetId,
              tag,
              input: recipeInput,
              image,
              zarrSource: resolved.zarrSource,
              memoryMb: memory.memoryMb ?? null,
              env,
              ...(sourceCommit === undefined ? {} : { sourceCommit }),
              ...(servingIndex === undefined ? {} : { servingIndex }),
            }),
          };
  } catch (err) {
    console.error(
      `[compute-pipeline] spec_unbuildable recipe=${recipe.name} error=${err instanceof Error ? err.name : "unknown"}`,
    );
    return fail("invalid_spec", datasetId, { version: tag });
  }

  // A live or succeeded stamp refuses the claim (a rerun: a live one only).
  const dedupe = input.runnerQueue && memory.basis === "needs_runner";
  let stampId: number;
  try {
    const claimed = await db
      .prepare(dedupe ? CLAIM_RUNNER_MEMORY_REFUSAL_SQL : claimSql(rerun))
      .bind(datasetId, tag, recipe.name, recipe.version, recipe.engine, recipeInput)
      .run();
    if (dedupe && claimed.meta?.changes === 0)
      return fail("needs_runner_memory", datasetId, { version: tag, memoryMb: memory.memoryMb });
    const id = claimed.meta?.last_row_id;
    if (typeof id !== "number") throw new Error("a stamp that was just claimed has no id");
    stampId = id;
  } catch (err) {
    if (looksUnique(err)) return fail("live_attempt_exists", datasetId, { version: tag });
    throw err;
  }
  const stamp = await getStamp(db, stampId);
  if (stamp === null) {
    // The stamp was claimed a moment ago and is gone: the dataset was deleted in between (the deletion
    // cascades its stamps). Nothing was created, no hold was taken, and there is no tuple left to hold.
    console.error(`[compute-pipeline] stamp_gone stamp=${stampId}`);
    return fail("dataset_not_eligible", datasetId, { version: tag });
  }
  if ("memoryMb" in prepared) {
    const { memoryMb } = prepared;
    await finishStamp(db, stampId, "refused", "needs_runner_memory");
    console.warn(
      `[compute-pipeline] needs_runner_memory dataset=${datasetId} stamp=${stampId} memory_mb=${memoryMb} runner_max_mb=${memory.runnerMaxMb}`,
    );
    return fail("needs_runner_memory", datasetId, { version: tag, stampId, memoryMb });
  }
  const { spec } = prepared;
  const key = await pipelineKey(stamp);

  // A signal recipe's job on the Zarr input is bounded by the policy's `maxJobBytes` plus its dataset's EEG stores
  // as `int16` (ADR 0176 decision 11), read from the same index its memory was sized from (ADR 0163). The dataset's
  // part is kept on the stamp BEFORE the job exists, so no runner can claim the job without its bound. An index that
  // does not size every store cannot bound the job, so it is not dispatched: fails closed (`index_unsized`).
  if (sizing.kind === "unsized") {
    await finishStamp(db, stampId, "refused", INDEX_UNSIZED_WORD);
    console.warn(`[compute-pipeline] index_unsized dataset=${datasetId} stamp=${stampId}`);
    return fail(INDEX_UNSIZED_WORD, datasetId, { version: tag, stampId });
  }
  if (sizing.kind === "sized") {
    let written = 0;
    try {
      const wrote = await db.prepare(STAMP_SIGNAL_BYTES_SQL).bind(stampId, sizing.bytes).run();
      written = wrote.meta?.changes ?? 0;
    } catch (err) {
      console.error(
        `[compute-pipeline] signal_bytes_unwritten stamp=${stampId} error=${err instanceof Error ? err.name : "unknown"}`,
      );
    }
    // Thrown, or no row written (the stamp ended or was linked in between): no job without its bound.
    if (written < 1) {
      await finishStamp(db, stampId, "failed", "create_failed");
      return fail("create_failed", datasetId, { version: tag, stampId });
    }
  }

  // The job, from the specification built above. The stamp is ended whatever happens next.
  let created: Awaited<ReturnType<typeof createJob>>;
  try {
    created = await createJob(env, {
      source: "pipeline",
      accountId,
      tapisOwner: PIPELINES_TAPIS_OWNER,
      idempotencyKey: key,
      appId: recipe.appId,
      appVersion: recipe.appVersion,
      spec,
      executor,
    });
    // A job whose records did not land is finished by a replay of its key; one try.
    if (created.ok && !created.recordsWritten) {
      created = await createJob(env, {
        source: "pipeline",
        accountId,
        tapisOwner: PIPELINES_TAPIS_OWNER,
        idempotencyKey: key,
        appId: recipe.appId,
        appVersion: recipe.appVersion,
        spec,
        executor,
      });
    }
  } catch (err) {
    // A throw may come after the batch committed (the read of the job it just wrote can fail), and then
    // the key finds the job: it is linked and left to the 30-minute tick, which submits a created job. A
    // key that was used for ANOTHER request (`idempotency_conflict`) names a job that is not this one's
    // and is never linked.
    const conflict = err instanceof ComputeJobError && err.code === "idempotency_conflict";
    let lookupFailed = false;
    let existing: ComputeJobRow | null = null;
    if (!conflict) {
      try {
        existing = await db.prepare(JOB_BY_KEY_SQL).bind(accountId, key).first<ComputeJobRow>();
      } catch {
        lookupFailed = true;
      }
    }
    const cause =
      err instanceof ComputeJobError ? err.code : err instanceof Error ? err.name : "unknown";
    if (lookupFailed) {
      // The job may exist and the database could not say: ending the stamp would let a later attempt
      // make a second job. It stays `dispatched`; the sync finds the job by its key, or fails the claim
      // after the grace period when there is none.
      console.error(
        `[compute-pipeline] create_threw stamp=${stampId} lookup_failed error=${cause}`,
      );
      return fail("create_failed", datasetId, { version: tag, stampId });
    }
    if (existing) {
      await db.prepare(LINK_STAMP_SQL).bind(stampId, existing.id).run();
      console.error(`[compute-pipeline] create_threw job=${existing.id} error=${cause}`);
      return {
        ok: true,
        stampId,
        jobId: existing.id,
        datasetId,
        version: tag,
        recipe: recipe.name,
        attempt: stamp.attempt,
        rerunOf: rerunOfView(stamp.rerun_of),
        submit: executor === "runner" ? "waiting_for_runner" : "unavailable",
      };
    }
    await finishStamp(db, stampId, "failed", "create_failed");
    console.error(`[compute-pipeline] create_threw stamp=${stampId} error=${cause}`);
    return fail("create_failed", datasetId, { version: tag, stampId });
  }
  if (!created.ok) {
    // `no_compute_access` is a person's refusal (`requireActiveAccess`), which no pipeline job asks for.
    const code = created.code === "no_compute_access" ? "create_failed" : created.code;
    await finishStamp(db, stampId, "refused", code);
    return fail(code, datasetId, {
      version: tag,
      stampId,
      ...(created.field === undefined ? {} : { field: created.field }),
    });
  }

  const job = created.job;
  await db.prepare(LINK_STAMP_SQL).bind(stampId, job.id).run();
  // A runner job is never submitted: it waits for a runner to pull it (ADR 0121). Its records may not have
  // landed (the store was down for both tries): the answer says so, as a fixed word.
  if (executor === "runner") {
    return {
      ok: true,
      stampId,
      jobId: job.id,
      datasetId,
      version: tag,
      recipe: recipe.name,
      attempt: stamp.attempt,
      rerunOf: rerunOfView(stamp.rerun_of),
      submit: created.recordsWritten ? "waiting_for_runner" : "records_not_written",
      recordsWritten: created.recordsWritten,
    };
  }
  // The submit is the lifecycle's: one attempt now; the 30-minute tick covers a job that waits.
  let submit: SubmitOutcome = "unavailable";
  try {
    submit = (await submitComputeJob(env, job.id)).outcome;
  } catch (err) {
    console.error(
      `[compute-pipeline] submit_threw job=${job.id} error=${err instanceof Error ? err.name : "unknown"}`,
    );
  }
  return {
    ok: true,
    stampId,
    jobId: job.id,
    datasetId,
    version: tag,
    recipe: recipe.name,
    attempt: stamp.attempt,
    rerunOf: rerunOfView(stamp.rerun_of),
    submit,
  };
}

// --- syncPipelineStamps ---------------------------------------------------------------------------------

export interface SyncResult {
  examined: number;
  succeeded: number;
  failed: number;
  /** Stamps with a job that was created but never linked, found again by its key. */
  linked: number;
  /** Stamps left open because what decides them could not be read yet (the next sync tries again). */
  later: number;
  /** Stamps whose sync threw (a database fault, say): left as they were, and counted so the line is not blind to them. */
  errored: number;
  /**
   * Live progress reconciled after the stamps moved (ADR 0134 decision 4): ended runs given an outcome and
   * `stored` rows resolved, runs left for a later call, and runs whose reconciliation threw. It never
   * changes a stamp, and a fault in it never fails the sync.
   */
  reconciled: number;
  reconcile_later: number;
  reconcile_errored: number;
}

/** The open stamps, oldest update first: the partial index `compute_pipeline_stamps_open` serves it. */
export const OPEN_STAMPS_SQL = `SELECT ${STAMP_COLUMNS} FROM compute_pipeline_stamps
  WHERE state = 'dispatched' ORDER BY updated_at ASC, id ASC LIMIT ?1`;

interface JobEnd {
  id: string;
  state: string;
  failure_code: string | null;
  failure_detail: string | null;
  /** Written only from a trusted `result.json` (migration 0175). */
  entry_exit_code: number | null;
  image_digest: string | null;
}

const TOUCH_STAMP_SQL = `UPDATE compute_pipeline_stamps SET updated_at = datetime('now')
 WHERE id = ?1 AND state = 'dispatched'`;

export const JOB_END_SQL =
  "SELECT id, state, failure_code, failure_detail, entry_exit_code, image_digest FROM compute_jobs WHERE id = ?1";

/**
 * Classify a failed job using its image's terminal exits when available.
 * A retryable release refusal leaves the stamp open until a later sync.
 */
async function failureWord(
  env: Bindings,
  job: JobEnd,
  run: { recipe: string; version: string },
): Promise<string | null> {
  if (job.state === "cancelled") return "job_cancelled";
  if (job.failure_detail === "image_missing" || job.failure_detail === "image_unverified") {
    return job.failure_detail;
  }
  if (job.failure_code === "runtime_error" && job.failure_detail === RUNNER_STOPPING_DETAIL) {
    return RUNNER_INTERRUPTED_WORD;
  }
  if (
    job.failure_code !== null &&
    !CONSUMED_FAILURE_WORDS.includes(job.failure_code) &&
    launcherDetailAttribution(job.failure_code, job.failure_detail) === true
  ) {
    return PLATFORM_FAILURE_WORD;
  }
  const terminal = await runTerminalExits(env, { ...run, imageDigest: job.image_digest });
  if (terminal.kind === "refused" && terminal.retryable) return null;
  const exits = terminal.kind === "exits" ? terminal.exits : [];
  if (isNothingToProcess(exits, job.failure_code, job.failure_detail, job.entry_exit_code)) {
    return NOTHING_TO_PROCESS_WORD;
  }
  return job.failure_code !== null && /^[a-z0-9_]{1,64}$/.test(job.failure_code)
    ? job.failure_code
    : "job_failed";
}

/** An object a JSON reader made, or null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The largest dataset record the sync reads: the recipe caps it at 256 KB. */
const RECORD_READ_MAX_BYTES = 512 * 1024;

type RecordRead =
  | {
      kind: "ok";
      version: string;
      engine: string;
      /** The input the record says it read (`bids` when it states none). */
      inputKind: string;
      /** What the run read, each value in the shape of its stamp column or null, for the INPUT the stamp claimed. */
      fields: ReturnType<typeof stampInputFields>;
    }
  | { kind: "failed"; word: "outputs_missing" | "record_unreadable" | "record_mismatch" }
  | { kind: "later"; reason: "results_unbound" | "read_failed" };

/**
 * Read the recipe's own record of a finished job, and check the files a run must have written. A results
 * bucket that is not bound, or a read that throws, is `later`: the stamp stays open and the next sync
 * asks again; nothing is decided from what could not be read.
 */
async function readFinishedRecord(
  env: Bindings,
  recipe: Pick<RecipeTraits, "name">,
  jobId: string,
  input: RecipeInput,
): Promise<RecordRead> {
  const bucket = env.COMPUTE_RESULTS;
  if (!bucket) return { kind: "later", reason: "results_unbound" };
  const wanted = recipeRequiredOutputs(recipe);
  // Where the job left its outputs: the results bucket, or for a direct job (card D2) the public and records
  // prefixes its declaration names, read once here.
  const job = { id: jobId };
  try {
    const product = await readJobProduct(env, jobId);
    const table = await headStoreObject(env, jobOutputRef(job, product, wanted.table, isPrivate));
    const read = await readStoreObject(
      env,
      jobOutputRef(job, product, wanted.record, isPrivate),
      RECORD_READ_MAX_BYTES,
    );
    if (table.kind === "later" || read.kind === "later") {
      return { kind: "later", reason: "results_unbound" };
    }
    if (table.kind === "absent" || read.kind === "absent") {
      return { kind: "failed", word: "outputs_missing" };
    }
    if (read.kind === "too_large") return { kind: "failed", word: "record_unreadable" };
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch {
      return { kind: "failed", word: "record_unreadable" };
    }
    const record: RecipeRecord | null = readRecipeRecord(value);
    if (record === null) return { kind: "failed", word: "record_unreadable" };
    if (record.recipe !== recipe.name) return { kind: "failed", word: "record_mismatch" };
    // A version 3 Zarr record keeps its per-store lists in a file of their own (ADR 0123, amendment
    // 2026-12-04), read here by its fixed name and checked against the record before the coverage uses it.
    const block = asRecord(asRecord(asRecord(value)?.extensions)?.nemar)?.input;
    const inputBlock = asRecord(block);
    const stores =
      input === "zarr" &&
      inputBlock !== null &&
      inputBlock.input_digest_scheme === INPUT_DIGEST_SCHEME_V3
        ? await readInputStores(bucket, recipe, jobId, inputBlock, undefined, {
            product,
            stores: env,
          })
        : undefined;
    return {
      kind: "ok",
      version: record.version,
      engine: record.engine,
      inputKind: record.inputKind,
      fields: stampInputFields(value, input, stores),
    };
  } catch {
    return { kind: "later", reason: "read_failed" };
  }
}

/** Whether a stamp is older than `minutes`, on SQLite's own clock (the column is `datetime('now')`). */
const OLDER_THAN_SQL = "SELECT (julianday('now') - julianday(?1)) * 1440 AS minutes";

async function ageMinutes(db: D1Database, timestamp: string): Promise<number> {
  const row = await db.prepare(OLDER_THAN_SQL).bind(timestamp).first<{ minutes: number | null }>();
  return row?.minutes ?? 0;
}

/**
 * Bring the open stamps up to date. A stamp with a job follows it: `finished` reads the recipe's own
 * record (the stamp then carries what ran), `failed` and `cancelled` end it; a stamp with no job yet
 * looks for one by its key and, after {@link STAMP_NO_JOB_MINUTES}, fails (a crash between the claim and
 * the job). At most {@link SYNC_STAMPS_PER_CALL} stamps a call, oldest first, each in its own try so one
 * bad row cannot hold the rest. Runs before every dispatch and every status read.
 */
export async function syncPipelineStamps(
  env: Bindings,
  limit: number = SYNC_STAMPS_PER_CALL,
): Promise<SyncResult> {
  const db = env.DB;
  const result: SyncResult = {
    examined: 0,
    succeeded: 0,
    failed: 0,
    linked: 0,
    later: 0,
    errored: 0,
    reconciled: 0,
    reconcile_later: 0,
    reconcile_errored: 0,
  };
  const open = (await db.prepare(OPEN_STAMPS_SQL).bind(limit).all<StampRow>()).results;
  for (const stamp of open) {
    result.examined++;
    try {
      // Every stamp visited goes to the back of the line (the open list is ordered by `updated_at`), so
      // a stamp that cannot move on cannot starve the ones behind it. The state is not touched.
      await db.prepare(TOUCH_STAMP_SQL).bind(stamp.id).run();
      let jobId = stamp.job_id;
      if (jobId === null) {
        const account = await pipelinesAccountId(db);
        const key = await pipelineKey(stamp);
        const found =
          account === null
            ? null
            : await db.prepare(JOB_BY_KEY_SQL).bind(account, key).first<ComputeJobRow>();
        if (found) {
          await db.prepare(LINK_STAMP_SQL).bind(stamp.id, found.id).run();
          jobId = found.id;
          result.linked++;
        } else if ((await ageMinutes(db, stamp.created_at)) > STAMP_NO_JOB_MINUTES) {
          await finishStamp(db, stamp.id, "failed", "no_job");
          result.failed++;
          continue;
        } else {
          continue;
        }
      }
      const job = await db.prepare(JOB_END_SQL).bind(jobId).first<JobEnd>();
      if (!job) {
        await finishStamp(db, stamp.id, "failed", "job_missing");
        result.failed++;
        continue;
      }
      if (job.state !== "finished" && job.state !== "failed" && job.state !== "cancelled") continue;
      const run = {
        recipe: stamp.recipe,
        version: stamp.recipe_version,
        imageDigest: job.image_digest,
      };
      if (job.state === "failed" || job.state === "cancelled") {
        const word = await failureWord(env, job, run);
        if (word === null) {
          console.error(
            `[compute-pipeline] sync_later stamp=${stamp.id} dataset=${stamp.dataset_id} reason=release_unavailable`,
          );
          result.later++;
          continue;
        }
        await finishStamp(db, stamp.id, "failed", word);
        result.failed++;
        continue;
      }
      const lookup = await runRecipe(env, run);
      if (lookup.kind === "later") {
        console.error(
          `[compute-pipeline] sync_later stamp=${stamp.id} dataset=${stamp.dataset_id} reason=${lookup.word}`,
        );
        result.later++;
        continue;
      }
      if (lookup.kind === "unknown") {
        await finishStamp(db, stamp.id, "failed", "recipe_unknown");
        result.failed++;
        continue;
      }
      const read = await readFinishedRecord(env, lookup.recipe, job.id, stamp.input);
      if (read.kind === "later") {
        // Nothing is decided from what could not be read; say so, with ids and the reason only.
        console.error(
          `[compute-pipeline] sync_later stamp=${stamp.id} dataset=${stamp.dataset_id} reason=${read.reason}`,
        );
        result.later++;
        continue;
      }
      if (read.kind === "failed") {
        await finishStamp(db, stamp.id, "failed", read.word);
        result.failed++;
        continue;
      }
      // The input the record says it read is part of the tuple, and a stamp says what ran: a record of another
      // input than the stamp claimed ends the stamp `failed` with `tuple_mismatch`, never `succeeded`. That
      // stamp IS the hold of the claimed tuple (a failed `tuple_mismatch` stamp of its recipe, version, engine
      // and input), so no separate hold row is written; a stamp that says "read zarr" of a run that read
      // something else would keep the tuple's live slot and could be keyed from. Nothing it read is stored.
      if (read.inputKind !== stamp.input) {
        await finishStamp(db, stamp.id, "failed", TUPLE_MISMATCH_WORD);
        console.error(
          `[compute-pipeline] tuple_mismatch stamp=${stamp.id} dataset=${stamp.dataset_id} job=${job.id} input_kind_differs`,
        );
        result.failed++;
        continue;
      }
      if (read.version !== stamp.recipe_version || read.engine !== stamp.engine) {
        // The result carries a tuple other than the one claimed: hold the CLAIMED tuple (the registry is
        // out of date, or the image is), before the stamp is rewritten and the claim is lost.
        await db
          .prepare(HOLD_TUPLE_SQL)
          .bind(
            stamp.dataset_id,
            stamp.version,
            stamp.recipe,
            stamp.recipe_version,
            stamp.engine,
            job.id,
            stamp.input,
          )
          .run();
        // Which of the two differs, by field name only: the values are the record's words and stay out of the log.
        const differs = [
          ...(read.version !== stamp.recipe_version ? ["version_differs"] : []),
          ...(read.engine !== stamp.engine ? ["engine_differs"] : []),
        ].join(" ");
        console.error(
          `[compute-pipeline] tuple_mismatch stamp=${stamp.id} dataset=${stamp.dataset_id} job=${job.id} ${differs}`,
        );
      }
      // What the run read: each value is stored only in the shape of its column, and a value that is not (or
      // that the record does not show covers the whole input) is named in the log (a field name and a fixed
      // reason word, never the value) and left null.
      const fields = read.fields;
      for (const field of fields.refused) {
        console.error(
          `[compute-pipeline] stamp_field_refused field=${field} reason=${fields.reasons[field] ?? "bad_shape"} stamp=${stamp.id} dataset=${stamp.dataset_id} job=${job.id}`,
        );
      }
      for (const field of fields.absent) {
        console.error(
          `[compute-pipeline] stamp_field_absent field=${field} stamp=${stamp.id} dataset=${stamp.dataset_id} job=${job.id}`,
        );
      }
      try {
        const moved = await db
          .prepare(SUCCEED_STAMP_SQL)
          .bind(
            stamp.id,
            read.version,
            read.engine,
            fields.reader,
            fields.input_engine,
            fields.input_digest,
          )
          .run();
        if ((moved.meta?.changes ?? 0) > 0) result.succeeded++;
      } catch (err) {
        // The RUN may be good; this stamp cannot carry the tuple its record names, and the word says why.
        // Two unique indexes can refuse the rewrite, and they mean different things: the live index (the
        // tuple already holds a live or succeeded stamp) and the attempt index (the tuple has a row with
        // this attempt number, history only). The message names the columns of the one that refused, and
        // only the attempt index names the attempt column.
        if (!looksUnique(err)) throw err;
        const word = String(err).includes("compute_pipeline_stamps.attempt")
          ? "tuple_attempt_taken"
          : "tuple_already_stamped";
        console.error(
          `[compute-pipeline] ${word} stamp=${stamp.id} dataset=${stamp.dataset_id} job=${job.id}`,
        );
        await finishStamp(db, stamp.id, "failed", word);
        result.failed++;
      }
    } catch (err) {
      console.error(
        `[compute-pipeline] sync_failed stamp=${stamp.id} error=${err instanceof Error ? err.name : "unknown"}`,
      );
      result.errored++;
    }
  }
  // Live progress rides the stamp sync (ADR 0134): every caller of the sync reconciles a bounded number of
  // ended runs, and nothing it does can change a stamp or fail the sync.
  try {
    const reconciled = await reconcilePipelineProgress(env);
    result.reconciled = reconciled.reconciled;
    result.reconcile_later = reconciled.later;
    result.reconcile_errored = reconciled.errored;
  } catch (err) {
    console.error(
      `[compute-pipeline] reconcile_failed error=${err instanceof Error ? err.name : "unknown"}`,
    );
    result.reconcile_errored++;
  }
  return result;
}

// --- Reading ------------------------------------------------------------------------------------------

export interface StampFilter {
  recipe?: string;
  dataset?: string;
  state?: StampRow["state"];
  /** Rows with an id below this, for the next page of newest-first. */
  before?: number;
  limit: number;
}

/** A page of stamps, newest first. The filters are bound, never spliced. */
export async function listPipelineStamps(
  db: D1Database,
  filter: StampFilter,
): Promise<{ stamps: StampRow[]; nextBefore: number | null }> {
  const rows = (
    await db
      .prepare(
        `SELECT ${STAMP_COLUMNS} FROM compute_pipeline_stamps
          WHERE (?1 IS NULL OR recipe = ?1) AND (?2 IS NULL OR dataset_id = ?2)
            AND (?3 IS NULL OR state = ?3) AND (?4 IS NULL OR id < ?4)
          ORDER BY id DESC LIMIT ?5`,
      )
      .bind(
        filter.recipe ?? null,
        filter.dataset ?? null,
        filter.state ?? null,
        filter.before ?? null,
        filter.limit + 1,
      )
      .all<StampRow>()
  ).results;
  const more = rows.length > filter.limit;
  const stamps = more ? rows.slice(0, filter.limit) : rows;
  return { stamps, nextBefore: more ? (stamps[stamps.length - 1]?.id ?? null) : null };
}

// --- The queue and the dry run ----------------------------------------------------------------------------

/** A dataset that is eligible and whose newest version has no live or succeeded stamp for the recipe's tuple and input. */
export interface Candidate {
  dataset_id: string;
  version: string;
  tag: string;
}

type CandidateScope = Exclude<PipelineRecompute, "none">;

// Anchor the latest version on the dataset so SQLite can seek the full dataset/version/recipe index prefix.
const NO_TERMINAL_RUN_SQL = `NOT EXISTS (
                SELECT 1 FROM compute_pipeline_stamps r
                  LEFT JOIN compute_jobs j ON j.id = r.job_id
                 WHERE r.dataset_id = d.dataset_id AND r.recipe = ?2 AND r.input = ?8
                   AND (r.state = 'succeeded' OR (r.state = 'failed' AND r.refusal_code = '${NOTHING_TO_PROCESS_WORD}'))
                   AND (j.image_digest IS NULL OR j.image_digest NOT IN (SELECT value FROM json_each(?9)))
                   AND r.version = ${VERSION_TAG_SQL(`(${NEWEST_VERSION_SQL("d")})`)})`;

const RETRY_INTERRUPTION_SQL = [...PIPELINE_INTERRUPTION_WORDS, "runner_lost"]
  .map((word) => `'${word}'`)
  .join(", ");

const interruptionStampsSql = (tuple: string): string => `SELECT 1 FROM compute_pipeline_stamps i
                 WHERE ${tuple}
                   AND i.state = 'failed' AND i.refusal_code IN (${RETRY_INTERRUPTION_SQL})`;

/** Whether the stamp history of a tuple (matched against alias i) reaches the automatic retry hold. */
export const pipelineInterruptionHeldSql = (tuple: string): string =>
  `EXISTS (${interruptionStampsSql(tuple)} LIMIT 1 OFFSET ${PIPELINE_INTERRUPTION_HOLD - 1})`;

const CANDIDATE_INTERRUPTION_TUPLE = `i.dataset_id = d.dataset_id AND i.recipe = ?2 AND i.recipe_version = ?3
                   AND i.engine = ?4 AND i.input = ?8
                   AND i.version = ${VERSION_TAG_SQL(`(${NEWEST_VERSION_SQL("d")})`)}`;

/**
 * The candidate statement, over a predicate (`eligible`): the eligible datasets whose newest version has no live
 * or succeeded stamp for the tuple, no `nothing_to_process` stamp for it (#2065), and whose failures are inside
 * the cooldown, cap and interruption bounds. `?1` the cursor,
 * `?2` recipe, `?3` recipe version, `?4` engine, `?5` page size, `?6` the cooldown, `?7` the cap, `?8` the
 * input (a dataset a Zarr run has stamped is still a candidate of the BIDS run, and the other way round),
 * and ?9 for new only, the revoked digests as a JSON array.
 * Built at module load for each predicate and scope: a call picks one with
 * {@link pipelineCandidatesSql}.
 */
const candidateTermsSql = (eligible: string): string => `${eligible}
              AND NOT EXISTS (
                SELECT 1 FROM compute_pipeline_stamps s
                 WHERE s.dataset_id = d.dataset_id AND s.recipe = ?2 AND s.recipe_version = ?3
                   AND s.engine = ?4 AND s.input = ?8 AND s.state IN ('dispatched', 'succeeded')
                   AND s.version = ${VERSION_TAG_SQL(`(${NEWEST_VERSION_SQL("s")})`)})
              AND NOT EXISTS (
                SELECT 1 FROM compute_pipeline_stamps n
                 WHERE n.dataset_id = d.dataset_id AND n.recipe = ?2 AND n.recipe_version = ?3
                   AND n.engine = ?4 AND n.input = ?8 AND n.state = 'failed'
                   AND n.refusal_code = '${NOTHING_TO_PROCESS_WORD}'
                   AND n.version = ${VERSION_TAG_SQL(`(${NEWEST_VERSION_SQL("n")})`)})
              AND NOT EXISTS (
                SELECT 1 FROM compute_pipeline_stamps f
                 WHERE f.dataset_id = d.dataset_id AND f.recipe = ?2 AND f.recipe_version = ?3
                   AND f.engine = ?4 AND f.input = ?8 AND f.state = 'failed'
                   AND ${COUNTS_AS_FAILURE_SQL("f")}
                   AND f.updated_at >= datetime('now', ?6)
                   AND f.version = ${VERSION_TAG_SQL(`(${NEWEST_VERSION_SQL("f")})`)})
              AND (
                SELECT COUNT(*) FROM compute_pipeline_stamps c
                 WHERE c.dataset_id = d.dataset_id AND c.recipe = ?2 AND c.recipe_version = ?3
                   AND c.engine = ?4 AND c.input = ?8 AND c.state = 'failed'
                   AND ${COUNTS_AS_FAILURE_SQL("c")}
                   AND c.version = ${VERSION_TAG_SQL(`(${NEWEST_VERSION_SQL("c")})`)}) < ?7
              AND NOT EXISTS (${interruptionStampsSql(CANDIDATE_INTERRUPTION_TUPLE)}
                   AND i.updated_at >= datetime('now', '-${PIPELINE_INTERRUPTION_BACKOFF_MINUTES} minutes'))
              AND NOT ${pipelineInterruptionHeldSql(CANDIDATE_INTERRUPTION_TUPLE)}`;

const candidatesSql = (
  eligible: string,
  scope: CandidateScope,
  stagingColumns = `,
                  (${NEWEST_VERSION_SQL("d", "total_files")}) AS newest_total_files`,
): string => `SELECT ${PIPELINE_ROW_COLUMNS},
                  (${NEWEST_VERSION_SQL("d")}) AS newest_version${stagingColumns}
             FROM datasets d
            WHERE d.dataset_id > ?1
              AND ${candidateTermsSql(eligible)}${scope === "new" ? `\n              AND ${NO_TERMINAL_RUN_SQL}` : ""}
            ORDER BY d.dataset_id LIMIT ?5`;

/** The candidate statement with the production eligibility predicate. */
export const PIPELINE_CANDIDATES_SQL = candidatesSql(PIPELINE_ELIGIBLE_SQL, "all");

/** The candidate statement of a recognized non-production environment: the widened predicate (the compute fixture). */
export const PIPELINE_CANDIDATES_SQL_NONPROD = candidatesSql(PIPELINE_ELIGIBLE_SQL_NONPROD, "all");

const candidateStatements = {
  production: { all: PIPELINE_CANDIDATES_SQL, new: candidatesSql(PIPELINE_ELIGIBLE_SQL, "new") },
  nonprod: {
    all: PIPELINE_CANDIDATES_SQL_NONPROD,
    new: candidatesSql(PIPELINE_ELIGIBLE_SQL_NONPROD, "new"),
  },
};

const runnerCandidateStatements = {
  production: {
    all: candidatesSql(PIPELINE_ELIGIBLE_SQL, "all", ""),
    new: candidatesSql(PIPELINE_ELIGIBLE_SQL, "new", ""),
  },
  nonprod: {
    all: candidatesSql(PIPELINE_ELIGIBLE_SQL_NONPROD, "all", ""),
    new: candidatesSql(PIPELINE_ELIGIBLE_SQL_NONPROD, "new", ""),
  },
};

export function runnerCandidatesSql(
  env: Pick<Bindings, "ENVIRONMENT">,
  scope: CandidateScope,
): string {
  return runnerCandidateStatements[isNonProductionEnv(env) ? "nonprod" : "production"][scope];
}

/** The candidate statement an environment runs: the widened one only when `ENVIRONMENT` is recognized as not production. */
export function pipelineCandidatesSql(
  env: Pick<Bindings, "ENVIRONMENT">,
  scope: CandidateScope = "all",
): string {
  return candidateStatements[isNonProductionEnv(env) ? "nonprod" : "production"][scope];
}

// Mirror dataTagForVersion: after normalization, either "latest" or three nonempty ASCII digit groups.
const COUNTABLE_VERSION_SQL = `EXISTS (
  SELECT 1 FROM (
    SELECT ${VERSION_TAG_SQL("dv.version")} AS tag, dv.total_files
      FROM dataset_versions dv WHERE dv.dataset_id = d.dataset_id
     ORDER BY dv.created_at DESC, dv.id DESC LIMIT 1
  ) newest
  WHERE (newest.total_files IS NULL OR newest.total_files <= ${PIPELINE_MANIFEST_MAX_ENTRIES})
    AND length(tag) <= ${COMPUTE_DATA_TAG_MAX} AND instr(tag, char(0)) = 0
    AND (tag = 'latest' OR (
      tag GLOB 'v[0-9]*.[0-9]*.[0-9]*'
      AND substr(tag, 2) NOT GLOB '*[^0-9.]*'
      AND length(tag) - length(replace(tag, '.', '')) = 2
    ))
)`;

const recomputeCountSql = (eligible: string) => `SELECT COUNT(*) AS all_count,
       COALESCE(SUM(CASE WHEN ${NO_TERMINAL_RUN_SQL} THEN 1 ELSE 0 END), 0) AS new_count
  FROM datasets d WHERE ${candidateTermsSql(eligible)} AND ${COUNTABLE_VERSION_SQL}`;

const countStatements = {
  production: recomputeCountSql(PIPELINE_ELIGIBLE_SQL),
  nonprod: recomputeCountSql(PIPELINE_ELIGIBLE_SQL_NONPROD),
};

export function pipelineRecomputeCountSql(env: Pick<Bindings, "ENVIRONMENT">): string {
  return countStatements[isNonProductionEnv(env) ? "nonprod" : "production"];
}

const retryCooldown = `-${RETRY_COOLDOWN_DAYS} days`;

/** Catalog counts for runnable compiled recipes offered on the Tapis queue's input. */
export async function recomputeCounts(
  env: Pick<Bindings, "DB" | "ENVIRONMENT">,
  manifest: ReleaseManifest,
  revoked: readonly string[],
): Promise<Array<{ recipe: string; input: RecipeInput; new: number; all: number }>> {
  const counts = [];
  const input = defaultInput("tapis");
  const revokedJson = JSON.stringify(revoked);
  for (const traits of RECIPE_TRAITS) {
    if (
      !Object.hasOwn(manifest.recipes, traits.name) ||
      !recipeRunsOn(traits, "tapis") ||
      placeholderRefusal(traits) !== null ||
      !recipeRunsInput(traits, input, "tapis")
    )
      continue;
    const entry = manifest.recipes[traits.name];
    if (!entry?.inputs.includes(input)) continue;
    const row = await env.DB.prepare(pipelineRecomputeCountSql(env))
      // Reuse the queue's parameter slots. The count has neither the cursor (?1) nor the limit (?5).
      .bind(
        null,
        traits.name,
        entry.version,
        entry.engine,
        null,
        retryCooldown,
        MAX_FAILED_ATTEMPTS,
        input,
        revokedJson,
      )
      .first<{ all_count: number; new_count: number }>();
    if (!row) throw new Error("The pipeline recompute count returned no row.");
    counts.push({ recipe: traits.name, input, new: row.new_count, all: row.all_count });
  }
  return counts;
}

/**
 * The eligible datasets a recipe has not been run over at the newest version, over one input (`bids`, the
 * input of the Tapis queue, unless a caller names another), by id, at most `limit`.
 * The SQL selects (the predicate and the absence of a live or succeeded stamp); the TypeScript re-checks
 * every row it returns, and a version with no data-plane tag is skipped. A dataset the sync has not
 * caught up with is not a candidate: its open stamp holds the tuple. A tuple whose stamp FAILED is not a
 * candidate for {@link RETRY_COOLDOWN_DAYS} days after the failure, nor once it has failed
 * {@link MAX_FAILED_ATTEMPTS} times (a refusal is not a failure: the pool's word is not the dataset's),
 * decided in the SQL so that failing datasets at the head of the order do not fill the page. A dataset that is
 * refused or deferred only at dispatch, when its tag's commit is read (ADR 0143), is still a candidate: the
 * queue asks for {@link PIPELINE_RUN_EXTRA_TRIES} more than its room and passes over it.
 *
 * Which predicate is the environment's: the production one unless `env.ENVIRONMENT` is recognized as not
 * production, where the compute fixture is let through as well (plan S1); the statement and the re-check
 * take the same decision.
 *
 * A signal recipe over Zarr must use `runnerCandidates` and skip an unsized serving index before claiming a stamp.
 * A named dispatch refuses `index_unsized` after it claims, and the candidate terms keep refused stamps eligible,
 * so otherwise a queue would reclaim that dataset on every run.
 */
export async function pipelineCandidates(
  env: Pick<Bindings, "DB" | "ENVIRONMENT">,
  recipe: ComputeRecipe,
  limit: number,
  after = "",
  input: RecipeInput = defaultInput("tapis"),
  scope: CandidateScope = "all",
  revoked: readonly string[] = [],
): Promise<Candidate[]> {
  if (input === "zarr" && recipeWritesSignals(recipe)) {
    throw new RangeError("a signal recipe is not queued over the Zarr input");
  }
  return readCandidates(
    env,
    recipe,
    limit,
    after,
    input,
    pipelineCandidatesSql(env, scope),
    scope,
    revoked,
  );
}

/** Zarr candidates share the tuple and recompute terms, with no BIDS staging limit. */
export function runnerCandidates(
  env: Pick<Bindings, "DB" | "ENVIRONMENT">,
  recipe: ComputeRecipe,
  limit: number,
  after: string,
  scope: CandidateScope,
  revoked: readonly string[],
): Promise<Candidate[]> {
  return readCandidates(
    env,
    recipe,
    limit,
    after,
    defaultInput("runner"),
    runnerCandidatesSql(env, scope),
    scope,
    revoked,
  );
}

async function readCandidates(
  env: Pick<Bindings, "DB" | "ENVIRONMENT">,
  recipe: ComputeRecipe,
  limit: number,
  after: string,
  input: RecipeInput,
  statement: string,
  scope: CandidateScope,
  revoked: readonly string[],
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  let cursor = after;
  const scopeBinds = scope === "new" ? [JSON.stringify(revoked)] : [];
  // A page may hold rows skipped for want of a tag; read on until the limit or the end.
  for (let page = 0; page < 20 && out.length < limit; page++) {
    const rows = (
      await env.DB.prepare(statement)
        .bind(
          cursor,
          recipe.name,
          recipe.version,
          recipe.engine,
          Math.max(limit, 25),
          retryCooldown,
          MAX_FAILED_ATTEMPTS,
          input,
          ...scopeBinds,
        )
        .all<PipelineRow & { newest_version: string | null; newest_total_files?: number | null }>()
    ).results;
    if (rows.length === 0) break;
    for (const row of rows) {
      cursor = row.dataset_id;
      if (out.length >= limit) break;
      if (!isPipelineEligible(row, env) || row.newest_version === null) continue;
      // A version no launcher can stage (no data-plane tag, or a manifest over the bound) is never a
      // candidate: it would be refused again on every run and hold a place in the queue for good.
      const tag = dataTagForVersion(row.newest_version);
      if (tag === null) continue;
      if (
        typeof row.newest_total_files === "number" &&
        row.newest_total_files > PIPELINE_MANIFEST_MAX_ENTRIES
      ) {
        continue;
      }
      out.push({ dataset_id: row.dataset_id, version: row.newest_version, tag });
    }
    if (rows.length < Math.max(limit, 25)) break;
  }
  return out;
}

// --- The dry run ---------------------------------------------------------------------------------------------

export interface DryRunInput {
  recipe: string;
  /** One dataset (and optionally a version), or none for the queue. */
  datasetId?: string;
  version?: string;
  /** For the queue: how many datasets to list. */
  limit?: number;
  /** Who the run would be for; `tapis` when absent. */
  executor?: RecipeExecutor;
  /** What the run would read; the executor's default when absent (`defaultInput`). */
  input?: RecipeInput;
  releaseDigest?: string;
}

export interface DryRunConfig {
  /** `computeEnabled`: a real run needs it. */
  compute_enabled: boolean;
  /** `COMPUTE_RUNTIME_IMAGE` is a digest-pinned reference. */
  runtime_image: boolean;
  release: "none" | "ok" | "unavailable";
  /** The service account exists, is approved and is a service. */
  pipelines_account: boolean;
  /** `computeRunnersEnabled`: a runner run needs it. Present only in the dry run of a runner run. */
  runners_enabled?: boolean;
  /**
   * `tapisSubmitConfigured`: a Tapis run needs it (`tapis_unconfigured`). Present only in the dry run of a
   * Tapis run, as `runners_enabled` is only in a runner's.
   */
  tapis_configured?: boolean;
}

export type DryRunResult =
  | {
      ok: false;
      code: "recipe_unknown" | "recipe_placeholder" | "invalid_spec";
      /** For `invalid_spec`: the field that is invalid, when the refusal names one (`input`). */
      field?: string;
    }
  | {
      ok: true;
      recipe: string;
      /** Who the run would be for. */
      executor: RecipeExecutor;
      /** What the run would read. */
      input: RecipeInput;
      /** The room under the runners' live cap for one named dataset. */
      runner_room?: RunnerRoom;
      /** What the hold of one job is, in milli-SU; 0 for a runner job, which has none. */
      estimate_milli_per_job: number;
      /** The same for every dataset listed. */
      estimate_milli_total: number;
      config: DryRunConfig;
      /** For a run over the eligible queue, the scope this release applies. */
      recompute?: PipelineRecompute;
      /** Runner candidates skipped because the serving index could not size their stores. */
      unsized?: number;
      /** Runner queue candidates skipped during preview, counted by refusal word. */
      skipped?: Partial<Record<PipelineRefusal, number>>;
      /**
       * The datasets a run would dispatch (a named dataset that would be refused is not here). Each runner
       * dataset carries the memory its job would be granted (`memory_mb`, MiB) and whether it was sized from the
       * dataset's serving index or is the registry's figure (`memory_basis`, ADR 0163).
       */
      would_dispatch: Array<{
        dataset_id: string;
        version: string;
        memory_mb?: number;
        memory_basis?: "sized" | "registry";
      }>;
      /**
       * The Tapis room includes the daily, live and tenant counts and the binding limit. The runner queue
       * reports its pool's live slots and cap. A preview stops before reading room when the release
       * is unavailable, omits the recipe, disables recompute or holds the tuple.
       */
      room?:
        | RunnerRoom
        | {
            daily_left: number;
            live_left: number;
            tenant_left: number;
            limited_by: ComputePipelineLimitedBy;
          };
      /**
       * Why a named dataset would be refused, or the count of the catalog's datasets that fail each term
       * of the predicate, over every dataset the queue read. A dataset fails every term it fails, so the
       * counts add up to more than the number of datasets.
       */
      blocked?: {
        code: string;
        blocked_by: PipelineTermId[];
        version?: string;
        memory_mb?: number;
      };
      blocked_by_term?: Record<string, number>;
    };

/** A live or succeeded stamp for the tuple of a recipe over one dataset version and input: the claim would be refused. */
const liveStamp = (
  db: D1Database,
  datasetId: string,
  tag: string,
  recipe: ComputeRecipe,
  input: RecipeInput,
  rerun = false,
) =>
  db
    .prepare(
      `SELECT 1 FROM compute_pipeline_stamps
        WHERE dataset_id = ?1 AND version = ?2 AND recipe = ?3 AND recipe_version = ?4
          AND engine = ?5 AND input = ?6 AND state IN ('dispatched'${rerun ? "" : ", 'succeeded'"})`,
    )
    .bind(datasetId, tag, recipe.name, recipe.version, recipe.engine, input)
    .first();

/**
 * The dry run of a runner run over ONE named dataset: the very verdict a run would give (`resolveRun`, a live
 * stamp for the tuple, the runners' live cap), with no estimate (a runner job has no hold) and the runners'
 * room in place of the daily cap and the tenant ceiling, which a runner job does not meet.
 */
async function runnerDryRun(
  env: Bindings,
  recipe: ComputeRecipe,
  base: {
    ok: true;
    recipe: string;
    executor: RecipeExecutor;
    input: RecipeInput;
    estimate_milli_per_job: number;
    config: DryRunConfig;
  },
  input: DryRunInput,
  room: RunnerRoom,
): Promise<DryRunResult> {
  const db = env.DB;
  const datasetId = input.datasetId as string;
  const shown = { ...base, runner_room: room, estimate_milli_total: 0 };
  const resolved = await resolveRun(db, datasetId, input.version, recipe, env, base.input);
  if (!resolved.ok) {
    return {
      ...shown,
      would_dispatch: [],
      blocked: {
        code: resolved.code,
        blocked_by: resolved.extra.blockedBy ?? [],
        ...(resolved.extra.version === undefined ? {} : { version: resolved.extra.version }),
        ...(resolved.extra.reason === undefined ? {} : { reason: resolved.extra.reason }),
      },
    };
  }
  const blocked = (code: string, memoryMb?: number) => ({
    ...shown,
    would_dispatch: [],
    blocked: {
      code,
      blocked_by: [] as PipelineTermId[],
      version: resolved.tag,
      ...(memoryMb === undefined ? {} : { memory_mb: memoryMb }),
    },
  });
  if (
    await liveStamp(
      db,
      datasetId,
      resolved.tag,
      recipe,
      base.input,
      input.releaseDigest !== undefined,
    )
  ) {
    return blocked("live_attempt_exists");
  }
  if (room.live_left <= 0) return blocked("over_concurrency");
  // A signal recipe over an index that does not size every store is refused by the run (card SIG1c).
  if (signalSizing(recipe, base.input, resolved.storeSizes).kind === "unsized") {
    return blocked(INDEX_UNSIZED_WORD);
  }
  // The memory the job would be granted and held against a registration: the run's own figure (ADR 0163).
  const memory = await readRecipeMemory(db, recipe, base.input, resolved.storeSizes);
  if (memory.basis === "needs_runner") return blocked("needs_runner_memory", memory.memoryMb);
  return {
    ...shown,
    would_dispatch: [
      {
        dataset_id: datasetId,
        version: resolved.tag,
        ...(memory.memoryMb === undefined
          ? {}
          : { memory_mb: memory.memoryMb, memory_basis: memory.basis }),
      },
    ],
  };
}

/** The most dataset rows the dry run reads to count what blocks each term. */
const DRY_RUN_SCAN_ROWS = 5000;

/** Live prerequisites as shown in the preview. */
export async function pipelineDryRunConfig(
  env: Bindings,
  release: "fallback" | "release" | "refused",
  executor: RecipeExecutor,
  releaseDigest?: string,
): Promise<DryRunConfig> {
  return {
    compute_enabled: computeEnabled(env),
    runtime_image:
      releaseDigest === undefined ? readRuntimeImage(env).state === "ok" : release === "release",
    release: release === "fallback" ? "none" : release === "release" ? "ok" : "unavailable",
    pipelines_account: (await pipelinesAccountId(env.DB)) !== null,
    ...(executor === "runner"
      ? { runners_enabled: computeRunnersEnabled(env) }
      : { tapis_configured: tapisSubmitConfigured(env) }),
  };
}

/**
 * Preview the run without a stamp, job or hold. A named run checks the dataset and its tuple.
 * The Tapis queue shows estimated SU and ineligibility counts.
 */
export async function pipelineDryRun(env: Bindings, input: DryRunInput): Promise<DryRunResult> {
  if (input.releaseDigest !== undefined && input.datasetId === undefined)
    return { ok: false, code: "invalid_spec", field: "release" };
  const traits = recipeTraits(input.recipe);
  if (traits === null) return { ok: false, code: "recipe_unknown" };
  const executor = input.executor ?? "tapis";
  if (executor === "runner" && input.datasetId === undefined)
    return { ok: false, code: "invalid_spec", field: "executor" };
  // The route refuses these in its own words; a direct caller meets the boundary here. The executor is asked
  // before the placeholder, as `dispatchPipelineJob` asks it.
  if (!recipeRunsOn(traits, executor)) {
    return { ok: false, code: "invalid_spec", field: "executor" };
  }
  const placeholder = placeholderRefusal(traits);
  if (placeholder !== null) return { ok: false, code: placeholder };
  const recipeInput = input.input ?? defaultInput(executor);
  if (!recipeRunsInput(traits, recipeInput, executor)) {
    return { ok: false, code: "invalid_spec", field: "input" };
  }
  const db = env.DB;
  const { policy, release: current } = await dispatchReleaseWithPolicy(env, input.releaseDigest);
  const recipe = current.kind === "refused" ? null : effectiveRecipe(input.recipe, current);
  if (current.kind === "fallback" && recipe === null) return { ok: false, code: "recipe_unknown" };
  // A runner job is never priced (`estimateSuMilli` is not called for it).
  const perJob = executor === "runner" || recipe === null ? 0 : recipeEstimateMilli(recipe);
  const config = await pipelineDryRunConfig(env, current.kind, executor, input.releaseDigest);
  const base = {
    ok: true as const,
    recipe: traits.name,
    executor,
    input: recipeInput,
    estimate_milli_per_job: perJob,
    config,
    ...(input.datasetId === undefined && (current.kind === "fallback" || "recompute" in current)
      ? { recompute: current.kind === "fallback" ? ("all" as const) : current.recompute }
      : {}),
  };
  if (base.recompute === "none") {
    return {
      ...base,
      estimate_milli_total: 0,
      would_dispatch: [],
      blocked: { code: "recompute_none", blocked_by: [] },
    };
  }
  if (recipe === null) {
    return {
      ...base,
      estimate_milli_total: 0,
      would_dispatch: [],
      blocked: {
        code: current.kind === "refused" ? current.word : "recipe_not_in_release",
        blocked_by: [],
      },
    };
  }
  if (input.releaseDigest !== undefined) {
    const code = !config.compute_enabled
      ? "compute_disabled"
      : config.runners_enabled === false
        ? "runners_disabled"
        : !config.pipelines_account
          ? "pipelines_account_missing"
          : null;
    if (code)
      return {
        ...base,
        estimate_milli_total: 0,
        would_dispatch: [],
        blocked: { code, blocked_by: [] },
      };
  }
  if (!recipeRunsInput(recipe, recipeInput, executor)) {
    return { ok: false, code: "invalid_spec", field: "input" };
  }
  const releaseDigest = current.kind === "release" ? current.object.image.digest : null;
  if (await tupleHeld(db, recipe, recipeInput, releaseDigest)) {
    return {
      ...base,
      estimate_milli_total: 0,
      would_dispatch: [],
      blocked: { code: "registry_drift", blocked_by: [] },
    };
  }

  // The caps, read as a live run reads them.
  if (executor === "runner") {
    return runnerDryRun(
      env,
      recipe,
      base,
      input,
      await runnerRoom(db, policy, poolOfRecipe(recipe)),
    );
  }
  const caps = await pipelineRoom(db, policy, poolOfRecipe(recipe));

  if (input.datasetId !== undefined) {
    // A named dataset is bounded by the live cap and only counted by the daily one (see `dispatchEligible`).
    const named = {
      ...caps,
      limited_by:
        caps.live_left <= 0
          ? ("live_cap" as const)
          : caps.tenant_left <= 0
            ? ("tenant" as const)
            : ("limit" as const),
    };
    const resolved = await resolveRun(db, input.datasetId, input.version, recipe, env, recipeInput);
    if (!resolved.ok) {
      return {
        ...base,
        room: named,
        estimate_milli_total: 0,
        would_dispatch: [],
        blocked: {
          code: resolved.code,
          blocked_by: resolved.extra.blockedBy ?? [],
          ...(resolved.extra.version === undefined ? {} : { version: resolved.extra.version }),
          ...(resolved.extra.reason === undefined ? {} : { reason: resolved.extra.reason }),
        },
      };
    }
    const live = await liveStamp(db, input.datasetId, resolved.tag, recipe, recipeInput);
    if (live) {
      return {
        ...base,
        room: named,
        estimate_milli_total: 0,
        would_dispatch: [],
        blocked: { code: "live_attempt_exists", blocked_by: [], version: resolved.tag },
      };
    }
    if (caps.live_left <= 0) {
      return {
        ...base,
        room: named,
        estimate_milli_total: 0,
        would_dispatch: [],
        blocked: { code: "over_concurrency", blocked_by: [], version: resolved.tag },
      };
    }
    // The tenant ceiling, worded after the class cap as a refused hold is.
    if (caps.tenant_left <= 0) {
      return {
        ...base,
        room: named,
        estimate_milli_total: 0,
        would_dispatch: [],
        blocked: { code: "platform_busy", blocked_by: [], version: resolved.tag },
      };
    }
    return {
      ...base,
      room: named,
      estimate_milli_total: perJob,
      would_dispatch: [{ dataset_id: input.datasetId, version: resolved.tag }],
    };
  }

  const room = clampRun(input.limit ?? 20, caps);
  const candidates =
    room.attempts > 0
      ? await pipelineCandidates(
          env,
          recipe,
          room.attempts,
          "",
          recipeInput,
          base.recompute,
          policy.pipelines.revoked,
        )
      : [];
  // Everything else: what the datasets that are not eligible fail, counted per term.
  const rows = (
    await db
      .prepare(`SELECT ${PIPELINE_ROW_COLUMNS} FROM datasets d ORDER BY d.dataset_id LIMIT ?1`)
      .bind(DRY_RUN_SCAN_ROWS)
      .all<PipelineRow>()
  ).results;
  const blockedByTerm: Record<string, number> = Object.fromEntries(
    pipelineTermsFor(env).map((t) => [t.id, 0]),
  );
  for (const row of rows) {
    for (const term of failedPipelineTerms(row, env))
      blockedByTerm[term] = (blockedByTerm[term] ?? 0) + 1;
  }
  return {
    ...base,
    room: {
      daily_left: room.daily_left,
      live_left: room.live_left,
      tenant_left: room.tenant_left,
      limited_by: room.limited_by,
    },
    estimate_milli_total: perJob * candidates.length,
    would_dispatch: candidates.map((c) => ({ dataset_id: c.dataset_id, version: c.tag })),
    blocked_by_term: blockedByTerm,
  };
}

// --- The room a run has --------------------------------------------------------------------------------------

/** The pool a recipe's jobs are held in, from the partition its job asks for. */
export const poolOfRecipe = (recipe: Pick<RecipeTraits, "partition">): ComputePool =>
  PARTITIONS[recipe.partition as PartitionName].pool;

/**
 * Pipeline jobs made today (UTC): `created_at` is `datetime('now')`, so a day starts at `date('now')`. The
 * daily cap paces spending and Tapis use, so it counts `accounting = 'su'` jobs only: a runner job is the
 * runners' cap's (ADR 0121).
 */
export const PIPELINE_JOBS_TODAY_SQL = `SELECT COUNT(*) AS n FROM compute_jobs
  WHERE source = 'pipeline' AND accounting = 'su' AND created_at >= date('now')`;

const countOf = async (db: D1Database, sql: string, ...binds: unknown[]): Promise<number> =>
  (
    await db
      .prepare(sql)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n ?? 0;

/** Pipeline jobs made today (UTC), across every recipe and every pool, whoever dispatched them. */
export const pipelineJobsToday = (db: D1Database): Promise<number> =>
  countOf(db, PIPELINE_JOBS_TODAY_SQL);

/** What is left of NEMAR's pipelines' two caps, read from the owner's policy, for one pool. */
export interface PipelineRoom {
  /** `pipelines.dailyJobCap` minus the pipeline jobs made today, never below 0. */
  daily_left: number;
  /** `pipelines.maxLiveJobs` of the pool minus the pipeline jobs live in it, never below 0. */
  live_left: number;
  /**
   * The slots the pipelines' class could take under the tenant ceiling (`tenantRoom`), never below 0: the
   * ceiling less everything occupied less the slots the other classes' floors are still owed.
   */
  tenant_left: number;
}

/**
 * The room the pipelines have in a pool right now: the one reading of both caps, used by the daily
 * dispatcher, an administrator's run and the dry run. The live count is the statement the hold guards on
 * (`PIPELINE_LIVE_JOBS_SQL`), so the room that is read is the room that is enforced; the daily count
 * is a read and nothing more (a clamp, never a guard: see {@link dispatchEligible}). The tenant room is
 * the guard's own arithmetic over one read of the tenant counts (`TENANT_COUNTS_SQL`, which scans the table
 * for orphans), read once per call.
 *
 * `PIPELINE_JOBS_TODAY_SQL` is a full scan of `compute_jobs` (no index serves a count by `created_at`
 * over every account), so a caller that has the day's count already passes it as `today` and the scan is
 * not made again: the daily dispatcher counts once per tick, and `dispatchEligible` is handed the room
 * it computed instead of reading its own.
 */
export async function pipelineRoom(
  db: D1Database,
  policy: ComputePolicy,
  pool: ComputePool,
  today?: number,
): Promise<PipelineRoom> {
  const madeToday = today ?? (await pipelineJobsToday(db));
  const live = await countOf(db, PIPELINE_LIVE_JOBS_SQL, pool);
  return {
    daily_left: Math.max(0, policy.pipelines.dailyJobCap - madeToday),
    live_left: Math.max(0, policy.pipelines.maxLiveJobs[pool] - live),
    tenant_left: tenantRoom(await tenantFacts(db, policy), "pipelines"),
  };
}

/** What is left of the runners' live cap in one pool (ADR 0121): the room a runner run is enforced against. */
export interface RunnerRoom {
  /** `runners.maxLiveJobs` of the pool minus the live runner jobs in it, never below 0. */
  live_left: number;
  /** The owner's cap for the pool (the policy's default when it names none). */
  live_cap: number;
}

/**
 * The room the runners have in a pool right now. The live count is the statement the runner job's own INSERT
 * guards on (`RUNNER_LIVE_JOBS_SQL`), so the room that is read is the room that is enforced. Neither the
 * daily cap nor the tenant ceiling is read: a runner job holds no Tapis slot and spends no allocation.
 */
export async function runnerRoom(
  db: D1Database,
  policy: ComputePolicy,
  pool: ComputePool,
): Promise<RunnerRoom> {
  const cap = runnersPolicyOf(policy).maxLiveJobs[pool];
  const live = await countOf(db, RUNNER_LIVE_JOBS_SQL, pool);
  return { live_left: Math.max(0, cap - live), live_cap: cap };
}

/** How many datasets one run may try, and what bounded it. */
export interface RunRoom extends PipelineRoom {
  /** `min(limit, per-invocation bound, daily_left, live_left, tenant_left)`. */
  attempts: number;
  limited_by: ComputePipelineLimitedBy;
}

/**
 * The number of datasets a run over the eligible ones may try: the smallest of what was asked for, the
 * per-invocation bound (`COMPUTE_PIPELINE_RUN_PER_INVOCATION`: a Worker request cannot carry 100
 * dispatches, about 25 subrequests each, against 10,000 subrequests (SUBREQUESTS_PER_INVOCATION in
 * lib/invocation-budget.ts); set against a figure a tenth of that, the bound is now conservative), what is
 * left of the daily cap, what is left of the pool's live cap and what is left of the tenant ceiling for the
 * pipelines' class.
 * The same clamp serves the live run and the dry run, so a preview is what a run would do (the hold's own
 * guard still decides what is made, so a run that races another is refused there). On a tie the first of
 * `COMPUTE_PIPELINE_LIMITED_BY` is named (limit, per_invocation, daily_cap, live_cap, tenant), so a run that
 * ends at exactly the number it was asked for was not "limited".
 */
export function clampRun(limit: number, room: PipelineRoom): RunRoom {
  const candidates: Array<[ComputePipelineLimitedBy, number]> = [
    ["limit", limit],
    ["per_invocation", COMPUTE_PIPELINE_RUN_PER_INVOCATION],
    ["daily_cap", room.daily_left],
    ["live_cap", room.live_left],
    ["tenant", room.tenant_left],
  ];
  let [limited_by, attempts] = candidates[0] as [ComputePipelineLimitedBy, number];
  for (const [by, n] of candidates) {
    if (n < attempts) {
      attempts = n;
      limited_by = by;
    }
  }
  return { ...room, attempts, limited_by };
}

/** The word a run stops with when a cap, and not its own limit, ended it; null for the bound or the limit. */
export const stopWordOf = (by: ComputePipelineLimitedBy): PipelineRefusal | null =>
  by === "live_cap"
    ? "over_concurrency"
    : by === "daily_cap"
      ? "daily_cap_reached"
      : by === "tenant"
        ? "platform_busy"
        : null;

// --- A run over the queue ---------------------------------------------------------------------------------------

/** The refusals that would repeat for the next dataset, so a run over the queue stops at the first. */
const STOPS_A_RUN: ReadonlySet<PipelineRefusal> = new Set<PipelineRefusal>([
  "compute_disabled",
  "runtime_unavailable",
  "release_unavailable",
  "recompute_none",
  "release_revoked",
  "recipe_not_in_release",
  "pipelines_account_missing",
  // The same for every dataset: no Tapis job can be submitted from this Worker.
  "tapis_unconfigured",
  "invalid_spec",
  "insufficient_balance",
  "platform_budget_exhausted",
  "suspended",
  "over_concurrency",
  // The tenant ceiling is full for the pipelines' class: the next dataset meets the same count.
  "platform_busy",
  "create_failed",
]);

/**
 * The faults reading a tag's commit that every dataset meets alike, because they are the Worker's credentials and
 * not a repository's (ADR 0143): a run over the queue stops at the first. `github_unreadable` can be one
 * repository's (a renamed or empty one, an answer it alone gives), so the queue defers that dataset and moves on.
 */
export const SOURCE_COMMIT_CREDENTIAL_FAULTS: readonly string[] = Object.freeze([
  "no_github_credentials",
  "token_mint_failed",
]);

/** Whether a refusal would repeat for the next dataset, so a run over the queue stops at it. */
export function stopsTheRun(result: Extract<DispatchResult, { ok: false }>): boolean {
  if (result.code === "source_commit_deferred") {
    return SOURCE_COMMIT_CREDENTIAL_FAULTS.includes(result.reason ?? "");
  }
  return STOPS_A_RUN.has(result.code);
}

/**
 * How many candidates beyond its room a run over the queue may try. A dataset refused or deferred at dispatch
 * (a tag the repository lacks, `version_tag_absent`; one repository GitHub cannot answer, `source_commit_deferred`)
 * stays a candidate (ADR 0143 decision 3) and sorts where it sorts, so a run passes over it and tries the next
 * instead of counting it against its room; this bounds what one run spends on them (each costs a GitHub tag
 * lookup and a few statements). More refused datasets than this at the head of the order would still hold a
 * run, and each one is logged by name.
 */
export const PIPELINE_RUN_EXTRA_TRIES = 10;

export interface EligibleRun {
  results: DispatchResult[];
  dispatched: number;
  /** The refusal that stopped the run before the limit, if one did. */
  stoppedBy: PipelineRefusal | null;
  /** The room the run had and what bounded it; null when the run ended before it was read. */
  room: RunRoom | null;
}

/**
 * Dispatch a recipe over the next datasets it has not been run over: the stamps are synced first,
 * candidates are taken in dataset order, and every one goes through {@link dispatchPipelineJob}, so each
 * is checked again from its own row. A refusal that would repeat for the next dataset (a hold refused,
 * the switch off, no image, no account) stops the run; a refusal about one dataset does not.
 *
 * THE CAPS APPLY TO EVERY ACTOR. A run tries at most `min(limit, the per-invocation bound, daily_left,
 * live_left)` datasets (`clampRun`), read from the policy and the tables before it starts. When the
 * room is 0 nothing is tried and the run stops with `daily_cap_reached` or `over_concurrency`; when a
 * cap, and not the number asked for, ended a run that dispatched everything it tried, it stops with that
 * cap's word too (the per-invocation bound is no refusal: the run is asked again). The live cap is also a
 * guard inside every hold (`PIPELINE_LIVE_JOBS_GUARD_SQL`), so a run that raced another for the last slot
 * is refused there. The daily cap is only this read, a clamp and not a guard, for two reasons of P1:
 * `PIPELINE_JOBS_TODAY_SQL` is a full scan of `compute_jobs` (no index serves it), which a guard would
 * run inside every pipeline hold's write; and the ways around that (an account-bound count served by
 * `compute_jobs_account_created`, or a new index) need an account bind or a migration, which P1 has not.
 * So runs that race can together pass it: by up to (the number of racing runs minus 1) times
 * min(the per-invocation bound, the daily room, the live room), the bound of one run each time. The money
 * ceiling is a different fence: the pipelines pool's balance, enforced atomically by the same hold
 * (`HOLD_INSERT_SQL`; pipelines have no budget pool), though an overrun can push it below zero, so both
 * caps only pace spending. A single named dataset is bounded by the live guard and the pool's balance
 * and is only COUNTED by the daily cap, never refused by it (the owner ruled this for P1 and may override
 * later). An atomic daily guard, if wanted, belongs in P2 beside the tenant-ceiling guard, with an
 * account-bound count.
 */
export async function dispatchEligible(
  env: Bindings,
  input: {
    recipe: string;
    limit: number;
    actor: PipelineActor;
    after?: string;
    /** False when the caller has just synced the stamps itself (the cron, once for all its recipes). */
    sync?: boolean;
    /**
     * The room the caller has just read for this recipe's pool (`pipelineRoom`): used as it is, so the
     * day's count is not scanned a second time. Without it the run reads its own.
     */
    room?: PipelineRoom;
    releaseDigest?: string;
  },
  release?: CurrentRelease,
): Promise<EligibleRun> {
  const run: EligibleRun = { results: [], dispatched: 0, stoppedBy: null, room: null };
  const traits = recipeTraits(input.recipe);
  // An unknown recipe or a placeholder is refused here, once, before any sync or dataset read: the loop below never
  // meets either, so neither is among the words that stop it (`STOPS_A_RUN`).
  const stop = (word: PipelineRefusal): EligibleRun => {
    run.results.push(fail(word, ""));
    run.stoppedBy = word;
    return run;
  };
  if (input.releaseDigest !== undefined) {
    run.results.push(fail("invalid_spec", "", { field: "release" }));
    return { ...run, stoppedBy: "invalid_spec" };
  }
  if (traits === null) return stop("recipe_unknown");
  const offer =
    findRecipe(input.recipe) === null
      ? await dispatchReleaseWithPolicy(env, undefined, release)
      : undefined;
  if (offer?.release.kind === "fallback") return stop("recipe_unknown");
  const placeholder = placeholderRefusal(traits);
  if (placeholder !== null) return stop(placeholder);
  const unavailable = !computeEnabled(env)
    ? "compute_disabled"
    : !tapisSubmitConfigured(env)
      ? "tapis_unconfigured"
      : null;
  if (unavailable !== null) {
    // The stored pause is effective even without an executor. No image read is needed to refuse.
    const policy = offer?.policy ?? (await getPolicy(env.DB)).policy;
    return stop(policy.pipelines.release?.recompute === "none" ? "recompute_none" : unavailable);
  }
  const { release: current, policy } =
    offer ?? (await dispatchReleaseWithPolicy(env, undefined, release));
  if (current.kind === "refused") return stop(current.word);
  const recompute: PipelineRecompute = current.kind === "release" ? current.recompute : "all";
  if (recompute === "none") return stop("recompute_none");
  const recipe = effectiveRecipe(input.recipe, current);
  if (recipe === null)
    return stop(current.kind === "fallback" ? "recipe_unknown" : "recipe_not_in_release");
  // This queue is the Tapis executor's. The runner queue is dispatchRunnerEligible.
  const recipeInput = defaultInput("tapis");
  if (current.kind === "release" && !recipeRunsInput(recipe, recipeInput, "tapis")) {
    return stop("invalid_spec");
  }
  if (input.sync !== false) await syncPipelineStamps(env);
  const releaseDigest = current.kind === "release" ? current.object.image.digest : null;
  if (await tupleHeld(env.DB, recipe, recipeInput, releaseDigest)) return stop("registry_drift");
  const caps = input.room ?? (await pipelineRoom(env.DB, policy, poolOfRecipe(recipe)));
  const room = clampRun(input.limit, caps);
  run.room = room;
  if (room.attempts <= 0) {
    run.stoppedBy = stopWordOf(room.limited_by);
    return run;
  }
  try {
    // The room's worth of candidates and a bounded number more, tried until the room is filled: a dataset
    // refused or deferred at dispatch does not take a place of the room (ADR 0143).
    for (const candidate of await pipelineCandidates(
      env,
      recipe,
      room.attempts + PIPELINE_RUN_EXTRA_TRIES,
      input.after,
      recipeInput,
      recompute,
      policy.pipelines.revoked,
    )) {
      if (run.dispatched >= room.attempts) break;
      const result = await dispatchPipelineJob(
        env,
        {
          recipe: recipe.name,
          datasetId: candidate.dataset_id,
          version: candidate.tag,
          actor: input.actor,
          executor: "tapis",
          input: recipeInput,
        },
        current,
      );
      run.results.push(result);
      if (result.ok) {
        run.dispatched++;
      } else if (stopsTheRun(result)) {
        run.stoppedBy = result.code;
        break;
      }
    }
    // A cap ended the run, not the number asked for and not a refusal: say which cap.
    if (run.stoppedBy === null && run.dispatched >= room.attempts) {
      run.stoppedBy = stopWordOf(room.limited_by);
    }
  } catch (err) {
    // What was dispatched before the throw is real (jobs exist, holds are taken): the run reports it
    // instead of losing the count to the exception, and says it was cut short.
    console.error(
      `[compute-pipeline] run_failed recipe=${recipe.name} dispatched=${run.dispatched} error=${err instanceof Error ? err.name : "unknown"}`,
    );
    run.stoppedBy = "run_failed";
  }
  return run;
}
