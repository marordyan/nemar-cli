/**
 * The relocation of a stored legacy derivative (plan derivative-store-direct, card D3; ADR 0175 decision 5): a row
 * whose files were copied to `d/{key}/` in the private R2 derivative bucket is moved, one bounded step a call,
 * into its own job's folder of the public S3 bucket (`{dataset}/nemar-derivatives/{folder}/`), every file copied
 * as it is and checked against the digest its stored description names, both descriptions written, the row
 * switched in one guarded statement, and the old objects deleted.
 *
 * Real stores and real routes, no mocks: every relocation goes through the REAL admin route behind its real
 * authentication, and the public quality route through the REAL data router, over a real migrated database
 * (bun:sqlite behind `realD1`), Miniflare's R2 through the Worker's own bindings, and the one S3 stand-in
 * (`helpers/compute-s3-standin.ts`) over the records, results and derivatives buckets AND the public bucket
 * (`nemar-dev`, versioned as `nemar` is), reached through the signer's test global and the public bucket's
 * test-only endpoint. The legacy rows and their objects are written as the copy path leaves them (rows with SQL
 * the table accepts, objects under `d/{key}/` through the binding); NEMAR's own logic is never stood in for.
 *
 * Every case that names a MUTATION is held by that line: remove it and the case fails.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { productPath } from "../../shared/compute-naming";
import {
  DERIVATIVE_LAYOUTS,
  DerivativeRelocateResponseSchema,
} from "../../shared/contract/compute-admin";
import { runnerFactProblems } from "../../shared/contract/derivative-public-view";
import { derivativePublicPrefix, derivativeRecordsPrefix } from "../../shared/contract/derivatives";
import { qualityProcessingPath } from "../../shared/contract/quality-route";
import { dataRoutes } from "../src/routes/data";
import {
  buildPublicAccessPolicy,
  isDerivativesPrivate,
  withExactDerivativeCarveOuts,
} from "../src/services/bucket-policy";
import {
  DERIVATIVE_RELOCATE_AUDIT_ACTION,
  RELOCATE_FILES_PER_CALL,
  RELOCATE_FILE_MAX_BYTES,
  RELOCATE_RELEASE_SQL,
  RELOCATE_SWITCH_SQL,
  RELOCATE_WORK_BUDGET_MS,
  relocateDerivative,
  syncDerivatives,
} from "../src/services/compute-derivatives";
import { getBucketPolicy, presignDerivativePut, s3OptionsFromEnv } from "../src/services/s3";
import type { Bindings, Variables } from "../src/types/bindings";
import { COMPUTE_KEYS, makeComputeApp, seedComputeUsers } from "./helpers/compute-app";
import { COMPUTE_RESET_BUDGET_MS, HARNESS_BUCKETS } from "./helpers/compute-harness";
import { type LifecycleFixture, startLifecycleFixture } from "./helpers/compute-lifecycle-fixture";
import { FLOOR_TABLE_COLUMNS, seedEegDataset } from "./helpers/compute-pipeline-fixture";
import { type ComputeS3Standin, startComputeS3Standin } from "./helpers/compute-s3-standin";
import { wrapD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";
import { keepMiniflareForFile, startMiniflare } from "./helpers/miniflare-lifecycle";
import { retryInfrastructure } from "./helpers/neurobagel-harness";

// --- The world -------------------------------------------------------------------------------------------------

const PUBLIC_BUCKET = "nemar-dev";
const DERIVATIVES_BUCKET = "nemar-compute-derivatives";
const FLOOR_B5 = "1.0.0-b5";
/** A floor version a case lists as `checked` (the global `NEMAR_SEPARATED_RECIPES`). */
const CHECKED_VERSION = "1.0.0-test-checked";

// Several cases copy 150 or more files through real stores, which can exceed the 5 s default on a loaded CI runner.
setDefaultTimeout(60_000);

const ORIGINAL_FETCH = globalThis.fetch;
let generation = 0;

/** Stop a relocation from using the fixture at its next D1 call after a reset. */
function currentGeneration(): () => void {
  const startedIn = generation;
  return () => {
    if (generation !== startedIn) throw new Error("Relocation outlived its test");
  };
}

let fx: LifecycleFixture;
let standin: ComputeS3Standin;
const admin = makeComputeApp();
const seams = globalThis as {
  NEMAR_COMPUTE_S3_URL?: string;
  NEMAR_SEPARATED_RECIPES?: unknown;
  /** The clock a relocation call reads for its working budget (`relocateNow`). */
  NEMAR_RELOCATE_CLOCK?: unknown;
  /** A shorter bound on each request into a derivative folder (`derivativeRequestSignal`). */
  NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS?: unknown;
  /** A shorter lease, for a call that starts near its lease's end (`leaseModifier`). */
  NEMAR_RELOCATE_LEASE_SECONDS?: unknown;
  caches?: unknown;
};
const previous = { s3: seams.NEMAR_COMPUTE_S3_URL, caches: seams.caches };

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
  useLiveBuckets();
  standin = startComputeS3Standin({
    accessKeyId: fx.harness.standin.accessKeyId,
    secretAccessKey: fx.harness.standin.secretAccessKey,
    buckets: served,
    versioned: [PUBLIC_BUCKET],
  });
  seams.NEMAR_COMPUTE_S3_URL = standin.url;
  // The public quality route's edge cache is off: each request reads the store.
  seams.caches = undefined;
}, 120_000);

beforeEach(async () => {
  generation++;
  globalThis.fetch = ORIGINAL_FETCH;
  await fx.reset();
  useLiveBuckets();
  await emptyBucket(derivatives());
  await emptyBucket(pub());
  await emptyBucket(fx.harness.records);
  standin.log.length = 0;
  standin.clearFailures();
  standin.resetVersions();
  standin.setBucketPolicy(PUBLIC_BUCKET, null);
  seams.NEMAR_SEPARATED_RECIPES = undefined;
  seams.NEMAR_RELOCATE_CLOCK = undefined;
  seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
  seams.NEMAR_RELOCATE_LEASE_SECONDS = undefined;
  await seedComputeUsers(fx.harness.db);
}, COMPUTE_RESET_BUDGET_MS);

afterAll(async () => {
  generation++;
  globalThis.fetch = ORIGINAL_FETCH;
  seams.NEMAR_COMPUTE_S3_URL = previous.s3;
  seams.NEMAR_SEPARATED_RECIPES = undefined;
  seams.NEMAR_RELOCATE_CLOCK = undefined;
  seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
  seams.NEMAR_RELOCATE_LEASE_SECONDS = undefined;
  seams.caches = previous.caches;
  standin?.stop();
  await fx?.dispose();
}, 30_000);

/** Development, the store bound, and the public bucket configured through its test endpoint. */
const envOf = (over: Partial<Bindings> = {}): Bindings =>
  fx.env({
    ENVIRONMENT: "development",
    COMPUTE_DERIVATIVES: derivatives(),
    COMPUTE_DERIVATIVES_BUCKET_NAME: DERIVATIVES_BUCKET,
    S3_BUCKET: PUBLIC_BUCKET,
    AWS_REGION: "auto",
    AWS_ACCESS_KEY_ID: standin.accessKeyId,
    AWS_SECRET_ACCESS_KEY: standin.secretAccessKey,
    S3_ENDPOINT_URL: `${standin.url}/${PUBLIC_BUCKET}`,
    ...over,
  });

const enc = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

let seq = 0;
const freshId = () => `nm${String(41_000 + ++seq).padStart(6, "0")}`;
const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");

const sql = async (env: Bindings, text: string, ...binds: unknown[]) =>
  env.DB.prepare(text)
    .bind(...binds)
    .run();

/** A public, eligible EEG dataset of the license tier asked for (`attribution` by default). */
async function dataset(env: Bindings, tier = "attribution"): Promise<string> {
  const id = freshId();
  await seedEegDataset(env, id);
  await sql(
    env,
    `UPDATE datasets SET license_tier = ?1, license = 'CC-BY-4.0', authors = 'Ada Lovelace'
      WHERE dataset_id = ?2`,
    tier,
    id,
  );
  return id;
}

/** A recording of the floor's grammar, the `n`th. */
const recording = (n: number) => `sub-${hex(n, 3)}/eeg/sub-${hex(n, 3)}_task-rest_eeg.edf`;

interface Legacy {
  env: Bindings;
  key: string;
  dataset: string;
  jobId: string;
  recipe: string;
  recipeVersion: string;
  /** Every file of the product, by its path under the derivative, as bytes, in the description's order. */
  files: Map<string, Uint8Array>;
  publicPrefix: string;
  recordsPrefix: string;
}

/**
 * A stored legacy derivative, as the copy path leaves one: its row (location `d/{key}/`) and, under that location
 * in the derivative bucket, its files and its description. The product of `recordings` recordings is the dataset
 * record and the recordings table and three files a recording (its record, a channels table and a QC file), so
 * 19 recordings make 59 files. Every record holds the runner's thread count (`threads`), as nemar-floor `1.0.0-b5`
 * writes it.
 */
async function legacy(
  o: {
    recordings?: number;
    recipe?: string;
    recipeVersion?: string;
    retention?: "canary" | "catalog";
    tier?: string;
    /** More product files, by path under the derivative (a runner file goes to the records bucket). */
    extra?: Array<[string, Uint8Array]>;
  } = {},
): Promise<Legacy> {
  const env = envOf();
  const id = await dataset(env, o.tier);
  const recipe = o.recipe ?? "nemar-floor";
  const recipeVersion = o.recipeVersion ?? FLOOR_B5;
  const label = recipe.replace("-", "");
  const n = ++seq;
  const key = hex(n, 64);
  const jobId = `job_${hex(n, 24)}`;
  const count = o.recordings ?? 19;
  const files = new Map<string, Uint8Array>();
  const record = (path: string) =>
    enc(
      JSON.stringify({
        sj_version: "0.1.0",
        extensions: {
          nemar: {
            dataset: { id, version: "v1.0.0" },
            recording: { path },
            recipe: { id: recipe, version: recipeVersion },
            engine: { package: "eegprep", version: "0.5.0", threads: 8 },
          },
        },
      }),
    );
  const rows: string[] = [];
  for (let i = 0; i < count; i++) {
    const rec = recording(i);
    files.set(productPath(rec, label, "signalJourney", "json"), record(rec));
    files.set(productPath(rec, label, "channels", "tsv"), enc(`name\ttype\nCz${i}\tEEG\n`));
    files.set(
      productPath(rec, label, "qc", "json"),
      enc(JSON.stringify({ recording: rec, ok: i })),
    );
    rows.push(
      [
        rec,
        "eeg",
        "succeeded",
        "n/a",
        "n/a",
        ...Array(FLOOR_TABLE_COLUMNS.length - 5).fill("n/a"),
      ].join("\t"),
    );
  }
  files.set(
    `desc-${label}_signalJourney.json`,
    enc(
      JSON.stringify({
        extensions: {
          nemar: {
            recipe: { id: recipe, version: recipeVersion },
            process: { build: "nemar-process-test", threads: 8 },
          },
        },
      }),
    ),
  );
  files.set(
    `desc-${label}_recordings.tsv`,
    enc(`${FLOOR_TABLE_COLUMNS.join("\t")}\n${rows.join("\n")}\n`),
  );
  for (const [path, body] of o.extra ?? []) files.set(path, body);
  const ordered = new Map([...files].sort(([a], [b]) => compare(a, b)));
  const bytes = [...ordered.values()].reduce((sum, b) => sum + b.byteLength, 0);
  await sql(
    env,
    `INSERT INTO compute_derivatives
       (key, dataset_id, version, recipe, recipe_version, engine, input, profile, input_digest,
        image_digest, job_id, stamp_id, state, retention, copied, object_count, bytes, stored_at, location)
     VALUES (?1, ?2, 'v1.0.0', ?3, ?4, 'eegprep@0.5.0', 'zarr', 'serving', ?5, ?6, ?7, ?8, 'stored', ?9,
             ?10, ?10, ?11, datetime('now'), 'd/' || ?1 || '/')`,
    key,
    id,
    recipe,
    recipeVersion,
    `sha256:${"b2".repeat(32)}`,
    `sha256:${"c3".repeat(32)}`,
    jobId,
    100_000 + n,
    o.retention ?? "canary",
    ordered.size,
    bytes,
  );
  for (const [path, body] of ordered) await derivatives().put(`d/${key}/${path}`, body);
  await derivatives().put(
    `d/${key}/derivative.json`,
    `${JSON.stringify(
      {
        format: "nemar.derivative.v1",
        key,
        location: `d/${key}/`,
        files: [...ordered].map(([path, body]) => ({
          path,
          size: body.byteLength,
          sha256: sha(body),
        })),
      },
      null,
      2,
    )}\n`,
  );
  const fields = {
    dataset: id,
    recipe,
    recipe_version: recipeVersion,
    version: "v1.0.0",
    input: "zarr",
    job_id: jobId,
  };
  return {
    env,
    key,
    dataset: id,
    jobId,
    recipe,
    recipeVersion,
    files: ordered,
    publicPrefix: derivativePublicPrefix(fields),
    recordsPrefix: derivativeRecordsPrefix(fields),
  };
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** One relocation call through the real admin route. */
async function relocate(
  env: Bindings,
  key: string,
  who: "admin" | "member" = "admin",
): Promise<Answer> {
  const res = await admin(
    new Request(`http://api.test/admin/compute/derivatives/${key}/relocate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${COMPUTE_KEYS[who]}`, "Content-Type": "application/json" },
      body: "{}",
    }),
    env,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** One promotion through the real admin route. */
async function promote(env: Bindings, key: string): Promise<Answer> {
  const res = await admin(
    new Request(`http://api.test/admin/compute/derivatives/${key}/retention`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${COMPUTE_KEYS.admin}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ class: "catalog" }),
    }),
    env,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The owner's takedown through the real admin route. */
async function takedown(env: Bindings, key: string): Promise<number> {
  const res = await admin(
    new Request(`http://api.test/admin/compute/derivatives/${key}/takedown`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${COMPUTE_KEYS.owner}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ category: "defect" }),
    }),
    env,
  );
  return res.status;
}

/** Every version and delete marker the public bucket holds under a row's folder. */
const versionsUnder = (d: Legacy) => standin.versionsOf(PUBLIC_BUCKET, d.publicPrefix);

const rowOf = (env: Bindings, key: string) =>
  env.DB.prepare(
    "SELECT key, state, retention, location, copied, object_count FROM compute_derivatives WHERE key = ?1",
  )
    .bind(key)
    .first<{ key: string; state: string; retention: string; location: string | null }>();

async function keysUnder(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    out.push(...listed.objects.map((o) => o.key));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return out.sort();
}

const bytesOf = async (bucket: R2Bucket, key: string): Promise<Uint8Array | null> => {
  const o = await bucket.get(key);
  return o === null ? null : new Uint8Array(await o.arrayBuffer());
};

/** The public quality route's processing answer for a recording, through the real data router. */
async function processing(env: Bindings, d: Legacy, rec: string): Promise<Response> {
  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/", dataRoutes);
  return app.request(qualityProcessingPath(d.dataset, d.recipe, rec), {}, env);
}

const audits = (env: Bindings, key: string) =>
  env.DB.prepare(
    "SELECT resource_type, resource_id, details FROM audit_log WHERE action = ?1 ORDER BY id ASC",
  )
    .bind(DERIVATIVE_RELOCATE_AUDIT_ACTION)
    .all<{ resource_type: string; resource_id: string; details: string }>()
    .then((r) => r.results.filter((a) => a.resource_id === key));

// --- The cases -------------------------------------------------------------------------------------------------

describe("a stored legacy row moves into its folder", () => {
  test("59 objects with records: one call copies and switches, the next deletes and answers done; every file is unchanged, both descriptions exist, and the quality route serves the record before and after", async () => {
    const d = await legacy({ retention: "catalog" });
    expect(d.files.size).toBe(59);
    const env = d.env;
    const rec = recording(0);
    const recordPath = productPath(rec, "nemarfloor", "signalJourney", "json");

    // Before: the public quality route reads the record from d/{key}/.
    const before = await processing(env, d, rec);
    expect(before.status).toBe(200);
    const beforeBody = (await before.json()) as {
      signalJourney: { recipes: Record<string, { sha256: string }> };
    };
    const recordDigest = sha(d.files.get(recordPath) as Uint8Array);
    expect(beforeBody.signalJourney.recipes["nemar-floor"]?.sha256).toBe(recordDigest);

    const first = await relocate(env, d.key);
    expect(first.status).toBe(200);
    expect(DerivativeRelocateResponseSchema.safeParse(first.body).success).toBe(true);
    expect(first.body).toMatchObject({
      ok: true,
      step: "switched",
      files: 59,
      at_target: 59,
      copied: 59,
      skipped: 0,
      deleted: 0,
    });
    expect(first.body.derivative).toMatchObject({
      key: d.key,
      layout: "folder",
      location: d.publicPrefix,
    });
    expect((await rowOf(env, d.key))?.location).toBeNull();

    // Every file is in the public folder with the source's bytes, so its digest: nothing was redacted, and a
    // record that holds the runner's thread count (nemar-floor 1.0.0-b5, `as_written`) holds it still.
    for (const [path, body] of d.files) {
      const there = await bytesOf(pub(), `${d.publicPrefix}${path}`);
      expect([path, there === null ? null : sha(there)]).toEqual([path, sha(body)]);
    }
    const copiedRecord = (await bytesOf(pub(), `${d.publicPrefix}${recordPath}`)) as Uint8Array;
    expect(runnerFactProblems(recordPath, copiedRecord).map((p) => p.kind)).toContain("member");
    // Each public file was written with a signed checksum: S3 verified the description's digest.
    const puts = standin.log.filter(
      (r) => r.bucket === PUBLIC_BUCKET && r.op === "PutObject" && r.status === 200,
    );
    expect(puts.length).toBe(60);

    // Both descriptions: the full one beside the records, the public one in the folder, naming the folder.
    const full = JSON.parse(
      new TextDecoder().decode(
        (await bytesOf(fx.harness.records, `${d.recordsPrefix}derivative.json`)) as Uint8Array,
      ),
    ) as Record<string, unknown>;
    expect(full).toMatchObject({
      format: "nemar.derivative.v1",
      key: d.key,
      location: d.publicPrefix,
    });
    expect((full.files as unknown[]).length).toBe(59);
    expect(full.Attribution).toContain("licensed CC-BY-4.0");
    const publicOne = JSON.parse(
      new TextDecoder().decode(
        (await bytesOf(pub(), `${d.publicPrefix}derivative.json`)) as Uint8Array,
      ),
    ) as Record<string, unknown>;
    expect(publicOne).toMatchObject({ format: "nemar.derivative-public.v1", key: d.key });

    // After the switch the quality route reads the new refs, and serves the same record.
    const after = await processing(env, d, rec);
    expect(after.status).toBe(200);
    const afterBody = (await after.json()) as typeof beforeBody;
    expect(afterBody.signalJourney.recipes["nemar-floor"]?.sha256).toBe(recordDigest);

    // The second call deletes the old objects (59 files and the old description) and is done.
    const second = await relocate(env, d.key);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ step: "done", deleted: 60, copied: 0 });
    expect(await keysUnder(derivatives(), `d/${d.key}/`)).toEqual([]);
    // And the quality route still serves the record from the folder, now that d/{key}/ is empty.
    expect((await processing(env, d, rec)).status).toBe(200);
    // A later call answers done again and deletes nothing.
    expect((await relocate(env, d.key)).body).toMatchObject({ step: "done", deleted: 0 });

    // Each call is audited with the full key and its step, never a path.
    const rows = await audits(env, d.key);
    expect(rows.map((a) => JSON.parse(a.details).step)).toEqual(["switched", "done", "done"]);
    for (const a of rows) {
      expect(a.resource_type).toBe("compute_derivative");
      expect(a.resource_id).toBe(d.key);
      expect(a.details).not.toContain("sub-");
      expect(a.details).not.toContain("d/");
    }
  });

  test("a row of more than 150 files takes several calls and never switches early (MUTATION: switch when the window ends)", async () => {
    const d = await legacy({ recordings: 60 });
    const total = d.files.size;
    expect(total).toBeGreaterThan(RELOCATE_FILES_PER_CALL);
    const env = d.env;
    const first = await relocate(env, d.key);
    expect(first.body).toMatchObject({
      step: "copying",
      files: total,
      at_target: RELOCATE_FILES_PER_CALL,
      copied: RELOCATE_FILES_PER_CALL,
    });
    expect(first.body.derivative).toMatchObject({ layout: "legacy", location: `d/${d.key}/` });
    expect((await rowOf(env, d.key))?.location).toBe(`d/${d.key}/`);
    expect(await bytesOf(pub(), `${d.publicPrefix}derivative.json`)).toBeNull();
    const second = await relocate(env, d.key);
    expect(second.body).toMatchObject({
      step: "switched",
      at_target: total,
      copied: total - RELOCATE_FILES_PER_CALL,
      skipped: 0,
    });
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(total + 1);
    expect((await relocate(env, d.key)).body).toMatchObject({ step: "done", deleted: total + 1 });
    expect((await audits(env, d.key)).map((a) => JSON.parse(a.details).step)).toEqual([
      "copying",
      "switched",
      "done",
    ]);
  });

  test("a file already at its target with the right digest is skipped, one with another digest is written again (MUTATION: trust the listing's size alone)", async () => {
    const d = await legacy({ recordings: 2 });
    const env = d.env;
    const paths = [...d.files.keys()];
    const options = s3OptionsFromEnv(env);
    const putWith = async (path: string, body: Uint8Array) => {
      const signed = await presignDerivativePut(options, `${d.publicPrefix}${path}`, {
        expiresIn: 60,
        sha256Hex: sha(body),
      });
      const res = await fetch(signed.url, { method: "PUT", headers: signed.headers, body });
      expect(res.status).toBe(200);
    };
    // The second file is there already with its own bytes; the third is there at its size with other bytes.
    await putWith(paths[1] as string, d.files.get(paths[1] as string) as Uint8Array);
    const third = d.files.get(paths[2] as string) as Uint8Array;
    const wrong = new Uint8Array(third.byteLength).fill(0x20);
    await putWith(paths[2] as string, wrong);
    const answer = await relocate(env, d.key);
    expect(answer.body).toMatchObject({ step: "switched", skipped: 1, copied: d.files.size - 1 });
    expect(sha((await bytesOf(pub(), `${d.publicPrefix}${paths[2]}`)) as Uint8Array)).toBe(
      sha(third),
    );
  });

  test("a source that does not match its description stops with relocate_mismatch and the row is unchanged", async () => {
    const d = await legacy({ recordings: 3 });
    const env = d.env;
    const paths = [...d.files.keys()];
    const victim = paths[4] as string;
    const body = d.files.get(victim) as Uint8Array;
    // Same size, other bytes: only the digest tells.
    await derivatives().put(`d/${d.key}/${victim}`, new Uint8Array(body.byteLength).fill(0x41));
    const answer = await relocate(env, d.key);
    expect(answer.status).toBe(409);
    expect(answer.body.code).toBe("relocate_mismatch");
    expect(await rowOf(env, d.key)).toMatchObject({ location: `d/${d.key}/`, state: "stored" });
    expect(await bytesOf(pub(), `${d.publicPrefix}${victim}`)).toBeNull();
    expect(await bytesOf(pub(), `${d.publicPrefix}derivative.json`)).toBeNull();
    // The four files before it were copied, and are deleted again, every version: no public copy is stranded.
    expect(answer.body).toMatchObject({ deleted: 4, done: true });
    expect(versionsUnder(d)).toEqual([]);
    expect((await audits(env, d.key)).map((a) => JSON.parse(a.details))).toEqual([
      { step: "refused", code: "relocate_mismatch", job_id: d.jobId },
    ]);
    // A description that is not this row's is a mismatch too.
    await derivatives().put(`d/${d.key}/derivative.json`, JSON.stringify({ format: "x" }));
    expect((await relocate(env, d.key)).body.code).toBe("relocate_mismatch");
  });
});

describe("what is refused, and changes nothing", () => {
  test("published, a DOI, copying, failed, expired, taken down and a new-layout row are not_relocatable (MUTATION: drop a state check)", async () => {
    const cases: Array<[string, string]> = [
      ["published", "retention = 'published'"],
      ["doi", "retention = 'published', doi = '10.82901/nemar.derivative.test'"],
      ["copying", "state = 'copying', copied = 0"],
      ["failed", "state = 'failed', failure = 'copy_failed', ended_at = datetime('now')"],
      ["expired", "state = 'expired', ended_at = datetime('now')"],
      ["taken down", "expires_at = datetime('now', '+1 days'), taken_down_at = datetime('now')"],
      ["new layout", "location = NULL"],
    ];
    for (const [name, set] of cases) {
      const d = await legacy({ recordings: 1 });
      await sql(d.env, `UPDATE compute_derivatives SET ${set} WHERE key = ?1`, d.key);
      const answer = await relocate(d.env, d.key);
      expect([name, answer.status, answer.body.code]).toEqual([name, 409, "not_relocatable"]);
      expect(await keysUnder(pub(), d.publicPrefix)).toEqual([]);
    }
    const unknown = await relocate(envOf(), "f".repeat(64));
    expect([unknown.status, unknown.body.code]).toEqual([404, "derivative_not_found"]);
    const member = await relocate(envOf(), "f".repeat(64), "member");
    expect(member.status).toBe(403);
  });

  test("a dataset no longer eligible is not_eligible, with the terms that block it (MUTATION: drop the eligibility re-check)", async () => {
    const d = await legacy({ recordings: 1 });
    await sql(d.env, "UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1", d.dataset);
    const answer = await relocate(d.env, d.key);
    expect([answer.status, answer.body.code]).toEqual([409, "not_eligible"]);
    expect(answer.body.blocked_by).toContain("public");
    expect(await keysUnder(pub(), d.publicPrefix)).toEqual([]);
  });

  test("a noderiv or unknown-license row is refused license_carveout_missing without its carve-out, and relocated with it into a folder that stays private (MUTATION: drop the carve-out check)", async () => {
    for (const tier of ["noderiv", "unknown"]) {
      standin.setBucketPolicy(PUBLIC_BUCKET, null);
      const d = await legacy({ recordings: 1, tier });
      const refused = await relocate(d.env, d.key);
      expect([tier, refused.status, refused.body.code]).toEqual([
        tier,
        409,
        "license_carveout_missing",
      ]);
      expect(await keysUnder(pub(), d.publicPrefix)).toEqual([]);
      standin.setBucketPolicy(
        PUBLIC_BUCKET,
        withExactDerivativeCarveOuts(buildPublicAccessPolicy(PUBLIC_BUCKET, []), PUBLIC_BUCKET, [
          d.dataset,
        ]),
      );
      const moved = await relocate(d.env, d.key);
      expect([tier, moved.status, moved.body.step]).toEqual([tier, 200, "switched"]);
      // The relocation writes no policy: the folder it filled is still carved out of public reads.
      const policy = await getBucketPolicy(s3OptionsFromEnv(d.env));
      expect([tier, isDerivativesPrivate(policy, PUBLIC_BUCKET, d.dataset)]).toEqual([tier, true]);
      expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(d.files.size + 1);
    }
  });

  test("a nemar-ica 1.0.0-b5 row is runner_facts_unseparated and stays where it is (MUTATION: relocate an unlisted version)", async () => {
    const d = await legacy({ recordings: 1, recipe: "nemar-ica", recipeVersion: "1.0.0-b5" });
    const answer = await relocate(d.env, d.key);
    expect([answer.status, answer.body.code]).toEqual([409, "runner_facts_unseparated"]);
    expect(await rowOf(d.env, d.key)).toMatchObject({ location: `d/${d.key}/` });
    expect(await keysUnder(pub(), d.publicPrefix)).toEqual([]);
  });

  test("the listing gates a relocation and COMPUTE_PRODUCT_DIRECT does not: with no seam nemar-floor 1.0.0-b7 is refused with the switch on or off, and a listed version moves with it off (MUTATION: list 1.0.0-b7; relocate an unlisted version; refuse while the switch is off)", async () => {
    // No seam here: the refusal is the contract's own lists'.
    const unlisted = await legacy({ recordings: 1, recipeVersion: "1.0.0-b7" });
    for (const direct of ["1", undefined]) {
      const env = { ...unlisted.env, COMPUTE_PRODUCT_DIRECT: direct } as Bindings;
      const answer = await relocate(env, unlisted.key);
      expect([direct, answer.status, answer.body.code]).toEqual([
        direct,
        409,
        "runner_facts_unseparated",
      ]);
    }
    expect(await rowOf(unlisted.env, unlisted.key)).toMatchObject({
      location: `d/${unlisted.key}/`,
    });
    expect(versionsUnder(unlisted)).toEqual([]);
    const listed = await legacy({ recordings: 1 });
    const off = { ...listed.env, COMPUTE_PRODUCT_DIRECT: undefined } as Bindings;
    const moved = await relocate(off, listed.key);
    expect([moved.status, moved.body.step]).toEqual([200, "switched"]);
  });

  test("a checked version whose record holds threads is runner_facts_public, nothing of it stays in S3, and the refusal is audited (MUTATION: skip the runner-fact check; drop the refusal's audit)", async () => {
    seams.NEMAR_SEPARATED_RECIPES = [{ recipe: "nemar-floor", recipe_version: CHECKED_VERSION }];
    const d = await legacy({ recordings: 1, recipeVersion: CHECKED_VERSION });
    const answer = await relocate(d.env, d.key);
    expect([answer.status, answer.body.code]).toEqual([409, "runner_facts_public"]);
    expect(await rowOf(d.env, d.key)).toMatchObject({ location: `d/${d.key}/` });
    expect(await keysUnder(pub(), d.publicPrefix)).toEqual([]);
    // Every version is gone too: nothing noncurrent is left behind.
    expect(versionsUnder(d)).toEqual([]);
    // The table before it was written and deleted again; the refusal says so, and is audited.
    expect(answer.body).toMatchObject({ deleted: 1, done: true });
    expect((await audits(d.env, d.key)).map((a) => JSON.parse(a.details))).toEqual([
      { step: "refused", code: "runner_facts_public", job_id: d.jobId },
    ]);
  });
});

describe("the guarded switch and the promotion guard", () => {
  test("the switch matches only a stored, legacy row that is not published, dated by a takedown or carrying a DOI, while the call holds its lease (MUTATION: drop a condition of RELOCATE_SWITCH_SQL)", async () => {
    const LEASE = "2099-01-01 00:00:00";
    const cases: Array<[string, string, number]> = [
      ["stored legacy", "state = 'stored'", 1],
      ["taken down", "taken_down_at = datetime('now')", 0],
      ["expired", "state = 'expired', ended_at = datetime('now')", 0],
      ["published", "retention = 'published'", 0],
      ["elsewhere", "location = 'd/elsewhere/'", 0],
      ["another call's lease", "relocating_until = '2099-01-01 00:05:00'", 0],
      ["no lease", "relocating_until = NULL", 0],
    ];
    for (const [name, set, want] of cases) {
      const d = await legacy({ recordings: 1 });
      await sql(
        d.env,
        "UPDATE compute_derivatives SET relocating_until = ?1 WHERE key = ?2",
        LEASE,
        d.key,
      );
      await sql(d.env, `UPDATE compute_derivatives SET ${set} WHERE key = ?1`, d.key);
      const before = await rowOf(d.env, d.key);
      await d.env.DB.prepare(RELOCATE_SWITCH_SQL).bind(d.key, LEASE).run();
      const after = await rowOf(d.env, d.key);
      // Read the row, not `changes`: the store's tables carry triggers.
      expect([name, after?.location === null ? 1 : 0]).toEqual([name, want]);
      if (want === 0) expect(after?.location).toBe(before?.location ?? null);
    }
  });

  test("a legacy row is refused legacy_location, and the same row once relocated is promoted (MUTATION: drop both legacy_location returns of promoteDerivative)", async () => {
    const d = await legacy({ recordings: 1 });
    const refused = await promote(d.env, d.key);
    expect([refused.status, refused.body.code]).toEqual([409, "legacy_location"]);
    expect((await rowOf(d.env, d.key))?.retention).toBe("canary");
    expect((await relocate(d.env, d.key)).body.step).toBe("switched");
    const allowed = await promote(d.env, d.key);
    expect(allowed.status).toBe(200);
    expect(allowed.body.derivative).toMatchObject({ retention: "catalog", layout: "folder" });
    expect(DERIVATIVE_LAYOUTS).toEqual(["legacy", "folder"]);
  });
});

describe("no public copy is stranded, and steps belong to the row's life", () => {
  test("a refusal on the second call of a row of more than 150 files deletes every version the first call wrote (MUTATION: refuse without deleting the folder)", async () => {
    const d = await legacy({ recordings: 60 });
    expect((await relocate(d.env, d.key)).body).toMatchObject({ step: "copying", copied: 150 });
    expect(versionsUnder(d)).toHaveLength(150);
    await sql(d.env, "UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1", d.dataset);
    const refused = await relocate(d.env, d.key);
    expect([refused.status, refused.body.code]).toEqual([409, "not_eligible"]);
    expect(refused.body).toMatchObject({ deleted: 150, done: true });
    expect(versionsUnder(d)).toEqual([]);
    expect(await rowOf(d.env, d.key)).toMatchObject({ location: `d/${d.key}/` });
  });

  test("a row taken down after one call is cleaned by the next pass: d/{key}/ and every version of its would-be folder (MUTATION: drop the folder from cleanRow)", async () => {
    const d = await legacy({ recordings: 60 });
    expect(d.files.size).toBe(182);
    expect((await relocate(d.env, d.key)).body).toMatchObject({ step: "copying" });
    expect(versionsUnder(d).length).toBeGreaterThan(0);
    expect(await takedown(d.env, d.key)).toBe(200);
    const pass = await syncDerivatives(d.env);
    expect(pass).toMatchObject({ expired: 1 });
    expect(await keysUnder(derivatives(), `d/${d.key}/`)).toEqual([]);
    expect(versionsUnder(d)).toEqual([]);
  });

  test("a row that moves between the copy and the switch keeps d/{key}/, and what was written is deleted (MUTATION: leave the folder on a lost switch)", async () => {
    const d = await legacy({ recordings: 2 });
    const raw = d.env.DB;
    // The owner takes the row down while the relocation copies, just before its switch.
    const DB = wrapD1(
      raw,
      () => {},
      async (statements) => {
        if (statements.some((st) => st.sql === RELOCATE_SWITCH_SQL)) {
          await raw
            .prepare(
              "UPDATE compute_derivatives SET expires_at = datetime('now'), taken_down_at = datetime('now') WHERE key = ?1",
            )
            .bind(d.key)
            .run();
        }
      },
    );
    const result = await relocateDerivative({ ...d.env, DB }, { key: d.key, userId: 1 });
    expect(result).toMatchObject({ ok: false, code: "not_relocatable", done: true });
    expect(await rowOf(d.env, d.key)).toMatchObject({ location: `d/${d.key}/` });
    expect(versionsUnder(d)).toEqual([]);
    expect(await keysUnder(fx.harness.records, d.recordsPrefix)).toEqual([]);
    expect((await audits(d.env, d.key)).map((a) => JSON.parse(a.details).step)).toEqual([
      "refused",
    ]);
  });

  test("a row that lists a file over the read bound is refused before anything is written (MUTATION: check the size only when the file is read)", async () => {
    const d = await legacy({ recordings: 2 });
    const described = JSON.parse(
      new TextDecoder().decode(
        (await bytesOf(derivatives(), `d/${d.key}/derivative.json`)) as Uint8Array,
      ),
    ) as { files: Array<{ path: string; size: number }> };
    // The last file in order claims more than one read may take; every file before it is small.
    (described.files.at(-1) as { size: number }).size = RELOCATE_FILE_MAX_BYTES + 1;
    await derivatives().put(
      `d/${d.key}/derivative.json`,
      JSON.stringify({ ...described, format: "nemar.derivative.v1", key: d.key }),
    );
    standin.log.length = 0;
    const answer = await relocate(d.env, d.key);
    expect([answer.status, answer.body.code]).toEqual([409, "relocate_too_large"]);
    expect(standin.log.filter((r) => r.op === "PutObject")).toEqual([]);
    expect(versionsUnder(d)).toEqual([]);
  });

  test("two calls at once: one copies and switches, the other is relocate_busy; one switched audit, a whole folder (MUTATION: drop the claim)", async () => {
    const d = await legacy();
    const [a, b] = await Promise.all([relocate(d.env, d.key), relocate(d.env, d.key)]);
    expect([a, b].map((x) => x.body.step ?? x.body.code).sort()).toEqual([
      "relocate_busy",
      "switched",
    ]);
    expect(await rowOf(d.env, d.key)).toMatchObject({ location: null });
    const steps = (await audits(d.env, d.key)).map((x) => JSON.parse(x.details).step);
    expect(steps.filter((step) => step === "switched")).toHaveLength(1);
    expect(steps).not.toContain("refused");
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(d.files.size + 1);
    for (const [path, body] of d.files) {
      expect(sha((await bytesOf(pub(), `${d.publicPrefix}${path}`)) as Uint8Array)).toBe(sha(body));
    }
  });

  test("a runner file goes whole to the records bucket, never to S3, and one already there with its digest is skipped (MUTATION: send every file to the public folder)", async () => {
    const runner = enc(JSON.stringify({ gpu_name: "test", threads: 8 }));
    const d = await legacy({
      recordings: 1,
      extra: [["desc-nemarfloor_runner.json", runner]],
    });
    // The runner file is already in place from an earlier call; the table before it is not.
    await fx.harness.records.put(`${d.recordsPrefix}desc-nemarfloor_runner.json`, runner);
    const answer = await relocate(d.env, d.key);
    expect(answer.body).toMatchObject({ step: "switched", skipped: 1, copied: d.files.size - 1 });
    expect(await bytesOf(pub(), `${d.publicPrefix}desc-nemarfloor_runner.json`)).toBeNull();
    expect(
      sha(
        (await bytesOf(
          fx.harness.records,
          `${d.recordsPrefix}desc-nemarfloor_runner.json`,
        )) as Uint8Array,
      ),
    ).toBe(sha(runner));
    const publicOne = JSON.parse(
      new TextDecoder().decode(
        (await bytesOf(pub(), `${d.publicPrefix}derivative.json`)) as Uint8Array,
      ),
    ) as { files: Array<{ path: string }> };
    expect(publicOne.files.map((f) => f.path)).not.toContain("desc-nemarfloor_runner.json");
  });

  test("once switched, the old objects are deleted even after the dataset stops being eligible (MUTATION: run the gate before the cleaning step)", async () => {
    const d = await legacy({ recordings: 1 });
    expect((await relocate(d.env, d.key)).body.step).toBe("switched");
    await sql(d.env, "UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1", d.dataset);
    expect((await relocate(d.env, d.key)).body).toMatchObject({
      step: "done",
      deleted: d.files.size + 1,
    });
    expect(await keysUnder(derivatives(), `d/${d.key}/`)).toEqual([]);
  });

  test("a switch belongs to the job of the row's life: a row with another job is not read as relocated (MUTATION: drop the job from RELOCATE_SWITCHED_SQL)", async () => {
    const d = await legacy({ recordings: 1 });
    expect((await relocate(d.env, d.key)).body.step).toBe("switched");
    await sql(
      d.env,
      "UPDATE compute_derivatives SET job_id = ?1 WHERE key = ?2",
      `job_${"e".repeat(24)}`,
      d.key,
    );
    const answer = await relocate(d.env, d.key);
    expect([answer.status, answer.body.code]).toEqual([409, "not_relocatable"]);
  });
});

describe("one call at a time on a row (review round 2)", () => {
  const lease = (env: Bindings, key: string) =>
    env.DB.prepare("SELECT relocating_until FROM compute_derivatives WHERE key = ?1")
      .bind(key)
      .first<{ relocating_until: string | null }>()
      .then((r) => r?.relocating_until ?? null);

  test("a call that arrives while another holds the row is relocate_busy: a refusal read before the switch cannot delete the live folder (MUTATION: drop the claim)", async () => {
    const d = await legacy({ recordings: 2 });
    const raw = d.env.DB;
    let second: Answer | null = null;
    // While A is about to switch, the dataset goes private and B arrives: B would be refused and delete A's folder.
    const DB = wrapD1(
      raw,
      () => {},
      async (statements) => {
        if (second === null && statements.some((st) => st.sql === RELOCATE_SWITCH_SQL)) {
          await raw
            .prepare("UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1")
            .bind(d.dataset)
            .run();
          second = await relocate(d.env, d.key);
        }
      },
    );
    const first = await relocateDerivative({ ...d.env, DB }, { key: d.key, userId: 1 });
    expect(first).toMatchObject({ ok: true, step: "switched" });
    expect(second).toMatchObject({ status: 409, body: { code: "relocate_busy" } });
    // Nothing of A's folder was deleted, and the next call (the dataset still private) only cleans d/{key}/.
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(d.files.size + 1);
    expect((await relocate(d.env, d.key)).body).toMatchObject({ step: "done" });
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(d.files.size + 1);
    expect(versionsUnder(d).filter((v) => v.deleteMarker)).toEqual([]);
    expect(await rowOf(d.env, d.key)).toMatchObject({ location: null, state: "stored" });
    expect((await audits(d.env, d.key)).map((a) => JSON.parse(a.details).step)).not.toContain(
      "refused",
    );
  });

  test("the other order: a call already holding the row makes the newcomer relocate_busy, and its switch lands on a whole folder (MUTATION: drop the claim)", async () => {
    const d = await legacy({ recordings: 2 });
    const raw = d.env.DB;
    let second: Answer | null = null;
    // B holds the row; A arrives just after B's claim, before B reads the row.
    const DB = wrapD1(raw, async (statement) => {
      if (second === null && statement.startsWith("SELECT key, dataset_id")) {
        second = await relocate(d.env, d.key);
      }
    });
    const first = await relocateDerivative({ ...d.env, DB }, { key: d.key, userId: 1 });
    expect(second).toMatchObject({ status: 409, body: { code: "relocate_busy" } });
    expect(first).toMatchObject({ ok: true, step: "switched" });
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(d.files.size + 1);
    expect(versionsUnder(d).filter((v) => v.deleteMarker)).toEqual([]);
  });

  test("a lease that has passed (a crashed call) is taken over, and one still held is not (MUTATION: refuse a passed lease)", async () => {
    const d = await legacy({ recordings: 1 });
    await sql(
      d.env,
      "UPDATE compute_derivatives SET relocating_until = datetime('now', '+3 minutes') WHERE key = ?1",
      d.key,
    );
    const busy = await relocate(d.env, d.key);
    expect([busy.status, busy.body.code]).toEqual([409, "relocate_busy"]);
    expect(await keysUnder(pub(), d.publicPrefix)).toEqual([]);
    expect(await audits(d.env, d.key)).toEqual([]);
    await sql(
      d.env,
      "UPDATE compute_derivatives SET relocating_until = datetime('now', '-1 minutes') WHERE key = ?1",
      d.key,
    );
    expect((await relocate(d.env, d.key)).body.step).toBe("switched");
  });

  test("the lease is released on success and on refusal (MUTATION: drop the release)", async () => {
    const d = await legacy({ recordings: 1 });
    expect((await relocate(d.env, d.key)).body.step).toBe("switched");
    expect(await lease(d.env, d.key)).toBeNull();
    const r = await legacy({ recordings: 1, recipe: "nemar-ica", recipeVersion: "1.0.0-b5" });
    expect((await relocate(r.env, r.key)).body.code).toBe("runner_facts_unseparated");
    expect(await lease(r.env, r.key)).toBeNull();
    expect((await relocate(r.env, r.key)).body.code).toBe("runner_facts_unseparated");
  });

  test("a bucket policy that cannot be read is relocate_unavailable: the copies stay, nothing is deleted, no fault (MUTATION: abandon on relocate_unavailable)", async () => {
    const d = await legacy({ recordings: 60, tier: "unknown" });
    standin.setBucketPolicy(
      PUBLIC_BUCKET,
      withExactDerivativeCarveOuts(buildPublicAccessPolicy(PUBLIC_BUCKET, []), PUBLIC_BUCKET, [
        d.dataset,
      ]),
    );
    expect((await relocate(d.env, d.key)).body).toMatchObject({ step: "copying", copied: 150 });
    standin.failWith({ op: "GetBucketPolicy", status: 500, code: "InternalError" });
    const answer = await relocate(d.env, d.key);
    expect([answer.status, answer.body.code]).toEqual([503, "relocate_unavailable"]);
    expect(versionsUnder(d)).toHaveLength(150);
    expect((await relocate(d.env, d.key)).body).toMatchObject({ step: "switched" });
  });

  test("a call whose lease was taken over deletes nothing, even when its switch is lost (MUTATION: drop the lease from mayClearFolder)", async () => {
    const d = await legacy({ recordings: 2 });
    const raw = d.env.DB;
    // A slow call: its lease passes, another call takes the row over, and the row moves before the switch.
    const DB = wrapD1(
      raw,
      () => {},
      async (statements) => {
        if (statements.some((st) => st.sql === RELOCATE_SWITCH_SQL)) {
          await raw
            .prepare(
              "UPDATE compute_derivatives SET relocating_until = datetime('now', '+4 minutes'), taken_down_at = datetime('now'), expires_at = datetime('now', '+1 days') WHERE key = ?1",
            )
            .bind(d.key)
            .run();
        }
      },
    );
    const result = await relocateDerivative({ ...d.env, DB }, { key: d.key, userId: 1 });
    expect(result).toMatchObject({ ok: false, code: "not_relocatable", deleted: 0, done: false });
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(d.files.size + 1);
  });

  test("a lost switch on a key another job stored direct meanwhile is refused, and this job's folder is deleted (MUTATION: read any NULL location as switched)", async () => {
    const d = await legacy({ recordings: 2 });
    const raw = d.env.DB;
    const DB = wrapD1(
      raw,
      () => {},
      async (statements) => {
        if (statements.some((st) => st.sql === RELOCATE_SWITCH_SQL)) {
          await raw
            .prepare("UPDATE compute_derivatives SET location = NULL, job_id = ?1 WHERE key = ?2")
            .bind(`job_${"d".repeat(24)}`, d.key)
            .run();
        }
      },
    );
    const result = await relocateDerivative({ ...d.env, DB }, { key: d.key, userId: 1 });
    expect(result).toMatchObject({ ok: false, code: "not_relocatable", done: true });
    expect(versionsUnder(d)).toEqual([]);
    expect(await keysUnder(fx.harness.records, d.recordsPrefix)).toEqual([]);
  });
});

describe("a call that outlives its lease loses nothing (advisor ruling)", () => {
  /** The rows of a legacy row's folder, as a stored row must hold them: every file and the public description. */
  const whole = (d: Legacy) => d.files.size + 1;

  // On 2026-12-12, 20 isolated runs with 14 CPU burners peaked at 17,974.18 ms.
  test("a delete batch still in flight when the lease passes is abandoned, so the call that took over keeps its whole folder (MUTATION: drop the request bound)", async () => {
    // The advisor's repro: A's fence passed and A listed the versions; its DeleteObjects is slow, its lease passes, B
    // takes the row over and switches. A request into a folder is abandoned after its bound (shortened here).
    const installedIn = generation;
    const checkGeneration = currentGeneration();
    const d = await legacy({ recordings: 50 });
    const raw = d.env.DB;
    const env = { ...d.env, DB: wrapD1(raw, checkGeneration, checkGeneration) };
    expect(d.files.size).toBe(152);
    expect((await relocate(env, d.key)).body).toMatchObject({ step: "copying", copied: 150 });
    let flipped = false;
    // A reads the row as due (a refusal B will not see), and the date goes away again once A has audited it.
    const beforeStatement = async (statement: string) => {
      checkGeneration();
      if (!flipped && statement.startsWith("SELECT key, dataset_id")) {
        await env.DB.prepare(
          "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 minutes') WHERE key = ?1",
        )
          .bind(d.key)
          .run();
        flipped = true;
      } else if (flipped && statement.includes("INSERT INTO audit_log")) {
        await env.DB.prepare("UPDATE compute_derivatives SET expires_at = NULL WHERE key = ?1")
          .bind(d.key)
          .run();
      }
      checkGeneration();
    };
    const DB = wrapD1(raw, beforeStatement, checkGeneration);
    let b: Answer | null = null;
    checkGeneration();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (generation !== installedIn) return ORIGINAL_FETCH(input, init);
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === "GET" && new URL(req.url).searchParams.has("versions")) {
        // The listing already has its signal. Shorten the bound for the delete that follows.
        seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = 250;
      }
      if (b === null && req.method === "POST" && req.url.includes("?delete")) {
        globalThis.fetch = ORIGINAL_FETCH;
        // The delete already carries its bound. B's requests use the normal bound.
        seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
        // The guard lets an unbounded request reach S3 in the mutation check.
        const settled = AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]);
        if (!settled.aborted) {
          await new Promise<void>((resolve) =>
            settled.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        await env.DB.prepare(
          "UPDATE compute_derivatives SET relocating_until = datetime('now', '-1 seconds') WHERE key = ?1",
        )
          .bind(d.key)
          .run();
        b = await relocate(env, d.key);
        checkGeneration();
      }
      return ORIGINAL_FETCH(req);
    }) as typeof fetch;
    let failed: unknown = null;
    try {
      await relocateDerivative({ ...d.env, DB }, { key: d.key, userId: 1 });
    } catch (err) {
      failed = err;
    } finally {
      if (generation === installedIn) {
        globalThis.fetch = ORIGINAL_FETCH;
        seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
      }
    }
    expect((b as Answer | null)?.body).toMatchObject({ step: "switched" });
    expect(await rowOf(env, d.key)).toMatchObject({ location: null, state: "stored" });
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(whole(d));
    expect(failed).toMatchObject({ name: "TimeoutError" });
    expect((await relocate(env, d.key)).body).toMatchObject({ step: "done" });
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(whole(d));
  }, 54_000);

  test("a refusing call with under 90 seconds left on its lease deletes nothing (MUTATION: fence the delete on the lease value alone)", async () => {
    const d = await legacy({ recordings: 50 });
    expect((await relocate(d.env, d.key)).body).toMatchObject({ step: "copying", copied: 150 });
    const raw = d.env.DB;
    let flipped = false;
    // A reads the row as due, and its lease (the value it wrote, unchanged) has less than the headroom left.
    const DB = wrapD1(raw, async (statement) => {
      if (!flipped && statement.startsWith("SELECT key, dataset_id")) {
        await raw
          .prepare(
            "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 minutes') WHERE key = ?1",
          )
          .bind(d.key)
          .run();
        flipped = true;
      }
    });
    seams.NEMAR_RELOCATE_LEASE_SECONDS = 60;
    const a = await relocateDerivative({ ...d.env, DB }, { key: d.key, userId: 1 });
    expect(a).toMatchObject({ ok: false, code: "not_relocatable", deleted: 0, done: false });
    expect(versionsUnder(d)).toHaveLength(150);
  });

  test("a call too near its lease's end to switch answers relocate_busy, writes no description and keeps its copies (MUTATION: drop the check before the switch)", async () => {
    const d = await legacy({ recordings: 2 });
    // A lease of 60 seconds has less than the 90 of headroom left when the call reaches the switch.
    seams.NEMAR_RELOCATE_LEASE_SECONDS = 60;
    const a = await relocateDerivative(d.env, { key: d.key, userId: 1 });
    seams.NEMAR_RELOCATE_LEASE_SECONDS = undefined;
    expect(a).toMatchObject({ ok: false, code: "relocate_busy" });
    expect(await rowOf(d.env, d.key)).toMatchObject({ location: `d/${d.key}/` });
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(d.files.size);
    expect(await bytesOf(pub(), `${d.publicPrefix}derivative.json`)).toBeNull();
    // Its own lease was released: the next call switches on the copies already there.
    expect((await relocate(d.env, d.key)).body).toMatchObject({ step: "switched", copied: 0 });
  });

  test("the switch statement refuses a lease with under 90 seconds left (MUTATION: drop the headroom from RELOCATE_SWITCH_SQL)", async () => {
    const d = await legacy({ recordings: 1 });
    const near = await d.env.DB.prepare("SELECT datetime('now', '+30 seconds') AS lease").first<{
      lease: string;
    }>();
    await sql(
      d.env,
      "UPDATE compute_derivatives SET relocating_until = ?1 WHERE key = ?2",
      near?.lease,
      d.key,
    );
    await d.env.DB.prepare(RELOCATE_SWITCH_SQL).bind(d.key, near?.lease).run();
    expect(await rowOf(d.env, d.key)).toMatchObject({ location: `d/${d.key}/` });
  });

  test("a slow call's copies stop at its working budget: after a takeover's refusal no PUT of it starts, and the next refusal clears the rest (MUTATION: drop the budget)", async () => {
    // The advisor's second repro: A is slow; while its first PUT is in flight its lease passes (so its budget, two
    // minutes from its claim, is long spent), the dataset goes private, and B takes over and is refused.
    const installedIn = generation;
    const checkGeneration = currentGeneration();
    const d = await legacy({ recordings: 2 });
    const env = { ...d.env, DB: wrapD1(d.env.DB, checkGeneration, checkGeneration) };
    let b: Answer | null = null;
    let putsAfter = 0;
    checkGeneration();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (generation !== installedIn) return ORIGINAL_FETCH(input, init);
      const req = input instanceof Request ? input : new Request(input, init);
      const isPut = req.method === "PUT" && req.url.includes("nemar-derivatives");
      if (isPut && b !== null) putsAfter++;
      if (isPut && b === null) {
        await env.DB.prepare(
          "UPDATE compute_derivatives SET relocating_until = datetime('now', '-1 seconds') WHERE key = ?1",
        )
          .bind(d.key)
          .run();
        await env.DB.prepare("UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1")
          .bind(d.dataset)
          .run();
        b = await relocate(env, d.key);
        checkGeneration();
        // As much time has passed for A as the lease's expiry took: its working budget is long spent.
        seams.NEMAR_RELOCATE_CLOCK = () => Date.now() + 6 * 60_000;
      }
      return ORIGINAL_FETCH(req);
    }) as typeof fetch;
    let a: unknown;
    try {
      a = await relocateDerivative(env, { key: d.key, userId: 1 });
    } finally {
      if (generation === installedIn) {
        globalThis.fetch = ORIGINAL_FETCH;
        seams.NEMAR_RELOCATE_CLOCK = undefined;
      }
    }
    expect((b as Answer | null)?.body).toMatchObject({ code: "not_eligible" });
    expect(a).toMatchObject({ ok: true, step: "copying", copied: 1 });
    expect(putsAfter).toBe(0);
    // Only the one PUT that was in flight landed; the next refusal deletes it.
    expect(await keysUnder(pub(), d.publicPrefix)).toHaveLength(1);
    expect((await relocate(env, d.key)).body).toMatchObject({ code: "not_eligible", done: true });
    expect(versionsUnder(d)).toEqual([]);
  });

  test("a call whose budget is spent starts no copy and answers copying (MUTATION: drop the budget)", async () => {
    const d = await legacy({ recordings: 1 });
    // The clock reads the claim's time once, then the budget's end and past it.
    let reads = 0;
    seams.NEMAR_RELOCATE_CLOCK = () =>
      reads++ === 0 ? Date.now() : Date.now() + RELOCATE_WORK_BUDGET_MS + 1;
    standin.log.length = 0;
    const r = await relocateDerivative(d.env, { key: d.key, userId: 1 }).finally(() => {
      seams.NEMAR_RELOCATE_CLOCK = undefined;
    });
    expect(r).toMatchObject({ ok: true, step: "copying", copied: 0 });
    expect(standin.log.filter((x) => x.op === "PutObject")).toEqual([]);
  });

  test("a row taken down after its switch, before its cleaning, has d/{key}/ deleted by the next pass (MUTATION: leave d/{key}/ of a folder row)", async () => {
    const d = await legacy({ recordings: 1 });
    expect((await relocate(d.env, d.key)).body.step).toBe("switched");
    expect(await keysUnder(derivatives(), `d/${d.key}/`)).toHaveLength(whole(d));
    expect(await takedown(d.env, d.key)).toBe(200);
    expect(await syncDerivatives(d.env)).toMatchObject({ expired: 1 });
    expect(await keysUnder(derivatives(), `d/${d.key}/`)).toEqual([]);
    expect(versionsUnder(d)).toEqual([]);
  });

  test("a release that fails is logged and the call's own answer stands (MUTATION: let the release throw)", async () => {
    const d = await legacy({ recordings: 1 });
    const DB = wrapD1(d.env.DB, (statement) => {
      if (statement === RELOCATE_RELEASE_SQL) throw new Error("D1 went away");
    });
    let answer: unknown;
    const lines = await logged(async () => {
      answer = await relocateDerivative({ ...d.env, DB }, { key: d.key, userId: 1 });
    });
    expect(answer).toMatchObject({ ok: true, step: "switched" });
    expect(lines.some((l) => l.includes("relocate_release_failed"))).toBe(true);
  });
});
