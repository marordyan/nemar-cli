/**
 * The derivative store (portable compute, card V1b; ADR 0123 as amended 2026-11-16; plan D14): a finished
 * pipeline job's product becomes a keyed, retained derivative in a private bucket of its own.
 *
 *   `syncDerivatives`        one bounded pass: free what is due, key the stamps that have no derivative, copy,
 *                            and resolve the decided runs' `stored` checkpoint (`resolveDecidedStored`)
 *   `runComputeDerivativesCron`  the daily call: production only, one `syncDerivatives`; with
 *                            `COMPUTE_DERIVATIVES_CRON` anything but "1" a retention-only pass (expiry and the
 *                            cleanup of ended rows, no keying and no copying)
 *   `runComputeDerivativesTickCron`  the storing tick: production only, a smaller keying-and-copy pass every 30
 *                            minutes, and only when `COMPUTE_DERIVATIVES_CRON` is exactly "1"
 *   `promoteDerivative`      `canary` to `catalog` (an administrator), `catalog` to `published` (the owner only),
 *                            and every ancestor its `parent_key` chain names to at least that class
 *   `takedownDerivative`     the owner only: date one `canary` or `catalog` row now, so the next pass ends it
 *   `relocateDerivative`     an administrator: move one stored row from d/{key}/ into its folder of the public
 *                            store, one bounded step a call (card D3; ADR 0175 decision 5)
 *   `listDerivatives`, `getDerivativeView`   what an administrator reads
 *
 * THE RULES, each one deliberate:
 *  - DARK UNTIL BOUND. With the derivatives binding or its bucket name absent (or the results or records
 *    binding, or the S3 signer, which a copy needs) every entry point answers `derivatives_unavailable` and
 *    writes nothing. No compute switch is read: the binding is the store's switch, and the owner adds it in a
 *    reviewed change.
 *  - NO AUTOMATIC COPYING UNLESS THE OWNER SAYS SO. `COMPUTE_DERIVATIVES_CRON` (the owner's switch, ADR 0123
 *    amendment 2026-12-10) gates the crons' keying and copying: absent or anything but the exact string "1",
 *    the tick does nothing and the daily pass only expires what is due and cleans ended rows; storing is done
 *    with `POST /admin/compute/derivatives/sync` (a plain `syncDerivatives`, which reads no switch).
 *  - THE KEY IS THE CONTRACT'S. `derivativeKey` of `shared/contract/derivatives.ts`, from the stamp's own
 *    columns; the input digest of a Zarr input is RECOMPUTED here with `inputDigestV2`, or `inputDigestV3` for
 *    a record that states that scheme (ADR 0123, amendment 2026-12-04), and never the version 1 `inputDigest`,
 *    so nothing is ever keyed under version 1. A version 3 run that left stores unread is keyed, and its row
 *    and description say how many (`unread_stores`, `Partial`): it is a partial derivative. A first derivative stands: a second
 *    job with the same key adds nothing (`ON CONFLICT(key) DO NOTHING`), while that derivative is copying, stored,
 *    `catalog` or `published`. A key whose `canary` row FAILED or EXPIRED is not held for ever (card C2b, ADR 0148
 *    decision 10): a later stamp of it starts the same row again (`RESTORE_KEY_SQL`) once every object of the
 *    old life is deleted, unless the owner took it down (`taken_down_at`: a takedown is final), and the stamp
 *    that held it before is remembered as a duplicate held by the new one.
 *  - A STAMP IS KEYED ONLY WHEN EVERY CHECK OF THE ADR HOLDS (`keyStamp`, in the ADR's order). One that fails
 *    a check writes no derivative, is counted under its word and is remembered on its stamp
 *    (`derivative_skip`, migration 0197) so it is not read again; one whose records could not be read is left
 *    to the next call. A throw from the shared contract module ends that one stamp as unkeyable and never the
 *    sync.
 *  - IMMUTABLE, AND NEVER DELETED BY CODE WHEN PUBLISHED. Objects are copied once under d/<key>/, each
 *    checked against its source by size and etag. Only a `canary` or `catalog` row that is due, or whose
 *    dataset was deleted, is expired: its row is marked `expired` first (one guarded statement that never
 *    selects a `published` row), then its objects are deleted in bounded batches, and the row stays. No
 *    code lowers a class, deletes a row or writes a DOI.
 *  - IN PRODUCTION NOTHING DATES A STORED DERIVATIVE (ADR 0174). Storing and superseding date a row only
 *    outside production (`derivativeSql`, by `isExactProduction`); in production a row is due only once its
 *    dataset's deletion dates it.
 *  - BOUNDED. A call copies at most `maxObjects` objects (each copy is four subrequests: the source's head,
 *    the copy, the target's head and the count in D1), deletes at most `maxDeletes` keys (a budget of its own,
 *    so a large expiry cannot starve copying, and one R2 delete call takes up to 1,000 keys), and examines at
 *    most `DERIVATIVE_STAMPS_PER_CALL` stamps, because an invocation has a fixed subrequest allowance and the
 *    daily tick shares it. The storing tick (`runComputeDerivativesTickCron`, every 30 minutes) takes a small,
 *    counted share of its own invocation (at most `DERIVATIVE_TICK_SUBREQUEST_CEILING`; the allowance and the
 *    whole tick are counted beside the bounds), so a large product is stored in hours (card C2).
 *    The progress is in D1: `copied` is the copy cursor of a row, a decided stamp leaves the candidate set,
 *    and the rows take turns (`last_attempt_at`).
 *  - THE CURRENT RELEASE FIRST (ADR 0123, amendment of 2026-12-26). The scan and the copying take the work of the
 *    policy's current release, of its bound canary candidate and every direct product before any other version's
 *    (`SERVED_FIRST_SQL`), so a backlog of a superseded version delays none of them; it is stored with what a pass
 *    has left, and not at all once its results have expired.
 *  - ISOLATION. The bucket is reached by this binding and by a server-side copy only; no address is ever
 *    signed for it. `description` (`derivative.json`) is read back by an administrator through the admin
 *    route, and ONE route returns an object's bytes: the public quality route (`routes/quality.ts`, ADR
 *    0137 decision 7), which serves only a file a validated view of a current public derivative declares,
 *    after the dataset's gate and a fresh digest check.
 *  - A PRODUCT THAT WENT DIRECT IS NOT COPIED (plan derivative-store-direct, card D2; ADR 0175). A job whose
 *    outputs route sent its product straight into the public S3 bucket (its `declared.json` names a
 *    `product_location`) is keyed only `DIRECT_KEYING_MARGIN_MINUTES` after its stamp's `product_signed_until`
 *    (`awaiting_addresses` until then), its row has a NULL `location`, and `storeDirectRow` verifies each file by
 *    size and SHA-256 where it is, checks a `checked` version for runner facts, writes the full description to the
 *    records prefix and the public one to the folder, and stores it. Its cleanup deletes every S3 version and delete
 *    marker under the folder and the records prefix. A results job is copied as before (the rollback path).
 *  - A DIRECT PRODUCT THAT NEVER BECOMES A STORED DERIVATIVE IS SWEPT (card D4; ADR 0175 decision 6). The daily pass
 *    and a manual sync (never the storing tick) delete, in bounded batches and by version id, the public folder and
 *    records prefix of a direct job whose fate was decided and that ended `ORPHAN_DAYS` ago, unless a copying or
 *    stored row of that job names the folder or a relocation lease on it is live (`sweepOrphans`); a finished
 *    product that no sync has examined is never deleted, only counted (`orphans_undecided`) and warned about.
 *  - A DELETED DATASET'S DERIVATIVES ARE PURGED, EVERY VERSION (card D8; ADR 0175 decision 8 and its amendment). A
 *    dataset's deletion records that the dataset owes a purge (`PURGE_OWE_SQL`, an audit row) in the D1 batch that
 *    removes its stamps. The daily pass and a manual sync (never the storing tick) then delete, in bounded passes,
 *    every version and delete marker under `{id}/nemar-derivatives/` by version id, of every key in a folder or not,
 *    and every object under `derivative-records/{id}/`, except the public folder and the records folder of each
 *    `published` row; the record is cleared once both are empty (`purgeDeletedDatasets`). A dataset whose id a
 *    dataset row holds again is never purged.
 *  - NOTHING HERE TOUCHES A DOI, GITHUB OR MAIL. A log line carries ids and fixed words, never a path.
 */

import { createHash } from "node:crypto";
import {
  INPUT_DIGEST_SCHEME_V3,
  RECIPE_PRODUCT_OUTPUT_PREFIX,
  RECIPE_SERVING_INDEX_COMMIT_FLAG,
  RECIPE_SERVING_INDEX_DELTA_PATH_FLAG,
  RECIPE_SERVING_INDEX_FLAG,
  RECIPE_SOURCE_COMMIT_FLAG,
  type RecipeCheckpoint,
  type RecipeInput,
  inputBlockWithStores,
  isSignalFile,
  recipeImageDigestArg,
  recipeKeysServingIndex,
  recipeQualityPlugins,
  recipeRequiredOutputs,
  statesDigestScheme,
  zarrInputV3Refusal,
} from "../../../shared/compute-recipes.js";
import type { DerivativeTakedownCategory } from "../../../shared/contract/compute-admin.js";
import {
  SERVING_INDEX_CONTAINER_PATH,
  resultsLauncherKey,
} from "../../../shared/contract/compute-launch.js";
import { LAUNCHER_FILES, ResultManifestSchema } from "../../../shared/contract/compute.js";
import {
  type DirectRule,
  isPrivate,
  publicDescription,
  publicDescriptionText,
  readDerivativeRelease,
  runnerFactProblems,
} from "../../../shared/contract/derivative-public-view.js";
import {
  CANARY_DAYS,
  DERIVATIVE_PUBLIC_PREFIX,
  DERIVATIVE_RECORDS_PREFIX,
  DerivativeContractError,
  type DerivativeKeyFields,
  type RetentionClass,
  SERVING_INDEX_NONE,
  SERVING_PROFILE_SENTENCE,
  SUPERSEDED_GRACE_DAYS,
  type StoreRowV2,
  type StoreUnreadRow,
  derivativeKey,
  derivativeKeyText,
  inputDigestV2,
  inputDigestV3,
  validateDerivativeKeyFields,
} from "../../../shared/contract/derivatives.js";
import { derivativesPrefix, publicStorageRoot } from "../../../shared/storage-location.js";
import {
  AUDIT_IF_PREVIOUS_CHANGED_SQL,
  AUDIT_LOG_INSERT_SQL,
  auditLogParams,
  auditLogStatement,
} from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import { VERSION_DOI_SQL } from "./anonymity.js";
import { isDerivativesPrivate } from "./bucket-policy.js";
import {
  DERIVATIVE_OBJECT_PREFIX,
  RECORD_READ_MAX_BYTES,
  TABLE_READ_MAX_BYTES,
} from "./compute-derivative-constants.js";
import {
  directGroupEnd,
  directReadBytes,
  findDirectFacts,
  verifyDirectGroup,
} from "./compute-direct-verify.js";
import { readInputStores } from "./compute-input-stores.js";
import { OPEN_LICENSE_TIERS, directRuleOf } from "./compute-outputs.js";
import {
  PIPELINE_ELIGIBLE_SQL,
  type PipelineEnv,
  VERSION_TAG_SQL,
  loadPipelineRow,
  pipelineEligibleSql,
} from "./compute-pipeline-eligibility.js";
import { resolveDecidedStored } from "./compute-pipeline-progress.js";
import { TUPLE_MISMATCH_WORD } from "./compute-pipeline.js";
import {
  type JobProduct,
  type LocatedDerivative,
  type StoreEnv,
  type StoreRef,
  computeBucketOf,
  derivativeFileRef,
  derivativePublicPrefixOf,
  derivativeRecordsPrefixOf,
  derivativeRecordsRef,
  hashStoreObject,
  headPublicChecksum,
  headStoreObject,
  jobOutputRef,
  legacyDerivativeLocation,
  legacyDerivativeLocationSql,
  listStoreObjects,
  publicStoreOptions,
  readJobProduct,
  readStoreObject,
  storeBucket,
} from "./compute-product-location.js";
import { OUTPUTS_BODY_CEILING_BYTES } from "./compute-records.js";
import {
  type ComputeS3,
  ComputeS3Error,
  computeS3,
  copyObject,
  objectKeyProblem,
} from "./compute-s3.js";
import { readDoc, readRecordedSpec } from "./compute-verify.js";
import { isValidDatasetId } from "./datasetId.js";
import {
  boundObject,
  legacyCheckpointMaps,
  resolveRunCheckpointMap,
  runRecipe,
} from "./pipeline-release-resolve.js";
import { isExactProduction } from "./repull-switches.js";
import {
  createS3Client,
  deleteDatasetDerivativeVersions,
  deleteDerivativeVersions,
  derivativeKeyProblem,
  derivativePageKeys,
  derivativeRequestSignal,
  getBucketPolicy,
  listDatasetDerivativeVersions,
  listDerivativeFolders,
  listDerivativeVersions,
  putDerivativeObject,
} from "./s3.js";

// --- Words and bounds ---------------------------------------------------------------------------------------

/** What a call copies at most when it is not told: each object is one unit. */
export const DERIVATIVE_DEFAULT_MAX_OBJECTS = 100;

/**
 * The most an administrator may ask one call to copy. A copy makes four subrequests (the source's head, the
 * copy, the target's head and the advance of its count in D1) and a Worker invocation makes at most 10,000
 * subrequests (SUBREQUESTS_PER_INVOCATION in lib/invocation-budget.ts), so 150 copies are 600 and leave room
 * for the keying reads and the deletes; the cap was set against a figure a tenth of that, so it is
 * conservative. The 150 counts in D1 are 150 of the 1,000 D1 queries (D1_QUERIES_PER_INVOCATION).
 */
export const DERIVATIVE_MAX_OBJECTS = 150;

/** The keys one call deletes at most (one R2 delete call takes up to 1,000), whatever `maxObjects` is. */
export const DERIVATIVE_DELETE_KEYS_PER_CALL = 1000;

/** The turns in a row a copying row may make no progress before it ends `failed` with `copy_failed`. */
export const DERIVATIVE_MAX_ATTEMPTS = 5;

/** The succeeded stamps one call examines at most (about seven reads each, at the worst). */
export const DERIVATIVE_STAMPS_PER_CALL = 20;

/**
 * THE STORING TICK'S BOUNDS (card C2, ADR 0148 decision 9), and the subrequests of the tick it rides.
 *
 * The allowances. Cloudflare's limits page gives Workers Paid 10,000 subrequests an invocation by default
 * (configurable, up to ten million; Free has 50), and every call to D1, R2 or a fetch counts; and D1 takes
 * 1,000 queries an invocation on Workers Paid, a batch counting as one. This Worker sets no `[limits]`, so the
 * defaults apply; a scheduled event is one invocation, and every job the 30-minute tick hands `ctx.waitUntil`
 * shares both.
 *
 * The whole 30-minute tick at its worst, each figure the bound its module states, or its row cap times a few
 * statements and requests where it states none (an estimate, not a measurement):
 *   auto-import 30; identifier-screen watchdog 160 (two passes of 10 rows, mail per admin); pull-request review
 *   watchdog 100 (20 rows); publication-review watchdog 100 (20 rows); auto-deny resume 110 (a scan of 50, 10
 *   denials); identifier sweep 30 (3 dispatches); its weekly report 15; re-pull advance 90 (stated: 62
 *   statements and 25 GitHub requests, plus a token); compute advance 800 (stated, four Tapis lists of 10);
 *   cancellations 40; upload expiry 40 (10 rows); runner leases 600 (seven steps of 10 rows, verifies and
 *   copies the dearest); ACCESS reports 35 (10 rows); hold reaper 300 (25 rows a list, Tapis lookups); tenant
 *   sweep 165 (five pages, 25 jobs); logout retries 25 (20 deliveries); this pass at most
 *   `DERIVATIVE_TICK_SUBREQUEST_CEILING`. About 2,950 in all: inside 10,000, and over 1,000 even without this
 *   pass. While Tapis is parked (ADR 0118, amendment of 2026-11-14) the four Tapis jobs (advance,
 *   cancellations, reaper, tenant sweep) list nothing and cost a few statements, and the rest is about 1,650.
 *
 * Not in that sum: the held-mirror release sweep (`sweepHeldImports`, ADR 0156) runs in an invocation of its
 * own (`HELD_IMPORT_SWEEP_CRON`, "15,45 * * * *"), never on this tick. Its own worst case, from its row caps
 * where it states no figure (an estimate, not a measurement): 20 BIDS releases at about 15 requests each (a
 * token, the submission gate, a screen dispatch and their statements), 20 releases at about 40 each
 * (an automatic acknowledgment's twenty-odd GitHub and registry reads, then `main`, a comparison, a token, the
 * dispatch and about fifteen statements) and 10 re-dispatches at about 15 each. That is about 1,250 subrequests,
 * inside the 10,000 of its own invocation.
 *
 * So this pass takes a small, FIXED share: `derivativeTickWorstCase()` counts it from the bounds below, a test
 * pins it at or under 300 and measures real passes against it, about a tenth of the tick's worst. Of those, the
 * D1 queries (`derivativeTickWorstCaseD1()`) are at most 100, a tenth of D1's 1,000.
 * 48 ticks a day move 2,400 objects: a 1,500-file product is stored in 30 ticks, about 15 hours, where the
 * daily pass alone took about 15 days.
 */
export const DERIVATIVE_TICK_MAX_OBJECTS = 50;

/** The stamps the storing tick examines at most. */
export const DERIVATIVE_TICK_STAMPS = 2;

/** The copying rows the storing tick works on at most. */
export const DERIVATIVE_TICK_ROWS = 3;

/** What the storing tick may spend at most, in subrequests (`derivativeTickWorstCase`). */
export const DERIVATIVE_TICK_SUBREQUEST_CEILING = 300;

/**
 * The subrequests of one storing pass at its worst, from its bounds. Each D1 statement or batch, R2 call, S3
 * request and server-side copy is one:
 *   the candidate scan, the count of stamps awaiting their addresses (card D2), the copying-row scan and the
 *     stored-checkpoint scan, 1 each;
 *   a stamp: its declaration when its product went direct (1, card D2), its specification (1), recordings table
 *     (2), record (2) and manifest (2) read, then the insert and the read of the row that holds its key, and at
 *     the dearest (no holder) the dataset read and the skip: 12;
 *   a copying row: its turn and its manifest (3), and its end at the dearest, the description (the record 2, the
 *     version 1, the put 1), the store 1 and a late object dropped (2): 10 (a failure is 4: the statement, and a
 *     listing, a delete and a count of its own key). A row stored direct (card D2 decision 19) costs no more: its
 *     turn, its declaration and its manifest (4), and at its end the description (the record 1, the version 1,
 *     the two puts 2) and the store 1: 9 (a turn that ends at an unread file instead asks the store for another
 *     file and counts itself: 2); a runner-fact failure instead ends the row and deletes one batch
 *     of its public versions (the statement, a version listing, a delete and the count: 4), the rest left to the
 *     daily cleanup; its two listings (two calls per 1,000 objects) are charged to the object budget
 *     (`directListingUnits`), and so is each file it verifies;
 *   an object: the source's head, the copy, the target's head and the count, 4 (a direct row's file: a checked
 *     rule's public `.json` or `.tsv` file is one read, hashed and checked from the same bytes; another public file
 *     its checksum HEAD and its read, 2; a records file, the runner file, its head and one ranged read, 2; the count,
 *     one for each group, so at most 1 a file; and the pass's retries, `Budgets.retries`, 1 a file: 4);
 *   a run's stored checkpoint resolved, up to the stamps and rows of the pass, 5 each;
 *   with `orphans`, the orphan sweep of a pass with retention over that many stamps (`orphanWorstCase`, card D4);
 *   with `purges`, the purge of a pass with retention over that many deleted datasets (`purgeWorstCase`, card D8).
 *   The storing tick names neither: it never sweeps and never purges.
 * The daily pass and a manual sync are counted with these at their own bounds (`DERIVATIVE_STAMPS_PER_CALL`,
 * `DERIVATIVE_ROWS_PER_CLEANUP`, `DERIVATIVE_MAX_OBJECTS`, `ORPHAN_FOLDERS_PER_PASS` and `PURGE_DATASETS_PER_PASS`),
 * which a test pins against
 * the invocation's allowances; the retention steps before them (the expiry, `cleanRows`, the restore-waiting count
 * and the checkpoint-map fill) are outside this count.
 */
export function derivativeTickWorstCase(
  bounds: { stamps: number; rows: number; objects: number; orphans?: number; purges?: number } = {
    stamps: DERIVATIVE_TICK_STAMPS,
    rows: DERIVATIVE_TICK_ROWS,
    objects: DERIVATIVE_TICK_MAX_OBJECTS,
  },
): number {
  return (
    4 +
    purgeWorstCase(bounds.purges ?? 0) +
    12 * bounds.stamps +
    10 * bounds.rows +
    4 * bounds.objects +
    5 * (bounds.stamps + bounds.rows) +
    orphanWorstCase(bounds.orphans ?? 0)
  );
}

/**
 * The subrequests of the orphan sweep (card D4) over `stamps` stamps, which a pass with retention adds (the daily
 * pass and a manual sync; the storing tick never sweeps, so its bounds name none and this is 0): the candidate scan
 * and the closing count, 1 each; a stamp, the read of its job's declaration (1), at most `ORPHAN_FOLDERS_PER_STAMP`
 * folders of at most `ORPHAN_BATCHES_PER_FOLDER` turns of at most 4 (the re-check in D1, a version listing, and
 * either the delete of those versions or the records listing and its delete), and one batch at its end (its mark with
 * the drop of its failure rows, or its failure's audit row with their pruning), 1. At `ORPHAN_FOLDERS_PER_PASS` that
 * is 2 + 10 * (1 + 3 * 4 * 4 + 1) = 502.
 */
export function orphanWorstCase(stamps: number): number {
  return stamps < 1
    ? 0
    : 2 + stamps * (1 + ORPHAN_FOLDERS_PER_STAMP * 4 * ORPHAN_BATCHES_PER_FOLDER + 1);
}

/** The D1 queries of the orphan sweep over `stamps` stamps: its scan and count, a stamp's re-checks and its mark. */
export function orphanWorstCaseD1(stamps: number): number {
  return stamps < 1 ? 0 : 2 + stamps * (ORPHAN_FOLDERS_PER_STAMP * ORPHAN_BATCHES_PER_FOLDER + 1);
}

/**
 * The subrequests of the purge (card D8) over `datasets` deleted datasets, which a pass with retention adds: the
 * candidate scan and the closing count, 1 each; a dataset, at most `PURGE_STEPS_PER_DATASET` steps of at most 3 (the
 * re-check in D1, then two requests: a folder's version listing and its delete, a folder listing and the delete of
 * the versions straight under the prefix, a records folder's listing and its delete, or a records listing and the
 * delete of the objects straight under it), and one batch at its end (its clearing, or its move to the back of the
 * queue), 1. At `PURGE_DATASETS_PER_PASS` that is 2 + 5 * (30 * 3 + 1) = 457.
 */
export function purgeWorstCase(datasets: number): number {
  return datasets < 1 ? 0 : 2 + datasets * (PURGE_STEPS_PER_DATASET * 3 + 1);
}

/** The D1 queries of the purge over `datasets` datasets: its scan and count, a dataset's re-checks and its end. */
export function purgeWorstCaseD1(datasets: number): number {
  return datasets < 1 ? 0 : 2 + datasets * (PURGE_STEPS_PER_DATASET + 1);
}

/**
 * The D1 queries of one storing pass at its worst (a batch is one): the four scans (the awaiting count is card
 * D2's); a stamp's insert, holder read and dataset read and skip (4); a copying row's turn, version read, store
 * and late-object read (4; a row stored direct, its turn, version read and store or its failure: 3); an object's
 * count (1); a stored checkpoint resolved (5); with `orphans`, the orphan sweep's (`orphanWorstCaseD1`, card D4); with
 * `purges`, the purge's (`purgeWorstCaseD1`, card D8).
 */
export function derivativeTickWorstCaseD1(
  bounds: { stamps: number; rows: number; objects: number; orphans?: number; purges?: number } = {
    stamps: DERIVATIVE_TICK_STAMPS,
    rows: DERIVATIVE_TICK_ROWS,
    objects: DERIVATIVE_TICK_MAX_OBJECTS,
  },
): number {
  return (
    4 +
    purgeWorstCaseD1(bounds.purges ?? 0) +
    4 * bounds.stamps +
    4 * bounds.rows +
    bounds.objects +
    5 * (bounds.stamps + bounds.rows) +
    orphanWorstCaseD1(bounds.orphans ?? 0)
  );
}

/** The failed or expired rows one call cleans at most. */
export const DERIVATIVE_ROWS_PER_CLEANUP = 10;

/** The description a stored derivative carries, beside its files. */
export const DERIVATIVE_DESCRIPTION_FILE = "derivative.json";

/** The first field of the description, so a reader knows which definition it is. */
export const DERIVATIVE_DESCRIPTION_FORMAT = "nemar.derivative.v1";

/**
 * The most of `derivative.json` an administrator's read takes. The description is the store's own file and lists
 * every file of the derivative (about 200 bytes each), so this is the table read's own bound
 * (`TABLE_READ_MAX_BYTES`, 32 MiB, well over 100,000 files): a bound against a runaway file, not a size. A larger
 * one answers the row with no description, logged.
 */
export const DERIVATIVE_DESCRIPTION_READ_MAX_BYTES = TABLE_READ_MAX_BYTES;

/** The audit actions of this store: shape and counts only, never a path. */
export const DERIVATIVE_PROMOTE_AUDIT_ACTION = "compute.derivative.promoted";
export const DERIVATIVE_SYNC_AUDIT_ACTION = "compute.derivatives.sync";
export const DERIVATIVE_TAKEDOWN_AUDIT_ACTION = "compute.derivative.takedown";
export const DERIVATIVE_RELOCATE_AUDIT_ACTION = "compute.derivative.relocated";

// Declared in the leaf module the progress and quality modules read them from (no import cycle), and
// re-exported here for the callers that always took them from the store.
export { DERIVATIVE_OBJECT_PREFIX, RECORD_READ_MAX_BYTES, TABLE_READ_MAX_BYTES };

/** The most JSON the record's `process` block may be for the description to carry it. */
const PROCESS_BLOCK_MAX_BYTES = 16 * 1024;

/**
 * The failure codes of a recording that a rerun under the same key could differ on (ADR 0123 decision 7): a
 * memory kill, a fault of the recipe's own, the disk, the time budget, and (amendment 2026-12-04) a Zarr read
 * whose retries ran out on the network, a 5xx or a 429 (`read_unavailable`; a permanent read failure is
 * `read_failed`). A deterministic failure (`load_failed`, `ica_degenerate`, `read_failed`, `too_large`, whose
 * limits are fixed by the recipe and not by the memory the job was granted) is keyed.
 */
export const TRANSIENT_RECORDING_CODES: readonly string[] = Object.freeze([
  "out_of_memory",
  "internal_error",
  "disk_error",
  "time_budget",
  "read_unavailable",
]);

/**
 * Why a stamp is not keyed, one fixed word each. The first group is the ADR's (decision 7, as card V1b item 9
 * orders it); the second is what this store itself cannot read or write. `field` of a refusal is logged
 * beside the word, never in it.
 */
export const UNKEYABLE_WORDS = [
  "no_input_digest",
  "spec_unreadable",
  "recording_subset",
  "table_unreadable",
  "transient_failure",
  "record_unreadable",
  "stores_unread",
  "no_stores_content",
  "stores_differ",
  "undigestable",
  "digest_mismatch",
  "key_invalid",
  "manifest_unreadable",
  "derivative_name_taken",
  "recipe_unknown",
  "dataset_gone",
  "serving_index_unattested",
  "digest_scheme_unknown",
  "unread_rows_differ",
  "stores_file_unreadable",
  "stores_file_mismatch",
] as const;

export type UnkeyableWord = (typeof UNKEYABLE_WORDS)[number];

/** What a stamp's skip (`derivative_skip`) remembers: an unkeyable word, or a second stamp of one key. */
export type SkipWord = UnkeyableWord | "duplicate_key";

/** The words a derivative row says it failed with. */
export const DERIVATIVE_FAILURE_WORDS = [
  "copy_mismatch",
  "source_missing",
  "copy_failed",
  // A row stored direct (card D2 decision 7): a file whose listing, size or SHA-256 is not the manifest's, and a
  // checked version's public file that holds a runner fact.
  "upload_mismatch",
  "runner_facts_public",
] as const;

export type DerivativeFailure = (typeof DERIVATIVE_FAILURE_WORDS)[number];

export type DerivativeState = "copying" | "stored" | "failed" | "expired";

export interface DerivativeRow {
  key: string;
  dataset_id: string;
  version: string;
  recipe: string;
  recipe_version: string;
  engine: string;
  input: RecipeInput;
  profile: "serving" | "archive";
  input_digest: string;
  /**
   * The ninth field of a version 2 key (ADR 0140): `none` or `sha256:<64 hex>` for a recipe that keys the
   * serving index on the archive input, null for every other row (whose key is version 1).
   */
  serving_index: string | null;
  /**
   * The plugins the row's recipe version runs at its `quality` checkpoint, as a JSON array, recorded when
   * the row is made; null for a row made before the column existed (the quality route serves none of it).
   */
  quality_plugins: string | null;
  image_digest: string;
  job_id: string;
  stamp_id: number;
  state: DerivativeState;
  retention: RetentionClass;
  failure: string | null;
  copied: number;
  object_count: number;
  bytes: number;
  attempts: number;
  last_attempt_at: string | null;
  ended_at: string | null;
  created_at: string;
  stored_at: string | null;
  superseded_at: string | null;
  expires_at: string | null;
  doi: string | null;
  /**
   * The key of the derivative this one's run started from (ADR 0148 decision 5, migration 0171), from its
   * stamp; null for a run that started from no parent.
   */
  parent_key: string | null;
  /**
   * How many stores in scope its run did not read (ADR 0123, amendment 2026-12-04, migration 0185): at least 1
   * for a partial derivative, keyed by a version 3 input digest with unread rows; null for every other row.
   */
  unread_stores: number | null;
  /**
   * Where the row's files are (migration 0196): d/<key>/ in the derivatives bucket for a row whose files were
   * copied there, which every row is today; null for a row stored direct (`derivativeFileRef`).
   */
  location: string | null;
  /**
   * When the owner took the row down (plan derivative-store-direct card K2, migration 0199); null for every row
   * not taken down. A taken-down row is never started again by a later stamp of its key: a takedown is final.
   */
  taken_down_at: string | null;
}

export const DERIVATIVE_COLUMNS = `key, dataset_id, version, recipe, recipe_version, engine, input, profile,
  input_digest, serving_index, quality_plugins, image_digest, job_id, stamp_id, state, retention, failure, copied, object_count, bytes,
  attempts, last_attempt_at, ended_at, created_at, stored_at, superseded_at, expires_at, doi, parent_key, unread_stores,
  location, taken_down_at`;

// --- Availability -------------------------------------------------------------------------------------------

const present = (value: string | undefined): value is string =>
  typeof value === "string" && value.trim() !== "";

/**
 * Whether the derivatives bucket is bound and named: what every read entry point needs. The name must not be
 * the records or the results bucket's own (the signer refuses it too): those are presignable, and the results
 * bucket expires its objects.
 */
export function derivativesBound(env: Bindings): boolean {
  const name = env.COMPUTE_DERIVATIVES_BUCKET_NAME;
  return (
    Boolean(env.COMPUTE_DERIVATIVES) &&
    present(name) &&
    name.trim() !== env.COMPUTE_RECORDS_BUCKET_NAME?.trim() &&
    name.trim() !== env.COMPUTE_RESULTS_BUCKET_NAME?.trim()
  );
}

/**
 * What a sync reaches: the three buckets by binding, the signer for the server-side copy, and the bindings an
 * output or a derivative file is read and written through (`compute-product-location.ts`).
 */
interface Stores {
  results: R2Bucket;
  records: R2Bucket;
  derivatives: R2Bucket;
  s3: ComputeS3;
  env: StoreEnv;
}

/** The stores a sync needs, or null when any is missing (the store is then dark and writes nothing). */
function storesOf(env: Bindings): Stores | null {
  const s3 = computeS3(env);
  if (
    !derivativesBound(env) ||
    !env.COMPUTE_DERIVATIVES ||
    !env.COMPUTE_RESULTS ||
    !env.COMPUTE_RECORDS ||
    !s3 ||
    s3.derivatives === null
  ) {
    return null;
  }
  return {
    results: env.COMPUTE_RESULTS,
    records: env.COMPUTE_RECORDS,
    derivatives: env.COMPUTE_DERIVATIVES,
    s3,
    env,
  };
}

// --- The product ----------------------------------------------------------------------------------------------

/** One file of a job's product: where it is in the results bucket, and where it goes under the key. */
export interface ProductFile {
  /** The manifest's path, `product/<relative path>`. */
  source: string;
  /** The path under the derivative's location (d/<key>/). */
  path: string;
  size: number;
  sha256: string;
}

type ProductRead = { kind: "ok"; files: ProductFile[] } | { kind: "absent" } | { kind: "invalid" };

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The files of a job's product, from the launcher's manifest in the results bucket, sorted by path (the
 * order `copied` counts in). The product is what the manifest lists under `product/`; the manifest names
 * every output of the job and its own job id, which must be this job's. A throw of the bucket is the
 * caller's (a transient fault).
 */
export async function readProductFiles(results: R2Bucket, jobId: string): Promise<ProductRead> {
  const doc = await readDoc(
    results,
    resultsLauncherKey(jobId, LAUNCHER_FILES.manifest),
    ResultManifestSchema,
    OUTPUTS_BODY_CEILING_BYTES,
  );
  if (doc.kind !== "ok") return { kind: doc.kind };
  if (doc.value.job_id !== jobId) return { kind: "invalid" };
  const files: ProductFile[] = [];
  const seen = new Set<string>();
  for (const f of doc.value.files) {
    if (!f.path.startsWith(RECIPE_PRODUCT_OUTPUT_PREFIX)) continue;
    const path = f.path.slice(RECIPE_PRODUCT_OUTPUT_PREFIX.length);
    if (path.length === 0 || seen.has(path)) return { kind: "invalid" };
    seen.add(path);
    files.push({ source: f.path, path, size: f.size, sha256: f.sha256 });
  }
  if (files.length === 0) return { kind: "invalid" };
  files.sort((a, b) => compareCodeUnits(a.path, b.path));
  return { kind: "ok", files };
}

/** The R2 binding of a ref, which a write needs; a ref outside the three R2 stores throws. */
function bucketOf(stores: Stores, ref: StoreRef): R2Bucket {
  const bucket = storeBucket(stores.env, ref.store);
  if (bucket === null) throw new Error(`no binding writes the ${ref.store} store`);
  return bucket;
}

// --- Keying ----------------------------------------------------------------------------------------------------

/** A succeeded stamp that has a finished job and no derivative, as the scan reads it. */
interface CandidateStamp {
  id: number;
  dataset_id: string;
  version: string;
  recipe: string;
  recipe_version: string;
  engine: string;
  input: RecipeInput;
  job_id: string;
  input_digest: string | null;
  spec_digest: string;
  image_digest: string | null;
  /** The parent's key the stamp records (migration 0171), null for a run with no parent. */
  parent_key: string | null;
  /** Set when the stamp's job had its product signed direct (migration 0196, card D2); null otherwise. */
  product_signed_until: string | null;
}

type Keying =
  | {
      kind: "keyed";
      fields: DerivativeKeyFields;
      key: string;
      imageDigest: string;
      objectCount: number;
      bytes: number;
      /** The stores a version 3 run left unread, when there are any: a partial derivative. Null otherwise. */
      unreadStores: number | null;
      /** Whether the job's product went direct (card D2): its row is inserted with a NULL location. */
      direct: boolean;
    }
  | { kind: "unkeyable"; word: UnkeyableWord; field?: string }
  | { kind: "later" };

const unkeyable = (word: UnkeyableWord, field?: string): Keying =>
  field === undefined ? { kind: "unkeyable", word } : { kind: "unkeyable", word, field };

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The text of an object, at most `maxBytes`: absent, too large (`invalid`), or the text, decoded as an R2 object's
 * `text()` decodes it. A store that cannot be reached, or that throws, throws: the caller's transient fault.
 */
async function readText(
  stores: Stores,
  ref: StoreRef,
  maxBytes: number,
): Promise<{ kind: "ok"; text: string } | { kind: "absent" } | { kind: "invalid" }> {
  const read = await readStoreObject(stores.env, ref, maxBytes);
  if (read.kind === "later") throw new Error(`the ${ref.store} store is not bound`);
  if (read.kind === "absent") return { kind: "absent" };
  if (read.kind === "too_large") return { kind: "invalid" };
  return { kind: "ok", text: new TextDecoder().decode(read.bytes) };
}

/** A JSON document of at most `maxBytes`, any value accepted (the checks read only what they name), as `readDoc` reads one. */
async function readJson(
  stores: Stores,
  ref: StoreRef,
  maxBytes: number,
): Promise<{ kind: "ok"; value: unknown } | { kind: "absent" } | { kind: "invalid" }> {
  const read = await readText(stores, ref, maxBytes);
  if (read.kind !== "ok") return read;
  try {
    return { kind: "ok", value: JSON.parse(read.text) };
  } catch {
    return { kind: "invalid" };
  }
}

/**
 * Where a stamp's or a row's job left an output: the results bucket, or for a direct job (card D2) the public or
 * records prefix its declaration names (`product`, read once per job with `readJobProduct`).
 */
const outputRef = (jobId: string, product: JobProduct | null, path: string): StoreRef =>
  jobOutputRef({ id: jobId }, product, path, isPrivate);

/** Whether the recordings table has a row with a code a rerun could differ on; null when it cannot be read. */
function tableHasTransientCode(text: string): boolean | null {
  const lines = text.split("\n");
  const header = (lines[0] ?? "").replace(/\r$/, "").split("\t");
  const at = header.indexOf("code");
  if (at < 0) return null;
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] ?? "").replace(/\r$/, "");
    if (line === "") continue;
    const code = line.split("\t")[at];
    if (code !== undefined && TRANSIENT_RECORDING_CODES.includes(code)) return true;
  }
  return false;
}

/** Every value a specification's arguments hand with `flag` (the flag and its value, or `flag=value`). */
function flagValues(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === flag) out.push(args[i + 1] ?? "");
    else if (a.startsWith(`${flag}=`)) out.push(a.slice(flag.length + 1));
  }
  return out;
}

/** Every value a specification's arguments hand as `--source-commit`. */
const handedSourceCommits = (args: readonly string[]): string[] =>
  flagValues(args, RECIPE_SOURCE_COMMIT_FLAG);

/**
 * Decide one stamp, in the order of ADR 0123 decision 7 and card V1b item 9, the first check that fails
 * deciding the word: the stamp states a digest; the spec names no `--recording`; a BIDS stamp's digest is the
 * commit the spec hands as `--source-commit`, when it hands one; no row of the recordings
 * table has a transient code; for a Zarr input the record's `stores_unread` is an empty list, its
 * `stores_content` a non-empty list, the paths of its rows exactly its `stores` (each once), and the
 * RECOMPUTED `inputDigestV2` of those rows equals the record's `input_digest` and the stamp's, or, for a record
 * that states `input_digest_scheme` (version 3), `zarrInputV3Refusal` holds, no unread row has a transient
 * code, and the RECOMPUTED `inputDigestV3` of the read and unread rows equals both; last, the eight
 * key fields are accepted by the contract's validator. Every function of the shared contract module may throw
 * `DerivativeContractError`, and here that is one stamp's `undigestable` or `key_invalid`, never the sync's.
 * A bucket that throws is `later`: nothing is decided from what could not be read.
 */
export async function keyStamp(
  stores: Stores,
  db: D1Database,
  stamp: CandidateStamp,
): Promise<Keying> {
  if (stamp.input_digest === null) return unkeyable("no_input_digest");
  const releaseEnv = { DB: db, COMPUTE_RECORDS: stores.records };
  try {
    const lookup = await runRecipe(releaseEnv, {
      recipe: stamp.recipe,
      version: stamp.recipe_version,
      imageDigest: stamp.image_digest,
    });
    if (lookup.kind === "later") return { kind: "later" };
    if (lookup.kind === "unknown") {
      // Leave the stamp eligible for keying if the bound object can be restored.
      return lookup.word === undefined ? unkeyable("recipe_unknown") : { kind: "later" };
    }
    const { recipe } = lookup;
    // 0. Where the job's product is: a stamp signed direct reads its declaration once (card D2 decision 22).
    const product =
      stamp.product_signed_until === null ? null : await readJobProduct(stores.env, stamp.job_id);
    // 1. The spec: a subset run would take its full run's key, and the record cannot say it was one.
    const spec = await readRecordedSpec(stores.records, {
      id: stamp.job_id,
      spec_digest: stamp.spec_digest,
    });
    if (spec === null) return unkeyable("spec_unreadable");
    const argv = [...(spec.command ?? []), ...spec.args];
    if (argv.some((a) => a === "--recording" || a.startsWith("--recording="))) {
      return unkeyable("recording_subset");
    }
    const imageDigest = recipeImageDigestArg(spec.args);
    if (imageDigest === null) return unkeyable("spec_unreadable");
    // A recipe that keys the serving index on this input (ADR 0140, ADR 0141): the value is what the
    // dispatcher RECORDED in the specification, never what the record claims. A staged index is keyed by its
    // digest, and the arguments must hand the run that copy (the flag once, at the path the launcher places
    // it); a run with none staged is keyed `none`, and must name no index. Anything else names an index the
    // platform cannot attest (`serving_index_unattested`): it is not keyed, rather than keyed as if it had
    // none and colliding with one that had.
    let servingIndex: string | undefined;
    if (recipeKeysServingIndex(recipe, stamp.input)) {
      const flagged = argv.filter(
        (a) => a === RECIPE_SERVING_INDEX_FLAG || a.startsWith(`${RECIPE_SERVING_INDEX_FLAG}=`),
      ).length;
      const staged = spec.serving_index;
      if (staged !== undefined && "sha256" in staged) {
        const at = spec.args.indexOf(RECIPE_SERVING_INDEX_FLAG);
        if (flagged !== 1 || at < 0 || spec.args[at + 1] !== SERVING_INDEX_CONTAINER_PATH) {
          return unkeyable("serving_index_unattested");
        }
        // An index admitted ahead of its tag (ADR 0144) is handed with the TAG's commit, the one its admission
        // was compared with, and attested with the index's own commit and the recorded number of changed paths;
        // the index's commit is provenance and is not keyed. An index of the tag's own commit is attested by
        // nothing.
        const ahead = staged.ahead_of_tag;
        const attested = flagValues(spec.args, RECIPE_SERVING_INDEX_COMMIT_FLAG);
        const deltaPaths = flagValues(spec.args, RECIPE_SERVING_INDEX_DELTA_PATH_FLAG);
        if (ahead !== undefined) {
          const handed = handedSourceCommits(spec.args);
          if (
            handed.length !== 1 ||
            handed[0] !== ahead.tag_commit ||
            attested.length !== 1 ||
            attested[0] !== ahead.index_commit ||
            deltaPaths.length !== ahead.changed_path_count
          ) {
            return unkeyable("serving_index_unattested");
          }
        } else if (attested.length > 0 || deltaPaths.length > 0) {
          return unkeyable("serving_index_unattested");
        }
        servingIndex = `sha256:${staged.sha256}`;
      } else {
        // No index staged: nothing names one, and nothing attests one.
        if (
          flagged > 0 ||
          flagValues(spec.args, RECIPE_SERVING_INDEX_COMMIT_FLAG).length > 0 ||
          flagValues(spec.args, RECIPE_SERVING_INDEX_DELTA_PATH_FLAG).length > 0
        ) {
          return unkeyable("serving_index_unattested");
        }
        servingIndex = SERVING_INDEX_NONE;
      }
    }
    // A BIDS stamp's `git:` digest is the commit its record states. When the dispatcher handed the run a commit
    // (`--source-commit` in the RECORDED specification, ADR 0143), the digest must be exactly that commit: a
    // record that states another, or a specification that hands two, is `digest_mismatch`, never keyed as if
    // the run had read what it claims. A specification from before the dispatcher handed one is not checked.
    if (stamp.input === "bids") {
      const handed = handedSourceCommits(spec.args);
      if (handed.length > 1 || (handed.length === 1 && stamp.input_digest !== `git:${handed[0]}`)) {
        return unkeyable("digest_mismatch");
      }
    }

    // 2. The recordings table, every row: a rerun under the same key could differ on a transient code.
    const wanted = recipeRequiredOutputs(recipe);
    const table = await readText(
      stores,
      outputRef(stamp.job_id, product, wanted.table),
      TABLE_READ_MAX_BYTES,
    );
    if (table.kind !== "ok") return unkeyable("table_unreadable");
    const transient = tableHasTransientCode(table.text);
    if (transient === null) return unkeyable("table_unreadable");
    if (transient) return unkeyable("transient_failure");

    // 3. The recipe's own record.
    const recordDoc = await readJson(
      stores,
      outputRef(stamp.job_id, product, wanted.record),
      RECORD_READ_MAX_BYTES,
    );
    if (recordDoc.kind !== "ok") return unkeyable("record_unreadable");
    const nemar = asObject(asObject(asObject(recordDoc.value)?.extensions)?.nemar);

    // 4. A Zarr input: what the run read must be shown whole, and its digest recomputed. A record that states a
    // scheme is version 3 (ADR 0123, amendment 2026-12-04): its unread stores are rows of the digest, so a
    // partial run is keyed, marked with how many stores it lacks. A record that states none is version 2,
    // whose rule is unchanged: any unread store leaves it unkeyed.
    let unreadStores: number | null = null;
    const zarrBlock = stamp.input === "zarr" ? asObject(nemar?.input) : null;
    if (zarrBlock !== null && statesDigestScheme(zarrBlock)) {
      if (zarrBlock.input_digest_scheme !== INPUT_DIGEST_SCHEME_V3) {
        return unkeyable("digest_scheme_unknown");
      }
      // The per-store lists live in their own file, checked against the record before use.
      const storesFile = await readInputStores(
        stores.results,
        recipe,
        stamp.job_id,
        zarrBlock,
        undefined,
        { product, stores: stores.env },
      );
      if (storesFile.kind === "refused") return unkeyable(storesFile.word);
      const v3Block = inputBlockWithStores(zarrBlock, storesFile.lists);
      const refusal = zarrInputV3Refusal(v3Block);
      if (refusal !== null) return unkeyable(refusal);
      // A store a rerun could read is not a fact of the input: a transient code is never keyed.
      const unreadRows = v3Block.stores_unread_rows as Record<string, unknown>[];
      if (
        unreadRows.some(
          (row) => typeof row.code === "string" && TRANSIENT_RECORDING_CODES.includes(row.code),
        )
      ) {
        return unkeyable("transient_failure");
      }
      let digest: string;
      try {
        digest = await inputDigestV3(
          v3Block.stores_content as StoreRowV2[],
          unreadRows as unknown as StoreUnreadRow[],
        );
      } catch (err) {
        if (err instanceof DerivativeContractError) return unkeyable("undigestable", err.field);
        throw err;
      }
      if (zarrBlock.input_digest !== digest || stamp.input_digest !== digest) {
        return unkeyable("digest_mismatch");
      }
      unreadStores = unreadRows.length > 0 ? unreadRows.length : null;
    } else if (stamp.input === "zarr") {
      const block = zarrBlock;
      const unread = block?.stores_unread;
      if (!Array.isArray(unread) || unread.length !== 0) return unkeyable("stores_unread");
      const rows = block?.stores_content;
      if (!Array.isArray(rows) || rows.length === 0) return unkeyable("no_stores_content");
      const paths: string[] = [];
      for (const row of rows) {
        const path = asObject(row)?.path;
        if (typeof path !== "string") return unkeyable("stores_differ");
        paths.push(path);
      }
      const named = block?.stores;
      if (!Array.isArray(named) || named.some((p) => typeof p !== "string")) {
        return unkeyable("stores_differ");
      }
      const wantedPaths = [...(named as string[])].sort(compareCodeUnits);
      const gotPaths = [...paths].sort(compareCodeUnits);
      if (
        wantedPaths.length !== gotPaths.length ||
        wantedPaths.some((p, i) => p !== gotPaths[i]) ||
        new Set(gotPaths).size !== gotPaths.length
      ) {
        return unkeyable("stores_differ");
      }
      let digest: string;
      try {
        digest = await inputDigestV2(rows as StoreRowV2[]);
      } catch (err) {
        if (err instanceof DerivativeContractError) return unkeyable("undigestable", err.field);
        throw err;
      }
      if (block?.input_digest !== digest || stamp.input_digest !== digest) {
        return unkeyable("digest_mismatch");
      }
    }

    // 5. The eight fields, and the key. A BIDS stamp's `git:` digest is the stamp's own and is not recomputed.
    const fields = {
      dataset: stamp.dataset_id,
      version: stamp.version,
      recipe: stamp.recipe,
      recipe_version: stamp.recipe_version,
      engine: stamp.engine,
      input: stamp.input,
      profile: stamp.input === "zarr" ? "serving" : "archive",
      input_digest: stamp.input_digest,
      ...(servingIndex === undefined ? {} : { serving_index: servingIndex }),
    };
    const checked = validateDerivativeKeyFields(fields);
    if (!checked.ok) return unkeyable("key_invalid", checked.field);
    let key: string;
    try {
      key = await derivativeKey(checked.fields);
    } catch (err) {
      if (err instanceof DerivativeContractError) return unkeyable("key_invalid", err.field);
      throw err;
    }

    // 6. The product: what the manifest lists under `product/`, every name one the bucket can hold.
    const files = await readProductFiles(stores.results, stamp.job_id);
    if (files.kind !== "ok") return unkeyable("manifest_unreadable");
    // Where the row's files will be: the location its insert writes (d/<key>/), or a direct job's folder.
    const target = {
      dataset_id: stamp.dataset_id,
      version: stamp.version,
      recipe: stamp.recipe,
      recipe_version: stamp.recipe_version,
      input: stamp.input,
      job_id: stamp.job_id,
      location: product === null ? legacyDerivativeLocation(key) : null,
    };
    let bytes = 0;
    for (const f of files.files) {
      if (f.path === DERIVATIVE_DESCRIPTION_FILE) return unkeyable("derivative_name_taken");
      const ref = derivativeFileRef(target, f.path, isPrivate);
      const problem =
        ref.store === "public" ? derivativeKeyProblem(ref.key) : objectKeyProblem(ref.key);
      if (problem !== null) return unkeyable("manifest_unreadable");
      bytes += f.size;
    }
    if (!Number.isSafeInteger(bytes)) return unkeyable("manifest_unreadable");
    return {
      kind: "keyed",
      fields: checked.fields,
      key,
      imageDigest,
      objectCount: files.files.length,
      bytes,
      unreadStores,
      direct: product !== null,
    };
  } catch (err) {
    if (err instanceof DerivativeContractError) return unkeyable("key_invalid", err.field);
    console.error(
      `[compute-derivatives] key_read_failed stamp=${stamp.id} error=${err instanceof Error ? err.name : typeof err}`,
    );
    return { kind: "later" };
  }
}

/**
 * The plugins a recipe version runs at its `quality` checkpoint, as the JSON the row keeps, or null when the
 * registry does not hold that version (the quality route then serves no view of the derivative).
 */
export function qualityPluginsOf(map: readonly RecipeCheckpoint[] | null): string | null {
  return map === null ? null : JSON.stringify(recipeQualityPlugins({ checkpoints: map }));
}

/**
 * A recipe version's checkpoint map, `[{checkpoint, steps}]` in the registry's order without `stored`, as
 * the JSON the row keeps (migration 0160), or null when the registry does not hold that version. A
 * recording's outcomes are read through it (`quality-processing.ts`), so a derivative made by a version the
 * registry has since moved past is still read with its own version's map.
 */
export function checkpointMapOf(map: readonly RecipeCheckpoint[] | null): string | null {
  return map === null
    ? null
    : JSON.stringify(map.map((c) => ({ checkpoint: c.checkpoint, steps: [...c.steps] })));
}

// --- Statements ---------------------------------------------------------------------------------------------------

/**
 * How long after its last address expires a direct job is keyed (card D2 decision 6): an upload that started
 * under the address may still land in that margin.
 */
export const DIRECT_KEYING_MARGIN_MINUTES = 15;

/**
 * Stamp `alias` has no address that can still write: its product was not signed direct, or the last address it
 * was handed expired more than {@link DIRECT_KEYING_MARGIN_MINUTES} minutes ago.
 */
const ADDRESSES_EXPIRED_SQL = (alias: string): string =>
  `(${alias}.product_signed_until IS NULL OR ${alias}.product_signed_until <= datetime('now', '-${DIRECT_KEYING_MARGIN_MINUTES} minutes'))`;

/**
 * The sync's dataset filter (card D2 decision 12): `param` is NULL (every dataset) or a JSON array of ids, and
 * `alias.dataset_id` must be one of them.
 */
const DATASET_FILTER_SQL = (alias: string, param: string): string =>
  `(${param} IS NULL OR ${alias}.dataset_id IN (SELECT value FROM json_each(${param})))`;

/** That the dataset of a derivative row is there and passes the eligibility predicate. */
const ROW_DATASET_SQL = (eligible: string): string =>
  `EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = compute_derivatives.dataset_id AND ${eligible})`;

/**
 * What a pass serves first (ADR 0123, amendment of 2026-12-26): 0 for work of the policy's current release, for work
 * of the canary candidate the policy binds and for a product that went direct (`direct`), 1 for any other, a
 * superseded recipe version's. The scan and the copying order by it before their own order, so work of a superseded
 * version is reached only with what a pass has left.
 *
 * `alias` is of a release when a run of that release's image names the same recipe, version and engine:
 * matched by that tuple and not by the row's own image, because a rebuilt image leaves a tuple as it is and its
 * earlier runs are then as current as its later ones. The dispatcher runs a release's `cuda` image for every job, and
 * the newest policy is the one in force. With no release in the policy, or until some run was made from its image,
 * nothing is current and only direct work (and a candidate's) is first. It is read inside the statement that orders
 * by it, so it adds no D1 query and no subrequest to a pass.
 */
const SERVED_FIRST_SQL = (alias: string, direct: string): string =>
  `CASE WHEN ${direct} OR (${alias}.recipe, ${alias}.recipe_version, ${alias}.engine) IN (
     SELECT c.recipe, c.recipe_version, c.engine
       FROM compute_jobs cj JOIN compute_pipeline_stamps c ON c.job_id = cj.id
      WHERE cj.image_digest IN (SELECT value FROM json_each((
        SELECT json_extract(p.policy_json, '$.pipelines.release.images.cuda.digest',
                            '$.pipelines.canary.candidate.digest')
          FROM compute_policy p ORDER BY p.version DESC LIMIT 1))))
   THEN 0 ELSE 1 END`;

/**
 * The stamps to decide: succeeded, with a finished job, no derivative of their own and no skip decided on the
 * stamp, not waiting on the cleanup of a failed or expired canary row of their tuple and input digest (whose
 * key a restore would take once its objects are gone, card C2b; such a stamp would only be read and left
 * `later`, and a few of them would fill the tick's window). The match is the key's fields the stamp carries:
 * the profile follows from the input, and the serving index of a recipe that keys it is in the specification,
 * not the stamp, so a stamp of the same tuple and digest with another serving index also waits, for the same
 * bound, which is accepted rather than a read of every candidate's specification. And whose dataset STILL passes the pipeline eligibility predicate (one that was unpublished, withdrawn,
 * made anonymous or tombstoned after its job finished is neither keyed nor copied), the current release and direct
 * products first ({@link SERVED_FIRST_SQL}), then oldest first. `?1` the most to read, `?2` the dataset filter.
 */
const candidateStampsSql = (
  eligible: string,
): string => `SELECT s.id, s.dataset_id, s.version, s.recipe, s.recipe_version, s.engine,
       s.input, s.job_id, s.input_digest, j.spec_digest, j.image_digest, s.parent_key, s.product_signed_until
  FROM compute_pipeline_stamps s JOIN compute_jobs j ON j.id = s.job_id
 WHERE s.state = 'succeeded' AND j.state = 'finished'
   AND ${ADDRESSES_EXPIRED_SQL("s")} AND ${DATASET_FILTER_SQL("s", "?2")}
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives d WHERE d.stamp_id = s.id)
   AND s.derivative_skip IS NULL
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives w
     WHERE w.dataset_id = s.dataset_id AND w.version = s.version AND w.recipe = s.recipe
       AND w.input = s.input AND w.state IN ('failed', 'expired')
       AND w.recipe_version = s.recipe_version AND w.engine = s.engine AND w.input_digest = s.input_digest
       AND w.retention = 'canary' AND w.copied > 0 AND w.taken_down_at IS NULL)
   AND EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = s.dataset_id AND ${eligible})
 ORDER BY ${SERVED_FIRST_SQL("s", "s.product_signed_until IS NOT NULL")}, s.id ASC LIMIT ?1`;

/** The production text of the scan; an environment gets its own through {@link derivativeSql}. */
export const CANDIDATE_STAMPS_SQL = candidateStampsSql(PIPELINE_ELIGIBLE_SQL);

/**
 * The finished stamps a scan passes over because their direct addresses have not yet expired with the margin
 * (`awaiting_addresses`): the candidates' own rule, with that one term turned. `?1` the dataset filter.
 */
export const AWAITING_ADDRESSES_SQL = `SELECT COUNT(*) AS n
  FROM compute_pipeline_stamps s JOIN compute_jobs j ON j.id = s.job_id
 WHERE s.state = 'succeeded' AND j.state = 'finished' AND NOT ${ADDRESSES_EXPIRED_SQL("s")}
   AND ${DATASET_FILTER_SQL("s", "?1")} AND s.derivative_skip IS NULL
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives d WHERE d.stamp_id = s.id)`;

/**
 * Make a derivative's row: `?1` key, `?2` dataset, `?3` version, `?4` recipe, `?5` recipe version, `?6` engine,
 * `?7` input, `?8` profile, `?9` input digest, `?10` image digest, `?11` job, `?12` stamp, `?13` file count,
 * `?14` bytes, `?15` the serving index of a version 2 key (null for a version 1 key), `?16` the recipe version's
 * quality plugins as a JSON array, `?17` its checkpoint map (each null when the registry does not hold that
 * version), `?18` the parent's key the stamp records (null for none) and `?19` how many stores the run left
 * unread (null for none: only a partial version 3 run has any) and `?20` 1 for a job whose product went direct
 * (card D2). The row's `location` is d/<key>/, where its files are copied (migration 0196), or NULL for a direct
 * job, whose refs are derived from its columns (migration 0196's trigger leaves NULL only for a stamp whose
 * `product_signed_until` is set, which the outputs route wrote before any address). A second job with the same key adds
 * nothing: the first derivative stands (unless that row has failed or expired, `RESTORE_KEY_SQL`). And nothing is made
 * for a dataset that is gone or no longer eligible (a deletion or an unpublish between the scan and the insert): a derivative of a deleted dataset
 * must not outlive the deletion's dating of its rows.
 */
const insertDerivativeSql = (eligible: string): string => `INSERT INTO compute_derivatives
  (key, dataset_id, version, recipe, recipe_version, engine, input, profile, input_digest, image_digest,
   job_id, stamp_id, object_count, bytes, serving_index, quality_plugins, checkpoint_map, parent_key,
   unread_stores, location)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19,
         CASE WHEN ?20 = 1 THEN NULL ELSE ${legacyDerivativeLocationSql("?1")} END
   WHERE EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = ?2 AND ${eligible})
  ON CONFLICT(key) DO NOTHING`;

export const INSERT_DERIVATIVE_SQL = insertDerivativeSql(PIPELINE_ELIGIBLE_SQL);

/**
 * A later run stores again a key whose row has FAILED or EXPIRED (card C2b, ADR 0148 decision 10): the row takes
 * the new stamp's job, stamp and product and starts a new life, `copying` from 0 with no date, no failure and no
 * turns. Only a `canary` row is taken (a `failed` row is always one; an `expired` `catalog` row, superseded or
 * dated by its dataset's deletion, keeps its key held), never a `copying` or `stored` row and never a `catalog`
 * or `published` one, and only once the row's count is 0 (`copied = 0`), so no old object and no late copy can
 * stand under the new life's prefix. The count reaches 0 when the daily pass's cleanup (at most 1,000 keys and
 * 10 rows a pass, oldest row first) lists the prefix empty at a pass a day or more after the row ended: a day at
 * the least, and longer while the cleanup has a backlog or its deletes fail (`RESTORE_WAITING_SQL` says so). `?10` is the stamp the row held when it was read, so two calls cannot both take it. The
 * key, its eight or nine fields and the retention class are unchanged. `?1` key, `?2` job, `?3` stamp, `?4`
 * image digest, `?5` file count, `?6` bytes, `?7` quality plugins, `?8` checkpoint map, `?9` parent key,
 * `?11` 1 when the restoring job's product went direct (its `location` NULL, card D2), else d/<key>/.
 */
/** How long a stamp may wait on a cleanup before the daily pass says so at warning level. */
export const RESTORE_WAIT_WARN_DAYS = 3;

/**
 * The stamps the scan passes over because a canary row of their tuple and input digest is still being cleaned,
 * whose row ended more than `RESTORE_WAIT_WARN_DAYS` days ago (its deletes keep failing, or the cleanup has a
 * backlog): how many, and the oldest wait in days. The daily pass logs it, so a held key is seen, not silent.
 */
export const RESTORE_WAITING_SQL = `SELECT COUNT(*) AS stamps,
       CAST(MAX(julianday('now') - julianday(w.ended_at)) AS INTEGER) AS days
  FROM compute_pipeline_stamps s JOIN compute_derivatives w
    ON w.dataset_id = s.dataset_id AND w.version = s.version AND w.recipe = s.recipe AND w.input = s.input
   AND w.recipe_version = s.recipe_version AND w.engine = s.engine AND w.input_digest = s.input_digest
 WHERE s.state = 'succeeded'
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives d WHERE d.stamp_id = s.id)
   AND s.derivative_skip IS NULL
   AND w.state IN ('failed', 'expired') AND w.retention = 'canary' AND w.copied > 0 AND w.taken_down_at IS NULL
   AND w.ended_at <= datetime('now', '-${RESTORE_WAIT_WARN_DAYS} days')`;

const restoreKeySql = (eligible: string): string => `UPDATE compute_derivatives
   SET job_id = ?2, stamp_id = ?3, image_digest = ?4, object_count = ?5, bytes = ?6, quality_plugins = ?7,
       checkpoint_map = ?8, parent_key = ?9, state = 'copying', failure = NULL, copied = 0, attempts = 0,
       location = CASE WHEN ?11 = 1 THEN NULL ELSE ${legacyDerivativeLocationSql("key")} END,
       last_attempt_at = NULL, ended_at = NULL, created_at = datetime('now'), stored_at = NULL,
       superseded_at = NULL, expires_at = NULL
 WHERE key = ?1 AND stamp_id = ?10 AND state IN ('failed', 'expired') AND retention = 'canary'
   AND copied = 0 AND doi IS NULL AND taken_down_at IS NULL
   AND EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = compute_derivatives.dataset_id AND ${eligible})`;

export const RESTORE_KEY_SQL = restoreKeySql(PIPELINE_ELIGIBLE_SQL);

/**
 * After a restore, the stamp that held the row before is remembered as a second stamp of the key, held by the new
 * one, so its run's views read the derivative that now holds the key (`DERIVATIVE_STAMP_OF_SQL`) and the scan
 * never meets it again. Only when the row is now the new stamp's, and only a stamp with no decision yet (a skip is
 * decided once). `updated_at` is not written. `?1` key, `?2` new stamp, `?3` old stamp.
 */
export const RESTORE_SKIP_OLD_SQL = `UPDATE compute_pipeline_stamps
   SET derivative_skip = 'duplicate_key', derivative_skip_at = datetime('now'), derivative_held_by = ?2
 WHERE id = ?3 AND derivative_skip IS NULL
   AND EXISTS (SELECT 1 FROM compute_derivatives WHERE key = ?1 AND stamp_id = ?2)
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives WHERE stamp_id = ?3)`;

/**
 * After a restore, every earlier duplicate of the key that the old stamp held is held by the new one. `updated_at`
 * is not written. `?1` key, `?2` new stamp, `?3` old stamp.
 */
export const RESTORE_REPOINT_SQL = `UPDATE compute_pipeline_stamps SET derivative_held_by = ?2
 WHERE derivative_skip = 'duplicate_key' AND derivative_held_by = ?3
   AND EXISTS (SELECT 1 FROM compute_derivatives WHERE key = ?1 AND stamp_id = ?2)`;

/**
 * Give the rows of one recipe version that have no checkpoint map (made before migration 0160) that
 * version's map: `?1` the map as JSON, `?2` the recipe, `?3` its version. Only a NULL map is written; a
 * recorded one is never replaced.
 */
export const FILL_CHECKPOINT_MAP_SQL = `UPDATE compute_derivatives SET checkpoint_map = ?1
  WHERE checkpoint_map IS NULL AND recipe = ?2 AND recipe_version = ?3`;

/**
 * The stamp whose derivative a run of stamp alias `s` reads (ADR 0118, amendment of 2026-11-30): the run's own, or,
 * for any stamp the store skipped as `duplicate_key` (an administrator's rerun that read what an earlier run read,
 * or any other second stamp of a key), the stamp of the derivative that held its key when the skip was written
 * (`derivative_held_by` on the stamp, migrations 0169 and 0197). The holder is recorded, not matched: two
 * derivatives of one tuple and input digest can differ in a key field the stamp does not carry (the serving index a
 * run of the archive was handed), so matching the tuple could name either. NULL when there is neither, and for a skip written before
 * 0169 (its holder was not recorded).
 */
export const DERIVATIVE_STAMP_OF_SQL = (s: string): string => `COALESCE(
    (SELECT o.stamp_id FROM compute_derivatives o WHERE o.stamp_id = ${s}.id),
    CASE WHEN ${s}.derivative_skip = 'duplicate_key' THEN ${s}.derivative_held_by END)`;

/**
 * Remember a stamp decided without a derivative, on the stamp (migration 0197), once: a stamp already decided keeps
 * its first word. `?1` the stamp, `?2` the word, `?3` for `duplicate_key` the stamp of the derivative that holds the
 * key (NULL for every other word). Not for a stamp that has a derivative of its own (a second call made it between
 * the read and here): its row says what became of it. `updated_at` is not written.
 */
export const SKIP_STAMP_SQL = `UPDATE compute_pipeline_stamps
   SET derivative_skip = ?2, derivative_skip_at = datetime('now'), derivative_held_by = ?3
 WHERE id = ?1 AND derivative_skip IS NULL
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives WHERE stamp_id = ?1)`;

/**
 * Mark every row that is due `expired`, in one statement: not a `published` row, ever, and only a row with a
 * date that has passed. The row's objects are deleted afterwards (`CLEAN_ROWS_SQL`); `copied` becomes the
 * number of objects that may stand, an upper bound, and `ended_at` says when.
 */
export const EXPIRE_DUE_SQL = `UPDATE compute_derivatives
   SET state = 'expired', copied = object_count, ended_at = datetime('now')
 WHERE retention <> 'published' AND state IN ('copying', 'stored')
   AND expires_at IS NOT NULL AND expires_at <= datetime('now')`;

/**
 * A row `CLEAN_ROWS_SQL` selects: failed or expired, with objects that may still stand under its prefix. The orphan
 * sweep (card D4) never touches a folder of a job that has such a row: its objects are `cleanRow`'s.
 */
const CLEANED_BY_ROWS_SQL = (alias: string): string =>
  `${alias}.state IN ('failed', 'expired') AND ${alias}.copied > 0`;

/**
 * Rows that are failed or expired and may still have objects under their prefix, oldest first. `?1` the most.
 * `settled` is 1 once a day has passed since the row ended: only then may an empty listing set `copied` to 0,
 * because a copy that was in flight when the row ended (a copy times out after 30 seconds) can land an object
 * after the first empty listing.
 */
export const CLEAN_ROWS_SQL = `SELECT key, copied, dataset_id, version, recipe, recipe_version, input, job_id, location, failure,
       (ended_at IS NULL OR ended_at <= datetime('now', '-1 days')) AS settled
  FROM compute_derivatives
 WHERE ${CLEANED_BY_ROWS_SQL("compute_derivatives")} ORDER BY created_at ASC, key ASC LIMIT ?1`;

/**
 * Rows still copying that nothing has dated (a dated row is expiring, not copying): the current release's and those
 * stored direct first ({@link SERVED_FIRST_SQL}), and among equals the row that was worked on longest ago first (a
 * row never worked on first), so rows take turns. `?1` the most, `?2` the sync's dataset
 * filter (NULL for every dataset, else a JSON array of ids).
 * A row stored direct is taken until its every file is checked, whatever became of its dataset: the files are public by
 * their address, a dataset can be public and still not `eligible` (the rule keying uses), and while the row is copying
 * the orphan sweep leaves its folder alone, so a runner fact in it would otherwise stay public with no end. Only the
 * storing waits: once every file is checked, the row is not taken again until its dataset qualifies.
 */
const copyingRowsSql = (
  eligible: string,
): string => `SELECT ${DERIVATIVE_COLUMNS} FROM compute_derivatives
 WHERE state = 'copying' AND expires_at IS NULL AND ${DATASET_FILTER_SQL("compute_derivatives", "?2")}
   AND (location IS NOT NULL OR copied < object_count OR ${ROW_DATASET_SQL(eligible)})
 ORDER BY ${SERVED_FIRST_SQL("compute_derivatives", "location IS NULL")},
          last_attempt_at IS NOT NULL, last_attempt_at ASC, created_at ASC, key ASC LIMIT ?1`;

/** The production text of the scan; an environment gets its own through {@link derivativeSql}. */
export const COPYING_ROWS_SQL = copyingRowsSql(PIPELINE_ELIGIBLE_SQL);

/**
 * The statements below that end, count or note a copying row name the JOB the caller read with it (`job_id`): a row
 * can fail, be cleaned and be started again by a later run of its key (`RESTORE_KEY_SQL`) while a slow pass still
 * works on the old run's files, and what that pass found says nothing of the new one's.
 */

/** A row's turn: when the sync last worked on it. `?1` key, `?2` its job. */
export const TOUCH_ROW_SQL = `UPDATE compute_derivatives SET last_attempt_at = datetime('now')
 WHERE key = ?1 AND state = 'copying' AND job_id = ?2`;

/**
 * A turn that made no progress for a reason that may pass (a read or a copy that could not be done). `?1` key, `?2`
 * its job.
 */
export const NOTE_FAILED_TURN_SQL = `UPDATE compute_derivatives SET attempts = attempts + 1
 WHERE key = ?1 AND state = 'copying' AND job_id = ?2`;

/**
 * Count one more file copied: only the caller that holds the count, so two syncs cannot both advance it, and
 * never on a row that has been dated (a deletion's dating, or an expiry, ends the copy). Progress sets the
 * failed turns back to 0.
 */
export const ADVANCE_COPIED_SQL = `UPDATE compute_derivatives SET copied = copied + 1, attempts = 0
 WHERE key = ?1 AND state = 'copying' AND copied = ?2 AND expires_at IS NULL`;

/**
 * Count the files of a direct row's group, all verified: only the caller that holds the count, as above, and only
 * while the row is still that job's, because a later run can start the same key again from 0. `?1` key, `?2` the
 * count it holds, `?3` the files verified, `?4` the job.
 */
export const ADVANCE_VERIFIED_SQL = `UPDATE compute_derivatives SET copied = copied + ?3, attempts = 0
 WHERE key = ?1 AND state = 'copying' AND copied = ?2 AND job_id = ?4 AND expires_at IS NULL
   AND location IS NULL`;

/**
 * End a row stored direct `failed` with a word (card D2 decision 7), its count set to 0: `CLEAN_ROWS_SQL` never
 * selects it (its objects are left to the orphan sweep, card D4) and its key may be stored again by a later run.
 * `?1` key, `?2` word, `?3` its job.
 */
export const FAIL_DIRECT_ROW_SQL = `UPDATE compute_derivatives
   SET state = 'failed', failure = ?2, copied = 0, ended_at = datetime('now')
 WHERE key = ?1 AND state = 'copying' AND job_id = ?3 AND location IS NULL`;

/** End a copying row `failed` with a word; its objects are cleaned afterwards. `?1` key, `?2` word, `?3` its job. */
export const FAIL_ROW_SQL = `UPDATE compute_derivatives
   SET state = 'failed', failure = ?2, copied = object_count, ended_at = datetime('now')
 WHERE key = ?1 AND state = 'copying' AND job_id = ?3`;

/**
 * Store a row whose files are all copied and whose description is written. `dated` (every environment but
 * production) dates its life as ADR 0123 decision 5 says: `canary` expires `CANARY_DAYS` after it is stored,
 * both times one `datetime('now')`. Undated (production, ADR 0174) the row keeps `expires_at` NULL and is
 * kept until its dataset's deletion dates it.
 */
const storeRowSql = (dated: boolean): string => `UPDATE compute_derivatives
   SET state = 'stored', stored_at = datetime('now')${
     dated ? `,\n       expires_at = datetime('now', '+${CANARY_DAYS} days')` : ""
   }
 WHERE key = ?1 AND state = 'copying' AND copied = object_count AND expires_at IS NULL`;

/** The dated store, every environment but production; production's comes from {@link derivativeSql}. */
export const STORE_ROW_DATED_SQL = storeRowSql(true);

/**
 * Store a row whose product went direct: the same, only while the row is still the job's whose files were verified,
 * and only while its dataset is eligible, by the rule that let the row be made (`eligible`, `insertDerivativeSql`).
 * The files are public by their address, so a dataset made private, withdrawn or deleted while they were verified
 * must not have them named as a stored derivative. `?1` key, `?2` its job.
 */
const storeDirectRowSql = (
  dated: boolean,
  eligible: string,
): string => `${storeRowSql(dated)} AND job_id = ?2 AND location IS NULL
   AND ${ROW_DATASET_SQL(eligible)}`;

/**
 * A promotion needs a derivative that is still LIVE: a row whose date has passed (outside production, a canary
 * past its 30 days that the sync has not swept yet; or one a dataset's deletion dated to now) is already going
 * and is never kept by a promotion, and neither is a row whose dataset is gone or no longer passes the pipeline
 * eligibility predicate (unpublished, withdrawn, anonymous, tombstoned). A row with no date is not due (every production
 * row, ADR 0174; a row whose date migration 0195 cleared; a `catalog` row not superseded), and a dated row is
 * not due while its date is ahead.
 */
const liveSql = (eligible: string): string => `AND ${ROW_DATASET_SQL(eligible)}`;

/**
 * A row whose files are still under d/{key}/ in the R2 derivative bucket (its `location` is set) is never
 * promoted (plan derivative-store-direct card D3; ADR 0175 decision 5): it reaches the public store only by a
 * relocation (`relocateDerivative`), and only then may it be raised. Every promotion statement carries this
 * condition on the row it raises, and the promotion refuses such a row before it writes (`legacy_location`).
 */
const NOT_LEGACY_SQL = (alias: string): string => `${alias}.location IS NULL`;

/** `canary` to `catalog`, only a stored canary row that is not yet due. `?1` key. */
const promoteCatalogSql = (
  eligible: string,
): string => `UPDATE compute_derivatives SET retention = 'catalog', expires_at = NULL
 WHERE key = ?1 AND retention = 'canary' AND state = 'stored'
   AND ${NOT_LEGACY_SQL("compute_derivatives")}
   AND (expires_at IS NULL OR expires_at > datetime('now')) ${liveSql(eligible)}`;

export const PROMOTE_CATALOG_SQL = promoteCatalogSql(PIPELINE_ELIGIBLE_SQL);

/**
 * A `catalog` row that a kept row names as its parent is never dated by a supersede (ADR 0148 decision 11): a
 * `published` row, or a `catalog` row not itself superseded, keeps its parents. A parent is let go only once
 * every child that names it is superseded or gone.
 */
const NOT_A_KEPT_PARENT_SQL = `NOT EXISTS (SELECT 1 FROM compute_derivatives k
     WHERE k.parent_key = compute_derivatives.key AND k.state = 'stored'
       AND (k.retention = 'published' OR (k.retention = 'catalog' AND k.superseded_at IS NULL)))`;

/**
 * What a supersede writes: `superseded_at`, and, where rows are dated (every environment but production), a date
 * `SUPERSEDED_GRACE_DAYS` ahead (ADR 0123 decision 5), unless the row already has one: a row a takedown or a
 * dataset's deletion dated keeps that date, so a supersede never puts off its end. In production (ADR 0174) a
 * superseded row keeps `expires_at` as it is: it is marked and kept.
 */
const supersedeSetSql = (dated: boolean): string =>
  `SET superseded_at = datetime('now')${
    dated
      ? `, expires_at = COALESCE(expires_at, datetime('now', '+${SUPERSEDED_GRACE_DAYS} days'))`
      : ""
  }`;

/**
 * A later `catalog` row supersedes every other one of its dataset, recipe, input and profile: it is marked
 * superseded (and dated where rows are dated), once, unless a kept row names it as its parent. It runs right
 * after the promotion's audit row and only if that inserted one, which it does only if the promotion changed a
 * row (`changes()`), so a promotion that matched nothing supersedes nothing. `?1` dataset, `?2` recipe, `?3`
 * input, `?4` profile, `?5` the promoted key.
 */
const supersedeCatalogSql = (dated: boolean): string => `UPDATE compute_derivatives
   ${supersedeSetSql(dated)}
 WHERE dataset_id = ?1 AND recipe = ?2 AND input = ?3 AND profile = ?4
   AND retention = 'catalog' AND superseded_at IS NULL AND key <> ?5
   AND ${NOT_A_KEPT_PARENT_SQL} AND changes() > 0`;

/** The dated supersede, every environment but production; production's comes from {@link derivativeSql}. */
export const SUPERSEDE_CATALOG_DATED_SQL = supersedeCatalogSql(true);

/**
 * The supersede of an ancestor a promotion raised to `catalog`: the same rule, run at the end of the batch (after
 * the child's own supersede, so an earlier child the promotion superseded no longer keeps its parent) and only if
 * the child now stands at `catalog`, which it can only have reached in this batch. `?1` to `?5` as above, `?6`
 * the child's key.
 */
const supersedeAncestorSql = (dated: boolean): string => `UPDATE compute_derivatives
   ${supersedeSetSql(dated)}
 WHERE dataset_id = ?1 AND recipe = ?2 AND input = ?3 AND profile = ?4
   AND retention = 'catalog' AND superseded_at IS NULL AND key <> ?5
   AND ${NOT_A_KEPT_PARENT_SQL}
   AND EXISTS (SELECT 1 FROM compute_derivatives c WHERE c.key = ?6 AND c.retention = 'catalog')`;

/** The dated ancestor supersede, every environment but production; production's from {@link derivativeSql}. */
export const SUPERSEDE_ANCESTOR_DATED_SQL = supersedeAncestorSql(true);

/** `catalog` to `published`, only a stored catalog row that is not due; it never expires after this. `?1` key. */
const promotePublishedSql = (
  eligible: string,
): string => `UPDATE compute_derivatives SET retention = 'published', expires_at = NULL
 WHERE key = ?1 AND retention = 'catalog' AND state = 'stored'
   AND ${NOT_LEGACY_SQL("compute_derivatives")}
   AND (expires_at IS NULL OR expires_at > datetime('now')) ${liveSql(eligible)}`;

export const PROMOTE_PUBLISHED_SQL = promotePublishedSql(PIPELINE_ELIGIBLE_SQL);

/**
 * The statements of an environment that differ by environment. The eligibility-bound ones: production's text,
 * or, in a recognized non-production environment, the one over the widened predicate that lets the compute
 * fixture through (the exported constants of those are production's). The three that date a row for retention
 * (`store`, `supersedeCatalog`, `supersedeAncestor`): undated in production (`isExactProduction`, ADR 0174),
 * where a stored derivative is kept, and dated as ADR 0123 decision 5 says everywhere else (the exported
 * constants of those are the dated ones). Built per call from precomputed text.
 */
export function derivativeSql(env: PipelineEnv) {
  const eligible = pipelineEligibleSql(env);
  const dated = !isExactProduction(env);
  return {
    candidates: candidateStampsSql(eligible),
    copying: copyingRowsSql(eligible),
    insert: insertDerivativeSql(eligible),
    restore: restoreKeySql(eligible),
    promoteCatalog: promoteCatalogSql(eligible),
    promotePublished: promotePublishedSql(eligible),
    store: storeRowSql(dated),
    storeDirect: storeDirectRowSql(dated, eligible),
    supersedeCatalog: supersedeCatalogSql(dated),
    supersedeAncestor: supersedeAncestorSql(dated),
  };
}

const BY_KEY_SQL = `SELECT ${DERIVATIVE_COLUMNS} FROM compute_derivatives WHERE key = ?1`;

const looksUnique = (err: unknown, column: string): boolean =>
  new RegExp(`UNIQUE constraint failed: compute_derivatives\\.${column}\\b`, "i").test(String(err));

// --- The sync ------------------------------------------------------------------------------------------------------

export interface DerivativeSyncCounts {
  /** Stamps read for keying. */
  examined: number;
  /** Derivative rows made. */
  created: number;
  /** Failed or expired rows a later stamp of their key started again (card C2b). */
  restored: number;
  /** Stamps whose key a first derivative already holds: nothing was added. */
  duplicate: number;
  /** Stamps skipped, by fixed word (`UnkeyableWord`). */
  derivative_unkeyable: Partial<Record<UnkeyableWord, number>>;
  /** Objects copied this call. */
  copied: number;
  /** Rows that became `stored`. */
  stored: number;
  /** Rows that ended `failed`. */
  failed: number;
  /** Rows marked `expired`. */
  expired: number;
  /** Objects deleted this call: expiry, failure, the orphan sweep (card D4) and the purge (card D8) together. */
  deleted: number;
  /** Stamps or rows left to the next call because a read or a copy could not be done. */
  later: number;
  /** Stamps or rows whose handling threw (a database fault, say): left as they were. */
  errored: number;
  /**
   * Finished stamps of direct jobs not read yet, because an address they were handed may still write (card D2
   * decision 6: keyed `DIRECT_KEYING_MARGIN_MINUTES` after the last one expires).
   */
  awaiting_addresses: number;
  /** Files of rows stored direct whose size and SHA-256 were verified this call (card D2 decision 7). */
  verified: number;
  /** Folders of direct products that never became a stored derivative, swept this call (card D4). */
  orphans_deleted: number;
  /** Such folders decided and not yet swept after this call, the whole backlog (`ORPHAN_COUNTS_SQL` names why). */
  orphans_waiting: number;
  /** Of those, the folders whose job ended `ORPHAN_DAYS` ago or more that a pass has not finished (card D4). */
  orphans_overdue: number;
  /**
   * Finished direct products, ended `ORPHAN_DAYS` ago, that no sync has decided (a succeeded stamp with no row and
   * no skip): never deleted, and warned about (card D4).
   */
  orphans_undecided: number;
  /**
   * Deleted datasets that still owe a purge of their derivatives after this call (card D8), whether or not this call
   * worked on them; one whose id a dataset holds again is counted and never purged.
   */
  datasets_purging: number;
  /** Object versions, delete markers and records objects of deleted datasets that the purge deleted this call (card D8). */
  objects_purged: number;
}

export type DerivativeSyncResult =
  | ({ available: true } & DerivativeSyncCounts)
  | { available: false };

const emptyCounts = (): DerivativeSyncCounts => ({
  examined: 0,
  created: 0,
  restored: 0,
  duplicate: 0,
  derivative_unkeyable: {},
  copied: 0,
  stored: 0,
  failed: 0,
  expired: 0,
  deleted: 0,
  later: 0,
  errored: 0,
  awaiting_addresses: 0,
  verified: 0,
  orphans_deleted: 0,
  orphans_waiting: 0,
  orphans_overdue: 0,
  orphans_undecided: 0,
  datasets_purging: 0,
  objects_purged: 0,
});

interface Budget {
  left: number;
}

/** The two budgets of a call: objects copied, and keys deleted (a budget of its own, see the header). */
interface Budgets {
  copies: Budget;
  /** What the copy budget was at the start of the pass. */
  copiesFull: number;
  /**
   * The requests for a direct row's files the pass may send again after a failure. As many as the objects: a file
   * takes at most two requests and its share of a group's count, so with one more each stays inside the four
   * subrequests an object is counted at (`derivativeTickWorstCase`).
   */
  retries: Budget;
  /** The bytes a pass reads to hash a direct row's files (`DIRECT_HASH_BYTES_PER_PASS` unless a caller says). */
  hashBytes: number;
  deletes: Budget;
  /**
   * What a row that fails during the pass cleans: every failed or expired row with objects left (`all`, the
   * daily pass), or only its own key (`own`, the storing tick, whose subrequests are counted per row).
   */
  cleanup: "all" | "own";
}

const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

/**
 * Delete up to the budget's worth of keys under a prefix, in one batch of at most 1,000, and say whether
 * none can be left. A throw is the caller's.
 */
async function deleteSome(
  bucket: R2Bucket,
  prefix: string,
  budget: Budget,
): Promise<{ deleted: number; done: boolean }> {
  const limit = Math.min(1000, budget.left);
  if (limit < 1) return { deleted: 0, done: false };
  const listed = await bucket.list({ prefix, limit });
  const keys = listed.objects.map((o) => o.key);
  if (keys.length === 0) return { deleted: 0, done: true };
  await bucket.delete(keys);
  budget.left -= keys.length;
  return { deleted: keys.length, done: !listed.truncated };
}

/**
 * Delete up to the budget's worth of a row stored direct's objects (card D2 decisions 9 and 17): first every
 * version and delete marker under its public folder (`ListObjectVersions`, then `DeleteObjects` by version id, so
 * no noncurrent copy is left in the versioned bucket), then, with `records`, the objects under its records
 * prefix. Says whether none can be left. A store that cannot be reached, or a delete S3 refused, throws.
 */
async function deleteDirectSome(
  stores: Stores,
  row: LocatedDerivative,
  budget: Budget,
  records: boolean,
): Promise<{ deleted: number; done: boolean }> {
  return deleteFolderSome(
    stores,
    derivativePublicPrefixOf(row),
    records ? derivativeRecordsPrefixOf(row) : null,
    budget,
  );
}

/**
 * One batch of a folder's deletes, by its prefixes: the versions and delete markers of the public prefix by version
 * id, or, once its listing is empty, the objects of the records prefix (none when `records` is null). A version page
 * that is empty but truncated is not an empty folder (review round 1, finding 6): it deletes nothing and is not done.
 */
async function deleteFolderSome(
  stores: Stores,
  publicPrefix: string,
  records: string | null,
  budget: Budget,
): Promise<{ deleted: number; done: boolean }> {
  const options = publicStoreOptions(stores.env);
  if (options === null) throw new Error("the public store is not configured");
  const limit = Math.min(1000, budget.left);
  if (limit < 1) return { deleted: 0, done: false };
  const listed = await listDerivativeVersions(options, publicPrefix, limit);
  if (listed.versions.length > 0) {
    const result = await deleteDerivativeVersions(options, listed.versions);
    if (result.failed.length > 0) throw new Error("a derivative version delete was refused");
    budget.left -= listed.versions.length;
    return { deleted: listed.versions.length, done: false };
  }
  if (listed.truncated) return { deleted: 0, done: false };
  if (records === null) return { deleted: 0, done: true };
  return deleteSome(stores.records, records, budget);
}

/**
 * Delete the objects of failed and expired rows, a bounded number a call, and count each row down. An empty
 * listing sets `copied` to 0 only once a day has passed since the row ended (`settled`): before that the row
 * is listed again by a later sync, because a copy that was in flight when it ended can land after this one.
 */
async function cleanRows(
  stores: Stores,
  db: D1Database,
  budget: Budget,
  counts: DerivativeSyncCounts,
): Promise<void> {
  const rows = (
    await db
      .prepare(CLEAN_ROWS_SQL)
      .bind(DERIVATIVE_ROWS_PER_CLEANUP)
      .all<CleanRow & { copied: number }>()
  ).results;
  for (const row of rows) {
    if (budget.left < 1) return;
    await cleanRow(stores, db, row, budget, counts);
  }
}

/** What the cleanup reads of a row: where its files are, and whether a day has passed since it ended. */
type CleanRow = LocatedDerivative & { key: string; settled: number; failure: string | null };

/**
 * Delete one batch of a failed or expired row's objects and count the row down (at most three subrequests: the
 * listing, the delete and the count). `settled` as in {@link cleanRows}. The objects are those under the row's
 * location in the derivatives bucket, and, for an expired row once those are gone, what a relocation may have
 * written into its would-be folder (two more listings); for a row stored direct (card D2 decision 9) they are every
 * version and delete marker under its public folder (`deleteDirectSome`) and every object under its records prefix,
 * and, for an expired one, whatever a relocation left under d/{key}/ (one more listing).
 */
async function cleanRow(
  stores: Stores,
  db: D1Database,
  row: CleanRow,
  budget: Budget,
  counts: DerivativeSyncCounts,
): Promise<void> {
  try {
    // A row in its folder that ended after it was stored (expired, not failed) may be a relocated row whose old
    // objects under d/{key}/ were not all deleted yet (taken down between the switch and the cleaning, card D3):
    // they go first, and the row is not done until they are.
    let legacyDone = true;
    let legacyDeleted = 0;
    if (row.location === null && row.failure === null) {
      const old = await deleteSome(stores.derivatives, legacyDerivativeLocation(row.key), budget);
      legacyDeleted = old.deleted;
      legacyDone = old.done;
    }
    let { deleted, done } =
      row.location === null
        ? // A runner-fact failure keeps its records prefix (the runner file) for an administrator.
          await deleteDirectSome(stores, row, budget, row.failure !== "runner_facts_public")
        : await deleteSome(
            bucketOf(stores, derivativeFileRef(row, "", isPrivate)),
            row.location,
            budget,
          );
    deleted += legacyDeleted;
    done = done && legacyDone;
    // An ended row still under d/{key}/ that was stored (expired, not failed) may have had a relocation under way
    // (card D3): what it wrote into the would-be folder goes too, once d/{key}/ is empty.
    if (row.location !== null && row.failure === null && done) {
      try {
        const folder = await clearWouldBeFolder(stores, row, budget);
        deleted += folder.deleted;
        done = folder.done;
      } catch (err) {
        // What d/{key}/ gave up is still counted; the row is listed again by a later pass.
        console.error(
          `[compute-derivatives] clean_folder_failed key=${row.key.slice(0, 12)} error=${errorName(err)}`,
        );
        counts.errored++;
        done = false;
      }
    }
    counts.deleted += deleted;
    if (!done) {
      await db
        .prepare(
          "UPDATE compute_derivatives SET copied = MAX(copied - ?2, 1) WHERE key = ?1 AND state IN ('failed', 'expired') AND job_id = ?3",
        )
        .bind(row.key, deleted, row.job_id)
        .run();
    } else if (row.settled === 1) {
      await db
        .prepare(
          "UPDATE compute_derivatives SET copied = 0 WHERE key = ?1 AND state IN ('failed', 'expired') AND job_id = ?2",
        )
        .bind(row.key, row.job_id)
        .run();
    }
  } catch (err) {
    console.error(
      `[compute-derivatives] clean_failed key=${row.key.slice(0, 12)} error=${errorName(err)}`,
    );
    counts.errored++;
  }
}

/** Remember a stamp decided without a derivative, and count it under its word. */
async function skipStamp(
  db: D1Database,
  stamp: CandidateStamp,
  word: SkipWord,
  counts: DerivativeSyncCounts,
  field?: string,
  heldBy: number | null = null,
): Promise<void> {
  await db.prepare(SKIP_STAMP_SQL).bind(stamp.id, word, heldBy).run();
  if (word === "duplicate_key") {
    counts.duplicate++;
    return;
  }
  counts.derivative_unkeyable[word] = (counts.derivative_unkeyable[word] ?? 0) + 1;
  // The field of the refusal is logged BESIDE the word, never in it, and never a value.
  console.warn(
    `[compute-derivatives] derivative_unkeyable stamp=${stamp.id} dataset=${stamp.dataset_id} word=${word}${
      field === undefined ? "" : ` field=${field}`
    }`,
  );
}

/** The row that holds a key, as the scan reads it after an insert that added nothing. */
interface HeldRow {
  stamp_id: number;
  state: DerivativeState;
  retention: RetentionClass;
  copied: number;
  taken_down_at: string | null;
}

/** Whether a row that holds a key may be started again by a later stamp of it (`RESTORE_KEY_SQL`). */
const restorable = (row: HeldRow): boolean =>
  (row.state === "failed" || row.state === "expired") &&
  row.retention === "canary" &&
  row.taken_down_at === null;

/**
 * Decide up to `limit` stamps (at most `DERIVATIVE_STAMPS_PER_CALL`), each in its own try so one bad one cannot
 * hold the rest.
 */
async function keyNewStamps(
  env: Bindings,
  stores: Stores,
  db: D1Database,
  counts: DerivativeSyncCounts,
  limit: number,
  /** The sync's dataset filter as the statements bind it: NULL, or a JSON array of ids. */
  datasets: string | null,
): Promise<void> {
  const sql = derivativeSql(env);
  // A direct job whose addresses may still write is not read at all; it is counted (card D2 decision 6).
  const waiting = await db.prepare(AWAITING_ADDRESSES_SQL).bind(datasets).first<{ n: number }>();
  counts.awaiting_addresses = waiting?.n ?? 0;
  const candidates = (await db.prepare(sql.candidates).bind(limit, datasets).all<CandidateStamp>())
    .results;
  for (const stamp of candidates) {
    counts.examined++;
    try {
      const decision = await keyStamp(stores, db, stamp);
      if (decision.kind === "later") {
        counts.later++;
        continue;
      }
      if (decision.kind === "unkeyable") {
        await skipStamp(db, stamp, decision.word, counts, decision.field);
        continue;
      }
      const f = decision.fields;
      const resolved = await resolveRunCheckpointMap(env, {
        recipe: f.recipe,
        version: f.recipe_version,
        imageDigest: stamp.image_digest,
      });
      if (resolved.kind === "refused") {
        counts.later++;
        continue;
      }
      if (resolved.kind === "release_recipe_mismatch") {
        await skipStamp(db, stamp, "key_invalid", counts, "recipe_version");
        continue;
      }
      const map = resolved.kind === "map" ? resolved.map : null;
      let inserted: D1Result;
      try {
        inserted = await db
          .prepare(sql.insert)
          .bind(
            decision.key,
            f.dataset,
            f.version,
            f.recipe,
            f.recipe_version,
            f.engine,
            f.input,
            f.profile,
            f.input_digest,
            decision.imageDigest,
            stamp.job_id,
            stamp.id,
            decision.objectCount,
            decision.bytes,
            f.serving_index ?? null,
            qualityPluginsOf(map),
            checkpointMapOf(map),
            stamp.parent_key,
            decision.unreadStores,
            decision.direct ? 1 : 0,
          )
          .run();
      } catch (err) {
        // Another call made this stamp's own row between the read and the insert: it is made, not an error.
        if (!looksUnique(err, "stamp_id")) throw err;
        counts.duplicate++;
        continue;
      }
      if ((inserted.meta?.changes ?? 0) > 0) {
        counts.created++;
        continue;
      }
      // Nothing was added: the key is held by a first derivative, the dataset is gone, or the dataset became
      // ineligible (unpublished or withdrawn) between the scan and this insert. Only the first two are final: an
      // ineligible dataset can become eligible again, so its stamp is left undecided for a later scan, which
      // applies the same eligibility rule and keys it once the dataset qualifies.
      // The holder's stamp is recorded with the skip, so a run's views read the derivative that holds its key.
      const held = await db
        .prepare(
          "SELECT stamp_id, state, retention, copied, taken_down_at FROM compute_derivatives WHERE key = ?1",
        )
        .bind(decision.key)
        .first<HeldRow>();
      // A key whose row failed or expired is not held for ever (card C2b): a later stamp of it starts the row
      // again, once its old objects are gone. Until then the stamp is left undecided and met again.
      if (held && restorable(held)) {
        if (held.copied > 0) {
          counts.later++;
          continue;
        }
        const restored = await db.batch([
          db
            .prepare(sql.restore)
            .bind(
              decision.key,
              stamp.job_id,
              stamp.id,
              decision.imageDigest,
              decision.objectCount,
              decision.bytes,
              qualityPluginsOf(map),
              checkpointMapOf(map),
              stamp.parent_key,
              held.stamp_id,
              decision.direct ? 1 : 0,
            ),
          db.prepare(RESTORE_SKIP_OLD_SQL).bind(decision.key, stamp.id, held.stamp_id),
          db.prepare(RESTORE_REPOINT_SQL).bind(decision.key, stamp.id, held.stamp_id),
        ]);
        if ((restored[0]?.meta?.changes ?? 0) > 0) {
          counts.restored++;
          console.log(
            `[compute-derivatives] derivative_restored key=${decision.key.slice(0, 12)} dataset=${stamp.dataset_id} was=${held.state}`,
          );
        } else {
          // Another call took the row first, or the dataset became ineligible: decided by a later scan.
          counts.later++;
        }
        continue;
      }
      if (!held) {
        const exists = await db
          .prepare("SELECT 1 AS present FROM datasets WHERE dataset_id = ?1")
          .bind(stamp.dataset_id)
          .first<{ present: number }>();
        if (exists) continue;
      }
      if (held) await skipStamp(db, stamp, "duplicate_key", counts, undefined, held.stamp_id);
      else await skipStamp(db, stamp, "dataset_gone", counts);
    } catch (err) {
      console.error(`[compute-derivatives] stamp_failed stamp=${stamp.id} error=${errorName(err)}`);
      counts.errored++;
    }
  }
}

/** End a copying row `failed` with a word and clean what it had copied, within what is left of the budget. */
async function failRow(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  word: DerivativeFailure,
  budgets: Budgets,
  counts: DerivativeSyncCounts,
): Promise<void> {
  const ended = await db.prepare(FAIL_ROW_SQL).bind(row.key, word, row.job_id).run();
  if ((ended.meta?.changes ?? 0) > 0) {
    counts.failed++;
    console.warn(
      `[compute-derivatives] derivative_failed key=${row.key.slice(0, 12)} dataset=${row.dataset_id} word=${word}`,
    );
  }
  // The tick cleans only the row it just ended (one listing and delete, no scan of the other ended rows); the
  // daily pass cleans whatever is left, this row included, on its own budget.
  if (budgets.cleanup === "own") {
    if (budgets.deletes.left > 0) {
      await cleanRow(stores, db, { ...row, settled: 0 }, budgets.deletes, counts);
    }
    return;
  }
  await cleanRows(stores, db, budgets.deletes, counts);
}

/**
 * A turn that made no progress for a reason that may pass (a copy the interface refused, a target the binding
 * does not see): counted `later`, and the row stays `copying` to be tried again, until it has failed
 * `DERIVATIVE_MAX_ATTEMPTS` turns in a row, when it ends `failed` with `copy_failed` and is no longer a copying
 * row for good. `attempts` is the count as it stands after this call's own progress.
 */
async function failedTurn(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  attempts: number,
  budgets: Budgets,
  counts: DerivativeSyncCounts,
): Promise<void> {
  counts.later++;
  if (attempts + 1 >= DERIVATIVE_MAX_ATTEMPTS) {
    await failRow(stores, db, row, "copy_failed", budgets, counts);
    return;
  }
  await db.prepare(NOTE_FAILED_TURN_SQL).bind(row.key, row.job_id).run();
}

/**
 * A copy that landed after its row ended must not be forgotten: when the count could not be advanced (or the
 * row could not be stored) and the row has meanwhile ended `failed` or `expired`, the object just written is
 * deleted, because the cleanup of that row may already have listed its prefix for the last time.
 */
async function dropLateObject(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  object: StoreRef,
): Promise<void> {
  const now = await getDerivative(db, row.key);
  if (now !== null && (now.state === "failed" || now.state === "expired")) {
    await bucketOf(stores, object).delete(object.key);
  }
}

/**
 * `derivative.json`: what the derivative is, so it never stands without saying what it was made from. It names
 * where its files are (`location`: the public prefix of a row stored direct, else its row location), the source
 * dataset's license and tier, and an `Attribution` sentence (card D2 decision 11). `product` is the job's, for a
 * row stored direct (its record is read from the public bucket).
 */
async function describe(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  files: ProductFile[],
  priorDescription: string | null,
  product: JobProduct | null = null,
): Promise<string | null> {
  // A keyed row already names its recipe's outputs. Only a new description reads release provenance.
  const binding =
    priorDescription === null
      ? await boundObject({ DB: db, COMPUTE_RECORDS: stores.records }, row.image_digest)
      : null;
  if (binding?.kind === "refused" && binding.retryable) throw new Error(binding.word);
  const wanted = recipeRequiredOutputs({ name: row.recipe });
  const recordDoc = await readJson(
    stores,
    outputRef(row.job_id, product, wanted.record),
    RECORD_READ_MAX_BYTES,
  );
  if (recordDoc.kind !== "ok") return null;
  const stated = asObject(asObject(asObject(recordDoc.value)?.extensions)?.nemar)?.process;
  const processBlock =
    asObject(stated) !== null && JSON.stringify(stated).length <= PROCESS_BLOCK_MAX_BYTES
      ? stated
      : null;
  // The version DOI is read through the repository's one rule (`VERSION_DOI_SQL`, which withholds it from an
  // anonymous dataset: its identifier is reserved and does not resolve), never by hand. The description is
  // an administrator's, but a citation that names an unresolvable identifier would be wrong all the same.
  // The dataset's name, authors, license and tier come with the version's DOI, in the same read.
  const versionRow = await db
    .prepare(
      `SELECT ${VERSION_DOI_SQL}, d.name AS dataset_name, d.authors AS authors, d.license AS license,
              d.license_tier AS license_tier
         FROM dataset_versions dv JOIN datasets d ON d.dataset_id = dv.dataset_id
        WHERE dv.dataset_id = ?1 AND ${VERSION_TAG_SQL("dv.version")} = ?2
        ORDER BY dv.id ASC LIMIT 1`,
    )
    .bind(row.dataset_id, row.version)
    .first<{
      doi: string | null;
      dataset_name: string | null;
      authors: string | null;
      license: string | null;
      license_tier: string | null;
    }>();
  const license = typeof versionRow?.license === "string" ? versionRow.license : null;
  const licenseTier = typeof versionRow?.license_tier === "string" ? versionRow.license_tier : null;
  const doi =
    typeof versionRow?.doi === "string" && /^10\.[0-9]{4,9}\/[!-~]{1,200}$/.test(versionRow.doi)
      ? versionRow.doi
      : null;
  const fields: DerivativeKeyFields = {
    dataset: row.dataset_id,
    version: row.version,
    recipe: row.recipe,
    recipe_version: row.recipe_version,
    engine: row.engine,
    input: row.input,
    profile: row.profile,
    input_digest: row.input_digest,
    ...(row.serving_index === null ? {} : { serving_index: row.serving_index }),
  };
  const citation = `Derived from ${row.dataset_id} version ${row.version}${
    doi === null ? "" : ` (DOI ${doi})`
  } by NEMAR's ${row.recipe} ${row.recipe_version}.`;
  // Who made the source and under which license, as the catalog stores them (card D2 decision 11).
  const name =
    typeof versionRow?.dataset_name === "string" ? versionRow.dataset_name : row.dataset_id;
  const authors = typeof versionRow?.authors === "string" ? versionRow.authors.trim() : "";
  const attribution = `${name}${authors === "" ? "" : `, by ${authors}`}, ${row.dataset_id} version ${
    row.version
  }${doi === null ? "" : `, DOI ${doi}`}, licensed ${license ?? "under an unknown license"}.`;
  const location = row.location === null ? derivativePublicPrefixOf(row) : (row.location as string);
  // Relocation carries the provenance recorded when the derivative was stored.
  const release =
    priorDescription === null
      ? binding?.kind === "bound"
        ? binding.object
        : null
      : readDerivativeRelease(asObject(JSON.parse(priorDescription).GeneratedBy)?.release);
  const description: Record<string, unknown> = {
    format: DERIVATIVE_DESCRIPTION_FORMAT,
    key_text: derivativeKeyText(fields),
    key: row.key,
    GeneratedBy: {
      recipe: row.recipe,
      recipe_version: row.recipe_version,
      engine: row.engine,
      image_digest: row.image_digest,
      ...(release == null
        ? {}
        : {
            release: {
              provider: release.provider,
              release: release.release,
              manifest_sha256: release.manifest_sha256,
            },
          }),
      job_id: row.job_id,
      process: processBlock,
    },
    location,
    SourceDatasets: [
      { id: row.dataset_id, version: row.version, doi, license, license_tier: licenseTier },
    ],
    Profile: row.profile,
    ...(row.profile === "serving" ? { Description: SERVING_PROFILE_SENTENCE } : {}),
    Citation: citation,
    Attribution: attribution,
    // A partial derivative (ADR 0123, amendment 2026-12-04) says so, and how many stores it lacks; which ones
    // and why are in the recipe's record, `stores_unread_rows`.
    ...(row.unread_stores === null ? {} : { Partial: { unread_stores: row.unread_stores } }),
    files: files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
  };
  return `${JSON.stringify(description, null, 2)}\n`;
}

/** Copy a copying row's files within the budget, each checked, and store it when all are in and described. */
async function copyRow(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  budgets: Budgets,
  counts: DerivativeSyncCounts,
  storeSql: string,
): Promise<void> {
  // The row's turn: rows are worked on by the longest wait, so ten that cannot be copied starve nothing.
  await db.prepare(TOUCH_ROW_SQL).bind(row.key, row.job_id).run();
  const product = await readProductFiles(stores.results, row.job_id);
  if (product.kind !== "ok") return failRow(stores, db, row, "source_missing", budgets, counts);
  const files = product.files;
  if (files.length !== row.object_count) {
    return failRow(stores, db, row, "copy_mismatch", budgets, counts);
  }
  let copied = row.copied;
  let attempts = row.attempts;
  while (copied < files.length && budgets.copies.left > 0) {
    const file = files[copied] as ProductFile;
    const sourceRef = outputRef(row.job_id, null, file.source);
    const targetRef = derivativeFileRef(row, file.path, isPrivate);
    const sourceBucket = computeBucketOf(sourceRef.store);
    const targetBucket = computeBucketOf(targetRef.store);
    if (sourceBucket === null || targetBucket === null) {
      throw new Error("a copy reaches only the R2 stores");
    }
    const source = await headStoreObject(stores.env, sourceRef);
    if (source.kind === "later") throw new Error(`the ${sourceRef.store} store is not bound`);
    if (source.kind === "absent")
      return failRow(stores, db, row, "source_missing", budgets, counts);
    // The platform verified the declared sizes when the job ended; a source that no longer says so is not copied.
    if (source.size !== file.size) {
      return failRow(stores, db, row, "copy_mismatch", budgets, counts);
    }
    try {
      await copyObject(
        stores.s3,
        { bucket: sourceBucket, key: sourceRef.key },
        { bucket: targetBucket, key: targetRef.key },
      );
    } catch (err) {
      if (!(err instanceof ComputeS3Error)) throw err;
      // The code and the HTTP status of the refusal: the message holds no key and no secret.
      console.error(
        `[compute-derivatives] copy_failed key=${row.key.slice(0, 12)} code=${err.code}${
          err.status === undefined ? "" : ` status=${err.status}`
        }`,
      );
      return failedTurn(stores, db, row, attempts, budgets, counts);
    }
    budgets.copies.left--;
    const target = await headStoreObject(stores.env, targetRef);
    if (target.kind === "later") throw new Error(`the ${targetRef.store} store is not bound`);
    if (target.kind === "absent") {
      // A copy the interface accepted that the binding cannot see: the binding and the bucket name do not
      // name one bucket, or the store is slow to show it. That is not a bad copy, so the row is not failed
      // for it (a failed row is final for its key): it waits and is tried again.
      console.error(`[compute-derivatives] target_missing key=${row.key.slice(0, 12)}`);
      return failedTurn(stores, db, row, attempts, budgets, counts);
    }
    if (target.size !== source.size || target.etag !== source.etag) {
      return failRow(stores, db, row, "copy_mismatch", budgets, counts);
    }
    const advanced = await db.prepare(ADVANCE_COPIED_SQL).bind(row.key, copied).run();
    if ((advanced.meta?.changes ?? 0) === 0) {
      // Another call, or an expiry, or a dataset's deletion, took the row: this call stops on it, and an object
      // it just wrote under a row that has ended is not left behind.
      await dropLateObject(stores, db, row, targetRef);
      return;
    }
    copied++;
    attempts = 0;
    counts.copied++;
  }
  if (copied < files.length) return;
  const text = await describe(stores, db, row, files, null);
  if (text === null) return failRow(stores, db, row, "source_missing", budgets, counts);
  const description = derivativeFileRef(row, DERIVATIVE_DESCRIPTION_FILE, isPrivate);
  await bucketOf(stores, description).put(description.key, text, {
    httpMetadata: { contentType: "application/json" },
  });
  const stored = await db.prepare(storeSql).bind(row.key).run();
  if ((stored.meta?.changes ?? 0) > 0) counts.stored++;
  else await dropLateObject(stores, db, row, description);
}

// --- Storing a row whose product went direct (card D2) ---------------------------------------------------------

/** The bytes one pass hashes at most (card D2 decision 7); a larger file is hashed alone, in a pass of its own. */
export const DIRECT_HASH_BYTES_PER_PASS = 256 * 1024 * 1024;

/**
 * The copy budget's units a direct row's first turn takes for its two listings: two list calls per 1,000
 * objects (card D2 decision 19), counted as object units of four subrequests each, so the listing of even the
 * largest product (100,000 files, 200 calls) stays inside one pass's object budget.
 */
export function directListingUnits(objects: number): number {
  return Math.ceil((2 * Math.max(1, Math.ceil(objects / 1000))) / 4);
}

const isCheckedText = (path: string): boolean => path.endsWith(".json") || path.endsWith(".tsv");

/**
 * The turns in a row that end a direct row for a file that cannot be read while the store answers for the others, and
 * the minutes that must lie between two turns for the later one to count: at least 15 hours in all, so a fault of the
 * store that spares some of its objects does not end a good row, and passes started by hand add nothing.
 */
export const DIRECT_UNREAD_TURNS = 96;
export const DIRECT_UNREAD_SPACING_MINUTES = 10;

/** End a row stored direct `failed` (its objects left to the orphan sweep), and say so. */
async function failDirectRow(
  db: D1Database,
  row: DerivativeRow,
  word: DerivativeFailure,
  counts: DerivativeSyncCounts,
): Promise<void> {
  const ended = await db.prepare(FAIL_DIRECT_ROW_SQL).bind(row.key, word, row.job_id).run();
  if ((ended.meta?.changes ?? 0) > 0) {
    counts.failed++;
    console.warn(
      `[compute-derivatives] derivative_failed key=${row.key.slice(0, 12)} dataset=${row.dataset_id} word=${word}`,
    );
  }
}

/**
 * A direct row's turn that ended at a file it could not read (`verifyDirectGroup`), after what was verified before it
 * was counted: `errored`, and the row waits for its next turn. The turn counts toward the row's end only when it
 * verified nothing, the store answered for another file, and it is `DIRECT_UNREAD_SPACING_MINUTES` after the turn
 * before it. True once there are `DIRECT_UNREAD_TURNS` of those in a row: the caller then ends the row, so that a file
 * nobody can read does not keep its product public and unchecked for ever.
 */
async function unreadTurn(
  db: D1Database,
  row: DerivativeRow,
  unread: { error: unknown; reached: boolean },
  progressed: boolean,
  counts: DerivativeSyncCounts,
): Promise<boolean> {
  counts.errored++;
  const last =
    row.last_attempt_at === null ? 0 : Date.parse(`${row.last_attempt_at.replace(" ", "T")}Z`);
  const spaced = Date.now() - last >= DIRECT_UNREAD_SPACING_MINUTES * 60_000;
  const counted = unread.reached && !progressed && spaced;
  const turns = progressed ? 0 : row.attempts + (counted ? 1 : 0);
  console.error(
    `[compute-derivatives] direct_unread key=${row.key.slice(0, 12)} error=${errorName(unread.error)} store_answers=${unread.reached} turns=${turns}`,
  );
  if (!counted) return false;
  if (turns >= DIRECT_UNREAD_TURNS) return true;
  await db.prepare(NOTE_FAILED_TURN_SQL).bind(row.key, row.job_id).run();
  return false;
}

/**
 * Verify and publish a row whose product went direct (card D2 decision 7), within the budget: no byte is copied.
 * At its first turn (`copied = 0`) its public folder and records prefix together must list exactly the manifest's
 * product files at their sizes; then the files, in manifest order from `copied`, are verified in groups
 * (`verifyDirectGroup` in `compute-direct-verify.ts`, which says how each kind of file is checked), one object unit of
 * the budget a file and at most `Budgets.hashBytes` a turn, and each group's verified files are counted in one
 * statement. When every file holds, the full `derivative.json` goes to the records prefix and the public one to the
 * folder, and the row is stored. A difference fails the row `upload_mismatch` with `copied = 0` (the cleanup never selects it; its objects
 * are the orphan sweep's, card D4). A runner fact fails it `runner_facts_public` with its count of objects left
 * (`FAIL_ROW_SQL`), so the cleanup selects it until its public folder holds no version and its public objects go
 * in this pass as far as the delete budget reaches, durably after it (`cleanRow` keeps its records prefix). A store
 * that is not configured is `later`; a file that cannot be read is `unreadTurn`'s, and a row with such turns behind it
 * begins with that one file alone, so it costs a pass next to nothing until the file is read. The files are checked
 * whether or not the dataset is eligible, but the row is stored only while it is (`storeDirectRowSql`); otherwise it
 * stays `copying`, every file checked, and is not taken again until the dataset qualifies (`copyingRowsSql`).
 *
 * KNOWN LIMIT: `attempts` counts only the turns `unreadTurn` says, unlike a refused copy's (`failedTurn`), so an
 * outage of S3 never ends a direct row, and the row takes its turn again on every pass.
 * Direct rows are served first (`SERVED_FIRST_SQL`), so as many of them as a pass has row slots (three on the tick)
 * can hold every slot while the outage lasts: rows of superseded versions then get none, and the current release's
 * copying rows only their share of the turns, though the results bucket they copy from can be reached.
 */
async function storeDirectRow(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  budgets: Budgets,
  counts: DerivativeSyncCounts,
  storeSql: string,
): Promise<void> {
  await db.prepare(TOUCH_ROW_SQL).bind(row.key, row.job_id).run();
  const options = publicStoreOptions(stores.env);
  if (options === null) {
    counts.later++;
    return;
  }
  // The job's declaration says where its product went and by which rule; it must be this row's folder.
  const product = await readJobProduct(stores.env, row.job_id);
  if (
    product === null ||
    product.product_location !== derivativePublicPrefixOf(row) ||
    product.product_records !== derivativeRecordsPrefixOf(row)
  ) {
    return failDirectRow(db, row, "upload_mismatch", counts);
  }
  const manifest = await readProductFiles(stores.results, row.job_id);
  if (manifest.kind !== "ok") return failDirectRow(db, row, "source_missing", counts);
  const files = manifest.files;
  if (files.length !== row.object_count) return failDirectRow(db, row, "upload_mismatch", counts);
  const checked = product.product_rule === "checked";

  let copied = row.copied;
  if (copied === 0) {
    // The listings are charged to the object budget, and always leave room for one file: a row whose listings
    // need more than what is left waits for a pass where it comes first; one that needs more than a whole pass
    // takes the pass (at most one object unit over, since the largest product needs 50, the tick's budget).
    const units = directListingUnits(files.length);
    if (budgets.copies.left <= units && budgets.copies.left < budgets.copiesFull) return;
    budgets.copies.left -= Math.min(units, budgets.copies.left - 1);
    const listedPublic = await listStoreObjects(stores.env, "public", product.product_location);
    const listedRecords = await listStoreObjects(stores.env, "records", product.product_records);
    if (listedPublic === null || listedRecords === null) {
      counts.later++;
      return;
    }
    const wanted = new Map<string, number>();
    for (const f of files) {
      const ref = derivativeFileRef(row, f.path, isPrivate);
      wanted.set(`${ref.store}\u0000${ref.key}`, f.size);
    }
    const listed = [
      ...[...listedPublic].map(([key, o]) => [`public\u0000${key}`, o.size] as const),
      ...[...listedRecords].map(([key, o]) => [`records\u0000${key}`, o.size] as const),
    ];
    if (listed.length !== wanted.size || listed.some(([k, size]) => wanted.get(k) !== size)) {
      return failDirectRow(db, row, "upload_mismatch", counts);
    }
  }

  let read = 0;
  let progressed = false;
  const verifying = { env: stores.env, row, files, checked, retries: budgets.retries };
  while (copied < files.length && budgets.copies.left > 0) {
    // A file over the pass's read budget is read alone, in a pass of its own.
    const most = row.attempts > 0 && !progressed ? 1 : budgets.copies.left;
    const end = directGroupEnd(files, copied, most, read, budgets.hashBytes);
    if (end === copied) break;
    budgets.copies.left -= end - copied;
    read += directReadBytes(files.slice(copied, end));
    const verdict = await verifyDirectGroup(verifying, copied, end);
    if (verdict.kind === "facts") {
      return failRunnerFacts(stores, db, row, verdict.count, budgets, counts);
    }
    if (verdict.kind === "mismatch") return failDirectRow(db, row, "upload_mismatch", counts);
    if (verdict.files > 0) {
      const advanced = await db
        .prepare(ADVANCE_VERIFIED_SQL)
        .bind(row.key, copied, verdict.files, row.job_id)
        .run();
      // Another call, an expiry, a dataset's deletion or a later run took the row: this call stops on it.
      if ((advanced.meta?.changes ?? 0) === 0) return;
      copied += verdict.files;
      counts.verified += verdict.files;
      progressed = true;
    }
    if (verdict.unread !== null) {
      if (!(await unreadTurn(db, row, verdict.unread, progressed, counts))) return;
      // The row ends. A fact in a file nobody looked at must still delete the product now, not in the sweep's time.
      const facts = await findDirectFacts(verifying, copied + 1, budgets.copies, budgets.hashBytes);
      if (facts > 0) return failRunnerFacts(stores, db, row, facts, budgets, counts);
      return failDirectRow(db, row, "upload_mismatch", counts);
    }
  }
  if (copied < files.length) return;

  // Publish: the full description beside the runner file, the public one in the folder, then the row.
  const text = await describe(stores, db, row, files, null, product);
  if (text === null) return failDirectRow(db, row, "source_missing", counts);
  await stores.records.put(derivativeRecordsRef(row, DERIVATIVE_DESCRIPTION_FILE).key, text, {
    httpMetadata: { contentType: "application/json" },
  });
  const publicText = publicDescriptionText(publicDescription(JSON.parse(text)));
  await putDerivativeObject(
    options,
    `${product.product_location}${DERIVATIVE_DESCRIPTION_FILE}`,
    new TextEncoder().encode(publicText),
    "application/json",
  );
  const stored = await db.prepare(storeSql).bind(row.key, row.job_id).run();
  if ((stored.meta?.changes ?? 0) > 0) counts.stored++;
  else {
    counts.later++;
    console.warn(
      `[compute-derivatives] direct_not_stored key=${row.key.slice(0, 12)} dataset=${row.dataset_id}`,
    );
  }
}

/**
 * A checked row whose public file holds a runner fact (ADR 0175 decision 4): failed `runner_facts_public` with its
 * count of objects left (`FAIL_ROW_SQL`), so `CLEAN_ROWS_SQL` keeps selecting it until no version of its public
 * folder is left; then as much of that folder as the pass's delete budget reaches is deleted now, every version,
 * and the daily cleanup finishes the rest (`cleanRow` keeps its records prefix for an administrator). One log line
 * with the count.
 */
async function failRunnerFacts(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  problems: number,
  budgets: Budgets,
  counts: DerivativeSyncCounts,
): Promise<void> {
  const ended = await db
    .prepare(FAIL_ROW_SQL)
    .bind(row.key, "runner_facts_public", row.job_id)
    .run();
  if ((ended.meta?.changes ?? 0) === 0) return;
  counts.failed++;
  const before = counts.deleted;
  if (budgets.deletes.left > 0) {
    await cleanRow(
      stores,
      db,
      { ...row, failure: "runner_facts_public", settled: 0 },
      budgets.deletes,
      counts,
    );
  }
  console.warn(
    `[compute-derivatives] runner_facts_public key=${row.key.slice(0, 12)} dataset=${row.dataset_id} problems=${problems} deleted=${counts.deleted - before}`,
  );
}

export interface DerivativeSyncOptions {
  /** Objects copied at most this call. Default 100, at most `DERIVATIVE_MAX_OBJECTS`. */
  maxObjects?: number;
  /** Keys deleted at most this call, a budget of its own. Default and most `DERIVATIVE_DELETE_KEYS_PER_CALL`. */
  maxDeletes?: number;
  /** Bytes read at most this call to hash direct rows' files. Default and most `DIRECT_HASH_BYTES_PER_PASS`. */
  maxHashBytes?: number;
  /** Stamps examined at most this call. Default and most `DERIVATIVE_STAMPS_PER_CALL`. */
  maxStamps?: number;
  /** Copying rows worked on at most this call. Default and most `DERIVATIVE_ROWS_PER_CLEANUP`. */
  maxRows?: number;
  /**
   * False for the storing tick (`runComputeDerivativesTickCron`): no expiry, no cleanup of failed or expired rows
   * and no checkpoint-map fill, which stay the daily pass's; a row that fails during the pass has one batch of its
   * own objects deleted and nothing else. Default true.
   */
  retention?: boolean;
  /**
   * Key and store only these datasets (card D2 decision 12), at most `DERIVATIVE_SYNC_DATASETS_MAX` ids; expiry
   * and cleanup stay global. Absent: every dataset.
   */
  datasets?: readonly string[];
  /**
   * False for the daily pass with `COMPUTE_DERIVATIVES_CRON` off: no stamp is keyed (or restored) and no row is
   * copied; expiry, cleanup, the `restore_waiting` warning, the checkpoint-map fill and the `stored` resolution of
   * decided runs still run. A zero budget cannot say this, because every budget is clamped to at least 1.
   * Default true.
   */
  keying?: boolean;
}

/** The most datasets one filtered sync names. */
export const DERIVATIVE_SYNC_DATASETS_MAX = 50;

/** A requested bound as a whole number from 1 to `most`, the default when none was asked for. */
const bounded = (requested: number | undefined, fallback: number, most: number): number => {
  const value = requested ?? fallback;
  return Math.max(1, Math.min(most, Number.isFinite(value) ? Math.floor(value) : 1));
};

/** Rows made before migration 0160 use the frozen versions' maps. */
async function backfillCheckpointMaps(db: D1Database): Promise<void> {
  let filled = 0;
  for (const { name, version, checkpoints } of legacyCheckpointMaps()) {
    const map = checkpointMapOf(checkpoints);
    if (map === null) continue;
    const done = await db.prepare(FILL_CHECKPOINT_MAP_SQL).bind(map, name, version).run();
    filled += done.meta?.changes ?? 0;
  }
  if (filled > 0) console.log(`[compute-derivatives] checkpoint_maps_filled rows=${filled}`);
}

/**
 * One bounded pass over the store: mark what is due `expired` and delete the objects of failed and expired rows,
 * decide the stamps that have no derivative (a row for each keyable one), copy, and resolve the `stored`
 * checkpoint of the runs whose derivative is decided. `retention: false` skips the first step, `keying: false`
 * the deciding and the copying. Nothing here throws for a stamp or a row: each is handled
 * in its own try and counted. With the store dark it answers
 * `{ available: false }` and writes nothing.
 */
export async function syncDerivatives(
  env: Bindings,
  options: DerivativeSyncOptions = {},
): Promise<DerivativeSyncResult> {
  const stores = storesOf(env);
  if (stores === null) return { available: false };
  if (
    options.datasets !== undefined &&
    (options.datasets.length < 1 || options.datasets.length > DERIVATIVE_SYNC_DATASETS_MAX)
  ) {
    throw new RangeError(`a filtered sync names 1 to ${DERIVATIVE_SYNC_DATASETS_MAX} datasets`);
  }
  const datasets = options.datasets === undefined ? null : JSON.stringify([...options.datasets]);
  const copies = bounded(
    options.maxObjects,
    DERIVATIVE_DEFAULT_MAX_OBJECTS,
    DERIVATIVE_MAX_OBJECTS,
  );
  const budgets: Budgets = {
    copies: { left: copies },
    copiesFull: copies,
    retries: { left: copies },
    hashBytes: bounded(
      options.maxHashBytes,
      DIRECT_HASH_BYTES_PER_PASS,
      DIRECT_HASH_BYTES_PER_PASS,
    ),
    deletes: {
      left: bounded(
        options.maxDeletes,
        DERIVATIVE_DELETE_KEYS_PER_CALL,
        DERIVATIVE_DELETE_KEYS_PER_CALL,
      ),
    },
    cleanup: options.retention === false ? "own" : "all",
  };
  const db = env.DB;
  const counts = emptyCounts();
  const maxStamps = bounded(
    options.maxStamps,
    DERIVATIVE_STAMPS_PER_CALL,
    DERIVATIVE_STAMPS_PER_CALL,
  );
  const retention = options.retention !== false;
  const maxRows = bounded(
    options.maxRows,
    DERIVATIVE_ROWS_PER_CLEANUP,
    DERIVATIVE_ROWS_PER_CLEANUP,
  );

  // 1. What is due goes: the date passes (or the dataset was deleted), the row stays. Deleting has a budget
  //    of its own, so a large expiry cannot take the copies' turn.
  if (retention) {
    try {
      const due = await db.prepare(EXPIRE_DUE_SQL).run();
      counts.expired = due.meta?.changes ?? 0;
      await cleanRows(stores, db, budgets.deletes, counts);
    } catch (err) {
      console.error(`[compute-derivatives] expire_failed error=${errorName(err)}`);
      counts.errored++;
    }

    // 1a. Stamps held back by a cleanup that has taken too long are said, at warning level.
    try {
      const waiting = await db
        .prepare(RESTORE_WAITING_SQL)
        .first<{ stamps: number; days: number | null }>();
      if (waiting !== null && waiting.stamps > 0) {
        console.warn(
          `[compute-derivatives] restore_waiting stamps=${waiting.stamps} oldest_days=${waiting.days ?? 0}`,
        );
      }
    } catch (err) {
      console.error(`[compute-derivatives] restore_waiting_failed error=${errorName(err)}`);
      counts.errored++;
    }

    try {
      await backfillCheckpointMaps(db);
    } catch (err) {
      console.error(`[compute-derivatives] checkpoint_map_fill_failed error=${errorName(err)}`);
      counts.errored++;
    }
  }

  const keying = options.keying !== false;

  // 2. The stamps that have no derivative are decided, and a keyable one gets its row.
  if (keying) {
    try {
      await keyNewStamps(env, stores, db, counts, maxStamps, datasets);
    } catch (err) {
      console.error(`[compute-derivatives] scan_failed error=${errorName(err)}`);
      counts.errored++;
    }
  }

  // 3. Rows copy, the current release's and the direct ones first and then the row that waited longest, with what is
  //    left of the copy budget.
  if (keying) {
    try {
      const text = derivativeSql(env);
      const rows = (await db.prepare(text.copying).bind(maxRows, datasets).all<DerivativeRow>())
        .results;
      for (const row of rows) {
        if (budgets.copies.left < 1) break;
        try {
          // A row whose product went direct is verified where it is; any other is copied (card D2).
          if (row.location === null) {
            await storeDirectRow(stores, db, row, budgets, counts, text.storeDirect);
          } else {
            await copyRow(stores, db, row, budgets, counts, text.store);
          }
        } catch (err) {
          console.error(
            `[compute-derivatives] row_failed key=${row.key.slice(0, 12)} error=${errorName(err)}`,
          );
          counts.errored++;
          // A turn that threw is a turn without progress: it counts toward a copied row's tries. A direct row's count
          // only what `unreadTurn` says, because an outage throws here too.
          if (row.location === null) continue;
          await db
            .prepare(NOTE_FAILED_TURN_SQL)
            .bind(row.key, row.job_id)
            .run()
            .catch(() => undefined);
        }
      }
    } catch (err) {
      console.error(`[compute-derivatives] copy_scan_failed error=${errorName(err)}`);
      counts.errored++;
    }
  }

  // 3b. The folders of direct products that never became a stored derivative, 7 days after their job ended, from
  //     what is left of the delete budget (card D4), after this pass's decisions so its counts say where the pass
  //     left them. Retention's, so never the storing tick's, and whatever `keying` is.
  if (retention) {
    try {
      await sweepOrphans(stores, db, budgets.deletes, counts);
    } catch (err) {
      console.error(`[compute-derivatives] orphan_sweep_failed error=${errorName(err)}`);
      counts.errored++;
    }

    // 3c. The derivatives of deleted datasets (card D8), every version, from what is left of the delete budget. Also
    //     retention's, so never the storing tick's, and whatever `keying` is.
    try {
      await purgeDeletedDatasets(stores, db, budgets.deletes, counts);
    } catch (err) {
      console.error(`[compute-derivatives] purge_failed error=${errorName(err)}`);
      counts.errored++;
    }
  }

  // 4. Each run whose derivative is now decided (a skip logged, a row stored, failed or expired) has its `stored`
  //    checkpoint resolved now, as many as this pass can have decided, so the grid, the coverage and a run's
  //    detail (which never sync) read the decision at once; the stamp sync resolves any left over. It never
  //    throws: a row that cannot be resolved is logged and counted by it.
  const stored = await resolveDecidedStored(db, maxStamps + maxRows);
  counts.errored += stored.errored;
  return { available: true, ...counts };
}

/**
 * The daily call: production only (it refuses anywhere else by itself, and the cron places it in the
 * production block too), one `syncDerivatives` with the default budget. Retention is always automatic: with
 * `COMPUTE_DERIVATIVES_CRON` anything but exactly "1" (the owner's switch, ADR 0123 amendment 2026-12-10) the
 * pass still expires what is due, cleans the objects of ended rows (a deleted dataset's included) and says the
 * stamps a cleanup holds back (`restore_waiting`), sweeps the orphaned direct products (card D4) and purges the
 * derivatives of deleted datasets (card D8), but keys no
 * stamp and copies nothing; storing is then done with `POST /admin/compute/derivatives/sync`. Null when it did not
 * run.
 */
export async function runComputeDerivativesCron(
  env: Bindings,
): Promise<DerivativeSyncResult | null> {
  if (!isExactProduction(env)) return null;
  const result = await syncDerivatives(env, {
    maxObjects: DERIVATIVE_DEFAULT_MAX_OBJECTS,
    keying: env.COMPUTE_DERIVATIVES_CRON === "1",
  });
  return result.available ? result : null;
}

/**
 * The storing tick (card C2, plan finding F3, ADR 0148 decision 9): a pass on the 30-minute tick, so a large
 * product reaches `stored` in hours and not in weeks of daily passes. It keys at most `DERIVATIVE_TICK_STAMPS`
 * stamps, works on at most `DERIVATIVE_TICK_ROWS` copying rows and copies at most `DERIVATIVE_TICK_MAX_OBJECTS`
 * objects (at most `DERIVATIVE_TICK_SUBREQUEST_CEILING` subrequests, see the bounds). It runs no expiry, no
 * cleanup of ended rows and no checkpoint-map fill, which stay the daily pass's; a row it ends `failed` has one
 * batch of its own objects deleted and nothing else. Production only, like the daily pass: it refuses anywhere
 * else by itself, and the tick places it in the production block. It runs only when `COMPUTE_DERIVATIVES_CRON`
 * is exactly "1" (the owner's switch, ADR 0123 amendment 2026-12-10); off, it does nothing at all, since it
 * never did retention, and storing is done with `POST /admin/compute/derivatives/sync`. Null when it did not run.
 */
export async function runComputeDerivativesTickCron(
  env: Bindings,
): Promise<DerivativeSyncResult | null> {
  if (!isExactProduction(env)) return null;
  if (env.COMPUTE_DERIVATIVES_CRON !== "1") return null;
  const result = await syncDerivatives(env, {
    maxObjects: DERIVATIVE_TICK_MAX_OBJECTS,
    maxStamps: DERIVATIVE_TICK_STAMPS,
    maxRows: DERIVATIVE_TICK_ROWS,
    retention: false,
  });
  return result.available ? result : null;
}

/**
 * The one log line of a pass, only when something happened: which pass (`tick` or `daily`) and counts, never a
 * key or a path.
 */
export function derivativesLogLine(
  result: DerivativeSyncResult,
  pass: "tick" | "daily",
): { level: "error" | "log"; line: string } | null {
  if (!result.available) return null;
  const unkeyable = Object.values(result.derivative_unkeyable).reduce((a, b) => a + (b ?? 0), 0);
  const active =
    result.created +
    result.restored +
    result.duplicate +
    unkeyable +
    result.copied +
    result.stored +
    result.failed +
    result.expired +
    result.deleted +
    result.later +
    result.errored +
    result.awaiting_addresses +
    result.verified +
    result.orphans_deleted +
    result.orphans_waiting +
    result.orphans_overdue +
    result.orphans_undecided +
    result.datasets_purging +
    result.objects_purged;
  if (active === 0) return null;
  return {
    level: result.errored > 0 ? "error" : "log",
    line:
      `[compute-derivatives] pass=${pass} examined=${result.examined} created=${result.created} restored=${result.restored} duplicate=${result.duplicate} ` +
      `unkeyable=${unkeyable} copied=${result.copied} stored=${result.stored} failed=${result.failed} ` +
      `expired=${result.expired} deleted=${result.deleted} later=${result.later} errored=${result.errored} ` +
      `awaiting_addresses=${result.awaiting_addresses} verified=${result.verified} ` +
      `orphans_deleted=${result.orphans_deleted} orphans_waiting=${result.orphans_waiting} ` +
      `orphans_overdue=${result.orphans_overdue} orphans_undecided=${result.orphans_undecided} ` +
      `datasets_purging=${result.datasets_purging} objects_purged=${result.objects_purged}`,
  };
}

// --- Reading -------------------------------------------------------------------------------------------------------

/** The most rows a listing returns. */
export const DERIVATIVE_LIST_MAX = 200;

/** A dataset's derivatives (or every one), newest first. */
export async function listDerivatives(
  db: D1Database,
  filter: { dataset?: string; limit?: number },
): Promise<DerivativeRow[]> {
  const limit = Math.min(DERIVATIVE_LIST_MAX, Math.max(1, filter.limit ?? 50));
  const statement =
    filter.dataset === undefined
      ? db
          .prepare(
            `SELECT ${DERIVATIVE_COLUMNS} FROM compute_derivatives ORDER BY created_at DESC, key ASC LIMIT ?1`,
          )
          .bind(limit)
      : db
          .prepare(
            `SELECT ${DERIVATIVE_COLUMNS} FROM compute_derivatives WHERE dataset_id = ?1
              ORDER BY created_at DESC, key ASC LIMIT ?2`,
          )
          .bind(filter.dataset, limit);
  return (await statement.all<DerivativeRow>()).results;
}

export async function getDerivative(db: D1Database, key: string): Promise<DerivativeRow | null> {
  return db.prepare(BY_KEY_SQL).bind(key).first<DerivativeRow>();
}

/**
 * One derivative as an administrator reads it: its row and, when it is stored, its description (`derivative.json`
 * parsed). A description that cannot be read is `null`, and nothing else of the bucket is ever returned.
 */
export async function getDerivativeView(
  env: Bindings,
  key: string,
): Promise<{ row: DerivativeRow; description: unknown } | null> {
  const row = await getDerivative(env.DB, key);
  if (row === null) return null;
  let description: unknown = null;
  if (row.state === "stored") {
    try {
      // A row stored direct: the full description, beside its runner file in the records bucket (the public
      // folder holds the public one).
      const read = await readStoreObject(
        env,
        row.location === null
          ? derivativeRecordsRef(row, DERIVATIVE_DESCRIPTION_FILE)
          : derivativeFileRef(row, DERIVATIVE_DESCRIPTION_FILE, isPrivate),
        DERIVATIVE_DESCRIPTION_READ_MAX_BYTES,
      );
      if (read.kind === "ok") description = JSON.parse(new TextDecoder().decode(read.bytes));
      if (read.kind === "too_large") {
        console.error(`[compute-derivatives] description_too_large key=${row.key.slice(0, 12)}`);
      }
    } catch (err) {
      // The row is still answered; the description is null, and why is logged (the error's name, never a key).
      console.error(
        `[compute-derivatives] description_unreadable key=${row.key.slice(0, 12)} error=${errorName(err)}`,
      );
      description = null;
    }
  }
  return { row, description };
}

// --- Promotion -----------------------------------------------------------------------------------------------------

/** The most ancestors a promotion follows through `parent_key` (a chain longer than this, or a loop, is refused). */
export const DERIVATIVE_PARENT_CHAIN_MAX = 8;

/** Why a child's promotion is refused for its parent, one fixed word each (ADR 0148 decision 11). */
export const PARENT_PROMOTION_REFUSALS = [
  "parent_missing",
  "parent_not_stored",
  "parent_expired",
  "parent_ineligible",
  "parent_chain_invalid",
  // An ancestor whose files are still under d/{key}/ (card D3): it must be relocated before it is raised.
  "parent_legacy_location",
] as const;

export type ParentPromotionRefusal = (typeof PARENT_PROMOTION_REFUSALS)[number];

export type PromoteResult =
  | { ok: true; row: DerivativeRow; parents: string[] }
  | {
      ok: false;
      code:
        | "derivatives_unavailable"
        | "owner_only"
        | "derivative_not_found"
        | "not_promotable"
        | "legacy_location"
        | "partial_supersedes_whole";
    }
  | {
      ok: false;
      code: "parent_not_promotable";
      reason: ParentPromotionRefusal;
      parent_key: string;
    };

/** A row as the promotion reads it: its row, whether its date has passed, and whether its dataset is live. */
type Ancestor = DerivativeRow & { due: number; live: number };

const ancestorSql = (eligible: string): string => `SELECT ${DERIVATIVE_COLUMNS},
    (expires_at IS NOT NULL AND expires_at <= datetime('now')) AS due,
    EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = compute_derivatives.dataset_id AND ${eligible}) AS live
  FROM compute_derivatives WHERE key = ?1`;

/** Whether row `alias`'s dataset passes the eligibility predicate. */
const liveOf = (alias: string, eligible: string): string =>
  `EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = ${alias}.dataset_id AND ${eligible})`;

/**
 * THE WHOLE PROMOTION HOLDS, as a condition every ancestor's statement carries, so the batch is all or nothing:
 * the child (`?2`) still stands where it was read (the class it is raised from, stored, not under d/{key}/, not
 * due, its dataset live), and every ancestor (from `?3`) is stored, not under d/{key}/, not due and live. Evaluated
 * inside the batch's one transaction: a row that moved after the read leaves every statement of the batch
 * matching nothing. Exported, with {@link raiseAncestorSql}, so a test replays each term at statement level.
 */
export const promotionHoldsSql = (
  count: number,
  to: "catalog" | "published",
  eligible: string,
  guardPartial = false,
): string => {
  // Not due: no date (every production row, ADR 0174) or a date still ahead.
  const childDate = "(c.expires_at IS NULL OR c.expires_at > datetime('now'))";
  const child = `EXISTS (SELECT 1 FROM compute_derivatives c WHERE c.key = ?2
       AND c.retention = '${to === "catalog" ? "canary" : "catalog"}' AND c.state = 'stored'
       AND ${NOT_LEGACY_SQL("c")} AND ${childDate} AND ${liveOf("c", eligible)}${guardPartial ? ` AND ${partialGuardSql("c")}` : ""})`;
  const ancestors = Array.from(
    { length: count },
    (_, i) => `EXISTS (SELECT 1 FROM compute_derivatives a WHERE a.key = ?${i + 3}
       AND a.state = 'stored' AND ${NOT_LEGACY_SQL("a")}
       AND (a.expires_at IS NULL OR a.expires_at > datetime('now'))
       AND ${liveOf("a", eligible)})`,
  );
  return [child, ...ancestors].map((t) => `AND ${t}`).join("\n   ");
};

/**
 * Raise an ancestor to `catalog` (from `canary`, or a `catalog` row's date cleared, so it is kept as long as
 * the child) or to `published` (from `canary` or `catalog`), only while the whole promotion holds and the ancestor
 * itself is not under d/{key}/. `?1` the ancestor, `?2` the child, `?3` on every ancestor.
 */
export const raiseAncestorSql = (
  count: number,
  to: "catalog" | "published",
  eligible: string,
  guardPartial = false,
): string => `UPDATE compute_derivatives SET retention = '${to}', expires_at = NULL
 WHERE key = ?1 AND retention IN ('canary', 'catalog') AND state = 'stored'
   AND ${NOT_LEGACY_SQL("compute_derivatives")}
   ${guardPartial ? `AND (retention <> 'canary' OR ${partialGuardSql("compute_derivatives")})` : ""}
   ${promotionHoldsSql(count, to, eligible, guardPartial)}`;

/**
 * The child's promotion holds only if every ancestor now stands at the target class or above, stored and with no
 * date, after the ancestors' statements in the same batch. Ancestor keys from `?2`.
 */
const ancestorsRaisedSql = (count: number, to: "catalog" | "published"): string =>
  Array.from(
    { length: count },
    (_, i) => `AND EXISTS (SELECT 1 FROM compute_derivatives p WHERE p.key = ?${i + 2}
       AND p.state = 'stored' AND p.expires_at IS NULL
       AND p.retention IN (${to === "catalog" ? "'catalog', 'published'" : "'published'"}))`,
  ).join("\n   ");

/**
 * The ancestors of a row through `parent_key`, nearest first, or the refusal of the first that cannot be raised:
 * missing (`parent_missing`), expired or due (`parent_expired`), failed or still copying (`parent_not_stored`),
 * its dataset gone or no longer eligible (`parent_ineligible`), its files still under d/{key}/
 * (`parent_legacy_location`, card D3), or a loop or a chain past {@link DERIVATIVE_PARENT_CHAIN_MAX}
 * (`parent_chain_invalid`).
 */
async function ancestorsOf(
  db: D1Database,
  eligible: string,
  child: DerivativeRow,
): Promise<
  { ok: true; ancestors: Ancestor[] } | { ok: false; reason: ParentPromotionRefusal; key: string }
> {
  const ancestors: Ancestor[] = [];
  const seen = new Set<string>([child.key]);
  let next = child.parent_key;
  while (next !== null) {
    if (seen.has(next) || ancestors.length >= DERIVATIVE_PARENT_CHAIN_MAX) {
      return { ok: false, reason: "parent_chain_invalid", key: next };
    }
    seen.add(next);
    const row = await db.prepare(ancestorSql(eligible)).bind(next).first<Ancestor>();
    if (row === null) return { ok: false, reason: "parent_missing", key: next };
    if (row.state === "expired" || (row.state === "stored" && row.due === 1)) {
      return { ok: false, reason: "parent_expired", key: next };
    }
    if (row.state !== "stored") return { ok: false, reason: "parent_not_stored", key: next };
    if (row.live !== 1) return { ok: false, reason: "parent_ineligible", key: next };
    if (row.location !== null) return { ok: false, reason: "parent_legacy_location", key: next };
    ancestors.push(row);
    next = row.parent_key;
  }
  return { ok: true, ancestors };
}

/** Whether an ancestor must be written for a child raised to `to`: below `to`, or at `catalog` with a date. */
const ancestorNeedsRaise = (row: Ancestor, to: "catalog" | "published"): boolean =>
  row.retention !== "published" &&
  (to === "published" || row.retention === "canary" || row.expires_at !== null);

/**
 * Raise a derivative's class, one step, and its ancestors with it (ADR 0148 decision 11).
 *
 * The step: `catalog` (any administrator, only a stored `canary` row not yet due whose dataset is live; every
 * other `catalog` row of its dataset, recipe, input and profile is superseded in the same batch, unless a kept
 * row names it as its parent) or `published` (the OWNER only, only such a `catalog` row). No path lowers a class.
 * THE OWNER RULE IS HERE and nowhere else, before any row is read, so no route can forget it; the audit rows are
 * written in the same batch and only for a row the promotion changed.
 *
 * A row whose files are still under d/{key}/ (its `location` is set) is never raised (card D3; ADR 0175 decision
 * 5): it is refused `legacy_location` until a relocation has moved it into its folder, an ancestor in that state
 * refuses its child `parent_not_promotable` with `parent_legacy_location`, and every statement of the batch
 * carries the same condition, so a row read before a relocation is never raised past it.
 *
 * The parents: a child (an ICA derivative) is kept only with what it was made from, so promoting it raises every
 * ancestor its `parent_key` chain names to at least the child's new class, with no date (an ancestor already at
 * that class or above keeps its class; none is ever lowered), each audited, and an ancestor raised to `catalog`
 * supersedes the other `catalog` rows of its own dataset, recipe, input and profile. ALL OR NOTHING: the child is
 * read first (a child past its date or of a dataset no longer eligible is refused `not_promotable`), then every
 * ancestor (one that cannot be raised refuses the child `parent_not_promotable`, with the word and the ancestor's
 * key), and every statement of the one batch carries the condition that the whole promotion still holds, so a
 * row that moves between the reads and the batch leaves the batch writing nothing. Until the dispatcher records
 * parents (card C3) every row's `parent_key` is NULL and the promotion is the child's alone.
 */
/**
 * Whether raising `row` to `catalog` would supersede a WHOLE `catalog` row of its tuple with a partial one
 * (ADR 0123, amendment 2026-12-04): the row lacks stores (`unread_stores`) and a current `catalog` row of the
 * same dataset, recipe, input and profile lacks none. The supersede would mark that row superseded, so public
 * pages would move from a derivative of every store to one of fewer; the promotion asks for that explicitly.
 */
export const PARTIAL_SUPERSEDES_WHOLE_SQL = `SELECT 1 AS found FROM compute_derivatives
 WHERE dataset_id = ?1 AND recipe = ?2 AND input = ?3 AND profile = ?4 AND key <> ?5
   AND retention = 'catalog' AND superseded_at IS NULL AND unread_stores IS NULL LIMIT 1`;

/**
 * The same rule as a condition on row `alias`, evaluated inside the promotion's batch: the row lacks no store, or
 * no current whole `catalog` row of its tuple exists. Added to the child's promotion (and, for a canary ancestor
 * raised to `catalog`, to that ancestor's statement and to the child condition) unless `allowPartial`, so a whole
 * row promoted between the pre-read and the batch makes the batch change nothing: `changes()` is 0, and the
 * supersede and the audit row that follow it write nothing.
 */
export const partialGuardSql = (
  alias: string,
): string => `(${alias}.unread_stores IS NULL OR NOT EXISTS (
     SELECT 1 FROM compute_derivatives w
      WHERE w.dataset_id = ${alias}.dataset_id AND w.recipe = ${alias}.recipe AND w.input = ${alias}.input
        AND w.profile = ${alias}.profile AND w.key <> ${alias}.key AND w.retention = 'catalog'
        AND w.superseded_at IS NULL AND w.unread_stores IS NULL))`;

async function supersedesWhole(
  db: D1Database,
  row: Pick<DerivativeRow, "key" | "dataset_id" | "recipe" | "input" | "profile" | "unread_stores">,
): Promise<boolean> {
  if (row.unread_stores === null) return false;
  const found = await db
    .prepare(PARTIAL_SUPERSEDES_WHOLE_SQL)
    .bind(row.dataset_id, row.recipe, row.input, row.profile, row.key)
    .first<{ found: number }>();
  return found !== null;
}

/**
 * THE OWNER RULE of the store: raising a row to `published` and taking a row down are the owner's alone. One
 * function, read by both, before either reads a row.
 */
export const isStoreOwner = (role: string): boolean => role === "owner";

export async function promoteDerivative(
  env: Bindings,
  input: {
    key: string;
    to: "catalog" | "published";
    userId: number;
    role: string;
    /** Raise a partial derivative even when it supersedes a whole `catalog` one (`partial_supersedes_whole`). */
    allowPartial?: boolean;
  },
): Promise<PromoteResult> {
  if (!derivativesBound(env)) return { ok: false, code: "derivatives_unavailable" };
  if (input.to === "published" && !isStoreOwner(input.role)) {
    return { ok: false, code: "owner_only" };
  }
  const db = env.DB;
  const eligible = pipelineEligibleSql(env);
  const row = await db.prepare(ancestorSql(eligible)).bind(input.key).first<Ancestor>();
  if (row === null) return { ok: false, code: "derivative_not_found" };
  const from = input.to === "catalog" ? "canary" : "catalog";
  if (row.retention !== from || row.state !== "stored" || row.due === 1 || row.live !== 1) {
    return { ok: false, code: "not_promotable" };
  }
  // A row still under d/{key}/ is never raised (card D3): it is relocated first (`relocateDerivative`).
  if (row.location !== null) return { ok: false, code: "legacy_location" };
  const chain = await ancestorsOf(db, eligible, row);
  if (!chain.ok) {
    return {
      ok: false,
      code: "parent_not_promotable",
      reason: chain.reason,
      parent_key: chain.key,
    };
  }
  // A partial derivative does not silently replace a whole one: not the promoted row, and not an ancestor this
  // promotion raises from canary to catalog (whose own supersede would date a whole row of its tuple).
  if (input.to === "catalog" && input.allowPartial !== true) {
    const raisedToCatalog = chain.ancestors.filter(
      (a) => a.retention === "canary" && ancestorNeedsRaise(a, input.to),
    );
    for (const candidate of [row, ...raisedToCatalog]) {
      if (await supersedesWhole(db, candidate)) {
        return { ok: false, code: "partial_supersedes_whole" };
      }
    }
  }
  const sql = derivativeSql(env);
  const audit = (key: string, details: Record<string, unknown>) =>
    db.prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL).bind(
      ...auditLogParams({
        userId: input.userId,
        action: DERIVATIVE_PROMOTE_AUDIT_ACTION,
        resourceType: "compute_derivative",
        resourceId: key,
        details: JSON.stringify(details),
      }),
    );
  const keys = chain.ancestors.map((a) => a.key);
  const guardPartial = input.to === "catalog" && input.allowPartial !== true;
  const statements: D1PreparedStatement[] = [];
  const raised: Ancestor[] = [];
  for (const a of chain.ancestors) {
    if (!ancestorNeedsRaise(a, input.to)) continue;
    raised.push(a);
    statements.push(
      db
        .prepare(raiseAncestorSql(keys.length, input.to, eligible, guardPartial))
        .bind(a.key, input.key, ...keys),
      audit(a.key, { from: a.retention, to: input.to, with_child: row.key }),
    );
  }
  const childAt = statements.length;
  statements.push(
    db
      .prepare(
        `${input.to === "catalog" ? sql.promoteCatalog : sql.promotePublished} ${
          guardPartial ? `AND ${partialGuardSql("compute_derivatives")}` : ""
        } ${ancestorsRaisedSql(keys.length, input.to)}`,
      )
      .bind(input.key, ...keys),
    audit(input.key, {
      from,
      to: input.to,
      ...(input.allowPartial === true && row.unread_stores !== null ? { allow_partial: true } : {}),
    }),
  );
  if (input.to === "catalog") {
    statements.push(
      db
        .prepare(sql.supersedeCatalog)
        .bind(row.dataset_id, row.recipe, row.input, row.profile, row.key),
    );
    for (const a of raised) {
      if (a.retention !== "canary") continue;
      statements.push(
        db
          .prepare(sql.supersedeAncestor)
          .bind(a.dataset_id, a.recipe, a.input, a.profile, a.key, row.key),
      );
    }
  }
  const results = await db.batch(statements);
  const now = await getDerivative(db, input.key);
  if ((results[childAt]?.meta?.changes ?? 0) === 0 || now === null) {
    const wrote = results.slice(0, childAt).some((r) => (r.meta?.changes ?? 0) > 0);
    if (wrote) {
      // Cannot happen while every ancestor statement carries the promotion's condition; said if it ever does.
      console.error(
        `[compute-derivatives] parents_raised_without_child key=${input.key.slice(0, 12)}`,
      );
    }
    if (now === null) return { ok: false, code: "derivative_not_found" };
    if (now.location !== null) return { ok: false, code: "legacy_location" };
    // A whole row promoted meanwhile is why the guarded batch changed nothing: say so, not not_promotable.
    if (guardPartial && (await supersedesWhole(db, now))) {
      return { ok: false, code: "partial_supersedes_whole" };
    }
    return { ok: false, code: "not_promotable" };
  }
  return { ok: true, row: now, parents: raised.map((a) => a.key) };
}

// --- Takedown ------------------------------------------------------------------------------------------------------

export type TakedownResult =
  | { ok: true; row: DerivativeRow }
  | {
      ok: false;
      code: "derivatives_unavailable" | "owner_only" | "derivative_not_found" | "not_removable";
    };

/**
 * The one statement of a takedown: date the row now and mark it taken down, only while it is a `canary` or
 * `catalog` row with no DOI that is `copying` or `stored` and not already taken down. `?1` the key. A `published`
 * row is never matched: the database keeps its state for good (`compute_derivatives_keep_published_update`), so the
 * daily pass could never end it, and only a `published` row may hold a DOI. A `copying` row that is dated is no
 * longer copied (`COPYING_ROWS_SQL`). `taken_down_at` makes the end final: a later stamp of the same key never
 * starts the row again (`RESTORE_KEY_SQL`, `restorable`).
 */
export const TAKEDOWN_SQL = `UPDATE compute_derivatives
   SET expires_at = datetime('now'), taken_down_at = datetime('now')
 WHERE key = ?1 AND retention IN ('canary', 'catalog') AND doi IS NULL AND state IN ('copying', 'stored')
   AND taken_down_at IS NULL`;

/**
 * The takedown's statements, one batch: the guarded date and the audit row, which is written only if the date
 * changed the row (`AUDIT_IF_PREVIOUS_CHANGED_SQL`). The audit row's resource id is the full key, as a promotion's
 * is, and its details are exactly `{category, reference}`: no free text, since a takedown may answer a request
 * under the General Data Protection Regulation (GDPR) and an audit row is long-lived. Exported so a row that moved
 * between the read and the write is tested on the exact statements the route runs.
 */
export function takedownStatements(
  db: D1Database,
  input: {
    key: string;
    userId: number;
    category: DerivativeTakedownCategory;
    reference: string | null;
  },
): D1PreparedStatement[] {
  return [
    db.prepare(TAKEDOWN_SQL).bind(input.key),
    db.prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL).bind(
      ...auditLogParams({
        userId: input.userId,
        action: DERIVATIVE_TAKEDOWN_AUDIT_ACTION,
        resourceType: "compute_derivative",
        resourceId: input.key,
        details: JSON.stringify({ category: input.category, reference: input.reference }),
      }),
    ),
  ];
}

/**
 * End one stored derivative, the OWNER's alone (ADR 0174, amendment of 2026-12-10): its row is dated now and marked
 * taken down, in one guarded statement with its audit row in the same batch, and the next daily pass marks it
 * `expired` and deletes its objects as it does a deleted dataset's (`EXPIRE_DUE_SQL`, `cleanRows`). The owner rule
 * is checked before any row is read ({@link isStoreOwner}, the rule of `published`). Refused `not_removable` for a
 * row with a DOI, a `published` row, a row already taken down, or a row that is not `copying` or `stored`; a row
 * that moves between the read and the write makes the statement match nothing, and is refused the same way. The
 * log line carries the key's first twelve digits and the category only.
 */
export async function takedownDerivative(
  env: Bindings,
  input: {
    key: string;
    category: DerivativeTakedownCategory;
    reference: string | null;
    userId: number;
    role: string;
  },
): Promise<TakedownResult> {
  if (!derivativesBound(env)) return { ok: false, code: "derivatives_unavailable" };
  if (!isStoreOwner(input.role)) return { ok: false, code: "owner_only" };
  const db = env.DB;
  const row = await getDerivative(db, input.key);
  if (row === null) return { ok: false, code: "derivative_not_found" };
  const removable =
    row.doi === null &&
    row.taken_down_at === null &&
    (row.retention === "canary" || row.retention === "catalog") &&
    (row.state === "copying" || row.state === "stored");
  if (!removable) return { ok: false, code: "not_removable" };
  const [dated] = await db.batch(takedownStatements(db, input));
  if ((dated?.meta?.changes ?? 0) === 0) return { ok: false, code: "not_removable" };
  console.log(
    `[compute-derivatives] takedown key=${input.key.slice(0, 12)} category=${input.category}`,
  );
  const now = await getDerivative(db, input.key);
  // The row was just dated in this request and no code deletes a row: its absence is a fault, not an answer.
  if (now === null) throw new Error("derivative_vanished_after_takedown");
  return { ok: true, row: now };
}

// --- Relocation (plan derivative-store-direct card D3; ADR 0175 decision 5) ------------------------------------------

/** The files one relocation call writes or checks at most: the store's own per-call bound. */
export const RELOCATE_FILES_PER_CALL = DERIVATIVE_MAX_OBJECTS;

/** The bytes one relocation call reads at most (a larger file is read alone, in a call of its own). */
export const RELOCATE_BYTES_PER_CALL = DIRECT_HASH_BYTES_PER_PASS;

/**
 * The most one file of a relocated row may be: it is read whole, hashed and written in one request, so a call
 * holds at most this much of it at once (twice, with the request's own copy), well under a Worker's 128 MiB. The
 * legacy rows a relocation may move are nemar-floor `1.0.0-b5` products, whose files are small tables and records;
 * a row that lists a larger file is refused `relocate_too_large` before anything is written, and stays where it is.
 */
export const RELOCATE_FILE_MAX_BYTES = 32 * 1024 * 1024;

/** The public bucket's signing options, as `publicStoreOptions` gives them. */
type PublicOptions = NonNullable<ReturnType<typeof publicStoreOptions>>;

/** Why a relocation call changed nothing, one word each (the route gives each its status and sentence). */
export const RELOCATE_REFUSALS = [
  "derivatives_unavailable",
  "derivative_not_found",
  "not_relocatable",
  "not_eligible",
  "license_carveout_missing",
  "runner_facts_unseparated",
  "runner_facts_public",
  "relocate_mismatch",
  "relocate_too_large",
  "relocate_unavailable",
  "relocate_busy",
] as const;

export type RelocateRefusal = (typeof RELOCATE_REFUSALS)[number];

export type RelocateStep = "copying" | "switched" | "cleaning" | "done";

export type RelocateResult =
  | {
      ok: true;
      step: RelocateStep;
      files: number;
      at_target: number;
      copied: number;
      skipped: number;
      deleted: number;
      row: DerivativeRow;
    }
  | {
      ok: false;
      code: RelocateRefusal;
      blocked_by?: string[];
      /**
       * For a refusal of a row still under d/{key}/: how many objects of its would-be folder this call deleted,
       * and whether none is left (at most `DERIVATIVE_DELETE_KEYS_PER_CALL` a call).
       */
      deleted?: number;
      done?: boolean;
    };

/** How long a relocation call's lease on its row lasts (migration 0202): a crashed call's is taken over after it. */
export const RELOCATE_LEASE_MINUTES = 5;

/**
 * The headroom every fence of a relocation call requires on its lease, in seconds: the switch, and the check before
 * each delete batch, pass only while the lease the call wrote runs at least this much longer. With each request into
 * the folder abandoned after `DERIVATIVE_REQUEST_TIMEOUT_MS` (60 seconds), whatever a fence lets start ends before
 * the lease can pass and another call take the row over.
 */
export const RELOCATE_FENCE_HEADROOM_SECONDS = 90;

/**
 * The working budget of one relocation call, in milliseconds from its claim: no new file copy, description write or
 * delete batch starts after it (the call answers `copying`, or `done` false). With the 60-second request bound, its
 * last request ends at most 180 seconds after the claim, well inside the 300-second lease.
 */
export const RELOCATE_WORK_BUDGET_MS = 120_000;

/** The clock a relocation call reads for its budget: `Date.now`, or a test's (the global `NEMAR_RELOCATE_CLOCK`). */
function relocateNow(): number {
  const clock = (globalThis as { NEMAR_RELOCATE_CLOCK?: unknown }).NEMAR_RELOCATE_CLOCK;
  return typeof clock === "function" ? (clock as () => number)() : Date.now();
}

/** The SQL condition that a row's lease is the value `param` names and has the headroom of every fence left. */
const LEASE_FENCE_SQL = (param: string): string =>
  `relocating_until = ${param} AND relocating_until > datetime('now', '+${RELOCATE_FENCE_HEADROOM_SECONDS} seconds')`;

/**
 * Claim a row for one relocation call (migration 0202; review round 2 of card D3): only when no call holds it or
 * the holder's lease has passed, in one statement, so two calls on one row never overlap. `?1` the key, `?2` the
 * lease's length as an SQLite modifier (`leaseModifier`). Answers the lease the call now holds, or no row (the key is
 * unknown, or another call holds it).
 */
export const RELOCATE_CLAIM_SQL = `UPDATE compute_derivatives
   SET relocating_until = datetime('now', ?2)
 WHERE key = ?1 AND (relocating_until IS NULL OR relocating_until < datetime('now'))
 RETURNING relocating_until AS lease`;

/**
 * The lease's length as SQLite's modifier: `RELOCATE_LEASE_MINUTES`, or, for a test that plays a call near its
 * lease's end, a shorter whole number of seconds from the global `NEMAR_RELOCATE_LEASE_SECONDS` (a deployed Worker
 * cannot set a global). SQLite's clock alone dates and compares every lease.
 */
function leaseModifier(): string {
  const shorter = (globalThis as { NEMAR_RELOCATE_LEASE_SECONDS?: unknown })
    .NEMAR_RELOCATE_LEASE_SECONDS;
  return typeof shorter === "number" &&
    Number.isInteger(shorter) &&
    shorter > 0 &&
    shorter < RELOCATE_LEASE_MINUTES * 60
    ? `+${shorter} seconds`
    : `+${RELOCATE_LEASE_MINUTES} minutes`;
}

/** Whether a call still holds its lease with the fence's headroom left. `?1` the key, `?2` the lease. */
const RELOCATE_LEASE_FENCED_SQL = `SELECT (${LEASE_FENCE_SQL("?2")}) AS fenced FROM compute_derivatives WHERE key = ?1`;

/** Release a call's lease, only while it is still the value the call wrote. `?1` the key, `?2` the lease. */
export const RELOCATE_RELEASE_SQL = `UPDATE compute_derivatives SET relocating_until = NULL
 WHERE key = ?1 AND relocating_until = ?2`;

/**
 * The one statement that switches a relocated row to its folder: `location` NULL, only while the key, its legacy
 * location and `stored` still hold, the row is still neither published, nor carrying a DOI, nor taken down, and the
 * call still holds the lease it wrote with `RELOCATE_FENCE_HEADROOM_SECONDS` left on it. `?1` the key, `?2` the
 * lease. A row that moved between the copy and this
 * statement, or a call whose lease was taken over, is matched by nothing, and the row keeps its files.
 */
export const RELOCATE_SWITCH_SQL = `UPDATE compute_derivatives SET location = NULL
 WHERE key = ?1 AND location = ${legacyDerivativeLocationSql("?1")} AND state = 'stored'
   AND retention <> 'published' AND doi IS NULL AND taken_down_at IS NULL AND ${LEASE_FENCE_SQL("?2")}`;

/**
 * What a call reads just before it deletes the folder it may have written (`?1` the key, `?2` the job, `?3` the
 * lease): the row's location and job, whether the call still holds its lease with the fence's headroom left, and
 * whether a relocation of that job switched it. The folder is deleted only while the lease is held with that
 * headroom and no row names that folder (`mayClearFolder`).
 */
const RELOCATE_FOLDER_OWNER_SQL = `SELECT location, job_id, (${LEASE_FENCE_SQL("?3")}) AS fenced,
    EXISTS (SELECT 1 FROM audit_log a
             WHERE a.resource_type = 'compute_derivative' AND a.resource_id = ?1
               AND a.action = '${DERIVATIVE_RELOCATE_AUDIT_ACTION}'
               AND json_extract(a.details, '$.step') = 'switched'
               AND json_extract(a.details, '$.job_id') = ?2) AS switched
  FROM compute_derivatives WHERE key = ?1`;

/**
 * Whether a relocation switched the row (`?1` the key, `?2` its job): its audit row of the `switched` step, written
 * in the same batch as the switch and only if the switch changed the row, naming the job of the row's current life
 * (a key a later stamp starts again has another job). A row stored direct never has one, so a call on it is refused
 * `not_relocatable` and never reads as a finished relocation.
 */
export const RELOCATE_SWITCHED_SQL = `SELECT 1 AS found FROM audit_log
 WHERE resource_type = 'compute_derivative' AND resource_id = ?1 AND action = '${DERIVATIVE_RELOCATE_AUDIT_ACTION}'
   AND json_extract(details, '$.step') = 'switched' AND json_extract(details, '$.job_id') = ?2 LIMIT 1`;

/** The row as a relocation reads it, and whether its date has passed. */
const RELOCATE_ROW_SQL = `SELECT ${DERIVATIVE_COLUMNS},
    (expires_at IS NOT NULL AND expires_at <= datetime('now')) AS due
  FROM compute_derivatives WHERE key = ?1`;

/** One file of a legacy row's stored description. */
interface DescribedFile {
  path: string;
  size: number;
  sha256: string;
}

const refuseRelocate = (code: RelocateRefusal, blocked_by?: string[]): RelocateResult =>
  blocked_by === undefined ? { ok: false, code } : { ok: false, code, blocked_by };

/**
 * The files a legacy row's `derivative.json` lists, in its order, or null when it is not this row's description
 * (another format or key, a file entry that is not `{path, size, sha256}`, a path twice, the description's own
 * name, or a count other than the row's).
 */
function describedFiles(text: string, row: DerivativeRow): DescribedFile[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const d = asObject(doc);
  if (d === null || d.format !== DERIVATIVE_DESCRIPTION_FORMAT || d.key !== row.key) return null;
  if (!Array.isArray(d.files)) return null;
  const seen = new Set<string>();
  const files: DescribedFile[] = [];
  for (const entry of d.files) {
    const f = asObject(entry);
    const path = f?.path;
    const size = f?.size;
    const sha256 = f?.sha256;
    if (
      typeof path !== "string" ||
      path === "" ||
      path === DERIVATIVE_DESCRIPTION_FILE ||
      seen.has(path) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      typeof sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(sha256)
    ) {
      return null;
    }
    seen.add(path);
    files.push({ path, size, sha256 });
  }
  return files.length === row.object_count ? files : null;
}

/** The media type a relocated public file is written with, from its name. */
function mediaTypeOf(path: string): string {
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".tsv")) return "text/tab-separated-values";
  return "application/octet-stream";
}

/**
 * Write one relocated file into its folder of the public bucket with the Worker's own signed request (never an
 * address), signing `x-amz-checksum-sha256` with the digest the stored description names, so S3 refuses a body of
 * any other digest (`mismatch`). Only a key `derivativeKeyProblem` accepts; any other refusal throws.
 */
async function putRelocatedObject(
  options: PublicOptions,
  key: string,
  body: Uint8Array,
  sha256Hex: string,
  contentType: string,
): Promise<"ok" | "mismatch"> {
  if (derivativeKeyProblem(key) !== null) throw new Error("the key is not a derivative file's key");
  const origin = (
    options.endpointUrl ?? `https://${options.bucket}.s3.${options.region}.amazonaws.com`
  ).replace(/\/+$/, "");
  let binary = "";
  for (let i = 0; i < sha256Hex.length; i += 2) {
    binary += String.fromCharCode(Number.parseInt(sha256Hex.slice(i, i + 2), 16));
  }
  const digest = btoa(binary);
  const signed = await createS3Client(options).sign(
    `${origin}/${key.split("/").map(encodeURIComponent).join("/")}`,
    {
      method: "PUT",
      headers: { "Content-Type": contentType, "x-amz-checksum-sha256": digest },
      body,
    },
  );
  const res = await fetch(new Request(signed, { signal: derivativeRequestSignal() }));
  const text = res.ok ? "" : await res.text().catch(() => "");
  await res.body?.cancel().catch(() => undefined);
  if (res.ok) return "ok";
  if (res.status === 400 && text.includes("BadDigest")) return "mismatch";
  throw new Error(`a relocated file's PUT answered HTTP ${res.status}`);
}

/**
 * The checks every relocation call makes before it writes anything (ADR 0175 decisions 5 and 8, as the lead ruled
 * them on 2026-12-10): the dataset still passes the pipeline eligibility predicate (`not_eligible`, with the terms
 * that block it); D6's contract lists the row's recipe version (`runner_facts_unseparated`, which leaves the row
 * at d/ and private); and a dataset whose license tier does not permit a public derivative (`noderiv`,
 * `unknown`, or a tier this code does not know: D2's fail-closed rule, `OPEN_LICENSE_TIERS`) has its derivative
 * folder carved out of the bucket policy, read now (`license_carveout_missing` only when the carve-out is absent;
 * a policy that cannot be read is `relocate_unavailable`). Such a row is relocated and stays private.
 */
async function relocationGate(
  env: Bindings,
  options: PublicOptions,
  row: DerivativeRow,
): Promise<{ ok: true; rule: DirectRule } | { ok: false; result: RelocateResult }> {
  const eligibility = await loadPipelineRow(env.DB, row.dataset_id, env);
  if (!eligibility.eligible) {
    return { ok: false, result: refuseRelocate("not_eligible", eligibility.blockedBy) };
  }
  const rule = directRuleOf(row.recipe, row.recipe_version);
  if (rule === null) return { ok: false, result: refuseRelocate("runner_facts_unseparated") };
  const tier = await env.DB.prepare("SELECT license_tier FROM datasets WHERE dataset_id = ?1")
    .bind(row.dataset_id)
    .first<{ license_tier: string | null }>();
  if (!OPEN_LICENSE_TIERS.has(tier?.license_tier ?? "")) {
    let carved: boolean;
    try {
      carved = isDerivativesPrivate(await getBucketPolicy(options), options.bucket, row.dataset_id);
    } catch (err) {
      console.error(
        `[compute-derivatives] relocate_policy_unreadable key=${row.key.slice(0, 12)} error=${errorName(err)}`,
      );
      return { ok: false, result: refuseRelocate("relocate_unavailable") };
    }
    if (!carved) return { ok: false, result: refuseRelocate("license_carveout_missing") };
  }
  return { ok: true, rule };
}

/** The relocation's audit row: the full key, the step and the counts, never a path. */
const relocateAudit = (
  db: D1Database,
  sql: string,
  userId: number,
  key: string,
  details: Record<string, number | string | boolean>,
): D1PreparedStatement =>
  db.prepare(sql).bind(
    ...auditLogParams({
      userId,
      action: DERIVATIVE_RELOCATE_AUDIT_ACTION,
      resourceType: "compute_derivative",
      resourceId: key,
      details: JSON.stringify(details),
    }),
  );

/**
 * Move one stored legacy derivative from d/{key}/ in the R2 derivative bucket into its own job's folder of the
 * public store, the layout a direct product has (card D3; ADR 0175 decisions 2 and 5), one bounded step a call.
 * An administrator's; the route calls it once a request and `nemar admin compute derivatives relocate
 * --until-done` repeats it.
 *
 * ONE CALL AT A TIME. Every call first claims the row's lease ({@link RELOCATE_CLAIM_SQL}, migration 0202), five
 * minutes from the claim: a call that finds another holding it answers `relocate_busy` and changes nothing; a
 * crashed call's lease is taken over once it has passed. The row is read after the claim. What holds, and why a call
 * that outlives its lease still loses nothing:
 *  - the switch and every delete batch of the folder are fenced: each requires the lease the call wrote with at
 *    least `RELOCATE_FENCE_HEADROOM_SECONDS` (90) left on it, read in the switch statement itself and again just
 *    before each delete batch; a call too near its lease's end to switch writes nothing more, keeps its copies and
 *    answers `relocate_busy`;
 *  - every request into the folder (HEAD, listing, PUT, delete) is abandoned after 60 seconds
 *    (`DERIVATIVE_REQUEST_TIMEOUT_MS`), so whatever a fence let start ends before the lease can pass;
 *  - no new copy, description write or delete batch starts more than `RELOCATE_WORK_BUDGET_MS` (120 seconds) after
 *    the claim, so a call's last request into the folder ends within three minutes of it, before its lease passes
 *    and another call can take the row over;
 *  - the lease is released on every way out (a release that fails is logged and the lease passes on its own).
 * Reads of the R2 binding (the old objects and the records prefix) have no such bound; they write nothing public.
 *
 * WHICH ROW. A `canary` or `catalog` row that is `stored`, has no DOI, was not taken down, is not due, and whose
 * `location` is its d/{key}/; any other row is refused `not_relocatable` (a row stored direct too, since only a
 * row a relocation switched has the `switched` audit row of its job). Every call on a row still under d/{key}/
 * then runs {@link relocationGate}.
 *
 * NO PUBLIC COPY IS STRANDED. A row still under d/{key}/ that a call refuses (its state, the gate, a mismatch, a
 * runner fact, a file too large, or a row that moved before the switch) has its would-be folder deleted in that
 * call, every version and then its records prefix, at most `DERIVATIVE_DELETE_KEYS_PER_CALL` objects, audited as
 * the `refused` step with the word (written before the delete); a later refused call or the daily pass of an ended
 * row (`cleanRow`) deletes what is left. Just before it deletes, the call reads the row again and deletes nothing
 * unless it still holds its lease and no row names that folder (the row in its folder with the same job, or a
 * `switched` audit row of the job). A file over `RELOCATE_FILE_MAX_BYTES` is found from the description before
 * anything is written. `relocate_unavailable` deletes nothing: the copies stay until the call is repeated, or until
 * the row ends and the daily pass deletes them.
 *
 * STEP 1, while `location` is set. The stored description (d/{key}/derivative.json) names every file with its
 * size and SHA-256, in order. Both target prefixes are listed (D1's refs with D6's `isPrivate`: a private file to
 * the records prefix, every other file to the public folder), and the call starts at the first file not listed at
 * its size: each file before it was written by an earlier call whose digest S3 checked against the description.
 * From there, at most `RELOCATE_FILES_PER_CALL` files and `RELOCATE_BYTES_PER_CALL` bytes: a file already at its
 * target with the right size and digest (a checksum HEAD in the public bucket, a hash in the records bucket) is
 * skipped; any other is read whole from d/{key}/ through the binding, its size and SHA-256 checked against the
 * description (`relocate_mismatch`, and no row changes), checked for a runner fact when its recipe version is
 * `checked` and it is a public `.json` or `.tsv` file (`runner_facts_public`, and the row stays at d/), and written
 * unchanged (lead ruling R4: nothing is redacted),
 * to the public folder with a signed `x-amz-checksum-sha256` or to the records bucket with its digest. An
 * `as_written` version (nemar-floor `1.0.0-b5`) is copied as it is, unchecked. When every file is at its target,
 * the full `derivative.json` goes to the records prefix and the public one to the folder (D2's `describe`: the
 * folder as its location, the license and the attribution), and {@link RELOCATE_SWITCH_SQL} switches the row in
 * one guarded statement, with its audit row in the same batch.
 *
 * STEP 2, once switched. Each call lists d/{key}/ and deletes what is there, at most
 * `DERIVATIVE_DELETE_KEYS_PER_CALL` objects (`cleaning`), and answers `done` once nothing is left. It runs before
 * the gate: deleting the private duplicate is never blocked by a later change of the dataset. Nothing in S3 is
 * deleted but by version id (D2 decision 17), and only the folder of a refused relocation.
 *
 * Each call that took a step writes `compute.derivative.relocated`: the full key, the step and the counts. A log
 * line carries the key's first twelve digits and fixed words, never a path. A store that cannot be reached is
 * `relocate_unavailable`, and a store that answers with an error throws: the route answers it as a fault.
 */
export async function relocateDerivative(
  env: Bindings,
  input: { key: string; userId: number },
): Promise<RelocateResult> {
  const stores = storesOf(env);
  const options = publicStoreOptions(env);
  if (stores === null || options === null) return refuseRelocate("derivatives_unavailable");
  const db = env.DB;
  const claim = await db
    .prepare(RELOCATE_CLAIM_SQL)
    .bind(input.key, leaseModifier())
    .first<{ lease: string }>();
  if (claim === null) {
    const known = await db
      .prepare("SELECT 1 AS found FROM compute_derivatives WHERE key = ?1")
      .bind(input.key)
      .first<{ found: number }>();
    return refuseRelocate(known === null ? "derivative_not_found" : "relocate_busy");
  }
  const deadline = relocateNow() + RELOCATE_WORK_BUDGET_MS;
  try {
    return await relocateHeld(env, stores, options, { ...input, lease: claim.lease, deadline });
  } finally {
    // A release that fails leaves the lease to pass on its own; the call's own answer stands.
    try {
      await db.prepare(RELOCATE_RELEASE_SQL).bind(input.key, claim.lease).run();
    } catch (err) {
      console.error(
        `[compute-derivatives] relocate_release_failed key=${input.key.slice(0, 12)} error=${errorName(err)}`,
      );
    }
  }
}

/** A relocation call: who made it, the lease it holds, and when its working budget ends (`relocateNow()` time). */
interface RelocateCall {
  userId: number;
  lease: string;
  deadline: number;
}

/** Whether the call's working budget has ended: no new copy, write or delete batch starts after it. */
const budgetSpent = (call: RelocateCall): boolean => relocateNow() > call.deadline;

/** One relocation call on a row whose lease it holds (see {@link relocateDerivative}). */
async function relocateHeld(
  env: Bindings,
  stores: Stores,
  options: PublicOptions,
  input: { key: string } & RelocateCall,
): Promise<RelocateResult> {
  const db = env.DB;
  const read = await db
    .prepare(RELOCATE_ROW_SQL)
    .bind(input.key)
    .first<DerivativeRow & { due: number }>();
  if (read === null) return refuseRelocate("derivative_not_found");
  const { due, ...row } = read;
  const legacy = legacyDerivativeLocation(row.key);
  if (row.location === null) {
    const switched = await db
      .prepare(RELOCATE_SWITCHED_SQL)
      .bind(row.key, row.job_id)
      .first<{ found: number }>();
    if (switched === null) return refuseRelocate("not_relocatable");
    return cleanRelocated(stores, db, row, legacy, input.userId);
  }
  // A row whose location is not its own d/{key}/ is not one a relocation writes a folder for: nothing to delete.
  if (row.location !== legacy) return refuseRelocate("not_relocatable");
  if (
    row.state !== "stored" ||
    (row.retention !== "canary" && row.retention !== "catalog") ||
    row.doi !== null ||
    row.taken_down_at !== null ||
    due === 1
  ) {
    return abandonRelocation(stores, db, row, input, refuseRelocate("not_relocatable"));
  }
  const gate = await relocationGate(env, options, row);
  if (!gate.ok) {
    // A policy that cannot be read now deletes nothing: the next call goes on.
    if (gate.result.ok || gate.result.code === "relocate_unavailable") return gate.result;
    return abandonRelocation(stores, db, row, input, gate.result);
  }
  const result = await copyRelocated(stores, db, options, row, gate.rule, input);
  // A transient refusal, or a lease too near its end to switch, leaves the copies for the next call; any other
  // deletes them.
  if (result.ok || result.code === "relocate_unavailable" || result.code === "relocate_busy") {
    return result;
  }
  return abandonRelocation(stores, db, row, input, result);
}

/**
 * A row still under d/{key}/ was refused: audit it first as the `refused` step (the word and the job, which
 * `RELOCATE_SWITCHED_SQL` never matches), then delete what a relocation may have written for it, every version of
 * its would-be public folder and then its records prefix, at most `DERIVATIVE_DELETE_KEYS_PER_CALL` objects, so no
 * public copy is left that no row names; and answer the refusal with the counts. Each delete waits on
 * {@link mayClearFolder}: a call that no longer holds its lease, or a folder a row names, deletes nothing (`done`
 * false). A row whose folder cannot be named (a version the folder grammar refuses) or a public store that is not
 * configured has nothing to delete.
 */
async function abandonRelocation(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  call: RelocateCall,
  refusal: RelocateResult,
): Promise<RelocateResult> {
  if (refusal.ok) return refusal;
  await relocateAudit(db, AUDIT_LOG_INSERT_SQL, call.userId, row.key, {
    step: "refused",
    code: refusal.code,
    job_id: row.job_id,
  }).run();
  const { deleted, done } = await clearWouldBeFolder(
    stores,
    row,
    { left: DERIVATIVE_DELETE_KEYS_PER_CALL },
    async () => !budgetSpent(call) && (await mayClearFolder(db, row, call.lease)),
  );
  console.warn(
    `[compute-derivatives] relocate_refused key=${row.key.slice(0, 12)} word=${refusal.code} deleted=${deleted} done=${done}`,
  );
  return { ...refusal, deleted, done };
}

/**
 * Whether a call may delete the would-be folder of `row` (named by the job the call read) now, read again just
 * before the delete: the call still holds the lease it wrote with `RELOCATE_FENCE_HEADROOM_SECONDS` left on it, and
 * no row names that folder (the row is not in its
 * folder with the same job, and no relocation of that job switched it). A row whose job changed while it is still
 * under d/{key}/, or that a later job stored direct, does not name the call's folder, so that folder is deleted.
 */
async function mayClearFolder(
  db: D1Database,
  row: Pick<DerivativeRow, "key" | "job_id">,
  lease: string,
): Promise<boolean> {
  const now = await db.prepare(RELOCATE_FOLDER_OWNER_SQL).bind(row.key, row.job_id, lease).first<{
    location: string | null;
    job_id: string;
    fenced: number;
    switched: number;
  }>();
  if (now === null || now.fenced !== 1 || now.switched === 1) return false;
  return !(now.location === null && now.job_id === row.job_id);
}

/**
 * Delete, within the budget, what a relocation may have written for a row that is still under d/{key}/: every
 * version and delete marker of its would-be public folder, then the objects of its records prefix. Says whether
 * none is left. Nothing to delete when the folder cannot be named or the public store is not configured (no
 * relocation can have written there). A switched row is never passed here.
 */
async function clearWouldBeFolder(
  stores: Stores,
  row: LocatedDerivative,
  budget: Budget,
  mayDelete: () => Promise<boolean> = async () => true,
): Promise<{ deleted: number; done: boolean }> {
  if (row.location === null) throw new Error("a switched row's folder is never cleared here");
  if (publicStoreOptions(stores.env) === null) return { deleted: 0, done: true };
  const folderRow: LocatedDerivative = { ...row, location: null };
  try {
    derivativePublicPrefixOf(folderRow);
  } catch {
    return { deleted: 0, done: true };
  }
  let deleted = 0;
  for (;;) {
    if (!(await mayDelete())) return { deleted, done: false };
    const batch = await deleteDirectSome(stores, folderRow, budget, true);
    deleted += batch.deleted;
    if (batch.done) return { deleted, done: true };
    if (batch.deleted === 0) return { deleted, done: false };
  }
}

/** Step 2: delete one batch of the old objects under d/{key}/; `done` once the listing is empty. */
async function cleanRelocated(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  legacy: string,
  userId: number,
): Promise<RelocateResult> {
  const { deleted, done } = await deleteSome(stores.derivatives, legacy, {
    left: DERIVATIVE_DELETE_KEYS_PER_CALL,
  });
  const step: RelocateStep = done ? "done" : "cleaning";
  await relocateAudit(db, AUDIT_LOG_INSERT_SQL, userId, row.key, {
    step,
    deleted,
    job_id: row.job_id,
  }).run();
  console.log(
    `[compute-derivatives] relocate key=${row.key.slice(0, 12)} step=${step} deleted=${deleted}`,
  );
  return {
    ok: true,
    step,
    files: row.object_count,
    at_target: row.object_count,
    copied: 0,
    skipped: 0,
    deleted,
    row,
  };
}

/** Whether a file stands at its target with the description's size and digest (one HEAD, or one hash). */
async function atTargetWithDigest(
  env: StoreEnv,
  ref: StoreRef,
  file: DescribedFile,
): Promise<boolean | "later"> {
  if (ref.store === "public") {
    const head = await headPublicChecksum(env, ref.key);
    if (head.kind === "later") return "later";
    return head.kind === "ok" && head.size === file.size && head.sha256 === file.sha256;
  }
  const hashed = await hashStoreObject(env, ref);
  if (hashed.kind === "later") return "later";
  return hashed.kind === "ok" && hashed.size === file.size && hashed.sha256 === file.sha256;
}

/** Step 1: copy the next files of the description to their targets, and switch the row once all are there. */
async function copyRelocated(
  stores: Stores,
  db: D1Database,
  options: PublicOptions,
  row: DerivativeRow,
  rule: DirectRule,
  call: RelocateCall,
): Promise<RelocateResult> {
  const short = row.key.slice(0, 12);
  const legacy = row.location as string;
  const mismatch = (reason: string): RelocateResult => {
    console.warn(`[compute-derivatives] relocate_mismatch key=${short} reason=${reason}`);
    return refuseRelocate("relocate_mismatch");
  };
  const described = await readStoreObject(
    stores.env,
    { store: "legacy", key: `${legacy}${DERIVATIVE_DESCRIPTION_FILE}` },
    DERIVATIVE_DESCRIPTION_READ_MAX_BYTES,
  );
  if (described.kind === "later") return refuseRelocate("relocate_unavailable");
  if (described.kind !== "ok") return mismatch(`description_${described.kind}`);
  const priorDescription = new TextDecoder().decode(described.bytes);
  const files = describedFiles(priorDescription, row);
  if (files === null) return mismatch("description_invalid");
  // Every file must fit one read before any is written, so no call stops on one after copying the others.
  if (files.some((f) => f.size > RELOCATE_FILE_MAX_BYTES)) {
    return refuseRelocate("relocate_too_large");
  }

  // The row as it will stand: its folder's refs, from its own columns (a version the folder grammar refuses throws).
  const folderRow: DerivativeRow = { ...row, location: null };
  let publicPrefix: string;
  let recordsPrefix: string;
  try {
    publicPrefix = derivativePublicPrefixOf(folderRow);
    recordsPrefix = derivativeRecordsPrefixOf(folderRow);
  } catch {
    return refuseRelocate("not_relocatable");
  }
  const listedPublic = await listStoreObjects(stores.env, "public", publicPrefix);
  const listedRecords = await listStoreObjects(stores.env, "records", recordsPrefix);
  if (listedPublic === null || listedRecords === null) {
    return refuseRelocate("relocate_unavailable");
  }
  const targets = files.map((file) => ({
    file,
    ref: derivativeFileRef(folderRow, file.path, isPrivate),
  }));
  const listedSize = (ref: StoreRef): number | undefined =>
    (ref.store === "public" ? listedPublic : listedRecords).get(ref.key)?.size;
  const listedAt = (t: (typeof targets)[number]): boolean => listedSize(t.ref) === t.file.size;

  let copied = 0;
  let skipped = 0;
  let next = targets.findIndex((t) => !listedAt(t));
  if (next >= 0) {
    let handled = 0;
    let bytes = 0;
    for (; next < targets.length && handled < RELOCATE_FILES_PER_CALL; next++) {
      // No new copy starts once the call's working budget has ended.
      if (budgetSpent(call)) break;
      const target = targets[next] as (typeof targets)[number];
      const { file, ref } = target;
      if (listedAt(target)) {
        const at = await atTargetWithDigest(stores.env, ref, file);
        if (at === "later") return refuseRelocate("relocate_unavailable");
        if (at) {
          skipped++;
          handled++;
          continue;
        }
      }
      // A file over what is left of the call's read budget waits for a call of its own.
      if (bytes > 0 && bytes + file.size > RELOCATE_BYTES_PER_CALL) break;
      const source = await readStoreObject(
        stores.env,
        { store: "legacy", key: `${legacy}${file.path}` },
        RELOCATE_FILE_MAX_BYTES,
      );
      if (source.kind === "later") return refuseRelocate("relocate_unavailable");
      if (source.kind === "too_large") return refuseRelocate("relocate_too_large");
      if (source.kind === "absent") return mismatch(`file_absent index=${next}`);
      bytes += source.bytes.byteLength;
      if (
        source.bytes.byteLength !== file.size ||
        createHash("sha256").update(source.bytes).digest("hex") !== file.sha256
      ) {
        return mismatch(`file_digest index=${next}`);
      }
      // A checked version's public text is checked as it is read, before its PUT (ADR 0175 decision 5).
      if (
        rule === "checked" &&
        ref.store === "public" &&
        isCheckedText(file.path) &&
        runnerFactProblems(file.path, source.bytes).length > 0
      ) {
        return refuseRelocate("runner_facts_public");
      }
      if (ref.store === "public") {
        const put = await putRelocatedObject(
          options,
          ref.key,
          source.bytes,
          file.sha256,
          mediaTypeOf(file.path),
        );
        if (put === "mismatch") return mismatch(`put_digest index=${next}`);
      } else {
        await bucketOf(stores, ref).put(ref.key, source.bytes, { sha256: file.sha256 });
      }
      copied++;
      handled++;
    }
  }
  const atTarget = next < 0 ? targets.length : next;
  // Every file in place but the budget spent: the descriptions and the switch wait for the next call.
  if (atTarget < targets.length || budgetSpent(call)) {
    await relocateAudit(db, AUDIT_LOG_INSERT_SQL, call.userId, row.key, {
      step: "copying",
      job_id: row.job_id,
      files: targets.length,
      at_target: atTarget,
      copied,
      skipped,
    }).run();
    console.log(
      `[compute-derivatives] relocate key=${short} step=copying copied=${copied} skipped=${skipped} at_target=${atTarget}`,
    );
    return {
      ok: true,
      step: "copying",
      files: targets.length,
      at_target: atTarget,
      copied,
      skipped,
      deleted: 0,
      row,
    };
  }

  // Every file is at its target: both descriptions, then the guarded switch with its audit row. A lease too near
  // its end to switch with the fence's headroom writes nothing more and keeps the copies (`relocate_busy`); the
  // switch statement carries the same fence.
  const fenced = await db
    .prepare(RELOCATE_LEASE_FENCED_SQL)
    .bind(row.key, call.lease)
    .first<{ fenced: number }>();
  if (fenced?.fenced !== 1) return refuseRelocate("relocate_busy");
  const product: JobProduct = {
    product_location: publicPrefix,
    product_records: recordsPrefix,
    product_rule: rule,
  };
  const productFiles: ProductFile[] = files.map((f) => ({
    source: `${RECIPE_PRODUCT_OUTPUT_PREFIX}${f.path}`,
    ...f,
  }));
  const text = await describe(stores, db, folderRow, productFiles, priorDescription, product);
  if (text === null) return mismatch("record_unreadable");
  await stores.records.put(derivativeRecordsRef(folderRow, DERIVATIVE_DESCRIPTION_FILE).key, text, {
    httpMetadata: { contentType: "application/json" },
  });
  await putDerivativeObject(
    options,
    `${publicPrefix}${DERIVATIVE_DESCRIPTION_FILE}`,
    new TextEncoder().encode(publicDescriptionText(publicDescription(JSON.parse(text)))),
    "application/json",
  );
  const [switchedRow] = await db.batch([
    db.prepare(RELOCATE_SWITCH_SQL).bind(row.key, call.lease),
    relocateAudit(db, AUDIT_IF_PREVIOUS_CHANGED_SQL, call.userId, row.key, {
      step: "switched",
      files: targets.length,
      copied,
      skipped,
      job_id: row.job_id,
    }),
  ]);
  const now = await getDerivative(db, row.key);
  if (now === null) throw new Error("derivative_vanished_during_relocation");
  if ((switchedRow?.meta?.changes ?? 0) === 0) {
    // The switch matched nothing. Only a row in this very folder that a relocation of this job switched is one: any
    // other (taken down, no longer stored, a key stored direct by another job meanwhile, a lease taken over) is
    // refused, and the caller deletes what this relocation wrote if no row names its folder (`mayClearFolder`).
    const ours = await db
      .prepare(RELOCATE_SWITCHED_SQL)
      .bind(row.key, row.job_id)
      .first<{ found: number }>();
    if (!(now.location === null && now.job_id === row.job_id && ours !== null)) {
      return refuseRelocate("not_relocatable");
    }
  }
  console.log(
    `[compute-derivatives] relocate key=${short} step=switched copied=${copied} skipped=${skipped}`,
  );
  return {
    ok: true,
    step: "switched",
    files: targets.length,
    at_target: targets.length,
    copied,
    skipped,
    deleted: 0,
    row: now,
  };
}

// --- Orphans (card D4) ---------------------------------------------------------------------------------------------

/**
 * How long after its job ended a direct product that never became a stored derivative is kept, in days (the owner's
 * Q7; ADR 0175 decision 6): a failed or canceled job's partial upload, an unkeyable product, a second job of a key,
 * a row failed `upload_mismatch`.
 */
export const ORPHAN_DAYS = 7;

/**
 * The headroom a relocation lease is honored with, in seconds: a folder whose row holds a lease that ran out less
 * than this long ago is left alone, the same 90 seconds every fence of a relocation call keeps (card D3).
 */
export const ORPHAN_LEASE_HEADROOM_SECONDS = RELOCATE_FENCE_HEADROOM_SECONDS;

/** The stamps one pass sweeps at most: the stamps whose sweep never failed first, then the oldest job. */
export const ORPHAN_FOLDERS_PER_PASS = 10;

/**
 * The turns one folder takes at most in a pass (a turn is a re-check, then one batch of deletes or the listings that
 * find nothing left): a folder within the delete budget needs three, one batch, the records prefix, and the empty
 * listings that let it be marked. A larger one is finished by later passes. A stamp has at most
 * `ORPHAN_FOLDERS_PER_STAMP` folders, each with these turns.
 */
export const ORPHAN_BATCHES_PER_FOLDER = 4;

/**
 * The folders one stamp's sweep reaches at most (`orphanTargets`): the one its job declared, the one its claimed
 * version names (a hold stamp, `HOLD_TUPLE_SQL`), and the one its own columns name, each once.
 */
export const ORPHAN_FOLDERS_PER_STAMP = 3;

/**
 * The sweep's working budget in a pass, in milliseconds from its start: no turn starts after it (the D3 advisor's
 * ruling of 2026-12-10). The daily pass runs in a scheduled event, whose wall time Cloudflare bounds at 15 minutes
 * ("Scheduled Workers have a maximum wall time of 15 minutes per invocation", the Workers limits page, read
 * 2026-12-11); a third of that is 300 seconds. A turn that starts just inside this budget may still send a version
 * listing and then a delete, each abandoned after `DERIVATIVE_REQUEST_TIMEOUT_MS` (60 seconds), so the sweep's S3
 * requests end at most 120 + 2 * 60 = 240 seconds after it started. The R2 binding calls (the declaration's read, the
 * records listing and its delete) and the D1 statements are not request-bounded: they are not counted in that figure.
 * A manual sync is a request, which has no wall-time bound while its caller waits.
 */
export const ORPHAN_SWEEP_BUDGET_MS = 120_000;

/** The audit action of a stamp whose sweep failed or timed out: it goes behind the others at the next pass. */
export const ORPHAN_FAILED_AUDIT_ACTION = "compute.derivative.orphan_failed";

/** The clock the sweep reads for its budget: `Date.now`, or a test's (the global `NEMAR_ORPHAN_SWEEP_CLOCK`). */
function orphanSweepNow(): number {
  const clock = (globalThis as { NEMAR_ORPHAN_SWEEP_CLOCK?: unknown }).NEMAR_ORPHAN_SWEEP_CLOCK;
  return typeof clock === "function" ? (clock as () => number)() : Date.now();
}

/** The rows of stamp `s`'s job: its own row, and any row whose current life is that job's. */
const ORPHAN_ROWS_OF_SQL = "(r.job_id = s.job_id OR r.stamp_id = s.id)";

/**
 * Stamp `s` had its product signed into the store, the last address it was handed has expired with the keying
 * margin, and nothing marked it swept.
 */
const ORPHAN_SIGNED_SQL = `s.product_signed_until IS NOT NULL AND s.product_swept_at IS NULL
   AND ${ADDRESSES_EXPIRED_SQL("s")}`;

/**
 * Its job `j` ended at least `ORPHAN_DAYS` days ago. `julianday` reads both the times D1 writes and a runner's ISO
 * time; a time it cannot read is NULL, and such a job never qualifies.
 */
const ORPHAN_ENDED_SQL = `j.state IN ('finished', 'failed', 'cancelled')
   AND julianday(j.ended_at) <= julianday('now', '-${ORPHAN_DAYS} days')`;

/**
 * Its fate was decided: the job did not succeed (it failed or was canceled, or its stamp failed), the store skipped
 * the stamp (`derivative_skip`: unkeyable, or a second job of a key), or a row of the job failed or expired.
 */
const ORPHAN_DECIDED_SQL = `(j.state IN ('failed', 'cancelled') OR s.state = 'failed' OR s.derivative_skip IS NOT NULL
   OR EXISTS (SELECT 1 FROM compute_derivatives r WHERE ${ORPHAN_ROWS_OF_SQL} AND r.state IN ('failed', 'expired')))`;

/**
 * A row of the job names the folder: it is copying or stored, whatever its `location`. A stored legacy row under
 * d/{key}/ names its would-be folder, which a relocation (card D3) copies into.
 */
const ORPHAN_NAMED_SQL = `EXISTS (SELECT 1 FROM compute_derivatives r
     WHERE ${ORPHAN_ROWS_OF_SQL} AND r.state IN ('copying', 'stored'))`;

/**
 * The folder is not the sweep's now: a row names it; a row of the job, or the row that holds the job's key, has a
 * relocation lease that ran out less than `ORPHAN_LEASE_HEADROOM_SECONDS` ago or is still running; or a row of the
 * job is one `CLEAN_ROWS_SQL` selects, whose objects `cleanRow` deletes.
 */
const ORPHAN_HELD_SQL = `(${ORPHAN_NAMED_SQL}
   OR EXISTS (SELECT 1 FROM compute_derivatives r
     WHERE (${ORPHAN_ROWS_OF_SQL} OR r.stamp_id = s.derivative_held_by)
       AND r.relocating_until IS NOT NULL
       AND r.relocating_until > datetime('now', '-${ORPHAN_LEASE_HEADROOM_SECONDS} seconds'))
   OR EXISTS (SELECT 1 FROM compute_derivatives r
     WHERE ${ORPHAN_ROWS_OF_SQL} AND ${CLEANED_BY_ROWS_SQL("r")}))`;

/** Stamp `s` (with its job `j`) is the sweep's to delete now. */
const ORPHAN_DELETABLE_SQL = `${ORPHAN_SIGNED_SQL} AND ${ORPHAN_ENDED_SQL} AND ${ORPHAN_DECIDED_SQL}
   AND NOT ${ORPHAN_HELD_SQL}`;

/**
 * A row of the job failed `runner_facts_public`: `cleanRow` keeps its records prefix (the private runner file) for an
 * administrator, and so does the sweep, which deletes only its public folder (the lead's ruling L1, review round 1).
 */
const ORPHAN_KEEPS_RECORDS_SQL = `EXISTS (SELECT 1 FROM compute_derivatives r
     WHERE ${ORPHAN_ROWS_OF_SQL} AND r.failure = 'runner_facts_public')`;

/**
 * The pruning of the failure rows (review round 2): after a failure is recorded, every older one of that stamp is
 * deleted, so a stamp keeps only its latest. `?1` the stamp's id as text.
 */
export const ORPHAN_FAILURES_PRUNE_SQL = `DELETE FROM audit_log
 WHERE action = '${ORPHAN_FAILED_AUDIT_ACTION}' AND resource_type = 'compute_pipeline_stamp' AND resource_id = ?1
   AND id < (SELECT MAX(a.id) FROM audit_log a
              WHERE a.action = '${ORPHAN_FAILED_AUDIT_ACTION}' AND a.resource_type = 'compute_pipeline_stamp'
                AND a.resource_id = ?1)`;

/**
 * And once the stamp is marked swept, its failure rows go, in the batch of the mark and only if the stamp is swept.
 * `?1` the stamp's id as text.
 */
export const ORPHAN_FAILURES_DROP_SQL = `DELETE FROM audit_log
 WHERE action = '${ORPHAN_FAILED_AUDIT_ACTION}' AND resource_type = 'compute_pipeline_stamp' AND resource_id = ?1
   AND EXISTS (SELECT 1 FROM compute_pipeline_stamps
                WHERE id = CAST(?1 AS INTEGER) AND product_swept_at IS NOT NULL)`;

/** The audit row of the stamp's latest failed sweep, or NULL when none failed. */
const ORPHAN_LAST_FAILURE_SQL = `(SELECT MAX(a.id) FROM audit_log a
     WHERE a.resource_type = 'compute_pipeline_stamp' AND a.resource_id = CAST(s.id AS TEXT)
       AND a.action = '${ORPHAN_FAILED_AUDIT_ACTION}')`;

/**
 * The recipe version the stamp's job CLAIMED, when its success rewrote it (review round 2): the hold stamp the
 * stamp sync writes before the rewrite (`HOLD_TUPLE_SQL`, a `failed` stamp of the same dataset, version and job with
 * the word `tuple_mismatch` and the claimed version). The outputs route signed the folder from the claim's columns,
 * so this names it even once the job's `declared.json` has left the results bucket. NULL when there is none.
 */
const ORPHAN_CLAIMED_VERSION_SQL = `(SELECT h.recipe_version FROM compute_pipeline_stamps h
     WHERE h.job_id = s.job_id AND h.id <> s.id AND h.dataset_id = s.dataset_id AND h.version = s.version
       AND h.recipe = s.recipe AND h.input = s.input
       AND h.state = 'failed' AND h.refusal_code = '${TUPLE_MISMATCH_WORD}'
     ORDER BY h.id ASC LIMIT 1)`;

/**
 * The stamps to sweep: those whose sweep never failed first, the job that ended longest ago first; then those whose
 * sweep failed, the one that failed longest ago first, so a folder that fails on every pass never holds the others.
 * `?1` the most.
 */
export const ORPHAN_CANDIDATES_SQL = `SELECT s.id, s.dataset_id, s.version, s.recipe, s.recipe_version, s.input, s.job_id,
       ${ORPHAN_CLAIMED_VERSION_SQL} AS claimed_recipe_version
  FROM compute_pipeline_stamps s JOIN compute_jobs j ON j.id = s.job_id
 WHERE ${ORPHAN_DELETABLE_SQL}
 ORDER BY COALESCE(${ORPHAN_LAST_FAILURE_SQL}, 0) ASC, julianday(j.ended_at) ASC, s.id ASC LIMIT ?1`;

/**
 * The same rule for one stamp, read again just before each turn of its folders, with whether its records prefix is
 * kept. No row: the stamp is not the sweep's now. `?1` the stamp.
 */
export const ORPHAN_STILL_DELETABLE_SQL = `SELECT ${ORPHAN_KEEPS_RECORDS_SQL} AS keep_records
  FROM compute_pipeline_stamps s JOIN compute_jobs j ON j.id = s.job_id
 WHERE s.id = ?1 AND ${ORPHAN_DELETABLE_SQL}`;

/**
 * Mark a stamp's folder swept, once (`product_swept_at IS NULL`), and only while the rule still holds. `updated_at`
 * is not written. `?1` the stamp.
 */
export const ORPHAN_MARK_SWEPT_SQL = `UPDATE compute_pipeline_stamps SET product_swept_at = datetime('now')
 WHERE product_swept_at IS NULL AND id IN (SELECT s.id
   FROM compute_pipeline_stamps s JOIN compute_jobs j ON j.id = s.job_id
  WHERE s.id = ?1 AND ${ORPHAN_DELETABLE_SQL})`;

/**
 * What the sweep says after its work, over the stamps signed direct and not swept:
 *  - `waiting`: the whole backlog, every folder whose fate was decided that no copying or stored row names, of any
 *    age. It holds, besides what is simply waiting for its 7 days: a folder left by the pass's caps (its delete
 *    budget, its working budget, `ORPHAN_FOLDERS_PER_PASS`, `ORPHAN_BATCHES_PER_FOLDER`); one whose request timed
 *    out or whose turn threw; one held by a relocation lease or by a row `cleanRow` still cleans; one the contract
 *    cannot name (`orphan_unnamed`, logged each pass); and one whose job's `ended_at` cannot be read (never swept).
 *  - `overdue`: those of the backlog whose job ended `ORPHAN_DAYS` ago or more, which a pass has not finished.
 *  - `undecided`: the finished products ended `ORPHAN_DAYS` ago that no sync has decided (no row of the job, no skip,
 *    and the job and its stamp did not fail), which are never deleted.
 */
export const ORPHAN_COUNTS_SQL = `SELECT
    COALESCE(SUM(CASE WHEN ${ORPHAN_DECIDED_SQL} AND NOT ${ORPHAN_NAMED_SQL} THEN 1 ELSE 0 END), 0) AS waiting,
    COALESCE(SUM(CASE WHEN ${ORPHAN_DECIDED_SQL} AND NOT ${ORPHAN_NAMED_SQL} AND ${ORPHAN_ENDED_SQL}
      THEN 1 ELSE 0 END), 0) AS overdue,
    COALESCE(SUM(CASE WHEN NOT ${ORPHAN_DECIDED_SQL} AND ${ORPHAN_ENDED_SQL}
      AND NOT EXISTS (SELECT 1 FROM compute_derivatives r WHERE ${ORPHAN_ROWS_OF_SQL}) THEN 1 ELSE 0 END), 0)
      AS undecided
  FROM compute_pipeline_stamps s JOIN compute_jobs j ON j.id = s.job_id
 WHERE s.product_signed_until IS NOT NULL AND s.product_swept_at IS NULL`;

/** A stamp whose folder the sweep deletes: the columns that name it. */
interface OrphanStamp {
  id: number;
  dataset_id: string;
  version: string;
  recipe: string;
  recipe_version: string;
  input: string;
  job_id: string;
  /** The version its job claimed, from a hold stamp (`ORPHAN_CLAIMED_VERSION_SQL`); null when there is none. */
  claimed_recipe_version: string | null;
}

/** One folder of a stamp: its public prefix and its records prefix. */
interface OrphanFolder {
  public: string;
  records: string;
}

/** A stamp whose folder cannot be named, or whose declaration names a folder that is not its job's. */
class OrphanUnnamedError extends Error {
  override name = "OrphanUnnamedError";
}

/** Whether a throw is a request abandoned at its bound (`derivativeRequestSignal`). */
const timedOut = (err: unknown): boolean => {
  const name = (err as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
};

/** The folder a stamp's columns name with `recipeVersion`, or null when the contract cannot name it. */
function folderOfStamp(stamp: OrphanStamp, recipeVersion: string): OrphanFolder | null {
  const own: LocatedDerivative = {
    dataset_id: stamp.dataset_id,
    version: stamp.version,
    recipe: stamp.recipe,
    recipe_version: recipeVersion,
    input: stamp.input,
    job_id: stamp.job_id,
    location: null,
  };
  try {
    return { public: derivativePublicPrefixOf(own), records: derivativeRecordsPrefixOf(own) };
  } catch {
    return null;
  }
}

/**
 * The folders a stamp's sweep deletes, each once:
 *  - the folder its job's `declared.json` names (where the outputs route signed its addresses, from the claim's
 *    columns; review round 1), after checking it is a derivative folder of the stamp's dataset whose name ends in
 *    the stamp's job id;
 *  - the folder its claimed version names, when a hold stamp records that its success rewrote `recipe_version`
 *    (review round 2): this names the signed folder after `declared.json` has left the results bucket;
 *  - the folder its own columns name, always.
 * After its addresses are signed, a stamp's folder fields (its dataset, version, recipe, recipe version, input and
 * job) are rewritten by one statement only, `SUCCEED_STAMP_SQL`'s `recipe_version`, and the stamp sync writes the hold
 * (`HOLD_TUPLE_SQL`) just before it (the lead's ruling of review round 2, held by a source scan in
 * `compute-derivative-orphans.test.ts`): so with no hold, the stamp's own columns are the claim's and name the signed
 * folder. A stamp none of whose folders can be named throws `OrphanUnnamedError` (`orphan_unnamed`); a declaration
 * that cannot be read throws.
 */
async function orphanTargets(stores: Stores, stamp: OrphanStamp): Promise<OrphanFolder[]> {
  const declared = await readJobProduct(stores.env, stamp.job_id);
  const folders: OrphanFolder[] = [];
  const add = (folder: OrphanFolder | null): void => {
    if (folder !== null && !folders.some((f) => f.public === folder.public)) folders.push(folder);
  };
  if (declared !== null) {
    const under = derivativesPrefix(publicStorageRoot(stamp.dataset_id));
    const folder = declared.product_location.slice(under.length, -1);
    if (
      !declared.product_location.startsWith(under) ||
      !folder.endsWith(`_${stamp.job_id}`) ||
      folder.includes("/")
    ) {
      throw new OrphanUnnamedError("the declared folder is not the stamp's job's");
    }
    add({ public: declared.product_location, records: declared.product_records });
  }
  if (stamp.claimed_recipe_version !== null) {
    add(folderOfStamp(stamp, stamp.claimed_recipe_version));
  }
  const own = folderOfStamp(stamp, stamp.recipe_version);
  if (own === null && folders.length === 0)
    throw new OrphanUnnamedError("the stamp names no folder");
  add(own);
  return folders;
}

/**
 * Sweep the folders of direct products that never became a stored derivative (card D4; ADR 0175 decision 6), within
 * the pass's delete budget and `ORPHAN_SWEEP_BUDGET_MS`, at most `ORPHAN_FOLDERS_PER_PASS` stamps; then count what
 * waits, what is overdue and what is undecided, and warn once when anything is undecided. A stamp whose request times
 * out, whose turn throws, or whose folder cannot be named is left for the next pass and recorded
 * (`ORPHAN_FAILED_AUDIT_ACTION`), so the next pass takes it after the others; a throw that is not a timeout is also
 * `errored`. With the public store not configured nothing is deleted and the counts are still made.
 */
async function sweepOrphans(
  stores: Stores,
  db: D1Database,
  budget: Budget,
  counts: DerivativeSyncCounts,
): Promise<void> {
  const deadline = orphanSweepNow() + ORPHAN_SWEEP_BUDGET_MS;
  if (publicStoreOptions(stores.env) !== null && budget.left > 0) {
    const stamps = (
      await db.prepare(ORPHAN_CANDIDATES_SQL).bind(ORPHAN_FOLDERS_PER_PASS).all<OrphanStamp>()
    ).results;
    for (const stamp of stamps) {
      if (budget.left < 1 || orphanSweepNow() > deadline) break;
      try {
        if (await sweepStamp(stores, db, stamp, budget, deadline, counts)) {
          counts.orphans_deleted++;
        }
      } catch (err) {
        let word = "orphan_sweep_failed";
        if (err instanceof OrphanUnnamedError) {
          word = "orphan_unnamed";
          counts.errored++;
          console.error(`[compute-derivatives] ${word} stamp=${stamp.id}`);
        } else if (timedOut(err)) {
          word = "orphan_sweep_timeout";
          console.warn(`[compute-derivatives] ${word} stamp=${stamp.id} error=${errorName(err)}`);
        } else {
          counts.errored++;
          console.error(`[compute-derivatives] ${word} stamp=${stamp.id} error=${errorName(err)}`);
        }
        await db
          .batch([
            auditLogStatement(db, {
              userId: null,
              action: ORPHAN_FAILED_AUDIT_ACTION,
              resourceType: "compute_pipeline_stamp",
              resourceId: String(stamp.id),
              details: JSON.stringify({ word }),
            }),
            db.prepare(ORPHAN_FAILURES_PRUNE_SQL).bind(String(stamp.id)),
          ])
          .catch((e) =>
            console.error(
              `[compute-derivatives] orphan_failure_unrecorded stamp=${stamp.id} error=${errorName(e)}`,
            ),
          );
      }
    }
  }
  const tally = await db
    .prepare(ORPHAN_COUNTS_SQL)
    .first<{ waiting: number; overdue: number; undecided: number }>();
  counts.orphans_waiting = tally?.waiting ?? 0;
  counts.orphans_overdue = tally?.overdue ?? 0;
  counts.orphans_undecided = tally?.undecided ?? 0;
  if (counts.orphans_undecided > 0) {
    console.warn(`[compute-derivatives] orphans_undecided count=${counts.orphans_undecided}`);
  }
}

/**
 * One stamp's folders (`orphanTargets`), each in at most `ORPHAN_BATCHES_PER_FOLDER` turns: each turn re-reads the
 * rule (no copying or stored row of the job, no live lease) and whether the records prefix is kept, then deletes one
 * batch from the budget (every version and delete marker of the public folder by version id first, then, unless it
 * is kept, the records prefix's objects). A turn that deletes nothing has found its listings empty, and the folder is
 * done; once every folder is done the stamp is marked swept. Says whether it was marked; a throw is the caller's.
 */
async function sweepStamp(
  stores: Stores,
  db: D1Database,
  stamp: OrphanStamp,
  budget: Budget,
  deadline: number,
  counts: DerivativeSyncCounts,
): Promise<boolean> {
  for (const folder of await orphanTargets(stores, stamp)) {
    let done = false;
    for (let turn = 0; turn < ORPHAN_BATCHES_PER_FOLDER && !done; turn++) {
      if (budget.left < 1 || orphanSweepNow() > deadline) return false;
      const still = await db
        .prepare(ORPHAN_STILL_DELETABLE_SQL)
        .bind(stamp.id)
        .first<{ keep_records: number }>();
      if (still === null) return false;
      const batch = await deleteFolderSome(
        stores,
        folder.public,
        still.keep_records === 1 ? null : folder.records,
        budget,
      );
      counts.deleted += batch.deleted;
      if (batch.deleted > 0) continue;
      if (!batch.done) return false;
      done = true;
    }
    if (!done) return false;
  }
  const [marked] = await db.batch([
    db.prepare(ORPHAN_MARK_SWEPT_SQL).bind(stamp.id),
    db.prepare(ORPHAN_FAILURES_DROP_SQL).bind(String(stamp.id)),
  ]);
  return (marked?.meta?.changes ?? 0) > 0;
}

// --- A deleted dataset's derivatives (card D8) ---------------------------------------------------------------------

/**
 * The audit action of a deleted dataset that owes a purge of its derivatives (ADR 0175 decision 8, as amended for card
 * D8): `resource_type` 'dataset' and `resource_id` the dataset id. A deletion writes one in the same D1 batch that
 * removes the dataset's stamps (`PURGE_OWE_SQL`), and the purge deletes every record of the dataset once it has found
 * nothing left. The audit log is the record because nothing else outlives the cascade with the dataset id: the stamps
 * go with it, and a dataset whose only trace is an orphaned folder has no row.
 */
export const PURGE_OWED_AUDIT_ACTION = "compute.derivative.purge_owed";

/** The audit action written when a dataset's purge is done, in the batch that clears its records. */
export const PURGE_DONE_AUDIT_ACTION = "compute.derivative.purged";

/**
 * The action of the deletion's pre-flight write (`PURGE_PREFLIGHT_SQL`): written and deleted in one batch, so it never
 * stands, and a deletion that could not write it is refused before anything is deleted.
 */
export const PURGE_PREFLIGHT_AUDIT_ACTION = "compute.derivative.purge_preflight";

/** The deleted datasets one pass purges at most, the one that has waited longest first. */
export const PURGE_DATASETS_PER_PASS = 5;

/**
 * The steps one dataset takes at most in a pass. A step is a re-check, then one of: one batch of a folder's versions;
 * one listing of the public prefix's folders, with the delete of the versions of keys straight under it; one batch of
 * a records folder's objects; one listing of the records prefix's folders, with the delete of the objects straight
 * under it. A small folder takes two (its batch, then the empty listing that ends it); what a pass does not reach is
 * finished by later passes.
 */
export const PURGE_STEPS_PER_DATASET = 30;

/**
 * The purge's working budget in a pass, in milliseconds from its start: no step starts after it. The purge runs after
 * the orphan sweep (`ORPHAN_SWEEP_BUDGET_MS`, whose S3 requests end at most 240 seconds after it started), and a step
 * that starts just inside this budget may still send a listing and a delete, each abandoned after
 * `DERIVATIVE_REQUEST_TIMEOUT_MS`; so the two together end their S3 requests at most 240 + 60 + 2 * 60 = 420 seconds
 * into the pass, inside half of a scheduled event's 15 minutes. It reads the sweep's clock (`orphanSweepNow`). The R2
 * calls (the records listings and deletes) and the D1 statements are not request-bounded, as in the sweep.
 */
export const PURGE_BUDGET_MS = 60_000;

/** A dataset id as the compute tables check it: two lowercase letters and six digits. */
const PURGE_ID_SHAPE_SQL = (column: string): string =>
  `length(${column}) = 8 AND substr(${column}, 1, 2) NOT GLOB '*[^a-z]*' AND substr(${column}, 3) NOT GLOB '*[^0-9]*'`;

/** The open records of dataset `param`. */
const PURGE_OPEN_SQL = (param: string): string => `SELECT 1 FROM audit_log o
     WHERE o.action = '${PURGE_OWED_AUDIT_ACTION}' AND o.resource_type = 'dataset' AND o.resource_id = ${param}`;

/** No dataset row holds the id in `column`: the dataset is deleted, and not made again under its id. */
const PURGE_GONE_SQL = (column: string): string =>
  `NOT EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = ${column})`;

/**
 * Record that dataset `?1` owes a purge. It runs in the deletion's D1 batch (services/deletion.ts), BEFORE the batch
 * deletes the stamps: the batch is atomic, so the record and the deletion of the stamps stand or fail together, and
 * what it reads is exact. It writes only when the dataset has anything the purge could find (a stamp whose product was
 * signed into the store, or a derivative row: nothing else writes under either prefix). It keeps the latest expiry of
 * an address the stamps were handed (`signed_until`), which nothing outlives: an upload under such an address may still
 * land, so the purge waits until it has expired with `DIRECT_KEYING_MARGIN_MINUTES`; once the stamps are gone nothing
 * more can be signed. A second deletion of the id (a dataset made again under it) writes a second record; the purge
 * reads them as one.
 */
export const PURGE_OWE_SQL = `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
SELECT NULL, '${PURGE_OWED_AUDIT_ACTION}', 'dataset', ?1,
       json_object('source', 'deletion', 'signed_until',
                   (SELECT MAX(s.product_signed_until) FROM compute_pipeline_stamps s WHERE s.dataset_id = ?1))
 WHERE EXISTS (SELECT 1 FROM compute_pipeline_stamps s
                WHERE s.dataset_id = ?1 AND s.product_signed_until IS NOT NULL)
    OR EXISTS (SELECT 1 FROM compute_derivatives r WHERE r.dataset_id = ?1)`;

/**
 * The deletion's pre-flight (services/deletion.ts, step 0): a write of `PURGE_PREFLIGHT_AUDIT_ACTION` for dataset `?1`
 * and its delete, in one batch, so nothing stands. A deletion whose pre-flight fails is refused before anything is
 * deleted, since its batch could not write the record either.
 */
export const PURGE_PREFLIGHT_SQL = [
  `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
VALUES (NULL, '${PURGE_PREFLIGHT_AUDIT_ACTION}', 'dataset', ?1, NULL)`,
  `DELETE FROM audit_log
 WHERE action = '${PURGE_PREFLIGHT_AUDIT_ACTION}' AND resource_type = 'dataset' AND resource_id = ?1`,
] as const;

/**
 * The one-time record of the deletions made before this card, shipped as data migration 0203 (a test holds the two
 * equal): every dataset id that a derivative row or a deletion's audit row names (a `dataset_deleted` row, whose id is
 * its `resource_id` or its details' `dataset_id`, or a `bulk_delete` row, whose details' `ids` list them), that no
 * dataset row holds and that has no open record. The daily pass then drains them. What it misses:
 *  - a deletion whose only trace was a signed stamp (no derivative row) and that wrote no such audit row: the
 *    scheduled cleanup, the import rollback and the import recovery write none, and the stamps went with the dataset
 *    (a bulk delete whose audit write failed is missed the same way);
 *  - an id a live dataset holds again (a fixture made again under its id): it is skipped, and its earlier
 *    incarnation's derivatives are left until that dataset is deleted.
 */
export const PURGE_BACKFILL_SQL = `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
SELECT NULL, '${PURGE_OWED_AUDIT_ACTION}', 'dataset', g.id, '{"source":"backfill"}'
  FROM (SELECT dataset_id AS id FROM compute_derivatives
        UNION
        SELECT COALESCE(a.resource_id,
                        CASE WHEN json_valid(a.details) THEN json_extract(a.details, '$.dataset_id') END) AS id
          FROM audit_log a WHERE a.action = 'dataset_deleted'
        UNION
        SELECT j.value AS id
          FROM audit_log b,
               json_each(CASE WHEN json_valid(b.details) THEN b.details ELSE '{}' END, '$.ids') j
         WHERE b.action = 'bulk_delete') g
 WHERE g.id IS NOT NULL AND typeof(g.id) = 'text' AND ${PURGE_ID_SHAPE_SQL("g.id")}
   AND ${PURGE_GONE_SQL("g.id")}
   AND NOT EXISTS (${PURGE_OPEN_SQL("g.id")})`;

/**
 * The deleted datasets to purge: those with an open record whose id no dataset row holds and whose last address has
 * expired with the keying margin, the one whose latest record is oldest first (a dataset whose pass failed was moved
 * to the back, `PURGE_REQUEUE_SQL`). `?1` the most.
 */
export const PURGE_CANDIDATES_SQL = `SELECT a.resource_id AS dataset_id, MAX(a.id) AS owed_id
  FROM audit_log a
 WHERE a.action = '${PURGE_OWED_AUDIT_ACTION}' AND a.resource_type = 'dataset'
   AND ${PURGE_ID_SHAPE_SQL("a.resource_id")}
   AND ${PURGE_GONE_SQL("a.resource_id")}
 GROUP BY a.resource_id
HAVING COALESCE(MAX(CASE WHEN json_valid(a.details) THEN json_extract(a.details, '$.signed_until') END), '')
         <= datetime('now', '-${DIRECT_KEYING_MARGIN_MINUTES} minutes')
 ORDER BY MAX(a.id) ASC LIMIT ?1`;

/**
 * Whether dataset `?1` is the purge's now: a record of it is open, no dataset row holds its id, and no row of it holds a
 * relocation lease that ran out less than `ORPHAN_LEASE_HEADROOM_SECONDS` ago or is still running (as the sweep honors
 * one: a relocation call that began before the deletion may still be writing into a folder).
 */
export const PURGE_STILL_OWED_SQL = `SELECT 1 AS owed WHERE EXISTS (${PURGE_OPEN_SQL("?1")})
   AND ${PURGE_GONE_SQL("?1")}
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives r
                    WHERE r.dataset_id = ?1 AND r.relocating_until IS NOT NULL
                      AND r.relocating_until > datetime('now', '-${ORPHAN_LEASE_HEADROOM_SECONDS} seconds'))`;

/** The `published` rows of dataset `?1`, whatever their location: their folders and records are never the purge's. */
export const PURGE_PUBLISHED_SQL = `SELECT dataset_id, version, recipe, recipe_version, input, job_id, location
  FROM compute_derivatives WHERE dataset_id = ?1 AND retention = 'published'`;

/** Clear dataset `?1`'s records up to the one the pass read (`?2`), once the purge has found nothing left. */
export const PURGE_CLEAR_SQL = `DELETE FROM audit_log
 WHERE action = '${PURGE_OWED_AUDIT_ACTION}' AND resource_type = 'dataset' AND resource_id = ?1 AND id <= ?2`;

/**
 * Move dataset `?1` to the back of the queue after a pass that failed or timed out on it: a copy of its latest record,
 * with the fixed word `?2` as `last_failure`, then (`PURGE_PRUNE_SQL`) every older record of it goes. Nothing is
 * written when no record is open.
 */
export const PURGE_REQUEUE_SQL = `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
SELECT NULL, action, resource_type, resource_id,
       CASE WHEN json_valid(details) THEN json_set(details, '$.last_failure', ?2)
            ELSE json_object('last_failure', ?2) END
  FROM audit_log
 WHERE id = (SELECT MAX(o.id) FROM audit_log o WHERE o.action = '${PURGE_OWED_AUDIT_ACTION}'
               AND o.resource_type = 'dataset' AND o.resource_id = ?1)`;

/** Every record of dataset `?1` but its latest. */
export const PURGE_PRUNE_SQL = `DELETE FROM audit_log
 WHERE action = '${PURGE_OWED_AUDIT_ACTION}' AND resource_type = 'dataset' AND resource_id = ?1
   AND id < (SELECT MAX(o.id) FROM audit_log o WHERE o.action = '${PURGE_OWED_AUDIT_ACTION}'
               AND o.resource_type = 'dataset' AND o.resource_id = ?1)`;

/**
 * How many deleted datasets owe a purge: an open record and no dataset row holding the id. A record whose id a dataset
 * holds again (a fixture made again under its id) is not counted, nor worked on, until that dataset is deleted too; a
 * deletion whose D1 batch failed writes no record at all, since the record is written in that batch.
 */
export const PURGE_COUNT_SQL = `SELECT COUNT(DISTINCT a.resource_id) AS n FROM audit_log a
 WHERE a.action = '${PURGE_OWED_AUDIT_ACTION}' AND a.resource_type = 'dataset' AND ${PURGE_GONE_SQL("a.resource_id")}`;

/** A `published` row's folder that cannot be named: nothing of its dataset is purged until it can be. */
class PurgeUnnamedError extends Error {
  override name = "PurgeUnnamedError";
}

/** What the purge of one dataset never touches: the public folders and the records folders of its `published` rows. */
interface PurgeKeeps {
  public: Set<string>;
  records: Set<string>;
}

/**
 * What dataset `datasetId`'s purge never touches, or null when the dataset is not the purge's now
 * (`PURGE_STILL_OWED_SQL`: its record was cleared, a dataset row holds its id again, or a relocation lease is live).
 * Read at every step, in one batch. A legacy row's would-be folder is kept too: a relocation copies into it (card D3).
 */
async function purgeKeeps(db: D1Database, datasetId: string): Promise<PurgeKeeps | null> {
  const [owed, published] = await db.batch([
    db.prepare(PURGE_STILL_OWED_SQL).bind(datasetId),
    db.prepare(PURGE_PUBLISHED_SQL).bind(datasetId),
  ]);
  if ((owed?.results?.length ?? 0) === 0) return null;
  const keep: PurgeKeeps = { public: new Set(), records: new Set() };
  for (const row of (published?.results ?? []) as LocatedDerivative[]) {
    try {
      const located = { ...row, location: null };
      keep.public.add(derivativePublicPrefixOf(located));
      keep.records.add(derivativeRecordsPrefixOf(located));
    } catch {
      throw new PurgeUnnamedError("a published row's folder cannot be named");
    }
  }
  return keep;
}

/**
 * Purge the derivatives of deleted datasets (card D8; ADR 0175 decision 8), within the pass's delete budget and
 * `PURGE_BUDGET_MS`, at most `PURGE_DATASETS_PER_PASS` datasets; then count those that still owe one, whatever
 * happened (the count is made in a `finally`, so a failed scan is not read as nothing owed). A dataset whose request
 * times out, or whose step throws, is moved to the back of the queue for the next pass; a throw that is not a timeout is
 * also `errored`. With the public store not configured nothing is purged and the count is still made. Log lines carry
 * counts and fixed words only.
 */
async function purgeDeletedDatasets(
  stores: Stores,
  db: D1Database,
  budget: Budget,
  counts: DerivativeSyncCounts,
): Promise<void> {
  const deadline = orphanSweepNow() + PURGE_BUDGET_MS;
  try {
    if (publicStoreOptions(stores.env) === null || budget.left < 1) return;
    const owed = (
      await db
        .prepare(PURGE_CANDIDATES_SQL)
        .bind(PURGE_DATASETS_PER_PASS)
        .all<{ dataset_id: string; owed_id: number }>()
    ).results;
    let purged = 0;
    for (const record of owed) {
      if (budget.left < 1 || orphanSweepNow() > deadline) break;
      try {
        if (await purgeDataset(stores, db, record, budget, deadline, counts)) purged++;
      } catch (err) {
        let word = "purge_dataset_failed";
        if (err instanceof PurgeUnnamedError) {
          word = "purge_unnamed";
          counts.errored++;
          console.error(`[compute-derivatives] ${word}`);
        } else if (timedOut(err)) {
          word = "purge_timeout";
          console.warn(`[compute-derivatives] ${word} error=${errorName(err)}`);
        } else {
          counts.errored++;
          console.error(`[compute-derivatives] ${word} error=${errorName(err)}`);
        }
        await db
          .batch([
            db.prepare(PURGE_REQUEUE_SQL).bind(record.dataset_id, word),
            db.prepare(PURGE_PRUNE_SQL).bind(record.dataset_id),
          ])
          .catch((e) =>
            console.error(`[compute-derivatives] purge_requeue_failed error=${errorName(e)}`),
          );
      }
    }
    if (purged > 0) console.log(`[compute-derivatives] datasets_purged count=${purged}`);
  } finally {
    counts.datasets_purging = (await db.prepare(PURGE_COUNT_SQL).first<{ n: number }>())?.n ?? 0;
  }
}

/** Count `n` objects deleted by the purge. */
function purgeTally(counts: DerivativeSyncCounts, n: number): void {
  counts.deleted += n;
  counts.objects_purged += n;
}

/**
 * One batch of the versions and delete markers under `prefix`, a folder of the dataset's derivative prefix, by version
 * id; or, when its listing is empty, whether nothing is left (a page that is empty but truncated is not). A refused
 * delete throws.
 */
async function purgePrefixSome(
  options: NonNullable<ReturnType<typeof publicStoreOptions>>,
  datasetId: string,
  prefix: string,
  budget: Budget,
): Promise<{ deleted: number; done: boolean }> {
  const limit = Math.min(1000, budget.left);
  if (limit < 1) return { deleted: 0, done: false };
  const listed = await listDatasetDerivativeVersions(options, datasetId, prefix, limit);
  if (listed.versions.length === 0) return { deleted: 0, done: !listed.truncated };
  const result = await deleteDatasetDerivativeVersions(options, datasetId, listed.versions);
  if (result.failed.length > 0) throw new Error("a derivative version delete was refused");
  budget.left -= listed.versions.length;
  return { deleted: listed.versions.length, done: false };
}

/**
 * One deleted dataset, in at most `PURGE_STEPS_PER_DATASET` steps. Each step re-reads whether the dataset is still the
 * purge's and what its `published` rows keep (`purgeKeeps`), then does one thing, the public prefix first:
 *  - a batch of the first folder queued that is not kept (`purgePrefixSome`; a folder of any name, a derivative
 *    folder or not);
 *  - with none queued, a listing of the folders of `{id}/nemar-derivatives/` (from the first page, or from the page
 *    after one that held only kept folders), which deletes by version id the versions of keys straight under the
 *    prefix that it names, and queues its folders that are not kept;
 *  - once a listing from the first page found nothing but kept folders, the same for `derivative-records/{id}/` in the
 *    records bucket (which keeps no versions): a batch of a records folder that is not kept, or a listing that deletes
 *    the objects straight under the prefix and queues its folders.
 * When both are done, the records of the dataset are cleared and `purged` is written, in one batch. Says whether they
 * were cleared; a throw is the caller's.
 */
async function purgeDataset(
  stores: Stores,
  db: D1Database,
  record: { dataset_id: string; owed_id: number },
  budget: Budget,
  deadline: number,
  counts: DerivativeSyncCounts,
): Promise<boolean> {
  const datasetId = record.dataset_id;
  if (!isValidDatasetId(datasetId)) throw new PurgeUnnamedError("not a dataset id");
  const options = publicStoreOptions(stores.env);
  if (options === null) return false;
  const recordsRoot = `${DERIVATIVE_RECORDS_PREFIX}/${datasetId}/`;
  const pub = { queue: [] as string[], marker: null as string | null, done: false };
  const rec = { queue: [] as string[], cursor: undefined as string | undefined, done: false };
  for (let step = 0; step < PURGE_STEPS_PER_DATASET; step++) {
    if (budget.left < 1 || orphanSweepNow() > deadline) return false;
    const kept = await purgeKeeps(db, datasetId);
    if (kept === null) return false;
    if (!pub.done) {
      pub.queue = pub.queue.filter((f) => !kept.public.has(f));
      const folder = pub.queue[0];
      if (folder !== undefined) {
        const batch = await purgePrefixSome(options, datasetId, folder, budget);
        purgeTally(counts, batch.deleted);
        if (batch.deleted > 0) continue;
        if (!batch.done) return false;
        pub.queue.shift();
        // The queue is drained: the next listing starts from the first page again, so the prefix is only ever done
        // by a listing that names nothing but kept folders.
        if (pub.queue.length === 0) pub.marker = null;
        continue;
      }
      const page = await listDerivativeFolders(options, datasetId, pub.marker);
      if (page.versions.length > 0) {
        const straight = page.versions.slice(0, Math.min(1000, budget.left));
        const result = await deleteDatasetDerivativeVersions(options, datasetId, straight);
        if (result.failed.length > 0) throw new Error("a derivative version delete was refused");
        budget.left -= straight.length;
        purgeTally(counts, straight.length);
        pub.marker = null;
        continue;
      }
      pub.queue = page.folders.filter((f) => !kept.public.has(f));
      if (pub.queue.length > 0) continue;
      if (page.truncated) {
        pub.marker = page.nextKeyMarker;
        continue;
      }
      pub.done = true;
      continue;
    }
    if (!rec.done) {
      rec.queue = rec.queue.filter((f) => !kept.records.has(f));
      const folder = rec.queue[0];
      if (folder !== undefined) {
        const batch = await deleteSome(stores.records, folder, budget);
        purgeTally(counts, batch.deleted);
        if (batch.deleted > 0) continue;
        if (!batch.done) return false;
        rec.queue.shift();
        if (rec.queue.length === 0) rec.cursor = undefined;
        continue;
      }
      const listed = await stores.records.list({
        prefix: recordsRoot,
        delimiter: "/",
        limit: derivativePageKeys(),
        cursor: rec.cursor,
      });
      const straight = listed.objects
        .map((o) => o.key)
        .filter((k) => k.startsWith(recordsRoot) && !k.slice(recordsRoot.length).includes("/"))
        .slice(0, Math.min(1000, budget.left));
      if (straight.length > 0) {
        await stores.records.delete(straight);
        budget.left -= straight.length;
        purgeTally(counts, straight.length);
        rec.cursor = undefined;
        continue;
      }
      rec.queue = (listed.delimitedPrefixes ?? []).filter(
        (p) => p.startsWith(recordsRoot) && p.length > recordsRoot.length && !kept.records.has(p),
      );
      if (rec.queue.length > 0) continue;
      if (listed.truncated) {
        rec.cursor = listed.cursor;
        continue;
      }
      rec.done = true;
      continue;
    }
    await db.batch([
      db.prepare(PURGE_CLEAR_SQL).bind(datasetId, record.owed_id),
      auditLogStatement(db, {
        userId: null,
        action: PURGE_DONE_AUDIT_ACTION,
        resourceType: "dataset",
        resourceId: datasetId,
        details: JSON.stringify({ kept_folders: kept.public.size }),
      }),
    ]);
    return true;
  }
  return false;
}
