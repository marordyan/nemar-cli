/**
 * In production a stored derivative is kept (ADR 0174, plan derivative-store-direct card K1), against NEMAR's REAL
 * store: the real dispatch, stamp sync, derivative sync, promotion route, daily pass and dataset deletion, over a
 * real migrated database (bun:sqlite behind `realD1`), Miniflare's R2 for the derivatives bucket and the one real
 * S3-interface stand-in for the server-side copy, as `compute-derivatives.test.ts` builds them. What is played is
 * a container's end: a job's product and the launcher's manifest are written to the results bucket and its state
 * is set with SQL the table accepts. Time is played the way that suite plays it: a row's own timestamps, its date
 * included when it has one, are moved back with SQL, since the database's clock cannot be moved; so a production
 * row that a regression dated would be due at the pass 31 days on.
 *
 * What is pinned: in production (`ENVIRONMENT` exactly "production") storing and superseding date no row, so a
 * canary and a superseded `catalog` row are still `stored`, with their objects, after a daily pass 31 days on; a
 * deleted dataset's rows are still dated by the deletion, then expired and cleaned by the next pass; staging
 * (`development`) dates a canary 30 days and expires it as ADR 0123 decision 5 says; migration 0195 clears a
 * live row's date and keeps a deleted dataset's; and the owner's takedown (card K2, ADR 0174 amendment of
 * 2026-12-10) dates one row, which the next daily pass expires and cleans and no later stamp of its key restores,
 * audited as the full key and `{category, reference}`, while an administrator who is not the owner is refused
 * before any row is read, a row with a DOI, a `published`, a `failed` and an ended row are refused `not_removable`,
 * a body with free text is refused, and a staging supersede does not put off a takedown's date.
 *
 * A row is promoted only once it is relocated into its folder of the public bucket (card D3): a case that raises a
 * row relocates it first through the real admin route, under a staging-shaped Worker whose public bucket is the S3
 * stand-in (`nemar-dev`, versioned); production drops the test endpoint, so a production-shaped Worker here has no
 * public bucket configured, and the folder of a relocated row it ends is cleaned by a staging-shaped pass.
 *
 * Every case that names a MUTATION is held by that line: remove it and the case fails.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { findRecipe, recipeRequiredOutputs } from "../../shared/compute-recipes";
import { resultsLauncherKey, resultsOutputKey } from "../../shared/contract/compute-launch";
import {
  CANARY_DAYS,
  SUPERSEDED_GRACE_DAYS,
  derivativePublicPrefix,
  inputDigestV2,
} from "../../shared/contract/derivatives";
import {
  COPYING_ROWS_SQL,
  derivativeSql,
  runComputeDerivativesCron,
  syncDerivatives,
  takedownStatements,
} from "../src/services/compute-derivatives";
import { dispatchPipelineJob, syncPipelineStamps } from "../src/services/compute-pipeline";
import { sha256Hex } from "../src/services/compute-records";
import { deleteDatasetCascade } from "../src/services/deletion";
import type { Bindings } from "../src/types/bindings";
import {
  COMPUTE_KEYS,
  type ComputeWho,
  makeComputeApp,
  seedComputeUsers,
} from "./helpers/compute-app";
import { COMPUTE_RESET_BUDGET_MS, HARNESS_BUCKETS } from "./helpers/compute-harness";
import { type LifecycleFixture, startLifecycleFixture } from "./helpers/compute-lifecycle-fixture";
import {
  GRANDFATHERED_FLOOR_VERSION,
  fundPipelines,
  pinGrandfatheredFloor,
  recipeRecord,
  seedEegDataset,
  seedPipelinesAccount,
} from "./helpers/compute-pipeline-fixture";
import { type ComputeS3Standin, startComputeS3Standin } from "./helpers/compute-s3-standin";
import { seedUser } from "./helpers/compute-seed";
import { nextTestDatasetId } from "./helpers/fixture-ids";
import {
  type GithubCompareStandin,
  startGithubCompareStandin,
} from "./helpers/github-compare-standin";
import { MIGRATIONS_DIR } from "./helpers/miniflare-d1";
import { keepMiniflareForFile, startMiniflare } from "./helpers/miniflare-lifecycle";
import { retryInfrastructure } from "./helpers/neurobagel-harness";
import { sizedServingIndex } from "./helpers/serving-index-fixture";

// --- The world -------------------------------------------------------------------------------------------------

const DERIVATIVES_BUCKET = "nemar-compute-derivatives";
/** The public bucket a relocation writes into (versioned, as `nemar` is). */
const PUBLIC_BUCKET = "nemar-dev";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const READER = "eegprep-lean@0.3.1+89abcdef0123456789abcdef0123456789abcdef";
const STORES = ["sub-01/eeg/sub-01_task-rest_eeg.edf", "sub-02/eeg/sub-02_task-rest_eeg.edf"];
const ROWS = STORES.map((path) => ({
  path,
  group: "eeg",
  content_sha256: "ab".repeat(32),
  locations: "cd".repeat(32),
}));
const ADMIN = { kind: "admin", userId: 1 } as const;
/** Each product is the record, the table and three files; the store adds `derivative.json`. */
const OBJECTS = 6;

let fx: LifecycleFixture;
let derivatives: R2Bucket;
let publicBucket: R2Bucket;
let standin: ComputeS3Standin;
let github: GithubCompareStandin;
const handle = makeComputeApp();
const seams = globalThis as {
  NEMAR_GITHUB_API_URL?: string;
  NEMAR_ZARR_INDEX_BASE?: string;
  NEMAR_COMPUTE_S3_URL?: string;
};
const previous = {
  github: seams.NEMAR_GITHUB_API_URL,
  index: seams.NEMAR_ZARR_INDEX_BASE,
  s3: seams.NEMAR_COMPUTE_S3_URL,
};

const derivativesHost = keepMiniflareForFile({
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
          const bucket = (await mf.getR2Bucket("COMPUTE_DERIVATIVES")) as unknown as R2Bucket;
          const pub = (await mf.getR2Bucket("PUBLIC")) as unknown as R2Bucket;
          await bucket.list({ limit: 1 });
          await pub.list({ limit: 1 });
          return { bucket, pub };
        },
      ),
    ),
  probe: ({ bucket }) => bucket.list({ limit: 1 }),
});
/** What the S3 interface serves, read on every request: refreshed before each test. */
const standinBuckets: Record<string, R2Bucket> = {};

function useLiveBuckets(): void {
  derivatives = derivativesHost.current.bucket;
  publicBucket = derivativesHost.current.pub;
  standinBuckets[PUBLIC_BUCKET] = publicBucket;
  standinBuckets[HARNESS_BUCKETS.records] = fx.harness.records;
  standinBuckets[HARNESS_BUCKETS.results] = fx.harness.results;
  standinBuckets[DERIVATIVES_BUCKET] = derivatives;
}

async function emptyDerivatives(): Promise<void> {
  for (const bucket of [derivatives, publicBucket]) {
    let cursor: string | undefined;
    do {
      const listed = await bucket.list({ cursor });
      const keys = listed.objects.map((o) => o.key);
      if (keys.length > 0) await bucket.delete(keys);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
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
    buckets: standinBuckets,
    versioned: [PUBLIC_BUCKET],
  });
  seams.NEMAR_COMPUTE_S3_URL = standin.url;
}, 120_000);

beforeEach(async () => {
  github.reset();
  await fx.reset();
  useLiveBuckets();
  await emptyDerivatives();
  standin.log.length = 0;
  standin.clearFailures();
  standin.resetVersions();
  await seedComputeUsers(fx.harness.db);
}, COMPUTE_RESET_BUDGET_MS);

afterAll(async () => {
  github?.stop();
  seams.NEMAR_GITHUB_API_URL = previous.github;
  seams.NEMAR_ZARR_INDEX_BASE = previous.index;
  seams.NEMAR_COMPUTE_S3_URL = previous.s3;
  standin?.stop();
  await fx?.dispose();
}, 30_000);

/** Staging's Worker runs as `development`; the store is bound. */
const stagingEnv = (over: Partial<Bindings> = {}): Bindings =>
  fx.env({
    ENVIRONMENT: "development",
    COMPUTE_RUNNERS_ENABLED: "1",
    COMPUTE_DERIVATIVES: derivatives,
    COMPUTE_DERIVATIVES_BUCKET_NAME: DERIVATIVES_BUCKET,
    // The public bucket, through the stand-in's test endpoint (a staging-shaped Worker honors it).
    S3_BUCKET: PUBLIC_BUCKET,
    AWS_REGION: "auto",
    AWS_ACCESS_KEY_ID: standin.accessKeyId,
    AWS_SECRET_ACCESS_KEY: standin.secretAccessKey,
    S3_ENDPOINT_URL: `${standin.url}/${PUBLIC_BUCKET}`,
    ...over,
  });

/**
 * Production, with `COMPUTE_DERIVATIVES_CRON` off: the daily pass is retention only, storing is by hand. Production
 * drops the test endpoint, so no public bucket is configured here: nothing it does can reach a real S3 host.
 */
const productionEnv = (): Bindings =>
  stagingEnv({
    ENVIRONMENT: "production",
    S3_BUCKET: undefined,
    AWS_REGION: undefined,
    AWS_ACCESS_KEY_ID: undefined,
    AWS_SECRET_ACCESS_KEY: undefined,
    S3_ENDPOINT_URL: undefined,
  });

/** A public EEG dataset whose Zarr copy is ready and whose tag and index name `COMMIT`. */
async function dataset(): Promise<string> {
  const id = nextTestDatasetId("nm");
  const env = stagingEnv();
  await seedEegDataset(env, id, { owner: await seedUser(env.DB, {}) });
  github.tag(id, "v1.0.0", COMMIT);
  github.index(id, sizedServingIndex(COMMIT));
  await env.DB.prepare(
    "UPDATE datasets SET zarr_source_commit = ?1, zarr_status = 'ready', zarr_store_count = 3 WHERE dataset_id = ?2",
  )
    .bind(COMMIT, id)
    .run();
  return id;
}

/** A newer version of a dataset, taggable and readable by the same Zarr copy. */
async function newerVersion(id: string, version: string): Promise<void> {
  await stagingEnv()
    .DB.prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
       VALUES (?1, ?2, ?3, 'ezid', '2026-06-01 00:00:00')`,
    )
    .bind(id, version, `10.82901/nemar.${id}.v${version}`)
    .run();
  github.tag(id, `v${version}`, COMMIT);
}

const enc = (text: string) => new TextEncoder().encode(text);

/**
 * A Zarr run of `nemar-floor` on the dataset's newest version, dispatched for real, finished, and its stamp synced
 * by the real sync. Returns its stamp. `rerun`: an administrator's rerun of a tuple whose stamp already succeeded.
 */
async function zarrJob(id: string, rerun = false): Promise<number> {
  const env = stagingEnv();
  await seedPipelinesAccount(env, { reuse: true });
  await fundPipelines(env);
  const r = await dispatchPipelineJob(env, {
    recipe: "nemar-floor",
    datasetId: id,
    actor: ADMIN,
    executor: "runner",
    ...(rerun ? { rerun: true } : {}),
  });
  if (!r.ok) throw new Error(`not dispatched: ${r.code}`);
  await pinGrandfatheredFloor(env.DB, r.stampId, { rerun });
  const record = recipeRecord({
    recipe: { id: "nemar-floor", version: GRANDFATHERED_FLOOR_VERSION },
    dataset: { id, version: r.version, source_commit: COMMIT },
    reader: READER,
    process: { build: "nemar-process-test", image_tag: "test" },
    input: {
      kind: "zarr",
      zarr_engine_version: "0.4.2",
      input_digest: await inputDigestV2(ROWS as never),
      stores: STORES,
      stores_content: ROWS,
      stores_unread: [],
    },
  });
  const floor = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
  const wanted = recipeRequiredOutputs(floor);
  const table = `${[
    "path\tdatatype\tstatus\tcode\tstep\tdetail",
    ...STORES.map((p) => `${p}\teeg\tsucceeded\tn/a\tn/a\tn/a`),
  ].join("\n")}\n`;
  const files = new Map<string, string>([
    [wanted.record, record],
    [wanted.table, table],
  ]);
  for (let n = 1; n <= OBJECTS - 3; n++) {
    files.set(`product/sub-0${n}_qc.json`, JSON.stringify({ n, id }));
  }
  const manifest: Array<{ path: string; size: number; sha256: string }> = [];
  for (const [path, text] of files) {
    const bytes = enc(text);
    await fx.harness.results.put(resultsOutputKey(r.jobId, path), bytes);
    manifest.push({ path, size: bytes.length, sha256: await sha256Hex(bytes) });
  }
  await fx.harness.results.put(
    resultsLauncherKey(r.jobId, "manifest.json"),
    enc(JSON.stringify({ job_id: r.jobId, files: manifest })),
  );
  await env.DB.prepare(
    "UPDATE compute_jobs SET state = 'finished', ended_at = datetime('now') WHERE id = ?1",
  )
    .bind(r.jobId)
    .run();
  const sync = await syncPipelineStamps(env);
  if (sync.succeeded !== 1) throw new Error(`the stamp did not succeed: ${JSON.stringify(sync)}`);
  // The stamp keeps the record's digest only when its own coverage check shows the record whole; the store
  // repeats every check itself, so the digest is set here as the column holds it.
  await env.DB.prepare(
    "UPDATE compute_pipeline_stamps SET input_digest = ?1 WHERE id = ?2 AND input_digest IS NULL",
  )
    .bind(await inputDigestV2(ROWS as never), r.stampId)
    .run();
  return r.stampId;
}

interface Der {
  key: string;
  dataset_id: string;
  state: string;
  retention: string;
  stored_at: string | null;
  superseded_at: string | null;
  expires_at: string | null;
}

const rowOfStamp = async (env: Bindings, stampId: number): Promise<Der> =>
  (await env.DB.prepare("SELECT * FROM compute_derivatives WHERE stamp_id = ?1")
    .bind(stampId)
    .first<Der>()) as Der;

const rowOf = async (env: Bindings, key: string): Promise<Der> =>
  (await env.DB.prepare("SELECT * FROM compute_derivatives WHERE key = ?1")
    .bind(key)
    .first<Der>()) as Der;

/** The objects of a row where its files are: under d/{key}/, or, once relocated, in its public folder. */
const keysUnder = async (key: string): Promise<string[]> => {
  const row = await stagingEnv()
    .DB.prepare(
      "SELECT dataset_id, recipe, recipe_version, version, input, job_id, location FROM compute_derivatives WHERE key = ?1",
    )
    .bind(key)
    .first<Record<string, string | null>>();
  if (row === null || row.location !== null) {
    return (await derivatives.list({ prefix: `d/${key}/` })).objects.map((o) => o.key);
  }
  const prefix = derivativePublicPrefix({
    dataset: row.dataset_id as string,
    recipe: row.recipe as string,
    recipe_version: row.recipe_version as string,
    version: row.version as string,
    input: row.input as string,
    job_id: row.job_id as string,
  });
  return (await publicBucket.list({ prefix })).objects.map((o) => o.key);
};

const sql = (env: Bindings, text: string, ...binds: unknown[]) =>
  env.DB.prepare(text)
    .bind(...binds)
    .run();

/** Days between two columns of a row, on SQLite's one clock. */
const daysBetween = async (env: Bindings, key: string, later: string, earlier: string) =>
  Math.round(
    (
      (await env.DB.prepare(
        `SELECT julianday(${later}) - julianday(${earlier}) AS days FROM compute_derivatives WHERE key = ?1`,
      )
        .bind(key)
        .first<{ days: number }>()) as { days: number }
    ).days,
  );

/** One stored derivative of the stamp, stored by a by-hand sync (the admin route's) in `env`. */
async function storeIn(env: Bindings, stampId: number): Promise<Der> {
  const r = await syncDerivatives(env);
  if (!r.available) throw new Error("the store is dark");
  const row = await rowOfStamp(env, stampId);
  expect(row).toMatchObject({ state: "stored", retention: "canary" });
  return row;
}

async function promote(key: string, who: ComputeWho, klass: string, env: Bindings) {
  const res = await handle(
    new Request(`http://api.test/admin/compute/derivatives/${key}/retention`, {
      method: "POST",
      headers: { Authorization: `Bearer ${COMPUTE_KEYS[who]}`, "Content-Type": "application/json" },
      body: JSON.stringify({ class: klass }),
    }),
    env,
  );
  return res.status;
}

/**
 * Relocate a stored row into its folder of the public bucket through the real admin route, until it is done (card
 * D3), under a staging-shaped Worker: only a relocated row is promoted. Its dataset is given an open license first,
 * as a relocation without a carve-out requires (ADR 0175 decision 8). The row's dates are not touched.
 */
async function relocated(key: string): Promise<void> {
  const env = stagingEnv();
  await sql(
    env,
    `UPDATE datasets SET license_tier = 'attribution'
      WHERE dataset_id = (SELECT dataset_id FROM compute_derivatives WHERE key = ?1)`,
    key,
  );
  for (let call = 0; call < 10; call++) {
    const res = await handle(
      new Request(`http://api.test/admin/compute/derivatives/${key}/relocate`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${COMPUTE_KEYS.admin}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      env,
    );
    expect(res.status).toBe(200);
    if (((await res.json()) as { step: string }).step === "done") return;
  }
  throw new Error("the relocation did not finish");
}

/** The owner's takedown, through the real route: its status and its answer. */
async function takedown(
  key: string,
  who: ComputeWho,
  env: Bindings,
  body: Record<string, unknown> = { category: "superseded", reference: "nemar-cli#3046" },
) {
  const res = await handle(
    new Request(`http://api.test/admin/compute/derivatives/${key}/takedown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${COMPUTE_KEYS[who]}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const takedownAudits = (env: Bindings) =>
  env.DB.prepare(
    "SELECT user_id, resource_type, resource_id, details FROM audit_log WHERE action = 'compute.derivative.takedown'",
  ).all<{ user_id: number; resource_type: string; resource_id: string; details: string }>();

/** The daily pass of production, a given number of days after the row's own times. */
async function dailyPassDaysLater(env: Bindings, key: string, days: number) {
  await sql(
    env,
    `UPDATE compute_derivatives
        SET created_at = datetime(created_at, ?2), stored_at = datetime(stored_at, ?2),
            superseded_at = CASE WHEN superseded_at IS NULL THEN NULL ELSE datetime(superseded_at, ?2) END,
            expires_at = CASE WHEN expires_at IS NULL THEN NULL ELSE datetime(expires_at, ?2) END
      WHERE key = ?1`,
    key,
    `-${days} days`,
  );
  const pass = await runComputeDerivativesCron(env);
  if (pass === null) throw new Error("the daily pass did not run");
  return pass;
}

// --- Production keeps ---------------------------------------------------------------------------------------------

describe("in production a stored derivative is kept", () => {
  test("a stored canary has no date and is still stored, with its objects, after a daily pass 31 days on (MUTATION: date the production store)", async () => {
    const env = productionEnv();
    const stamp = await zarrJob(await dataset());
    const row = await storeIn(env, stamp);
    expect(row.expires_at).toBeNull();
    expect(row.stored_at).not.toBeNull();

    const pass = await dailyPassDaysLater(env, row.key, CANARY_DAYS + 1);
    expect(pass).toMatchObject({ available: true, expired: 0, deleted: 0 });
    expect(await rowOf(env, row.key)).toMatchObject({ state: "stored", expires_at: null });
    expect(await keysUnder(row.key)).toHaveLength(OBJECTS);
  });

  test("a promotion that supersedes a catalog row marks it and leaves it undated, and it outlives a daily pass 31 days on (MUTATION: date the production supersede)", async () => {
    const env = productionEnv();
    const id = await dataset();
    const a = await storeIn(env, await zarrJob(id));
    await newerVersion(id, "1.1.0");
    const b = await storeIn(env, await zarrJob(id));
    await relocated(a.key);
    await relocated(b.key);

    // An undated production canary is promotable (MUTATION: require a future date to promote).
    expect(await promote(a.key, "admin", "catalog", env)).toBe(200);
    expect(await promote(b.key, "admin2", "catalog", env)).toBe(200);
    const superseded = await rowOf(env, a.key);
    expect(superseded).toMatchObject({ state: "stored", retention: "catalog", expires_at: null });
    expect(superseded.superseded_at).not.toBeNull();
    expect(await rowOf(env, b.key)).toMatchObject({ superseded_at: null, expires_at: null });

    const pass = await dailyPassDaysLater(env, a.key, SUPERSEDED_GRACE_DAYS + 1);
    expect(pass).toMatchObject({ expired: 0, deleted: 0 });
    expect(await rowOf(env, a.key)).toMatchObject({
      state: "stored",
      retention: "catalog",
      expires_at: null,
    });
    expect((await rowOf(env, a.key)).superseded_at).not.toBeNull();
    expect(await keysUnder(a.key)).toHaveLength(OBJECTS);
  });

  test("promoting a child raises its canary parent to catalog undated and supersedes the parent's older catalog row undated (MUTATION: date the production ancestor supersede; require a future date in the promotion's child check)", async () => {
    const env = productionEnv();
    // An older catalog row in the parent's tuple (dataset, recipe, input, profile).
    const parentId = await dataset();
    const older = await storeIn(env, await zarrJob(parentId));
    await relocated(older.key);
    expect(await promote(older.key, "admin", "catalog", env)).toBe(200);
    await newerVersion(parentId, "1.1.0");
    const parent = await storeIn(env, await zarrJob(parentId));
    // A child of another dataset whose stamp names the parent, as the dispatcher records it (ADR 0148).
    const childStamp = await zarrJob(await dataset());
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET parent_key = ?1 WHERE id = ?2",
      parent.key,
      childStamp,
    );
    const child = await storeIn(env, childStamp);
    expect(child.expires_at).toBeNull();
    // A parent still under d/{key}/ refuses its child's promotion (card D3); relocated, it is raised with it.
    await relocated(child.key);
    expect(await promote(child.key, "admin", "catalog", env)).toBe(409);
    expect((await rowOf(env, parent.key)).retention).toBe("canary");
    await relocated(parent.key);

    expect(await promote(child.key, "admin", "catalog", env)).toBe(200);
    for (const key of [child.key, parent.key]) {
      expect(await rowOf(env, key)).toMatchObject({
        state: "stored",
        retention: "catalog",
        superseded_at: null,
        expires_at: null,
      });
    }
    const superseded = await rowOf(env, older.key);
    expect(superseded).toMatchObject({ state: "stored", retention: "catalog", expires_at: null });
    expect(superseded.superseded_at).not.toBeNull();
  });

  test("a deleted dataset's canary and catalog rows are dated by the deletion, then expired and cleaned by the next daily pass", async () => {
    const env = productionEnv();
    const id = await dataset();
    const canary = await storeIn(env, await zarrJob(id));
    await newerVersion(id, "1.1.0");
    const catalog = await storeIn(env, await zarrJob(id));
    await relocated(catalog.key);
    expect(await promote(catalog.key, "admin", "catalog", env)).toBe(200);
    // A pass before the deletion ends nothing.
    expect(await runComputeDerivativesCron(env)).toMatchObject({ expired: 0 });

    const deleted = await deleteDatasetCascade(env.DB, env, id, { skipS3: true });
    expect(deleted.steps.d1.success).toBe(true);
    for (const key of [canary.key, catalog.key]) {
      const due = await env.DB.prepare(
        "SELECT expires_at IS NOT NULL AND expires_at <= datetime('now') AS due FROM compute_derivatives WHERE key = ?1",
      )
        .bind(key)
        .first<{ due: number }>();
      expect(due?.due).toBe(1);
    }

    // The daily pass expires both and cleans the canary's d/{key}/. The relocated catalog row's files are in the
    // public bucket, which a production-shaped Worker cannot reach in a test (production drops the test endpoint),
    // so its cleanup waits for a pass that can: a staging-shaped one deletes its folder.
    const pass = await runComputeDerivativesCron(env);
    expect(pass).toMatchObject({ expired: 2, deleted: OBJECTS });
    for (const key of [canary.key, catalog.key]) {
      expect((await rowOf(env, key)).state).toBe("expired");
    }
    expect(await keysUnder(canary.key)).toEqual([]);
    expect(await keysUnder(catalog.key)).toHaveLength(OBJECTS);
    // That pass also purges what the deletion owes (card D8): the relocated row's full description in the records
    // bucket, one object, after which nothing is owed.
    expect(await syncDerivatives(stagingEnv())).toMatchObject({
      deleted: OBJECTS + 1,
      objects_purged: 1,
      datasets_purging: 0,
    });
    expect(await keysUnder(catalog.key)).toEqual([]);
  });
});

// --- Staging dates ------------------------------------------------------------------------------------------------

describe("staging keeps ADR 0123's dates", () => {
  test("a stored canary is dated 30 days and expires as before (MUTATION: store undated everywhere)", async () => {
    const env = stagingEnv();
    const row = await storeIn(env, await zarrJob(await dataset()));
    expect(row.expires_at).not.toBeNull();
    expect(await daysBetween(env, row.key, "expires_at", "stored_at")).toBe(CANARY_DAYS);

    // The date passes.
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      row.key,
    );
    const pass = await syncDerivatives(env);
    expect(pass).toMatchObject({ available: true, expired: 1, deleted: OBJECTS });
    expect((await rowOf(env, row.key)).state).toBe("expired");
    expect(await keysUnder(row.key)).toEqual([]);
  });

  test("each environment's three dating statements: production's set no date, every other one's do", () => {
    // A store dates its row; a supersede dates a row that has no date yet (a takedown's or a deletion's is kept).
    const setsDate = /expires_at = (?:COALESCE\(expires_at, )?datetime\('now', '\+\d+ days'\)\)?/;
    const production = derivativeSql({ ENVIRONMENT: "production" });
    for (const other of ["development", "staging", "", "Production"]) {
      const dated = derivativeSql({ ENVIRONMENT: other });
      for (const name of ["store", "supersedeCatalog", "supersedeAncestor"] as const) {
        expect(production[name]).not.toMatch(setsDate);
        expect(dated[name]).toMatch(setsDate);
        // The statements differ only in the date.
        expect(
          dated[name].replace(
            /,\s*expires_at = (?:COALESCE\(expires_at, )?datetime\('now', '\+\d+ days'\)\)?/,
            "",
          ),
        ).toBe(production[name]);
      }
    }
  });
});

// --- Migration 0195 -----------------------------------------------------------------------------------------------

describe("migration 0195 clears the dates of live rows and keeps a deleted dataset's", () => {
  const MIGRATION = readFileSync(
    join(MIGRATIONS_DIR, "0195_compute_derivatives_keep.sql"),
    "utf-8",
  );
  /** The file's one statement, its comment lines left out. */
  const statement = MIGRATION.split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .trim();

  test("a live canary and a superseded catalog row lose their date; a deleted dataset's row and an ended row keep theirs, and the deleted one still ends (MUTATION: drop the dataset condition; drop the state condition)", async () => {
    // Rows dated as ADR 0123 decision 5 dated them, which is what production's rows carry before this lands.
    const env = stagingEnv();
    // A canary of a live dataset that already expired: an ended row, which the migration leaves as it is.
    const ended = await storeIn(env, await zarrJob(await dataset()));
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      ended.key,
    );
    expect(await syncDerivatives(env)).toMatchObject({ expired: 1 });
    const endedRow = await rowOf(env, ended.key);
    expect(endedRow.state).toBe("expired");
    expect(endedRow.expires_at).not.toBeNull();
    const liveId = await dataset();
    const live = await storeIn(env, await zarrJob(liveId));
    await newerVersion(liveId, "1.1.0");
    const newer = await storeIn(env, await zarrJob(liveId));
    await relocated(live.key);
    await relocated(newer.key);
    expect(await promote(live.key, "admin", "catalog", env)).toBe(200);
    expect(await promote(newer.key, "admin", "catalog", env)).toBe(200);
    const superseded = await rowOf(env, live.key);
    expect(superseded.expires_at).not.toBeNull();
    const canaryId = await dataset();
    const canary = await storeIn(env, await zarrJob(canaryId));
    const goneId = await dataset();
    const gone = await storeIn(env, await zarrJob(goneId));
    await deleteDatasetCascade(env.DB, productionEnv(), goneId, { skipS3: true });
    const goneDate = (await rowOf(env, gone.key)).expires_at;
    expect(goneDate).not.toBeNull();

    const applied = await env.DB.prepare(statement).run();
    expect(applied.meta?.changes).toBe(2);

    expect((await rowOf(env, canary.key)).expires_at).toBeNull();
    expect(await rowOf(env, live.key)).toMatchObject({
      expires_at: null,
      superseded_at: superseded.superseded_at,
      retention: "catalog",
    });
    expect((await rowOf(env, gone.key)).expires_at).toBe(goneDate);
    expect(await rowOf(env, ended.key)).toMatchObject({
      state: "expired",
      expires_at: endedRow.expires_at,
    });

    // The next pass ends only the deleted dataset's row.
    const pass = await syncDerivatives(env);
    expect(pass).toMatchObject({ expired: 1, deleted: OBJECTS });
    expect((await rowOf(env, gone.key)).state).toBe("expired");
    for (const key of [canary.key, live.key, newer.key]) {
      expect((await rowOf(env, key)).state).toBe("stored");
      expect(await keysUnder(key)).toHaveLength(OBJECTS);
    }
  });
});

// --- The owner's takedown (card K2) -------------------------------------------------------------------------------

const OK = { status: 200 };
const NOT_REMOVABLE = { status: 409, body: { code: "not_removable" } };

describe("the owner takes one derivative down", () => {
  test("an administrator who is not the owner is refused before any row is read, and nothing changes (MUTATION: drop the owner check)", async () => {
    const env = productionEnv();
    const row = await storeIn(env, await zarrJob(await dataset()));
    const refused = await takedown(row.key, "admin", env);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("owner_only");
    // Before any row is read: an unknown key is refused the same way, not derivative_not_found.
    const unknown = await takedown("e5".repeat(32), "admin", env);
    expect(unknown).toMatchObject({ status: 403, body: { code: "owner_only" } });
    expect(await rowOf(env, row.key)).toMatchObject({ state: "stored", expires_at: null });
    expect((await takedownAudits(env)).results).toEqual([]);
  });

  test("the owner's takedown dates and marks the row, audits the full key and exactly {category, reference}, and the next daily pass expires and cleans it (MUTATION: drop the date; audit the short key; add a field)", async () => {
    const env = productionEnv();
    const id = await dataset();
    const row = await storeIn(env, await zarrJob(id));
    // Another derivative of the same dataset is untouched.
    await newerVersion(id, "1.1.0");
    const other = await storeIn(env, await zarrJob(id));
    const third = await storeIn(env, await zarrJob(await dataset()));

    const done = await takedown(row.key, "owner", env, {
      category: "gdpr",
      reference: "ticket:4711",
    });
    expect(done).toMatchObject(OK);
    const answered = done.body.derivative as Der & { location: string; taken_down_at: string };
    expect(answered).toMatchObject({ key: row.key, state: "stored", retention: "canary" });
    expect(answered.expires_at).not.toBeNull();
    expect(answered.taken_down_at).not.toBeNull();
    expect(answered.location).toBe(`d/${row.key}/`);
    const audits = (await takedownAudits(env)).results;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ resource_type: "compute_derivative", resource_id: row.key });
    expect(JSON.parse(audits[0]?.details ?? "{}")).toEqual({
      category: "gdpr",
      reference: "ticket:4711",
    });
    // With no reference, the details still have exactly the two members.
    expect(await takedown(third.key, "owner", env, { category: "defect" })).toMatchObject(OK);
    const second = (await takedownAudits(env)).results.find((a) => a.resource_id === third.key);
    expect(JSON.parse(second?.details ?? "{}")).toEqual({ category: "defect", reference: null });

    const pass = await runComputeDerivativesCron(env);
    expect(pass).toMatchObject({ expired: 2, deleted: 2 * OBJECTS });
    expect((await rowOf(env, row.key)).state).toBe("expired");
    expect(await keysUnder(row.key)).toEqual([]);
    expect(await rowOf(env, other.key)).toMatchObject({ state: "stored", expires_at: null });
    expect(await keysUnder(other.key)).toHaveLength(OBJECTS);

    // An ended row is not taken down again.
    expect(await takedown(row.key, "owner", env)).toMatchObject(NOT_REMOVABLE);
  });

  test("a takedown is final: a new stamp of the same key is decided a duplicate at once, before the cleanup settles, and the row stays expired after it settles (MUTATION: drop taken_down_at from the candidate scan, from restorable or from RESTORE_KEY_SQL)", async () => {
    const env = productionEnv();
    const id = await dataset();
    const row = await storeIn(env, await zarrJob(id));
    expect(await takedown(row.key, "owner", env)).toMatchObject(OK);
    expect(await runComputeDerivativesCron(env)).toMatchObject({ expired: 1, deleted: OBJECTS });
    const first = await env.DB.prepare(
      "SELECT state, copied, stamp_id FROM compute_derivatives WHERE key = ?1",
    )
      .bind(row.key)
      .first<{ state: string; copied: number; stamp_id: number }>();
    // Not settled yet: the objects are deleted, but `copied` stays until a day has passed.
    expect(first).toMatchObject({ state: "expired" });
    expect(first?.copied).toBeGreaterThan(0);

    // A later run that reads exactly what the first one did: the same key, decided at once.
    const again = await zarrJob(id, true);
    const sync = await syncDerivatives(env);
    expect(sync).toMatchObject({ available: true, restored: 0, duplicate: 1, later: 0 });
    const skip = await env.DB.prepare(
      "SELECT derivative_skip AS word, derivative_held_by AS held_by FROM compute_pipeline_stamps WHERE id = ?1",
    )
      .bind(again)
      .first<{ word: string; held_by: number }>();
    expect(skip).toEqual({ word: "duplicate_key", held_by: first?.stamp_id as number });

    // Settled: a day after it ended, an empty listing sets copied to 0, which is what a restore waits for.
    await sql(
      env,
      "UPDATE compute_derivatives SET ended_at = datetime('now', '-2 days') WHERE key = ?1",
      row.key,
    );
    await runComputeDerivativesCron(env);
    const ended = await env.DB.prepare(
      "SELECT state, copied, stamp_id FROM compute_derivatives WHERE key = ?1",
    )
      .bind(row.key)
      .first<{ state: string; copied: number; stamp_id: number }>();
    expect(ended).toMatchObject({ state: "expired", copied: 0, stamp_id: first?.stamp_id });
    expect(await syncDerivatives(env)).toMatchObject({ restored: 0 });
    expect(await rowOf(env, row.key)).toMatchObject({ state: "expired" });
    expect(await keysUnder(row.key)).toEqual([]);
    // The restore statement itself refuses a taken-down row, even where the scan's check would let it through.
    const held = await env.DB.prepare(
      "SELECT job_id, image_digest, object_count, bytes FROM compute_derivatives WHERE key = ?1",
    )
      .bind(row.key)
      .first<{ job_id: string; image_digest: string; object_count: number; bytes: number }>();
    const restore = await env.DB.prepare(derivativeSql(env).restore)
      .bind(
        row.key,
        held?.job_id,
        again,
        held?.image_digest,
        held?.object_count,
        held?.bytes,
        null,
        null,
        null,
        ended?.stamp_id,
        0,
      )
      .run();
    expect(restore.meta?.changes ?? 0).toBe(0);
    expect(await rowOf(env, row.key)).toMatchObject({ state: "expired" });
  });

  test("a row with a DOI, a published row without one, and a failed row are refused not_removable and keep their state (MUTATION: drop the retention condition; a DOI needs a published row, by the CHECK)", async () => {
    const env = productionEnv();
    const withDoi = await storeIn(env, await zarrJob(await dataset()));
    // Only a published row may hold a DOI (the table's CHECK); no code writes one yet.
    await sql(
      env,
      "UPDATE compute_derivatives SET retention = 'published', doi = '10.82901/nemar.derivative.test' WHERE key = ?1",
      withDoi.key,
    );
    const published = await storeIn(env, await zarrJob(await dataset()));
    await sql(
      env,
      "UPDATE compute_derivatives SET retention = 'published' WHERE key = ?1",
      published.key,
    );
    for (const key of [withDoi.key, published.key]) {
      expect(await takedown(key, "owner", env)).toMatchObject(NOT_REMOVABLE);
      expect(await rowOf(env, key)).toMatchObject({
        state: "stored",
        retention: "published",
        expires_at: null,
      });
    }
    const failed = await storeIn(env, await zarrJob(await dataset()));
    await sql(
      env,
      "UPDATE compute_derivatives SET state = 'failed', failure = 'copy_failed', ended_at = datetime('now') WHERE key = ?1",
      failed.key,
    );
    expect(await takedown(failed.key, "owner", env)).toMatchObject(NOT_REMOVABLE);
    expect(await rowOf(env, failed.key)).toMatchObject({ state: "failed", expires_at: null });
    expect((await takedownAudits(env)).results).toEqual([]);
  });

  test("the statements alone change nothing and audit nothing on a published, a failed or an expired row (MUTATION: drop a guard of TAKEDOWN_SQL; audit with a plain insert)", async () => {
    const env = productionEnv();
    const rows: Array<{ key: string; set: string }> = [
      { key: "", set: "retention = 'published'" },
      { key: "", set: "state = 'failed', failure = 'copy_failed', ended_at = datetime('now')" },
      {
        key: "",
        set: "state = 'expired', ended_at = datetime('now'), expires_at = datetime('now', '-1 days')",
      },
    ];
    for (const r of rows) {
      r.key = (await storeIn(env, await zarrJob(await dataset()))).key;
      await sql(env, `UPDATE compute_derivatives SET ${r.set} WHERE key = ?1`, r.key);
    }
    for (const r of rows) {
      const before = await rowOf(env, r.key);
      // The route's exact batch, as a row that moved after the route read it meets it.
      const [dated] = await env.DB.batch(
        takedownStatements(env.DB, {
          key: r.key,
          userId: 1,
          category: "other",
          reference: null,
        }),
      );
      expect(dated?.meta?.changes ?? 0).toBe(0);
      expect(await rowOf(env, r.key)).toEqual(before);
    }
    expect((await takedownAudits(env)).results).toEqual([]);
  });

  test("the database refuses to raise a taken-down row to published, or to give it a DOI (MUTATION: drop the migration's CHECK)", async () => {
    const env = productionEnv();
    const row = await storeIn(env, await zarrJob(await dataset()));
    await relocated(row.key);
    expect(await promote(row.key, "admin", "catalog", env)).toBe(200);
    expect(await takedown(row.key, "owner", env)).toMatchObject(OK);
    for (const set of [
      "retention = 'published'",
      "retention = 'published', doi = '10.82901/nemar.derivative.test'",
      "taken_down_at = 'yesterday'",
    ]) {
      // The statement may throw before it returns a promise: an async wrapper makes both a rejection.
      await expect(
        (async () => sql(env, `UPDATE compute_derivatives SET ${set} WHERE key = ?1`, row.key))(),
      ).rejects.toThrow(/compute_derivatives_taken_down_at|CHECK/);
    }
    // And the route refuses the promotion first: the row is due.
    expect(await promote(row.key, "owner", "published", env)).toBe(409);
    expect(await rowOf(env, row.key)).toMatchObject({ retention: "catalog", state: "stored" });
  });

  test("a copying row is taken down: the copy stops, and the pass expires it and cleans what was copied", async () => {
    const env = productionEnv();
    const stamp = await zarrJob(await dataset());
    expect(await syncDerivatives(env, { maxObjects: 2 })).toMatchObject({ copied: 2 });
    const row = await rowOfStamp(env, stamp);
    expect(row.state).toBe("copying");
    expect(await keysUnder(row.key)).toHaveLength(2);

    expect(await takedown(row.key, "owner", env)).toMatchObject(OK);
    const copying = (
      await env.DB.prepare(COPYING_ROWS_SQL).bind(10, null).all<{ key: string }>()
    ).results.map((r) => r.key);
    expect(copying).not.toContain(row.key);
    expect(await runComputeDerivativesCron(env)).toMatchObject({ expired: 1 });
    expect((await rowOf(env, row.key)).state).toBe("expired");
    expect(await keysUnder(row.key)).toEqual([]);
  });

  test("on staging a supersede keeps a takedown's date, and the pass ends the row (MUTATION: date every superseded row afresh)", async () => {
    const env = stagingEnv();
    const id = await dataset();
    const a = await storeIn(env, await zarrJob(id));
    await relocated(a.key);
    expect(await promote(a.key, "admin", "catalog", env)).toBe(200);
    await newerVersion(id, "1.1.0");
    const b = await storeIn(env, await zarrJob(id));
    await relocated(b.key);
    // Taken down, then superseded before any pass has run.
    expect(await takedown(a.key, "owner", env)).toMatchObject(OK);
    const dated = (await rowOf(env, a.key)).expires_at;
    expect(dated).not.toBeNull();
    expect(await promote(b.key, "admin2", "catalog", env)).toBe(200);
    const superseded = await rowOf(env, a.key);
    expect(superseded).toMatchObject({ state: "stored", expires_at: dated });
    expect(superseded.superseded_at).not.toBeNull();
    expect(await syncDerivatives(env)).toMatchObject({ expired: 1, deleted: OBJECTS });
    expect((await rowOf(env, a.key)).state).toBe("expired");
    expect(await rowOf(env, b.key)).toMatchObject({ state: "stored", retention: "catalog" });
  });

  test("a body with free text, a missing or unknown category, or a reference with a space is refused 400, and an unknown key is derivative_not_found", async () => {
    const env = productionEnv();
    const row = await storeIn(env, await zarrJob(await dataset()));
    for (const body of [
      { reason: "a b2 canary" },
      { category: "superseded", reason: "a b2 canary" },
      {},
      { reference: "nemar-cli#3046" },
      { category: "spam" },
      { category: "gdpr", reference: "ticket 4711" },
      { category: "gdpr", reference: "x".repeat(101) },
      { category: "gdpr", reference: "" },
    ]) {
      const r = await takedown(row.key, "owner", env, body);
      expect(r, JSON.stringify(body)).toMatchObject({
        status: 400,
        body: { code: "invalid_body" },
      });
    }
    expect(await takedown("e5".repeat(32), "owner", env)).toMatchObject({
      status: 404,
      body: { code: "derivative_not_found" },
    });
    expect((await rowOf(env, row.key)).expires_at).toBeNull();
    expect((await takedownAudits(env)).results).toEqual([]);
  });
});
