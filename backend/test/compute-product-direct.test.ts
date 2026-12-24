/**
 * The direct derivative store (plan derivative-store-direct, card D2; ADR 0175): a pipeline job's product
 * uploaded straight into the public S3 bucket at `{dataset}/nemar-derivatives/{folder}/` (its runner file into the
 * records bucket at `derivative-records/{dataset}/{folder}/`), keyed after its last address has expired, verified
 * by size and SHA-256 where it is, and published with no copy.
 *
 * Real stores and real routes, no mocks: the outputs and complete calls go through the REAL compute router (the
 * launcher's job token and the runner's lease, as a claimed runner job holds them), every sync through the REAL
 * admin route, over a real migrated database (bun:sqlite behind `realD1`), Miniflare's R2 through the Worker's
 * own bindings, and the one S3 stand-in (`helpers/compute-s3-standin.ts`) over the records, results and
 * derivatives buckets AND the public bucket (`nemar-dev`, versioned as `nemar` is), reached through the
 * signer's test global and the public bucket's test-only endpoint. The test plays the launcher (it PUTs to the
 * addresses it is handed, with the headers each one names) and a container's end (the job's state set with SQL
 * the table accepts, as `compute-derivatives.test.ts` does); NEMAR's own logic is never stood in for.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { Miniflare } from "miniflare";
import {
  findRecipe,
  recipeInputStoresPath,
  recipeRequiredOutputs,
} from "../../shared/compute-recipes";
import { DEFAULT_COMPUTE_POLICY } from "../../shared/contract/compute";
import { COMPUTE_JOB_TOKEN_HEADER } from "../../shared/contract/compute-launch";
import { RUNNER_LEASE_HEADER } from "../../shared/contract/compute-runner";
import { inputDigestV2, inputDigestV3 } from "../../shared/contract/derivatives";
import {
  buildPublicAccessPolicy,
  withExactDerivativeCarveOuts,
} from "../src/services/bucket-policy";
import { DIRECT_KEYING_MARGIN_MINUTES, syncDerivatives } from "../src/services/compute-derivatives";
import { readInputStores } from "../src/services/compute-input-stores";
import { CHECKSUM_RUNNER_VERSION } from "../src/services/compute-outputs";
import { dispatchPipelineJob, syncPipelineStamps } from "../src/services/compute-pipeline";
import { declaredKey, readJobProduct } from "../src/services/compute-product-location";
import { sha256Hex } from "../src/services/compute-records";
import { signComputeToken } from "../src/services/compute-tokens";
import { deleteDatasetCascade } from "../src/services/deletion";
import { deleteDatasetObjects, presignDerivativePut, s3OptionsFromEnv } from "../src/services/s3";
import { hashApiKey } from "../src/services/token";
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
import { setPolicy } from "./helpers/compute-seed";
import { seedUser } from "./helpers/compute-seed";
import {
  type GithubCompareStandin,
  startGithubCompareStandin,
} from "./helpers/github-compare-standin";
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

let fx: LifecycleFixture;
let users: Awaited<ReturnType<typeof seedComputeUsers>>;
let standin: ComputeS3Standin;
let github: GithubCompareStandin;
const admin = makeComputeApp();
const routes = makeRoutesApp();
const seams = globalThis as {
  NEMAR_GITHUB_API_URL?: string;
  NEMAR_ZARR_INDEX_BASE?: string;
  NEMAR_COMPUTE_S3_URL?: string;
  NEMAR_CHECKSUM_RUNNER_VERSION?: string;
  NEMAR_SEPARATED_RECIPES?: unknown;
  NEMAR_SIGNAL_RECIPES?: unknown;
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
  standin.log.length = 0;
  standin.clearFailures();
  standin.resetVersions();
  seams.NEMAR_CHECKSUM_RUNNER_VERSION = undefined;
  seams.NEMAR_SEPARATED_RECIPES = undefined;
  seams.NEMAR_SIGNAL_RECIPES = undefined;
  users = await seedComputeUsers(fx.harness.db);
}, COMPUTE_RESET_BUDGET_MS);

afterAll(async () => {
  github?.stop();
  seams.NEMAR_GITHUB_API_URL = previous.github;
  seams.NEMAR_ZARR_INDEX_BASE = previous.index;
  seams.NEMAR_COMPUTE_S3_URL = previous.s3;
  seams.NEMAR_CHECKSUM_RUNNER_VERSION = undefined;
  seams.NEMAR_SEPARATED_RECIPES = undefined;
  seams.NEMAR_SIGNAL_RECIPES = undefined;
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

const OFF: Partial<Bindings> = { COMPUTE_PRODUCT_DIRECT: undefined };

const enc = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

let seq = 0;
const freshId = () => `nm${String(40_000 + ++seq).padStart(6, "0")}`;

const sql = async (env: Bindings, text: string, ...binds: unknown[]) =>
  env.DB.prepare(text)
    .bind(...binds)
    .run();

/** A public EEG dataset whose Zarr copy is ready, of the license tier asked for (`attribution` by default). */
async function dataset(env: Bindings, tier = "attribution", id = freshId()): Promise<string> {
  await seedEegDataset(env, id, { owner: await seedUser(env.DB, {}) });
  github.tag(id, "v1.0.0", COMMIT);
  github.index(id, sizedServingIndex(COMMIT));
  await sql(
    env,
    `UPDATE datasets SET zarr_source_commit = ?1, zarr_status = 'ready', zarr_store_count = 3,
            license_tier = ?2, license = 'CC-BY-4.0', authors = 'Ada Lovelace; Alan Turing'
      WHERE dataset_id = ?3`,
    COMMIT,
    tier,
    id,
  );
  return id;
}

/** A dispatched runner job of `nemar-floor`, as a runner holds it after its claim: its lease and its token. */
interface Job {
  env: Bindings;
  id: string;
  jobId: string;
  stampId: number;
  version: string;
  /** The stamp's recipe version (the registry's floor unless a case sets another). */
  recipeVersion: string;
  token: string;
}

/** A version a case lists as `checked` (the global `NEMAR_SEPARATED_RECIPES`), which writes the runner file. */
const CHECKED_VERSION = "1.0.0-test-checked";
const checkedLists = () => {
  seams.NEMAR_SEPARATED_RECIPES = [{ recipe: "nemar-floor", recipe_version: CHECKED_VERSION }];
};

async function dispatchJob(
  env: Bindings,
  o: {
    id?: string;
    tier?: string;
    rerun?: boolean;
    recipeVersion?: string;
    signals?: boolean;
  } = {},
): Promise<Job> {
  await seedPipelinesAccount(env, { reuse: true });
  await fundPipelines(env);
  const id = o.id ?? (await dataset(env, o.tier));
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
    signals: o.signals === true,
  });
  return { env, id, jobId: r.jobId, stampId: r.stampId, version: r.version, recipeVersion, token };
}

/** A Zarr record of the job's run, version 2 (the lists in the record) or 3 (the lists in their own file). */
async function recordOf(
  job: Job,
  o: { v3?: boolean; storesText?: string; nemar?: Record<string, unknown> },
): Promise<string> {
  const rows = STORES.map((path) => ({
    path,
    group: "eeg",
    content_sha256: CONTENT,
    locations: LOCATIONS,
  }));
  const lists = { stores: STORES, stores_content: rows, stores_unread: [] };
  const digest = o.v3 ? await inputDigestV3(rows as never, []) : await inputDigestV2(rows as never);
  const storesFile =
    o.storesText === undefined
      ? undefined
      : { sha256: sha(enc(o.storesText)), bytes: enc(o.storesText).length };
  return recipeRecord({
    recipe: { id: "nemar-floor", version: job.recipeVersion },
    dataset: { id: job.id, version: job.version, source_commit: COMMIT },
    reader: READER,
    process: { build: "nemar-process-test", image_tag: "test" },
    input: {
      kind: "zarr",
      zarr_engine_version: "0.4.2",
      input_digest: digest,
      ...(o.v3 ? { input_digest_scheme: "nemar.input-digest.v3", stores_file: storesFile } : lists),
    },
    ...(o.nemar ?? {}),
  });
}

interface ProductOptions {
  /** Extra product files by path under `product/`, as bytes. */
  extra?: Array<[string, Uint8Array]>;
  v3?: boolean;
  recipeVersion?: string;
  nemar?: Record<string, unknown>;
  runnerFile?: string;
}

/** The job's outputs, every path as the launcher declares it (`product/...`), with their bytes. */
async function productOf(job: Job, o: ProductOptions = {}): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  let storesText: string | undefined;
  if (o.v3) {
    storesText = JSON.stringify({
      stores: STORES,
      stores_content: STORES.map((path) => ({
        path,
        group: "eeg",
        content_sha256: CONTENT,
        locations: LOCATIONS,
      })),
      stores_unread: [],
      stores_unread_rows: [],
      reader_locations: null,
    });
    files.set(recipeInputStoresPath(FLOOR), enc(storesText));
  }
  files.set(WANTED.record, enc(await recordOf(job, { ...o, storesText })));
  files.set(
    WANTED.table,
    enc(
      floorTable(STORES.map((p) => [p, "succeeded", null, null] as [string, string, null, null])),
    ),
  );
  files.set("product/sub-01_qc.json", enc(JSON.stringify({ n: 1, id: job.id })));
  files.set("product/sub-02_qc.json", enc(JSON.stringify({ n: 2, id: job.id })));
  files.set("product/sub-01_signal.bin", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  if (o.runnerFile !== undefined) files.set(RUNNER_FILE, enc(o.runnerFile));
  for (const [path, bytes] of o.extra ?? []) files.set(`product/${path}`, bytes);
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

interface OutputsReply {
  status: number;
  body: { uploads?: Upload[]; expires_at?: string; code?: string; field?: string };
}

const jobHeaders = (job: Job) => ({
  "Content-Type": "application/json",
  [COMPUTE_JOB_TOKEN_HEADER]: job.token,
  [RUNNER_LEASE_HEADER]: LEASE,
});

/** The launcher's outputs call, through the real compute router. */
async function outputs(
  job: Job,
  files: Map<string, Uint8Array>,
  o: { env?: Bindings; launcherVersion?: string; sizes?: Map<string, number> } = {},
): Promise<OutputsReply> {
  const launcher = launcherOf(job, files);
  const res = await routes(
    new Request(`http://api.test/compute/jobs/${job.jobId}/outputs`, {
      method: "POST",
      headers: jobHeaders(job),
      body: JSON.stringify({
        ...(o.launcherVersion === undefined ? {} : { launcher_version: o.launcherVersion }),
        outputs: [...files].map(([path, bytes]) => ({
          path,
          size: o.sizes?.get(path) ?? bytes.length,
          sha256: sha(bytes),
        })),
        launcher: [...launcher].map(([name, bytes]) => ({ name, size: bytes.length })),
      }),
    }),
    o.env ?? job.env,
  );
  return { status: res.status, body: (await res.json()) as OutputsReply["body"] };
}

/** PUT every file to its address, with exactly the headers the address names; the statuses, by path. */
async function upload(
  job: Job,
  files: Map<string, Uint8Array>,
  uploads: Upload[],
  body: (path: string, bytes: Uint8Array) => Uint8Array = (_p, b) => b,
): Promise<Map<string, number>> {
  const launcher = launcherOf(job, files);
  const statuses = new Map<string, number>();
  for (const u of uploads) {
    const bytes = u.path.startsWith("outputs/")
      ? (files.get(u.path.slice("outputs/".length)) as Uint8Array)
      : (launcher.get(u.path.slice("launcher/".length)) as Uint8Array);
    const res = await fetch(u.url, {
      method: "PUT",
      headers: u.headers ?? {},
      body: body(u.path, bytes),
    });
    await res.text();
    statuses.set(u.path, res.status);
  }
  return statuses;
}

async function complete(job: Job, env: Bindings = job.env): Promise<number> {
  const res = await routes(
    new Request(`http://api.test/compute/jobs/${job.jobId}/outputs/complete`, {
      method: "POST",
      headers: jobHeaders(job),
    }),
    env,
  );
  await res.text();
  return res.status;
}

/** The container's end: the job finished, its stamp synced by the real stamp sync. */
async function finish(job: Job): Promise<void> {
  await sql(
    job.env,
    "UPDATE compute_jobs SET state = 'finished', ended_at = datetime('now'), results_verified_at = datetime('now') WHERE id = ?1",
    job.jobId,
  );
  const sync = await syncPipelineStamps(job.env);
  if (sync.succeeded !== 1) throw new Error(`the stamp did not succeed: ${JSON.stringify(sync)}`);
  const held = await job.env.DB.prepare(
    "SELECT input_digest FROM compute_pipeline_stamps WHERE id = ?1",
  )
    .bind(job.stampId)
    .first<{ input_digest: string | null }>();
  // The record states its stores whole, so the stamp's coverage check stores its digest; a stamp without one
  // would be keyed by nothing here, so say so rather than patch it.
  if (held?.input_digest === null) throw new Error("the stamp stored no input digest");
}

/** The product a job uploaded, kept per job so `finish` can read the record back. */
const uploaded = new Map<string, Map<string, Uint8Array>>();
const productOfStamp = async (job: Job) => uploaded.get(job.jobId) as Map<string, Uint8Array>;

/** Rewind the stamp's addresses past the keying margin: the hour and the 15 minutes have passed. */
const addressesExpired = (job: Job) =>
  sql(
    job.env,
    `UPDATE compute_pipeline_stamps SET product_signed_until = datetime('now', '-${
      DIRECT_KEYING_MARGIN_MINUTES + 1
    } minutes') WHERE id = ?1`,
    job.stampId,
  );

/** A job declared, uploaded, completed and finished; its addresses expired unless `wait`. */
async function runJob(
  env: Bindings,
  o: ProductOptions & {
    id?: string;
    tier?: string;
    rerun?: boolean;
    launcherVersion?: string;
    wait?: boolean;
    body?: (path: string, bytes: Uint8Array) => Uint8Array;
  } = {},
): Promise<{ job: Job; files: Map<string, Uint8Array>; reply: OutputsReply }> {
  const job = await dispatchJob(env, o);
  const files = await productOf(job, o);
  uploaded.set(job.jobId, files);
  const reply = await outputs(job, files, { launcherVersion: o.launcherVersion });
  expect(reply.status).toBe(200);
  const statuses = await upload(job, files, reply.body.uploads as Upload[], o.body);
  expect([...statuses.values()].every((s) => s === 200)).toBe(true);
  expect(await complete(job)).toBe(200);
  await finish(job);
  if (o.wait !== true) await addressesExpired(job);
  return { job, files, reply };
}

interface Counts {
  status: number;
  [name: string]: unknown;
}

/** A sync through the real admin route. */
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
  return { status: res.status, ...((await res.json()) as Record<string, unknown>) };
}

interface Row {
  key: string;
  state: string;
  failure: string | null;
  copied: number;
  object_count: number;
  location: string | null;
  job_id: string;
  stamp_id: number;
  retention: string;
}

const rowOf = (env: Bindings, stampId: number) =>
  env.DB.prepare(
    "SELECT key, state, failure, copied, object_count, location, job_id, stamp_id, retention FROM compute_derivatives WHERE stamp_id = ?1",
  )
    .bind(stampId)
    .first<Row>();

const folderOf = (job: Job) =>
  `nemar-floor_${job.recipeVersion}_v${job.version.replace(/^v/, "")}_zarr_${job.jobId}`;
const publicPrefix = (job: Job) => `${job.id}/nemar-derivatives/${folderOf(job)}/`;
const recordsPrefix = (job: Job) => `derivative-records/${job.id}/${folderOf(job)}/`;

async function keysOf(bucket: R2Bucket, prefix: string): Promise<string[]> {
  return (await bucket.list({ prefix })).objects.map((o) => o.key).sort();
}

const bytesOf = async (bucket: R2Bucket, key: string): Promise<Uint8Array | null> => {
  const o = await bucket.get(key);
  return o === null ? null : new Uint8Array(await o.arrayBuffer());
};

/** The bucket a presigned address points into, from its path (`/<bucket>/<key>`). */
const bucketOfUrl = (url: string) => new URL(url).pathname.split("/")[1];

// --- The cases, in the card's order ------------------------------------------------------------------------------

describe("the world pins its stamps, never to the registry's version (card B6)", () => {
  test("a stamp is pinned to the grandfathered floor version with its own attempt, and pinning the registry's current version is refused (MUTATION: drop the guard)", async () => {
    const env = envOf();
    const job = await dispatchJob(env);
    const row = await env.DB.prepare(
      "SELECT recipe_version, attempt, rerun_of, signal_bytes FROM compute_pipeline_stamps WHERE id = ?1",
    )
      .bind(job.stampId)
      .first();
    expect(row).toEqual({
      recipe_version: GRANDFATHERED_FLOOR_VERSION,
      attempt: 1,
      rerun_of: 0,
      signal_bytes: null,
    });
    await expect(
      pinGrandfatheredFloor(env.DB, job.stampId, { version: FLOOR_TUPLE.version }),
    ).rejects.toThrow(/never pins the registry's current version/);
  });
});

describe("a pipeline product goes straight into the public store (card D2)", () => {
  test("(a) the outputs answer signs every product file into S3, the launcher files into results, after the stamp is raised", async () => {
    const env = envOf();
    const job = await dispatchJob(env);
    const files = await productOf(job);
    uploaded.set(job.jobId, files);
    const before = Date.now();
    const reply = await outputs(job, files);
    expect(reply.status).toBe(200);
    const uploads = reply.body.uploads as Upload[];
    // Every product file into the public bucket at its folder; the folder names the stamp's `v1.0.0` with one `v`.
    for (const [path] of files) {
      const u = uploads.find((x) => x.path === `outputs/${path}`) as Upload;
      const signedPath = decodeURIComponent(new URL(u.url).pathname);
      expect(bucketOfUrl(u.url)).toBe(PUBLIC_BUCKET);
      expect(signedPath).toContain(`_v1.0.0_zarr_${job.jobId}/`);
      expect(signedPath).not.toContain("_vv");
      expect(signedPath).toBe(
        `/${PUBLIC_BUCKET}/${job.id}/nemar-derivatives/nemar-floor_${GRANDFATHERED_FLOOR_VERSION}_v1.0.0_zarr_${job.jobId}/${path.slice("product/".length)}`,
      );
      expect(u.headers).toEqual({});
    }
    // The address signs the declared length: a longer body is refused by the store.
    const bin = uploads.find((x) => x.path === "outputs/product/sub-01_signal.bin") as Upload;
    const longer = await fetch(bin.url, { method: "PUT", body: new Uint8Array(9) });
    await longer.text();
    expect(longer.status).toBe(403);
    for (const u of uploads.filter((x) => x.path.startsWith("launcher/"))) {
      expect(bucketOfUrl(u.url)).toBe(HARNESS_BUCKETS.results);
    }
    // The stamp covers the last address issued: it holds exactly the addresses' expiry. That it is raised BEFORE any
    // address is signed is (a'')'s.
    const stamp = await env.DB.prepare(
      "SELECT product_signed_until FROM compute_pipeline_stamps WHERE id = ?1",
    )
      .bind(job.stampId)
      .first<{ product_signed_until: string }>();
    const until = Date.parse(`${stamp?.product_signed_until.replace(" ", "T")}Z`);
    expect(until).toBe(Date.parse(reply.body.expires_at as string));
    expect(until).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + 3600_000);
    // declared.json says where the product went.
    expect(await readJobProduct(env, job.jobId)).toEqual({
      product_location: publicPrefix(job),
      product_records: recordsPrefix(job),
      product_rule: "as_written",
    });
    // The launcher PUTs every file, and `complete` lists the public prefix and succeeds.
    const statuses = await upload(job, files, uploads);
    expect([...statuses.values()].every((s) => s === 200)).toBe(true);
    expect(await keysOf(fx.harness.results, `jobs/${job.jobId}/outputs/`)).toEqual([]);
    expect(await complete(job)).toBe(200);
  });

  test("(a'') a stamp that cannot be raised refuses the outputs request bad_state, and no address is signed", async () => {
    const env = envOf();
    const job = await dispatchJob(env);
    // The raise becomes a no-op: the outputs route must not sign an address the store's keying would not wait for.
    fx.harness.db.run(
      "CREATE TRIGGER test_no_raise BEFORE UPDATE OF product_signed_until ON compute_pipeline_stamps BEGIN SELECT RAISE(IGNORE); END",
    );
    try {
      const reply = await outputs(job, await productOf(job));
      expect([reply.status, reply.body.code, reply.body.uploads]).toEqual([
        409,
        "bad_state",
        undefined,
      ]);
      expect(standin.log.filter((e) => e.presigned)).toEqual([]);
      expect(await keysOf(pub(), `${job.id}/`)).toEqual([]);
      const stamp = await env.DB.prepare(
        "SELECT product_signed_until FROM compute_pipeline_stamps WHERE id = ?1",
      )
        .bind(job.stampId)
        .first<{ product_signed_until: string | null }>();
      expect(stamp?.product_signed_until).toBeNull();
      // The declaration was written first, as decision 3 orders, so a replay follows it and is refused the same.
      expect((await fx.harness.results.head(declaredKey(job.jobId))) !== null).toBe(true);
      expect((await outputs(job, await productOf(job))).body.code).toBe("bad_state");
    } finally {
      fx.harness.db.run("DROP TRIGGER test_no_raise");
    }
  });

  test("(a') complete lists the public prefix: a file not uploaded there is results_incomplete", async () => {
    const env = envOf();
    const job = await dispatchJob(env);
    const files = await productOf(job);
    const reply = await outputs(job, files);
    const uploads = (reply.body.uploads as Upload[]).filter(
      (u) => u.path !== "outputs/product/sub-01_qc.json",
    );
    await upload(job, files, uploads);
    expect(await complete(job)).toBe(409);
  });

  test("(b) a sync before product_signed_until + 15 minutes keys nothing and answers awaiting_addresses 1", async () => {
    const env = envOf();
    const { job } = await runJob(env, { wait: true });
    const r = await sync(env);
    expect(r.status).toBe(200);
    expect([r.created, r.awaiting_addresses, r.examined]).toEqual([0, 1, 0]);
    expect(await rowOf(env, job.stampId)).toBeNull();
    // Inside the 15-minute margin after the last address expired: still waiting.
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET product_signed_until = datetime('now', '-5 minutes') WHERE id = ?1",
      job.stampId,
    );
    const inside = await sync(env);
    expect([inside.created, inside.awaiting_addresses]).toEqual([0, 1]);
    expect(await rowOf(env, job.stampId)).toBeNull();
    // Past the margin: keyed.
    await addressesExpired(job);
    const past = await sync(env);
    expect([past.created, past.awaiting_addresses]).toEqual([1, 0]);
  });

  test("(b'') a stamp already skipped is not counted as awaiting its addresses, whatever its product_signed_until", async () => {
    const env = envOf();
    const { job } = await runJob(env, { wait: true });
    expect((await sync(env)).awaiting_addresses).toBe(1);
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET derivative_skip = 'recording_subset', derivative_skip_at = datetime('now') WHERE id = ?1",
      job.stampId,
    );
    const r = await sync(env);
    expect([r.awaiting_addresses, r.created, r.examined]).toEqual([0, 0, 0]);
  });

  test("(b') an object the manifest does not name, in the public folder or the records prefix, fails the first pass upload_mismatch", async () => {
    const env = envOf();
    for (const where of ["public", "records"] as const) {
      const { job } = await runJob(env);
      if (where === "public") await pub().put(`${publicPrefix(job)}stray.json`, "{}");
      else await fx.harness.records.put(`${recordsPrefix(job)}stray.json`, "{}");
      const r = await sync(env);
      expect([where, r.created, r.failed, r.verified]).toEqual([where, 1, 1, 0]);
      const row = (await rowOf(env, job.stampId)) as Row;
      expect([row.failure, row.copied]).toEqual(["upload_mismatch", 0]);
    }
  });

  test("(c) a sync after it keys the stamp, hashes every file, writes both descriptions and stores the row with no copy", async () => {
    const env = envOf();
    const { job, files } = await runJob(env);
    // The stamp sync read the record from the public bucket (`readFinishedRecord`): nothing is in results.
    expect(await keysOf(fx.harness.results, `jobs/${job.jobId}/outputs/`)).toEqual([]);
    standin.log.length = 0;
    const r = await sync(env);
    expect([r.created, r.stored, r.verified, r.failed, r.errored]).toEqual([
      1,
      1,
      files.size,
      0,
      0,
    ]);
    const row = (await rowOf(env, job.stampId)) as Row;
    expect([row.state, row.location, row.copied, row.object_count]).toEqual([
      "stored",
      null,
      files.size,
      files.size,
    ]);
    // Every public object holds the uploaded bytes: no redacted copy, no other object but the description.
    const keys = await keysOf(pub(), publicPrefix(job));
    expect(keys).toEqual(
      [...[...files.keys()].map((p) => p.slice("product/".length)), "derivative.json"]
        .map((p) => `${publicPrefix(job)}${p}`)
        .sort(),
    );
    for (const [path, bytes] of files) {
      expect(await bytesOf(pub(), `${publicPrefix(job)}${path.slice("product/".length)}`)).toEqual(
        bytes,
      );
    }
    const publicDoc = JSON.parse(
      new TextDecoder().decode(
        (await bytesOf(pub(), `${publicPrefix(job)}derivative.json`)) as Uint8Array,
      ),
    );
    const fullDoc = JSON.parse(
      new TextDecoder().decode(
        (await bytesOf(fx.harness.records, `${recordsPrefix(job)}derivative.json`)) as Uint8Array,
      ),
    );
    expect(publicDoc.format).toBe("nemar.derivative-public.v1");
    expect(fullDoc.format).toBe("nemar.derivative.v1");
    expect(fullDoc.location).toBe(publicPrefix(job));
    expect(fullDoc.SourceDatasets[0]).toMatchObject({
      id: job.id,
      license: "CC-BY-4.0",
      license_tier: "attribution",
    });
    expect(fullDoc.Attribution).toContain("Ada Lovelace; Alan Turing");
    expect(fullDoc.Attribution).toContain("CC-BY-4.0");
    expect(publicDoc.files).toHaveLength(files.size);
    expect(fullDoc.GeneratedBy.process).toBeDefined();
    expect(publicDoc.GeneratedBy.process).toBeUndefined();
    // No byte was copied.
    expect(standin.log.filter((e) => e.op === "CopyObject")).toEqual([]);
  });

  test("(d') the pass's byte budget: a file that would pass it waits for the next pass, never stored early", async () => {
    const env = envOf();
    const { job, files } = await runJob(env);
    // Each file is a few dozen bytes; a byte budget of 1 lets one file through a pass (a file over the budget is
    // hashed alone, in a pass of its own).
    const states: string[] = [];
    for (let pass = 0; pass < files.size; pass++) {
      const r = await syncDerivatives(env, { maxHashBytes: 1 });
      if (!r.available) throw new Error("the store is dark");
      expect(r.errored).toBe(0);
      const row = (await rowOf(env, job.stampId)) as Row;
      states.push(`${row.state}:${row.copied}`);
    }
    expect(states).toEqual([
      ...Array.from({ length: files.size - 1 }, (_, i) => `copying:${i + 1}`),
      `stored:${files.size}`,
    ]);
  });

  test("(d) a product larger than one pass's budget is stored over several passes, never early", async () => {
    const env = envOf();
    const { job, files } = await runJob(env);
    // One object unit a pass: the first pass lists (the listing always leaves room for one file) and hashes
    // one file, each later pass one more.
    const states: string[] = [];
    for (let pass = 0; pass < files.size; pass++) {
      const r = await sync(env, { max_objects: 1 });
      expect(r.errored).toBe(0);
      const row = (await rowOf(env, job.stampId)) as Row;
      states.push(`${row.state}:${row.copied}`);
    }
    expect(states).toEqual([
      ...Array.from({ length: files.size - 1 }, (_, i) => `copying:${i + 1}`),
      `stored:${files.size}`,
    ]);
  });

  test("(e) switch absent: the product goes to the results bucket and today's copy stores it under d/{key}/", async () => {
    const env = envOf(OFF);
    const { job, reply } = await runJob(env);
    for (const u of reply.body.uploads as Upload[]) {
      expect(bucketOfUrl(u.url)).toBe(HARNESS_BUCKETS.results);
    }
    expect(await readJobProduct(env, job.jobId)).toBeNull();
    const r = await sync(env);
    expect(r.stored).toBe(1);
    const row = (await rowOf(env, job.stampId)) as Row;
    expect(row.location).toBe(`d/${row.key}/`);
    expect(standin.log.some((e) => e.op === "CopyObject")).toBe(true);
    expect(await keysOf(pub(), `${job.id}/`)).toEqual([]);
  });

  test("(f) a noderiv and an unknown dataset, and a dataset made ineligible, go to the results bucket", async () => {
    const env = envOf();
    for (const tier of ["noderiv", "unknown"]) {
      const job = await dispatchJob(env, { tier });
      const reply = await outputs(job, await productOf(job));
      expect(reply.status).toBe(200);
      for (const u of reply.body.uploads as Upload[]) {
        expect(bucketOfUrl(u.url)).toBe(HARNESS_BUCKETS.results);
      }
    }
    const job = await dispatchJob(env);
    await sql(env, "UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1", job.id);
    const reply = await outputs(job, await productOf(job));
    for (const u of reply.body.uploads as Upload[]) {
      expect(bucketOfUrl(u.url)).toBe(HARNESS_BUCKETS.results);
    }
  });

  test("(g) a file whose bytes differ from its digest fails the row upload_mismatch, copied 0, its objects kept", async () => {
    const env = envOf();
    const flip = (path: string, bytes: Uint8Array) => {
      if (path !== "outputs/product/sub-01_signal.bin") return bytes;
      const out = Uint8Array.from(bytes);
      out[0] = (out[0] as number) ^ 1;
      return out;
    };
    const { job } = await runJob(env, { body: flip });
    const r = await sync(env);
    expect([r.created, r.failed, r.stored]).toEqual([1, 1, 0]);
    const row = (await rowOf(env, job.stampId)) as Row;
    expect([row.state, row.failure, row.copied]).toEqual(["failed", "upload_mismatch", 0]);
    const kept = await keysOf(pub(), publicPrefix(job));
    // A cleanup pass leaves them to the orphan sweep (card D4).
    await sync(env);
    expect(await keysOf(pub(), publicPrefix(job))).toEqual(kept);
    expect(kept.length).toBeGreaterThan(0);
  });

  test("(h) after (g), a cleanup pass with ten older failed copy rows still cleans them", async () => {
    const env = envOf();
    const flip = (path: string, bytes: Uint8Array) =>
      path === "outputs/product/sub-01_signal.bin" ? Uint8Array.from(bytes).reverse() : bytes;
    const { job } = await runJob(env, { body: flip });
    await sync(env);
    expect((await rowOf(env, job.stampId))?.failure).toBe("upload_mismatch");
    // The direct failed row is the OLDEST, so a cleanup that selected it would take its turn first.
    await sql(
      env,
      "UPDATE compute_derivatives SET created_at = datetime('now', '-10 days') WHERE stamp_id = ?1",
      job.stampId,
    );
    const kept = await keysOf(pub(), publicPrefix(job));
    expect(kept.length).toBeGreaterThan(0);
    const stamp = job.stampId;
    for (let i = 0; i < 10; i++) {
      const key = `${String(i).padStart(2, "0")}${"e".repeat(62)}`;
      await sql(
        env,
        `INSERT INTO compute_derivatives
           (key, dataset_id, version, recipe, recipe_version, engine, input, profile, input_digest, image_digest,
            job_id, stamp_id, object_count, bytes, state, failure, copied, ended_at, created_at, location)
         SELECT ?1, dataset_id, version, recipe, recipe_version, engine, input, profile, input_digest,
                image_digest, job_id, 1000 + ?2, 1, 1, 'failed', 'copy_failed', 1, datetime('now', '-3 days'),
                datetime('now', '-5 days'), 'd/' || ?1 || '/'
           FROM compute_derivatives WHERE stamp_id = ?3`,
        key,
        i,
        stamp,
      );
      await derivatives().put(`d/${key}/a.json`, "{}");
    }
    const r = await sync(env);
    expect(r.errored).toBe(0);
    expect(r.deleted).toBe(10);
    expect(await keysOf(derivatives(), "d/")).toEqual([]);
    expect(await keysOf(pub(), publicPrefix(job))).toEqual(kept);
  });

  test("(i) after (g), a later run of the same key restores the row with the new job's refs", async () => {
    const env = envOf();
    const flip = (path: string, bytes: Uint8Array) =>
      path === "outputs/product/sub-01_signal.bin" ? Uint8Array.from(bytes).reverse() : bytes;
    const first = await runJob(env, { body: flip });
    await sync(env);
    const failed = (await rowOf(env, first.job.stampId)) as Row;
    expect(failed.failure).toBe("upload_mismatch");
    const second = await runJob(env, { id: first.job.id, rerun: true });
    const r = await sync(env);
    expect(r.restored).toBe(1);
    const row = (await env.DB.prepare(
      "SELECT key, state, failure, copied, object_count, location, job_id, stamp_id, retention FROM compute_derivatives WHERE key = ?1",
    )
      .bind(failed.key)
      .first<Row>()) as Row;
    expect([row.job_id, row.stamp_id, row.location, row.state]).toEqual([
      second.job.jobId,
      second.job.stampId,
      null,
      "stored",
    ]);
    expect(await keysOf(pub(), publicPrefix(second.job))).toContain(
      `${publicPrefix(second.job)}derivative.json`,
    );
  });

  test("(j) a replay keeps the decision: direct after the switch is removed, results after it is set", async () => {
    const env = envOf();
    const job = await dispatchJob(env);
    const files = await productOf(job);
    expect((await outputs(job, files)).status).toBe(200);
    const replay = await outputs(job, files, { env: envOf(OFF) });
    expect(replay.status).toBe(200);
    const product = (replay.body.uploads as Upload[]).filter((u) =>
      u.path.startsWith("outputs/product/"),
    );
    expect(product.every((u) => bucketOfUrl(u.url) === PUBLIC_BUCKET)).toBe(true);

    const offJob = await dispatchJob(envOf(OFF));
    const offFiles = await productOf(offJob);
    expect((await outputs(offJob, offFiles)).status).toBe(200);
    const later = await outputs(offJob, offFiles, { env: envOf() });
    expect(later.status).toBe(200);
    expect(
      (later.body.uploads as Upload[]).every((u) => bucketOfUrl(u.url) === HARNESS_BUCKETS.results),
    ).toBe(true);
  });

  test("(k) a product path whose S3 key would pass 1,024 bytes is invalid_spec before any claim; the signer refuses other keys", async () => {
    const env = envOf();
    const job = await dispatchJob(env);
    // Three bytes a character: the results key stays under 1,024 bytes, the public key does not.
    const segment = "あ".repeat(100);
    const long = `${segment}/${segment}/${segment}/${"あ".repeat(16)}.json`;
    const files = await productOf(job, { extra: [[long, enc("{}")]] });
    const reply = await outputs(job, files);
    expect(reply.status).toBe(400);
    expect(reply.body.code).toBe("invalid_spec");
    const claimed = await env.DB.prepare("SELECT results_bytes FROM compute_jobs WHERE id = ?1")
      .bind(job.jobId)
      .first<{ results_bytes: number | null }>();
    expect(claimed?.results_bytes).toBeNull();
    // Off, the same path is fine in the results bucket (the refusal is the public key's).
    const off = await dispatchJob(envOf(OFF));
    expect((await outputs(off, await productOf(off, { extra: [[long, enc("{}")]] }))).status).toBe(
      200,
    );

    const options = s3OptionsFromEnv(env);
    const folder = folderOf(job);
    const ok = `${job.id}/nemar-derivatives/${folder}/a.json`;
    expect((await presignDerivativePut(options, ok, { expiresIn: 60 })).url).toContain(
      "X-Amz-Signature",
    );
    for (const bad of [
      `${job.id}/zarr/a.json`,
      `${job.id}/objects/a.json`,
      `${job.id}/nemar-derivatives/not_a_folder/a.json`,
      `${job.id}/nemar-derivatives/${folder}/`,
      `${job.id}/nemar-derivatives/${folder}/../x`,
      `xx/nemar-derivatives/${folder}/a.json`,
    ]) {
      await expect(presignDerivativePut(options, bad, { expiresIn: 60 })).rejects.toThrow();
    }
  });

  test("(l) a filtered sync stores only the named dataset; result links of a direct job carry product_location", async () => {
    const env = envOf();
    const a = await runJob(env);
    const b = await runJob(env);
    const r = await sync(env, { datasets: [a.job.id] });
    expect(r.stored).toBe(1);
    expect((await rowOf(env, a.job.stampId))?.state).toBe("stored");
    expect(await rowOf(env, b.job.stampId)).toBeNull();
    // The filter holds for copying rows too: key both (one object unit: the first row takes it), then a filtered
    // sync works only on the named one.
    const c = await runJob(env);
    const d = await runJob(env);
    await sync(env, { max_objects: 1, datasets: [b.job.id, c.job.id, d.job.id] });
    const before = (await rowOf(env, d.job.stampId)) as Row;
    expect(before.state).toBe("copying");
    const filtered = await sync(env, { datasets: [c.job.id] });
    expect(filtered.errored).toBe(0);
    const after = (await rowOf(env, d.job.stampId)) as Row;
    expect([after.state, after.copied]).toEqual([before.state, before.copied]);
    expect((await rowOf(env, c.job.stampId))?.state).toBe("stored");
    // A bad filter is refused by the route.
    expect((await sync(env, { datasets: [] })).status).toBe(400);
    expect((await sync(env, { datasets: ["NM1"] })).status).toBe(400);

    // The results route, as the job's owner (the pipelines account) reads it.
    const ownerKey = "cmp-pipelines-key-0123456789abcdef0123456789abcd";
    const owner = await seedPipelinesAccount(env, { reuse: true });
    await sql(
      env,
      "INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?1, ?2, ?3)",
      owner,
      await hashApiKey(ownerKey),
      ownerKey.slice(0, 8),
    );
    const res = await routes(
      new Request(`http://api.test/compute/jobs/${a.job.jobId}/results`, {
        headers: { Authorization: `Bearer ${ownerKey}` },
      }),
      env,
    );
    const body = (await res.json()) as {
      files?: Array<{ path: string; url: string }>;
      product_location?: string;
    };
    expect(res.status).toBe(200);
    expect(body.product_location).toBe(publicPrefix(a.job));
    expect((body.files ?? []).some((f) => f.path.startsWith("product/"))).toBe(false);
    expect((body.files ?? []).every((f) => bucketOfUrl(f.url) === HARNESS_BUCKETS.results)).toBe(
      true,
    );
  });

  test("(m) a deleted dataset's stored canary goes through the cleanup; a published folder survives deleteDatasetObjects and the carve-out stays", async () => {
    const env = envOf();
    const { job } = await runJob(env);
    await sync(env);
    expect((await rowOf(env, job.stampId))?.state).toBe("stored");
    // The cascade's D1 half dates the canary; its S3 half is skipped here, as the store's suites do.
    await deleteDatasetCascade(env.DB, { ...env, ENVIRONMENT: "production" }, job.id, {
      skipS3: true,
    });
    for (let pass = 0; pass < 6; pass++) await sync(env);
    expect((await rowOf(env, job.stampId))?.state).toBe("expired");
    expect(standin.versionsOf(PUBLIC_BUCKET, publicPrefix(job))).toEqual([]);
    expect(await keysOf(pub(), publicPrefix(job))).toEqual([]);
    expect(await keysOf(fx.harness.records, recordsPrefix(job))).toEqual([]);

    // A dev-owned dataset whose one derivative is published: its folder is spared, everything else goes, and
    // the policy is not written (its carve-out stays).
    const devId = "xx090123";
    await seedEegDataset(env, devId, { owner: await seedUser(env.DB, {}) });
    const folder = `nemar-floor_${GRANDFATHERED_FLOOR_VERSION}_v1.0.0_zarr_job_${"a".repeat(24)}`;
    await sql(
      env,
      `INSERT INTO compute_derivatives
         (key, dataset_id, version, recipe, recipe_version, engine, input, profile, input_digest, image_digest,
          job_id, stamp_id, object_count, bytes, state, retention, copied, stored_at, location)
       VALUES (?1, ?2, 'v1.0.0', 'nemar-floor', ?3, ?4, 'zarr', 'serving', ?5, ?6, ?7, 2000, 1, 1,
               'stored', 'published', 1, datetime('now'), NULL)`,
      "f".repeat(64),
      devId,
      GRANDFATHERED_FLOOR_VERSION,
      FLOOR_TUPLE.engine,
      `sha256:${"1".repeat(64)}`,
      `sha256:${"2".repeat(64)}`,
      `job_${"a".repeat(24)}`,
    );
    // Its stamp is not seeded, so migration 0196's trigger gave it `d/<key>/`; a row stored direct has none.
    await sql(env, "UPDATE compute_derivatives SET location = NULL WHERE key = ?1", "f".repeat(64));
    await pub().put(`${devId}/nemar-derivatives/${folder}/a.json`, "{}");
    await pub().put(`${devId}/objects/blob`, "x");
    standin.setBucketPolicy(PUBLIC_BUCKET, buildPublicAccessPolicy(PUBLIC_BUCKET, [devId]));
    standin.log.length = 0;
    const deleted = await deleteDatasetCascade(env.DB, env, devId);
    expect(await keysOf(pub(), `${devId}/`)).toEqual([
      `${devId}/nemar-derivatives/${folder}/a.json`,
    ]);
    expect(deleted.warnings.join(" ")).toContain("carve-out kept");
    expect(standin.log.some((e) => e.op === "GetBucketPolicy")).toBe(false);
    // One root that cannot be listed is named in the warnings, and the other is still cleared.
    await pub().put(`${devId}/objects/blob`, "x");
    standin.failWith({
      op: "ListObjectsV2",
      bucket: PUBLIC_BUCKET,
      status: 403,
      code: "AccessDenied",
    });
    const again = await deleteDatasetCascade(env.DB, env, devId);
    expect(again.steps.s3.failed.map((f) => f.key)).toEqual([`prepublish/${devId}/*`]);
    expect(again.warnings.join("\n")).toContain(`S3 deletion failed under prepublish/${devId}/*: `);
    expect(await keysOf(pub(), `${devId}/objects/`)).toEqual([]);
    // deleteDatasetObjects refuses a kept prefix that is not the dataset's own derivative folder.
    await expect(
      deleteDatasetObjects(s3OptionsFromEnv(env), devId, false, [`${devId}/objects/`]),
    ).rejects.toThrow("a kept prefix is not one of the dataset's derivative folders");
  });

  test("(n') CHECKSUM_RUNNER_VERSION is null until NP3's release: a launcher of any version is offered no checksum", async () => {
    expect(CHECKSUM_RUNNER_VERSION).toBeNull();
    const env = envOf();
    const job = await dispatchJob(env);
    const reply = await outputs(job, await productOf(job), { launcherVersion: "99.0.0" });
    expect(reply.status).toBe(200);
    expect(
      (reply.body.uploads as Upload[]).every((u) => Object.keys(u.headers ?? {}).length === 0),
    ).toBe(true);
  });

  test("(n) signed checksums: none below CHECKSUM_RUNNER_VERSION (hashed); with a new launcher every address names one, a wrong body is refused, the store verifies by HEAD", async () => {
    seams.NEMAR_CHECKSUM_RUNNER_VERSION = "2.0.0";
    const env = envOf();
    const old = await runJob(env, { launcherVersion: "1.9.0" });
    expect(
      (old.reply.body.uploads as Upload[]).every((u) => Object.keys(u.headers ?? {}).length === 0),
    ).toBe(true);
    standin.log.length = 0;
    expect((await sync(env)).stored).toBe(1);
    const reads = (op: string) =>
      standin.log.filter(
        (e) => e.op === op && e.bucket === PUBLIC_BUCKET && e.key?.endsWith(".bin"),
      );
    expect(reads("GetObject")).toHaveLength(1);

    const fresh = await dispatchJob(env);
    const files = await productOf(fresh);
    uploaded.set(fresh.jobId, files);
    const reply = await outputs(fresh, files, { launcherVersion: "2.0.0" });
    const product = (reply.body.uploads as Upload[]).filter((u) => u.path.startsWith("outputs/"));
    for (const u of product) {
      const bytes = files.get(u.path.slice("outputs/".length)) as Uint8Array;
      expect(u.headers).toEqual({
        "x-amz-checksum-sha256": createHash("sha256").update(bytes).digest("base64"),
      });
    }
    const bin = product.find((u) => u.path.endsWith(".bin")) as Upload;
    const wrong = await fetch(bin.url, {
      method: "PUT",
      headers: bin.headers,
      body: new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]),
    });
    await wrong.text();
    expect(wrong.status).toBe(400);
    await upload(fresh, files, reply.body.uploads as Upload[]);
    expect(await complete(fresh)).toBe(200);
    await finish(fresh);
    await addressesExpired(fresh);
    standin.log.length = 0;
    expect((await sync(env)).stored).toBe(1);
    expect(reads("GetObject")).toHaveLength(0);
    expect(reads("HeadObject")).toHaveLength(1);
  });

  test("(o) a 2 GiB product file from an old runner sends the job to the results bucket", async () => {
    const env = envOf();
    const job = await dispatchJob(env);
    const files = await productOf(job);
    const reply = await outputs(job, files, {
      sizes: new Map([["product/sub-01_signal.bin", 2 * 1024 ** 3]]),
    });
    expect(reply.status).toBe(200);
    expect(
      (reply.body.uploads as Upload[]).every((u) => bucketOfUrl(u.url) === HARNESS_BUCKETS.results),
    ).toBe(true);
  });

  test("(o') a replay of a direct job declaring a file over 1 GiB without signed checksums is refused bad_state", async () => {
    seams.NEMAR_CHECKSUM_RUNNER_VERSION = "2.0.0";
    const env = envOf();
    const job = await dispatchJob(env);
    const files = await productOf(job);
    const sizes = new Map([["product/sub-01_signal.bin", 2 * 1024 ** 3]]);
    const first = await outputs(job, files, { sizes, launcherVersion: "2.0.0" });
    expect(first.status).toBe(200);
    const bin = (first.body.uploads as Upload[]).find((u) => u.path.endsWith(".bin")) as Upload;
    expect(bucketOfUrl(bin.url)).toBe(PUBLIC_BUCKET);
    expect(Object.keys(bin.headers ?? {})).toEqual(["x-amz-checksum-sha256"]);
    // The same declaration, from a launcher that is not offered checksums: never signed without them.
    const replay = await outputs(job, files, { sizes, launcherVersion: "1.0.0" });
    expect([replay.status, replay.body.code, replay.body.uploads]).toEqual([
      409,
      "bad_state",
      undefined,
    ]);
    expect((await outputs(job, files, { sizes, launcherVersion: "2.0.0" })).status).toBe(200);
  });

  test("(p) a cleanup deletes every version and delete marker under the prefix", async () => {
    const env = envOf();
    const { job } = await runJob(env);
    await sync(env);
    // A retried upload's earlier body (a noncurrent version) and a delete marker, written as S3 clients do.
    const client = new AwsClient({
      accessKeyId: standin.accessKeyId,
      secretAccessKey: standin.secretAccessKey,
      service: "s3",
      region: "auto",
    });
    const url = (path: string) => `${standin.url}/${PUBLIC_BUCKET}/${publicPrefix(job)}${path}`;
    expect((await client.fetch(url("sub-01_qc.json"), { method: "PUT", body: "{}" })).status).toBe(
      200,
    );
    expect((await client.fetch(url("extra.json"), { method: "PUT", body: "{}" })).status).toBe(200);
    expect((await client.fetch(url("extra.json"), { method: "DELETE" })).status).toBe(204);
    const before = standin.versionsOf(PUBLIC_BUCKET, publicPrefix(job));
    expect(before.some((v) => v.deleteMarker)).toBe(true);
    expect(before.some((v) => !v.isLatest && !v.deleteMarker)).toBe(true);
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 minutes') WHERE stamp_id = ?1",
      job.stampId,
    );
    for (let pass = 0; pass < 6; pass++) expect((await sync(env)).errored).toBe(0);
    expect(standin.versionsOf(PUBLIC_BUCKET, publicPrefix(job))).toEqual([]);
    expect(await keysOf(pub(), publicPrefix(job))).toEqual([]);
  });

  test("(q) an unknown dataset goes direct only when POL1 carves out its derivative folder", async () => {
    const env = envOf();
    const carved = await dispatchJob(env, { tier: "unknown" });
    const open = await dispatchJob(env, { tier: "unknown" });
    standin.setBucketPolicy(
      PUBLIC_BUCKET,
      withExactDerivativeCarveOuts(buildPublicAccessPolicy(PUBLIC_BUCKET, []), PUBLIC_BUCKET, [
        carved.id,
      ]),
    );
    const a = await outputs(carved, await productOf(carved));
    const b = await outputs(open, await productOf(open));
    const into = (r: OutputsReply) =>
      new Set(
        (r.body.uploads as Upload[])
          .filter((u) => u.path.startsWith("outputs/"))
          .map((u) => bucketOfUrl(u.url)),
      );
    expect([...into(a)]).toEqual([PUBLIC_BUCKET]);
    expect([...into(b)]).toEqual([HARNESS_BUCKETS.results]);
  });

  test("(q') a license tier this code does not know needs the carve-out, as noderiv and unknown do (fails closed)", async () => {
    const env = envOf();
    const into = (r: OutputsReply) =>
      new Set(
        (r.body.uploads as Upload[])
          .filter((u) => u.path.startsWith("outputs/"))
          .map((u) => bucketOfUrl(u.url)),
      );
    const odd = await dispatchJob(env, { tier: "attributon" });
    expect([...into(await outputs(odd, await productOf(odd)))]).toEqual([HARNESS_BUCKETS.results]);
    const carved = await dispatchJob(env, { tier: "attributon" });
    standin.setBucketPolicy(
      PUBLIC_BUCKET,
      withExactDerivativeCarveOuts(buildPublicAccessPolicy(PUBLIC_BUCKET, []), PUBLIC_BUCKET, [
        carved.id,
      ]),
    );
    expect([...into(await outputs(carved, await productOf(carved)))]).toEqual([PUBLIC_BUCKET]);
    // Each of the four open tiers goes direct with no policy read at all.
    for (const tier of ["public", "attribution", "sharealike", "noncommercial"]) {
      const open = await dispatchJob(env, { tier });
      standin.log.length = 0;
      expect([tier, ...into(await outputs(open, await productOf(open)))]).toEqual([
        tier,
        PUBLIC_BUCKET,
      ]);
      expect(standin.log.some((e) => e.op === "GetBucketPolicy")).toBe(false);
    }
  });

  test("(r) a checked job whose public .json and .tsv files pass 64 MiB goes to the results bucket; the check reads no other kind", async () => {
    checkedLists();
    const env = envOf();
    const big = await dispatchJob(env, { recipeVersion: CHECKED_VERSION });
    const files = await productOf(big);
    const reply = await outputs(big, files, {
      sizes: new Map([["product/sub-01_qc.json", 65 * 1024 * 1024]]),
    });
    expect(
      (reply.body.uploads as Upload[]).every((u) => bucketOfUrl(u.url) === HARNESS_BUCKETS.results),
    ).toBe(true);

    const { job } = await runJob(env, {
      recipeVersion: CHECKED_VERSION,
      runnerFile: JSON.stringify({ threads: 8 }),
    });
    expect((await readJobProduct(env, job.jobId))?.product_rule).toBe("checked");
    standin.log.length = 0;
    expect((await sync(env)).stored).toBe(1);
    const gets = (suffix: string) =>
      standin.log.filter(
        (e) => e.op === "GetObject" && e.bucket === PUBLIC_BUCKET && e.key?.endsWith(suffix),
      ).length;
    // The binary file is headed and read once, to hash it, and never checked; a JSON file is read once, and those
    // bytes are both hashed and checked (no HEAD).
    const heads = (suffix: string) =>
      standin.log.filter(
        (e) => e.op === "HeadObject" && e.bucket === PUBLIC_BUCKET && e.key?.endsWith(suffix),
      ).length;
    expect([gets(".bin"), heads(".bin")]).toEqual([1, 1]);
    expect([gets("sub-02_qc.json"), heads("sub-02_qc.json")]).toEqual([1, 0]);
  });

  test("(s) an expired direct row is cleaned by cleanRow, not errored", async () => {
    const env = envOf();
    const { job } = await runJob(env);
    await sync(env);
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 minutes') WHERE stamp_id = ?1",
      job.stampId,
    );
    const r = await sync(env);
    expect([r.expired, r.errored]).toEqual([1, 0]);
    expect(r.deleted).toBeGreaterThan(0);
  });

  test("(s') an owner's takedown of a stored direct row expires it, and the cleanup deletes every version and its records", async () => {
    const env = envOf();
    const { job } = await runJob(env);
    await sync(env);
    const row = (await rowOf(env, job.stampId)) as Row;
    expect([row.state, row.location]).toEqual(["stored", null]);
    // A retried upload's earlier body: a noncurrent version the cleanup must also delete.
    const client = new AwsClient({
      accessKeyId: standin.accessKeyId,
      secretAccessKey: standin.secretAccessKey,
      service: "s3",
      region: "auto",
    });
    const res = await client.fetch(
      `${standin.url}/${PUBLIC_BUCKET}/${publicPrefix(job)}sub-01_qc.json`,
      { method: "PUT", body: "{}" },
    );
    expect(res.status).toBe(200);
    const taken = await admin(
      new Request(`http://api.test/admin/compute/derivatives/${row.key}/takedown`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${COMPUTE_KEYS.owner}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ category: "license" }),
      }),
      env,
    );
    expect(taken.status).toBe(200);
    let errored = 0;
    for (let pass = 0; pass < 5; pass++) errored += Number((await sync(env)).errored);
    expect(errored).toBe(0);
    expect((await rowOf(env, job.stampId))?.state).toBe("expired");
    expect(standin.versionsOf(PUBLIC_BUCKET, publicPrefix(job))).toEqual([]);
    expect(await keysOf(pub(), publicPrefix(job))).toEqual([]);
    expect(await keysOf(fx.harness.records, recordsPrefix(job))).toEqual([]);
  });

  test("(t) which versions go direct: ica b5 and floor b6 do not; floor b5 is stored as written; a checked version's runner file goes to records and a runner fact fails it; a vv version does not", async () => {
    const env = envOf();
    const into = (r: OutputsReply) =>
      new Set(
        (r.body.uploads as Upload[])
          .filter((u) => u.path.startsWith("outputs/"))
          .map((u) => bucketOfUrl(u.url)),
      );
    for (const [recipe, version] of [
      ["nemar-ica", "1.0.0-b5"],
      ["nemar-floor", "1.0.0-b6"],
    ]) {
      const job = await dispatchJob(env);
      await sql(
        env,
        "UPDATE compute_pipeline_stamps SET recipe = ?1, recipe_version = ?2 WHERE id = ?3",
        recipe,
        version,
        job.stampId,
      );
      expect([...into(await outputs(job, await productOf(job)))]).toEqual([
        HARNESS_BUCKETS.results,
      ]);
    }
    const vv = await dispatchJob(env);
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET version = 'vv1.0.0' WHERE id = ?1",
      vv.stampId,
    );
    expect([...into(await outputs(vv, await productOf(vv)))]).toEqual([HARNESS_BUCKETS.results]);

    // nemar-floor 1.0.0-b5 with thread counts in its record: stored as written, unchecked.
    const asWritten = await runJob(env, { nemar: { threads: 4, threadpools: { blas: 2 } } });
    expect((await sync(env)).stored).toBe(1);
    expect((await rowOf(env, asWritten.job.stampId))?.state).toBe("stored");

    // A checked version: its runner file signed into the records bucket; a thread count in a public file fails it.
    checkedLists();
    const checked = await runJob(env, {
      recipeVersion: CHECKED_VERSION,
      runnerFile: JSON.stringify({ threads: 8 }),
      nemar: { threads: 4 },
    });
    const runnerUpload = (checked.reply.body.uploads as Upload[]).find(
      (u) => u.path === `outputs/${RUNNER_FILE}`,
    ) as Upload;
    expect(bucketOfUrl(runnerUpload.url)).toBe(HARNESS_BUCKETS.records);
    expect(decodeURIComponent(new URL(runnerUpload.url).pathname)).toBe(
      `/${HARNESS_BUCKETS.records}/${recordsPrefix(checked.job)}desc-nemarfloor_runner.json`,
    );
    const r = await sync(env);
    expect(r.failed).toBe(1);
    // Failed with objects left, so the cleanup keeps selecting it (`CLEAN_ROWS_SQL` needs copied > 0).
    const failed = (await rowOf(env, checked.job.stampId)) as Row;
    expect([failed.failure, failed.copied > 0]).toEqual(["runner_facts_public", true]);
    expect(standin.versionsOf(PUBLIC_BUCKET, publicPrefix(checked.job))).toEqual([]);
    expect(await keysOf(pub(), publicPrefix(checked.job))).toEqual([]);
    expect(await keysOf(fx.harness.records, recordsPrefix(checked.job))).toEqual([
      `${recordsPrefix(checked.job)}desc-nemarfloor_runner.json`,
    ]);
  });

  test("(t') a runner fact found with the pass's delete budget used up is still cleaned: by the next passes, records kept", async () => {
    checkedLists();
    const env = envOf();
    const checked = await runJob(env, {
      recipeVersion: CHECKED_VERSION,
      runnerFile: JSON.stringify({ threads: 8 }),
      nemar: { threads: 4 },
    });
    // An ended copy row older than everything takes the pass's one delete before the runner fact is found.
    await sql(
      env,
      `INSERT INTO compute_derivatives
         (key, dataset_id, version, recipe, recipe_version, engine, input, profile, input_digest, image_digest,
          job_id, stamp_id, object_count, bytes, state, failure, copied, ended_at, created_at, location)
       VALUES (?1, ?2, 'v1.0.0', 'nemar-floor', ?3, ?4, 'zarr', 'serving', ?5, ?6, ?7, 3000, 1, 1,
               'failed', 'copy_failed', 1, datetime('now', '-3 days'), datetime('now', '-5 days'),
               'd/' || ?1 || '/')`,
      "9".repeat(64),
      checked.job.id,
      GRANDFATHERED_FLOOR_VERSION,
      FLOOR_TUPLE.engine,
      `sha256:${"1".repeat(64)}`,
      `sha256:${"2".repeat(64)}`,
      `job_${"b".repeat(24)}`,
    );
    await derivatives().put(`d/${"9".repeat(64)}/a.json`, "{}");
    const r = await syncDerivatives(env, { maxDeletes: 1 });
    if (!r.available) throw new Error("the store is dark");
    expect([r.failed, r.deleted]).toEqual([1, 1]);
    const failed = (await rowOf(env, checked.job.stampId)) as Row;
    expect([failed.failure, failed.copied > 0]).toEqual(["runner_facts_public", true]);
    // Nothing of its folder was deleted in that pass: it is still public, and the cleanup selects it.
    expect((await keysOf(pub(), publicPrefix(checked.job))).length).toBeGreaterThan(0);
    for (let pass = 0; pass < 4; pass++) expect((await sync(env)).errored).toBe(0);
    expect(standin.versionsOf(PUBLIC_BUCKET, publicPrefix(checked.job))).toEqual([]);
    expect(await keysOf(pub(), publicPrefix(checked.job))).toEqual([]);
    expect(await keysOf(fx.harness.records, recordsPrefix(checked.job))).toEqual([
      `${recordsPrefix(checked.job)}desc-nemarfloor_runner.json`,
    ]);
  });

  test("(t'') a checked job with more text files than one pass's budget is checked file by file, a pass's reads bounded", async () => {
    checkedLists();
    const env = envOf();
    const extra: Array<[string, Uint8Array]> = Array.from({ length: 6 }, (_, i) => [
      `sub-0${i + 3}_qc.json`,
      enc(JSON.stringify({ n: i + 3 })),
    ]);
    // The last text file in manifest order holds the runner fact.
    extra.push(["sub-99_qc.json", enc(JSON.stringify({ num_threads: 2 }))]);
    const { job, files } = await runJob(env, {
      recipeVersion: CHECKED_VERSION,
      runnerFile: JSON.stringify({ threads: 8 }),
      extra,
    });
    const reads: number[] = [];
    let failure: string | null = null;
    for (let pass = 0; pass < files.size + 1 && failure === null; pass++) {
      standin.log.length = 0;
      const r = await sync(env, { max_objects: 2 });
      expect(r.errored).toBe(0);
      reads.push(
        standin.log.filter(
          (e) => (e.op === "GetObject" || e.op === "HeadObject") && e.bucket === PUBLIC_BUCKET,
        ).length,
      );
      failure = ((await rowOf(env, job.stampId)) as Row).failure;
    }
    expect(failure).toBe("runner_facts_public");
    // At most two files a pass, each read once (a text file) or headed and read (another public file).
    expect(reads.length).toBeGreaterThan(3);
    expect(Math.max(...reads)).toBeLessThanOrEqual(4);
  });
});

describe("derivative signals in the store and the outputs route (card SIG1c; ADR 0176 decisions 8 and 11)", () => {
  const GIB = 1024 ** 3;
  const BZX = "sub-01/eeg/sub-01_task-rest_desc-nemarfloor_eeg.bzx";
  /** A small packed signal's bytes: the store never reads them, so their content is the test's. */
  const BZX_BYTES = new Uint8Array(Array.from({ length: 96 }, (_, i) => i));

  const signalOps = (op: string) =>
    standin.log.filter(
      (e) => e.op === op && e.bucket === PUBLIC_BUCKET && e.key?.endsWith(".bzx") === true,
    );

  /** The 30 GiB of int16 split across 120 EEG stores so each recording fits the floor's memory grant. */
  const thirtyGibIndex = () => ({
    source_commit: COMMIT,
    store_count: 120,
    stores: Array.from({ length: 120 }, (_, i) => ({
      path: `sub-${i}/eeg/sub-${i}_task-rest_eeg.edf`,
      zarr: `sub-${i}/eeg/sub-${i}_task-rest_eeg.zarr`,
      groups: [
        { name: "eeg_250hz", modality: "EEG", rate: 250, n_channels: 64, n_samples: 2_097_152 },
      ],
    })),
  });

  /**
   * A floor job over 30 GiB of int16: the registry's floor writes signals from 1.0.0-b6 on (card B6), so its claim
   * keeps the stores' bytes on the stamp, and the world's pin keeps them (`signals`), the case being about signals.
   */
  async function signalJob(env: Bindings): Promise<Job> {
    const id = await dataset(env);
    github.index(id, thirtyGibIndex());
    return await dispatchJob(env, { id, signals: true });
  }

  /** Ten declared signal files of 4.5 GiB, 45 GiB in all, each under the 5 GB a file. */
  const fortyFiveGib = () => {
    const extra: Array<[string, Uint8Array]> = [];
    const sizes = new Map<string, number>();
    for (let i = 0; i < 10; i++) {
      const path = `sub-${i}/eeg/sub-${i}_task-rest_desc-nemarfloor_eeg.bzx`;
      extra.push([path, BZX_BYTES]);
      sizes.set(`product/${path}`, 4.5 * GIB);
    }
    return { extra, sizes };
  };

  const resultsBytes = async (env: Bindings, jobId: string) =>
    (
      await env.DB.prepare("SELECT results_bytes FROM compute_jobs WHERE id = ?1")
        .bind(jobId)
        .first<{ results_bytes: number | null }>()
    )?.results_bytes;

  test("a .bzx from a launcher below CHECKSUM_RUNNER_VERSION sends the job to the results bucket, however small (MUTATION: drop the signal rule)", async () => {
    seams.NEMAR_CHECKSUM_RUNNER_VERSION = "2.0.0";
    const env = envOf();
    const job = await dispatchJob(env);
    const files = await productOf(job, { extra: [[BZX, BZX_BYTES]] });
    const reply = await outputs(job, files, { launcherVersion: "1.9.0" });
    expect(reply.status).toBe(200);
    const uploads = reply.body.uploads as Upload[];
    expect(uploads.every((u) => bucketOfUrl(u.url) === HARNESS_BUCKETS.results)).toBe(true);
    expect(uploads.every((u) => Object.keys(u.headers ?? {}).length === 0)).toBe(true);
    // The same product without the signal goes direct from that launcher: the .bzx alone decided it.
    const plain = await dispatchJob(env);
    const direct = await outputs(plain, await productOf(plain), { launcherVersion: "1.9.0" });
    const bin = (direct.body.uploads as Upload[]).find((u) => u.path.endsWith(".bin")) as Upload;
    expect(bucketOfUrl(bin.url)).toBe(PUBLIC_BUCKET);
  });

  test("a replay of a direct job declaring a .bzx without signed checksums is refused bad_state (MUTATION: drop the signal from the replay rule)", async () => {
    seams.NEMAR_CHECKSUM_RUNNER_VERSION = "2.0.0";
    const env = envOf();
    const job = await dispatchJob(env);
    const files = await productOf(job, { extra: [[BZX, BZX_BYTES]] });
    const first = await outputs(job, files, { launcherVersion: "2.0.0" });
    expect(first.status).toBe(200);
    const replay = await outputs(job, files, { launcherVersion: "1.0.0" });
    expect([replay.status, replay.body.code]).toEqual([409, "bad_state"]);
  });

  test("a .bzx over the pass's read budget is verified by one HEAD, never read, and does not count against the budget (MUTATION: hash it; count it; let it end a pass)", async () => {
    // The S3 stand-in holds real bytes, so a .bzx of gigabytes cannot be uploaded here: the size is simulated through
    // the budget, a 96-byte .bzx against a budget of one byte a pass. D2's test (o') covers a 2 GiB product file
    // signed with its checksum at the outputs route.
    seams.NEMAR_CHECKSUM_RUNNER_VERSION = "2.0.0";
    const env = envOf();
    // The store, with a read budget of one byte a pass: each other file takes a pass of its own (test (d')), and a
    // .bzx (96 bytes, over the budget) never ends a pass nor fills one. The manifest is in path order: one .bzx
    // starts the first pass and the file after it still fits (it adds nothing to the bytes read), and one ends the
    // last pass after a file that was hashed (it is not stopped by them): two passes fewer than files.
    const first = "aa/sub-00_task-rest_desc-nemarfloor_eeg.bzx";
    const last = "zz/sub-99_task-rest_desc-nemarfloor_eeg.bzx";
    const { job, files } = await runJob(env, {
      launcherVersion: "2.0.0",
      extra: [
        [first, BZX_BYTES],
        [last, BZX_BYTES],
      ],
    });
    standin.log.length = 0;
    let passes = 0;
    let row: Row | null = null; // the first pass keys the stamp and makes the row
    while (row?.state !== "stored" && passes < files.size) {
      const r = await syncDerivatives(env, { maxHashBytes: 1 });
      if (!r.available) throw new Error("the store is dark");
      expect(r.errored).toBe(0);
      passes++;
      row = await rowOf(env, job.stampId);
    }
    expect([row?.state, row?.copied, passes]).toEqual(["stored", files.size, files.size - 2]);
    expect(signalOps("GetObject")).toHaveLength(0);
    expect(signalOps("HeadObject")).toHaveLength(2);
  });

  test("a .bzx whose HEAD names no digest fails the row upload_mismatch and is never read back (MUTATION: fall back to hashing it)", async () => {
    seams.NEMAR_CHECKSUM_RUNNER_VERSION = "2.0.0";
    const env = envOf();
    const { job } = await runJob(env, { launcherVersion: "2.0.0", extra: [[BZX, BZX_BYTES]] });
    // The same bytes uploaded again through an address that signs no checksum: S3 holds no verified digest for them.
    const unsigned = await presignDerivativePut(
      s3OptionsFromEnv(env),
      `${publicPrefix(job)}${BZX}`,
      {
        expiresIn: 60,
      },
    );
    const put = await fetch(unsigned.url, { method: "PUT", body: BZX_BYTES });
    await put.text();
    expect(put.status).toBe(200);
    standin.log.length = 0;
    expect((await sync(env)).errored).toBe(0);
    const row = (await rowOf(env, job.stampId)) as Row;
    expect([row.state, row.failure]).toEqual(["failed", "upload_mismatch"]);
    expect(signalOps("GetObject")).toHaveLength(0);
    expect(signalOps("HeadObject")).toHaveLength(1);
  });

  test("a signal recipe's job over 30 GiB of int16 is bounded at 50 GiB: a 45 GiB product is accepted, 51 GiB is not, and the b5 floor's 20 GiB exactly refuses 45 (MUTATION: read the policy's bound alone; keep the b6 claim's signal bytes on a pinned b5 stamp)", async () => {
    seams.NEMAR_CHECKSUM_RUNNER_VERSION = "2.0.0";
    const env = envOf();
    const { extra, sizes } = fortyFiveGib();
    const job = await signalJob(env);
    const files = await productOf(job, { extra });
    const accepted = await outputs(job, files, { launcherVersion: "2.0.0", sizes });
    expect(accepted.status).toBe(200);

    const over = await signalJob(env);
    const overSizes = new Map(sizes);
    overSizes.set("product/sub-0/eeg/sub-0_task-rest_desc-nemarfloor_eeg.bzx", 4.5 * GIB + 6 * GIB);
    const refused = await outputs(over, await productOf(over, { extra }), {
      launcherVersion: "2.0.0",
      sizes: overSizes,
    });
    expect([refused.status, refused.body.code]).toEqual([413, "results_too_large"]);

    // The world's b5 floor writes no signals: its stamp keeps no signal bytes, so its bound is the policy's 20 GiB
    // exactly (the dispatch's sized index gave the registry's b6 claim 312,000,000 bytes, which the pin cleared).
    const plain = await dispatchJob(env);
    const kept = await env.DB.prepare(
      "SELECT signal_bytes FROM compute_pipeline_stamps WHERE id = ?1",
    )
      .bind(plain.stampId)
      .first<{ signal_bytes: number | null }>();
    expect(kept?.signal_bytes).toBeNull();
    const plainReply = await outputs(plain, await productOf(plain, { extra }), {
      launcherVersion: "2.0.0",
      sizes,
    });
    expect([plainReply.status, plainReply.body.code]).toEqual([413, "results_too_large"]);
  });

  test("a direct job's product bytes are not in the quota claim, its launcher files are; a replay a pre-deploy Worker claimed in full is accepted; a results-bucket job claims everything (MUTATION: claim the total; accept only the new figure on a replay)", async () => {
    seams.NEMAR_CHECKSUM_RUNNER_VERSION = "2.0.0";
    // A platform total of 1 GiB: a 45 GiB direct product still claims only its launcher's bytes.
    const env = envOf();
    await setPolicy(env.DB, users.owner, {
      resultLimits: { ...DEFAULT_COMPUTE_POLICY.resultLimits, maxStoredBytesTotal: GIB },
    });
    const { extra, sizes } = fortyFiveGib();
    const job = await signalJob(env);
    const files = await productOf(job, { extra });
    const reply = await outputs(job, files, { launcherVersion: "2.0.0", sizes });
    expect(reply.status).toBe(200);
    const launcherBytes = [...launcherOf(job, files).values()].reduce((n, b) => n + b.length, 0);
    expect(await resultsBytes(env, job.jobId)).toBe(launcherBytes);
    // A replay is the same claim, and only that.
    expect((await outputs(job, files, { launcherVersion: "2.0.0", sizes })).status).toBe(200);
    expect(await resultsBytes(env, job.jobId)).toBe(launcherBytes);
    // Across the deploy: a Worker from before this change claimed the whole declaration, the product included. The
    // same request replayed to this Worker is still the same request; any other claimed figure is not.
    const total =
      launcherBytes +
      [...files].reduce((n, [path, bytes]) => n + (sizes.get(path) ?? bytes.length), 0);
    await sql(env, "UPDATE compute_jobs SET results_bytes = ?1 WHERE id = ?2", total, job.jobId);
    expect((await outputs(job, files, { launcherVersion: "2.0.0", sizes })).status).toBe(200);
    expect(await resultsBytes(env, job.jobId)).toBe(total);
    await sql(
      env,
      "UPDATE compute_jobs SET results_bytes = ?1 WHERE id = ?2",
      total - 1,
      job.jobId,
    );
    const other = await outputs(job, files, { launcherVersion: "2.0.0", sizes });
    expect([other.status, other.body.code]).toEqual([409, "bad_state"]);
    // Back to this Worker's claim, so the platform total below holds only the launcher's bytes of this job.
    await sql(
      env,
      "UPDATE compute_jobs SET results_bytes = ?1 WHERE id = ?2",
      launcherBytes,
      job.jobId,
    );

    // With the switch off, first-party jobs claim every byte in the results bucket, even above the total.
    const off = envOf(OFF);
    const results = await signalJob(off);
    const resultsFiles = await productOf(results, { extra });
    const accepted = await outputs(results, resultsFiles, {
      env: off,
      launcherVersion: "2.0.0",
      sizes,
    });
    expect([accepted.status, accepted.body.code]).toEqual([200, undefined]);
    const resultsTotal =
      [...launcherOf(results, resultsFiles).values()].reduce((n, b) => n + b.length, 0) +
      [...resultsFiles].reduce((n, [path, bytes]) => n + (sizes.get(path) ?? bytes.length), 0);
    expect(await resultsBytes(off, results.jobId)).toBe(resultsTotal);
    // A small results-bucket job claims its outputs and its launcher's files together.
    const small = await dispatchJob(off);
    const smallFiles = await productOf(small);
    expect((await outputs(small, smallFiles, { env: off })).status).toBe(200);
    const all =
      [...smallFiles.values()].reduce((n, b) => n + b.length, 0) +
      [...launcherOf(small, smallFiles).values()].reduce((n, b) => n + b.length, 0);
    expect(await resultsBytes(off, small.jobId)).toBe(all);
  });
});

describe("the three readers read a direct job where its product went (card D2 decision 22)", () => {
  test("readFinishedRecord: the stamp of a direct job succeeds from the public bucket, never outputs_missing", async () => {
    const env = envOf();
    const { job } = await runJob(env);
    const stamp = await env.DB.prepare("SELECT state FROM compute_pipeline_stamps WHERE id = ?1")
      .bind(job.stampId)
      .first<{ state: string }>();
    expect(stamp).toEqual({ state: "succeeded" });
    expect(await keysOf(fx.harness.results, `jobs/${job.jobId}/outputs/`)).toEqual([]);
  });

  test("readInputStores: a version 3 direct job's per-store file is read from the public bucket", async () => {
    const env = envOf();
    const { job, files } = await runJob(env, { v3: true });
    const record = JSON.parse(new TextDecoder().decode(files.get(WANTED.record) as Uint8Array));
    const block = record.extensions.nemar.input;
    const product = await readJobProduct(env, job.jobId);
    const read = await readInputStores(fx.harness.results, FLOOR, job.jobId, block, undefined, {
      product,
      stores: env,
    });
    expect(read.kind).toBe("ok");
    // Without the product the results bucket is asked, and holds nothing.
    expect((await readInputStores(fx.harness.results, FLOOR, job.jobId, block)).kind).toBe(
      "refused",
    );
    // And the store keys it.
    expect((await sync(env)).stored).toBe(1);
  });

  test("readOutput: the run's reconciliation reads a direct job's table from the public bucket", async () => {
    const env = envOf();
    const { job } = await runJob(env);
    const run = await env.DB.prepare("SELECT outcome FROM compute_pipeline_stamps WHERE id = ?1")
      .bind(job.stampId)
      .first<{ outcome: string | null }>();
    expect(run?.outcome).not.toBe("table_missing");
    expect(run?.outcome).not.toBeNull();
  });
});
