/**
 * The derivative store (portable compute, card V1b; ADR 0123 as amended 2026-11-16; plan D14), against NEMAR's
 * REAL routes and services: the admin router behind its real authentication, over a real migrated database
 * (bun:sqlite behind `realD1`), Miniflare's R2 through the Worker's own bindings for the records, results and
 * derivatives buckets, the one real S3-interface stand-in over those three buckets (the endpoint the signer
 * addresses, which no test can reach on R2), and one real loopback server for the two EXTERNAL services the Zarr
 * source check reads (GitHub, and the serving copy's index). Nothing of NEMAR is stood in for. What is played is
 * a container's end: a runner job is dispatched through the real `dispatchPipelineJob`, then its product and the
 * launcher's manifest are written to the results bucket where the launcher would have uploaded them and its state
 * is set with SQL the table accepts (the runner's own path to `finished` is `compute-runner-queue.test.ts`'s),
 * and the real stamp sync reads the record. The one misbehavior played at the EXTERNAL boundary is a derivatives
 * bucket that stores half of what a copy sends (`lossyBucket`), which is what a copy that ended short is.
 *
 * Every case that names a MUTATION is held by that line: remove it and the case fails.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import {
  RECIPE_SOURCE_COMMIT_FLAG,
  checkpointMapAt,
  findRecipe,
  recipeArguments,
  recipeInputStoresPath,
  recipeRequiredOutputs,
} from "../../shared/compute-recipes";
import {
  SERVING_INDEX_CONTAINER_PATH,
  resultsLauncherKey,
  resultsOutputKey,
} from "../../shared/contract/compute-launch";
import {
  CANARY_DAYS,
  SERVING_PROFILE_SENTENCE,
  derivativeKey,
  derivativeKeyText,
  derivativePublicPrefix,
  derivativeRecordsPrefix,
  inputDigest,
  inputDigestV2,
  inputDigestV3,
} from "../../shared/contract/derivatives";
import {
  FIRST_PARTY_IMAGE_REPOSITORY,
  MANIFEST_V0,
  PIPELINE_RELEASE_FORMAT,
  type PipelineReleaseObject,
  manifestSha256,
  manifestText,
  parseManifest,
  releaseObjectKey,
} from "../../shared/contract/pipeline-release";
import { AUDIT_IF_PREVIOUS_CHANGED_SQL } from "../src/db/audit-log";
import {
  ADVANCE_COPIED_SQL,
  DERIVATIVE_MAX_ATTEMPTS,
  DERIVATIVE_TICK_MAX_OBJECTS,
  DERIVATIVE_TICK_ROWS,
  DERIVATIVE_TICK_STAMPS,
  DERIVATIVE_TICK_SUBREQUEST_CEILING,
  type DerivativeRow,
  type DerivativeSyncResult,
  INSERT_DERIVATIVE_SQL,
  PROMOTE_CATALOG_SQL,
  PROMOTE_PUBLISHED_SQL,
  RESTORE_KEY_SQL,
  SKIP_STAMP_SQL,
  STORE_ROW_DATED_SQL,
  SUPERSEDE_CATALOG_DATED_SQL,
  UNKEYABLE_WORDS,
  derivativeTickWorstCase,
  derivativeTickWorstCaseD1,
  derivativesLogLine,
  partialGuardSql,
  promoteDerivative,
  raiseAncestorSql,
  runComputeDerivativesCron,
  runComputeDerivativesTickCron,
  syncDerivatives,
} from "../src/services/compute-derivatives";
import { readInputStores } from "../src/services/compute-input-stores";
import {
  dispatchPipelineJob,
  recipeJobSpec,
  servingIndexForRun,
  sourceCommitForRun,
  syncPipelineStamps,
} from "../src/services/compute-pipeline";
import { pipelineEligibleSql } from "../src/services/compute-pipeline-eligibility";
import { getPolicy, putPolicy } from "../src/services/compute-policy";
import { recordKey, sha256Hex } from "../src/services/compute-records";
import {
  ComputeS3Error,
  computeS3,
  copyObject,
  presignGet,
  presignPut,
} from "../src/services/compute-s3";
import { deleteDatasetCascade } from "../src/services/deletion";
import type { VerifiedRelease } from "../src/services/pipeline-release-resolve";
import type { Bindings } from "../src/types/bindings";
import {
  COMPUTE_KEYS,
  type ComputeWho,
  makeComputeApp,
  seedComputeUsers,
} from "./helpers/compute-app";
import { COMPUTE_RESET_BUDGET_MS, HARNESS_BUCKETS } from "./helpers/compute-harness";
import {
  type LifecycleFixture,
  RUNTIME_IMAGE,
  RUNTIME_IMAGE_DIGEST,
  startLifecycleFixture,
} from "./helpers/compute-lifecycle-fixture";
import {
  FLOOR_TUPLE,
  GRANDFATHERED_FLOOR_VERSION,
  fixtureRecipe,
  fundPipelines,
  pinGrandfatheredFloor,
  recipeRecord,
  seedEegDataset,
  seedPipelinesAccount,
} from "./helpers/compute-pipeline-fixture";
import {
  type ComputeS3Standin,
  STANDIN_READ_ATTEMPTS,
  STANDIN_READ_PAUSE_MS,
  startComputeS3Standin,
} from "./helpers/compute-s3-standin";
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

const DERIVATIVES_BUCKET = "nemar-compute-derivatives";
/**
 * The public bucket (versioned, as `nemar` is), where a relocation (card D3) moves a stored row's files: a row
 * whose files are still under `d/{key}/` is never promoted, so every promotion here is of a relocated row.
 */
const PUBLIC_BUCKET = "nemar-dev";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const SOURCE = "fedcba9876543210fedcba9876543210fedcba98";
const READER = "eegprep-lean@0.3.1+89abcdef0123456789abcdef0123456789abcdef";
const STORES = ["sub-01/eeg/sub-01_task-rest_eeg.edf", "sub-02/eeg/sub-02_task-rest_eeg.edf"];
const CONTENT = "ab".repeat(32);
const LOCATIONS = "cd".repeat(32);
const ADMIN = { kind: "admin", userId: 1 } as const;

let fx: LifecycleFixture;
let derivatives: R2Bucket;
let publicBucket: R2Bucket;
let standin: ComputeS3Standin;
let computeUsers: Record<ComputeWho, number>;
let github: GithubCompareStandin;
const handle = makeComputeApp();
/**
 * What the played derivatives bucket does to a copy, by key: store half of it (`truncate`), store the same
 * number of bytes with one flipped (`corrupt`), or let something happen first (`beforePut`, which stands for
 * the rest of the world moving while a copy is in flight).
 */
const lossy = {
  truncate: (_key: string): boolean => false,
  corrupt: (_key: string): boolean => false,
  beforePut: async (_key: string): Promise<void> => {},
};
const resetLossy = () => {
  lossy.truncate = () => false;
  lossy.corrupt = () => false;
  lossy.beforePut = async () => {};
};
/** A second bucket the S3 interface serves, for a binding and a bucket name that do not agree. */
const ELSEWHERE_BUCKET = "nemar-compute-elsewhere";
let elsewhere: R2Bucket;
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

/** A derivatives bucket whose copies go wrong as `lossy` says, by key. */
function lossyBucket(real: R2Bucket): R2Bucket {
  return {
    get: (k: string) => real.get(k),
    head: (k: string) => real.head(k),
    list: (o?: Parameters<R2Bucket["list"]>[0]) => real.list(o),
    delete: (k: string | string[]) => real.delete(k),
    put: async (k: string, v: Uint8Array | string, o?: Parameters<R2Bucket["put"]>[2]) => {
      await lossy.beforePut(k);
      let body = v;
      if (typeof v !== "string" && lossy.truncate(k)) {
        body = v.slice(0, Math.max(1, Math.floor(v.length / 2)));
      } else if (typeof v !== "string" && lossy.corrupt(k)) {
        body = Uint8Array.from(v);
        body[0] = (body[0] as number) ^ 1;
      }
      return real.put(k, body, o);
    },
  } as unknown as R2Bucket;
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

const emptyDerivatives = async (): Promise<void> => {
  await emptyBucket(derivatives);
  await emptyBucket(elsewhere);
  await emptyBucket(publicBucket);
};

// The derivatives buckets' own instance, replaced before a test when an abandoned one took workerd down.
const derivativesHost = keepMiniflareForFile({
  start: () =>
    retryInfrastructure("miniflare", () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response('ok') } }",
            compatibilityDate: "2024-12-01",
            r2Buckets: ["COMPUTE_DERIVATIVES", "COMPUTE_ELSEWHERE", "PUBLIC"],
          }),
        async (mf) => {
          const bucket = (await mf.getR2Bucket("COMPUTE_DERIVATIVES")) as unknown as R2Bucket;
          const other = (await mf.getR2Bucket("COMPUTE_ELSEWHERE")) as unknown as R2Bucket;
          const pub = (await mf.getR2Bucket("PUBLIC")) as unknown as R2Bucket;
          await bucket.list({ limit: 1 });
          await other.list({ limit: 1 });
          await pub.list({ limit: 1 });
          return { bucket, other, pub };
        },
      ),
    ),
  probe: ({ bucket }) => bucket.list({ limit: 1 }),
});
/** What the S3 interface serves, read on every request: refreshed before each test (`useLiveBuckets`). */
const standinBuckets: Record<string, R2Bucket> = {};

/** Point the module's buckets and the S3 interface at the live instances (new ones after a replacement). */
function useLiveBuckets(): void {
  derivatives = derivativesHost.current.bucket;
  elsewhere = derivativesHost.current.other;
  publicBucket = derivativesHost.current.pub;
  standinBuckets[PUBLIC_BUCKET] = publicBucket;
  standinBuckets[HARNESS_BUCKETS.records] = fx.harness.records;
  standinBuckets[HARNESS_BUCKETS.results] = fx.harness.results;
  standinBuckets[DERIVATIVES_BUCKET] = lossyBucket(derivatives);
  standinBuckets[ELSEWHERE_BUCKET] = elsewhere;
}

beforeAll(async () => {
  fx = await startLifecycleFixture();
  github = startGithubCompareStandin();
  seams.NEMAR_GITHUB_API_URL = github.url;
  seams.NEMAR_ZARR_INDEX_BASE = github.indexBase;
  useLiveBuckets();
  // The S3 interface over the three buckets: a server-side copy goes from the results bucket to this one.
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
  resetLossy();
  computeUsers = await seedComputeUsers(fx.harness.db);
}, COMPUTE_RESET_BUDGET_MS);

afterAll(async () => {
  github?.stop();
  seams.NEMAR_GITHUB_API_URL = previous.github;
  seams.NEMAR_ZARR_INDEX_BASE = previous.index;
  seams.NEMAR_COMPUTE_S3_URL = previous.s3;
  standin?.stop();
  await fx?.dispose();
}, 30_000);

/**
 * No public bucket configured: what a production-shaped Worker gets here. Production drops the test endpoint, so
 * with the bucket configured its requests would go to a real S3 host; without it nothing can.
 */
const NO_PUBLIC_STORE: Partial<Bindings> = {
  S3_BUCKET: undefined,
  AWS_REGION: undefined,
  AWS_ACCESS_KEY_ID: undefined,
  AWS_SECRET_ACCESS_KEY: undefined,
  S3_ENDPOINT_URL: undefined,
};

/**
 * Development: compute runs there; the store is bound unless a case says it is not, and the public bucket is
 * configured through its test endpoint (a relocation writes there, and a relocated row's cleanup deletes there). A
 * production-shaped environment gets no public bucket (`NO_PUBLIC_STORE`).
 */
const envOf = (over: Partial<Bindings> = {}): Bindings =>
  fx.env({
    ENVIRONMENT: "development",
    COMPUTE_RUNNERS_ENABLED: "1",
    COMPUTE_DERIVATIVES: derivatives,
    COMPUTE_DERIVATIVES_BUCKET_NAME: DERIVATIVES_BUCKET,
    S3_BUCKET: PUBLIC_BUCKET,
    AWS_REGION: "auto",
    AWS_ACCESS_KEY_ID: standin.accessKeyId,
    AWS_SECRET_ACCESS_KEY: standin.secretAccessKey,
    S3_ENDPOINT_URL: `${standin.url}/${PUBLIC_BUCKET}`,
    ...(over.ENVIRONMENT === "production" ? NO_PUBLIC_STORE : {}),
    ...over,
  });

let seq = 0;
const freshId = () => `nm${String(30_000 + ++seq).padStart(6, "0")}`;

/** A public EEG dataset whose Zarr copy is ready and whose tag and index name `COMMIT`. */
async function dataset(id = freshId()): Promise<string> {
  const env = envOf();
  // A real owner: the cascade refuses a dataset the catalog sentinel owns.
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
  await envOf()
    .DB.prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
       VALUES (?1, ?2, ?3, 'ezid', '2026-06-01 00:00:00')`,
    )
    .bind(id, version, `10.82901/nemar.${id}.v${version}`)
    .run();
  github.tag(id, `v${version}`, COMMIT);
}

const dispatch = (
  env: Bindings,
  id: string,
  over: Partial<Parameters<typeof dispatchPipelineJob>[1]> = {},
) => dispatchPipelineJob(env, { recipe: "nemar-floor", datasetId: id, actor: ADMIN, ...over });

const enc = (text: string) => new TextEncoder().encode(text);

interface Row {
  path: unknown;
  group: unknown;
  content_sha256: unknown;
  locations?: unknown;
}

const rowsOf = (paths: string[]): Row[] =>
  paths.map((path) => ({ path, group: "eeg", content_sha256: CONTENT, locations: LOCATIONS }));

const TABLE_HEADER = "path\tdatatype\tstatus\tcode\tstep\tdetail";
const tableOf = (codes: string[] = []): string =>
  `${[
    TABLE_HEADER,
    ...STORES.map((p) => `${p}\teeg\tsucceeded\tn/a\tn/a\tn/a`),
    ...codes.map((c, i) => `sub-0${i + 3}/eeg/x.edf\teeg\tfailed\t${c}\tload\tn/a`),
  ].join("\n")}\n`;

interface ZarrJobOptions {
  id?: string;
  /** Rows of `stores_content`; default two stores read with locations. */
  rows?: unknown;
  stores?: unknown;
  unread?: unknown;
  /** The digest the record states (and the stamp stores); default `inputDigestV2` of the rows. */
  digest?: string;
  /** Set the stamp's digest to this after the sync (a stamp the card's Q0b check would not have stored). */
  stampDigest?: string | null;
  codes?: string[];
  /** Extra product files besides the record and the table; default 3, five files in all. */
  extra?: number;
  /** Add `--recording <path>` to the recorded specification. */
  recording?: boolean;
  /** More product files, by relative path (a manifest that lists `derivative.json`, say). */
  names?: string[];
  process?: unknown;
  /** Dispatch as an administrator's rerun (ADR 0118, amendment of 2026-11-30). */
  rerun?: boolean;
  /** The recipe version the stamp and its record name; default the grandfathered floor's. */
  recipeVersion?: string;
  /**
   * A version 3 record (ADR 0123, amendment 2026-12-04): its `stores_unread_rows`, with the scheme stated and
   * the default digest `inputDigestV3` of the rows and these. Left out, the record is version 2 as before.
   */
  unreadRows?: unknown;
  /** The `input_digest_scheme` a version 3 record states; default `nemar.input-digest.v3`. */
  scheme?: unknown;
  /**
   * The per-store file of a version 3 record: written and named by default; `omit` writes none (the record still
   * names one), `tamper` writes other bytes than the record names, and `unnamed` writes it but the record names
   * no `stores_file`.
   */
  storesFile?: "omit" | "tamper" | "unnamed" | "longer";
}

interface Made {
  id: string;
  jobId: string;
  stampId: number;
  version: string;
  /** The product's relative paths and bytes, as the launcher uploaded them. */
  files: Map<string, string>;
}

/** The product, its manifest and the finished state of a job the real dispatch made. */
async function finishJob(
  env: Bindings,
  jobId: string,
  id: string,
  recordText: string,
  table: string,
  extra: number,
  names: string[] = [],
  more: Array<[string, string]> = [],
): Promise<Map<string, string>> {
  const floor = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
  const wanted = recipeRequiredOutputs(floor);
  const files = new Map<string, string>([
    [wanted.record, recordText],
    [wanted.table, table],
  ]);
  for (let n = 1; n <= extra; n++)
    files.set(`product/sub-0${n}_qc.json`, JSON.stringify({ n, id }));
  for (const name of names) files.set(`product/${name}`, JSON.stringify({ name, id }));
  for (const [path, text] of more) files.set(path, text);
  const manifest: Array<{ path: string; size: number; sha256: string }> = [];
  for (const [path, text] of files) {
    const bytes = enc(text);
    await fx.harness.results.put(resultsOutputKey(jobId, path), bytes);
    manifest.push({ path, size: bytes.length, sha256: await sha256Hex(bytes) });
  }
  await fx.harness.results.put(
    resultsLauncherKey(jobId, "manifest.json"),
    enc(JSON.stringify({ job_id: jobId, files: manifest })),
  );
  await env.DB.prepare(
    "UPDATE compute_jobs SET state = 'finished', ended_at = datetime('now') WHERE id = ?1",
  )
    .bind(jobId)
    .run();
  return new Map([...files].map(([path, text]) => [path.slice("product/".length), text]));
}

/** A Zarr run of `nemar-floor`, dispatched for real and finished, its stamp synced by the real sync. */
async function zarrJob(o: ZarrJobOptions = {}): Promise<Made> {
  const env = envOf();
  // NEMAR's own jobs are made for the service account, whatever executor runs them.
  await seedPipelinesAccount(env, { reuse: true });
  await fundPipelines(env);
  const id = o.id ?? (await dataset());
  const r = await dispatch(env, id, { executor: "runner", rerun: o.rerun === true });
  if (!r.ok) throw new Error(`not dispatched: ${r.code}`);
  const recipeVersion = o.recipeVersion ?? GRANDFATHERED_FLOOR_VERSION;
  await pinGrandfatheredFloor(env.DB, r.stampId, {
    version: recipeVersion,
    rerun: o.rerun === true,
  });
  const version = r.version;
  const rows = o.rows ?? rowsOf(STORES);
  const v3 = o.unreadRows !== undefined || o.scheme !== undefined;
  let digest = o.digest;
  if (digest === undefined) {
    try {
      digest = v3
        ? await inputDigestV3(rows as never, (o.unreadRows ?? []) as never)
        : await inputDigestV2(rows as never);
    } catch {
      digest = `sha256:${"0123456789abcdef".repeat(4)}`;
    }
  }
  const lists = {
    stores: o.stores ?? STORES,
    stores_content: rows,
    stores_unread: o.unread ?? [],
  };
  // A version 3 record keeps scalars only; its lists are the per-store file (ADR 0123, amendment 2026-12-04).
  const more: Array<[string, string]> = [];
  let storesFile: { sha256: string; bytes: number } | undefined;
  if (v3) {
    const text = JSON.stringify({
      ...lists,
      stores_unread_rows: o.unreadRows ?? [],
      reader_locations: null,
    });
    const bytes = enc(text);
    storesFile = { sha256: await sha256Hex(bytes), bytes: bytes.length };
    const path = recipeInputStoresPath(findRecipe("nemar-floor") as never);
    if (o.storesFile === "tamper") more.push([path, text.replace("eeg", "meg")]);
    else if (o.storesFile === "longer") more.push([path, `${text} `]);
    else if (o.storesFile !== "omit") more.push([path, text]);
  }
  const record = recipeRecord({
    recipe: { id: "nemar-floor", version: recipeVersion },
    dataset: { id, version, source_commit: COMMIT },
    reader: READER,
    process:
      o.process === undefined ? { build: "nemar-process-test", image_tag: "test" } : o.process,
    input: {
      kind: "zarr",
      zarr_engine_version: "0.4.2",
      input_digest: digest,
      ...(v3
        ? {
            input_digest_scheme: o.scheme ?? "nemar.input-digest.v3",
            ...(o.storesFile === "unnamed" ? {} : { stores_file: storesFile }),
          }
        : lists),
    },
  });
  const files = await finishJob(
    env,
    r.jobId,
    id,
    record,
    tableOf(o.codes),
    o.extra ?? 3,
    o.names ?? [],
    more,
  );
  if (o.recording) {
    const key = recordKey(r.jobId, "spec.json");
    const spec = JSON.parse((await (await fx.harness.records.get(key))?.text()) as string);
    spec.args = [...spec.args, "--recording", STORES[0]];
    const bytes = enc(JSON.stringify(spec));
    await fx.harness.records.put(key, bytes);
    await env.DB.prepare("UPDATE compute_jobs SET spec_digest = ?1 WHERE id = ?2")
      .bind(await sha256Hex(bytes), r.jobId)
      .run();
  }
  const sync = await syncPipelineStamps(env);
  if (sync.succeeded !== 1) throw new Error(`the stamp did not succeed: ${JSON.stringify(sync)}`);
  // The stamp's own coverage check (card Q0b) stores a Zarr digest only when the record shows it whole, and
  // the derivative store repeats every check itself. A case that fails one of them alone needs a stamp that
  // holds the record's digest anyway, so it is set here, in the shape of its column, unless the case says
  // what the stamp holds (a digest, or none).
  const held =
    o.stampDigest === undefined
      ? (
          await env.DB.prepare("SELECT input_digest FROM compute_pipeline_stamps WHERE id = ?1")
            .bind(r.stampId)
            .first<{ input_digest: string | null }>()
        )?.input_digest === null
        ? digest
        : undefined
      : o.stampDigest;
  if (held !== undefined) {
    await env.DB.prepare("UPDATE compute_pipeline_stamps SET input_digest = ?1 WHERE id = ?2")
      .bind(held, r.stampId)
      .run();
  }
  return { id, jobId: r.jobId, stampId: r.stampId, version, files };
}

/**
 * A BIDS run (Tapis) of `nemar-floor`, finished the same way. `sourceCommit` is the commit the record states: by
 * default the one the dispatcher handed it (`--source-commit`, the tag's, `COMMIT`; ADR 0143), as nemar-process
 * writes it; null is a record that states none.
 */
async function bidsJob(
  over: {
    id?: string;
    sourceCommit?: string | null;
    stampDigest?: string;
    /**
     * Keep the registry's current version instead of pinning the grandfathered one: only for a case that reads the
     * coverage card, which counts the registry's current version alone (a pinned run is never in it).
     */
    atRegistryVersion?: boolean;
  } = {},
): Promise<Made> {
  const env = envOf();
  await seedPipelinesAccount(env, { reuse: true });
  await fundPipelines(env);
  const id = over.id ?? (await dataset());
  const r = await dispatch(env, id);
  if (!r.ok) throw new Error(`not dispatched: ${r.code}`);
  if (over.atRegistryVersion !== true) await pinGrandfatheredFloor(env.DB, r.stampId);
  const record = recipeRecord({
    ...(over.atRegistryVersion === true
      ? {}
      : { recipe: { id: "nemar-floor", version: GRANDFATHERED_FLOOR_VERSION } }),
    dataset: {
      id,
      version: r.version,
      source_commit: over.sourceCommit === undefined ? COMMIT : over.sourceCommit,
    },
  });
  const files = await finishJob(env, r.jobId, id, record, tableOf(), 1);
  const sync = await syncPipelineStamps(env);
  if (sync.succeeded !== 1) throw new Error("the stamp did not succeed");
  if (over.stampDigest !== undefined) {
    await env.DB.prepare("UPDATE compute_pipeline_stamps SET input_digest = ?1 WHERE id = ?2")
      .bind(over.stampDigest, r.stampId)
      .run();
  }
  return { id, jobId: r.jobId, stampId: r.stampId, version: r.version, files };
}

/** The arguments with every `--source-commit` and its value taken out. */
const withoutSourceCommit = (args: readonly string[]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--source-commit") i++;
    else out.push(args[i] as string);
  }
  return out;
};

/**
 * Rewrite a job's RECORDED specification (what the dispatcher wrote before the job existed) and the digest the
 * job row keeps of it, as a case needs a specification the dispatcher would have written otherwise.
 */
async function rewriteSpec(
  env: Bindings,
  jobId: string,
  change: (spec: { args: string[]; serving_index?: unknown }) => void,
): Promise<void> {
  const key = recordKey(jobId, "spec.json");
  const spec = JSON.parse((await (await fx.harness.records.get(key))?.text()) as string);
  change(spec);
  const bytes = enc(JSON.stringify(spec));
  await fx.harness.records.put(key, bytes);
  await env.DB.prepare("UPDATE compute_jobs SET spec_digest = ?1 WHERE id = ?2")
    .bind(await sha256Hex(bytes), jobId)
    .run();
}

// --- Reads -----------------------------------------------------------------------------------------------------

interface Der
  extends Pick<DerivativeRow, "engine" | "profile" | "quality_plugins" | "serving_index"> {
  checkpoint_map: string | null;
  key: string;
  dataset_id: string;
  version: string;
  recipe: string;
  recipe_version: string;
  input: string;
  location: string | null;
  state: string;
  retention: string;
  failure: string | null;
  copied: number;
  object_count: number;
  bytes: number;
  attempts: number;
  last_attempt_at: string | null;
  ended_at: string | null;
  stored_at: string | null;
  superseded_at: string | null;
  expires_at: string | null;
  doi: string | null;
  stamp_id: number;
  job_id: string;
  image_digest: string;
  input_digest: string;
  parent_key: string | null;
  unread_stores: number | null;
}

const all = async (env: Bindings, where = "1 = 1"): Promise<Der[]> =>
  (
    await env.DB.prepare(
      `SELECT * FROM compute_derivatives WHERE ${where} ORDER BY created_at, key`,
    ).all<Der>()
  ).results;

const one = async (env: Bindings, where = "1 = 1"): Promise<Der> => {
  const rows = await all(env, where);
  expect(rows).toHaveLength(1);
  return rows[0] as Der;
};

const keysUnder = async (key: string): Promise<string[]> => {
  const listed = await derivatives.list({ prefix: `d/${key}/` });
  return listed.objects.map((o) => o.key).sort();
};

const copiesMade = () =>
  standin.log.filter((r) => r.op === "CopyObject" && r.bucket === DERIVATIVES_BUCKET).length;

const sql = async (env: Bindings, text: string, ...binds: unknown[]) =>
  env.DB.prepare(text)
    .bind(...binds)
    .run();

const syncAll = async (env: Bindings, over: { maxObjects?: number; maxDeletes?: number } = {}) => {
  const r = await syncDerivatives(env, over);
  if (!r.available) throw new Error("the store is dark");
  return r;
};

/** A day passes over a row that ended: what a later sync, a day on, finds. */
const settle = (env: Bindings, key: string) =>
  sql(
    env,
    "UPDATE compute_derivatives SET ended_at = datetime('now', '-2 days') WHERE key = ?1",
    key,
  );

const keyOfStamp = async (env: Bindings, stampId: number): Promise<string> => {
  const s = await env.DB.prepare(
    "SELECT dataset_id, version, recipe, recipe_version, engine, input, input_digest FROM compute_pipeline_stamps WHERE id = ?1",
  )
    .bind(stampId)
    .first<Record<string, string>>();
  const x = s as Record<string, string>;
  return derivativeKey({
    dataset: x.dataset_id as string,
    version: x.version as string,
    recipe: x.recipe as string,
    recipe_version: x.recipe_version as string,
    engine: x.engine as string,
    input: x.input as string,
    profile: x.input === "zarr" ? "serving" : "archive",
    input_digest: x.input_digest as string,
  });
};

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  method: "GET" | "POST",
  path: string,
  who: ComputeWho,
  body?: unknown,
  env: Bindings = envOf(),
): Promise<Reply> {
  const res = await handle(
    new Request(`http://api.test/admin${path}`, {
      method,
      headers: { Authorization: `Bearer ${COMPUTE_KEYS[who]}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed };
}

const retention = (key: string, who: ComputeWho, klass: unknown, env?: Bindings) =>
  call("POST", `/compute/derivatives/${key}/retention`, who, { class: klass }, env);

/**
 * Relocate a stored row through the real admin route until it is done (card D3): its files move from `d/{key}/`
 * into its folder of the public bucket, and its old objects are deleted. Its dataset is given an open license
 * first, as a relocation without a carve-out requires (ADR 0175 decision 8). The row as it then stands.
 */
async function relocated(key: string, env: Bindings = envOf()): Promise<Der> {
  await sql(
    env,
    `UPDATE datasets SET license_tier = 'attribution'
      WHERE dataset_id = (SELECT dataset_id FROM compute_derivatives WHERE key = ?1)`,
    key,
  );
  for (let call_ = 0; call_ < 10; call_++) {
    const r = await call("POST", `/compute/derivatives/${key}/relocate`, "admin", {}, env);
    expect([r.status, r.body.code]).toEqual([200, undefined]);
    if (r.body.step === "done") return one(env, `key = '${key}'`);
  }
  throw new Error("the relocation did not finish");
}

/** The keys of a relocated row's public folder. */
const publicKeysUnder = async (row: Der): Promise<string[]> => {
  const listed = await publicBucket.list({
    prefix: derivativePublicPrefix({
      dataset: row.dataset_id,
      recipe: row.recipe,
      recipe_version: row.recipe_version,
      version: row.version,
      input: row.input,
      job_id: row.job_id,
    }),
  });
  return listed.objects.map((o) => o.key).sort();
};

// --- A first derivative -------------------------------------------------------------------------------------------

async function keyedReleaseDerivative() {
  const env = envOf();
  await zarrJob();
  // Key the finished run before changing the policy, so this exercises the description reader.
  expect(await syncAll(env, { maxObjects: 1 })).toMatchObject({ created: 1, stored: 0 });
  const row = await one(env);
  const text = manifestText(
    await Bun.file(
      new URL("../../test/fixtures/pipeline-release/engine-unseen.print.txt", import.meta.url),
    ).text(),
  );
  const object: PipelineReleaseObject = {
    format: PIPELINE_RELEASE_FORMAT,
    manifest_format: MANIFEST_V0,
    provider: "nemar",
    release: "0.1.12",
    flavor: "cuda",
    image: {
      ref: `${FIRST_PARTY_IMAGE_REPOSITORY}@${row.image_digest}`,
      digest: row.image_digest,
    },
    admitted: { at: "2026-12-15T00:00:00.000Z", by: "person", user_id: computeUsers.owner },
    manifest_text: text,
    manifest_sha256: await manifestSha256(text),
  };
  return { env, row, object, key: releaseObjectKey(row.image_digest) };
}

async function bindFixtureRelease(env: Bindings, object: PipelineReleaseObject) {
  const { policy, version } = await getPolicy(env.DB);
  const { provider, release, manifest_sha256 } = object;
  const result = await putPolicy(
    env.DB,
    computeUsers.owner,
    {
      ...policy,
      pipelines: {
        ...policy.pipelines,
        release: {
          provider,
          release,
          images: { cuda: { digest: object.image.digest, manifest_sha256 } },
        },
      },
    },
    undefined,
    "policy",
    { releaseChange: true, expectedVersion: version },
  );
  expect(result.ok).toBe(true);
}

/** The floor version of the nemar-process 0.1.12 release, newer than the grandfathered one. */
const RELEASED_FLOOR_VERSION = "1.0.0-b6";

/**
 * Admit the real nemar-process 0.1.12 manifest on an image no run has used yet, naming the floor `floorVersion` when
 * one is given.
 */
async function admitReleasedFloor(
  digit: string,
  floorVersion = RELEASED_FLOOR_VERSION,
): Promise<PipelineReleaseObject> {
  const digest = `sha256:${digit.repeat(64)}`;
  const text = manifestText(
    await Bun.file(
      new URL("../../test/fixtures/pipeline-release/v0.1.12-cuda.print.txt", import.meta.url),
    ).text(),
  ).replace(`"nemar-floor": "${RELEASED_FLOOR_VERSION}"`, `"nemar-floor": "${floorVersion}"`);
  const object: PipelineReleaseObject = {
    format: PIPELINE_RELEASE_FORMAT,
    manifest_format: MANIFEST_V0,
    provider: "nemar",
    release: "0.1.12",
    flavor: "cuda",
    image: { ref: `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}`, digest },
    admitted: { at: "2026-12-15T00:00:00.000Z", by: "person", user_id: computeUsers.owner },
    manifest_text: text,
    manifest_sha256: await manifestSha256(text),
  };
  await fx.harness.records.put(releaseObjectKey(digest), JSON.stringify(object));
  return object;
}

/** Make that manifest the policy's current release. */
async function promoteReleasedFloor(env: Bindings, digit = "c"): Promise<{ digest: string }> {
  const object = await admitReleasedFloor(digit);
  await bindFixtureRelease(env, object);
  return { digest: object.image.digest };
}

type DerivativeProvenance = {
  GeneratedBy: {
    image_digest: string;
    release?: Pick<PipelineReleaseObject, "provider" | "release" | "manifest_sha256">;
  };
};

// The tick returns null when unavailable and only returns counts for an available store.
type DerivativeTickCounts = Extract<DerivativeSyncResult, { available: true }>;

describe("a finished Zarr job becomes a stored derivative", () => {
  test("a release bucket get fault leaves the row copying without a description until retry", async () => {
    const { env, row, object, key } = await keyedReleaseDerivative();
    const parsed = parseManifest(object.manifest_format, object.manifest_text);
    if (!parsed.ok) throw new Error("expected a valid fixture manifest");
    // @ts-expect-error Parsed release facts alone lack the verified policy-binding brand.
    const unverified: VerifiedRelease = { object, manifest: parsed.manifest };
    void unverified;
    const records = fx.harness.records;
    await records.put(key, JSON.stringify(object));
    await bindFixtureRelease(env, object);
    const faulting = envOf({
      COMPUTE_RECORDS: new Proxy(records, {
        get(target, prop) {
          if (prop === "get") {
            return async (...args: Parameters<typeof target.get>) => {
              if (args[0] === key) throw new Error("release fixture read failed");
              return target.get(...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    });
    const description = `d/${row.key}/derivative.json`;
    const logs = await logged(async () => {
      expect(await syncAll(faulting)).toMatchObject({ stored: 0, errored: 1 });
    });
    expect(logs).toContain(
      `[pipeline-release] release_unreadable digest=${row.image_digest} class=Error`,
    );
    expect(await one(env)).toMatchObject({ state: "copying", stored_at: null });
    expect(await derivatives.get(description)).toBeNull();
    expect(await syncAll(env)).toMatchObject({ stored: 1, errored: 0 });
    const doc = await (await derivatives.get(description))?.json<DerivativeProvenance>();
    expect(doc).toBeDefined();
    expect(doc?.GeneratedBy.release).toEqual({
      provider: object.provider,
      release: object.release,
      manifest_sha256: object.manifest_sha256,
    });
  });

  test.each([
    "bound then tampered",
    "absent",
    "unbound",
    "unbound then bound",
    "tampered",
    "invalid schema",
    "invalid manifest",
  ] as const)("records storage-time release provenance (%s)", async (case_) => {
    const { env, row, object, key } = await keyedReleaseDerivative();
    if (case_ === "invalid manifest") {
      object.manifest_text = "{}";
      object.manifest_sha256 = await manifestSha256(object.manifest_text);
    }
    const { provider, release, manifest_sha256 } = object;
    if (case_ !== "unbound" && case_ !== "unbound then bound") {
      await bindFixtureRelease(env, object);
    }
    const records = fx.harness.records;
    const tampered = JSON.stringify({ ...object, manifest_text: `${object.manifest_text} ` });
    if (case_ === "tampered") await records.put(key, tampered);
    else if (case_ === "invalid schema") await records.put(key, JSON.stringify({ provider }));
    else if (case_ !== "absent") await records.put(key, JSON.stringify(object));

    const logs = await logged(async () => {
      expect(await syncAll(env)).toMatchObject({ stored: 1, errored: 0 });
    });
    if (case_ === "tampered") {
      expect(logs).toContain(`[pipeline-release] release_tampered digest=${row.image_digest}`);
    }
    if (case_ === "invalid schema" || case_ === "invalid manifest") {
      expect(logs).toContain(
        `[pipeline-release] release_unreadable digest=${row.image_digest} class=InvalidReleaseObject`,
      );
    }
    const full = await (
      await derivatives.get(`d/${row.key}/derivative.json`)
    )?.json<DerivativeProvenance>();
    if (case_ === "unbound then bound") await bindFixtureRelease(env, object);
    if (case_ === "bound then tampered") await records.put(key, tampered);
    const expected =
      case_ === "bound then tampered" ? { provider, release, manifest_sha256 } : undefined;
    await relocated(row.key, env);
    const fields = {
      dataset: row.dataset_id,
      recipe: row.recipe,
      recipe_version: row.recipe_version,
      version: row.version,
      input: row.input,
      job_id: row.job_id,
    };
    const publicDoc = await (
      await publicBucket.get(`${derivativePublicPrefix(fields)}derivative.json`)
    )?.json<DerivativeProvenance>();
    const relocatedFull = await (
      await fx.harness.records.get(`${derivativeRecordsPrefix(fields)}derivative.json`)
    )?.json<DerivativeProvenance>();
    for (const doc of [full, publicDoc, relocatedFull]) {
      expect(doc).toBeDefined();
      expect(doc?.GeneratedBy.image_digest).toBe(row.image_digest);
      if (expected === undefined) expect(doc?.GeneratedBy).not.toHaveProperty("release");
      else expect(doc?.GeneratedBy.release).toEqual(expected);
    }
  });

  test("its key is derivativeKey of its stamp, its objects match the manifest, and it says what it is", async () => {
    const env = envOf();
    const made = await zarrJob();
    const result = await syncAll(env);
    expect(result).toMatchObject({
      examined: 1,
      created: 1,
      copied: 5,
      stored: 1,
      failed: 0,
      errored: 0,
      duplicate: 0,
    });
    const row = await one(env);
    expect(row.key).toBe(await keyOfStamp(env, made.stampId));
    expect(row).toMatchObject({
      dataset_id: made.id,
      version: "v1.0.0",
      state: "stored",
      retention: "canary",
      failure: null,
      copied: 5,
      object_count: 5,
      doi: null,
      superseded_at: null,
      job_id: made.jobId,
      stamp_id: made.stampId,
    });
    expect(row.image_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(row.input_digest).toBe(await inputDigestV2(rowsOf(STORES) as never));
    // The canary's date is its stored time plus 30 days, on SQLite's one clock.
    const span = await env.DB.prepare(
      "SELECT julianday(expires_at) - julianday(stored_at) AS days FROM compute_derivatives WHERE key = ?1",
    )
      .bind(row.key)
      .first<{ days: number }>();
    expect(Math.round((span as { days: number }).days)).toBe(CANARY_DAYS);

    // The objects: the manifest's product files, byte for byte, and the description.
    expect(await keysUnder(row.key)).toEqual(
      [
        ...[...made.files.keys()].map((p) => `d/${row.key}/${p}`),
        `d/${row.key}/derivative.json`,
      ].sort(),
    );
    for (const [path, text] of made.files) {
      const object = await derivatives.get(`d/${row.key}/${path}`);
      expect(await object?.text()).toBe(text);
    }
    const description = JSON.parse(
      (await (await derivatives.get(`d/${row.key}/derivative.json`))?.text()) as string,
    );
    expect(description.key).toBe(row.key);
    expect(description.key_text).toBe(
      derivativeKeyText({
        dataset: made.id,
        version: "v1.0.0",
        recipe: "nemar-floor",
        recipe_version: GRANDFATHERED_FLOOR_VERSION,
        engine: FLOOR_TUPLE.engine,
        input: "zarr",
        profile: "serving",
        input_digest: row.input_digest,
      }),
    );
    expect(description.GeneratedBy).toMatchObject({
      recipe: "nemar-floor",
      recipe_version: GRANDFATHERED_FLOOR_VERSION,
      image_digest: row.image_digest,
      job_id: made.jobId,
      process: { build: "nemar-process-test", image_tag: "test" },
    });
    // The source's license and tier, and who made it (card D2 decision 11): this dataset states none.
    expect(description.SourceDatasets).toEqual([
      {
        id: made.id,
        version: "v1.0.0",
        doi: `10.82901/nemar.${made.id}.v1.0.0`,
        license: null,
        license_tier: "unknown",
      },
    ]);
    expect(description.location).toBe(`d/${row.key}/`);
    expect(description.Attribution).toBe(
      `Dataset ${made.id}, ${made.id} version v1.0.0, DOI 10.82901/nemar.${made.id}.v1.0.0, licensed under an unknown license.`,
    );
    expect(description.Profile).toBe("serving");
    expect(description.Description).toBe(SERVING_PROFILE_SENTENCE);
    expect(description.Citation).toBe(
      `Derived from ${made.id} version v1.0.0 (DOI 10.82901/nemar.${made.id}.v1.0.0) by NEMAR's nemar-floor ${GRANDFATHERED_FLOOR_VERSION}.`,
    );
    expect(description.files).toHaveLength(5);
    // It never states an archived recording's rate.
    expect(JSON.stringify(description)).not.toMatch(/srate|sampling_rate|"rate"/i);
    // The store makes no DOI and the bucket is reached by a server-side copy only: five copies, no presigned address.
    expect(copiesMade()).toBe(5);
    expect(standin.log.some((r) => r.presigned)).toBe(false);
  });

  test("a run with maxObjects 2 over five files needs three syncs, each object copied once", async () => {
    const env = envOf();
    const made = await zarrJob();
    const first = await syncAll(env, { maxObjects: 2 });
    expect(first).toMatchObject({ created: 1, copied: 2, stored: 0 });
    expect(await one(env)).toMatchObject({
      state: "copying",
      copied: 2,
      stored_at: null,
      expires_at: null,
    });
    const second = await syncAll(env, { maxObjects: 2 });
    expect(second).toMatchObject({ created: 0, copied: 2, stored: 0 });
    expect((await one(env)).copied).toBe(4);
    const third = await syncAll(env, { maxObjects: 2 });
    expect(third).toMatchObject({ copied: 1, stored: 1 });
    const row = await one(env);
    expect(row).toMatchObject({ state: "stored", copied: 5 });
    expect(row.stored_at).not.toBeNull();
    expect(copiesMade()).toBe(5);
    expect(await keysUnder(row.key)).toHaveLength(6);
    // Nothing is left to do: a fourth sync copies nothing.
    expect(await syncAll(env)).toMatchObject({ examined: 0, copied: 0, created: 0 });
    expect(copiesMade()).toBe(5);
    void made;
  });

  test("a second job with the same key adds no row and copies nothing, and the stamp is not read again (MUTATION: remove the conflict clause on key)", async () => {
    const env = envOf();
    const first = await zarrJob();
    await syncAll(env);
    const row = await one(env);
    const copies = copiesMade();
    // The first run's stamp ends (an owner's repair, say) and the same dataset version is run again, reading
    // the same stores: a second stamp, a second job, the same key.
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET state = 'failed', refusal_code = 'job_failed' WHERE id = ?1",
      first.stampId,
    );
    const second = await zarrJob({ id: first.id });
    expect(second.stampId).not.toBe(first.stampId);
    expect(await keyOfStamp(env, second.stampId)).toBe(row.key);

    const result = await syncAll(env);
    expect(result).toMatchObject({
      examined: 1,
      created: 0,
      duplicate: 1,
      copied: 0,
      errored: 0,
      stored: 0,
    });
    expect(await all(env)).toHaveLength(1);
    expect((await one(env)).stamp_id).toBe(first.stampId);
    expect(copiesMade()).toBe(copies);
    // The decision is remembered, so the second stamp is not examined again.
    const skip = await env.DB.prepare(
      "SELECT derivative_skip AS word FROM compute_pipeline_stamps WHERE id = ?1 AND derivative_skip IS NOT NULL",
    )
      .bind(second.stampId)
      .first<{ word: string }>();
    expect(skip?.word).toBe("duplicate_key");
    expect(await syncAll(env)).toMatchObject({ examined: 0, duplicate: 0 });
  });

  test("an administrator's rerun that read the same input adds no row and overwrites nothing: the first derivative stands (MUTATION: remove the conflict clause on key)", async () => {
    const env = envOf();
    const first = await zarrJob();
    await syncAll(env);
    const row = await one(env);
    expect(row.state).toBe("stored");
    const stored = await keysUnder(row.key);
    const copies = copiesMade();
    // The first stamp stays succeeded: the rerun is dispatched past it, not after a repair.
    const second = await zarrJob({ id: first.id, rerun: true });
    const stamps = (
      await env.DB.prepare(
        "SELECT id, state, rerun_of FROM compute_pipeline_stamps WHERE dataset_id = ?1 ORDER BY id",
      )
        .bind(first.id)
        .all<{ id: number; state: string; rerun_of: number }>()
    ).results;
    expect(stamps).toEqual([
      { id: first.stampId, state: "succeeded", rerun_of: 0 },
      { id: second.stampId, state: "succeeded", rerun_of: first.stampId },
    ]);
    expect(await keyOfStamp(env, second.stampId)).toBe(row.key);

    expect(await syncAll(env)).toMatchObject({ examined: 1, created: 0, duplicate: 1, copied: 0 });
    expect(await all(env)).toHaveLength(1);
    expect(await one(env)).toMatchObject({
      key: row.key,
      stamp_id: first.stampId,
      state: "stored",
    });
    expect(await keysUnder(row.key)).toEqual(stored);
    expect(copiesMade()).toBe(copies);
    const skip = await env.DB.prepare(
      "SELECT derivative_skip AS word, derivative_held_by AS held_by FROM compute_pipeline_stamps WHERE id = ?1 AND derivative_skip IS NOT NULL",
    )
      .bind(second.stampId)
      .first<{ word: string; held_by: number | null }>();
    // The skip records the stamp whose derivative holds the key (MUTATION: drop held_by from the skip).
    expect(skip?.held_by).toBe(first.stampId);
    expect(skip?.word).toBe("duplicate_key");
  });

  test("a copy the bucket stored short ends the row failed with copy_mismatch and nothing is left under the key", async () => {
    const env = envOf();
    await zarrJob();
    // The second file in path order is the one stored short; the first was copied whole before it.
    lossy.truncate = (k) => k.endsWith("sub-01_qc.json");
    const result = await syncAll(env);
    expect(result).toMatchObject({ created: 1, failed: 1, stored: 0, errored: 0 });
    expect(result.copied).toBeGreaterThanOrEqual(1);
    const row = await one(env);
    expect(row).toMatchObject({
      state: "failed",
      failure: "copy_mismatch",
      stored_at: null,
      expires_at: null,
    });
    expect(await keysUnder(row.key)).toEqual([]);
    expect(result.deleted).toBeGreaterThanOrEqual(2);
    // A row that has just ended keeps its count for a day (a copy in flight could still land): it is listed
    // again, found empty, and only then set to 0.
    expect(row.copied).toBeGreaterThan(0);
    expect(row.ended_at).not.toBeNull();
    await settle(env, row.key);
    await syncAll(env);
    expect((await one(env)).copied).toBe(0);
    // A failed row is final for its key: it is never copied again.
    lossy.truncate = () => false;
    expect(await syncAll(env)).toMatchObject({ copied: 0, created: 0, failed: 0 });
    expect(await keysUnder(row.key)).toEqual([]);
  });

  test("a copy the S3 interface refuses leaves the row copying and the next sync finishes it", async () => {
    const env = envOf();
    await zarrJob();
    standin.failWith({ op: "CopyObject", bucket: DERIVATIVES_BUCKET, status: 500, times: 1 });
    const first = await syncAll(env);
    expect(first).toMatchObject({ created: 1, copied: 0, later: 1, failed: 0, stored: 0 });
    expect(await one(env)).toMatchObject({ state: "copying", copied: 0 });
    const second = await syncAll(env);
    expect(second).toMatchObject({ copied: 5, stored: 1 });
    expect((await one(env)).state).toBe("stored");
  });

  test("a source object that is gone ends the row failed with source_missing and cleans up", async () => {
    const env = envOf();
    const made = await zarrJob();
    await syncAll(env, { maxObjects: 2 });
    const row = await one(env);
    expect(row.copied).toBe(2);
    // The results bucket expires its objects: the third file in path order is no longer there.
    const files = [...made.files.keys()].sort();
    await fx.harness.results.delete(resultsOutputKey(made.jobId, `product/${files[2]}`));
    const result = await syncAll(env);
    expect(result).toMatchObject({ failed: 1, stored: 0 });
    expect(await one(env)).toMatchObject({ state: "failed", failure: "source_missing" });
    expect(await keysUnder(row.key)).toEqual([]);
  });
});

// --- Retention ----------------------------------------------------------------------------------------------------------

describe("retention", () => {
  async function stored(over: ZarrJobOptions = {}): Promise<{ made: Made; row: Der }> {
    const env = envOf();
    const made = await zarrJob(over);
    await syncAll(env);
    const row = await one(env, `stamp_id = ${made.stampId}`);
    expect(row.state).toBe("stored");
    return { made, row };
  }

  test("a canary row past 30 days is expired, its objects deleted and its row kept", async () => {
    const env = envOf();
    const { row } = await stored();
    // Not yet due: nothing happens.
    expect(await syncAll(env)).toMatchObject({ expired: 0, deleted: 0 });
    await sql(
      env,
      "UPDATE compute_derivatives SET stored_at = datetime('now', '-31 days'), expires_at = datetime('now', '-1 days') WHERE key = ?1",
      row.key,
    );
    const result = await syncAll(env);
    expect(result).toMatchObject({ expired: 1, deleted: 6 });
    const after = await one(env);
    expect(after).toMatchObject({ key: row.key, state: "expired", retention: "canary" });
    expect(after.object_count).toBe(5);
    expect(await keysUnder(row.key)).toEqual([]);
    // Expired once, never again, and the row stays. Its count is dropped to 0 once a day has passed.
    expect(await syncAll(env)).toMatchObject({ expired: 0, deleted: 0 });
    expect((await one(env)).copied).toBeGreaterThan(0);
    await settle(env, row.key);
    await syncAll(env);
    expect((await one(env)).copied).toBe(0);
    expect(await all(env)).toHaveLength(1);
  });

  test("deleting is bounded by maxDeletes, a row expiring over several syncs", async () => {
    const env = envOf();
    const { row } = await stored();
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      row.key,
    );
    const first = await syncAll(env, { maxDeletes: 4 });
    expect(first).toMatchObject({ expired: 1, deleted: 4 });
    expect(await one(env)).toMatchObject({ state: "expired" });
    expect(await keysUnder(row.key)).toHaveLength(2);
    expect((await one(env)).copied).toBeGreaterThan(0);
    const second = await syncAll(env, { maxDeletes: 4 });
    expect(second.deleted).toBe(2);
    expect(await keysUnder(row.key)).toEqual([]);
    await settle(env, row.key);
    await syncAll(env);
    expect((await one(env)).copied).toBe(0);
  });

  test("a large expiry does not take the copies' turn: deleting has a budget of its own (MUTATION: charge deletes to the copy budget)", async () => {
    const env = envOf();
    const a = await stored();
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      a.row.key,
    );
    const b = await zarrJob();
    // Six objects are due to go and only three deletes are allowed; the copy budget is untouched by them.
    const result = await syncAll(env, { maxObjects: 5, maxDeletes: 3 });
    expect(result).toMatchObject({ deleted: 3, copied: 5, stored: 1, expired: 1 });
    expect(await keysUnder(a.row.key)).toHaveLength(3);
    expect((await one(env, `stamp_id = ${b.stampId}`)).state).toBe("stored");
  });

  test("promoting B to catalog supersedes A, and a class is raised one step at a time", async () => {
    const env = envOf();
    const a = await stored();
    await newerVersion(a.made.id, "1.1.0");
    const b = await zarrJob({ id: a.made.id });
    await syncAll(env);
    const rowB = await one(env, `stamp_id = ${b.stampId}`);
    expect(rowB.version).toBe("v1.1.0");
    expect(rowB.state).toBe("stored");
    // Only a relocated row is promoted (card D3).
    const relocatedA = await relocated(a.row.key);
    await relocated(rowB.key);

    const promotedA = await retention(a.row.key, "admin", "catalog");
    expect(promotedA.status).toBe(200);
    expect(await one(env, `key = '${a.row.key}'`)).toMatchObject({
      retention: "catalog",
      expires_at: null,
      superseded_at: null,
    });
    // A canary is not published: one step at a time, even for the owner.
    const skipped = await retention(rowB.key, "owner", "published");
    expect(skipped).toMatchObject({ status: 409, body: { code: "not_promotable" } });

    const promotedB = await retention(rowB.key, "admin2", "catalog");
    expect(promotedB.status).toBe(200);
    const nowA = await one(env, `key = '${a.row.key}'`);
    expect(nowA.retention).toBe("catalog");
    expect(nowA.superseded_at).not.toBeNull();
    const grace = await env.DB.prepare(
      "SELECT julianday(expires_at) - julianday(superseded_at) AS days FROM compute_derivatives WHERE key = ?1",
    )
      .bind(a.row.key)
      .first<{ days: number }>();
    expect(Math.round((grace as { days: number }).days)).toBe(30);
    expect(await one(env, `key = '${rowB.key}'`)).toMatchObject({
      retention: "catalog",
      expires_at: null,
      superseded_at: null,
    });
    // The audit rows say what was raised, shape only.
    const audit = await env.DB.prepare(
      "SELECT action, resource_id, details FROM audit_log WHERE action = 'compute.derivative.promoted' ORDER BY id",
    ).all<{ action: string; resource_id: string; details: string }>();
    expect(audit.results.map((r) => r.resource_id)).toEqual([a.row.key, rowB.key]);
    expect(JSON.parse(audit.results[0]?.details as string)).toEqual({
      from: "canary",
      to: "catalog",
    });

    // A promoted row cannot be promoted to the same class again, and a copying row cannot be promoted.
    expect((await retention(rowB.key, "admin", "catalog")).status).toBe(409);
    // Superseded A expires 30 days after, and then only its objects go, from its folder.
    expect(await publicKeysUnder(relocatedA)).toHaveLength(6);
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      a.row.key,
    );
    expect(await syncAll(env)).toMatchObject({ expired: 1 });
    expect(await keysUnder(a.row.key)).toEqual([]);
    expect(await publicKeysUnder(relocatedA)).toEqual([]);
    expect((await one(env, `key = '${rowB.key}'`)).state).toBe("stored");
  });

  test("a promotion that changes no row supersedes nothing (MUTATION: drop the changes() guard of the supersede statement)", async () => {
    const env = envOf();
    const a = await stored();
    await newerVersion(a.made.id, "1.1.0");
    const b = await zarrJob({ id: a.made.id });
    await syncAll(env);
    const rowB = await one(env, `stamp_id = ${b.stampId}`);
    await relocated(a.row.key);
    await relocated(rowB.key);
    expect((await retention(a.row.key, "admin", "catalog")).status).toBe(200);
    expect((await retention(rowB.key, "admin", "catalog")).status).toBe(200);
    // A is now superseded and B is the catalog row. Replay A's promotion at the statement level, as a racing
    // second request would after it passed the route's read: A is already catalog, so nothing changes, and
    // B, which a later promotion made the current one, is NOT superseded by it.
    const audit = env.DB.prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL).bind(1, "replay", null, null, null);
    await env.DB.batch([
      env.DB.prepare(PROMOTE_CATALOG_SQL).bind(a.row.key),
      audit,
      env.DB.prepare(SUPERSEDE_CATALOG_DATED_SQL).bind(
        a.made.id,
        "nemar-floor",
        "zarr",
        "serving",
        a.row.key,
      ),
    ]);
    expect((await one(env, `key = '${rowB.key}'`)).superseded_at).toBeNull();
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'replay'").first<{
          n: number;
        }>()
      )?.n,
    ).toBe(0);
  });

  test("an administrator's published request is refused and the owner's is accepted (MUTATION: remove the owner-only check)", async () => {
    const env = envOf();
    const { row } = await stored();
    await relocated(row.key);
    expect((await retention(row.key, "admin", "catalog")).status).toBe(200);

    const refused = await retention(row.key, "admin", "published");
    expect(refused).toMatchObject({ status: 403, body: { code: "owner_only" } });
    expect(await one(env, `key = '${row.key}'`)).toMatchObject({ retention: "catalog" });

    const accepted = await retention(row.key, "owner", "published");
    expect(accepted.status).toBe(200);
    expect(await one(env, `key = '${row.key}'`)).toMatchObject({
      retention: "published",
      expires_at: null,
      doi: null,
    });
    // No route lowers a class: the only classes a body may name are the two higher ones.
    for (const klass of ["canary", "catalog", "", 3, null]) {
      expect((await retention(row.key, "owner", klass)).status).toBe(
        klass === "catalog" ? 409 : 400,
      );
    }
    expect(await one(env, `key = '${row.key}'`)).toMatchObject({ retention: "published" });
    // A member is not an administrator at all.
    expect((await retention(row.key, "member", "catalog")).status).toBe(403);
  });

  test("a published row past any date is untouched by every sync (MUTATION: remove the published guard from the expiry)", async () => {
    const env = envOf();
    const { row } = await stored();
    const moved = await relocated(row.key);
    expect((await retention(row.key, "admin", "catalog")).status).toBe(200);
    expect((await retention(row.key, "owner", "published")).status).toBe(200);
    // The code never gives a published row a date, but a database can: the guard is what holds.
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-10 years'), stored_at = datetime('now', '-11 years') WHERE key = ?1",
      row.key,
    );
    const before = await publicKeysUnder(moved);
    const result = await syncAll(env);
    expect(result).toMatchObject({ expired: 0, deleted: 0 });
    expect(await one(env)).toMatchObject({ state: "stored", retention: "published" });
    expect(await publicKeysUnder(moved)).toEqual(before);
    expect(before).toHaveLength(6);
  });

  test("deleting the dataset expires its canary and catalog rows and reports the published one it holds", async () => {
    const env = envOf();
    const a = await stored();
    await newerVersion(a.made.id, "1.1.0");
    const b = await zarrJob({ id: a.made.id });
    await newerVersion(a.made.id, "1.2.0");
    const c = await zarrJob({ id: a.made.id });
    await syncAll(env);
    const rowB = await one(env, `stamp_id = ${b.stampId}`);
    const rowC = await one(env, `stamp_id = ${c.stampId}`);
    // A stays canary under d/{key}/; B is catalog and C published, each relocated first (card D3).
    const movedB = await relocated(rowB.key);
    const movedC = await relocated(rowC.key);
    expect((await retention(rowB.key, "admin", "catalog")).status).toBe(200);
    expect((await retention(rowC.key, "admin", "catalog")).status).toBe(200);
    expect((await retention(rowC.key, "owner", "published")).status).toBe(200);
    // The earlier catalog row B was superseded by C's promotion; it is catalog still.
    const result = await deleteDatasetCascade(
      env.DB,
      { ...env, ENVIRONMENT: "production" },
      a.made.id,
      { skipS3: true },
    );
    expect(result.steps.d1.success).toBe(true);
    expect(result.published_derivatives_held).toBe(1);
    const rows = await all(env);
    expect(rows).toHaveLength(3);
    const byKey = new Map(rows.map((r) => [r.key, r]));
    expect((byKey.get(rowC.key) as Der).retention).toBe("published");
    expect((byKey.get(rowC.key) as Der).expires_at).toBeNull();
    for (const key of [a.row.key, rowB.key]) {
      const r = byKey.get(key) as Der;
      expect(r.expires_at).not.toBeNull();
      expect(
        (
          await env.DB.prepare(
            "SELECT expires_at <= datetime('now') AS due FROM compute_derivatives WHERE key = ?1",
          )
            .bind(key)
            .first<{ due: number }>()
        )?.due,
      ).toBe(1);
    }
    // The stamps went with the dataset; the next sync expires what is due and keeps the published one.
    const sync = await syncAll(env);
    expect(sync).toMatchObject({ expired: 2 });
    expect(await keysUnder(a.row.key)).toEqual([]);
    expect(await publicKeysUnder(movedB)).toEqual([]);
    expect(await publicKeysUnder(movedC)).toHaveLength(6);
    expect((await one(env, `key = '${rowC.key}'`)).state).toBe("stored");
  });

  test("a row still copying when its dataset is deleted stops copying and expires", async () => {
    const env = envOf();
    const made = await zarrJob();
    await syncAll(env, { maxObjects: 2 });
    expect(await one(env)).toMatchObject({ state: "copying", copied: 2 });
    await deleteDatasetCascade(env.DB, { ...env, ENVIRONMENT: "production" }, made.id, {
      skipS3: true,
    });
    const result = await syncAll(env);
    expect(result).toMatchObject({ copied: 0, expired: 1 });
    expect(await one(env)).toMatchObject({ state: "expired" });
    expect(await keysUnder((await one(env)).key)).toEqual([]);
  });

  test("a sync that lost the count of a copy does not advance it twice", async () => {
    const env = envOf();
    await zarrJob();
    await syncAll(env, { maxObjects: 1 });
    const row = await one(env);
    expect(row.copied).toBe(1);
    // A second holder of an old count changes nothing.
    const stale = await sql(env, ADVANCE_COPIED_SQL, row.key, 0);
    expect(stale.meta.changes).toBe(0);
    expect((await sql(env, ADVANCE_COPIED_SQL, row.key, 1)).meta.changes).toBe(1);
    expect((await one(env)).copied).toBe(2);
  });
});

// --- Dark until bound ---------------------------------------------------------------------------------------------

describe("dark until bound", () => {
  const unbound: Array<[string, Partial<Bindings>]> = [
    ["no binding", { COMPUTE_DERIVATIVES: undefined }],
    ["no bucket name", { COMPUTE_DERIVATIVES_BUCKET_NAME: undefined }],
    ["a blank bucket name", { COMPUTE_DERIVATIVES_BUCKET_NAME: "  " }],
    // Those two are presignable, and the results bucket expires its objects after 30 days.
    ["the results bucket's own name", { COMPUTE_DERIVATIVES_BUCKET_NAME: HARNESS_BUCKETS.results }],
    ["the records bucket's own name", { COMPUTE_DERIVATIVES_BUCKET_NAME: HARNESS_BUCKETS.records }],
  ];

  for (const [name, over] of unbound) {
    test(`with ${name} the sync answers unavailable and writes nothing, and so does every route`, async () => {
      const full = envOf();
      const made = await zarrJob();
      const env = envOf(over);
      expect(await syncDerivatives(env)).toEqual({ available: false });
      expect(
        await runComputeDerivativesCron({
          ...env,
          ...NO_PUBLIC_STORE,
          ENVIRONMENT: "production",
          COMPUTE_DERIVATIVES_CRON: "1",
        }),
      ).toBeNull();
      expect(await all(full)).toHaveLength(0);
      expect(
        (
          await full.DB.prepare(
            "SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE derivative_skip IS NOT NULL",
          ).first<{
            n: number;
          }>()
        )?.n,
      ).toBe(0);
      expect(copiesMade()).toBe(0);
      expect(await keysUnder("x".repeat(64))).toEqual([]);

      const key = "a".repeat(64);
      const replies = [
        await call("GET", "/compute/derivatives", "admin", undefined, env),
        await call("GET", `/compute/derivatives?dataset=${made.id}`, "admin", undefined, env),
        await call("GET", `/compute/derivatives/${key}`, "admin", undefined, env),
        await call("POST", "/compute/derivatives/sync", "admin", {}, env),
        await call(
          "POST",
          `/compute/derivatives/${key}/retention`,
          "owner",
          { class: "catalog" },
          env,
        ),
        await call(
          "POST",
          `/compute/derivatives/${key}/retention`,
          "owner",
          { class: "published" },
          env,
        ),
      ];
      for (const r of replies) {
        expect(r).toMatchObject({ status: 503, body: { code: "derivatives_unavailable" } });
      }
      expect(await all(full)).toHaveLength(0);
      // Once it is bound the same stamp is keyed: nothing was lost by being dark.
      expect(await syncAll(full)).toMatchObject({ created: 1, stored: 1 });
    });
  }

  test("without the results or records binding, or the signer, the store is dark too", async () => {
    await zarrJob();
    for (const over of [
      { COMPUTE_RESULTS: undefined },
      { COMPUTE_RECORDS: undefined },
      { COMPUTE_R2_ACCESS_KEY_ID: undefined },
    ] as Array<Partial<Bindings>>) {
      expect(await syncDerivatives(envOf(over))).toEqual({ available: false });
    }
    expect(await all(envOf())).toHaveLength(0);
  });

  test("the derivatives bucket is reached by a copy only: no address can be signed for it", async () => {
    const env = envOf();
    const s3 = computeS3(env);
    expect(s3).not.toBeNull();
    const signer = s3 as NonNullable<typeof s3>;
    expect(signer.derivatives).toBe(DERIVATIVES_BUCKET);
    for (const sign of [
      () => presignPut(signer, "derivatives" as never, "d/x", { expiresIn: 60 }),
      () => presignGet(signer, "derivatives" as never, "d/x", { expiresIn: 60 }),
    ]) {
      await expect(sign()).rejects.toMatchObject({ code: "bucket_not_presignable" });
    }
    // Without a name the third bucket is not addressable at all.
    const unnamed = computeS3({
      ...env,
      COMPUTE_DERIVATIVES_BUCKET_NAME: undefined,
    }) as NonNullable<typeof s3>;
    expect(unnamed.derivatives).toBeNull();
    // A name that is the results or the records bucket's own is no name either (MUTATION: drop the check).
    for (const name of [HARNESS_BUCKETS.results, HARNESS_BUCKETS.records]) {
      const same = computeS3({ ...env, COMPUTE_DERIVATIVES_BUCKET_NAME: name });
      expect(same).not.toBeNull();
      expect(same?.derivatives).toBeNull();
    }
    await expect(
      copyObject(
        unnamed,
        { bucket: "results", key: "jobs/x" },
        { bucket: "derivatives", key: "d/x" },
      ),
    ).rejects.toBeInstanceOf(ComputeS3Error);
    // The records and results buckets are signed as before, with or without the third.
    expect(await presignGet(unnamed, "results", "jobs/x", { expiresIn: 60 })).toMatchObject({
      url: expect.stringContaining(HARNESS_BUCKETS.results),
    });
  });

  test("the cron refuses anywhere but exact production, and runs there", async () => {
    await zarrJob();
    expect(await runComputeDerivativesCron(envOf({ ENVIRONMENT: "development" }))).toBeNull();
    expect(await runComputeDerivativesCron(envOf({ ENVIRONMENT: "staging" }))).toBeNull();
    expect(await all(envOf())).toHaveLength(0);
    const ran = await runComputeDerivativesCron(
      envOf({ ENVIRONMENT: "production", COMPUTE_DERIVATIVES_CRON: "1" }),
    );
    expect(ran).toMatchObject({ available: true, created: 1, stored: 1 });
    const line = derivativesLogLine(ran as NonNullable<typeof ran>, "daily");
    expect(line?.line).toContain("pass=daily");
    expect(line?.line).toContain("created=1");
    expect(line?.line).not.toMatch(/[0-9a-f]{40}|nm[0-9]{6}|jobs\//);
    const idle = await runComputeDerivativesCron(
      envOf({ ENVIRONMENT: "production", COMPUTE_DERIVATIVES_CRON: "1" }),
    );
    expect(derivativesLogLine(idle as NonNullable<typeof idle>, "daily")).toBeNull();
  });

  test("in production the tick stays off and the daily pass keys and copies nothing unless COMPUTE_DERIVATIVES_CRON is exactly 1 (MUTATION: drop the switch from either cron)", async () => {
    await zarrJob();
    for (const value of [undefined, "", "0", "true", " 1", "1 "]) {
      const env = envOf({ ENVIRONMENT: "production", COMPUTE_DERIVATIVES_CRON: value });
      expect(await runComputeDerivativesTickCron(env)).toBeNull();
      expect(await runComputeDerivativesCron(env)).toMatchObject({
        available: true,
        examined: 0,
        created: 0,
        copied: 0,
        stored: 0,
      });
    }
    // Nothing was keyed or copied, and storing by hand (the admin route's `syncDerivatives`) still works.
    expect(await all(envOf())).toHaveLength(0);
    expect(copiesMade()).toBe(0);
    const byHand = await syncDerivatives(envOf({ ENVIRONMENT: "production" }));
    expect(byHand).toMatchObject({ available: true, created: 1, stored: 1 });
  });

  test("with the switch off the daily pass still expires a deleted dataset's canary row and deletes its objects, and keys no pending stamp; with it on it stores as before (MUTATION: return null from the daily pass when off)", async () => {
    const env = envOf();
    const gone = await zarrJob();
    await syncAll(env);
    const row = await one(env, `stamp_id = ${gone.stampId}`);
    expect(row).toMatchObject({ state: "stored", retention: "canary" });
    expect(await keysUnder(row.key)).toHaveLength(6);
    await deleteDatasetCascade(env.DB, { ...env, ENVIRONMENT: "production" }, gone.id, {
      skipS3: true,
    });
    // A finished stamp of another dataset waits to be keyed.
    const pending = await zarrJob();
    const copiesBefore = copiesMade();

    const off = await runComputeDerivativesCron(envOf({ ENVIRONMENT: "production" }));
    expect(off).toMatchObject({
      available: true,
      expired: 1,
      deleted: 6,
      examined: 0,
      created: 0,
      restored: 0,
      copied: 0,
      stored: 0,
    });
    expect(derivativesLogLine(off as NonNullable<typeof off>, "daily")?.line).toContain(
      "expired=1",
    );
    expect(await one(env, `key = '${row.key}'`)).toMatchObject({ state: "expired" });
    expect(await keysUnder(row.key)).toEqual([]);
    expect(await all(env, `stamp_id = ${pending.stampId}`)).toHaveLength(0);
    expect(copiesMade()).toBe(copiesBefore);

    const on = await runComputeDerivativesCron(
      envOf({ ENVIRONMENT: "production", COMPUTE_DERIVATIVES_CRON: "1" }),
    );
    expect(on).toMatchObject({ available: true, expired: 0, created: 1, stored: 1 });
    expect((await one(env, `stamp_id = ${pending.stampId}`)).state).toBe("stored");
  });

  test("with the switch off the daily pass restores no expired key, and with it on the same pass restores it (MUTATION: key stamps in the retention-only pass)", async () => {
    const env = envOf();
    const first = await zarrJob();
    await syncAll(env);
    const row = await one(env);
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      row.key,
    );
    const off = envOf({ ENVIRONMENT: "production" });
    expect(await runComputeDerivativesCron(off)).toMatchObject({ expired: 1, deleted: 6 });
    // A later run of the same key, and a day passes over the ended row.
    const later = await zarrJob({ id: first.id, rerun: true });
    await settle(env, row.key);
    expect(await runComputeDerivativesCron(off)).toMatchObject({
      examined: 0,
      restored: 0,
      copied: 0,
    });
    expect(await one(env)).toMatchObject({ state: "expired", stamp_id: first.stampId });
    expect(
      await runComputeDerivativesCron(
        envOf({ ENVIRONMENT: "production", COMPUTE_DERIVATIVES_CRON: "1" }),
      ),
    ).toMatchObject({ restored: 1, copied: 5, stored: 1 });
    expect(await one(env)).toMatchObject({ state: "stored", stamp_id: later.stampId });
  });
});

// --- The keying checks ------------------------------------------------------------------------------------------------

describe("every keying check of the ADR, each failed alone", () => {
  async function expectUnkeyable(
    make: () => Promise<Made>,
    word: string,
    field?: string,
  ): Promise<void> {
    const env = envOf();
    await make();
    let result: Awaited<ReturnType<typeof syncAll>> | undefined;
    const lines = await logged(async () => {
      result = await syncAll(env);
    });
    const r = result as NonNullable<typeof result>;
    expect(await all(env)).toHaveLength(0);
    expect(r).toMatchObject({ examined: 1, created: 0, errored: 0, copied: 0 });
    expect(r.derivative_unkeyable).toEqual({ [word]: 1 });
    const line = lines.find((l) => l.includes("derivative_unkeyable")) as string;
    expect(line).toContain(`word=${word}`);
    // The field is logged BESIDE the word, never in it, and never a value.
    if (field !== undefined) expect(line).toContain(`word=${word} field=${field}`);
    else expect(line).not.toContain("field=");
    expect(copiesMade()).toBe(0);
    const skip = await env.DB.prepare(
      "SELECT derivative_skip AS word FROM compute_pipeline_stamps WHERE derivative_skip IS NOT NULL",
    ).first<{
      word: string;
    }>();
    expect(skip?.word).toBe(word);
    // A decision is final: the stamp is not read again.
    expect(await syncAll(env)).toMatchObject({ examined: 0 });
  }

  test("a spec with --recording is a subset run (recording_subset)", () =>
    expectUnkeyable(() => zarrJob({ recording: true }), "recording_subset"));

  /** A BIDS run whose recorded specification hands `handed` as --source-commit and whose record states `stated`. */
  async function bidsHanded(handed: string[], stated: string): Promise<Made> {
    const made = await bidsJob({ sourceCommit: stated });
    await rewriteSpec(envOf(), made.jobId, (spec) => {
      spec.args = [
        ...withoutSourceCommit(spec.args),
        ...handed.flatMap((c) => ["--source-commit", c]),
      ];
    });
    return made;
  }

  test("a BIDS record that states another commit than the dispatcher handed is digest_mismatch (MUTATION: trust the record's git: digest)", () =>
    expectUnkeyable(() => bidsHanded([COMMIT], SOURCE), "digest_mismatch"));

  test("a BIDS specification that hands two commits is digest_mismatch, even when the record states one of them", () =>
    expectUnkeyable(() => bidsHanded([SOURCE, COMMIT], SOURCE), "digest_mismatch"));

  test("a BIDS record that states the commit it was handed is keyed by it", async () => {
    const env = envOf();
    const made = await bidsHanded([COMMIT], COMMIT);
    expect(await syncAll(env)).toMatchObject({ created: 1, derivative_unkeyable: {}, errored: 0 });
    expect((await one(env)).input_digest).toBe(`git:${COMMIT}`);
    expect((await one(env)).stamp_id).toBe(made.stampId);
  });

  test(
    "a recording that ended out_of_memory is transient, and so are internal_error, disk_error, time_budget and read_unavailable (transient_failure)",
    async () => {
      for (const code of [
        "out_of_memory",
        "internal_error",
        "disk_error",
        "time_budget",
        "read_unavailable",
      ]) {
        await fx.reset();
        await emptyDerivatives();
        standin.log.length = 0;
        await seedComputeUsers(fx.harness.db);
        await expectUnkeyable(() => zarrJob({ codes: [code] }), "transient_failure");
      }
    },
    COMPUTE_RESET_BUDGET_MS,
  );

  test("a recording that ended load_failed is deterministic and is keyed", async () => {
    const env = envOf();
    // too_large is a fixed limit of the recipe, and read_failed a permanent read failure: neither is transient.
    await zarrJob({ codes: ["load_failed", "ica_degenerate", "too_large", "read_failed"] });
    expect(await syncAll(env)).toMatchObject({ created: 1, stored: 1 });
    expect((await one(env)).state).toBe("stored");
  });

  test("a table with no code column cannot be judged (table_unreadable)", async () => {
    const env = envOf();
    const made = await zarrJob();
    await fx.harness.results.put(
      resultsOutputKey(made.jobId, "product/desc-nemarfloor_recordings.tsv"),
      enc("path\tstatus\nsub-01/x.edf\tfailed\n"),
    );
    // The same table with no code column is unreadable, never keyed by guess.
    const r = await syncAll(env);
    expect(r.derivative_unkeyable).toEqual({ table_unreadable: 1 });
    expect(await all(env)).toHaveLength(0);
  });

  test("a non-empty stores_unread is stores_unread", () =>
    expectUnkeyable(
      () => zarrJob({ unread: ["sub-03/eeg/sub-03_task-rest_eeg.edf"] }),
      "stores_unread",
    ));

  test("an unread list that is not a list is stores_unread, never a count", () =>
    expectUnkeyable(() => zarrJob({ unread: 0 }), "stores_unread"));

  test("an empty stores_content is no_stores_content", () =>
    expectUnkeyable(
      () => zarrJob({ rows: [], digest: `sha256:${"1".repeat(64)}` }),
      "no_stores_content",
    ));

  test("a row whose path is not in stores is stores_differ", () =>
    expectUnkeyable(
      () => zarrJob({ rows: rowsOf([STORES[0] as string, "sub-09/eeg/other.edf"]) }),
      "stores_differ",
    ));

  test("a row that is not an object, or has no text path, is stores_differ", async () => {
    await expectUnkeyable(
      () =>
        zarrJob({
          rows: [...rowsOf(STORES), "sub-03/eeg/x.edf"],
          digest: `sha256:${"2".repeat(64)}`,
        }),
      "stores_differ",
    );
  });

  test("a store read twice is stores_differ (each once)", () =>
    expectUnkeyable(
      () =>
        zarrJob({
          rows: [...rowsOf(STORES), ...rowsOf([STORES[0] as string])],
          stores: [...STORES, STORES[0]],
        }),
      "stores_differ",
    ));

  test("a stated digest one hexadecimal digit off is digest_mismatch (MUTATION: remove the recomputation of the input digest)", async () => {
    const good = await inputDigestV2(rowsOf(STORES) as never);
    const off = `${good.slice(0, -1)}${good.endsWith("0") ? "1" : "0"}`;
    await expectUnkeyable(() => zarrJob({ digest: off }), "digest_mismatch");
  });

  test("a record that agrees but a stamp that does not is digest_mismatch", async () => {
    await expectUnkeyable(
      () => zarrJob({ stampDigest: `sha256:${"3".repeat(64)}` }),
      "digest_mismatch",
    );
  });

  test("a stamp with no digest is no_input_digest", () =>
    expectUnkeyable(() => zarrJob({ stampDigest: null }), "no_input_digest"));

  test("a bids stamp whose input digest is a sha256: one is key_invalid, field input_digest", () =>
    expectUnkeyable(
      async () => {
        const made = await bidsJob({ stampDigest: `sha256:${"4".repeat(64)}` });
        // A specification from before the dispatcher handed a commit: only the key's own validator can refuse it.
        await rewriteSpec(envOf(), made.jobId, (spec) => {
          spec.args = withoutSourceCommit(spec.args);
        });
        return made;
      },
      "key_invalid",
      "input_digest",
    ));

  test("a bids stamp is keyed as before: its git: digest is not recomputed and it never carries the serving sentence", async () => {
    const env = envOf();
    const made = await bidsJob();
    const result = await syncAll(env);
    expect(result).toMatchObject({ created: 1, stored: 1, errored: 0 });
    const row = await one(env);
    // The commit the dispatcher handed the run, the tag's (ADR 0143), which its record states.
    expect(row.input_digest).toBe(`git:${COMMIT}`);
    expect(row.key).toBe(await keyOfStamp(env, made.stampId));
    const description = JSON.parse(
      (await (await derivatives.get(`d/${row.key}/derivative.json`))?.text()) as string,
    );
    expect(description.Profile).toBe("archive");
    expect(description.Description).toBeUndefined();
    expect(JSON.stringify(description)).not.toContain(SERVING_PROFILE_SENTENCE);
    expect(description.Citation).toContain(
      `by NEMAR's nemar-floor ${GRANDFATHERED_FLOOR_VERSION}.`,
    );
  });

  test("a row whose content_sha256 has 63 digits is undigestable, not stores_differ or digest_mismatch, and a keyable stamp after it is still stored (MUTATION: remove the catch that turns an inputDigestV2 throw into undigestable)", async () => {
    const env = envOf();
    const bad = rowsOf(STORES);
    (bad[0] as Row).content_sha256 = "a".repeat(63);
    await zarrJob({ rows: bad });
    const good = await zarrJob();
    let result: Awaited<ReturnType<typeof syncAll>> | undefined;
    const lines = await logged(async () => {
      result = await syncAll(env);
    });
    const r = result as NonNullable<typeof result>;
    expect(r).toMatchObject({ examined: 2, created: 1, stored: 1, errored: 0 });
    expect(r.derivative_unkeyable).toEqual({ undigestable: 1 });
    const line = lines.find((l) => l.includes("derivative_unkeyable")) as string;
    expect(line).toContain("word=undigestable field=content_sha256");
    const rows = await all(env);
    expect(rows).toHaveLength(1);
    expect((rows[0] as Der).stamp_id).toBe(good.stampId);
  });

  test("a Zarr record whose rows carry locations and whose stated digest is their nemar.input-digest.v2 is stored (MUTATION: recompute with the version 1 inputDigest)", async () => {
    const env = envOf();
    await zarrJob();
    expect(await syncAll(env)).toMatchObject({ created: 1, stored: 1, derivative_unkeyable: {} });
    expect((await one(env)).input_digest).toBe(await inputDigestV2(rowsOf(STORES) as never));
  });

  test("the same record with its rows' locations removed and a stated version 1 digest is undigestable, field locations", async () => {
    const legacy = rowsOf(STORES).map(({ path, group, content_sha256 }) => ({
      path,
      group,
      content_sha256,
    }));
    const v1 = await inputDigest(legacy as never);
    await expectUnkeyable(() => zarrJob({ rows: legacy, digest: v1 }), "undigestable", "locations");
  });

  test("a spec.json that is gone is spec_unreadable (MUTATION: key from a spec that was not read)", () =>
    expectUnkeyable(async () => {
      const made = await zarrJob();
      await fx.harness.records.delete(recordKey(made.jobId, "spec.json"));
      return made;
    }, "spec_unreadable"));

  test("a record that is not JSON is record_unreadable", () =>
    expectUnkeyable(async () => {
      const made = await zarrJob();
      await fx.harness.results.put(
        resultsOutputKey(made.jobId, "product/desc-nemarfloor_signalJourney.json"),
        enc("{not json"),
      );
      return made;
    }, "record_unreadable"));

  test("a manifest that is not a manifest is manifest_unreadable", () =>
    expectUnkeyable(async () => {
      const made = await zarrJob();
      await fx.harness.results.put(
        resultsLauncherKey(made.jobId, "manifest.json"),
        enc(JSON.stringify({ job_id: made.jobId })),
      );
      return made;
    }, "manifest_unreadable"));

  test("a manifest that lists derivative.json is derivative_name_taken: the description's name is the store's", () =>
    expectUnkeyable(() => zarrJob({ names: ["derivative.json"] }), "derivative_name_taken"));

  test("a stamp of a recipe the registry no longer has is recipe_unknown", () =>
    expectUnkeyable(async () => {
      const made = await zarrJob();
      await sql(
        envOf(),
        "UPDATE compute_pipeline_stamps SET recipe = 'nemar-floor-zarr' WHERE id = ?1",
        made.stampId,
      );
      return made;
    }, "recipe_unknown"));

  test("a stamp whose dataset is gone is never a candidate: no derivative, no skip, nothing read (MUTATION: drop the eligibility term of the scan)", async () => {
    const made = await zarrJob();
    const env = envOf();
    await sql(env, "DELETE FROM dataset_versions WHERE dataset_id = ?1", made.id);
    await sql(env, "DELETE FROM datasets WHERE dataset_id = ?1", made.id);
    expect(await syncAll(env)).toMatchObject({ examined: 0, created: 0, errored: 0 });
    expect(await all(env)).toHaveLength(0);
    expect(copiesMade()).toBe(0);
  });

  test("a bucket that throws leaves the stamp undecided and counted later, and the next sync keys it (MUTATION: decide a stamp from a read that failed)", async () => {
    const env = envOf();
    await zarrJob();
    const results = fx.harness.results;
    const flaky = {
      head: (k: string) => results.head(k),
      get: (k: string) =>
        k.endsWith("signalJourney.json")
          ? Promise.reject(new Error("the store is down"))
          : results.get(k),
      list: (o?: Parameters<R2Bucket["list"]>[0]) => results.list(o),
      put: results.put.bind(results),
      delete: (k: string | string[]) => results.delete(k),
    } as unknown as R2Bucket;
    let result: Awaited<ReturnType<typeof syncAll>> | undefined;
    const lines = await logged(async () => {
      result = await syncAll(envOf({ COMPUTE_RESULTS: flaky }));
    });
    expect(result).toMatchObject({ examined: 1, created: 0, later: 1, errored: 0 });
    expect(result?.derivative_unkeyable).toEqual({});
    expect(lines.some((l) => l.includes("key_read_failed"))).toBe(true);
    expect(await all(env)).toHaveLength(0);
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE derivative_skip IS NOT NULL",
        ).first<{
          n: number;
        }>()
      )?.n,
    ).toBe(0);
    expect(await syncAll(env)).toMatchObject({ examined: 1, created: 1, stored: 1 });
  });

  test("a call examines at most 20 stamps, and the rest wait for the next (MUTATION: change DERIVATIVE_STAMPS_PER_CALL)", async () => {
    const env = envOf();
    for (let i = 0; i < 25; i++) await zarrJob({ stampDigest: null });
    const first = await syncAll(env);
    expect(first).toMatchObject({ examined: 20 });
    expect(first.derivative_unkeyable).toEqual({ no_input_digest: 20 });
    const second = await syncAll(env);
    expect(second).toMatchObject({ examined: 5 });
    expect(second.derivative_unkeyable).toEqual({ no_input_digest: 5 });
    expect(await syncAll(env)).toMatchObject({ examined: 0 });
  }, 120_000);

  test("the sync returns only its declared counts, and the words it skips under are the declared ones", async () => {
    expect(new Set(UNKEYABLE_WORDS).size).toBe(UNKEYABLE_WORDS.length);
    for (const w of UNKEYABLE_WORDS) expect(w).toMatch(/^[a-z0-9_]{1,64}$/);
    const env = envOf();
    await zarrJob({ recording: true });
    await zarrJob({ unread: ["sub-09/eeg/x.edf"] });
    await zarrJob();
    const r = await syncAll(env);
    expect(Object.keys(r).sort()).toEqual(
      [
        "available",
        "copied",
        "created",
        "derivative_unkeyable",
        "deleted",
        "duplicate",
        "errored",
        "examined",
        "expired",
        "failed",
        "later",
        "restored",
        "stored",
        "awaiting_addresses",
        "verified",
        "orphans_deleted",
        "orphans_waiting",
        "orphans_overdue",
        "orphans_undecided",
        "datasets_purging",
        "objects_purged",
      ].sort(),
    );
    expect(Object.keys(r.derivative_unkeyable).sort()).toEqual([
      "recording_subset",
      "stores_unread",
    ]);
    for (const word of Object.keys(r.derivative_unkeyable)) {
      expect(UNKEYABLE_WORDS as readonly string[]).toContain(word);
    }
    expect(r).toMatchObject({ examined: 3, created: 1, stored: 1 });
  });
});

// --- A run that left stores unread (input digest version 3) -----------------------------------------------------------

describe("a version 3 run that left stores unread is keyed, and marked partial (ADR 0123, amendment 2026-12-04)", () => {
  const UNREAD = "sub-03/eeg/sub-03_task-rest_eeg.edf";
  const IN_SCOPE = [...STORES, UNREAD];
  const unreadRow = (over: Record<string, unknown> = {}) => ({
    path: UNREAD,
    group: "eeg",
    code: "read_failed",
    ...over,
  });
  /** Two stores read, one unread: what nemar-process writes for one unreadable file. */
  const partial = (over: ZarrJobOptions = {}) =>
    zarrJob({ stores: IN_SCOPE, unread: [UNREAD], unreadRows: [unreadRow()], ...over });

  async function expectUnkeyable(make: () => Promise<Made>, word: string, field?: string) {
    const env = envOf();
    await make();
    let result: Awaited<ReturnType<typeof syncAll>> | undefined;
    const lines = await logged(async () => {
      result = await syncAll(env);
    });
    expect(await all(env)).toHaveLength(0);
    expect((result as NonNullable<typeof result>).derivative_unkeyable).toEqual({ [word]: 1 });
    const line = lines.find((l) => l.includes("derivative_unkeyable")) as string;
    expect(line).toContain(field === undefined ? `word=${word}` : `word=${word} field=${field}`);
    expect(
      (
        await env.DB.prepare(
          "SELECT derivative_skip AS word FROM compute_pipeline_stamps WHERE derivative_skip IS NOT NULL",
        ).first<{ word: string }>()
      )?.word,
    ).toBe(word);
  }

  test("its key is the version 3 digest of read and unread rows, the row counts the unread store, and the description says it is partial", async () => {
    const env = envOf();
    const made = await partial();
    expect(await syncAll(env)).toMatchObject({ created: 1, stored: 1, derivative_unkeyable: {} });
    const row = await one(env);
    const digest = await inputDigestV3(rowsOf(STORES) as never, [unreadRow()] as never);
    expect(row.input_digest).toBe(digest);
    expect(row.key).toBe(await keyOfStamp(env, made.stampId));
    expect(row.unread_stores).toBe(1);
    const description = JSON.parse(
      (await (await derivatives.get(`d/${row.key}/derivative.json`))?.text()) as string,
    );
    expect(description.Partial).toEqual({ unread_stores: 1 });
    expect(description.key_text).toContain(`\ninput_digest ${digest}\n`);

    // An administrator reads it in the list, the show and the run's quality.
    const list = await call("GET", `/compute/derivatives?dataset=${made.id}`, "admin");
    expect((list.body.derivatives as Der[])[0]?.unread_stores).toBe(1);
    const shown = await call("GET", `/compute/derivatives/${row.key}`, "admin");
    expect(shown.body).toMatchObject({
      derivative: { unread_stores: 1 },
      description: { Partial: { unread_stores: 1 } },
    });
    const quality = await call("GET", `/compute/pipeline/runs/${made.stampId}/quality`, "admin");
    expect(quality.status).toBe(200);
    expect((quality.body.derivative as Record<string, unknown>).unread_stores).toBe(1);
  });

  test("a version 3 run that read every store is keyed whole: no unread count, no Partial", async () => {
    const env = envOf();
    await zarrJob({ unreadRows: [] });
    expect(await syncAll(env)).toMatchObject({ created: 1, stored: 1 });
    const row = await one(env);
    expect(row.input_digest).toBe(await inputDigestV3(rowsOf(STORES) as never, []));
    expect(row.input_digest).not.toBe(await inputDigestV2(rowsOf(STORES) as never));
    expect(row.unread_stores).toBeNull();
    const description = JSON.parse(
      (await (await derivatives.get(`d/${row.key}/derivative.json`))?.text()) as string,
    );
    expect(description).not.toHaveProperty("Partial");
  });

  test("a version 2 record (no scheme) with the same unread store stays unkeyable (MUTATION: read every record as version 3)", () =>
    expectUnkeyable(
      () => zarrJob({ stores: IN_SCOPE, unread: [UNREAD], stampDigest: undefined }),
      "stores_unread",
    ));

  test(
    "an unread store with a transient code is transient_failure, each of the five (MUTATION: drop the unread rows' transient check)",
    async () => {
      for (const code of [
        "out_of_memory",
        "internal_error",
        "disk_error",
        "time_budget",
        "read_unavailable",
      ]) {
        await fx.reset();
        await emptyDerivatives();
        standin.log.length = 0;
        await seedComputeUsers(fx.harness.db);
        await expectUnkeyable(
          () => partial({ unreadRows: [unreadRow({ code })] }),
          "transient_failure",
        );
      }
    },
    COMPUTE_RESET_BUDGET_MS,
  );

  test("a scheme that is not version 3 is digest_scheme_unknown (MUTATION: treat any stated scheme as version 3)", () =>
    expectUnkeyable(
      () =>
        partial({
          scheme: "nemar.input-digest.v4",
          digest: `sha256:${"1".repeat(64)}`,
          stampDigest: `sha256:${"1".repeat(64)}`,
        }),
      "digest_scheme_unknown",
    ));

  test("unread rows that do not name the unread list's stores are unread_rows_differ", () =>
    expectUnkeyable(
      () => partial({ unread: [STORES[0]], stampDigest: `sha256:${"2".repeat(64)}` }),
      "unread_rows_differ",
    ));

  test("a store both read and unread is stores_differ", () =>
    expectUnkeyable(
      () =>
        partial({
          rows: rowsOf(IN_SCOPE),
          stores: [...IN_SCOPE, UNREAD],
          stampDigest: `sha256:${"3".repeat(64)}`,
        }),
      "stores_differ",
    ));

  test("no store read at all is no_stores_content, even with a digest", () =>
    expectUnkeyable(
      () =>
        partial({
          rows: [],
          stores: [UNREAD],
          stampDigest: `sha256:${"4".repeat(64)}`,
        }),
      "no_stores_content",
    ));

  test("an unread code outside its rule is undigestable, naming code", () =>
    expectUnkeyable(
      () =>
        partial({
          unreadRows: [unreadRow({ code: "Read-Failed" })],
          stampDigest: `sha256:${"5".repeat(64)}`,
        }),
      "undigestable",
      "code",
    ));

  test("a stated digest that is not the version 3 digest of its rows is digest_mismatch (MUTATION: compare with the version 2 digest of the read rows)", async () => {
    const stated = await inputDigestV2(rowsOf(STORES) as never);
    await expectUnkeyable(() => partial({ digest: stated }), "digest_mismatch");
  });

  test("a rerun that fails the same way is the same key, and a rerun that reads everything is another", async () => {
    const env = envOf();
    const first = await partial();
    await syncAll(env);
    const held = await one(env);
    const id = first.id;
    await partial({ id, rerun: true });
    expect(await syncAll(env)).toMatchObject({ created: 0, duplicate: 1 });
    expect(await all(env)).toHaveLength(1);
    await zarrJob({ id, rerun: true, stores: IN_SCOPE, rows: rowsOf(IN_SCOPE), unreadRows: [] });
    expect(await syncAll(env)).toMatchObject({ created: 1 });
    const rows = await all(env);
    expect(rows).toHaveLength(2);
    const whole = rows.find((r) => r.key !== held.key) as Der;
    expect(whole.unread_stores).toBeNull();
    expect(held.unread_stores).toBe(1);
  });

  test("a partial derivative is not raised over a whole catalog one unless allow_partial is given, and then supersedes it (MUTATION: drop the partial check)", async () => {
    const env = envOf();
    const whole = await zarrJob({ stores: IN_SCOPE, rows: rowsOf(IN_SCOPE), unreadRows: [] });
    await syncAll(env);
    const wholeRow = await relocated((await one(env)).key);
    expect((await retention(wholeRow.key, "admin", "catalog")).status).toBe(200);
    await partial({ id: whole.id, rerun: true });
    await syncAll(env);
    const partialKey = ((await all(env)).find((r) => r.key !== wholeRow.key) as Der).key;
    const partialRow = await relocated(partialKey);
    expect(partialRow.unread_stores).toBe(1);

    const refused = await retention(partialRow.key, "admin", "catalog");
    expect(refused).toMatchObject({ status: 409, body: { code: "partial_supersedes_whole" } });
    expect((await one(env, `key = '${partialRow.key}'`)).retention).toBe("canary");
    expect((await one(env, `key = '${wholeRow.key}'`)).superseded_at).toBeNull();

    const allowed = await call(
      "POST",
      `/compute/derivatives/${partialRow.key}/retention`,
      "admin",
      {
        class: "catalog",
        allow_partial: true,
      },
    );
    expect(allowed.status).toBe(200);
    expect((await one(env, `key = '${partialRow.key}'`)).retention).toBe("catalog");
    expect((await one(env, `key = '${wholeRow.key}'`)).superseded_at).not.toBeNull();
    const audit = await env.DB.prepare(
      "SELECT details FROM audit_log WHERE action = 'compute.derivative.promoted' AND resource_id = ?1",
    )
      .bind(partialRow.key)
      .first<{ details: string }>();
    expect(JSON.parse(audit?.details as string)).toMatchObject({ allow_partial: true });
  });

  test("the guarded promotion changes nothing when a whole catalog row appears between the pre-read and the batch, so nothing is superseded (MUTATION: drop the guard)", async () => {
    const env = envOf();
    const whole = await zarrJob({ stores: IN_SCOPE, rows: rowsOf(IN_SCOPE), unreadRows: [] });
    await syncAll(env);
    const wholeRow = await relocated((await one(env)).key);
    await partial({ id: whole.id, rerun: true });
    await syncAll(env);
    const partialRow = await relocated(
      ((await all(env)).find((r) => r.key !== wholeRow.key) as Der).key,
    );
    // Meanwhile (after a pre-read that found no whole catalog row), the whole row is promoted.
    await sql(env, PROMOTE_CATALOG_SQL, wholeRow.key);
    const batch = (guard: boolean) => [
      env.DB.prepare(
        `${PROMOTE_CATALOG_SQL} ${guard ? `AND ${partialGuardSql("compute_derivatives")}` : ""}`,
      ).bind(partialRow.key),
      env.DB.prepare(SUPERSEDE_CATALOG_DATED_SQL).bind(
        partialRow.dataset_id,
        partialRow.recipe,
        partialRow.input,
        partialRow.profile,
        partialRow.key,
      ),
    ];
    const guarded = await env.DB.batch(batch(true));
    expect(guarded[0]?.meta.changes).toBe(0);
    expect(guarded[1]?.meta.changes).toBe(0);
    expect((await one(env, `key = '${partialRow.key}'`)).retention).toBe("canary");
    expect((await one(env, `key = '${wholeRow.key}'`)).superseded_at).toBeNull();
    // Unguarded (allow_partial), the same batch promotes and supersedes.
    const allowed = await env.DB.batch(batch(false));
    expect(allowed[0]?.meta.changes).toBe(1);
    expect((await one(env, `key = '${wholeRow.key}'`)).superseded_at).not.toBeNull();
  });

  test("a partial derivative with no whole catalog row to supersede is raised without the flag", async () => {
    const env = envOf();
    await partial();
    await syncAll(env);
    const row = await relocated((await one(env)).key);
    expect((await retention(row.key, "admin", "catalog")).status).toBe(200);
  });

  test("a version 3 product of 700 stores, one unread, keys: its lists live in the per-store file, not the record", async () => {
    const env = envOf();
    const paths = Array.from(
      { length: 700 },
      (_, i) =>
        `sub-${String(i).padStart(3, "0")}/ses-01/eeg/sub-${String(i).padStart(3, "0")}_ses-01_task-restingstate_run-01_eeg.edf`,
    );
    const unread = paths[350] as string;
    const read = paths.filter((p) => p !== unread);
    const made = await zarrJob({
      stores: paths,
      rows: rowsOf(read),
      unread: [unread],
      unreadRows: [unreadRow({ path: unread })],
    });
    expect(await syncAll(env)).toMatchObject({ created: 1, derivative_unkeyable: {} });
    const row = await one(env);
    expect(row.unread_stores).toBe(1);
    expect(row.input_digest).toBe(
      await inputDigestV3(rowsOf(read) as never, [unreadRow({ path: unread })] as never),
    );
    // The record holds no list; the file holds all of them.
    const floor = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
    const record = JSON.parse(
      made.files.get(recipeRequiredOutputs(floor).record.slice("product/".length)) as string,
    );
    expect(record.extensions.nemar.input).not.toHaveProperty("stores_content");
    expect(record.extensions.nemar.input.stores_file.bytes).toBeGreaterThan(150_000);
    // The file is part of the product, so the stored derivative holds it.
    expect(await keysUnder(row.key)).toContain(`d/${row.key}/desc-nemarfloor_inputstores.json`);
  });

  test("a version 3 record whose per-store file is missing is stores_file_unreadable (MUTATION: fall back to the record's lists)", () =>
    expectUnkeyable(() => partial({ storesFile: "omit" }), "stores_file_unreadable"));

  test("a per-store file whose bytes are not the ones the record names is stores_file_mismatch (MUTATION: skip the digest check)", () =>
    expectUnkeyable(() => partial({ storesFile: "tamper" }), "stores_file_mismatch"));

  test("a per-store file one byte longer than the record names is stores_file_mismatch (its size differs; the digest would refuse it too)", () =>
    expectUnkeyable(() => partial({ storesFile: "longer" }), "stores_file_mismatch"));

  test("a per-store file above the cap is stores_file_unreadable and is never buffered", async () => {
    const made = await partial();
    const floor = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
    const record = JSON.parse(
      made.files.get(recipeRequiredOutputs(floor).record.slice("product/".length)) as string,
    );
    const block = record.extensions.nemar.input as Record<string, unknown>;
    const bytes = (block.stores_file as { bytes: number }).bytes;
    expect(await readInputStores(fx.harness.results, floor, made.jobId, block)).toMatchObject({
      kind: "ok",
    });
    expect(await readInputStores(fx.harness.results, floor, made.jobId, block, bytes - 1)).toEqual({
      kind: "refused",
      word: "stores_file_unreadable",
    });
  });

  test("a version 3 record that names no per-store file is stores_file_mismatch", () =>
    expectUnkeyable(() => partial({ storesFile: "unnamed" }), "stores_file_mismatch"));

  test("the stamp itself reads the per-store file: whole, it keeps the digest; missing or tampered, it refuses it with the file's word", async () => {
    const env = envOf();
    const stampDigest = async (stampId: number) =>
      (
        await env.DB.prepare("SELECT input_digest FROM compute_pipeline_stamps WHERE id = ?1")
          .bind(stampId)
          .first<{ input_digest: string | null }>()
      )?.input_digest;
    let good: Made | undefined;
    const goodLines = await logged(async () => {
      good = await partial();
    });
    expect(goodLines.some((l) => l.includes("stamp_field_refused"))).toBe(false);
    expect(await stampDigest((good as Made).stampId)).toBe(
      await inputDigestV3(rowsOf(STORES) as never, [unreadRow()] as never),
    );
    for (const [storesFile, word] of [
      ["omit", "stores_file_unreadable"],
      ["tamper", "stores_file_mismatch"],
    ] as const) {
      const lines = await logged(async () => {
        await partial({ storesFile });
      });
      expect(
        lines.some((l) => l.includes(`stamp_field_refused field=input_digest reason=${word}`)),
      ).toBe(true);
    }
  });

  test("the table refuses an unread count below one or that is not an integer (text that reads as an integer is stored as one)", async () => {
    const env = envOf();
    await partial();
    await syncAll(env);
    const row = await one(env);
    for (const value of [0, -1, 1.5, "two"]) {
      let message = "";
      try {
        await sql(
          env,
          "UPDATE compute_derivatives SET unread_stores = ?1 WHERE key = ?2",
          value,
          row.key,
        );
      } catch (err) {
        message = String(err);
      }
      expect([value, message]).toEqual([
        value,
        expect.stringContaining("compute_derivatives_unread_stores"),
      ]);
    }
  });
});

describe("a run of a retired recipe version keyed after the registry moved on (nemar-cli #2864)", () => {
  test("keeps its own version's checkpoint map and quality plugins, never none (MUTATION: drop nemar-floor's retired b3)", async () => {
    const env = envOf();
    const made = await zarrJob();
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET recipe_version = '1.0.0-b3' WHERE id = ?1",
      made.stampId,
    );
    expect(await syncAll(env)).toMatchObject({ created: 1, derivative_unkeyable: {} });
    const row = await one(env);
    expect(row.recipe_version).toBe("1.0.0-b3");
    const floor = fixtureRecipe("nemar-floor") as NonNullable<ReturnType<typeof fixtureRecipe>>;
    expect(floor.version).not.toBe("1.0.0-b3");
    // b3's own map, which is not the current one since 1.0.0-b6 counts the Zarr input's signal step
    expect(JSON.parse(row.checkpoint_map as string)).toEqual(
      (checkpointMapAt(floor, "1.0.0-b3") ?? []).map((c) => ({
        checkpoint: c.checkpoint,
        steps: [...c.steps],
      })),
    );
    expect(row.quality_plugins).toBe("[]");
  });
});

// --- Reading ------------------------------------------------------------------------------------------------------------

describe("what an administrator reads", () => {
  test("the list and the show routes answer rows and the description, and never an object's bytes", async () => {
    const env = envOf();
    const made = await zarrJob();
    await syncAll(env, { maxObjects: 2 });
    const copying = await one(env);
    const early = await call("GET", `/compute/derivatives/${copying.key}`, "admin");
    expect(early.status).toBe(200);
    expect(early.body).toMatchObject({
      derivative: { key: copying.key, state: "copying" },
      description: null,
    });
    await syncAll(env);

    const list = await call("GET", `/compute/derivatives?dataset=${made.id}`, "admin");
    expect(list.status).toBe(200);
    expect((list.body.derivatives as Der[]).map((d) => d.key)).toEqual([copying.key]);
    expect(
      (await call("GET", "/compute/derivatives?dataset=nm099998", "admin")).body
        .derivatives as Der[],
    ).toEqual([]);
    expect((await call("GET", "/compute/derivatives?dataset=notadataset", "admin")).status).toBe(
      400,
    );
    expect((await call("GET", "/compute/derivatives?limit=0", "admin")).status).toBe(400);
    expect((await call("GET", "/compute/derivatives", "owner")).status).toBe(200);

    const shown = await call("GET", `/compute/derivatives/${copying.key}`, "admin");
    expect(shown.status).toBe(200);
    expect(shown.body).toMatchObject({
      derivative: { key: copying.key, state: "stored", retention: "canary", doi: null },
      description: { format: "nemar.derivative.v1", key: copying.key, Profile: "serving" },
    });
    expect(JSON.stringify(shown.body)).not.toContain("jobs/");
    expect((await call("GET", `/compute/derivatives/${"f".repeat(64)}`, "admin")).status).toBe(404);
    expect((await call("GET", "/compute/derivatives/not-a-key", "admin")).status).toBe(404);
    // A member reads nothing.
    expect((await call("GET", "/compute/derivatives", "member")).status).toBe(403);
    expect((await call("GET", `/compute/derivatives/${copying.key}`, "member")).status).toBe(403);
  });

  test("the sync route runs one bounded pass and answers its counts, audited as counts", async () => {
    const env = envOf();
    await zarrJob();
    const bad = await call("POST", "/compute/derivatives/sync", "admin", { max_objects: 0 });
    expect(bad.status).toBe(400);
    // A copy is four subrequests, and one call copies at most DERIVATIVE_MAX_OBJECTS (150): 151 is refused.
    expect(
      (await call("POST", "/compute/derivatives/sync", "admin", { max_objects: 151 })).status,
    ).toBe(400);
    expect((await call("POST", "/compute/derivatives/sync", "admin", { other: 1 })).status).toBe(
      400,
    );
    expect((await call("POST", "/compute/derivatives/sync", "member", {})).status).toBe(403);
    expect(copiesMade()).toBe(0);

    const first = await call("POST", "/compute/derivatives/sync", "admin", { max_objects: 3 });
    expect(first).toMatchObject({
      status: 200,
      body: { ok: true, created: 1, copied: 3, stored: 0 },
    });
    const second = await call("POST", "/compute/derivatives/sync", "owner");
    expect(second).toMatchObject({ status: 200, body: { ok: true, copied: 2, stored: 1 } });
    const audit = await env.DB.prepare(
      "SELECT details FROM audit_log WHERE action = 'compute.derivatives.sync' ORDER BY id",
    ).all<{ details: string }>();
    expect(audit.results).toHaveLength(2);
    expect(JSON.parse(audit.results[0]?.details as string)).toMatchObject({
      created: 1,
      copied: 3,
    });
    expect(audit.results[0]?.details).not.toMatch(/jobs\/|nm[0-9]{6}|[0-9a-f]{64}/);
  });

  test("a body that is not a retention change is invalid and writes nothing", async () => {
    const env = envOf();
    await zarrJob();
    await syncAll(env);
    const row = await one(env);
    for (const body of [{}, { class: "catalog", extra: 1 }, { klass: "catalog" }]) {
      const r = await call("POST", `/compute/derivatives/${row.key}/retention`, "admin", body);
      expect(r).toMatchObject({ status: 400, body: { code: "invalid_body" } });
    }
    expect((await retention("f".repeat(64), "admin", "catalog")).status).toBe(404);
    expect((await retention("nope", "admin", "catalog")).status).toBe(404);
    expect(await one(env)).toMatchObject({ retention: "canary" });
    // A promotion of a derivative that is not stored is refused by the service as well.
    const copyingEnv = envOf();
    await sql(
      copyingEnv,
      "UPDATE compute_derivatives SET state = 'expired', copied = 0 WHERE key = ?1",
      row.key,
    );
    expect(
      await promoteDerivative(copyingEnv, {
        key: row.key,
        to: "catalog",
        userId: 1,
        role: "admin",
      }),
    ).toEqual({
      ok: false,
      code: "not_promotable",
    });
  });
});

// --- The table and the code ---------------------------------------------------------------------------------------------

describe("the table and its guards", () => {
  test("the CHECKs refuse what the rules forbid", async () => {
    const env = envOf();
    await zarrJob();
    await syncAll(env);
    const row = await one(env);
    const refuses = async (statement: string, ...binds: unknown[]) => {
      let message = "";
      try {
        await sql(env, statement, ...binds);
      } catch (err) {
        message = String(err);
      }
      return message;
    };
    // A DOI only on a published row; nothing in the code writes one.
    expect(
      await refuses("UPDATE compute_derivatives SET doi = '10.1234/x' WHERE key = ?1", row.key),
    ).toContain("compute_derivatives_doi_published");
    expect(
      await refuses("UPDATE compute_derivatives SET stored_at = NULL WHERE key = ?1", row.key),
    ).toContain("compute_derivatives_stored_has_time");
    expect(
      await refuses("UPDATE compute_derivatives SET copied = 99 WHERE key = ?1", row.key),
    ).toContain("compute_derivatives_stored_is_whole");
    expect(
      await refuses(
        "UPDATE compute_derivatives SET state = 'copying', copied = 99 WHERE key = ?1",
        row.key,
      ),
    ).toContain("compute_derivatives_copied_within");
    expect(
      await refuses("UPDATE compute_derivatives SET retention = 'forever' WHERE key = ?1", row.key),
    ).toContain("compute_derivatives_retention");
    expect(
      await refuses("UPDATE compute_derivatives SET state = 'failed' WHERE key = ?1", row.key),
    ).toContain("compute_derivatives_failure_iff");
    expect(
      await refuses("UPDATE compute_derivatives SET input = 'bids' WHERE key = ?1", row.key),
    ).toContain("compute_derivatives_input_pairing");
    expect(
      await refuses("UPDATE compute_derivatives SET key = 'ABC' WHERE key = ?1", row.key),
    ).toContain("compute_derivatives_key");
    expect(await one(env)).toMatchObject({ retention: "canary", doi: null, state: "stored" });
  });

  /** Code with its comments removed: what it does, not what it says. */
  const stripComments = (text: string): string =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  /**
   * What a source file does to the derivatives table that no code may: any statement naming the table that
   * deletes, replaces, assigns a DOI anywhere in a SET list or names `doi` among the inserted columns.
   */
  function derivativeTableProblems(source: string): string[] {
    const problems: string[] = [];
    const literals =
      stripComments(source).match(/`[^`]*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g) ?? [];
    for (const statement of literals) {
      if (!/\bcompute_derivatives\b/i.test(statement)) continue;
      if (/\bDELETE\s+FROM\s+compute_derivatives\b/i.test(statement)) problems.push("delete");
      if (/\bREPLACE\s+INTO\s+compute_derivatives\b/i.test(statement)) problems.push("replace");
      if (/\bSET\b[^;]*?\bdoi\s*=/i.test(statement)) problems.push("set doi");
      if (/\bINSERT\b[^;]*?\bINTO\s+compute_derivatives\s*\([^)]*\bdoi\b/i.test(statement)) {
        problems.push("insert doi");
      }
    }
    return problems;
  }

  test("the scan knows the ways to write a DOI or delete a row, so a clean result means something (MUTATION: narrow a pattern)", () => {
    const bad: Array<[string, string]> = [
      ["UPDATE compute_derivatives SET doi = ?1 WHERE key = ?2", "set doi"],
      ["UPDATE compute_derivatives SET retention = 'x', doi = '10.1/x' WHERE key = ?1", "set doi"],
      ["UPDATE compute_derivatives SET copied = 1,\n   doi = ?2 WHERE key = ?1", "set doi"],
      ["INSERT OR REPLACE INTO compute_derivatives (key) VALUES (?1)", "replace"],
      ["REPLACE INTO compute_derivatives (key) VALUES (?1)", "replace"],
      ["DELETE FROM compute_derivatives WHERE key = ?1", "delete"],
      ["INSERT INTO compute_derivatives (key, doi) VALUES (?1, ?2)", "insert doi"],
    ];
    for (const [statement, problem] of bad) {
      expect(derivativeTableProblems(`const s = \`${statement}\`;`)).toContain(problem);
    }
    // A comment that says what no code does is not code, and a statement about another table is not this one's.
    expect(
      derivativeTableProblems("// UPDATE compute_derivatives SET doi = 1\nconst a = 1;"),
    ).toEqual([]);
    expect(derivativeTableProblems("const s = 'UPDATE other SET doi = 1';")).toEqual([]);
  });

  test("no code writes a DOI, deletes or replaces a derivative row, signs an address for the bucket or reads a compute switch", () => {
    const root = join(import.meta.dir, "..", "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts")) files.push(path);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(100);
    for (const file of files) {
      expect(derivativeTableProblems(readFileSync(file, "utf8")), file).toEqual([]);
    }
    for (const name of ["services/compute-derivatives.ts", "routes/admin/compute-derivatives.ts"]) {
      const code = stripComments(readFileSync(join(root, name), "utf8"));
      expect(code).not.toMatch(
        /ezid|datacite|presign|COMPUTE_ENABLED|COMPUTE_PIPELINES_DISPATCH_ENABLED|AUTO_REPULL/i,
      );
    }
  });
});

// --- Review round 1 --------------------------------------------------------------------------------------------------

describe("a derivative that is going is never kept by a promotion", () => {
  async function storedOne(): Promise<{ made: Made; row: Der }> {
    const env = envOf();
    const made = await zarrJob();
    await syncAll(env);
    return { made, row: await one(env, `stamp_id = ${made.stampId}`) };
  }

  test("a deleted dataset's derivative cannot be promoted to catalog or published (MUTATION: drop the dataset and date conditions of the promotions)", async () => {
    const env = envOf();
    const a = await storedOne();
    const b = await storedOne();
    // B is a catalog row (relocated first, card D3), A a canary; the dataset of A is deleted, which dates A to now.
    const movedB = await relocated(b.row.key);
    expect((await retention(b.row.key, "admin", "catalog")).status).toBe(200);
    await deleteDatasetCascade(env.DB, { ...env, ENVIRONMENT: "production" }, a.made.id, {
      skipS3: true,
    });
    const refused = await retention(a.row.key, "admin", "catalog");
    expect(refused).toMatchObject({ status: 409, body: { code: "not_promotable" } });
    expect(await one(env, `key = '${a.row.key}'`)).toMatchObject({ retention: "canary" });
    // B's dataset is deleted too: its catalog row is dated to now, and the owner cannot publish it either.
    await deleteDatasetCascade(env.DB, { ...env, ENVIRONMENT: "production" }, b.made.id, {
      skipS3: true,
    });
    const publish = await retention(b.row.key, "owner", "published");
    expect(publish).toMatchObject({ status: 409, body: { code: "not_promotable" } });
    expect(await one(env, `key = '${b.row.key}'`)).toMatchObject({ retention: "catalog" });
    // The next sync expires both and deletes their objects: nothing was kept.
    expect(await syncAll(env)).toMatchObject({ expired: 2 });
    expect(await keysUnder(a.row.key)).toEqual([]);
    expect(await keysUnder(b.row.key)).toEqual([]);
    expect(await publicKeysUnder(movedB)).toEqual([]);
  });

  test("a dataset row that is gone alone is enough to refuse a promotion", async () => {
    const env = envOf();
    const a = await storedOne();
    await sql(env, "DELETE FROM dataset_versions WHERE dataset_id = ?1", a.made.id);
    await sql(env, "DELETE FROM datasets WHERE dataset_id = ?1", a.made.id);
    expect((await retention(a.row.key, "admin", "catalog")).status).toBe(409);
    expect(await one(env)).toMatchObject({ retention: "canary" });
  });

  test("a canary past its 30 days that the sync has not swept cannot be promoted (MUTATION: drop the date condition of the catalog promotion)", async () => {
    const env = envOf();
    const a = await storedOne();
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      a.row.key,
    );
    const refused = await retention(a.row.key, "admin", "catalog");
    expect(refused).toMatchObject({ status: 409, body: { code: "not_promotable" } });
    expect(await one(env)).toMatchObject({ retention: "canary", state: "stored" });
    expect(await syncAll(env)).toMatchObject({ expired: 1 });
  });

  test("a catalog row past its date that is not swept yet cannot be published, one still inside it can (MUTATION: drop the date condition of the published promotion)", async () => {
    const env = envOf();
    const a = await storedOne();
    await newerVersion(a.made.id, "1.1.0");
    const b = await zarrJob({ id: a.made.id });
    await syncAll(env);
    const rowB = await one(env, `stamp_id = ${b.stampId}`);
    await relocated(a.row.key);
    await relocated(rowB.key);
    expect((await retention(a.row.key, "admin", "catalog")).status).toBe(200);
    expect((await retention(rowB.key, "admin", "catalog")).status).toBe(200);
    // A is superseded by B and has 30 days left: the owner may still publish it.
    expect((await one(env, `key = '${a.row.key}'`)).expires_at).not.toBeNull();
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      a.row.key,
    );
    expect((await retention(a.row.key, "owner", "published")).status).toBe(409);
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '+5 days') WHERE key = ?1",
      a.row.key,
    );
    expect((await retention(a.row.key, "owner", "published")).status).toBe(200);
    expect(await one(env, `key = '${a.row.key}'`)).toMatchObject({
      retention: "published",
      expires_at: null,
    });
  });
});

describe("a copy that cannot be trusted, and a copy that cannot be made", () => {
  test("a copy of the same length with one byte changed ends the row failed with copy_mismatch (MUTATION: compare sizes only)", async () => {
    const env = envOf();
    await zarrJob();
    lossy.corrupt = (k) => k.endsWith("sub-01_qc.json");
    const result = await syncAll(env);
    expect(result).toMatchObject({ created: 1, failed: 1, stored: 0, errored: 0 });
    const row = await one(env);
    expect(row).toMatchObject({ state: "failed", failure: "copy_mismatch" });
    expect(await keysUnder(row.key)).toEqual([]);
  });

  test("a copy the binding cannot see is not a bad copy: the row waits and the next sync, with the right bucket, finishes it (MUTATION: end the row copy_mismatch when the target is missing)", async () => {
    const env = envOf();
    await zarrJob();
    // The binding is one bucket and the name the signer copies into is another.
    const wrong = envOf({ COMPUTE_DERIVATIVES_BUCKET_NAME: ELSEWHERE_BUCKET });
    let result: Awaited<ReturnType<typeof syncAll>> | undefined;
    const lines = await logged(async () => {
      result = await syncAll(wrong);
    });
    expect(result).toMatchObject({ created: 1, copied: 0, later: 1, failed: 0, stored: 0 });
    expect(lines.some((l) => l.includes("target_missing"))).toBe(true);
    expect(await one(env)).toMatchObject({
      state: "copying",
      copied: 0,
      failure: null,
      attempts: 1,
    });
    // Pointed at the right bucket, the row is copied whole.
    expect(await syncAll(env)).toMatchObject({ copied: 5, stored: 1 });
    expect(await one(env)).toMatchObject({ state: "stored", attempts: 0 });
  });

  test("a row that makes no progress five turns in a row ends failed with copy_failed, and the refusal's status is logged (MUTATION: change the count of tries)", async () => {
    const env = envOf();
    await zarrJob();
    standin.failWith({ op: "CopyObject", bucket: DERIVATIVES_BUCKET, status: 503, times: 50 });
    const lines: string[] = [];
    for (let turn = 1; turn <= 4; turn++) {
      lines.push(...(await logged(async () => void (await syncAll(env)))));
      expect(await one(env)).toMatchObject({ state: "copying", attempts: turn });
    }
    lines.push(...(await logged(async () => void (await syncAll(env)))));
    expect(await one(env)).toMatchObject({ state: "failed", failure: "copy_failed" });
    expect(lines.some((l) => l.includes("copy_failed") && l.includes("status=503"))).toBe(true);
    expect(lines.join("\n")).not.toMatch(/d\/[0-9a-f]{64}|jobs\//);
    // A failed row is final for its key and is cleaned like any other.
    expect(await keysUnder((await one(env)).key)).toEqual([]);
  });

  test("a copy that goes through sets the failed turns back to 0 (MUTATION: leave attempts alone when a file is copied)", async () => {
    const env = envOf();
    await zarrJob();
    standin.failWith({ op: "CopyObject", bucket: DERIVATIVES_BUCKET, status: 500, times: 2 });
    await syncAll(env);
    await syncAll(env);
    expect(await one(env)).toMatchObject({ state: "copying", attempts: 2 });
    const third = await syncAll(env, { maxObjects: 1 });
    expect(third).toMatchObject({ copied: 1 });
    expect(await one(env)).toMatchObject({ copied: 1, attempts: 0 });
  });

  test("rows take turns: ten that cannot be copied do not starve an eleventh (MUTATION: order the copying rows by creation)", async () => {
    const env = envOf();
    for (let i = 0; i < 11; i++) await zarrJob();
    // Every copy is refused once, and a sync works on ten rows: ten fail, one is never tried.
    standin.failWith({ op: "CopyObject", bucket: DERIVATIVES_BUCKET, status: 500, times: 10 });
    const first = await syncAll(env);
    expect(first).toMatchObject({ created: 11, later: 10, stored: 0 });
    const untried = await all(env, "last_attempt_at IS NULL");
    expect(untried).toHaveLength(1);
    // From now on the ten others are refused for good; the one that was never tried goes first and is stored.
    for (const row of await all(env, "last_attempt_at IS NOT NULL")) {
      standin.failWith({
        op: "CopyObject",
        bucket: DERIVATIVES_BUCKET,
        keyIncludes: row.key,
        status: 500,
        times: 30,
      });
    }
    const second = await syncAll(env);
    expect(second.stored).toBe(1);
    expect((await one(env, `key = '${(untried[0] as Der).key}'`)).state).toBe("stored");
  }, 120_000);
});

describe("a request the stand-in's own bucket drops is not a refusal of the S3 interface (#2797)", () => {
  /** What bun reports when Miniflare's loopback socket to workerd is closed under a request. */
  const reset = () => new TypeError("ECONNRESET: The socket connection was closed unexpectedly.");
  /** The results bucket as the S3 interface reads it, whose next `times` reads of an object throw `what()`. */
  function resultsDropping(
    times: number,
    what: () => Error,
  ): { reads: () => number; at: number[] } {
    const real = fx.harness.results;
    let reads = 0;
    /** When each read arrived. */
    const at: number[] = [];
    standinBuckets[HARNESS_BUCKETS.results] = {
      get: async (k: string) => {
        reads++;
        at.push(performance.now());
        if (reads <= times) throw what();
        return real.get(k);
      },
      head: (k: string) => real.head(k),
      list: (o?: Parameters<R2Bucket["list"]>[0]) => real.list(o),
      delete: (k: string | string[]) => real.delete(k),
      put: (k: string, v: Uint8Array | string) => real.put(k, v),
    } as unknown as R2Bucket;
    return { reads: () => reads, at };
  }
  const refusedCopies = () =>
    standin.log.filter((q) => q.op === "CopyObject" && q.status !== 200).length;

  test("a source read that the infrastructure reset once is read again after a pause, and the copy is answered (MUTATION: read the source once; MUTATION: read again at once)", async () => {
    const env = envOf();
    await zarrJob();
    const dropped = resultsDropping(1, reset);
    let result: Awaited<ReturnType<typeof syncAll>> | undefined;
    const lines = await logged(async () => {
      result = await syncAll(env);
    });
    expect(result).toMatchObject({ created: 1, copied: 5, stored: 1, later: 0, errored: 0 });
    expect(refusedCopies()).toBe(0);
    // Five sources, and the first of them twice.
    expect(dropped.reads()).toBe(6);
    // The second read of it waited its pause: a lower bound only, so a slow machine cannot fail it.
    expect((dropped.at[1] as number) - (dropped.at[0] as number)).toBeGreaterThanOrEqual(
      STANDIN_READ_PAUSE_MS - 1,
    );
    expect(lines.filter((l) => l.includes("[compute-s3-standin] read_retried"))).toHaveLength(1);
    expect(lines.some((l) => l.includes("copy_failed"))).toBe(false);
  });

  test("a read that keeps being reset is given up after its tries, answered 500, and the cause is logged (MUTATION: retry without a limit)", async () => {
    const env = envOf();
    await zarrJob();
    const dropped = resultsDropping(STANDIN_READ_ATTEMPTS, reset);
    let result: Awaited<ReturnType<typeof syncAll>> | undefined;
    const lines = await logged(async () => {
      result = await syncAll(env);
    });
    expect(result).toMatchObject({ created: 1, copied: 0, stored: 0, later: 1 });
    expect(dropped.reads()).toBe(STANDIN_READ_ATTEMPTS);
    expect(refusedCopies()).toBe(1);
    expect(
      lines.some(
        (l) =>
          l.includes("[compute-s3-standin] internal_error op=CopyObject") &&
          l.includes("ECONNRESET"),
      ),
    ).toBe(true);
    expect(lines.some((l) => l.includes("copy_failed") && l.includes("status=500"))).toBe(true);
    // The row waits, as for any copy the interface refused, and the next sync finishes it.
    expect(await syncAll(env)).toMatchObject({ copied: 5, stored: 1 });
  });

  test("an error that is not the infrastructure's is never read again: it is answered 500 at once (MUTATION: retry every error)", async () => {
    const env = envOf();
    await zarrJob();
    const dropped = resultsDropping(1, () => new Error("the bucket said no"));
    let result: Awaited<ReturnType<typeof syncAll>> | undefined;
    const lines = await logged(async () => {
      result = await syncAll(env);
    });
    expect(result).toMatchObject({ created: 1, copied: 0, stored: 0, later: 1 });
    expect(dropped.reads()).toBe(1);
    expect(refusedCopies()).toBe(1);
    expect(lines.some((l) => l.includes("read_retried"))).toBe(false);
    expect(
      lines.some((l) => l.includes("internal_error") && l.includes("the bucket said no")),
    ).toBe(true);
  });
});

describe("what the world does while a copy is in flight", () => {
  /** The Worker's own binding to the derivatives bucket, with something happening just before a put. */
  const bindingWithPutHook = (hook: (key: string) => Promise<void>): R2Bucket =>
    ({
      get: (k: string) => derivatives.get(k),
      head: (k: string) => derivatives.head(k),
      list: (o?: Parameters<R2Bucket["list"]>[0]) => derivatives.list(o),
      delete: (k: string | string[]) => derivatives.delete(k),
      put: async (k: string, v: string, o?: Parameters<R2Bucket["put"]>[2]) => {
        await hook(k);
        return derivatives.put(k, v, o);
      },
    }) as unknown as R2Bucket;

  test("a deletion that dates the row while its description is written is not overwritten by a fresh 30 days (MUTATION: drop the date guard of the store statement)", async () => {
    const env = envOf();
    await zarrJob();
    // The description is written through the binding: this one lets the deletion happen as it is written.
    const during = envOf({
      COMPUTE_DERIVATIVES: bindingWithPutHook(async (k) => {
        if (k.endsWith("/derivative.json")) {
          await sql(env, "UPDATE compute_derivatives SET expires_at = datetime('now')");
        }
      }),
    });
    const result = await syncAll(during);
    expect(result).toMatchObject({ copied: 5, stored: 0 });
    const row = await one(env);
    expect(row.state).toBe("copying");
    const due = await env.DB.prepare(
      "SELECT expires_at <= datetime('now') AS due FROM compute_derivatives WHERE key = ?1",
    )
      .bind(row.key)
      .first<{ due: number }>();
    expect(due?.due).toBe(1);
    // The next sync expires it and deletes everything under it, the description included.
    expect(await syncAll(env)).toMatchObject({ expired: 1, deleted: 6 });
    expect(await keysUnder(row.key)).toEqual([]);
  });

  test("the statements that count a copy and store a row change nothing once the row is dated (MUTATION: drop the date guard of either)", async () => {
    const env = envOf();
    await zarrJob();
    await syncAll(env, { maxObjects: 1 });
    const row = await one(env);
    expect(row).toMatchObject({ state: "copying", copied: 1 });
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now') WHERE key = ?1",
      row.key,
    );
    expect((await sql(env, ADVANCE_COPIED_SQL, row.key, 1)).meta.changes).toBe(0);
    await sql(env, "UPDATE compute_derivatives SET copied = object_count WHERE key = ?1", row.key);
    expect((await sql(env, STORE_ROW_DATED_SQL, row.key)).meta.changes).toBe(0);
    expect(await one(env)).toMatchObject({ state: "copying", stored_at: null });
    // Undated, the same statements work: the guards are what they are for.
    await sql(env, "UPDATE compute_derivatives SET expires_at = NULL WHERE key = ?1", row.key);
    expect((await sql(env, STORE_ROW_DATED_SQL, row.key)).meta.changes).toBe(1);
    expect(await one(env)).toMatchObject({ state: "stored" });
  });

  /** What a second sync does to a row that has ended while this one still copies it: it ends, and cleans. */
  const endMeanwhile = async (env: Bindings): Promise<void> => {
    await sql(
      env,
      `UPDATE compute_derivatives SET state = 'expired', copied = object_count, ended_at = datetime('now'),
         expires_at = datetime('now', '-1 days')`,
    );
    await emptyBucket(derivatives);
    await sql(env, "UPDATE compute_derivatives SET copied = 0");
  };

  test("a file that lands after its row has ended and been cleaned is deleted, not forgotten (MUTATION: leave the late object)", async () => {
    const env = envOf();
    await zarrJob();
    let once = true;
    lossy.beforePut = async (k) => {
      if (once && k.endsWith("sub-01_qc.json")) {
        once = false;
        await endMeanwhile(env);
      }
    };
    const result = await syncAll(env);
    expect(result).toMatchObject({ stored: 0, errored: 0 });
    const row = await one(env);
    expect(row.state).toBe("expired");
    expect(await keysUnder(row.key)).toEqual([]);
  });

  test("a description that lands after its row has ended and been cleaned is deleted too (MUTATION: leave the late description)", async () => {
    const env = envOf();
    await zarrJob();
    let once = true;
    const during = envOf({
      COMPUTE_DERIVATIVES: bindingWithPutHook(async (k) => {
        if (once && k.endsWith("/derivative.json")) {
          once = false;
          await endMeanwhile(env);
        }
      }),
    });
    const result = await syncAll(during);
    expect(result).toMatchObject({ stored: 0, errored: 0 });
    const row = await one(env);
    expect(row.state).toBe("expired");
    expect(await keysUnder(row.key)).toEqual([]);
  });

  test("a stamp read decided by a second call is not remembered as a duplicate (MUTATION: drop the guard of the skip statement)", async () => {
    const env = envOf();
    const made = await zarrJob();
    await syncAll(env);
    expect((await sql(env, SKIP_STAMP_SQL, made.stampId, "duplicate_key", null)).meta.changes).toBe(
      0,
    );
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE derivative_skip IS NOT NULL",
        ).first<{
          n: number;
        }>()
      )?.n,
    ).toBe(0);
    // A stamp with no row of its own is remembered, once: its first word stands.
    const other = await zarrJob();
    // Any change: D1 counts the old skip row a mirror trigger writes too (ADR 0177 decision 4).
    expect(
      (await sql(env, SKIP_STAMP_SQL, other.stampId, "key_invalid", null)).meta.changes,
    ).toBeGreaterThan(0);
    expect(
      (await sql(env, SKIP_STAMP_SQL, other.stampId, "duplicate_key", made.stampId)).meta.changes,
    ).toBe(0);
    // A stamp that does not exist is not remembered: there is no row to hold the word.
    expect(
      (await sql(env, SKIP_STAMP_SQL, other.stampId + 1000, "key_invalid", null)).meta.changes,
    ).toBe(0);
  });
});

describe("the database holds what the code cannot undo", () => {
  test("a published row is never deleted and never changes its class, state or DOI, whatever runs (MUTATION: remove a trigger)", async () => {
    const env = envOf();
    await zarrJob();
    await syncAll(env);
    const row = await relocated((await one(env)).key);
    expect((await retention(row.key, "admin", "catalog")).status).toBe(200);
    expect((await retention(row.key, "owner", "published")).status).toBe(200);
    const message = async (statement: string): Promise<string> => {
      try {
        await sql(env, statement, row.key);
      } catch (err) {
        return String(err);
      }
      return "";
    };
    expect(await message("DELETE FROM compute_derivatives WHERE key = ?1")).toContain(
      "a published derivative is never deleted",
    );
    for (const set of [
      "retention = 'catalog'",
      "retention = 'canary'",
      "state = 'expired'",
      "state = 'failed', failure = 'copy_failed'",
      "doi = '10.1234/x'",
    ]) {
      expect(await message(`UPDATE compute_derivatives SET ${set} WHERE key = ?1`), set).toContain(
        "a published derivative keeps its class, its state and its doi",
      );
    }
    // What does not change those three is allowed: the dates, for one.
    expect(
      await message(
        "UPDATE compute_derivatives SET expires_at = datetime('now', '+1 days') WHERE key = ?1",
      ),
    ).toBe("");
    expect(await one(env)).toMatchObject({ retention: "published", state: "stored", doi: null });
    expect(await publicKeysUnder(row)).toHaveLength(6);
  });

  test("a row that is not published can still be deleted by an owner's SQL (the guard is for what cannot be undone)", async () => {
    const env = envOf();
    await zarrJob();
    await syncAll(env);
    const row = await one(env);
    await sql(env, "DELETE FROM compute_derivatives WHERE key = ?1", row.key);
    expect(await all(env)).toHaveLength(0);
  });
});

describe("what an administrator reads and sends", () => {
  test("a description that cannot be read is null, and the error's name is logged (MUTATION: swallow the error)", async () => {
    const env = envOf();
    await zarrJob();
    await syncAll(env);
    const row = await one(env);
    const broken = {
      get: () => Promise.reject(new Error("the bucket is down")),
      head: () => Promise.reject(new Error("the bucket is down")),
    } as unknown as R2Bucket;
    let reply: Reply | undefined;
    const lines = await logged(async () => {
      reply = await call(
        "GET",
        `/compute/derivatives/${row.key}`,
        "admin",
        undefined,
        envOf({ COMPUTE_DERIVATIVES: broken }),
      );
    });
    expect(reply).toMatchObject({ status: 200, body: { description: null } });
    expect(
      lines.some((l) => l.includes("description_unreadable") && l.includes("error=Error")),
    ).toBe(true);
    expect(lines.join("\n")).not.toContain("the bucket is down");
  });

  test("a sync body that is not JSON is refused, an empty one is a sync (MUTATION: read a bad body as an empty one)", async () => {
    const env = envOf();
    const send = (body: string) =>
      handle(
        new Request("http://api.test/admin/compute/derivatives/sync", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${COMPUTE_KEYS.admin}`,
            "Content-Type": "application/json",
          },
          body,
        }),
        env,
      );
    const bad = await send("{not json");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "invalid_body" });
    const empty = await send("");
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ ok: true });
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'compute.derivatives.sync'",
        ).first<{ n: number }>()
      )?.n,
    ).toBe(1);
  });
});

describe("a derivative the store decided not to keep reads the same in the grid, the coverage and the run", () => {
  /** What the three read-only views say of one dataset's floor run, with no stamp sync before them. */
  async function views(env: Bindings, id: string, stampId: number) {
    const path = `/compute/pipeline/grid?recipe=nemar-floor&dataset=${id}`;
    const grid = await call("GET", path, "admin", undefined, env);
    const coverage = await call("GET", "/compute/pipeline/coverage", "admin", undefined, env);
    const run = await call("GET", `/compute/pipeline/runs/${stampId}`, "admin", undefined, env);
    expect([grid.status, coverage.status, run.status]).toEqual([200, 200, 200]);
    const row = (grid.body.rows as Record<string, unknown>[])[0] as {
      cells: Record<string, { mark: string; counts: unknown; reconciled: boolean }>;
    };
    const card = (coverage.body.recipes as Record<string, unknown>[]).find(
      (r) => r.recipe === "nemar-floor",
    ) as { covered: number; complete: number };
    const stored = (run.body.checkpoints as Record<string, unknown>[]).find(
      (c) => c.checkpoint === "stored",
    ) as { mark: string; counts: unknown; reconciled: boolean };
    const cell = row.cells.stored as { mark: string; counts: unknown; reconciled: boolean };
    return { cell, stored, covered: card.covered, complete: card.complete };
  }

  test("a run skipped for good (digest_mismatch) reads stored skipped in the grid and the run, and is not complete, right after the store's pass (MUTATION: leave the stored row to the next stamp sync; count complete from the last checkpoint alone)", async () => {
    const env = envOf();
    // Every recording passed, but the record states another commit than the dispatcher handed the run: the store
    // can never key it, whatever later passes find.
    // The coverage card counts the registry's current version: this run is of it (an archive run, copied from the
    // results bucket, which no direct rule decides).
    const made = await bidsJob({ sourceCommit: SOURCE, atRegistryVersion: true });
    const before = await views(env, made.id, made.stampId);
    expect([before.cell.mark, before.stored.mark]).toEqual(["pending", "pending"]);
    // Undecided, the run is complete by its last checkpoint: the store may still keep it.
    expect([before.covered, before.complete]).toEqual([1, 1]);

    expect(await syncAll(env)).toMatchObject({
      derivative_unkeyable: { digest_mismatch: 1 },
      created: 0,
      errored: 0,
    });
    // No stamp sync between the store's pass and the reads: every view reads the decision.
    const after = await views(env, made.id, made.stampId);
    const skipped = { passed: 0, failed: 0, skipped: 2, total: 2 };
    expect(after.cell).toMatchObject({ mark: "skipped", counts: skipped, reconciled: true });
    expect(after.stored).toMatchObject({ mark: "skipped", counts: skipped, reconciled: true });
    expect([after.covered, after.complete]).toEqual([1, 0]);
  });

  test("a run whose derivative is stored stays complete, and its stored cell reads passed at once", async () => {
    const env = envOf();
    const made = await bidsJob({ atRegistryVersion: true });
    expect(await syncAll(env)).toMatchObject({ created: 1, stored: 1, errored: 0 });
    const after = await views(env, made.id, made.stampId);
    const kept = { passed: 2, failed: 0, skipped: 0, total: 2 };
    expect(after.cell).toMatchObject({ mark: "passed", counts: kept, reconciled: true });
    expect(after.stored).toMatchObject({ mark: "passed", counts: kept, reconciled: true });
    expect([after.covered, after.complete]).toEqual([1, 1]);
  });
});

describe("an anonymous dataset has no derivative", () => {
  test("an anonymous dataset is never keyed, so no description can carry a version identifier that does not resolve (MUTATION: drop the eligibility term of the scan)", async () => {
    const env = envOf();
    const made = await zarrJob();
    await sql(
      env,
      "UPDATE datasets SET first_published_at = NULL, anonymous = 1 WHERE dataset_id = ?1",
      made.id,
    );
    expect(await syncAll(env)).toMatchObject({ examined: 0, created: 0, stored: 0 });
    expect(await all(env)).toHaveLength(0);
  });
});

// --- A dataset that stopped being eligible ----------------------------------------------------------------------------

describe("a dataset that is no longer eligible after its job finished", () => {
  const unpublish = (id: string) =>
    sql(envOf(), "UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1", id);
  const publish = (id: string) =>
    sql(envOf(), "UPDATE datasets SET visibility = 'public' WHERE dataset_id = ?1", id);

  test("the scan neither keys nor copies it, and keys it once it is public again (MUTATION: drop the eligibility term of the scan)", async () => {
    const env = envOf();
    const made = await zarrJob();
    await unpublish(made.id);
    const first = await syncAll(env);
    expect(first).toMatchObject({ examined: 0, created: 0 });
    expect(await all(env)).toHaveLength(0);
    await publish(made.id);
    expect(await syncAll(env)).toMatchObject({ created: 1 });
  });

  test("the insert adds nothing for it (MUTATION: drop the eligibility term of the insert)", async () => {
    const env = envOf();
    const first = await zarrJob();
    await syncAll(env);
    const row = await one(env);
    const second = await zarrJob();
    await unpublish(second.id);
    const insert = (key: string) =>
      env.DB.prepare(INSERT_DERIVATIVE_SQL)
        .bind(
          key,
          second.id,
          second.version,
          row.recipe,
          row.recipe_version,
          row.engine,
          row.input,
          row.profile,
          row.input_digest,
          row.image_digest,
          second.jobId,
          second.stampId,
          1,
          1,
          row.serving_index,
          row.quality_plugins,
          row.checkpoint_map,
          null,
          null,
          0,
        )
        .run();
    expect((await insert("a".repeat(64))).meta.changes).toBe(0);
    await publish(second.id);
    expect((await insert("b".repeat(64))).meta.changes).toBe(1);
    void first;
  });

  test("neither promotion takes it (MUTATION: drop the eligibility term of the live condition)", async () => {
    const env = envOf();
    const made = await zarrJob();
    await syncAll(env);
    const row = await relocated((await one(env)).key);
    await unpublish(made.id);
    expect((await retention(row.key, "admin", "catalog")).status).toBe(409);
    expect(await one(env)).toMatchObject({ retention: "canary" });
    await publish(made.id);
    expect((await retention(row.key, "admin", "catalog")).status).toBe(200);
    await unpublish(made.id);
    expect((await retention(row.key, "owner", "published")).status).toBe(409);
    expect(await one(env)).toMatchObject({ retention: "catalog" });
    await publish(made.id);
    expect((await retention(row.key, "owner", "published")).status).toBe(200);
  });

  test("unpublished between the scan and the insert, its stamp stays undecided and is keyed once public again (MUTATION: skip it as dataset_gone)", async () => {
    const env = envOf();
    const made = await zarrJob();
    // The scan has read the stamp as eligible; keying it reads the job's records next, and the dataset goes
    // private during that read, so the insert that follows adds nothing.
    const records = env.COMPUTE_RECORDS as R2Bucket;
    let fired = false;
    const during = envOf({
      COMPUTE_RECORDS: new Proxy(records, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "get" || typeof value !== "function") {
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async (...a: unknown[]) => {
            if (!fired) {
              fired = true;
              await unpublish(made.id);
            }
            return value.apply(target, a);
          };
        },
      }),
    });
    expect(await syncAll(during)).toMatchObject({ examined: 1, created: 0, errored: 0 });
    expect(fired).toBe(true);
    expect(await all(env)).toHaveLength(0);
    const skips = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE id = ?1 AND derivative_skip IS NOT NULL",
    )
      .bind(made.stampId)
      .first<{ n: number }>();
    expect(skips?.n).toBe(0);
    await publish(made.id);
    expect(await syncAll(env)).toMatchObject({ created: 1 });
  });
});

// --- nemar-ica on the archive input: the key names the serving index (ADR 0140) --------------------------------

/**
 * A run of nemar-ica on the archive input. Its own dispatch stages the serving index, which this file does not
 * play, so the floor's real BIDS job is made, finished and synced, and its stamp and outputs are then named as
 * nemar-ica's: the stamp's recipe, version and engine, and the record and table at nemar-ica's paths, in the
 * results bucket and in the launcher's manifest. `servingIndex` adds `--serving-index` to the recorded specification.
 */
async function icaBidsJob(
  o: {
    servingIndex?: "flag" | "equals";
    /** What the dispatcher recorded of the serving index (ADR 0141), and the arguments it added. */
    recorded?: { serving_index: unknown; args: string[] };
    /** The dataset, when the case made it; and the commit the record states (see `bidsJob`). */
    id?: string;
    sourceCommit?: string | null;
  } = {},
): Promise<Made> {
  const made = await bidsJob({ id: o.id, sourceCommit: o.sourceCommit });
  const env = envOf();
  const floor = fixtureRecipe("nemar-floor") as NonNullable<ReturnType<typeof fixtureRecipe>>;
  const ica = fixtureRecipe("nemar-ica") as NonNullable<ReturnType<typeof fixtureRecipe>>;
  await sql(
    env,
    "UPDATE compute_pipeline_stamps SET recipe = 'nemar-ica', recipe_version = ?1, engine = ?2 WHERE id = ?3",
    ica.version,
    ica.engine,
    made.stampId,
  );
  const from = recipeRequiredOutputs(floor);
  const to = recipeRequiredOutputs(ica);
  for (const [a, b] of [
    [from.record, to.record],
    [from.table, to.table],
  ] as const) {
    const object = await fx.harness.results.get(resultsOutputKey(made.jobId, a));
    await fx.harness.results.put(
      resultsOutputKey(made.jobId, b),
      new Uint8Array(await (object as R2ObjectBody).arrayBuffer()),
    );
    await fx.harness.results.delete(resultsOutputKey(made.jobId, a));
  }
  const manifestKey = resultsLauncherKey(made.jobId, "manifest.json");
  const manifest = JSON.parse(
    (await (await fx.harness.results.get(manifestKey))?.text()) as string,
  );
  for (const f of manifest.files as { path: string }[]) {
    if (f.path === from.record) f.path = to.record;
    if (f.path === from.table) f.path = to.table;
  }
  await fx.harness.results.put(manifestKey, enc(JSON.stringify(manifest)));
  if (o.servingIndex !== undefined || o.recorded !== undefined) {
    await rewriteSpec(env, made.jobId, (spec) => {
      if (o.recorded !== undefined) {
        // What the dispatcher would have recorded for nemar-ica: the archive's own arguments, then exactly the
        // ones the case names (a commit the floor's dispatch handed is replaced, never doubled).
        spec.serving_index = o.recorded.serving_index;
        spec.args = [...withoutSourceCommit(spec.args), ...o.recorded.args];
      } else {
        spec.args =
          o.servingIndex === "flag"
            ? [...spec.args, "--serving-index", "/data/serving/index.json"]
            : [...spec.args, "--serving-index=/data/serving/index.json"];
      }
    });
  }
  return made;
}

describe("a nemar-ica run of a retired version keyed after the registry moved on (nemar-cli #2864)", () => {
  test("keeps its own version's checkpoint map and its two quality plugins, never none (MUTATION: drop nemar-ica's retired b3)", async () => {
    const env = envOf();
    const made = await icaBidsJob();
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET recipe_version = '1.0.0-b3' WHERE id = ?1",
      made.stampId,
    );
    expect(await syncAll(env)).toMatchObject({ created: 1, derivative_unkeyable: {} });
    const row = (await one(env)) as Der & {
      quality_plugins: string | null;
      checkpoint_map: string | null;
    };
    expect(row.recipe).toBe("nemar-ica");
    expect(row.recipe_version).toBe("1.0.0-b3");
    const ica = fixtureRecipe("nemar-ica") as NonNullable<ReturnType<typeof fixtureRecipe>>;
    expect(ica.version).not.toBe("1.0.0-b3");
    expect(row.checkpoint_map).not.toBeNull();
    expect(JSON.parse(row.checkpoint_map as string)).toEqual(
      ica.checkpoints.map((c) => ({ checkpoint: c.checkpoint, steps: [...c.steps] })),
    );
    expect(row.quality_plugins).toBe(JSON.stringify(["nemar-quality", "nemar-spectrum"]));
  });
});

describe("nemar-ica on the archive input: the key names the serving index (ADR 0140)", () => {
  test("a run given no serving index is keyed under version 2 with serving_index none, never the eight-line key, and its quality plugins and checkpoint map recorded (MUTATION: leave serving_index out of the key; record no plugins; record no map)", async () => {
    const env = envOf();
    const made = await icaBidsJob();
    expect(await syncAll(env)).toMatchObject({ created: 1, stored: 1, errored: 0 });
    const row = (await one(env)) as Der & {
      serving_index: string | null;
      quality_plugins: string | null;
      checkpoint_map: string | null;
    };
    expect(row.serving_index).toBe("none");
    // The recipe version's quality plugins are recorded with the row, for the quality route (review of #2383).
    expect(JSON.parse(row.quality_plugins as string)).toEqual(["nemar-quality", "nemar-spectrum"]);
    // Its checkpoint map too, for a recording's outcomes (migration 0160).
    const ica = fixtureRecipe("nemar-ica");
    expect(JSON.parse(row.checkpoint_map as string)).toEqual(
      ica?.checkpoints.map((c) => ({ checkpoint: c.checkpoint, steps: [...c.steps] })),
    );
    const eight = await keyOfStamp(env, made.stampId);
    const stamp = await env.DB.prepare(
      "SELECT dataset_id, version, recipe_version, engine, input_digest FROM compute_pipeline_stamps WHERE id = ?1",
    )
      .bind(made.stampId)
      .first<Record<string, string>>();
    const fields = {
      dataset: stamp?.dataset_id as string,
      version: stamp?.version as string,
      recipe: "nemar-ica",
      recipe_version: stamp?.recipe_version as string,
      engine: stamp?.engine as string,
      input: "bids",
      profile: "archive",
      input_digest: stamp?.input_digest as string,
      serving_index: "none",
    };
    expect(row.key).toBe(await derivativeKey(fields));
    expect(row.key).not.toBe(eight);
    const description = JSON.parse(
      (await (await derivatives.get(`d/${row.key}/derivative.json`))?.text()) as string,
    );
    // The description writes the key's own text again from the row (MUTATION: drop serving_index from describe).
    expect(description.key_text).toBe(derivativeKeyText(fields));
    expect(description.key_text.split("\n")[0]).toBe("nemar.derivative-key.v2");
    expect(description.key_text.endsWith("\nserving_index none\n")).toBe(true);
  });

  for (const form of ["flag", "equals"] as const) {
    test(`a run handed a serving index (${form === "flag" ? "--serving-index <path>" : "--serving-index=<path>"}) is not keyed: nothing records the digest of the index it was handed (MUTATION: key it as none)`, async () => {
      const env = envOf();
      const made = await icaBidsJob({ servingIndex: form });
      expect(await syncAll(env)).toMatchObject({ created: 0, errored: 0 });
      expect(await all(env)).toHaveLength(0);
      const skip = await env.DB.prepare(
        "SELECT derivative_skip AS word FROM compute_pipeline_stamps WHERE id = ?1 AND derivative_skip IS NOT NULL",
      )
        .bind(made.stampId)
        .first<{ word: string }>();
      expect(skip?.word).toBe("serving_index_unattested");
      expect(UNKEYABLE_WORDS).toContain("serving_index_unattested");
    });
  }

  // ADR 0141: the dispatcher stages the index and records its digest; the key reads the RECORD of that, never
  // the run's own claim.
  const STAGED_HEX = "5".repeat(64);
  const COMMIT40 = "6".repeat(40);
  const STAGED_ARGS = [
    "--serving-index",
    SERVING_INDEX_CONTAINER_PATH,
    "--source-commit",
    COMMIT40,
  ];
  const skipWord = async (env: Bindings, stampId: number) =>
    (
      await env.DB.prepare(
        "SELECT derivative_skip AS word FROM compute_pipeline_stamps WHERE id = ?1 AND derivative_skip IS NOT NULL",
      )
        .bind(stampId)
        .first<{ word: string }>()
    )?.word;

  test("a run the dispatcher staged an index for is keyed by the recorded digest (MUTATION: key it none; read the digest from anything but the specification)", async () => {
    const env = envOf();
    // The record states the commit the arguments hand the run, as nemar-process writes it.
    const made = await icaBidsJob({
      recorded: { serving_index: { sha256: STAGED_HEX, size: 812 }, args: STAGED_ARGS },
      sourceCommit: COMMIT40,
    });
    expect(await syncAll(env)).toMatchObject({ created: 1, stored: 1, errored: 0 });
    const row = (await one(env)) as Der & { serving_index: string | null };
    expect(row.serving_index).toBe(`sha256:${STAGED_HEX}`);
    const stamp = await env.DB.prepare(
      "SELECT dataset_id, version, recipe_version, engine, input_digest FROM compute_pipeline_stamps WHERE id = ?1",
    )
      .bind(made.stampId)
      .first<Record<string, string>>();
    const fields = {
      dataset: stamp?.dataset_id as string,
      version: stamp?.version as string,
      recipe: "nemar-ica",
      recipe_version: stamp?.recipe_version as string,
      engine: stamp?.engine as string,
      input: "bids",
      profile: "archive",
      input_digest: stamp?.input_digest as string,
    };
    expect(row.key).toBe(await derivativeKey({ ...fields, serving_index: `sha256:${STAGED_HEX}` }));
    expect(row.key).not.toBe(await derivativeKey({ ...fields, serving_index: "none" }));
  });

  test("a run the dispatcher staged no index for is handed the tag's commit, so its stamp keys none and is stored (on007823 in the local run of 2026-11-27; MUTATION: hand --source-commit only with a staged index)", async () => {
    const env = envOf();
    const ica = fixtureRecipe("nemar-ica") as NonNullable<ReturnType<typeof fixtureRecipe>>;
    const id = await dataset();
    // The serving index was built from another commit than the tag's: the dispatcher stages none.
    github.index(id, { source_commit: SOURCE, store_count: 0, stores: [] });
    // The dispatch's order (ADR 0143): the tag's commit first, then the index built from it.
    const commit = await sourceCommitForRun(env, ica, "bids", id, "v1.0.0");
    if (commit.kind !== "commit") throw new Error(`no commit: ${commit.kind}`);
    const decided = await servingIndexForRun(
      env,
      ica,
      "bids",
      { dataset_id: id, storage_location: "public" },
      "v1.0.0",
      commit.commit,
    );
    if (decided.kind !== "run") throw new Error(`not run: ${decided.kind}`);
    // GitHub shows no comparison of the two commits here: not on the tag's line, so not admitted (ADR 0144).
    expect(decided.servingIndex).toMatchObject({ staged: false, reason: "index_diverged" });
    const image = { ref: RUNTIME_IMAGE, digest: RUNTIME_IMAGE_DIGEST };
    const spec = recipeJobSpec(ica, {
      datasetId: id,
      tag: "v1.0.0",
      input: "bids",
      image,
      env: { ENVIRONMENT: "development" },
      sourceCommit: commit.commit,
      servingIndex: decided.servingIndex,
    });
    const base = recipeArguments({ datasetId: id, tag: "v1.0.0", imageDigest: image.digest });
    expect(spec.args.slice(0, base.length)).toEqual(base);
    const added = spec.args.slice(base.length);
    // The recipe records the commit it is handed (nemar-process `identity.source_commit`), and none without one.
    const at = added.indexOf(RECIPE_SOURCE_COMMIT_FLAG);
    const handed = at < 0 ? null : (added[at + 1] ?? null);
    expect(handed).toBe(COMMIT);
    const made = await icaBidsJob({
      id,
      sourceCommit: handed,
      recorded: { serving_index: spec.serving_index, args: added },
    });
    expect(await syncAll(env)).toMatchObject({
      created: 1,
      stored: 1,
      derivative_unkeyable: {},
      errored: 0,
    });
    const row = (await one(env)) as Der & { serving_index: string | null };
    expect([row.serving_index, row.input_digest, row.state]).toEqual([
      "none",
      `git:${COMMIT}`,
      "stored",
    ]);
    const stamp = await env.DB.prepare(
      "SELECT version, recipe_version, engine FROM compute_pipeline_stamps WHERE id = ?1",
    )
      .bind(made.stampId)
      .first<Record<string, string>>();
    expect(row.key).toBe(
      await derivativeKey({
        dataset: id,
        version: stamp?.version as string,
        recipe: "nemar-ica",
        recipe_version: stamp?.recipe_version as string,
        engine: stamp?.engine as string,
        input: "bids",
        profile: "archive",
        input_digest: `git:${COMMIT}`,
        serving_index: "none",
      }),
    );
    expect(await skipWord(env, made.stampId)).toBeUndefined();
  });

  test("a run handed an index admitted ahead of its tag (ADR 0144) is still handed the tag's commit, and is keyed by git: and the TAG's commit and the index's digest; the index's commit is provenance (MUTATION: hand the index's commit)", async () => {
    const env = envOf();
    const ica = fixtureRecipe("nemar-ica") as NonNullable<ReturnType<typeof fixtureRecipe>>;
    const id = await dataset();
    // Built from SOURCE, ahead of the tag (COMMIT) by NEMAR's own metadata only.
    github.index(id, { source_commit: SOURCE, store_count: 0, stores: [] });
    github.compare(id, COMMIT, SOURCE, {
      status: "ahead",
      behind_by: 0,
      ahead_by: 2,
      files: [
        { filename: ".nemar/metadata.json", status: "modified" },
        {
          filename: ".gitattributes",
          status: "modified",
          patch:
            "@@ -1 +1 @@\n-*.tsv text eol=lf annex.largefiles=largerthan=1mb\n+*.tsv text eol=lf",
        },
      ],
    });
    // Every `.gitattributes` at the index's commit is listed and read whole: here the changed one alone.
    github.tree(id, SOURCE, {
      paths: [".gitattributes", ".nemar/metadata.json", "participants.tsv"],
    });
    github.contents(id, SOURCE, ".gitattributes", "* annex.backend=SHA256E\n*.tsv text eol=lf\n");
    const commit = await sourceCommitForRun(env, ica, "bids", id, "v1.0.0");
    if (commit.kind !== "commit") throw new Error(`no commit: ${commit.kind}`);
    const decided = await servingIndexForRun(
      env,
      ica,
      "bids",
      { dataset_id: id, storage_location: "public" },
      "v1.0.0",
      commit.commit,
    );
    if (decided.kind !== "run" || !decided.servingIndex.staged) throw new Error("not staged");
    const spec = recipeJobSpec(ica, {
      datasetId: id,
      tag: "v1.0.0",
      input: "bids",
      image: { ref: RUNTIME_IMAGE, digest: RUNTIME_IMAGE_DIGEST },
      env: { ENVIRONMENT: "development" },
      sourceCommit: commit.commit,
      servingIndex: decided.servingIndex,
    });
    const base = recipeArguments({
      datasetId: id,
      tag: "v1.0.0",
      imageDigest: RUNTIME_IMAGE_DIGEST,
    });
    const added = spec.args.slice(base.length);
    expect(added).toEqual([
      "--serving-index",
      SERVING_INDEX_CONTAINER_PATH,
      RECIPE_SOURCE_COMMIT_FLAG,
      COMMIT,
      "--serving-index-commit",
      SOURCE,
      "--serving-index-delta-path",
      ".gitattributes",
      "--serving-index-delta-path",
      ".nemar/metadata.json",
    ]);
    expect(spec.serving_index).toMatchObject({
      ahead_of_tag: { tag_commit: COMMIT, index_commit: SOURCE, changed_path_count: 2 },
    });
    // The recipe states the commit it is handed, the tag's (nemar-process `identity.source_commit`).
    const made = await icaBidsJob({
      id,
      sourceCommit: COMMIT,
      recorded: { serving_index: spec.serving_index, args: added },
    });
    expect(await syncAll(env)).toMatchObject({
      created: 1,
      stored: 1,
      derivative_unkeyable: {},
      errored: 0,
    });
    const row = (await one(env)) as Der & { serving_index: string | null };
    const index = `sha256:${decided.servingIndex.sha256}`;
    expect([row.serving_index, row.input_digest]).toEqual([index, `git:${COMMIT}`]);
    const stamp = await env.DB.prepare(
      "SELECT version, recipe_version, engine FROM compute_pipeline_stamps WHERE id = ?1",
    )
      .bind(made.stampId)
      .first<Record<string, string>>();
    expect(row.key).toBe(
      await derivativeKey({
        dataset: id,
        version: stamp?.version as string,
        recipe: "nemar-ica",
        recipe_version: stamp?.recipe_version as string,
        engine: stamp?.engine as string,
        input: "bids",
        profile: "archive",
        input_digest: `git:${COMMIT}`,
        serving_index: index,
      }),
    );
  });

  test("a run recorded with no index staged is keyed none, and the word does not reach the key", async () => {
    const env = envOf();
    await icaBidsJob({
      recorded: { serving_index: { reason: "source_commit_differs" }, args: [] },
    });
    expect(await syncAll(env)).toMatchObject({ created: 1, errored: 0 });
    expect(((await one(env)) as Der & { serving_index: string | null }).serving_index).toBe("none");
  });

  for (const [label, recorded] of [
    [
      "a staged index the arguments never hand the run",
      { serving_index: { sha256: STAGED_HEX, size: 812 }, args: [] },
    ],
    [
      "a staged index handed at another path",
      {
        serving_index: { sha256: STAGED_HEX, size: 812 },
        args: ["--serving-index", "/data/other/index.json"],
      },
    ],
    [
      "a staged index handed twice",
      {
        serving_index: { sha256: STAGED_HEX, size: 812 },
        args: [...STAGED_ARGS, `--serving-index=${SERVING_INDEX_CONTAINER_PATH}`],
      },
    ],
    [
      "an index named although none was staged",
      {
        serving_index: { reason: "no_index" },
        args: ["--serving-index", SERVING_INDEX_CONTAINER_PATH],
      },
    ],
    [
      "an index admitted ahead of its tag handed with another commit than the tag commit it was compared with (ADR 0144)",
      {
        serving_index: {
          sha256: STAGED_HEX,
          size: 812,
          ahead_of_tag: {
            tag_commit: "7".repeat(40),
            index_commit: "8".repeat(40),
            changed_path_count: 1,
          },
        },
        args: STAGED_ARGS,
      },
    ],
    [
      "an index admitted ahead of its tag whose index commit the arguments do not attest (ADR 0144)",
      {
        serving_index: {
          sha256: STAGED_HEX,
          size: 812,
          ahead_of_tag: {
            tag_commit: COMMIT40,
            index_commit: "8".repeat(40),
            changed_path_count: 1,
          },
        },
        args: [...STAGED_ARGS, "--serving-index-delta-path", ".nemar/x"],
      },
    ],
    [
      "an index admitted ahead of its tag attested with another index commit",
      {
        serving_index: {
          sha256: STAGED_HEX,
          size: 812,
          ahead_of_tag: {
            tag_commit: COMMIT40,
            index_commit: "8".repeat(40),
            changed_path_count: 1,
          },
        },
        args: [
          ...STAGED_ARGS,
          "--serving-index-commit",
          "9".repeat(40),
          "--serving-index-delta-path",
          ".nemar/x",
        ],
      },
    ],
    [
      "an index admitted ahead of its tag attested with another number of changed paths",
      {
        serving_index: {
          sha256: STAGED_HEX,
          size: 812,
          ahead_of_tag: {
            tag_commit: COMMIT40,
            index_commit: "8".repeat(40),
            changed_path_count: 1,
          },
        },
        args: [...STAGED_ARGS, "--serving-index-commit", "8".repeat(40)],
      },
    ],
    [
      "an index of the tag's own commit attested as if it were ahead",
      {
        serving_index: { sha256: STAGED_HEX, size: 812 },
        args: [...STAGED_ARGS, "--serving-index-commit", "8".repeat(40)],
      },
    ],
    [
      "no index staged, but an attestation in the arguments",
      {
        serving_index: { reason: "no_index" },
        args: ["--source-commit", COMMIT40, "--serving-index-delta-path", ".nemar/x"],
      },
    ],
  ] as const) {
    test(`${label} is not keyed (serving_index_unattested)`, async () => {
      const env = envOf();
      const made = await icaBidsJob({
        recorded: recorded as { serving_index: unknown; args: string[] },
      });
      expect(await syncAll(env)).toMatchObject({ created: 0, errored: 0 });
      expect(await all(env)).toHaveLength(0);
      expect(await skipWord(env, made.stampId)).toBe("serving_index_unattested");
    });
  }

  test("the floor's archive run keeps its version 1 key and no serving_index (MUTATION: key every bids run's serving index)", async () => {
    const env = envOf();
    const made = await bidsJob();
    await syncAll(env);
    const row = (await one(env)) as Der & {
      serving_index: string | null;
      quality_plugins: string | null;
      checkpoint_map: string | null;
    };
    expect(row.serving_index).toBeNull();
    expect(row.quality_plugins).toBe("[]");
    expect(
      JSON.parse(row.checkpoint_map as string).map((c: { checkpoint: string }) => c.checkpoint),
    ).toEqual(["import", "preprocess", "quality"]);
    expect(row.key).toBe(await keyOfStamp(env, made.stampId));
  });

  test("the sync gives a row with no checkpoint map its version's map while the registry holds it, and never replaces a recorded one (MUTATION: drop the fill)", async () => {
    const env = envOf();
    await bidsJob();
    await syncAll(env);
    const mapOf = async () =>
      ((await one(env)) as Der & { checkpoint_map: string | null }).checkpoint_map;
    const registry = await mapOf();
    expect(registry).not.toBeNull();
    // A row made before migration 0160, of a version the registry no longer holds: nothing to fill it with.
    await sql(
      env,
      "UPDATE compute_derivatives SET checkpoint_map = NULL, recipe_version = '0.0.1'",
    );
    await syncAll(env);
    expect(await mapOf()).toBeNull();
    // Of the version the registry holds: that version's map (the row was made at the pinned 1.0.0-b5, whose map
    // the row recorded; the current one counts the Zarr input's signal step too).
    const floor = fixtureRecipe("nemar-floor") as NonNullable<ReturnType<typeof fixtureRecipe>>;
    await sql(env, "UPDATE compute_derivatives SET recipe_version = ?1", floor.version);
    await syncAll(env);
    expect(JSON.parse((await mapOf()) as string)).toEqual(
      floor.checkpoints.map((c) => ({ checkpoint: c.checkpoint, steps: [...c.steps] })),
    );
    expect(JSON.parse(registry as string)).toEqual(
      (checkpointMapAt(floor, GRANDFATHERED_FLOOR_VERSION) ?? []).map((c) => ({
        checkpoint: c.checkpoint,
        steps: [...c.steps],
      })),
    );
    // A recorded map is the row's own, never replaced.
    const own = JSON.stringify([{ checkpoint: "import", steps: ["load"] }]);
    await sql(env, "UPDATE compute_derivatives SET checkpoint_map = ?1", own);
    await syncAll(env);
    expect(await mapOf()).toBe(own);
  });

  test("the column takes none or a sha256: digest, on the archive input only", async () => {
    const env = envOf();
    await bidsJob();
    await syncAll(env);
    const row = await one(env);
    const set = (value: string) =>
      sql(env, "UPDATE compute_derivatives SET serving_index = ?1 WHERE key = ?2", value, row.key);
    await set("none");
    await set(`sha256:${"a".repeat(64)}`);
    for (const bad of [
      "null",
      "",
      `sha256:${"A".repeat(64)}`,
      `sha256:${"a".repeat(63)}`,
      "a".repeat(64),
    ]) {
      await expect(set(bad)).rejects.toThrow();
    }
    await sql(env, "UPDATE compute_derivatives SET serving_index = NULL WHERE key = ?1", row.key);
    const plugins = (value: string | null) =>
      sql(
        env,
        "UPDATE compute_derivatives SET quality_plugins = ?1 WHERE key = ?2",
        value,
        row.key,
      );
    await plugins(null);
    await plugins('["nemar-quality"]');
    for (const bad of ["{}", "nemar-quality", "", "[1"])
      await expect(plugins(bad)).rejects.toThrow();
    await zarrJob();
    await syncAll(env);
    const zarr = await one(env, "input = 'zarr'");
    await expect(
      sql(env, "UPDATE compute_derivatives SET serving_index = 'none' WHERE key = ?1", zarr.key),
    ).rejects.toThrow();
  });
});

// --- Card C2: the storing tick ----------------------------------------------------------------------------------------

/**
 * The env of a production tick whose D1 statements and batches, R2 calls and server-side copies are counted: the
 * subrequests the pass makes, measured on NEMAR's real code.
 */
function countedEnv(): { env: Bindings; count(): number; d1(): number } {
  const base = envOf({ ENVIRONMENT: "production", COMPUTE_DERIVATIVES_CRON: "1" });
  let n = 0;
  let queries = 0;
  const wrapped = wrapD1(base.DB, () => {
    n++;
    queries++;
  }) as unknown as { prepare: D1Database["prepare"]; batch: D1Database["batch"] };
  const db = {
    prepare: (sqlText: string) => wrapped.prepare(sqlText),
    batch: (stmts: D1PreparedStatement[]) => {
      n++;
      queries++;
      return wrapped.batch(stmts);
    },
  } as unknown as D1Database;
  const bucket = (real: R2Bucket | undefined): R2Bucket => {
    const r = real as R2Bucket;
    const tally = <T>(value: T): T => {
      n++;
      return value;
    };
    return {
      head: (k: string) => tally(r.head(k)),
      get: (k: string) => tally(r.get(k)),
      put: (k: string, v: never, o?: never) => tally(r.put(k, v, o)),
      list: (o?: never) => tally(r.list(o)),
      delete: (k: string | string[]) => tally(r.delete(k)),
    } as unknown as R2Bucket;
  };
  const env = {
    ...base,
    DB: db,
    COMPUTE_RESULTS: bucket(base.COMPUTE_RESULTS),
    COMPUTE_RECORDS: bucket(base.COMPUTE_RECORDS),
    COMPUTE_DERIVATIVES: bucket(base.COMPUTE_DERIVATIVES),
  } as Bindings;
  const copiesBefore = standin.log.length;
  return { env, count: () => n + standin.log.slice(copiesBefore).length, d1: () => queries };
}

describe("the storing tick (card C2, ADR 0148 decision 9)", () => {
  const prod = () => envOf({ ENVIRONMENT: "production", COMPUTE_DERIVATIVES_CRON: "1" });

  test("the tick refuses anywhere but exact production and writes nothing there, runs there, and says which pass it was", async () => {
    await zarrJob();
    expect(await runComputeDerivativesTickCron(envOf({ ENVIRONMENT: "development" }))).toBeNull();
    expect(await runComputeDerivativesTickCron(envOf({ ENVIRONMENT: "staging" }))).toBeNull();
    expect(await all(envOf())).toHaveLength(0);
    expect(copiesMade()).toBe(0);
    const ran = await runComputeDerivativesTickCron(prod());
    expect(ran).toMatchObject({ available: true, created: 1, copied: 5, stored: 1 });
    const line = derivativesLogLine(ran as NonNullable<typeof ran>, "tick")?.line;
    expect(line).toContain("[compute-derivatives] pass=tick ");
    expect(line).toContain("stored=1");
  });

  test(`the tick's bounds cost at most ${DERIVATIVE_TICK_SUBREQUEST_CEILING} subrequests and 100 D1 queries by its own count (MUTATION: raise a bound)`, () => {
    expect(derivativeTickWorstCase()).toBeLessThanOrEqual(DERIVATIVE_TICK_SUBREQUEST_CEILING);
    expect(derivativeTickWorstCase()).toBe(283);
    expect(derivativeTickWorstCaseD1()).toBeLessThanOrEqual(100);
    expect({
      stamps: DERIVATIVE_TICK_STAMPS,
      rows: DERIVATIVE_TICK_ROWS,
      objects: DERIVATIVE_TICK_MAX_OBJECTS,
      ceiling: DERIVATIVE_TICK_SUBREQUEST_CEILING,
    }).toEqual({ stamps: 2, rows: 3, objects: 50, ceiling: 300 });
  });

  // Six jobs and up to 20 measured ticks: 120 s, like this file's other multi-job cases, because the
  // unit-pure shard runs Bun's 5 s default and this case once took 5,011 ms there (b604823a).
  test(`a tick keys at most ${DERIVATIVE_TICK_STAMPS} stamps, works on ${DERIVATIVE_TICK_ROWS} rows and copies at most ${DERIVATIVE_TICK_MAX_OBJECTS} objects, and every tick, measured with a copy that fails among them, stays inside its counts (MUTATION: run the tick at the daily bounds)`, async () => {
    for (let n = 0; n < 6; n++) await zarrJob({ extra: 30 });
    const first = await runComputeDerivativesTickCron(prod());
    expect(first).toMatchObject({
      examined: DERIVATIVE_TICK_STAMPS,
      created: DERIVATIVE_TICK_STAMPS,
      copied: DERIVATIVE_TICK_MAX_OBJECTS,
    });
    expect(copiesMade()).toBe(DERIVATIVE_TICK_MAX_OBJECTS);
    // The next copy of a first quality file is stored short: one row ends failed on a measured tick.
    let shortened = false;
    lossy.truncate = (k) => {
      if (shortened || !k.endsWith("sub-01_qc.json")) return false;
      shortened = true;
      return true;
    };
    let most = 0;
    let mostD1 = 0;
    let failedOnAMeasuredTick = false;
    for (let tick = 0; tick < 20; tick++) {
      const counted = countedEnv();
      const r = await runComputeDerivativesTickCron(counted.env);
      expect(r).not.toBeNull();
      if (((r as DerivativeTickCounts).failed ?? 0) > 0) failedOnAMeasuredTick = true;
      most = Math.max(most, counted.count());
      mostD1 = Math.max(mostD1, counted.d1());
      const rows = await all(envOf());
      if (rows.length === 6 && rows.every((row) => row.state !== "copying")) break;
    }
    const states = (await all(envOf())).map((row) => row.state).sort();
    expect(states).toEqual(["failed", "stored", "stored", "stored", "stored", "stored"]);
    expect(failedOnAMeasuredTick).toBe(true);
    expect(most).toBeGreaterThan(DERIVATIVE_TICK_MAX_OBJECTS * 4);
    expect(most).toBeLessThanOrEqual(derivativeTickWorstCase());
    expect(mostD1).toBeLessThanOrEqual(derivativeTickWorstCaseD1());
  }, 120_000);

  test("the current release's runs are keyed and copied before an older backlog of a superseded version, and the backlog after them (MUTATION: drop the first term of either order; match the release by the row's own image; read the oldest policy)", async () => {
    const env = envOf();
    // The backlog: four runs of the superseded version, two of them already rows, one with objects copied.
    const old: Made[] = [];
    for (let n = 0; n < 4; n++) old.push(await zarrJob({ extra: 58 }));
    expect(await runComputeDerivativesTickCron(prod())).toMatchObject({ created: 2, copied: 50 });
    // The backlog's rows are hours older, so by age alone the untried one comes before any row made below.
    await sql(env, "UPDATE compute_derivatives SET created_at = datetime('now', '-3 hours')");
    // A run of the next version on the image that ran the backlog, then the release that names that version, and a
    // run the dispatcher makes from it: the two share a tuple and not an image, and both are the current release's.
    const rebuilt = await zarrJob({ recipeVersion: RELEASED_FLOOR_VERSION, extra: 38 });
    // An earlier promotion that no run was made from: the newest policy names the release, not the first.
    await promoteReleasedFloor(env, "d");
    const { digest } = await promoteReleasedFloor(env);
    const current = await zarrJob({ recipeVersion: RELEASED_FLOOR_VERSION, extra: 38 });
    const images = await env.DB.prepare(
      "SELECT image_digest FROM compute_jobs WHERE id IN (?1, ?2)",
    )
      .bind(rebuilt.jobId, current.jobId)
      .all<{ image_digest: string }>();
    expect(images.results.filter((j) => j.image_digest === digest)).toHaveLength(1);

    const progress = async () => {
      const rows = new Map((await all(env)).map((row) => [row.stamp_id, row]));
      const of = (made: Made[]) =>
        made.map((m) => rows.get(m.stampId)).map((row) => row?.copied ?? null);
      return { old: of(old), current: of([rebuilt, current]) };
    };
    const before = await progress();
    expect([...before.old.slice(0, 2)].sort()).toEqual([0, 50]);
    expect([...before.old.slice(2), ...before.current]).toEqual([null, null, null, null]);

    // Both are keyed at once, though two older stamps wait, and take the whole copy budget, though one row of the
    // backlog has never had a turn. 40 files each: 50 objects a tick store them in two.
    const first = await runComputeDerivativesTickCron(prod());
    expect(first).toMatchObject({ created: 2, copied: 50, stored: 1, errored: 0 });
    const after = await progress();
    expect(after.old).toEqual(before.old);
    expect(after.current.reduce((sum: number, n) => sum + (n ?? 0), 0)).toBe(50);
    const second = await runComputeDerivativesTickCron(prod());
    // Now only the backlog is left to key, and it gets what the current release did not need.
    expect(second).toMatchObject({ created: 2, copied: 50, stored: 1, errored: 0 });
    expect((await progress()).current).toEqual([40, 40]);
    // Superseded is served last, never dropped: 240 files less the 50 and the 20 already copied.
    for (let tick = 0; tick < 6; tick++) await runComputeDerivativesTickCron(prod());
    expect(await progress()).toEqual({ old: [60, 60, 60, 60], current: [40, 40] });
    expect((await all(env)).every((row) => row.state === "stored")).toBe(true);
  }, 120_000);

  test("a bound canary candidate's run is keyed and copied with the current release's, before the backlog (MUTATION: rank the release's image alone)", async () => {
    const env = envOf();
    const backlog: Made[] = [];
    for (let n = 0; n < 3; n++) backlog.push(await zarrJob());
    await promoteReleasedFloor(env);
    const candidate = await admitReleasedFloor("e", "1.0.0-test-candidate");
    const run = await zarrJob({ recipeVersion: "1.0.0-test-candidate" });
    await sql(
      env,
      "UPDATE compute_jobs SET image_digest = ?1 WHERE id = ?2",
      candidate.image.digest,
      run.jobId,
    );
    const { policy, version } = await getPolicy(env.DB);
    const bound = await putPolicy(
      env.DB,
      computeUsers.owner,
      {
        ...policy,
        pipelines: {
          ...policy.pipelines,
          canary: {
            datasets: [run.id],
            recipes: ["nemar-floor"],
            input: "zarr",
            candidate: {
              digest: candidate.image.digest,
              manifest_sha256: candidate.manifest_sha256,
            },
          },
        },
      },
      undefined,
      "policy",
      { releaseChange: "candidate", expectedVersion: version },
    );
    expect(bound.ok).toBe(true);
    // One stamp, one row: the candidate's, though three older stamps wait.
    const pass = await syncDerivatives(env, { maxStamps: 1, maxRows: 1, retention: false });
    expect(pass).toMatchObject({ available: true, created: 1, stored: 1, errored: 0 });
    expect(await one(env)).toMatchObject({ stamp_id: run.stampId, state: "stored" });
  }, 60_000);

  test("past the results' retention a waiting copy fails source_missing and a waiting stamp is skipped for good, neither tried again (MUTATION: leave a missing manifest or table for later)", async () => {
    const env = envOf();
    const row = await zarrJob();
    expect(await syncAll(env, { maxObjects: 1 })).toMatchObject({ created: 1, copied: 1 });
    const stamp = await zarrJob();
    // What the results bucket's expiry leaves of both jobs: nothing.
    for (const { jobId } of [row, stamp]) {
      const listed = await fx.harness.results.list({ prefix: `jobs/${jobId}/` });
      expect(listed.objects.length).toBeGreaterThan(0);
      await fx.harness.results.delete(listed.objects.map((o) => o.key));
    }
    expect(await syncAll(env)).toMatchObject({
      failed: 1,
      stored: 0,
      derivative_unkeyable: { table_unreadable: 1 },
    });
    expect(await one(env)).toMatchObject({ state: "failed", failure: "source_missing" });
    expect(await syncAll(env)).toMatchObject({ examined: 0, created: 0, failed: 0 });
  }, 60_000);

  test("a tick leaves expiry and the cleanup of other ended rows to the daily pass (MUTATION: run the retention steps on the tick)", async () => {
    const env = envOf();
    await zarrJob();
    await syncAll(env);
    const row = await one(env);
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      row.key,
    );
    expect(await runComputeDerivativesTickCron(prod())).toMatchObject({ expired: 0, deleted: 0 });
    expect((await one(env)).state).toBe("stored");
    expect(await keysUnder(row.key)).toHaveLength(6);
    expect(await runComputeDerivativesCron(prod())).toMatchObject({ expired: 1, deleted: 6 });
  });

  test("a row the tick ends failed has its own objects deleted and no other ended row's (MUTATION: clean every ended row from the tick)", async () => {
    const env = envOf();
    // An expired row whose objects are still there: the daily pass's to clean.
    await zarrJob();
    await syncAll(env);
    const old = await one(env);
    await sql(
      env,
      "UPDATE compute_derivatives SET state = 'expired', copied = object_count, ended_at = datetime('now') WHERE key = ?1",
      old.key,
    );
    expect(await keysUnder(old.key)).toHaveLength(6);
    // A new run whose copy goes short on the tick.
    const made = await zarrJob();
    lossy.truncate = (k) => k.endsWith("sub-01_qc.json");
    const r = await runComputeDerivativesTickCron(prod());
    expect(r).toMatchObject({ failed: 1 });
    const failed = await one(env, `stamp_id = ${made.stampId}`);
    expect(failed.state).toBe("failed");
    expect(await keysUnder(failed.key)).toEqual([]);
    expect(await keysUnder(old.key)).toHaveLength(6);
  });

  test(`a 1,500-file product is stored by the tick in ${Math.ceil(1500 / DERIVATIVE_TICK_MAX_OBJECTS)} passes, each within its bound, every object copied once`, async () => {
    const env = envOf();
    // The record and the table, and 1,498 more files: 1,500 in all.
    const made = await zarrJob({ extra: 1498 });
    const files = made.files.size;
    expect(files).toBe(1500);
    const most = Math.ceil(files / DERIVATIVE_TICK_MAX_OBJECTS);
    // HOW MANY PASSES, FROM THE CODE'S OWN BOUNDS (#2797). A pass copies `DERIVATIVE_TICK_MAX_OBJECTS` objects, or
    // what is left, unless a copy is refused: then it stops where it is, counts the turn `later`, and the next
    // pass goes on from the same object (`failedTurn`). So with no turn lost the passes are exactly `most`, and
    // every lost turn adds at most one: `most <= passes <= most + lost`. This case injects no refusal, so `lost`
    // is 0 unless the machine under the stand-in dropped a request, which has happened on a loaded runner; the
    // pass count is then judged against the turns the passes themselves reported, never against a fixed number.
    // The loop's own limit is the most the code allows before the row is no longer copying: every object needs
    // at most `DERIVATIVE_MAX_ATTEMPTS` turns, the last of which ends the row `failed`.
    let passes = 0;
    let lost = 0;
    let state = "copying";
    while (state === "copying" && passes < files * DERIVATIVE_MAX_ATTEMPTS) {
      passes++;
      const before = (await all(env))[0]?.copied ?? 0;
      const r = await runComputeDerivativesTickCron(prod());
      expect(r).not.toBeNull();
      const pass = r as DerivativeTickCounts;
      expect(pass.errored).toBe(0);
      expect(pass.copied).toBeLessThanOrEqual(DERIVATIVE_TICK_MAX_OBJECTS);
      // A pass that lost no turn did all a pass may: a full pass, or the rest of the product.
      if (pass.later === 0) {
        expect(pass.copied).toBe(Math.min(DERIVATIVE_TICK_MAX_OBJECTS, files - before));
      } else {
        lost++;
      }
      state = (await one(env)).state;
    }
    expect(state).toBe("stored");
    expect(passes).toBeGreaterThanOrEqual(most);
    expect(passes).toBeLessThanOrEqual(most + lost);
    const row = await one(env);
    expect(row).toMatchObject({ state: "stored", copied: files, object_count: files });
    // Every object's copy was answered once, and a lost turn is one copy the interface refused, sent again.
    const copies = standin.log.filter(
      (q) => q.op === "CopyObject" && q.bucket === DERIVATIVES_BUCKET,
    );
    expect(copies.filter((q) => q.status === 200)).toHaveLength(files);
    expect(new Set(copies.filter((q) => q.status === 200).map((q) => q.key)).size).toBe(files);
    expect(copiesMade()).toBe(files + lost);
    // A listing answers at most 1,000 keys a page.
    let under = 0;
    let cursor: string | undefined;
    do {
      const page = await derivatives.list({ prefix: `d/${row.key}/`, cursor });
      under += page.objects.length;
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    expect(under).toBe(1501);
  }, 240_000);
});

// --- Card C2b: a later run stores again a key whose row failed or expired ----------------------------------------------

describe("a key whose canary row failed or expired is stored again by a later run (card C2b, ADR 0148 decision 10)", () => {
  const skipOf = (env: Bindings, stampId: number) =>
    env.DB.prepare(
      "SELECT derivative_skip AS word, derivative_held_by AS held_by FROM compute_pipeline_stamps WHERE id = ?1 AND derivative_skip IS NOT NULL",
    )
      .bind(stampId)
      .first<{ word: string; held_by: number | null }>();
  const unpublish = (id: string) =>
    sql(envOf(), "UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1", id);
  const publish = (id: string) =>
    sql(envOf(), "UPDATE datasets SET visibility = 'public' WHERE dataset_id = ?1", id);

  test("a failed row is started again by a later stamp of its key: copied whole, stored, and its old stamp reads it (MUTATION: drop the restore batch)", async () => {
    const env = envOf();
    const first = await zarrJob();
    lossy.truncate = (k) => k.endsWith("sub-01_qc.json");
    await syncAll(env);
    const failed = await one(env);
    expect(failed).toMatchObject({ state: "failed", failure: "copy_mismatch" });
    lossy.truncate = () => false;
    await settle(env, failed.key);
    await syncAll(env);
    expect((await one(env)).copied).toBe(0);

    const second = await zarrJob({ id: first.id, rerun: true });
    expect(await keyOfStamp(env, second.stampId)).toBe(failed.key);
    const r = await syncAll(env);
    expect(r).toMatchObject({ restored: 1, created: 0, duplicate: 0, copied: 5, stored: 1 });
    const row = await one(env);
    expect(row).toMatchObject({
      key: failed.key,
      state: "stored",
      retention: "canary",
      failure: null,
      attempts: 0,
      ended_at: null,
      superseded_at: null,
      copied: 5,
      object_count: 5,
      stamp_id: second.stampId,
      job_id: second.jobId,
    });
    expect(row.stored_at).not.toBeNull();
    expect(row.expires_at).not.toBeNull();
    expect(await keysUnder(row.key)).toHaveLength(6);
    const description = JSON.parse(
      (await (await derivatives.get(`d/${row.key}/derivative.json`))?.text()) as string,
    );
    expect(description.GeneratedBy.job_id).toBe(second.jobId);
    // The stamp that held the key before reads the derivative that holds it now, and is never examined again.
    expect(await skipOf(env, first.stampId)).toEqual({
      word: "duplicate_key",
      held_by: second.stampId,
    });
    expect(await syncAll(env)).toMatchObject({ examined: 0, restored: 0, copied: 0 });
  });

  test("an expired canary row is not read for again until its old objects are gone, then is started again, and earlier duplicates follow it (MUTATION: drop the repoint of the earlier duplicates)", async () => {
    const env = envOf();
    const first = await zarrJob();
    await syncAll(env);
    const stored = await one(env);
    // A duplicate while the row is stored: held by the first stamp.
    const dup = await zarrJob({ id: first.id, rerun: true });
    expect(await syncAll(env)).toMatchObject({ duplicate: 1 });
    expect((await skipOf(env, dup.stampId))?.held_by).toBe(first.stampId);
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      stored.key,
    );
    expect(await syncAll(env)).toMatchObject({ expired: 1, deleted: 6 });

    // Its objects are deleted but a day has not passed: a later stamp is not examined, and not skipped.
    const later = await zarrJob({ id: first.id, rerun: true });
    expect(await syncAll(env)).toMatchObject({ examined: 0, restored: 0, later: 0, duplicate: 0 });
    expect(await skipOf(env, later.stampId)).toBeNull();
    expect(await one(env)).toMatchObject({ state: "expired", stamp_id: first.stampId });

    // A day on, the cleanup sets the count to 0 and the same pass starts the row again.
    await settle(env, stored.key);
    const r = await syncAll(env);
    expect(r).toMatchObject({ restored: 1, copied: 5, stored: 1 });
    expect(await one(env)).toMatchObject({
      key: stored.key,
      state: "stored",
      retention: "canary",
      stamp_id: later.stampId,
    });
    expect(await skipOf(env, first.stampId)).toEqual({
      word: "duplicate_key",
      held_by: later.stampId,
    });
    expect((await skipOf(env, dup.stampId))?.held_by).toBe(later.stampId);
  });

  test("a stamp held back by a cleanup that has taken more than three days is said by the daily pass, and the tick says nothing (MUTATION: drop the warning)", async () => {
    const env = envOf();
    const first = await zarrJob();
    await syncAll(env);
    const row = await one(env);
    // The row ended four days ago and its objects are still counted: its deletes keep failing.
    await sql(
      env,
      "UPDATE compute_derivatives SET state = 'expired', copied = object_count, ended_at = datetime('now', '-4 days') WHERE key = ?1",
      row.key,
    );
    await zarrJob({ id: first.id, rerun: true });
    // The deletes fail: the listing of the derivatives bucket throws for this pass.
    const failing = envOf({
      COMPUTE_DERIVATIVES: {
        ...derivatives,
        list: async () => {
          throw new Error("refused");
        },
        head: (k: string) => derivatives.head(k),
        get: (k: string) => derivatives.get(k),
        put: (k: string, v: never, o?: never) => derivatives.put(k, v, o),
        delete: (k: string | string[]) => derivatives.delete(k),
      } as unknown as R2Bucket,
    });
    const tick = await logged(async () => {
      await runComputeDerivativesTickCron({
        ...failing,
        ...NO_PUBLIC_STORE,
        ENVIRONMENT: "production",
        COMPUTE_DERIVATIVES_CRON: "1",
      } as Bindings);
    });
    expect(tick.some((l) => l.includes("restore_waiting"))).toBe(false);
    const daily = await logged(async () => {
      await syncDerivatives(failing);
    });
    expect(daily).toContain("[compute-derivatives] restore_waiting stamps=1 oldest_days=4");
    // The daily cron says it with its keying switch off too: retention, and its warning, stay automatic.
    const dailyOff = await logged(async () => {
      await runComputeDerivativesCron({
        ...failing,
        ...NO_PUBLIC_STORE,
        ENVIRONMENT: "production",
      } as Bindings);
    });
    expect(dailyOff).toContain("[compute-derivatives] restore_waiting stamps=1 oldest_days=4");
  });

  test("stamps waiting on a cleanup do not fill the tick's window: a stamp behind them is keyed (MUTATION: drop the waiting term of the scan)", async () => {
    const env = envOf();
    const first = await zarrJob();
    await syncAll(env);
    const row = await one(env);
    await sql(
      env,
      "UPDATE compute_derivatives SET state = 'expired', copied = object_count, ended_at = datetime('now') WHERE key = ?1",
      row.key,
    );
    // Two later stamps of the same key wait for its cleanup; a stamp of another dataset comes after them.
    await zarrJob({ id: first.id, rerun: true });
    await sql(env, "UPDATE compute_derivatives SET copied = object_count WHERE key = ?1", row.key);
    await zarrJob({ id: first.id, rerun: true });
    const other = await zarrJob();
    const r = await runComputeDerivativesTickCron(
      envOf({ ENVIRONMENT: "production", COMPUTE_DERIVATIVES_CRON: "1" }),
    );
    expect(r).toMatchObject({ examined: 1, created: 1, later: 0, restored: 0 });
    expect((await one(env, `stamp_id = ${other.stampId}`)).state).toBe("stored");
  });

  test("a restore is refused for a dataset that is no longer eligible, and happens once it is public again (MUTATION: drop the eligibility term of the restore)", async () => {
    const env = envOf();
    const first = await zarrJob();
    lossy.truncate = (k) => k.endsWith("sub-01_qc.json");
    await syncAll(env);
    lossy.truncate = () => false;
    const failed = await one(env);
    await settle(env, failed.key);
    await syncAll(env);
    const second = await zarrJob({ id: first.id, rerun: true });
    await unpublish(first.id);
    // The statement itself refuses it, whatever reads it.
    const restore = await env.DB.prepare(RESTORE_KEY_SQL)
      .bind(
        failed.key,
        second.jobId,
        second.stampId,
        failed.image_digest,
        5,
        1,
        null,
        null,
        null,
        first.stampId,
        0,
      )
      .run();
    expect(restore.meta.changes).toBe(0);
    expect(await syncAll(env)).toMatchObject({ examined: 0, restored: 0 });
    expect(await one(env)).toMatchObject({ state: "failed", stamp_id: first.stampId });
    await publish(first.id);
    expect(await syncAll(env)).toMatchObject({ restored: 1, stored: 1 });
  });

  test("an expired catalog row keeps its key held, and a stored row is never started again (MUTATION: drop the canary term of the JavaScript check)", async () => {
    const env = envOf();
    const first = await zarrJob();
    await syncAll(env);
    const row = await relocated((await one(env)).key);
    expect((await retention(row.key, "admin", "catalog")).status).toBe(200);
    await sql(
      env,
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      row.key,
    );
    await syncAll(env);
    await settle(env, row.key);
    await syncAll(env);
    expect(await one(env)).toMatchObject({ state: "expired", retention: "catalog", copied: 0 });
    const second = await zarrJob({ id: first.id, rerun: true });
    expect(await syncAll(env)).toMatchObject({ restored: 0, duplicate: 1, copied: 0 });
    expect(await one(env)).toMatchObject({
      state: "expired",
      retention: "catalog",
      stamp_id: first.stampId,
    });
    expect((await skipOf(env, second.stampId))?.held_by).toBe(first.stampId);
  });

  test("the restore statement takes only a failed or expired canary row with nothing left and no DOI, held by the stamp read (MUTATION: drop the copied, stamp, canary or state term)", async () => {
    const env = envOf();
    const made = await zarrJob();
    await syncAll(env);
    const row = await one(env);
    const restore = (heldBy: number) =>
      env.DB.prepare(RESTORE_KEY_SQL)
        .bind(
          row.key,
          made.jobId,
          999_999,
          row.image_digest,
          5,
          row.bytes,
          null,
          null,
          null,
          heldBy,
          0,
        )
        .run();
    const set = (text: string) =>
      sql(env, `UPDATE compute_derivatives SET ${text} WHERE key = ?1`, row.key);
    // Stored: never.
    expect((await restore(made.stampId)).meta.changes).toBe(0);
    // Expired with objects that may still stand: not yet.
    await set("state = 'expired', ended_at = datetime('now')");
    expect((await restore(made.stampId)).meta.changes).toBe(0);
    await set("copied = 0");
    // Held by another stamp than the one read: another call took it.
    expect((await restore(made.stampId + 1)).meta.changes).toBe(0);
    // Catalog: never.
    await set("retention = 'catalog'");
    expect((await restore(made.stampId)).meta.changes).toBe(0);
    // A row with a DOI (only a published one may hold one): never.
    await set("retention = 'published', doi = '10.82901/x'");
    expect((await restore(made.stampId)).meta.changes).toBe(0);
    expect(await one(env)).toMatchObject({
      retention: "published",
      doi: "10.82901/x",
      state: "expired",
    });
  });

  test("an expired canary row with nothing left is taken by the restore statement, and only then", async () => {
    const env = envOf();
    const made = await zarrJob();
    await syncAll(env);
    const row = await one(env);
    await sql(
      env,
      "UPDATE compute_derivatives SET state = 'copying', expires_at = NULL, stored_at = NULL, copied = 0 WHERE key = ?1",
      row.key,
    );
    const restore = () =>
      env.DB.prepare(RESTORE_KEY_SQL)
        .bind(
          row.key,
          made.jobId,
          999_999,
          row.image_digest,
          5,
          row.bytes,
          null,
          null,
          null,
          made.stampId,
          0,
        )
        .run();
    // Copying: never.
    expect((await restore()).meta.changes).toBe(0);
    await sql(
      env,
      "UPDATE compute_derivatives SET state = 'expired', ended_at = datetime('now') WHERE key = ?1",
      row.key,
    );
    expect((await restore()).meta.changes).toBe(1);
    expect(await one(env)).toMatchObject({
      state: "copying",
      copied: 0,
      stamp_id: 999_999,
      ended_at: null,
    });
  });
});

// --- ADR 0148: the parent a derivative names -----------------------------------------------------------------------------

describe("the parent a derivative names (ADR 0148 decisions 5 and 11)", () => {
  /**
   * Stored rows whose stamps name each one's predecessor as its parent: [grandparent, parent, child]. Each is
   * relocated into its folder (card D3), as a row must be before it is promoted, unless `legacy` keeps them all
   * under `d/{key}/`.
   */
  async function chain(length: number, legacy = false): Promise<Der[]> {
    const env = envOf();
    const rows: Der[] = [];
    for (let i = 0; i < length; i++) {
      const made = await zarrJob();
      if (i > 0) {
        await sql(
          env,
          "UPDATE compute_pipeline_stamps SET parent_key = ?1 WHERE id = ?2",
          (rows[i - 1] as Der).key,
          made.stampId,
        );
      }
      await syncAll(env);
      const row = await one(env, `stamp_id = ${made.stampId}`);
      rows.push(legacy ? row : await relocated(row.key));
    }
    return rows;
  }
  const rowOf = (key: string) => one(envOf(), `key = '${key}'`);

  test("a row takes its parent's key from its stamp, and a stamp with none gives none", async () => {
    const [parent, child] = await chain(2);
    expect((parent as Der).parent_key).toBeNull();
    expect((child as Der).parent_key).toBe((parent as Der).key);
  });

  test("promoting a child to catalog raises its canary parent to catalog with no date, audited, in the same act (MUTATION: drop the ancestors' statements)", async () => {
    const [parent, child] = (await chain(2)) as [Der, Der];
    const r = await retention(child.key, "admin", "catalog");
    expect(r.status).toBe(200);
    expect(r.body.parents).toEqual([parent.key]);
    expect(await rowOf(child.key)).toMatchObject({ retention: "catalog", expires_at: null });
    expect(await rowOf(parent.key)).toMatchObject({ retention: "catalog", expires_at: null });
    const audited = (
      await envOf()
        .DB.prepare(
          "SELECT resource_id, details FROM audit_log WHERE action = 'compute.derivative.promoted' ORDER BY id",
        )
        .all<{ resource_id: string; details: string }>()
    ).results;
    expect(audited.map((a) => a.resource_id)).toEqual([parent.key, child.key]);
    expect(JSON.parse((audited[0] as { details: string }).details)).toEqual({
      from: "canary",
      to: "catalog",
      with_child: child.key,
    });
  });

  test("a chain of two is raised whole: the grandparent too", async () => {
    const [grand, parent, child] = (await chain(3)) as [Der, Der, Der];
    const r = await retention(child.key, "admin", "catalog");
    expect(r.body.parents).toEqual([parent.key, grand.key]);
    for (const key of [grand.key, parent.key, child.key]) {
      expect(await rowOf(key)).toMatchObject({ retention: "catalog", expires_at: null });
    }
    // Published by the owner: every ancestor is raised to published too.
    const p = await retention(child.key, "owner", "published");
    expect(p.status).toBe(200);
    for (const key of [grand.key, parent.key, child.key]) {
      expect((await rowOf(key)).retention).toBe("published");
    }
  });

  test("a parent already at a higher class stays there, and is not written", async () => {
    const [parent, child] = (await chain(2)) as [Der, Der];
    expect((await retention(parent.key, "admin", "catalog")).status).toBe(200);
    expect((await retention(parent.key, "owner", "published")).status).toBe(200);
    const r = await retention(child.key, "admin", "catalog");
    expect(r.status).toBe(200);
    expect(r.body.parents).toEqual([]);
    expect(await rowOf(parent.key)).toMatchObject({ retention: "published", expires_at: null });
  });

  test("a superseded catalog parent loses its date when its child is raised: it is kept as long as the child", async () => {
    const [parent, child] = (await chain(2)) as [Der, Der];
    expect((await retention(parent.key, "admin", "catalog")).status).toBe(200);
    await sql(
      envOf(),
      "UPDATE compute_derivatives SET superseded_at = datetime('now'), expires_at = datetime('now', '+30 days') WHERE key = ?1",
      parent.key,
    );
    const r = await retention(child.key, "admin", "catalog");
    expect(r.body.parents).toEqual([parent.key]);
    expect(await rowOf(parent.key)).toMatchObject({ retention: "catalog", expires_at: null });
  });

  for (const [label, change, reason] of [
    ["missing", "DELETE FROM compute_derivatives WHERE key = ?1", "parent_missing"],
    [
      "expired",
      "UPDATE compute_derivatives SET state = 'expired', ended_at = datetime('now') WHERE key = ?1",
      "parent_expired",
    ],
    [
      "past its date",
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      "parent_expired",
    ],
    [
      "failed",
      "UPDATE compute_derivatives SET state = 'failed', failure = 'copy_failed', stored_at = NULL, expires_at = NULL WHERE key = ?1",
      "parent_not_stored",
    ],
  ] as const) {
    test(`a parent that is ${label} refuses the child's promotion with ${reason}, and nothing is raised (MUTATION: promote the child alone)`, async () => {
      const [parent, child] = (await chain(2)) as [Der, Der];
      await sql(envOf(), change, parent.key);
      const r = await retention(child.key, "admin", "catalog");
      expect(r).toMatchObject({
        status: 409,
        body: { code: "parent_not_promotable", reason, parent_key: parent.key },
      });
      expect(await rowOf(child.key)).toMatchObject({ retention: "canary" });
    });
  }

  /** A batch that runs `first` before the statements it was handed: the world moving after the reads. */
  const racingEnv = (first: () => Promise<unknown>): Bindings => {
    const env = envOf();
    const realBatch = env.DB.batch.bind(env.DB);
    return {
      ...env,
      DB: {
        prepare: env.DB.prepare.bind(env.DB),
        batch: async (stmts: D1PreparedStatement[]) => {
          await first();
          return realBatch(stmts);
        },
      } as unknown as D1Database,
    } as Bindings;
  };
  const promotionAudits = async () =>
    (
      await envOf()
        .DB.prepare(
          "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'compute.derivative.promoted'",
        )
        .first<{ n: number }>()
    )?.n;

  test("a child past its date is refused and nothing is written, its parent included (held by the read and again by the batch's condition)", async () => {
    const [parent, child] = (await chain(2)) as [Der, Der];
    await sql(
      envOf(),
      "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
      child.key,
    );
    const r = await retention(child.key, "admin", "catalog");
    expect(r).toMatchObject({ status: 409, body: { code: "not_promotable" } });
    expect(await rowOf(parent.key)).toMatchObject({
      retention: "canary",
      expires_at: parent.expires_at,
    });
    expect(await promotionAudits()).toBe(0);
  });

  test("a child of a dataset no longer eligible is refused and nothing is written, its parent included (held by the read and again by the batch's condition)", async () => {
    const [parent, child] = (await chain(2)) as [Der, Der];
    await sql(
      envOf(),
      "UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1",
      child.dataset_id,
    );
    const r = await retention(child.key, "admin", "catalog");
    expect(r).toMatchObject({ status: 409, body: { code: "not_promotable" } });
    expect(await rowOf(parent.key)).toMatchObject({
      retention: "canary",
      expires_at: parent.expires_at,
    });
    expect(await promotionAudits()).toBe(0);
  });

  test("in a chain of three, a grandparent that expires between the reads and the batch leaves every row as it was and no audit (MUTATION: drop the promotion's condition from the ancestors' statements)", async () => {
    const [grand, parent, child] = (await chain(3)) as [Der, Der, Der];
    const env = racingEnv(() =>
      sql(
        envOf(),
        "UPDATE compute_derivatives SET state = 'expired', ended_at = datetime('now') WHERE key = ?1",
        grand.key,
      ),
    );
    const r = await promoteDerivative(env, {
      key: child.key,
      to: "catalog",
      userId: 1,
      role: "admin",
    });
    expect(r).toEqual({ ok: false, code: "not_promotable" });
    expect(await rowOf(parent.key)).toMatchObject({
      retention: "canary",
      expires_at: parent.expires_at,
    });
    expect(await rowOf(child.key)).toMatchObject({
      retention: "canary",
      expires_at: child.expires_at,
    });
    expect(await rowOf(grand.key)).toMatchObject({ retention: "canary", state: "expired" });
    expect(await promotionAudits()).toBe(0);
  });

  test("a child that moves between the reads and the batch leaves its parents as they were (MUTATION: drop the child's term from the ancestors' statements)", async () => {
    const [parent, child] = (await chain(2)) as [Der, Der];
    const env = racingEnv(() =>
      sql(
        envOf(),
        "UPDATE compute_derivatives SET expires_at = datetime('now', '-1 days') WHERE key = ?1",
        child.key,
      ),
    );
    const r = await promoteDerivative(env, {
      key: child.key,
      to: "catalog",
      userId: 1,
      role: "admin",
    });
    expect(r).toEqual({ ok: false, code: "not_promotable" });
    expect(await rowOf(parent.key)).toMatchObject({
      retention: "canary",
      expires_at: parent.expires_at,
    });
    expect(await promotionAudits()).toBe(0);
  });

  test("a parent that moves between the read and the batch leaves the child unpromoted (MUTATION: drop the child's ancestor guard)", async () => {
    const [parent, child] = (await chain(2)) as [Der, Der];
    // The parent's dataset is made private by the batch itself: its first statement, the parent's raise,
    // then finds the parent ineligible, which is what a change between the read and the batch is.
    const env = envOf();
    const realBatch = env.DB.batch.bind(env.DB);
    const racing = {
      ...env,
      DB: {
        prepare: env.DB.prepare.bind(env.DB),
        batch: async (stmts: D1PreparedStatement[]) => {
          await sql(
            env,
            "UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1",
            parent.dataset_id,
          );
          return realBatch(stmts);
        },
      } as unknown as D1Database,
    } as Bindings;
    const r = await promoteDerivative(racing, {
      key: child.key,
      to: "catalog",
      userId: 1,
      role: "admin",
    });
    expect(r).toEqual({ ok: false, code: "not_promotable" });
    expect(await rowOf(child.key)).toMatchObject({ retention: "canary" });
    expect(await rowOf(parent.key)).toMatchObject({ retention: "canary" });
  });

  test("a catalog parent that a kept child names is never dated by a supersede, and is once that child is superseded (MUTATION: drop the kept-parent term)", async () => {
    const env = envOf();
    const [f1, c1] = (await chain(2)) as [Der, Der];
    expect((await retention(c1.key, "admin", "catalog")).status).toBe(200);
    expect(await rowOf(f1.key)).toMatchObject({ retention: "catalog", expires_at: null });
    // A newer floor of F1's dataset, promoted on its own: F1 is named by a kept child and keeps no date.
    await newerVersion(f1.dataset_id, "1.1.0");
    const f2Made = await zarrJob({ id: f1.dataset_id });
    await syncAll(env);
    const f2 = await relocated((await one(env, `stamp_id = ${f2Made.stampId}`)).key);
    // A newer child of C1's dataset, made from F2.
    await newerVersion(c1.dataset_id, "1.1.0");
    const c2Made = await zarrJob({ id: c1.dataset_id });
    await sql(
      env,
      "UPDATE compute_pipeline_stamps SET parent_key = ?1 WHERE id = ?2",
      f2.key,
      c2Made.stampId,
    );
    await syncAll(env);
    const c2 = await relocated((await one(env, `stamp_id = ${c2Made.stampId}`)).key);
    expect(c2.parent_key).toBe(f2.key);
    // Promoting C2 raises F2, supersedes C1, and only then F1, which no kept row names any more.
    const r = await retention(c2.key, "admin", "catalog");
    expect(r.status).toBe(200);
    expect(r.body.parents).toEqual([f2.key]);
    expect((await rowOf(c1.key)).superseded_at).not.toBeNull();
    expect((await rowOf(f1.key)).superseded_at).not.toBeNull();
    expect(await rowOf(f2.key)).toMatchObject({
      retention: "catalog",
      superseded_at: null,
      expires_at: null,
    });
  });

  test("a newer catalog row promoted on its own leaves a parent a kept child names undated", async () => {
    const env = envOf();
    const [f1, c1] = (await chain(2)) as [Der, Der];
    expect((await retention(c1.key, "admin", "catalog")).status).toBe(200);
    await newerVersion(f1.dataset_id, "1.1.0");
    const f2Made = await zarrJob({ id: f1.dataset_id });
    await syncAll(env);
    const f2 = await relocated((await one(env, `stamp_id = ${f2Made.stampId}`)).key);
    expect((await retention(f2.key, "admin", "catalog")).status).toBe(200);
    expect(await rowOf(f1.key)).toMatchObject({
      retention: "catalog",
      superseded_at: null,
      expires_at: null,
    });
  });

  test("a row under d/{key}/ is never promoted: refused legacy_location, and the catalog and published statements carry the condition (card D3; MUTATION: drop NOT_LEGACY_SQL from promoteCatalogSql or promotePublishedSql)", async () => {
    const env = envOf();
    const [only] = (await chain(1, true)) as [Der];
    expect(only.location).toBe(`d/${only.key}/`);
    const refused = await retention(only.key, "admin", "catalog");
    expect(refused).toMatchObject({ status: 409, body: { code: "legacy_location" } });
    expect(await rowOf(only.key)).toMatchObject({
      retention: "canary",
      location: `d/${only.key}/`,
    });
    // The statements alone refuse it too, whatever a caller read before: the row is not changed.
    await sql(env, PROMOTE_CATALOG_SQL, only.key);
    expect((await rowOf(only.key)).retention).toBe("canary");
    await sql(env, "UPDATE compute_derivatives SET retention = 'catalog' WHERE key = ?1", only.key);
    await sql(env, PROMOTE_PUBLISHED_SQL, only.key);
    expect((await rowOf(only.key)).retention).toBe("catalog");
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'compute.derivative.promoted'",
      ).first<{ n: number }>(),
    ).toEqual({ n: 0 });
    // Relocated, the same row is raised.
    await relocated(only.key);
    expect((await retention(only.key, "owner", "published")).status).toBe(200);
  });

  test("each legacy term of an ancestor's raise refuses on its own, replayed at statement level (card D3; MUTATION: drop NOT_LEGACY_SQL from raiseAncestorSql, or from the child or the ancestor term of promotionHoldsSql)", async () => {
    const env = envOf();
    const [parent, child] = (await chain(2)) as [Der, Der];
    const [other] = (await chain(1)) as [Der];
    const raise = raiseAncestorSql(1, "catalog", pipelineEligibleSql(env));
    const toLegacy = (key: string) =>
      sql(env, "UPDATE compute_derivatives SET location = 'd/' || key || '/' WHERE key = ?1", key);
    const toFolder = (key: string) =>
      sql(env, "UPDATE compute_derivatives SET location = NULL WHERE key = ?1", key);
    // The raised row itself under d/{key}/, every other row in its folder: only the raise's own term refuses it.
    await toLegacy(parent.key);
    await sql(env, raise, parent.key, child.key, other.key);
    expect((await rowOf(parent.key)).retention).toBe("canary");
    // An ancestor the promotion names under d/{key}/, the raised row in its folder: only the holds' ancestor term.
    await sql(env, raise, other.key, child.key, parent.key);
    expect((await rowOf(other.key)).retention).toBe("canary");
    await toFolder(parent.key);
    // The child under d/{key}/: only the holds' child term.
    await toLegacy(child.key);
    await sql(env, raise, parent.key, child.key, parent.key);
    expect((await rowOf(parent.key)).retention).toBe("canary");
    await toFolder(child.key);
    // Every row in its folder: the same statement raises.
    await sql(env, raise, parent.key, child.key, parent.key);
    expect((await rowOf(parent.key)).retention).toBe("catalog");
  });

  test("a parent still under d/{key}/ refuses its relocated child with parent_legacy_location, and nothing is raised (MUTATION: drop the ancestor's check)", async () => {
    const [parent, child] = (await chain(2, true)) as [Der, Der];
    await relocated(child.key);
    const r = await retention(child.key, "admin", "catalog");
    expect(r).toMatchObject({
      status: 409,
      body: {
        code: "parent_not_promotable",
        reason: "parent_legacy_location",
        parent_key: parent.key,
      },
    });
    expect((await rowOf(child.key)).retention).toBe("canary");
    expect((await rowOf(parent.key)).retention).toBe("canary");
    await relocated(parent.key);
    expect((await retention(child.key, "admin", "catalog")).body.parents).toEqual([parent.key]);
  });

  test("a row with no parent is promoted as before, naming none", async () => {
    const [only] = (await chain(1)) as [Der];
    const r = await promoteDerivative(envOf(), {
      key: only.key,
      to: "catalog",
      userId: 1,
      role: "admin",
    });
    expect(r).toMatchObject({ ok: true, parents: [], row: { retention: "catalog" } });
  });
});
