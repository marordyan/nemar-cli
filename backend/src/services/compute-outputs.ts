/**
 * The launcher's outputs and complete steps (epic #2005 phase A5, #2010; ADR 0118; design section 7,
 * "The launcher on Expanse" and "Results"): what happens between a launcher declaring its results and
 * the Worker letting a Tapis `FINISHED` stand.
 *
 * THE ORDER IS THE POINT. No upload address is issued before every check has passed:
 *  1. the request is a valid `OutputsRequest` (closed, the contract's own path predicate, each launcher
 *     file named once, no path twice);
 *  2. the number of outputs is within the policy's `resultLimits.maxFiles`, or a pipeline job's recipe's own
 *     (`resultMaxFilesFor`) (`too_many_outputs`);
 *  3. no file is over `RESULT_MAX_FILE_BYTES` (5 GB, until presigned multipart is verified on R2) and
 *     the whole is within the job limit `resultLimits.maxJobBytes`, plus the signal bytes its stamp keeps for a
 *     job of a recipe that writes signals (`jobByteBound`; ADR 0176 decision 11) (`results_too_large`);
 *  4. the bytes the RESULTS BUCKET will hold (the launcher's four files and every output signed into it, never a
 *     direct product's files: ADR 0175, amendment of 2026-12-10) are CLAIMED in ONE conditional UPDATE of
 *     `results_bytes` whose WHERE holds the person's
 *     share and the platform's total (`results_quota_exceeded`): the two sums are read INSIDE the
 *     statement that writes, so two jobs racing for the last bytes cannot both win. (Reading a sum in
 *     one query and writing in another is the mistake that statement exists to prevent.) A job with no
 *     account has no person's share. The quota counts a job's bytes until its results have expired
 *     (the job ended longer ago than the policy's results retention).
 *
 *     FIRST-PARTY JOBS ARE ACCOUNTED, NEVER CAPPED (The compute gateway records every tenant job and
 *     keeps the ledger in Expanse service units, amendment of 2026-12-16): a job whose row says
 *     `source = 'pipeline'` claims its bytes like any other and is held to neither sum. Its bytes are
 *     in neither sum that holds another job. Every file-count, per-file and per-job limit still applies.
 * `limits.max_total_bytes` of the launch specification bounds the dataset selection and is NOT this
 * limit: the per-job results limit is the policy's own, and the two numbers are never one.
 *
 * A REFUSAL records itself: the word is written as the job's `failure_detail` (a conditional UPDATE that
 * never replaces one already there, so the first refusal is the reason), the launcher's four own files
 * are STILL presigned (its result and log are how the failure is explained), and the job then ends
 * `result_upload_failed`, charged, because the submitter caused it (`isPlatformFailure` knows each).
 * The launcher then asks again with no outputs, which is accepted: the declared file and the claimed bytes
 * are those of the launcher's four files alone, and no quota is applied to them (they are small, NEMAR's
 * own, and the job is already failing); `failure_detail` is never cleared. A request that names outputs
 * after a refusal is refused again with the recorded word.
 *
 * `declared.json` (under the job's prefix, outside the two prefixes an address is signed for) is written
 * through the binding after the claim, and is what `complete` and the verification read. A replay of the
 * same request re-presigns and changes nothing; another body for a job that has claimed is `bad_state`.
 * Addresses live one hour and are asked for again after expiry, never after `complete` (a holder of the
 * token could otherwise overwrite objects with same-size content before verification).
 *
 * A PIPELINE JOB'S PRODUCT MAY GO DIRECT (plan derivative-store-direct, card D2; ADR 0175). At the first accepted
 * request, with the owner's `COMPUTE_PRODUCT_DIRECT` exactly "1", `decideProduct` decides once whether the job's
 * `product/` files go straight into the public S3 bucket at `{dataset}/nemar-derivatives/{folder}/` (the runner
 * file, D6's `isPrivate`, into the records bucket at `derivative-records/{dataset}/{folder}/`): a stamp names the
 * job, its dataset passes the eligibility predicate now, a `noderiv` or `unknown` dataset's derivative folder is
 * carved out of the bucket policy (`isDerivativesPrivate`), D6's `directRule` lists the recipe version, the folder
 * can be derived, and the size rules hold (a file over 1 GiB, and a derivative signal `.bzx` of any size, only with a
 * signed checksum, ADR 0176 decision 8; a `checked` job's public
 * `.json` and `.tsv` files at most 64 MiB together). Anything else goes to the results bucket as before. The
 * decision is written into `declared.json` (`product_location`, `product_records`, `product_rule`), which a replay
 * and every reader then follow, and the stamp's `product_signed_until` is raised to the addresses' expiry BEFORE
 * any address is signed, so the store's keying waits out every address it handed (decision 3). Every key is
 * checked before the claim (decision 2). Each upload carries `headers`, what its address signs: for an address into
 * the store of a request that states a `launcher_version` at or above `CHECKSUM_RUNNER_VERSION`,
 * `x-amz-checksum-sha256` (decision 15); an address into the results bucket signs none.
 *
 * `complete` lists the declared objects (not one head each: a job may declare thousands, and a Worker
 * invocation makes a bounded number of subrequests) and answers 409 `results_incomplete`, retryable, for
 * a missing or short one; it sets `outputs_completed_at` once and is idempotent.
 */

import {
  RECIPE_PRODUCT_OUTPUT_PREFIX,
  isSignalFile,
  jobByteBound,
} from "../../../shared/compute-recipes.js";
import {
  COMPUTE_REFUSAL_STATUS,
  type ComputeSource,
  TERMINAL_COMPUTE_STATES,
  resultRefusalOf,
} from "../../../shared/compute-state.js";
import {
  OutputsRequestSchema,
  resultsLauncherKey,
} from "../../../shared/contract/compute-launch.js";
import {
  LAUNCHER_FILES,
  LAUNCHER_FILE_NAMES,
  RESULT_MAX_FILE_BYTES,
  computeIsWellFormed,
} from "../../../shared/contract/compute.js";
import {
  type DirectRule,
  GRANDFATHERED_RECIPES,
  type RecipeVersion,
  SEPARATED_RECIPES,
  directRule,
  isPrivate,
} from "../../../shared/contract/derivative-public-view.js";
import {
  derivativePublicPrefix,
  derivativeRecordsPrefix,
} from "../../../shared/contract/derivatives.js";
import { toSqlDatetime } from "../lib/sql-time.js";
import type { Bindings } from "../types/bindings.js";
import { isDerivativesPrivate } from "./bucket-policy.js";
import { type ComputeJobRow, TERMINAL_STATES_SQL, getJob } from "./compute-jobs.js";
import { pipelineEligibleSql } from "./compute-pipeline-eligibility.js";
import { getPolicy } from "./compute-policy.js";
import {
  type JobProduct,
  jobOutputRef,
  jobProductOf,
  productDirectEnabled,
  publicStoreOptions,
  resultsKeyOf,
} from "./compute-product-location.js";
import { outputsBodyLimitBytes, resultMaxFilesFor } from "./compute-records.js";
import { jobSignalBytes, runnerVersionAtLeast } from "./compute-runner-queue.js";
import {
  COMPUTE_UPLOAD_SECONDS,
  type Presigned,
  computeS3,
  objectKeyProblem,
  presignPut,
  presignRecordsPut,
} from "./compute-s3.js";
import { declaredKey, declaredText, firstIncomplete, readDeclared } from "./compute-verify.js";
import { derivativeKeyProblem, getBucketPolicy, presignDerivativePut } from "./s3.js";

/**
 * NEMAR's own pipeline jobs are accounted for their result bytes and exempt from both storage quotas.
 * Only `dispatchPipelineJob` writes this source. The claim reads it from the row inside the statement,
 * so the request and its SQL binds cannot choose which quota rules apply.
 */
export const FIRST_PARTY_SOURCE = "pipeline" as const satisfies ComputeSource;

/**
 * Claim the declared bytes: `?1` the job, `?2` the bytes the results bucket will hold (a direct product's files are
 * not among them), `?3` 1 to skip the person's share (the launcher's own
 * files after a refusal), `?4` the window as a SQLite modifier (`-30 days`), `?5` the person's share,
 * `?6` the platform's total. ONE statement: the person's other unexpired totals and every other job's
 * unexpired totals are read inside it, so D1 serialises two claims and the second sees the first.
 * `meta.changes` is the winner test, and a refused claim writes nothing.
 *
 * `?3 = 1` (the launcher's follow-up, its own four files after a refusal) skips only the PERSON'S share:
 * those files are small and the person did not choose them. The platform's total still applies to the
 * follow-up. Each launcher file is also capped on its own (`launcherFileCap`).
 *
 * FIRST-PARTY JOBS ARE ACCOUNTED, NEVER CAPPED (The compute gateway records every tenant job and
 * keeps the ledger in Expanse service units, amendment of 2026-12-16): a job whose row says
 * `source = 'pipeline'` claims its bytes like any other and is held to neither sum. Its bytes are
 * in neither sum that holds another job. Every file-count, per-file and per-job limit still applies.
 *
 * `?7` and `?8` are the LEASE a runner job's caller proved (ADR 0121, at most once acceptance): `?7` is 1 for
 * a job that is not a Tapis job and `?8` the lease id the route checked against the header; the row must
 * STILL hold that lease (`IS`, so a cleared one is no match), so a request that passed the route's check
 * before the lease was released or revoked changes nothing. A Tapis job binds 0 and NULL.
 */
export const CLAIM_RESULTS_BYTES_SQL = `UPDATE compute_jobs SET results_bytes = ?2
  WHERE id = ?1 AND results_bytes IS NULL AND outputs_completed_at IS NULL
    AND state NOT IN (${TERMINAL_STATES_SQL}) AND (?7 = 0 OR lease_id IS ?8)
    AND (compute_jobs.source = '${FIRST_PARTY_SOURCE}' OR (
      (?3 = 1 OR account_id IS NULL OR (SELECT COALESCE(SUM(o.results_bytes), 0) FROM compute_jobs o
         WHERE o.account_id = compute_jobs.account_id AND o.id <> compute_jobs.id
           AND o.results_bytes IS NOT NULL AND o.source <> '${FIRST_PARTY_SOURCE}'
           AND (o.ended_at IS NULL OR o.ended_at > datetime('now', ?4))) + ?2 <= ?5)
      AND (SELECT COALESCE(SUM(o.results_bytes), 0) FROM compute_jobs o
           WHERE o.id <> compute_jobs.id AND o.results_bytes IS NOT NULL AND o.source <> '${FIRST_PARTY_SOURCE}'
             AND (o.ended_at IS NULL OR o.ended_at > datetime('now', ?4))) + ?2 <= ?6))`;

/** Report the unexpired bytes by source, with the same retention modifier as the claim at `?1`. */
export const STORED_RESULTS_SQL = `SELECT
    COALESCE(SUM(CASE WHEN source = '${FIRST_PARTY_SOURCE}' THEN results_bytes END), 0) AS first_party,
    COALESCE(SUM(CASE WHEN source <> '${FIRST_PARTY_SOURCE}' THEN results_bytes END), 0) AS others
  FROM compute_jobs
  WHERE results_bytes IS NOT NULL AND (ended_at IS NULL OR ended_at > datetime('now', ?1))`;

/**
 * A refusal records itself as the job's `failure_detail`, once: `?1` the job, `?2` the word, `?3` and `?4` the
 * lease of a runner job as in {@link CLAIM_RESULTS_BYTES_SQL} (`?3` 1 for a non-Tapis job, `?4` the lease).
 */
export const RECORD_REFUSAL_SQL = `UPDATE compute_jobs SET failure_detail = ?2
  WHERE id = ?1 AND failure_detail IS NULL AND state NOT IN (${TERMINAL_STATES_SQL})
    AND (?3 = 0 OR lease_id IS ?4)`;

/**
 * The launcher completed: once, and only while the job is live. `?1` the job, `?2` and `?3` the lease of a
 * runner job as in {@link CLAIM_RESULTS_BYTES_SQL} (`?2` 1 for a non-Tapis job, `?3` the lease).
 */
export const COMPLETE_OUTPUTS_SQL = `UPDATE compute_jobs SET outputs_completed_at = datetime('now')
  WHERE id = ?1 AND outputs_completed_at IS NULL AND state NOT IN (${TERMINAL_STATES_SQL})
    AND (?2 = 0 OR lease_id IS ?3)`;

/** The lease a runner job's caller proved, as the two binds of the statements above: `[flag, lease]`. */
const leaseBinds = (job: Pick<ComputeJobRow, "executor" | "lease_id">): [number, string | null] => [
  job.executor === "tapis" ? 0 : 1,
  job.lease_id ?? null,
];

/**
 * The most bytes the launcher's log may declare: 16 MiB. The records keep the first 5 MiB of it
 * (`LOG_COPY_MAX_BYTES`), so the launcher is expected to stay far below; this is the Worker's own bound,
 * so a launcher cannot declare an unbounded file as one of its "own four".
 */
export const LAUNCHER_LOG_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The most one launcher file may declare: a JSON document is bounded by what the records copy accepts
 * (the outputs body's bound for the owner's `maxFiles`, since the manifest lists every output) and the
 * log by `LAUNCHER_LOG_MAX_BYTES`.
 */
export function launcherFileCap(name: string, maxFiles: number): number {
  return name === LAUNCHER_FILES.log ? LAUNCHER_LOG_MAX_BYTES : outputsBodyLimitBytes(maxFiles);
}

export type OutputsRefusalCode =
  | "too_many_outputs"
  | "results_too_large"
  | "results_quota_exceeded"
  | "invalid_spec"
  | "bad_state"
  | "compute_disabled";

export interface Upload {
  path: string;
  url: string;
  /** The headers the address signs, which the PUT must send exactly (card D2 decision 15); empty for none. */
  headers: Record<string, string>;
}

// --- The direct product (card D2) ----------------------------------------------------------------

/**
 * The first launcher that sends `x-amz-checksum-sha256` (card NP3; ADR 0175 decision 3): launcher 0.2.0, which
 * nemar-process has released since v0.1.11. An older launcher, or one that states no version, is offered no signed
 * checksum. Null would offer none to any launcher.
 */
export const CHECKSUM_RUNNER_VERSION: string | null = "0.2.0";

/**
 * The version that is offered a signed checksum: `CHECKSUM_RUNNER_VERSION`, or in a test the global
 * `NEMAR_CHECKSUM_RUNNER_VERSION` (the `NEMAR_COMPUTE_S3_URL` pattern: a deployed Worker cannot set a global).
 */
export function checksumRunnerVersion(): string | null {
  const override = (globalThis as { NEMAR_CHECKSUM_RUNNER_VERSION?: unknown })
    .NEMAR_CHECKSUM_RUNNER_VERSION;
  return typeof override === "string" && override !== "" ? override : CHECKSUM_RUNNER_VERSION;
}

/** Whether a request that states `launcherVersion` is offered signed checksums; an absent version is not. */
export function checksumOffered(launcherVersion: string | undefined): boolean {
  const min = checksumRunnerVersion();
  return (
    min !== null && launcherVersion !== undefined && runnerVersionAtLeast(launcherVersion, min)
  );
}

/**
 * D6's `directRule` over its own lists, and in a test also the checked versions of the global
 * `NEMAR_SEPARATED_RECIPES` (a deployed Worker cannot set a global): a test drives the `checked` path with versions
 * of its own, whatever the contract lists.
 */
export function directRuleOf(recipe: string, recipeVersion: string): DirectRule | null {
  const extra = (globalThis as { NEMAR_SEPARATED_RECIPES?: unknown }).NEMAR_SEPARATED_RECIPES;
  const separated = Array.isArray(extra)
    ? [...SEPARATED_RECIPES, ...(extra as RecipeVersion[])]
    : SEPARATED_RECIPES;
  return directRule(recipe, recipeVersion, { grandfathered: GRANDFATHERED_RECIPES, separated });
}

/** A direct product file over this many bytes is accepted only with a signed checksum (decision 16). */
export const DIRECT_UNCHECKED_FILE_MAX_BYTES = 1024 ** 3;

/** The most a `checked` job's public `.json` and `.tsv` files may take together: the check reads them (decision 21). */
export const CHECKED_TEXT_MAX_BYTES = 64 * 1024 * 1024;

/** The stamp of a job, as the decision reads it. */
interface ProductStamp {
  dataset_id: string;
  version: string;
  recipe: string;
  recipe_version: string;
  input: string;
  license_tier: string | null;
  eligible: number;
}

const productStampSql = (eligible: string): string => `SELECT s.dataset_id, s.version, s.recipe,
       s.recipe_version, s.input,
       (SELECT d.license_tier FROM datasets d WHERE d.dataset_id = s.dataset_id) AS license_tier,
       EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = s.dataset_id AND ${eligible}) AS eligible
  FROM compute_pipeline_stamps s WHERE s.job_id = ?1 ORDER BY s.id ASC LIMIT 1`;

/**
 * Raise the stamp's `product_signed_until` to `?2` (SQLite's `YYYY-MM-DD HH:MM:SS`) when it is later than what
 * the stamp holds (decision 3): it always covers the last address issued. `?1` the job.
 */
export const RAISE_PRODUCT_SIGNED_SQL = `UPDATE compute_pipeline_stamps
   SET product_signed_until = MAX(COALESCE(product_signed_until, ''), ?2)
 WHERE job_id = ?1`;

/** The license tiers whose datasets' derivatives may be public without a carve-out (card D2 decision 1). */
export const OPEN_LICENSE_TIERS: ReadonlySet<string> = new Set([
  "public",
  "attribution",
  "sharealike",
  "noncommercial",
]);

const isText = (path: string): boolean => path.endsWith(".json") || path.endsWith(".tsv");

/**
 * Whether the job's product goes direct, and where (card D2 decision 1): null for the results bucket. Never
 * refuses the request: anything that does not hold, or cannot be read, is the results bucket.
 */
async function decideProduct(
  env: Bindings,
  job: ComputeJobRow,
  outputs: readonly { path: string; size: number }[],
  checksums: boolean,
): Promise<JobProduct | null> {
  if (!productDirectEnabled(env)) return null;
  const options = publicStoreOptions(env);
  if (options === null || !env.COMPUTE_RECORDS) return null;
  const product = outputs.filter((o) => o.path.startsWith(RECIPE_PRODUCT_OUTPUT_PREFIX));
  if (product.length === 0) return null;
  const stamp = await env.DB.prepare(productStampSql(pipelineEligibleSql(env)))
    .bind(job.id)
    .first<ProductStamp>();
  if (stamp === null || stamp.eligible !== 1) return null;
  const rule: DirectRule | null = directRuleOf(stamp.recipe, stamp.recipe_version);
  if (rule === null) return null;
  let product_location: string;
  let product_records: string;
  try {
    const fields = {
      dataset: stamp.dataset_id,
      recipe: stamp.recipe,
      recipe_version: stamp.recipe_version,
      version: stamp.version,
      input: stamp.input,
      job_id: job.id,
    };
    product_location = derivativePublicPrefix(fields);
    product_records = derivativeRecordsPrefix(fields);
  } catch {
    // A version the folder grammar refuses (one still `v`-prefixed after the strip) is never refused here.
    return null;
  }
  if (!checksums && product.some((o) => o.size > DIRECT_UNCHECKED_FILE_MAX_BYTES)) return null;
  // A signal is verified by S3's own checksum and never read back (ADR 0176 decision 8): one goes direct only from
  // a launcher that is offered signed checksums.
  if (!checksums && product.some((o) => isSignalFile(o.path))) return null;
  if (rule === "checked") {
    const text = product
      .filter((o) => {
        const p = o.path.slice(RECIPE_PRODUCT_OUTPUT_PREFIX.length);
        return isText(p) && !isPrivate(p);
      })
      .reduce((sum, o) => sum + o.size, 0);
    if (text > CHECKED_TEXT_MAX_BYTES) return null;
  }
  // A dataset goes direct without a carve-out only when its license tier is one that permits a public
  // derivative; any other value (`noderiv`, `unknown`, a tier this code does not know) goes direct only into a
  // folder the bucket policy keeps private (ADR 0175 decision 8): read now, and a policy that cannot be read is
  // the results bucket. Fails closed.
  if (!OPEN_LICENSE_TIERS.has(stamp.license_tier ?? "")) {
    try {
      const policy = await getBucketPolicy(options);
      if (!isDerivativesPrivate(policy, options.bucket, stamp.dataset_id)) return null;
    } catch {
      return null;
    }
  }
  return { product_location, product_records, product_rule: rule };
}

export type OutputsResult =
  | { ok: true; status: 200; uploads: Upload[]; expires_at: string }
  | {
      ok: false;
      code: OutputsRefusalCode;
      status: number;
      /** For a refusal the submitter caused: the launcher's own four files, still presigned. */
      uploads?: Upload[];
      expires_at?: string;
      field?: string;
    };

const refuse = (code: OutputsRefusalCode, field?: string): OutputsResult =>
  field === undefined
    ? { ok: false, code, status: COMPUTE_REFUSAL_STATUS[code] }
    : { ok: false, code, status: COMPUTE_REFUSAL_STATUS[code], field };

/** The four launcher files of a job, presigned for an hour; null when the signer is not configured. */
async function presignLauncher(
  env: Bindings,
  jobId: string,
  now?: Date,
): Promise<{ uploads: Upload[]; expires_at: string } | null> {
  const s3 = computeS3(env);
  if (!s3) return null;
  const uploads: Upload[] = [];
  let expires = "";
  for (const name of LAUNCHER_FILE_NAMES) {
    const signed = await presignPut(s3, "results", resultsLauncherKey(jobId, name), {
      expiresIn: COMPUTE_UPLOAD_SECONDS,
      ...(now === undefined ? {} : { now }),
    });
    uploads.push({ path: `launcher/${name}`, url: signed.url, headers: signed.headers });
    expires = expires === "" || signed.expires_at < expires ? signed.expires_at : expires;
  }
  return { uploads, expires_at: expires };
}

/** Refuse for a reason the submitter caused: record it, and still presign the launcher's four files. */
async function refuseAndRecord(
  env: Bindings,
  job: ComputeJobRow,
  code: "too_many_outputs" | "results_too_large" | "results_quota_exceeded",
): Promise<OutputsResult> {
  await env.DB.prepare(RECORD_REFUSAL_SQL)
    .bind(job.id, code, ...leaseBinds(job))
    .run();
  console.warn(`[compute-outputs] refused job=${job.id} code=${code}`);
  const launcher = await presignLauncher(env, job.id);
  return launcher === null
    ? refuse(code)
    : { ...refuse(code), uploads: launcher.uploads, expires_at: launcher.expires_at };
}

/**
 * The outputs route's decision for an authorised job and a parsed or unparsed body. `body` is the JSON
 * the launcher sent (any value: it is checked here), or `"too_large"` for a body over the derived cap.
 */
export async function handleOutputs(
  env: Bindings,
  job: ComputeJobRow,
  body: unknown,
): Promise<OutputsResult> {
  const bucket = env.COMPUTE_RESULTS;
  if (!bucket || !computeS3(env)) return refuse("compute_disabled");
  let policy: Awaited<ReturnType<typeof getPolicy>>["policy"];
  let maxFiles: number;
  let maxJobBytes: number;
  try {
    policy = (await getPolicy(env.DB)).policy;
    maxFiles = await resultMaxFilesFor(env, job, policy.resultLimits.maxFiles);
    maxJobBytes = jobByteBound(policy.resultLimits.maxJobBytes, await jobSignalBytes(env.DB, job));
  } catch {
    return refuse("compute_disabled");
  }
  // After `complete` no address is issued: a token holder could overwrite same-size objects.
  if (job.outputs_completed_at !== null) return refuse("bad_state");

  const recorded = resultRefusalOf(job.failure_detail);
  if (body === "too_large") return refuseAndRecord(env, job, recorded ?? "too_many_outputs");

  const parsed = OutputsRequestSchema.safeParse(body);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path ?? [];
    return refuse("invalid_spec", path.length > 0 ? path.join(".") : undefined);
  }
  const { outputs, launcher } = parsed.data;
  const seen = new Set<string>();
  for (const [i, o] of outputs.entries()) {
    if (seen.has(o.path)) return refuse("invalid_spec", `outputs.${i}.path`);
    seen.add(o.path);
    // A path the schema accepts can still be one no address can be signed for (the key is over 1,024
    // bytes of UTF-8 for a long multi-byte name, or the name holds a lone surrogate, which the stored
    // declaration and the key would each write differently). Found here, BEFORE the claim; found after
    // it, the route answered 500 and the replay 409 with the bytes claimed for nothing.
    if (
      !computeIsWellFormed(o.path) ||
      objectKeyProblem(jobOutputRef(job, null, o.path, isPrivate).key) !== null
    ) {
      return refuse("invalid_spec", `outputs.${i}.path`);
    }
  }

  // A refusal already recorded: a follow-up with no outputs is the launcher's way to upload its own
  // files and is accepted; a request that names outputs is refused again with the recorded word.
  if (recorded !== null && outputs.length > 0) return refuseAndRecord(env, job, recorded);

  if (outputs.length > maxFiles) {
    return refuseAndRecord(env, job, "too_many_outputs");
  }
  const sizes = [...outputs.map((o) => o.size), ...launcher.map((f) => f.size)];
  const total = sizes.reduce((sum, n) => sum + n, 0);
  if (
    sizes.some((n) => n > RESULT_MAX_FILE_BYTES) ||
    launcher.some((f) => f.size > launcherFileCap(f.name, maxFiles)) ||
    total > maxJobBytes
  ) {
    return refuseAndRecord(env, job, "results_too_large");
  }
  if (!Number.isSafeInteger(total)) return refuseAndRecord(env, job, "results_too_large");

  // Where the product goes: what an earlier request declared (a replay follows it, whatever the switch says
  // now), else decided once here (card D2 decision 1).
  const checksums = checksumOffered(parsed.data.launcher_version);
  const earlier = await readDeclaredText(bucket, job.id);
  let product: JobProduct | null;
  if (earlier !== null) {
    try {
      product = jobProductOf(JSON.parse(earlier));
    } catch {
      return refuse("bad_state");
    }
    // The 1 GiB rule and the signal rule hold on a replay too (decision 16; ADR 0176 decision 8): a direct product
    // with a file over 1 GiB or a `.bzx` was accepted only with signed checksums, so a replay that is not offered
    // them is refused rather than signed without them.
    if (
      product !== null &&
      !checksums &&
      outputs.some(
        (o) =>
          o.path.startsWith(RECIPE_PRODUCT_OUTPUT_PREFIX) &&
          (o.size > DIRECT_UNCHECKED_FILE_MAX_BYTES || isSignalFile(o.path)),
      )
    ) {
      return refuse("bad_state");
    }
  } else {
    product = await decideProduct(env, job, outputs, checksums);
  }
  // Every target key is checked BEFORE the claim (decision 2): one no address can be signed for is refused here.
  if (product !== null) {
    for (const [i, o] of outputs.entries()) {
      const ref = jobOutputRef(job, product, o.path, isPrivate);
      const problem =
        ref.store === "public" ? derivativeKeyProblem(ref.key) : objectKeyProblem(ref.key);
      if (problem !== null) return refuse("invalid_spec", `outputs.${i}.path`);
    }
  }

  // What the claim counts: the bytes the results bucket will hold, the launcher's four files and every output signed
  // into it. A direct product's files are in the store, not the results bucket, and are never claimed (ADR 0175,
  // amendment of 2026-12-10): a generation of signals is several times the platform's total.
  const claimedBytes =
    launcher.reduce((sum, f) => sum + f.size, 0) +
    outputs
      .filter((o) => jobOutputRef(job, product, o.path, isPrivate).store === "results")
      .reduce((sum, o) => sum + o.size, 0);

  // The claim: ONE conditional UPDATE, the sums read inside it.
  const claimed = await env.DB.prepare(CLAIM_RESULTS_BYTES_SQL)
    .bind(
      job.id,
      claimedBytes,
      recorded !== null ? 1 : 0,
      `-${policy.retention.resultsDays} days`,
      policy.resultLimits.maxStoredBytesPerPerson,
      policy.resultLimits.maxStoredBytesTotal,
      ...leaseBinds(job),
    )
    .run();
  const text = declaredText(job.id, outputs, launcher, product);
  if ((claimed.meta?.changes ?? 0) !== 1) {
    const now = await getJob(env.DB, job.id);
    if (!now || TERMINAL_COMPUTE_STATES.includes(now.state as never)) return refuse("bad_state");
    // A runner job whose lease is no longer the one this request proved belongs to another holder: this
    // request is stale. It records nothing (a refusal written here would land under the NEW lease and count
    // against the new holder's job) and presigns nothing.
    if (job.executor !== "tapis" && now.lease_id !== job.lease_id) return refuse("bad_state");
    if (now.results_bytes === null) return refuseAndRecord(env, now, "results_quota_exceeded");
    // Claimed already: a replay is the same declaration, and only that. A Worker from before ADR 0175's amendment of
    // 2026-12-10 claimed the whole declaration, a direct product included; a replay it outlived is the same request.
    const same =
      (now.results_bytes === claimedBytes || now.results_bytes === total) &&
      (await declaredMatches(bucket, job.id, text));
    if (!same) return refuse("bad_state");
  }

  // The declared file, written through the binding; an existing one must be this request's.
  const there = earlier ?? (await readDeclaredText(bucket, job.id));
  if (there === null) {
    await bucket.put(declaredKey(job.id), new TextEncoder().encode(text), {
      httpMetadata: { contentType: "application/json" },
    });
  } else if (there !== text) {
    return refuse("bad_state");
  }

  const s3 = computeS3(env);
  if (!s3) return refuse("compute_disabled");
  // Every address of this answer is signed as of one moment, whole seconds, so its expiry is known first.
  const signedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const publicOptions = product === null ? null : publicStoreOptions(env);
  if (product !== null) {
    // The stamp is raised to the addresses' expiry BEFORE any is signed (card D2 decision 3): the store keys a
    // direct job only once no address it was handed can still write.
    if (publicOptions === null || !env.COMPUTE_RECORDS) return refuse("compute_disabled");
    const until = toSqlDatetime(signedAt.getTime() + COMPUTE_UPLOAD_SECONDS * 1000);
    const raised = await env.DB.prepare(RAISE_PRODUCT_SIGNED_SQL).bind(job.id, until).run();
    if ((raised.meta?.changes ?? 0) < 1) return refuse("bad_state");
  }
  const uploads: Upload[] = [];
  let expires = "";
  for (const o of outputs) {
    const ref = jobOutputRef(job, product, o.path, isPrivate);
    // A product address also signs the declared length, so a body of another length is refused by the store.
    const sign = { expiresIn: COMPUTE_UPLOAD_SECONDS, now: signedAt };
    const length = { contentLength: o.size };
    // The signed checksum is the store's (ADR 0175 decision 3): an address into the results bucket never names one,
    // so a job whose product is copied uploads exactly as it did before launchers could send it.
    const digest = checksums ? { sha256Hex: o.sha256 } : {};
    let signed: Presigned;
    if (ref.store === "results") {
      signed = await presignPut(s3, "results", resultsKeyOf(ref), sign);
    } else if (ref.store === "records") {
      signed = await presignRecordsPut(s3, ref.key, { ...sign, ...digest, ...length });
    } else if (ref.store === "public" && publicOptions !== null) {
      signed = await presignDerivativePut(publicOptions, ref.key, {
        ...sign,
        ...digest,
        ...length,
      });
    } else {
      return refuse("compute_disabled");
    }
    uploads.push({ path: `outputs/${o.path}`, url: signed.url, headers: signed.headers });
    expires = expires === "" || signed.expires_at < expires ? signed.expires_at : expires;
  }
  const own = await presignLauncher(env, job.id, signedAt);
  if (own === null) return refuse("compute_disabled");
  uploads.push(...own.uploads);
  if (expires === "" || own.expires_at < expires) expires = own.expires_at;
  return { ok: true, status: 200, uploads, expires_at: expires };
}

async function readDeclaredText(bucket: R2Bucket, jobId: string): Promise<string | null> {
  const object = await bucket.get(declaredKey(jobId));
  return object ? await object.text() : null;
}

async function declaredMatches(bucket: R2Bucket, jobId: string, text: string): Promise<boolean> {
  const there = await readDeclaredText(bucket, jobId);
  return there === null || there === text;
}

export type CompleteResult =
  | { ok: true; status: 200; replayed: boolean }
  | { ok: false; status: number; code: "results_incomplete" | "bad_state" | "compute_disabled" };

/**
 * The launcher says its upload is done. Every declared object (the outputs and the four launcher files)
 * must be in the bucket with the exact declared size, else 409 `results_incomplete`, which is retryable
 * (the launcher uploads what is missing and asks again). It sets `outputs_completed_at` once; a second
 * call, on a 409 the launcher saw or an answer it lost, answers the same 200 and writes nothing.
 */
export async function handleComplete(env: Bindings, job: ComputeJobRow): Promise<CompleteResult> {
  const bucket = env.COMPUTE_RESULTS;
  if (!bucket)
    return { ok: false, status: COMPUTE_REFUSAL_STATUS.compute_disabled, code: "compute_disabled" };
  if (job.outputs_completed_at !== null) return { ok: true, status: 200, replayed: true };
  const declared = await readDeclared(bucket, job.id);
  if (declared.kind !== "ok") {
    return { ok: false, status: COMPUTE_REFUSAL_STATUS.bad_state, code: "bad_state" };
  }
  if ((await firstIncomplete(bucket, declared.value, env)) !== null) {
    return {
      ok: false,
      status: COMPUTE_REFUSAL_STATUS.results_incomplete,
      code: "results_incomplete",
    };
  }
  const wrote = await env.DB.prepare(COMPLETE_OUTPUTS_SQL)
    .bind(job.id, ...leaseBinds(job))
    .run();
  if ((wrote.meta?.changes ?? 0) === 1) return { ok: true, status: 200, replayed: false };
  const now = await getJob(env.DB, job.id);
  if (now?.outputs_completed_at != null) return { ok: true, status: 200, replayed: true };
  return { ok: false, status: COMPUTE_REFUSAL_STATUS.bad_state, code: "bad_state" };
}

/**
 * The body cap of the outputs route for a job: derived from the `maxFiles` it is held to (the owner's policy,
 * or its pipeline recipe's own, `resultMaxFilesFor`), never under 1 MiB.
 */
export async function outputsBodyCap(
  env: Bindings,
  job: { id: string; source: string },
): Promise<number> {
  const { policy } = await getPolicy(env.DB);
  return outputsBodyLimitBytes(await resultMaxFilesFor(env, job, policy.resultLimits.maxFiles));
}
