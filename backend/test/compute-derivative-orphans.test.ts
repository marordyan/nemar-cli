/**
 * The orphan sweep (plan derivative-store-direct, card D4; ADR 0175 decision 6): a direct job's product that never
 * becomes a stored derivative (an unkeyable product, a second job of a key, a row failed `upload_mismatch`, a failed
 * job's partial upload) is deleted from the public S3 bucket, every version and delete marker, and from the records
 * bucket, 7 days after its job ended, once its fate was decided; a finished product that no sync has examined is
 * never deleted, only counted (`orphans_undecided`) and warned about once.
 *
 * Real stores and real routes, no mocks: the outputs and complete calls go through the REAL compute router (the
 * launcher's job token and the runner's lease), every sync through the REAL admin route, the daily pass through its
 * REAL entry point, over a real migrated database (bun:sqlite behind `realD1`), Miniflare's R2 through the Worker's
 * own bindings, and the one S3 stand-in (`helpers/compute-s3-standin.ts`) over the records, results and derivatives
 * buckets AND the public bucket (`nemar-dev`, versioned as `nemar` is). The test plays the launcher (it PUTs to the
 * addresses it is handed) and a container's end and the passing of days (the job's state and `ended_at` set with
 * SQL the table accepts, as `compute-product-direct.test.ts` does); NEMAR's own logic is never stood in for.
 *
 * Every case that names a MUTATION is held by that line: remove it and the case fails.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { AwsClient } from "aws4fetch";
import { Miniflare } from "miniflare";
import { findRecipe, recipeRequiredOutputs } from "../../shared/compute-recipes";
import { DerivativeSyncResponseSchema } from "../../shared/contract/compute-admin";
import { COMPUTE_JOB_TOKEN_HEADER } from "../../shared/contract/compute-launch";
import { RUNNER_LEASE_HEADER } from "../../shared/contract/compute-runner";
import { inputDigestV2 } from "../../shared/contract/derivatives";
import {
  D1_QUERIES_PER_INVOCATION,
  SUBREQUESTS_PER_INVOCATION,
} from "../src/lib/invocation-budget";
import {
  DERIVATIVE_MAX_OBJECTS,
  DERIVATIVE_ROWS_PER_CLEANUP,
  DERIVATIVE_STAMPS_PER_CALL,
  DIRECT_KEYING_MARGIN_MINUTES,
  ORPHAN_BATCHES_PER_FOLDER,
  ORPHAN_DAYS,
  ORPHAN_FAILED_AUDIT_ACTION,
  ORPHAN_FOLDERS_PER_PASS,
  ORPHAN_FOLDERS_PER_STAMP,
  ORPHAN_LEASE_HEADROOM_SECONDS,
  ORPHAN_STILL_DELETABLE_SQL,
  ORPHAN_SWEEP_BUDGET_MS,
  PURGE_BACKFILL_SQL,
  PURGE_BUDGET_MS,
  PURGE_CANDIDATES_SQL,
  PURGE_DATASETS_PER_PASS,
  PURGE_DONE_AUDIT_ACTION,
  PURGE_OWED_AUDIT_ACTION,
  PURGE_OWE_SQL,
  PURGE_PREFLIGHT_AUDIT_ACTION,
  PURGE_PREFLIGHT_SQL,
  PURGE_STEPS_PER_DATASET,
  PURGE_STILL_OWED_SQL,
  derivativeTickWorstCase,
  derivativeTickWorstCaseD1,
  derivativesLogLine,
  getDerivativeView,
  orphanWorstCase,
  orphanWorstCaseD1,
  purgeWorstCase,
  purgeWorstCaseD1,
  runComputeDerivativesCron,
  runComputeDerivativesTickCron,
  syncDerivatives,
} from "../src/services/compute-derivatives";
import {
  HOLD_TUPLE_SQL,
  dispatchPipelineJob,
  syncPipelineStamps,
} from "../src/services/compute-pipeline";
import { declaredKey } from "../src/services/compute-product-location";
import { signComputeToken } from "../src/services/compute-tokens";
import { PUBLISHED_DERIVATIVES_SQL, deleteDatasetCascade } from "../src/services/deletion";
import { DERIVATIVE_REQUEST_TIMEOUT_MS } from "../src/services/s3";
import type { Bindings } from "../src/types/bindings";
import { COMPUTE_KEYS, makeComputeApp, seedComputeUsers } from "./helpers/compute-app";
import { COMPUTE_RESET_BUDGET_MS, HARNESS_BUCKETS } from "./helpers/compute-harness";
import {
  CALLBACK_SECRET,
  type LifecycleFixture,
  startLifecycleFixture,
} from "./helpers/compute-lifecycle-fixture";
import {
  FLOOR_TUPLE,
  GRANDFATHERED_FLOOR_VERSION,
  floorTable,
  fundPipelines,
  pinGrandfatheredFloor,
  recipeRecord,
  seedEegDataset,
  seedPipelinesAccount,
} from "./helpers/compute-pipeline-fixture";
import { makeRoutesApp } from "./helpers/compute-routes-app";
import { type ComputeS3Standin, startComputeS3Standin } from "./helpers/compute-s3-standin";
import { seedUser } from "./helpers/compute-seed";
import { wrapD1 } from "./helpers/d1";
import {
  type GithubCompareStandin,
  startGithubCompareStandin,
} from "./helpers/github-compare-standin";
import { logged } from "./helpers/logs";
import { keepMiniflareForFile, startMiniflare } from "./helpers/miniflare-lifecycle";
import { retryInfrastructure } from "./helpers/neurobagel-harness";
import { sizedServingIndex } from "./helpers/serving-index-fixture";

// --- The world -------------------------------------------------------------------------------------------------

const PUBLIC_BUCKET = "nemar-dev";
const DERIVATIVES_BUCKET = "nemar-compute-derivatives";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const READER = "eegprep-lean@0.3.1+89abcdef0123456789abcdef0123456789abcdef";
const STORES = ["sub-01/eeg/sub-01_task-rest_eeg.edf", "sub-02/eeg/sub-02_task-rest_eeg.edf"];
const CONTENT = "ab".repeat(32);
const LOCATIONS = "cd".repeat(32);
const ADMIN = { kind: "admin", userId: 1 } as const;
const LEASE = "0123456789abcdef0123456789abcdef";
const FLOOR = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
const WANTED = recipeRequiredOutputs(FLOOR);
const RUNNER_FILE = "product/desc-nemarfloor_runner.json";
/** A floor version a case lists as `checked` (the global `NEMAR_SEPARATED_RECIPES`): its runner file goes to records. */
const CHECKED_VERSION = "1.0.0-test-checked";

let fx: LifecycleFixture;
let standin: ComputeS3Standin;
let github: GithubCompareStandin;
const admin = makeComputeApp();
const routes = makeRoutesApp();
const seams = globalThis as {
  NEMAR_GITHUB_API_URL?: string;
  NEMAR_ZARR_INDEX_BASE?: string;
  NEMAR_COMPUTE_S3_URL?: string;
  NEMAR_SEPARATED_RECIPES?: unknown;
  /** The clock the sweep reads for its working budget (`orphanSweepNow`). */
  NEMAR_ORPHAN_SWEEP_CLOCK?: unknown;
  /** A shorter bound on each request into a derivative folder (`derivativeRequestSignal`). */
  NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS?: unknown;
  /** Fewer entries a page of a dataset's derivative prefix (`derivativePageKeys`, card D8). */
  NEMAR_DERIVATIVE_PAGE_KEYS?: unknown;
};
const previous = {
  github: seams.NEMAR_GITHUB_API_URL,
  index: seams.NEMAR_ZARR_INDEX_BASE,
  s3: seams.NEMAR_COMPUTE_S3_URL,
};

const host = keepMiniflareForFile({
  start: () =>
    retryInfrastructure("miniflare", () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response('ok') } }",
            compatibilityDate: "2024-12-01",
            r2Buckets: ["COMPUTE_DERIVATIVES", "PUBLIC"],
          }),
        async (mf) => {
          const derivatives = (await mf.getR2Bucket("COMPUTE_DERIVATIVES")) as unknown as R2Bucket;
          const pub = (await mf.getR2Bucket("PUBLIC")) as unknown as R2Bucket;
          await derivatives.list({ limit: 1 });
          await pub.list({ limit: 1 });
          return { derivatives, pub };
        },
      ),
    ),
  probe: ({ derivatives }) => derivatives.list({ limit: 1 }),
});

/** What the S3 stand-in serves, refreshed before each test. */
const served: Record<string, R2Bucket> = {};
const pub = (): R2Bucket => host.current.pub;
const derivatives = (): R2Bucket => host.current.derivatives;

function useLiveBuckets(): void {
  served[HARNESS_BUCKETS.records] = fx.harness.records;
  served[HARNESS_BUCKETS.results] = fx.harness.results;
  served[DERIVATIVES_BUCKET] = derivatives();
  served[PUBLIC_BUCKET] = pub();
}

async function emptyBucket(bucket: R2Bucket): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ cursor });
    const keys = listed.objects.map((o) => o.key);
    if (keys.length > 0) await bucket.delete(keys);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

beforeAll(async () => {
  fx = await startLifecycleFixture();
  github = startGithubCompareStandin();
  seams.NEMAR_GITHUB_API_URL = github.url;
  seams.NEMAR_ZARR_INDEX_BASE = github.indexBase;
  useLiveBuckets();
  standin = startComputeS3Standin({
    accessKeyId: fx.harness.standin.accessKeyId,
    secretAccessKey: fx.harness.standin.secretAccessKey,
    buckets: served,
    versioned: [PUBLIC_BUCKET],
  });
  seams.NEMAR_COMPUTE_S3_URL = standin.url;
}, 120_000);

beforeEach(async () => {
  github.reset();
  await fx.reset();
  useLiveBuckets();
  await emptyBucket(derivatives());
  await emptyBucket(pub());
  await emptyBucket(fx.harness.records);
  standin.log.length = 0;
  standin.clearFailures();
  standin.resetVersions();
  seams.NEMAR_SEPARATED_RECIPES = undefined;
  seams.NEMAR_ORPHAN_SWEEP_CLOCK = undefined;
  seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
  seams.NEMAR_DERIVATIVE_PAGE_KEYS = undefined;
  await seedComputeUsers(fx.harness.db);
}, COMPUTE_RESET_BUDGET_MS);

afterAll(async () => {
  github?.stop();
  seams.NEMAR_GITHUB_API_URL = previous.github;
  seams.NEMAR_ZARR_INDEX_BASE = previous.index;
  seams.NEMAR_COMPUTE_S3_URL = previous.s3;
  seams.NEMAR_SEPARATED_RECIPES = undefined;
  seams.NEMAR_ORPHAN_SWEEP_CLOCK = undefined;
  seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
  seams.NEMAR_DERIVATIVE_PAGE_KEYS = undefined;
  standin?.stop();
  await fx?.dispose();
}, 30_000);

/** Development, the store bound, the public bucket configured through its test endpoint, the switch on. */
const envOf = (over: Partial<Bindings> = {}): Bindings =>
  fx.env({
    ENVIRONMENT: "development",
    COMPUTE_RUNNERS_ENABLED: "1",
    COMPUTE_DERIVATIVES: derivatives(),
    COMPUTE_DERIVATIVES_BUCKET_NAME: DERIVATIVES_BUCKET,
    S3_BUCKET: PUBLIC_BUCKET,
    AWS_REGION: "auto",
    AWS_ACCESS_KEY_ID: standin.accessKeyId,
    AWS_SECRET_ACCESS_KEY: standin.secretAccessKey,
    S3_ENDPOINT_URL: `${standin.url}/${PUBLIC_BUCKET}`,
    COMPUTE_PRODUCT_DIRECT: "1",
    ...over,
  });

const enc = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

let seq = 0;
const freshId = () => `nm${String(42_000 + ++seq).padStart(6, "0")}`;

const sql = async (env: Bindings, text: string, ...binds: unknown[]) =>
  env.DB.prepare(text)
    .bind(...binds)
    .run();

/** A public EEG dataset whose Zarr copy is ready. */
async function dataset(env: Bindings, id = freshId()): Promise<string> {
  await seedEegDataset(env, id, { owner: await seedUser(env.DB, {}) });
  github.tag(id, "v1.0.0", COMMIT);
  github.index(id, sizedServingIndex(COMMIT));
  await sql(
    env,
    `UPDATE datasets SET zarr_source_commit = ?1, zarr_status = 'ready', zarr_store_count = 3,
            license_tier = 'attribution', license = 'CC-BY-4.0', authors = 'Ada Lovelace; Alan Turing'
      WHERE dataset_id = ?2`,
    COMMIT,
    id,
  );
  return id;
}

/** A dispatched runner job of `nemar-floor`, as a runner holds it after its claim. */
interface Job {
  env: Bindings;
  id: string;
  jobId: string;
  stampId: number;
  version: string;
  recipeVersion: string;
  token: string;
}

async function dispatchJob(
  env: Bindings,
  o: { id?: string; rerun?: boolean; recipeVersion?: string } = {},
): Promise<Job> {
  await seedPipelinesAccount(env, { reuse: true });
  await fundPipelines(env);
  const id = o.id ?? (await dataset(env));
  const r = await dispatchPipelineJob(env, {
    recipe: "nemar-floor",
    datasetId: id,
    actor: ADMIN,
    executor: "runner",
    rerun: o.rerun === true,
  });
  if (!r.ok) throw new Error(`not dispatched: ${r.code}`);
  const nonce = crypto.randomUUID();
  await sql(
    env,
    "UPDATE compute_jobs SET lease_id = ?1, webhook_nonce = ?2 WHERE id = ?3",
    LEASE,
    nonce,
    r.jobId,
  );
  const token = await signComputeToken("job", { jobId: r.jobId, nonce }, CALLBACK_SECRET);
  // The world's stamps name the grandfathered floor version, or a case's own (a separated one through the
  // `NEMAR_SEPARATED_RECIPES` seam), never the registry's current version (card B6).
  const recipeVersion = o.recipeVersion ?? GRANDFATHERED_FLOOR_VERSION;
  await pinGrandfatheredFloor(env.DB, r.stampId, {
    version: recipeVersion,
    rerun: o.rerun === true,
  });
  return { env, id, jobId: r.jobId, stampId: r.stampId, version: r.version, recipeVersion, token };
}

interface ProductOptions {
  recipeVersion?: string;
  /** The runner file's text, for a checked version (it goes to the records bucket). */
  runnerFile?: string;
  /** Recordings of the table: `[path, status, code]`; every store succeeded by default. */
  table?: Array<[string, string, string | null]>;
  /** More members of the record's `nemar` block (a runner fact, say). */
  nemar?: Record<string, unknown>;
}

/** The job's outputs, every path as the launcher declares it (`product/...`), with their bytes. */
async function productOf(job: Job, o: ProductOptions = {}): Promise<Map<string, Uint8Array>> {
  const rows = STORES.map((path) => ({
    path,
    group: "eeg",
    content_sha256: CONTENT,
    locations: LOCATIONS,
  }));
  const record = recipeRecord({
    recipe: { id: "nemar-floor", version: job.recipeVersion },
    dataset: { id: job.id, version: job.version, source_commit: COMMIT },
    reader: READER,
    process: { build: "nemar-process-test", image_tag: "test" },
    input: {
      kind: "zarr",
      zarr_engine_version: "0.4.2",
      input_digest: await inputDigestV2(rows as never),
      stores: STORES,
      stores_content: rows,
      stores_unread: [],
    },
    ...(o.nemar ?? {}),
  });
  const files = new Map<string, Uint8Array>();
  files.set(WANTED.record, enc(record));
  const table = o.table ?? STORES.map((p) => [p, "succeeded", null] as [string, string, null]);
  files.set(
    WANTED.table,
    enc(
      floorTable(
        table.map(([p, status, code]) => [p, status, code, code === null ? null : "load"]),
      ),
    ),
  );
  files.set("product/sub-01_qc.json", enc(JSON.stringify({ n: 1, id: job.id })));
  files.set("product/sub-02_qc.json", enc(JSON.stringify({ n: 2, id: job.id })));
  files.set("product/sub-01_signal.bin", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  if (o.runnerFile !== undefined) files.set(RUNNER_FILE, enc(o.runnerFile));
  return files;
}

/** The launcher's own four files for these outputs. */
function launcherOf(job: Job, files: Map<string, Uint8Array>): Map<string, Uint8Array> {
  const manifest = {
    job_id: job.jobId,
    files: [...files].map(([path, bytes]) => ({ path, size: bytes.length, sha256: sha(bytes) })),
  };
  return new Map([
    ["result.json", enc(JSON.stringify({ job_id: job.jobId, failure_code: null, exit_number: 0 }))],
    ["provenance.json", enc(JSON.stringify({ job_id: job.jobId }))],
    ["manifest.json", enc(JSON.stringify(manifest))],
    ["launcher.log", enc("launcher log line\n")],
  ]);
}

interface Upload {
  path: string;
  url: string;
  headers?: Record<string, string>;
}

const jobHeaders = (job: Job) => ({
  "Content-Type": "application/json",
  [COMPUTE_JOB_TOKEN_HEADER]: job.token,
  [RUNNER_LEASE_HEADER]: LEASE,
});

/** The launcher's outputs call, through the real compute router: the addresses it is handed. */
async function outputs(job: Job, files: Map<string, Uint8Array>): Promise<Upload[]> {
  const launcher = launcherOf(job, files);
  const res = await routes(
    new Request(`http://api.test/compute/jobs/${job.jobId}/outputs`, {
      method: "POST",
      headers: jobHeaders(job),
      body: JSON.stringify({
        outputs: [...files].map(([path, bytes]) => ({
          path,
          size: bytes.length,
          sha256: sha(bytes),
        })),
        launcher: [...launcher].map(([name, bytes]) => ({ name, size: bytes.length })),
      }),
    }),
    job.env,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { uploads: Upload[] }).uploads;
}

/** PUT the files `which` names to their addresses, with exactly the headers each address names. */
async function upload(
  job: Job,
  files: Map<string, Uint8Array>,
  uploads: Upload[],
  o: {
    which?: (path: string) => boolean;
    body?: (path: string, bytes: Uint8Array) => Uint8Array;
  } = {},
): Promise<void> {
  const launcher = launcherOf(job, files);
  for (const u of uploads) {
    if (o.which !== undefined && !o.which(u.path)) continue;
    const bytes = u.path.startsWith("outputs/")
      ? (files.get(u.path.slice("outputs/".length)) as Uint8Array)
      : (launcher.get(u.path.slice("launcher/".length)) as Uint8Array);
    const res = await fetch(u.url, {
      method: "PUT",
      headers: u.headers ?? {},
      body: o.body === undefined ? bytes : o.body(u.path, bytes),
    });
    await res.text();
    expect(res.status).toBe(200);
  }
}

async function complete(job: Job): Promise<void> {
  const res = await routes(
    new Request(`http://api.test/compute/jobs/${job.jobId}/outputs/complete`, {
      method: "POST",
      headers: jobHeaders(job),
    }),
    job.env,
  );
  await res.text();
  expect(res.status).toBe(200);
}

/** Rewind the stamp's addresses past the keying margin: the hour and the 15 minutes have passed. */
const addressesExpired = (job: Job) =>
  sql(
    job.env,
    `UPDATE compute_pipeline_stamps SET product_signed_until = datetime('now', '-${
      DIRECT_KEYING_MARGIN_MINUTES + 1
    } minutes') WHERE id = ?1`,
    job.stampId,
  );

/** A job declared, uploaded, completed and finished (its stamp synced by the real stamp sync), addresses expired. */
async function runJob(
  env: Bindings,
  o: ProductOptions & {
    id?: string;
    rerun?: boolean;
    body?: (path: string, bytes: Uint8Array) => Uint8Array;
  } = {},
): Promise<{ job: Job; files: Map<string, Uint8Array> }> {
  const job = await dispatchJob(env, o);
  const files = await productOf(job, o);
  await upload(job, files, await outputs(job, files), { body: o.body });
  await complete(job);
  await sql(
    env,
    "UPDATE compute_jobs SET state = 'finished', ended_at = datetime('now'), results_verified_at = datetime('now') WHERE id = ?1",
    job.jobId,
  );
  const stamps = await syncPipelineStamps(env);
  if (stamps.succeeded !== 1)
    throw new Error(`the stamp did not succeed: ${JSON.stringify(stamps)}`);
  await addressesExpired(job);
  return { job, files };
}

/** The passing of days: the job ended `days` days ago (a terminal job's own column, as its end wrote it). */
const endedDaysAgo = (job: Job, days: number) =>
  sql(
    job.env,
    `UPDATE compute_jobs SET ended_at = datetime('now', '-${days} days') WHERE id = ?1`,
    job.jobId,
  );

type Counts = { status: number } & Record<string, unknown>;

/** A sync through the real admin route; its answer parses as the contract's. */
async function sync(env: Bindings, body: Record<string, unknown> = {}): Promise<Counts> {
  const res = await admin(
    new Request("http://api.test/admin/compute/derivatives/sync", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${COMPUTE_KEYS.admin}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env,
  );
  const json = (await res.json()) as Record<string, unknown>;
  if (res.status === 200) expect(DerivativeSyncResponseSchema.safeParse(json).success).toBe(true);
  return { status: res.status, ...json };
}

/** The sweep's counts in the answer's order: deleted, waiting, overdue, undecided. */
const orphans = (r: Counts) => [
  r.orphans_deleted,
  r.orphans_waiting,
  r.orphans_overdue,
  r.orphans_undecided,
];

const folderOf = (job: Job) =>
  `nemar-floor_${job.recipeVersion}_v${job.version.replace(/^v/, "")}_zarr_${job.jobId}`;
const publicPrefix = (job: Job) => `${job.id}/nemar-derivatives/${folderOf(job)}/`;
const recordsPrefix = (job: Job) => `derivative-records/${job.id}/${folderOf(job)}/`;

async function keysOf(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    out.push(...listed.objects.map((o) => o.key));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return out.sort();
}

/** Every version and delete marker the public bucket holds under a job's folder. */
const versionsOf = (job: Job) => standin.versionsOf(PUBLIC_BUCKET, publicPrefix(job));

const sweptAt = async (job: Job): Promise<string | null> =>
  (
    (await job.env.DB.prepare("SELECT product_swept_at FROM compute_pipeline_stamps WHERE id = ?1")
      .bind(job.stampId)
      .first<{ product_swept_at: string | null }>()) as { product_swept_at: string | null }
  ).product_swept_at;

const skipOf = async (job: Job): Promise<string | null> =>
  (
    (await job.env.DB.prepare("SELECT derivative_skip FROM compute_pipeline_stamps WHERE id = ?1")
      .bind(job.stampId)
      .first<{ derivative_skip: string | null }>()) as { derivative_skip: string | null }
  ).derivative_skip;

const rowOf = (job: Job) =>
  job.env.DB.prepare(
    "SELECT key, state, failure, copied, location FROM compute_derivatives WHERE stamp_id = ?1",
  )
    .bind(job.stampId)
    .first<{
      key: string;
      state: string;
      failure: string | null;
      copied: number;
      location: string | null;
    }>();

/** A client that writes as S3 clients do: a retried upload's earlier body, and a delete marker. */
const s3 = () =>
  new AwsClient({
    accessKeyId: standin.accessKeyId,
    secretAccessKey: standin.secretAccessKey,
    service: "s3",
    region: "auto",
  });

async function putVersioned(job: Job, path: string, body: string): Promise<void> {
  const res = await s3().fetch(`${standin.url}/${PUBLIC_BUCKET}/${publicPrefix(job)}${path}`, {
    method: "PUT",
    body,
  });
  await res.text();
  expect(res.status).toBe(200);
}

/** An unkeyable job of a checked version: a recording ended `out_of_memory`, and a runner file in records. */
async function unkeyableJob(env: Bindings): Promise<Job> {
  seams.NEMAR_SEPARATED_RECIPES = [{ recipe: "nemar-floor", recipe_version: CHECKED_VERSION }];
  const { job } = await runJob(env, {
    recipeVersion: CHECKED_VERSION,
    runnerFile: JSON.stringify({ host_cores: 8 }),
    table: [
      [STORES[0] as string, "succeeded", null],
      [STORES[1] as string, "failed", "out_of_memory"],
    ],
  });
  return job;
}

/** A job whose row fails `upload_mismatch`: one file's bytes differ from the digest it declared. */
async function mismatchedJob(env: Bindings, id?: string): Promise<Job> {
  const flip = (path: string, bytes: Uint8Array) =>
    path === "outputs/product/sub-01_signal.bin" ? Uint8Array.from(bytes).reverse() : bytes;
  const { job } = await runJob(env, { id, body: flip });
  return job;
}

/** A checked job with a runner file in the records bucket whose row fails `upload_mismatch`: a flipped file. */
async function mismatchedCheckedJob(env: Bindings): Promise<Job> {
  seams.NEMAR_SEPARATED_RECIPES = [{ recipe: "nemar-floor", recipe_version: CHECKED_VERSION }];
  const flip = (path: string, bytes: Uint8Array) =>
    path === "outputs/product/sub-01_signal.bin" ? Uint8Array.from(bytes).reverse() : bytes;
  const { job } = await runJob(env, {
    recipeVersion: CHECKED_VERSION,
    runnerFile: JSON.stringify({ host_cores: 8 }),
    body: flip,
  });
  return job;
}

// --- The cases, in the card's order ------------------------------------------------------------------------------

describe("a decided orphan is swept 7 days after its job ended (card D4)", () => {
  test("an unkeyable direct job ended 8 days ago: every S3 version and delete marker and its records are deleted and the stamp is marked; the same ended 6 days ago is untouched and waits", async () => {
    const env = envOf();
    const old = await unkeyableJob(env);
    const young = await unkeyableJob(env);
    const keyed = await sync(env);
    expect(keyed.derivative_unkeyable).toEqual({ transient_failure: 2 });
    expect([await skipOf(old), await skipOf(young)]).toEqual([
      "transient_failure",
      "transient_failure",
    ]);
    // Both are decided, neither is 7 days old: both wait.
    expect(orphans(keyed)).toEqual([0, 2, 0, 0]);
    // A retried upload's earlier body and a delete marker under the old folder, as S3 clients leave them.
    await putVersioned(old, "sub-01_qc.json", "{}");
    await putVersioned(old, "stray.json", "{}");
    expect(
      (
        await s3().fetch(`${standin.url}/${PUBLIC_BUCKET}/${publicPrefix(old)}stray.json`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(versionsOf(old).some((v) => v.deleteMarker)).toBe(true);
    expect(versionsOf(old).some((v) => !v.isLatest && !v.deleteMarker)).toBe(true);
    expect(await keysOf(fx.harness.records, recordsPrefix(old))).toHaveLength(1);
    await endedDaysAgo(old, ORPHAN_DAYS + 1);
    await endedDaysAgo(young, ORPHAN_DAYS - 1);
    const youngKeys = await keysOf(pub(), publicPrefix(young));
    const youngVersions = versionsOf(young);
    expect(youngKeys.length).toBeGreaterThan(0);
    standin.log.length = 0;

    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 1, 1, 0, 0]);
    expect(versionsOf(old)).toEqual([]);
    expect(await keysOf(pub(), publicPrefix(old))).toEqual([]);
    expect(await keysOf(fx.harness.records, recordsPrefix(old))).toEqual([]);
    expect(await sweptAt(old)).not.toBeNull();
    // Deleted by version id, every one: no plain delete, which would leave a delete marker.
    expect(standin.log.some((q) => q.op === "DeleteObject")).toBe(false);
    expect(
      standin.log.filter((q) => q.op === "DeleteObjects" && q.bucket === PUBLIC_BUCKET),
    ).toHaveLength(1);

    expect(await keysOf(pub(), publicPrefix(young))).toEqual(youngKeys);
    expect(versionsOf(young)).toEqual(youngVersions);
    expect(await keysOf(fx.harness.records, recordsPrefix(young))).toHaveLength(1);
    expect(await sweptAt(young)).toBeNull();

    // Swept once: a later pass reads nothing of it again.
    standin.log.length = 0;
    const again = await sync(env);
    expect(orphans(again)).toEqual([0, 1, 0, 0]);
    expect(standin.log.filter((q) => q.key === null && q.op === "ListObjectVersions")).toEqual([]);
  }, 60_000);

  test("a duplicate-key job's folder is deleted after 7 days, and the stored row of that key keeps every object", async () => {
    const env = envOf();
    const first = await runJob(env);
    expect((await sync(env)).stored).toBe(1);
    const second = await runJob(env, { id: first.job.id, rerun: true });
    const decided = await sync(env);
    expect([decided.duplicate, decided.created]).toEqual([1, 0]);
    expect(await skipOf(second.job)).toBe("duplicate_key");
    const keptKeys = await keysOf(pub(), publicPrefix(first.job));
    const keptVersions = versionsOf(first.job);
    expect(keptKeys).toContain(`${publicPrefix(first.job)}derivative.json`);
    expect(await keysOf(pub(), publicPrefix(second.job))).toHaveLength(second.files.size);
    await endedDaysAgo(first.job, ORPHAN_DAYS + 30);
    await endedDaysAgo(second.job, ORPHAN_DAYS + 1);

    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 1, 0, 0, 0]);
    expect(versionsOf(second.job)).toEqual([]);
    expect(await sweptAt(second.job)).not.toBeNull();
    expect(await keysOf(pub(), publicPrefix(first.job))).toEqual(keptKeys);
    expect(versionsOf(first.job)).toEqual(keptVersions);
    expect((await rowOf(first.job))?.state).toBe("stored");
    expect(await sweptAt(first.job)).toBeNull();
  }, 60_000);

  test("a failed upload_mismatch row's folder is deleted after 7 days; the row is not the cleanup's (copied 0)", async () => {
    const env = envOf();
    const job = await mismatchedJob(env);
    const failed = await sync(env);
    expect(failed.failed).toBe(1);
    expect(await rowOf(job)).toMatchObject({
      state: "failed",
      failure: "upload_mismatch",
      copied: 0,
    });
    expect(orphans(failed)).toEqual([0, 1, 0, 0]);
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 1, 0, 0, 0]);
    expect(versionsOf(job)).toEqual([]);
    expect(await sweptAt(job)).not.toBeNull();
    // The row stays as it was: the sweep marks the stamp, never the row.
    expect(await rowOf(job)).toMatchObject({
      state: "failed",
      failure: "upload_mismatch",
      copied: 0,
    });
  }, 60_000);

  test("a failed job's partial upload is deleted after 7 days", async () => {
    const env = envOf();
    const job = await dispatchJob(env);
    const files = await productOf(job);
    const uploads = await outputs(job, files);
    // The container died after two of its product files.
    let left = 2;
    await upload(job, files, uploads, {
      which: (path) => path.startsWith("outputs/product/") && left-- > 0,
    });
    expect(await keysOf(pub(), publicPrefix(job))).toHaveLength(2);
    await sql(
      env,
      "UPDATE compute_jobs SET state = 'failed', failure_code = 'container_failed', ended_at = datetime('now') WHERE id = ?1",
      job.jobId,
    );
    await syncPipelineStamps(env);
    await addressesExpired(job);
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 1, 0, 0, 0]);
    expect(versionsOf(job)).toEqual([]);
    expect(await sweptAt(job)).not.toBeNull();
  }, 60_000);
});

describe("an undecided product is never deleted (card D4)", () => {
  test("a finished job with a succeeded stamp, no row and no skip, ended 60 days ago: untouched, counted orphans_undecided, one warning line (MUTATION: drop the decided rule)", async () => {
    const env = envOf();
    const { job, files } = await runJob(env);
    await endedDaysAgo(job, 60);
    // A sync keyed to another dataset leaves this stamp unexamined; the sweep is global, as expiry is.
    const other = await dataset(env);
    const lines = await logged(async () => {
      const r = await sync(env, { datasets: [other] });
      expect([r.examined, r.errored, ...orphans(r)]).toEqual([0, 0, 0, 0, 0, 1]);
    });
    expect(lines.filter((l) => l.includes("orphans_undecided"))).toEqual([
      "[compute-derivatives] orphans_undecided count=1",
    ]);
    expect(await keysOf(pub(), publicPrefix(job))).toHaveLength(files.size);
    expect(standin.log.some((q) => q.op === "DeleteObjects")).toBe(false);
    expect(await sweptAt(job)).toBeNull();
    expect(await skipOf(job)).toBeNull();
    expect(await rowOf(job)).toBeNull();
  }, 60_000);
});

describe("a folder a row names, or a relocation holds, is never touched (card D4)", () => {
  test("folders held by a copying and a stored row are never touched, whatever else says the job's fate is decided (MUTATION: drop the named-folder guard)", async () => {
    const env = envOf();
    const copying = await runJob(env);
    const stored = await runJob(env);
    // One object a pass: the first row stays copying (its listings take the pass), the second is stored after.
    await sync(env, { max_objects: 1, datasets: [copying.job.id] });
    expect((await rowOf(copying.job))?.state).toBe("copying");
    for (let pass = 0; pass < 4 && (await rowOf(stored.job))?.state !== "stored"; pass++) {
      await sync(env, { datasets: [stored.job.id] });
    }
    expect((await rowOf(stored.job))?.state).toBe("stored");
    // Each stamp also reads as decided (a skip written beside its row), and both jobs ended long ago: only the
    // rows' names keep the folders.
    for (const { job } of [copying, stored]) {
      await sql(
        env,
        "UPDATE compute_pipeline_stamps SET derivative_skip = 'transient_failure', derivative_skip_at = datetime('now') WHERE id = ?1",
        job.stampId,
      );
      await endedDaysAgo(job, ORPHAN_DAYS + 30);
    }
    const before = [
      await keysOf(pub(), publicPrefix(copying.job)),
      await keysOf(pub(), publicPrefix(stored.job)),
    ];
    // A pass keyed to no dataset of theirs, so the copying row is not worked on.
    const other = await dataset(env);
    const r = await sync(env, { datasets: [other] });
    expect([r.errored, ...orphans(r)]).toEqual([0, 0, 0, 0, 0]);
    expect([
      await keysOf(pub(), publicPrefix(copying.job)),
      await keysOf(pub(), publicPrefix(stored.job)),
    ]).toEqual(before);
    expect(standin.log.some((q) => q.op === "DeleteObjects")).toBe(false);
    expect([await sweptAt(copying.job), await sweptAt(stored.job)]).toEqual([null, null]);
  }, 90_000);

  test("a stored legacy d/ row's would-be folder, half written by a relocation, is never touched", async () => {
    // A results job: its product went to the results bucket and was copied under d/{key}/.
    const env = envOf({ COMPUTE_PRODUCT_DIRECT: undefined });
    const dispatched = await dispatchJob(env);
    const files = await productOf(dispatched);
    await upload(dispatched, files, await outputs(dispatched, files));
    await complete(dispatched);
    await sql(
      env,
      "UPDATE compute_jobs SET state = 'finished', ended_at = datetime('now'), results_verified_at = datetime('now') WHERE id = ?1",
      dispatched.jobId,
    );
    expect((await syncPipelineStamps(env)).succeeded).toBe(1);
    for (let pass = 0; pass < 3 && (await rowOf(dispatched))?.state !== "stored"; pass++) {
      await sync(env);
    }
    const row = await rowOf(dispatched);
    expect(row?.state).toBe("stored");
    expect(row?.location).toBe(`d/${row?.key}/`);
    // A relocation copied two files into the would-be folder and has not switched yet.
    await putVersioned(dispatched, "sub-01_qc.json", JSON.stringify({ n: 1, id: dispatched.id }));
    await putVersioned(dispatched, "sub-02_qc.json", JSON.stringify({ n: 2, id: dispatched.id }));
    await endedDaysAgo(dispatched, ORPHAN_DAYS + 30);
    const half = versionsOf(dispatched);
    expect(half).toHaveLength(2);

    // As it is (its stamp signed nothing direct) the folder is no orphan of any job.
    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 0, 0, 0, 0]);
    expect(versionsOf(dispatched)).toEqual(half);
    // And were its stamp read as signed and decided, the stored row still names the folder.
    await sql(
      env,
      `UPDATE compute_pipeline_stamps SET product_signed_until = datetime('now', '-40 days'),
              derivative_skip = 'transient_failure', derivative_skip_at = datetime('now') WHERE id = ?1`,
      dispatched.stampId,
    );
    const named = await sync(env);
    expect([named.errored, ...orphans(named)]).toEqual([0, 0, 0, 0, 0]);
    expect(versionsOf(dispatched)).toEqual(half);
    expect(await keysOf(derivatives(), `d/${row?.key}/`)).not.toEqual([]);
    expect(await sweptAt(dispatched)).toBeNull();
  }, 60_000);

  test(`a key whose relocating_until is ${ORPHAN_LEASE_HEADROOM_SECONDS - 30} seconds in the past or later is skipped, and swept once it is more than ${ORPHAN_LEASE_HEADROOM_SECONDS} seconds past (MUTATION: drop the lease guard; drop its headroom)`, async () => {
    const env = envOf();
    const job = await mismatchedJob(env);
    await sync(env);
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    const key = (await rowOf(job))?.key as string;
    const files = await keysOf(pub(), publicPrefix(job));
    expect(files.length).toBeGreaterThan(0);
    for (const at of ["+60 seconds", "-1 seconds", "-60 seconds"]) {
      await sql(
        env,
        "UPDATE compute_derivatives SET relocating_until = datetime('now', ?2) WHERE key = ?1",
        key,
        at,
      );
      const r = await sync(env);
      expect([at, r.errored, ...orphans(r)]).toEqual([at, 0, 0, 1, 1, 0]);
      expect(await keysOf(pub(), publicPrefix(job))).toEqual(files);
      expect(await sweptAt(job)).toBeNull();
    }
    await sql(
      env,
      "UPDATE compute_derivatives SET relocating_until = datetime('now', '-120 seconds') WHERE key = ?1",
      key,
    );
    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 1, 0, 0, 0]);
    expect(versionsOf(job)).toEqual([]);
    expect(await sweptAt(job)).not.toBeNull();
  }, 60_000);
});

describe("a row the cleanup selects is the cleanup's (card D4)", () => {
  test("an expired direct row with objects left is cleaned by cleanRow and never swept, and its stamp is marked only once the cleanup is done (MUTATION: drop the cleanup-row guard)", async () => {
    const env = envOf();
    const { job } = await runJob(env);
    expect((await sync(env)).stored).toBe(1);
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 minutes') WHERE stamp_id = ?1",
      job.stampId,
    );
    const r = await sync(env);
    expect(r.expired).toBe(1);
    // The cleanup deleted the folder; the row still counts objects that may stand (a day must pass), so it is
    // still the cleanup's: the sweep neither counts it swept nor marks its stamp.
    expect(versionsOf(job)).toEqual([]);
    expect((await rowOf(job))?.copied).toBeGreaterThan(0);
    expect([r.errored, ...orphans(r)]).toEqual([0, 0, 1, 1, 0]);
    expect(await sweptAt(job)).toBeNull();
    // A day later the cleanup counts the row down to 0, and the sweep, after it in the same pass, marks the empty
    // folder swept.
    await sql(
      env,
      "UPDATE compute_derivatives SET ended_at = datetime('now', '-2 days') WHERE stamp_id = ?1",
      job.stampId,
    );
    const after = await sync(env);
    expect((await rowOf(job))?.copied).toBe(0);
    expect(orphans(after)).toEqual([1, 0, 0, 0]);
    expect(await sweptAt(job)).not.toBeNull();
  }, 60_000);
});

describe("review round 1 (card D4)", () => {
  test("a runner_facts_public row's records prefix is kept: the sweep deletes only its public folder and marks the stamp once that is empty (L1; MUTATION: ignore the kept records)", async () => {
    const env = envOf();
    seams.NEMAR_SEPARATED_RECIPES = [{ recipe: "nemar-floor", recipe_version: CHECKED_VERSION }];
    const { job } = await runJob(env, {
      recipeVersion: CHECKED_VERSION,
      runnerFile: JSON.stringify({ host_cores: 8 }),
      nemar: { threads: 4 },
    });
    expect((await sync(env)).failed).toBe(1);
    expect(await rowOf(job)).toMatchObject({ state: "failed", failure: "runner_facts_public" });
    // A day later the cleanup is done with it (its count reaches 0), its runner file kept for an administrator.
    await sql(
      env,
      "UPDATE compute_derivatives SET ended_at = datetime('now', '-2 days') WHERE stamp_id = ?1",
      job.stampId,
    );
    await sync(env);
    expect((await rowOf(job))?.copied).toBe(0);
    const runner = await keysOf(fx.harness.records, recordsPrefix(job));
    expect(runner).toEqual([`${recordsPrefix(job)}desc-nemarfloor_runner.json`]);
    // A retried upload lands late in the public folder; 7 days on, the sweep deletes it and keeps the records.
    await putVersioned(job, "late.json", "{}");
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 1, 0, 0, 0]);
    expect(versionsOf(job)).toEqual([]);
    expect(await keysOf(fx.harness.records, recordsPrefix(job))).toEqual(runner);
    expect(await sweptAt(job)).not.toBeNull();
  }, 60_000);

  /**
   * A stamp whose success rewrote its `recipe_version` (the record named another version than the claim's), as the
   * stamp sync does it: the hold of the claimed tuple first (`HOLD_TUPLE_SQL`, the real statement, unless `hold` is
   * false), then the rewrite `SUCCEED_STAMP_SQL` makes. Then a sync decides it (its row fails, or a skip).
   */
  async function rewrittenJob(env: Bindings, hold: boolean): Promise<Job> {
    const { job } = await runJob(env);
    expect(await keysOf(pub(), publicPrefix(job))).not.toEqual([]);
    if (hold) {
      await sql(
        env,
        HOLD_TUPLE_SQL,
        job.id,
        job.version,
        "nemar-floor",
        job.recipeVersion,
        FLOOR_TUPLE.engine,
        job.jobId,
        "zarr",
      );
    }
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET recipe_version = '1.0.0-b6' WHERE id = ?1",
      job.stampId,
    );
    const decided = await sync(env);
    expect(decided.stored).toBe(0);
    expect((await rowOf(job))?.state === "failed" || (await skipOf(job)) !== null).toBe(true);
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    return job;
  }

  test("a stamp whose recipe_version its success rewrote after the folder was signed: the declared folder is swept, not only the stamp's (finding 1; MUTATION: sweep the stamp's folder alone)", async () => {
    const env = envOf();
    const job = await rewrittenJob(env, false);
    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 1, 0, 0, 0]);
    expect(versionsOf(job)).toEqual([]);
    expect(await sweptAt(job)).not.toBeNull();
  }, 60_000);

  test("regression (round 2): once declared.json has left the results bucket, the hold stamp's claimed version names the signed folder, which is swept, never only the rewritten stamp's empty one (MUTATION: drop the claimed version's folder)", async () => {
    const env = envOf();
    const job = await rewrittenJob(env, true);
    const held = await env.DB.prepare(
      "SELECT recipe_version, refusal_code FROM compute_pipeline_stamps WHERE job_id = ?1 AND id <> ?2",
    )
      .bind(job.jobId, job.stampId)
      .first<{ recipe_version: string; refusal_code: string }>();
    expect(held).toEqual({ recipe_version: job.recipeVersion, refusal_code: "tuple_mismatch" });
    // The results bucket's lifecycle took the declaration.
    await fx.harness.results.delete(declaredKey(job.jobId));
    expect(versionsOf(job).length).toBeGreaterThan(0);
    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 1, 0, 0, 0]);
    expect(versionsOf(job)).toEqual([]);
    expect(await sweptAt(job)).not.toBeNull();
  }, 60_000);

  test("with no declaration and no hold stamp, the stamp's own columns name the signed folder: it is swept and marked (the lead's ruling, round 2; MUTATION: skip the stamp's own folder)", async () => {
    const env = envOf();
    // No rewrite, so no hold: the stamp's columns are the claim's. Its row fails upload_mismatch.
    const job = await mismatchedJob(env);
    await sync(env);
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    await fx.harness.results.delete(declaredKey(job.jobId));
    expect(versionsOf(job).length).toBeGreaterThan(0);
    const r = await sync(env);
    expect([r.errored, ...orphans(r)]).toEqual([0, 1, 0, 0, 0]);
    expect(versionsOf(job)).toEqual([]);
    expect(await sweptAt(job)).not.toBeNull();
  }, 60_000);

  for (const variant of ["a relocation lease", "a copying row"] as const) {
    test(`the rule is read again before every turn: ${variant} between the public folder's turn and the records' stops the sweep (finding 2; MUTATION: drop the per-turn re-check)`, async () => {
      const env = envOf();
      const job = await mismatchedCheckedJob(env);
      await sync(env);
      const row = await rowOf(job);
      expect(row).toMatchObject({ state: "failed", failure: "upload_mismatch", copied: 0 });
      await endedDaysAgo(job, ORPHAN_DAYS + 1);
      const runner = await keysOf(fx.harness.records, recordsPrefix(job));
      expect(runner).toHaveLength(1);
      let rechecks = 0;
      const raw = env.DB;
      const DB = wrapD1(raw, async (statement) => {
        if (statement !== ORPHAN_STILL_DELETABLE_SQL || ++rechecks !== 2) return;
        await raw
          .prepare(
            variant === "a relocation lease"
              ? "UPDATE compute_derivatives SET relocating_until = datetime('now', '+60 seconds') WHERE key = ?1"
              : "UPDATE compute_derivatives SET state = 'copying', failure = NULL, ended_at = NULL WHERE key = ?1",
          )
          .bind(row?.key)
          .run();
      });
      const r = await sync({ ...env, DB });
      expect(rechecks).toBe(2);
      // Turn 1 deleted the public folder; turn 2 found the folder held and stopped before the records.
      expect(versionsOf(job)).toEqual([]);
      expect(await keysOf(fx.harness.records, recordsPrefix(job))).toEqual(runner);
      expect(await sweptAt(job)).toBeNull();
      expect([r.errored, r.orphans_deleted]).toEqual([0, 0]);
      if (variant === "a relocation lease") expect(r.orphans_waiting).toBe(1);
    }, 60_000);
  }

  test("a stamp that fails on every pass does not starve the others: a failed stamp goes behind them at the next pass, and keeps only its latest failure row (finding 5, round 2; MUTATION: drop the failure ordering; drop the pruning)", async () => {
    const env = envOf();
    const good = await mismatchedJob(env);
    await sync(env);
    await endedDaysAgo(good, ORPHAN_DAYS + 1);
    // Ten older decided stamps signed direct whose folder the contract cannot name (a version with two `v`s) and
    // whose job declared nothing readable, written with SQL the tables accept.
    for (let n = 1; n <= ORPHAN_FOLDERS_PER_PASS; n++) {
      const jobId = `job_${String(n).padStart(24, "f")}`;
      await sql(
        env,
        `INSERT INTO compute_jobs (id, account_id, source, kind, app_id, app_version, spec_digest, partition,
                                   pool, nodes, cores_per_node, minutes, state, failure_code, held_milli, ended_at)
         VALUES (?1, 1, 'pipeline', 'batch', 'nemar-launch', '1.0.0', ?2, 'shared', 'cpu', 1, 4, 60, 'failed',
                 'container_failed', 0, datetime('now', '-30 days'))`,
        jobId,
        "d".repeat(64),
      );
      await sql(
        env,
        `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state,
                                              job_id, input, refusal_code, product_signed_until)
         VALUES ('nm042999', 'vv1.0.0', 'nemar-floor', '1.0.0-b5', 'eegprep@0.5.0', ?1, 'failed', ?2, 'zarr',
                 'job_failed', datetime('now', '-30 days'))`,
        n,
        jobId,
      );
    }
    let first: Counts = { status: 0 };
    const lines = await logged(async () => {
      first = await sync(env);
    });
    expect(
      lines.filter((l) => /^\[compute-derivatives\] orphan_unnamed stamp=\d+$/.test(l)),
    ).toHaveLength(ORPHAN_FOLDERS_PER_PASS);
    expect([first.errored, first.orphans_deleted]).toEqual([ORPHAN_FOLDERS_PER_PASS, 0]);
    expect(await sweptAt(good)).toBeNull();
    const audits = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?1")
      .bind(ORPHAN_FAILED_AUDIT_ACTION)
      .first<{ n: number }>();
    expect(audits?.n).toBe(ORPHAN_FOLDERS_PER_PASS);
    const next = await sync(env);
    expect(next.orphans_deleted).toBe(1);
    expect(versionsOf(good)).toEqual([]);
    expect(await sweptAt(good)).not.toBeNull();
    // Nine of them failed again this pass: each stamp still keeps only its latest failure row (round 2's pruning).
    const after = await env.DB.prepare(
      "SELECT COUNT(*) AS n, COUNT(DISTINCT resource_id) AS stamps FROM audit_log WHERE action = ?1",
    )
      .bind(ORPHAN_FAILED_AUDIT_ACTION)
      .first<{ n: number; stamps: number }>();
    expect(after).toEqual({ n: ORPHAN_FOLDERS_PER_PASS, stamps: ORPHAN_FOLDERS_PER_PASS });
  }, 60_000);

  test("a version page that is empty but truncated is not an empty folder: nothing is marked (finding 6; MUTATION: read it as empty)", async () => {
    const env = envOf();
    const job = await mismatchedJob(env);
    await sync(env);
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    const before = versionsOf(job);
    expect(before.length).toBeGreaterThan(0);
    // S3 answers a page with no entry under the prefix and more to come (an HTTP response fixture of that case).
    const realFetch = globalThis.fetch;
    let pages = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === "GET" && new URL(req.url).searchParams.has("versions")) {
        pages++;
        return new Response(
          '<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>true</IsTruncated></ListVersionsResult>',
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;
    let r: Counts;
    try {
      r = await sync(env);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(pages).toBeGreaterThan(0);
    expect([r.errored, ...orphans(r)]).toEqual([0, 0, 1, 1, 0]);
    expect(await sweptAt(job)).toBeNull();
    expect(versionsOf(job)).toEqual(before);
    const next = await sync(env);
    expect(next.orphans_deleted).toBe(1);
  }, 60_000);
});

describe("a stamp's folder fields are rewritten by one statement only (the lead's ruling, round 2)", () => {
  /** The folder fields of a stamp: what its folder is named from. */
  const FOLDER_FIELDS = ["dataset_id", "version", "recipe", "recipe_version", "input", "job_id"];
  /**
   * The writes allowed after a stamp's addresses are signed: `SUCCEED_STAMP_SQL`'s `recipe_version` (the hold is
   * written just before it, checked below) and `LINK_STAMP_SQL`'s `job_id` while it is NULL. A migration that ran
   * before any product was signed direct (0196) writes no live stamp's folder: 0141 set the input of a retired recipe.
   */
  const ALLOWED: Record<string, string[]> = {
    SUCCEED_STAMP_SQL: ["recipe_version"],
    LINK_STAMP_SQL: ["job_id"],
    "0141_compute_pipeline_stamps_input.sql": ["input"],
  };
  const SRC = join(import.meta.dir, "..", "src");

  /** Every `.ts` and `.sql` file under backend/src, with its text. */
  function sources(): Array<{ file: string; text: string }> {
    const out: Array<{ file: string; text: string }> = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|sql)$/.test(entry.name))
          out.push({ file: path, text: readFileSync(path, "utf8") });
      }
    };
    walk(SRC);
    return out;
  }

  /**
   * Every statement that writes `compute_pipeline_stamps` (an UPDATE, or an upsert's DO UPDATE): its name (the
   * constant or function it is declared in, or the migration's file), and the columns its SET clause assigns.
   */
  function stampWrites(files: Array<{ file: string; text: string }>) {
    const writes: Array<{ name: string; file: string; assigned: string[]; text: string }> = [];
    for (const { file, text } of files) {
      const re =
        /UPDATE\s+compute_pipeline_stamps\b|INSERT\s+(?:OR\s+\w+\s+)?INTO\s+compute_pipeline_stamps\b/g;
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        const rest = text.slice(m.index);
        const stop = rest.search(/[`;]/);
        const statement = stop < 0 ? rest : rest.slice(0, stop);
        const set = /\bSET\b([\s\S]*?)(?:\bWHERE\b|\bFROM\b|$)/.exec(
          m[0].startsWith("INSERT")
            ? (/\bDO\s+UPDATE\b([\s\S]*)/.exec(statement)?.[1] ?? "")
            : statement,
        );
        if (set === null) continue;
        // Only top-level assignments: `column =` at the clause's start or after a comma.
        const assigned = [...(set[1] as string).matchAll(/(?:^|,)\s*([a-z_]+)\s*=/g)].map(
          (a) => a[1] as string,
        );
        const before = text.slice(0, m.index);
        const declared = [...before.matchAll(/(?:const|function)\s+([A-Za-z0-9_]+)/g)].at(-1)?.[1];
        const name = file.endsWith(".sql") ? (file.split("/").at(-1) as string) : (declared ?? "?");
        writes.push({ name, file, assigned, text: statement });
      }
    }
    return writes;
  }

  test("no statement in backend/src writes a folder field but SUCCEED_STAMP_SQL's recipe_version and LINK_STAMP_SQL's job_id while NULL (MUTATION: add an UPDATE of recipe_version)", () => {
    const writes = stampWrites(sources());
    // The scan sees the statements it must: it is not vacuous.
    expect(writes.map((w) => w.name)).toEqual(
      expect.arrayContaining(["SUCCEED_STAMP_SQL", "LINK_STAMP_SQL", "ORPHAN_MARK_SWEPT_SQL"]),
    );
    const offenders = writes
      .map((w) => ({
        name: w.name,
        fields: w.assigned.filter(
          (c) => FOLDER_FIELDS.includes(c) && !(ALLOWED[w.name] ?? []).includes(c),
        ),
      }))
      .filter((w) => w.fields.length > 0);
    expect(offenders).toEqual([]);
    const link = writes.find((w) => w.name === "LINK_STAMP_SQL");
    expect(link?.text).toMatch(/\bjob_id\s+IS\s+NULL\b/);
  });

  test("SUCCEED_STAMP_SQL runs only in a function that writes HOLD_TUPLE_SQL before it (MUTATION: move the hold after the rewrite)", () => {
    const uses: string[] = [];
    for (const { file, text } of sources()) {
      const re = /\.prepare\(\s*SUCCEED_STAMP_SQL\s*\)/g;
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        const before = text.slice(0, m.index);
        const fnStart = Math.max(
          ...[...before.matchAll(/(?:^|\n)(?:export\s+)?(?:async\s+)?function\s/g)].map(
            (f) => f.index,
          ),
        );
        const inFunction = before.slice(fnStart);
        uses.push(file);
        expect([file, /\.prepare\(\s*HOLD_TUPLE_SQL\s*\)/.test(inFunction)]).toEqual([file, true]);
      }
    }
    expect(uses).toHaveLength(1);
  });
});

describe("the sweep's bounds (the D3 advisor's ruling, card D4)", () => {
  test("an S3 request that times out leaves the folder for the next pass, counted waiting, not errored, and its failure row goes once it is swept (MUTATION: drop the request bound; keep the row after the mark)", async () => {
    const env = envOf();
    const job = await mismatchedJob(env);
    await sync(env);
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = 300;
    // The version listing hangs past its bound before S3 answers.
    standin.failWith({
      op: "ListObjectVersions",
      status: 503,
      code: "SlowDown",
      beforeAnswer: () => new Promise((resolve) => setTimeout(resolve, 1_500)),
    });
    const lines = await logged(async () => {
      const r = await sync(env);
      expect([r.errored, ...orphans(r)]).toEqual([0, 0, 1, 1, 0]);
    });
    expect(lines.some((l) => l.startsWith("[compute-derivatives] orphan_sweep_timeout "))).toBe(
      true,
    );
    expect(versionsOf(job).length).toBeGreaterThan(0);
    expect(await sweptAt(job)).toBeNull();
    seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
    expect(DERIVATIVE_REQUEST_TIMEOUT_MS).toBe(60_000);
    const failures = () =>
      env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?1 AND resource_id = ?2")
        .bind(ORPHAN_FAILED_AUDIT_ACTION, String(job.stampId))
        .first<{ n: number }>();
    expect((await failures())?.n).toBe(1);
    const next = await sync(env);
    expect([next.errored, ...orphans(next)]).toEqual([0, 1, 0, 0, 0]);
    expect(versionsOf(job)).toEqual([]);
    // Swept: its failure row goes with the mark (round 2's pruning).
    expect((await failures())?.n).toBe(0);
  }, 60_000);

  test(`a pass whose working budget (${ORPHAN_SWEEP_BUDGET_MS / 1000} s) is spent starts no new batch (MUTATION: drop the budget check)`, async () => {
    const env = envOf();
    const a = await mismatchedJob(env);
    const b = await mismatchedJob(env);
    await sync(env);
    await endedDaysAgo(a, ORPHAN_DAYS + 2);
    await endedDaysAgo(b, ORPHAN_DAYS + 1);
    // The budget is spent while the first folder's first batch runs: the clock moves on at its re-check.
    let now = Date.now();
    seams.NEMAR_ORPHAN_SWEEP_CLOCK = () => now;
    const DB = wrapD1(env.DB, (statement) => {
      if (statement === ORPHAN_STILL_DELETABLE_SQL) now += ORPHAN_SWEEP_BUDGET_MS + 1;
    });
    standin.log.length = 0;
    const r = await sync({ ...env, DB });
    expect([r.errored, ...orphans(r)]).toEqual([0, 0, 2, 2, 0]);
    expect(standin.log.filter((q) => q.op === "DeleteObjects")).toHaveLength(1);
    expect(versionsOf(a)).toEqual([]);
    expect(await sweptAt(a)).toBeNull();
    expect(versionsOf(b).length).toBeGreaterThan(0);
    seams.NEMAR_ORPHAN_SWEEP_CLOCK = undefined;
    const next = await sync(env);
    expect(orphans(next)).toEqual([2, 0, 0, 0]);
  }, 90_000);

  test("a folder of 2,500 objects with a delete budget of 1,000 takes three passes (MUTATION: mark the stamp before both listings are empty)", async () => {
    const env = envOf();
    const job = await mismatchedJob(env);
    await sync(env);
    await endedDaysAgo(job, ORPHAN_DAYS + 1);
    const existing = (await keysOf(pub(), publicPrefix(job))).length;
    // Written through S3, as an upload writes them, fifty at a time.
    const paths = Array.from(
      { length: 2_500 - existing },
      (_, i) => `more/${String(i).padStart(4, "0")}.json`,
    );
    for (let i = 0; i < paths.length; i += 50) {
      await Promise.all(paths.slice(i, i + 50).map((path) => putVersioned(job, path, "{}")));
    }
    expect(versionsOf(job)).toHaveLength(2_500);
    const deleted: number[] = [];
    for (let pass = 1; pass <= 3; pass++) {
      const r = await sync(env);
      deleted.push(r.deleted as number);
      expect([pass, r.errored, r.orphans_deleted]).toEqual([pass, 0, pass === 3 ? 1 : 0]);
      expect([pass, (await sweptAt(job)) !== null]).toEqual([pass, pass === 3]);
    }
    expect(deleted).toEqual([1_000, 1_000, 500]);
    expect(versionsOf(job)).toEqual([]);
  }, 120_000);

  test("the sweep is counted in the worst case of a pass that sweeps, the daily pass at its own bounds fits the invocation, and the tick, which never sweeps, is unchanged (MUTATION: raise a bound)", () => {
    expect(orphanWorstCase(0)).toBe(0);
    expect(orphanWorstCaseD1(0)).toBe(0);
    expect([ORPHAN_FOLDERS_PER_PASS, ORPHAN_FOLDERS_PER_STAMP, ORPHAN_BATCHES_PER_FOLDER]).toEqual([
      10, 3, 4,
    ]);
    // A stamp: its declaration, three folders of four turns of four requests, and its mark: 50; with the scan and
    // the count.
    expect(orphanWorstCase(ORPHAN_FOLDERS_PER_PASS)).toBe(502);
    expect(orphanWorstCaseD1(ORPHAN_FOLDERS_PER_PASS)).toBe(132);
    expect(derivativeTickWorstCase()).toBe(283);
    // The daily pass and a manual sync at their own bounds, the largest a manual sync may ask (150 objects), with
    // the sweep and the purge (card D8: 457 subrequests and 157 D1 queries of it): inside one invocation's
    // allowances (the expiry and cleanRows before them are outside this count).
    const daily = {
      stamps: DERIVATIVE_STAMPS_PER_CALL,
      rows: DERIVATIVE_ROWS_PER_CLEANUP,
      objects: DERIVATIVE_MAX_OBJECTS,
      orphans: ORPHAN_FOLDERS_PER_PASS,
      purges: PURGE_DATASETS_PER_PASS,
    };
    expect([daily.stamps, daily.rows, daily.objects]).toEqual([20, 10, 150]);
    expect(derivativeTickWorstCase(daily)).toBe(1_596 + 457);
    expect(derivativeTickWorstCaseD1(daily)).toBe(556 + 157);
    expect(derivativeTickWorstCase(daily)).toBeLessThanOrEqual(SUBREQUESTS_PER_INVOCATION);
    expect(derivativeTickWorstCaseD1(daily)).toBeLessThanOrEqual(D1_QUERIES_PER_INVOCATION);
    // A turn that starts at the end of the budget may still send a listing and a delete, each bounded at 60 s:
    // the S3 tail fits in a third of a scheduled event's 15 minutes of wall time.
    expect(ORPHAN_SWEEP_BUDGET_MS + 2 * DERIVATIVE_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(
      (15 * 60 * 1000) / 3,
    );
  });
});

describe("when the sweep runs (card D4)", () => {
  test("with COMPUTE_DERIVATIVES_CRON absent the daily pass still sweeps; the storing tick never does (MUTATION: run the sweep only when keying; run it on the tick)", async () => {
    const env = envOf();
    const decided = await mismatchedJob(env);
    await sync(env);
    await endedDaysAgo(decided, ORPHAN_DAYS + 1);
    // Production, where the public store is not configured here (a production environment drops the stand-in's
    // test endpoint, so nothing may reach S3): the passes make their counts and delete nothing.
    const production = envOf({
      ENVIRONMENT: "production",
      S3_BUCKET: undefined,
      S3_ENDPOINT_URL: undefined,
    });
    // The tick never sweeps, so it counts no orphan, where a sweep would count the decided folder waiting.
    const tick = await runComputeDerivativesTickCron({
      ...production,
      COMPUTE_DERIVATIVES_CRON: "1",
    });
    expect(tick).not.toBeNull();
    expect(orphans(tick as unknown as Counts)).toEqual([0, 0, 0, 0]);
    const unexamined = await runJob(env);
    await endedDaysAgo(unexamined.job, ORPHAN_DAYS + 1);
    const daily = await runComputeDerivativesCron(production);
    expect(daily).toMatchObject({
      examined: 0,
      orphans_waiting: 1,
      orphans_overdue: 1,
      orphans_undecided: 1,
    });
    // The daily pass's one line says them, counts only.
    expect(derivativesLogLine(daily as NonNullable<typeof daily>, "daily")?.line).toContain(
      "orphans_deleted=0 orphans_waiting=1 orphans_overdue=1 orphans_undecided=1",
    );
    expect(standin.log.some((q) => q.op === "DeleteObjects")).toBe(false);
    // The daily pass's options when the switch is absent, `keying: false`, in an environment that reaches the
    // stand-in: the decided folder goes, the unexamined one stays.
    const off = await syncDerivatives(env, { keying: false });
    expect(off).toMatchObject({
      examined: 0,
      orphans_deleted: 1,
      orphans_waiting: 0,
      orphans_overdue: 0,
      orphans_undecided: 1,
    });
    expect(versionsOf(decided)).toEqual([]);
    expect(await keysOf(pub(), publicPrefix(unexamined.job))).toHaveLength(unexamined.files.size);
  }, 90_000);
});

// --- A deleted dataset's derivatives (card D8) ---------------------------------------------------------------------

/**
 * The compute fixture: eligible outside production and dev-owned, so this development Worker may both run the
 * pipeline over it and cascade-delete it (the prod-repo fence), with every S3 request reaching the stand-in.
 */
const FIXTURE = "nm099996";

/** Every version and delete marker the public bucket holds under a dataset's derivative prefix. */
const datasetVersions = (id: string) =>
  standin.versionsOf(PUBLIC_BUCKET, `${id}/nemar-derivatives/`);

/** The keys of the records bucket under a dataset's records prefix. */
const recordsOfDataset = (id: string) => keysOf(fx.harness.records, `derivative-records/${id}/`);

/** The open purge records of a dataset, oldest first. */
const owedOf = async (env: Bindings, id: string) =>
  (
    await env.DB.prepare(
      "SELECT id, details FROM audit_log WHERE action = ?1 AND resource_type = 'dataset' AND resource_id = ?2 ORDER BY id",
    )
      .bind(PURGE_OWED_AUDIT_ACTION, id)
      .all<{ id: number; details: string }>()
  ).results;

/** A retention change through the real admin route. */
async function retention(env: Bindings, key: string, who: "admin" | "owner", klass: string) {
  const res = await admin(
    new Request(`http://api.test/admin/compute/derivatives/${key}/retention`, {
      method: "POST",
      headers: { Authorization: `Bearer ${COMPUTE_KEYS[who]}`, "Content-Type": "application/json" },
      body: JSON.stringify({ class: klass }),
    }),
    env,
  );
  await res.text();
  expect(res.status).toBe(200);
}

/** Write `n` versions into a folder of a dataset through S3, as uploads and retried uploads write them. */
async function writeVersions(prefix: string, n: number): Promise<void> {
  const paths = Array.from({ length: n }, (_, i) => `more/${String(i).padStart(4, "0")}.json`);
  for (let i = 0; i < paths.length; i += 50) {
    await Promise.all(
      paths.slice(i, i + 50).map(async (path) => {
        const res = await s3().fetch(`${standin.url}/${PUBLIC_BUCKET}/${prefix}${path}`, {
          method: "PUT",
          body: "{}",
        });
        await res.text();
        expect(res.status).toBe(200);
      }),
    );
  }
}

/** Write one object through S3 at `key` of the public bucket, as any S3 client writes it. */
async function putKey(key: string): Promise<void> {
  const res = await s3().fetch(`${standin.url}/${PUBLIC_BUCKET}/${key}`, {
    method: "PUT",
    body: "{}",
  });
  await res.text();
  expect(res.status).toBe(200);
}

/** The fixture with one direct job whose row failed `upload_mismatch`: a folder the purge must find. */
async function fixtureWithOrphan(env: Bindings): Promise<Job> {
  await dataset(env, FIXTURE);
  const job = await mismatchedJob(env, FIXTURE);
  expect((await sync(env)).failed).toBe(1);
  return job;
}

/** Sync until the purge owes nothing (at most `most` passes), the answers in order. */
async function syncUntilPurged(env: Bindings, most: number): Promise<Counts[]> {
  const answers: Counts[] = [];
  for (let pass = 0; pass < most; pass++) {
    const r = await sync(env);
    answers.push(r);
    if (r.datasets_purging === 0) break;
  }
  return answers;
}

describe("a deleted dataset's derivatives are purged, every version, but the published folders (card D8)", () => {
  test("a stored row, a published row, an orphan whose stamp the cascade removed, noncurrent versions and delete markers, strays, and the records prefix: after the passes only the published row's public folder and records folder are left, untouched, and its description still reads (MUTATION: drop the published keep; drop the published records keep; skip the records prefix; skip the strays; skip an empty-named folder; drop the record at deletion)", async () => {
    const env = envOf();
    await dataset(env, FIXTURE);
    // A: stored, then published by the owner.
    const a = await runJob(env, { id: FIXTURE });
    expect((await sync(env)).stored).toBe(1);
    // C: a second job of A's key, skipped `duplicate_key`: its folder is an orphan the sweep would take after 7 days.
    const c = await runJob(env, { id: FIXTURE, rerun: true });
    expect((await sync(env)).duplicate).toBe(1);
    seams.NEMAR_SEPARATED_RECIPES = [{ recipe: "nemar-floor", recipe_version: CHECKED_VERSION }];
    // B: a checked version, stored, its runner file in records.
    const b = await runJob(env, {
      id: FIXTURE,
      rerun: true,
      recipeVersion: CHECKED_VERSION,
      runnerFile: JSON.stringify({ host_cores: 8 }),
    });
    expect((await sync(env)).stored).toBe(1);
    const rowA = (await rowOf(a.job))?.key as string;
    await retention(env, rowA, "admin", "catalog");
    await retention(env, rowA, "owner", "published");
    // A retried upload's earlier body and a delete marker under B's folder, as S3 clients leave them.
    await putVersioned(b.job, "sub-01_qc.json", "{}");
    await putVersioned(b.job, "stray.json", "{}");
    await (
      await s3().fetch(`${standin.url}/${PUBLIC_BUCKET}/${publicPrefix(b.job)}stray.json`, {
        method: "DELETE",
      })
    ).text();
    expect(versionsOf(b.job).some((v) => v.deleteMarker)).toBe(true);
    expect(versionsOf(b.job).some((v) => !v.isLatest && !v.deleteMarker)).toBe(true);
    expect(await keysOf(pub(), publicPrefix(c.job))).toHaveLength(c.files.size);
    expect(await keysOf(fx.harness.records, recordsPrefix(b.job))).toContain(
      `${recordsPrefix(b.job)}${RUNNER_FILE.slice("product/".length)}`,
    );
    // Strays, which no derivative wrote: a key straight under the public prefix, a folder of another name, an
    // object straight under the records prefix, and a records folder of the orphan C.
    await putKey(`${FIXTURE}/nemar-derivatives/stray.json`);
    await putKey(`${FIXTURE}/nemar-derivatives/not-a-folder/x.json`);
    // And a folder with an empty name.
    await putKey(`${FIXTURE}/nemar-derivatives//x.json`);
    expect(standin.versionsOf(PUBLIC_BUCKET, `${FIXTURE}/nemar-derivatives//`)).toHaveLength(1);
    await fx.harness.records.put(`derivative-records/${FIXTURE}/stray.json`, "{}");
    await fx.harness.records.put(`${recordsPrefix(c.job)}x.json`, "{}");
    expect((await recordsOfDataset(FIXTURE)).length).toBeGreaterThan(4);
    const publishedRecords = await keysOf(fx.harness.records, recordsPrefix(a.job));
    expect(publishedRecords).toContain(`${recordsPrefix(a.job)}derivative.json`);
    const publishedVersions = versionsOf(a.job);
    const publishedKeys = await keysOf(pub(), publicPrefix(a.job));
    expect(publishedKeys).toContain(`${publicPrefix(a.job)}derivative.json`);

    const deleted = await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    expect(deleted.steps.d1.success).toBe(true);
    expect(deleted.published_derivatives_held).toBe(1);
    // The stamps went with the dataset; the record of the purge it owes did not.
    const stamps = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE dataset_id = ?1",
    )
      .bind(FIXTURE)
      .first<{ n: number }>();
    expect(stamps?.n).toBe(0);
    expect(await owedOf(env, FIXTURE)).toHaveLength(1);
    // The deletion's plain delete left the versions behind delete markers, outside the published folder.
    expect(versionsOf(c.job).some((v) => v.deleteMarker)).toBe(true);
    expect(versionsOf(c.job).some((v) => !v.deleteMarker)).toBe(true);
    expect(versionsOf(a.job)).toEqual(publishedVersions);

    const answers = await syncUntilPurged(env, 4);
    const last = answers[answers.length - 1] as Counts;
    expect(last.datasets_purging).toBe(0);
    expect(answers.every((r) => r.errored === 0)).toBe(true);
    expect(answers.reduce((n, r) => n + (r.objects_purged as number), 0)).toBeGreaterThan(0);
    // Only the published folder's versions are left, every one of them as it was; in records, only its records
    // folder, so an administrator still reads its full description.
    expect(datasetVersions(FIXTURE)).toEqual(publishedVersions);
    expect(await keysOf(pub(), publicPrefix(a.job))).toEqual(publishedKeys);
    expect(await recordsOfDataset(FIXTURE)).toEqual(publishedRecords);
    const view = await getDerivativeView(env, rowA);
    expect(view?.row.retention).toBe("published");
    expect(view?.description).not.toBeNull();
    // The record is cleared and the purge is written down; a later pass owes nothing and purges nothing.
    expect(await owedOf(env, FIXTURE)).toEqual([]);
    const done = await env.DB.prepare(
      "SELECT details FROM audit_log WHERE action = ?1 AND resource_id = ?2",
    )
      .bind(PURGE_DONE_AUDIT_ACTION, FIXTURE)
      .first<{ details: string }>();
    expect(JSON.parse(done?.details as string)).toEqual({ kept_folders: 1 });
    const again = await sync(env);
    expect([again.datasets_purging, again.objects_purged]).toEqual([0, 0]);
  }, 120_000);

  test("a prefix of 2,500 versions with a delete budget of 1,000 takes three passes, and the record is cleared only once both listings are empty (MUTATION: clear before the listings are empty)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    // After the deletion's plain delete, the folder is topped up to exactly 2,500 versions through S3.
    await writeVersions(publicPrefix(job), 2_500 - versionsOf(job).length);
    expect(datasetVersions(FIXTURE)).toHaveLength(2_500);
    const purged: number[] = [];
    const owing: number[] = [];
    for (let pass = 1; pass <= 3; pass++) {
      const r = await sync(env);
      expect(r.errored).toBe(0);
      purged.push(r.objects_purged as number);
      owing.push(r.datasets_purging as number);
    }
    expect(purged).toEqual([1_000, 1_000, 500]);
    expect(owing).toEqual([1, 1, 0]);
    expect(datasetVersions(FIXTURE)).toEqual([]);
    expect(await owedOf(env, FIXTURE)).toEqual([]);
  }, 180_000);

  test("a request that times out leaves the work for the next pass: counted owing, not errored, moved to the back of the queue (MUTATION: drop the request bound)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    const before = versionsOf(job);
    expect(before.length).toBeGreaterThan(0);
    seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = 300;
    standin.failWith({
      op: "ListObjectVersions",
      status: 503,
      code: "SlowDown",
      beforeAnswer: () => new Promise((resolve) => setTimeout(resolve, 1_500)),
    });
    const lines = await logged(async () => {
      const r = await sync(env);
      expect([r.errored, r.datasets_purging, r.objects_purged]).toEqual([0, 1, 0]);
    });
    expect(lines.some((l) => l.startsWith("[compute-derivatives] purge_timeout "))).toBe(true);
    // Counts and fixed words only: no dataset id in any line of the purge.
    expect(lines.filter((l) => l.includes("purge")).some((l) => l.includes(FIXTURE))).toBe(false);
    expect(versionsOf(job)).toEqual(before);
    const owed = await owedOf(env, FIXTURE);
    expect(owed).toHaveLength(1);
    expect(JSON.parse(owed[0]?.details as string)).toMatchObject({ last_failure: "purge_timeout" });
    seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
    const next = await sync(env);
    expect([next.errored, next.datasets_purging]).toEqual([0, 0]);
    expect(versionsOf(job)).toEqual([]);
  }, 90_000);

  test(`a pass whose working budget (${PURGE_BUDGET_MS / 1000} s) is spent starts no new step (MUTATION: drop the budget check)`, async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    let now = Date.now();
    seams.NEMAR_ORPHAN_SWEEP_CLOCK = () => now;
    // The re-check is the first statement of a step's batch: the budget is spent while the first step runs.
    const DB = wrapD1(
      env.DB,
      () => undefined,
      (statements) => {
        if (statements[0]?.sql === PURGE_STILL_OWED_SQL) now += PURGE_BUDGET_MS + 1;
      },
    );
    standin.log.length = 0;
    const r = await sync({ ...env, DB });
    expect([r.errored, r.datasets_purging]).toEqual([0, 1]);
    // The first step ran (a folder listing); no step started after it.
    expect(standin.log.filter((q) => q.op === "ListObjectVersions")).toHaveLength(1);
    expect(standin.log.filter((q) => q.op === "DeleteObjects")).toHaveLength(0);
    expect(versionsOf(job).length).toBeGreaterThan(0);
    seams.NEMAR_ORPHAN_SWEEP_CLOCK = undefined;
    expect((await syncUntilPurged(env, 3)).at(-1)?.datasets_purging).toBe(0);
    expect(versionsOf(job)).toEqual([]);
  }, 90_000);

  test("an id a dataset holds again is never purged, and its record waits for that dataset's own deletion (MUTATION: drop the live-dataset guard)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    const before = versionsOf(job);
    // The fixture is made again under its id before any pass: the pass does not even take it up.
    await dataset(env, FIXTURE);
    standin.log.length = 0;
    let rechecks = 0;
    const DB = wrapD1(
      env.DB,
      () => undefined,
      (statements) => {
        if (statements[0]?.sql === PURGE_STILL_OWED_SQL) rechecks++;
      },
    );
    const r = await sync({ ...env, DB });
    // Not counted as owing while a dataset holds the id: a re-created id is not stuck in the count.
    expect([r.errored, r.datasets_purging, r.objects_purged]).toEqual([0, 0, 0]);
    expect(await owedOf(env, FIXTURE)).toHaveLength(1);
    expect(rechecks).toBe(0);
    expect(standin.log.filter((q) => q.op === "ListObjectVersions")).toEqual([]);
    expect(versionsOf(job)).toEqual(before);
    // Deleted again: the first incarnation's failed row still names the id, so a second record is written, and the
    // purge reads both as one.
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    expect(await owedOf(env, FIXTURE)).toHaveLength(2);
    const next = await syncUntilPurged(env, 3);
    expect(next.at(-1)?.datasets_purging).toBe(0);
    expect(versionsOf(job)).toEqual([]);
    expect(await owedOf(env, FIXTURE)).toEqual([]);
  }, 90_000);

  test("a dataset made again during a pass is left at the next step, before anything of it is deleted (MUTATION: drop the per-step live-dataset re-check)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    const before = versionsOf(job);
    let rechecks = 0;
    const DB = wrapD1(
      env.DB,
      () => undefined,
      async (statements) => {
        // After the first step's folder listing, the id is taken again.
        if (statements[0]?.sql === PURGE_STILL_OWED_SQL && ++rechecks === 2) {
          await dataset(env, FIXTURE);
        }
      },
    );
    const r = await sync({ ...env, DB });
    expect([r.errored, r.datasets_purging, r.objects_purged]).toEqual([0, 0, 0]);
    expect(rechecks).toBe(2);
    expect(versionsOf(job)).toEqual(before);
  }, 90_000);

  test("pages: a first page holding only the kept folder moves on, a later page's folder and records folder are purged, and a live neighbor's prefixes survive (MUTATION: stop at a truncated page)", async () => {
    const env = envOf();
    await dataset(env, FIXTURE);
    const a = await runJob(env, { id: FIXTURE });
    expect((await sync(env)).stored).toBe(1);
    const rowA = (await rowOf(a.job))?.key as string;
    await retention(env, rowA, "admin", "catalog");
    await retention(env, rowA, "owner", "published");
    // An orphan folder whose name sorts after A's in both buckets, written as S3 clients write.
    const late = `nemar-floor_${a.job.recipeVersion}_v${a.job.version.replace(/^v/, "")}_zarr_job_${"f".repeat(24)}`;
    await putKey(`${FIXTURE}/nemar-derivatives/${late}/x.json`);
    await fx.harness.records.put(`derivative-records/${FIXTURE}/${late}/x.json`, "{}");
    // A live neighbor's folder and records, under the next id.
    const NEIGHBOR = "nm099997";
    await dataset(env, NEIGHBOR);
    await putKey(`${NEIGHBOR}/nemar-derivatives/${late}/x.json`);
    await fx.harness.records.put(`derivative-records/${NEIGHBOR}/${late}/x.json`, "{}");
    const publishedVersions = versionsOf(a.job);
    const publishedRecords = await keysOf(fx.harness.records, recordsPrefix(a.job));
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    // One entry a page: the first page of each prefix is A's kept folder alone, and truncated.
    seams.NEMAR_DERIVATIVE_PAGE_KEYS = 1;
    const answers = await syncUntilPurged(env, 6);
    expect(answers.at(-1)?.datasets_purging).toBe(0);
    expect(answers.every((r) => r.errored === 0)).toBe(true);
    expect(datasetVersions(FIXTURE)).toEqual(publishedVersions);
    expect(await recordsOfDataset(FIXTURE)).toEqual(publishedRecords);
    expect(standin.versionsOf(PUBLIC_BUCKET, `${NEIGHBOR}/nemar-derivatives/`)).toHaveLength(1);
    expect(await recordsOfDataset(NEIGHBOR)).toEqual([
      `derivative-records/${NEIGHBOR}/${late}/x.json`,
    ]);
  }, 120_000);

  test("a folder page that is empty but truncated is not the end of the prefix: the next page is read and its folder purged (MUTATION: read it as done)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    // S3 answers the first folder listing with no entry and more to come (an HTTP response fixture of that case).
    const realFetch = globalThis.fetch;
    let pages = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (
        req.method === "GET" &&
        url.searchParams.has("versions") &&
        url.searchParams.has("delimiter")
      ) {
        if (++pages === 1) {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><IsTruncated>true</IsTruncated><NextKeyMarker>${FIXTURE}/nemar-derivatives/!</NextKeyMarker></ListVersionsResult>`,
            { status: 200, headers: { "Content-Type": "application/xml" } },
          );
        }
      }
      return realFetch(input, init);
    }) as typeof fetch;
    let r: Counts;
    try {
      r = await sync(env);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(pages).toBeGreaterThan(1);
    expect([r.errored, r.datasets_purging]).toEqual([0, 0]);
    expect(versionsOf(job)).toEqual([]);
  }, 90_000);

  test("a candidate scan that fails still counts what is owed, and is errored, never read as nothing owed (MUTATION: count only after the work)", async () => {
    const env = envOf();
    await fixtureWithOrphan(env);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    const DB = wrapD1(env.DB, (statement) => {
      if (statement === PURGE_CANDIDATES_SQL) throw new Error("D1 unavailable");
    });
    const r = await sync({ ...env, DB });
    expect([r.errored, r.datasets_purging, r.objects_purged]).toEqual([1, 1, 0]);
  }, 90_000);

  test(`a dataset with a relocation lease live, or run out less than ${ORPHAN_LEASE_HEADROOM_SECONDS} seconds ago, is not purged until it has run out (MUTATION: drop the lease guard)`, async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    const before = versionsOf(job);
    const lease = (when: string) =>
      sql(
        env,
        `UPDATE compute_derivatives SET relocating_until = datetime('now', '${when}') WHERE dataset_id = ?1`,
        FIXTURE,
      );
    await lease(`-${ORPHAN_LEASE_HEADROOM_SECONDS - 30} seconds`);
    const r = await sync(env);
    expect([r.errored, r.datasets_purging, r.objects_purged]).toEqual([0, 1, 0]);
    expect(versionsOf(job)).toEqual(before);
    await lease(`-${ORPHAN_LEASE_HEADROOM_SECONDS + 30} seconds`);
    expect((await syncUntilPurged(env, 3)).at(-1)?.datasets_purging).toBe(0);
    expect(versionsOf(job)).toEqual([]);
  }, 90_000);

  test("a purge waits until the last address the dataset's stamps were handed has expired with the keying margin (MUTATION: drop the address wait)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    // An address handed out ten minutes ago is still live for fifty more.
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET product_signed_until = datetime('now', '+50 minutes') WHERE id = ?1",
      job.stampId,
    );
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    const owed = await owedOf(env, FIXTURE);
    expect(JSON.parse(owed[0]?.details as string)).toMatchObject({ source: "deletion" });
    expect(JSON.parse(owed[0]?.details as string).signed_until).not.toBeNull();
    const before = versionsOf(job);
    // The daily pass's own answer, and its one line: counts only.
    const r = await syncDerivatives(env);
    expect(r).toMatchObject({ datasets_purging: 1, objects_purged: 0 });
    expect(derivativesLogLine(r, "daily")?.line).toContain("datasets_purging=1 objects_purged=0");
    expect(versionsOf(job)).toEqual(before);
    // The address and its margin pass.
    await sql(
      env,
      `UPDATE audit_log SET details = json_set(details, '$.signed_until', datetime('now', '-${
        DIRECT_KEYING_MARGIN_MINUTES + 1
      } minutes')) WHERE action = ?1`,
      PURGE_OWED_AUDIT_ACTION,
    );
    expect((await syncUntilPurged(env, 3)).at(-1)?.datasets_purging).toBe(0);
    expect(versionsOf(job)).toEqual([]);
  }, 90_000);
});

describe("the record a deletion writes (card D8)", () => {
  test("a dataset with no signed stamp and no derivative row owes nothing; one whose pre-flight write fails is not deleted (MUTATION: swallow its failure)", async () => {
    const env = envOf();
    await dataset(env, FIXTURE);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    expect(await owedOf(env, FIXTURE)).toEqual([]);

    const job = await fixtureWithOrphan(env);
    const keys = await keysOf(pub(), publicPrefix(job));
    const versions = versionsOf(job);
    const DB = wrapD1(
      env.DB,
      () => undefined,
      (statements) => {
        if (statements[0]?.sql === PURGE_PREFLIGHT_SQL[0]) throw new Error("D1 unavailable");
      },
    );
    await expect(deleteDatasetCascade(DB, { ...env, DB }, FIXTURE, {})).rejects.toThrow(
      "the purge of its derivatives could not be recorded",
    );
    // Nothing was deleted: the dataset, its stamp and its folder stand.
    const row = await env.DB.prepare("SELECT 1 AS found FROM datasets WHERE dataset_id = ?1")
      .bind(FIXTURE)
      .first<{ found: number }>();
    expect(row?.found).toBe(1);
    expect(await sweptAt(job)).toBeNull();
    expect(keys.length).toBeGreaterThan(0);
    expect(await keysOf(pub(), publicPrefix(job))).toEqual(keys);
    expect(versionsOf(job)).toEqual(versions);
    expect(await owedOf(env, FIXTURE)).toEqual([]);
    // The pre-flight leaves nothing behind when it succeeds either.
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    const preflight = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?1")
      .bind(PURGE_PREFLIGHT_AUDIT_ACTION)
      .first<{ n: number }>();
    expect(preflight?.n).toBe(0);
    expect(await owedOf(env, FIXTURE)).toHaveLength(1);
  }, 90_000);

  test("the record is written in the D1 batch that removes the stamps: a batch that fails writes none, and the stamps stand (MUTATION: write the record before the batch)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    const DB = wrapD1(
      env.DB,
      () => undefined,
      (statements) => {
        if (statements.some((st) => st.sql === PURGE_OWE_SQL)) throw new Error("D1 unavailable");
      },
    );
    const result = await deleteDatasetCascade(DB, { ...env, DB }, FIXTURE, {});
    expect(result.steps.d1.success).toBe(false);
    expect(await owedOf(env, FIXTURE)).toEqual([]);
    const stamps = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE dataset_id = ?1",
    )
      .bind(FIXTURE)
      .first<{ n: number }>();
    expect(stamps?.n).toBeGreaterThan(0);
    expect(await sweptAt(job)).toBeNull();
  }, 90_000);

  test("an address raised while the repository and the objects were deleted is in the record, and the purge waits for it (interleaving A; MUTATION: write the record at step 0)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    // Step 2 reads the published rows: at that moment the stamp is handed an address that is live for an hour.
    const DB = wrapD1(env.DB, async (statement) => {
      if (statement === PUBLISHED_DERIVATIVES_SQL) {
        await sql(
          env,
          "UPDATE compute_pipeline_stamps SET product_signed_until = datetime('now', '+1 hour') WHERE id = ?1",
          job.stampId,
        );
      }
    });
    await deleteDatasetCascade(DB, { ...env, DB }, FIXTURE, {});
    const owed = await owedOf(env, FIXTURE);
    expect(owed).toHaveLength(1);
    const live = await env.DB.prepare(
      "SELECT json_extract(details, '$.signed_until') > datetime('now', '+50 minutes') AS live FROM audit_log WHERE id = ?1",
    )
      .bind(owed[0]?.id)
      .first<{ live: number }>();
    expect(live?.live).toBe(1);
    const before = versionsOf(job);
    const r = await sync(env);
    expect([r.datasets_purging, r.objects_purged]).toEqual([1, 0]);
    expect(versionsOf(job)).toEqual(before);
  }, 90_000);

  test("a dataset with nothing to purge at step 0 whose stamp is signed while steps 1 and 2 run still owes a purge (interleaving B; MUTATION: write the record at step 0)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    // No derivative row and no signed stamp as the deletion starts.
    await sql(env, "DELETE FROM compute_derivatives WHERE stamp_id = ?1", job.stampId);
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET product_signed_until = NULL WHERE id = ?1",
      job.stampId,
    );
    const DB = wrapD1(env.DB, async (statement) => {
      if (statement === PUBLISHED_DERIVATIVES_SQL) {
        await sql(
          env,
          `UPDATE compute_pipeline_stamps SET product_signed_until = datetime('now', '-${
            DIRECT_KEYING_MARGIN_MINUTES + 1
          } minutes') WHERE id = ?1`,
          job.stampId,
        );
      }
    });
    await deleteDatasetCascade(DB, { ...env, DB }, FIXTURE, {});
    expect(await owedOf(env, FIXTURE)).toHaveLength(1);
    expect((await syncUntilPurged(env, 3)).at(-1)?.datasets_purging).toBe(0);
    expect(versionsOf(job)).toEqual([]);
  }, 90_000);

  test("a dataset whose only trace is a signed stamp (an unkeyable product, no row) owes a purge, and its folder and runner file are purged (MUTATION: drop the stamp half of the record's rule)", async () => {
    const env = envOf();
    await dataset(env, FIXTURE);
    seams.NEMAR_SEPARATED_RECIPES = [{ recipe: "nemar-floor", recipe_version: CHECKED_VERSION }];
    const { job } = await runJob(env, {
      id: FIXTURE,
      recipeVersion: CHECKED_VERSION,
      runnerFile: JSON.stringify({ host_cores: 8 }),
      table: [
        [STORES[0] as string, "succeeded", null],
        [STORES[1] as string, "failed", "out_of_memory"],
      ],
    });
    expect((await sync(env)).derivative_unkeyable).toEqual({ transient_failure: 1 });
    expect(await rowOf(job)).toBeNull();
    expect(await keysOf(fx.harness.records, recordsPrefix(job))).toHaveLength(1);
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    expect(await owedOf(env, FIXTURE)).toHaveLength(1);
    expect((await syncUntilPurged(env, 3)).at(-1)?.datasets_purging).toBe(0);
    expect(datasetVersions(FIXTURE)).toEqual([]);
    expect(await recordsOfDataset(FIXTURE)).toEqual([]);
  }, 90_000);

  test("the backfill (migration 0203) records the deletions made before the purge existed: a derivative row's dataset, a deletion's audit row and a bulk delete's ids, never a live dataset, and never twice (MUTATION: drop the bulk delete ids)", async () => {
    const env = envOf();
    const job = await fixtureWithOrphan(env);
    const live = await dataset(env);
    // A deletion made before this card: the cascade ran, and no record was written.
    await deleteDatasetCascade(env.DB, env, FIXTURE, {});
    await sql(env, "DELETE FROM audit_log WHERE action = ?1", PURGE_OWED_AUDIT_ACTION);
    // Another, older one whose only trace is the admin route's audit row (its id in the details).
    await sql(
      env,
      "INSERT INTO audit_log (user_id, action, details) VALUES (NULL, 'dataset_deleted', ?1)",
      JSON.stringify({ dataset_id: "nm099995" }),
    );
    // A live dataset's audit row (a deletion that failed) names it: it is not recorded.
    await sql(
      env,
      "INSERT INTO audit_log (user_id, action, resource_type, resource_id, details) VALUES (NULL, 'dataset_deleted', 'dataset', ?1, 'not json')",
      live,
    );
    // A bulk delete (its ids in the details) of a dataset whose only trace was a signed stamp, gone with it.
    await sql(
      env,
      "INSERT INTO audit_log (user_id, action, resource_type, resource_id, details) VALUES (NULL, 'bulk_delete', 'dataset', ?1, ?2)",
      `nm099994,${live}`,
      JSON.stringify({ deleted: 1, failed: 1, ids: ["nm099994", live] }),
    );
    // A bulk delete row whose details are not JSON names nothing.
    await sql(
      env,
      "INSERT INTO audit_log (user_id, action, details) VALUES (NULL, 'bulk_delete', 'not json')",
    );
    // An audit row with no id and details that are not JSON names nothing.
    await sql(
      env,
      "INSERT INTO audit_log (user_id, action, details) VALUES (NULL, 'dataset_deleted', 'not json')",
    );
    // Migration 0203 is the statement, character for character, and it is what runs.
    const migration = readFileSync(
      join(import.meta.dir, "../src/db/migrations/0203_derivative_purge_backfill.sql"),
      "utf-8",
    )
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim()
      .replace(/;$/, "");
    expect(migration).toBe(PURGE_BACKFILL_SQL);
    await sql(env, migration);
    await sql(env, migration);
    expect(await owedOf(env, FIXTURE)).toHaveLength(1);
    expect(await owedOf(env, "nm099995")).toHaveLength(1);
    expect(await owedOf(env, "nm099994")).toHaveLength(1);
    expect(await owedOf(env, live)).toEqual([]);
    const answers = await syncUntilPurged(env, 3);
    expect(answers.at(-1)?.datasets_purging).toBe(0);
    expect(versionsOf(job)).toEqual([]);
  }, 90_000);
});

describe("the purge's bounds (card D8)", () => {
  test("the purge is counted in the worst case of a pass with retention, and the daily pass with the sweep and the purge fits the invocation (MUTATION: raise a bound)", () => {
    expect(purgeWorstCase(0)).toBe(0);
    expect(purgeWorstCaseD1(0)).toBe(0);
    expect([PURGE_DATASETS_PER_PASS, PURGE_STEPS_PER_DATASET]).toEqual([5, 30]);
    expect(purgeWorstCase(PURGE_DATASETS_PER_PASS)).toBe(457);
    expect(purgeWorstCaseD1(PURGE_DATASETS_PER_PASS)).toBe(157);
    // The daily pass with the purge is pinned in the sweep's bounds test above; the tick never purges.
    expect(derivativeTickWorstCase()).toBe(283);
    // The sweep's S3 tail, then the purge's, inside half of a scheduled event's 15 minutes.
    expect(
      ORPHAN_SWEEP_BUDGET_MS +
        2 * DERIVATIVE_REQUEST_TIMEOUT_MS +
        PURGE_BUDGET_MS +
        2 * DERIVATIVE_REQUEST_TIMEOUT_MS,
    ).toBeLessThanOrEqual((15 * 60 * 1000) / 2);
  });
});
