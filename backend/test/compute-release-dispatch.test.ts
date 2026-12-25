/** CI TIER: unit-pure. Local migrated SQLite, Miniflare buckets and loopback stand-ins. */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { NOTHING_TO_PROCESS_WORD, RECIPE_TRAITS } from "../../shared/compute-recipes";
import {
  ComputePipelineCoverageResponseSchema,
  ComputePipelineRunDetailResponseSchema,
} from "../../shared/contract/compute-admin";
import { resultsLauncherKey, resultsOutputKey } from "../../shared/contract/compute-launch";
import { PROGRESS_FORMAT, type Progress } from "../../shared/contract/compute-progress";
import { DERIVATIVE_HOST_PROXY_MOUNT } from "../../shared/contract/derivative-host";
import { inputDigestV2 } from "../../shared/contract/derivatives";
import vectors from "../../shared/contract/pipeline-manifest-vectors.v1.json";
import {
  FIRST_PARTY_IMAGE_REPOSITORY,
  type PipelineReleaseObject,
  PipelineReleaseObjectSchema,
  parseManifestV0,
  releaseObjectKey,
} from "../../shared/contract/pipeline-release";
import { createDerivativesHostRoutes } from "../src/routes/derivatives-host";
import { syncDerivatives } from "../src/services/compute-derivatives";
import {
  dispatchEligible,
  dispatchPipelineJob,
  pipelineCandidatesSql,
  pipelineDryRun,
  syncPipelineStamps,
} from "../src/services/compute-pipeline";
import {
  ENDS_THE_RUN,
  runComputePipelineDispatchCron,
} from "../src/services/compute-pipeline-dispatch";
import { pipelineCoverage, pipelineGrid } from "../src/services/compute-pipeline-grid";
import { RECONCILE_RUNS_PER_CALL, stampForJob } from "../src/services/compute-pipeline-progress";
import { getPolicy, putPolicy } from "../src/services/compute-policy";
import { recordKey, sha256Hex } from "../src/services/compute-records";
import {
  claimRunnerJobs,
  heartbeatRunnerJob,
  sweepRunnerLeases,
} from "../src/services/compute-runner-queue";
import {
  exchangeRunnerSecret,
  registerRunner,
  resolveRunnerAccess,
} from "../src/services/compute-runners";
import type { Bindings } from "../src/types/bindings";
import { COMPUTE_KEYS, makeComputeApp, seedComputeUsers } from "./helpers/compute-app";
import { COMPUTE_RESET_BUDGET_MS, HARNESS_BUCKETS } from "./helpers/compute-harness";
import {
  type LifecycleFixture,
  jobTokenSeenByTapis,
  reread,
  startLifecycleFixture,
} from "./helpers/compute-lifecycle-fixture";
import {
  fixtureRecipe,
  floorOutputs,
  fundPipelines,
  recipeRecord,
  seedEegDataset,
  seedPipelinesAccount,
} from "./helpers/compute-pipeline-fixture";
import { makeRoutesApp } from "./helpers/compute-routes-app";
import { type ComputeS3Standin, startComputeS3Standin } from "./helpers/compute-s3-standin";
import { wrapD1 } from "./helpers/d1";
import {
  type GithubCompareStandin,
  startGithubCompareStandin,
} from "./helpers/github-compare-standin";
import { logged } from "./helpers/logs";
import { MiniflareKeeper, startMiniflare } from "./helpers/miniflare-lifecycle";
import { CUDA_DIGEST, CUDA_REF } from "./helpers/recipe-version-fixture";
import { sizedServingIndex } from "./helpers/serving-index-fixture";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const D2 = `sha256:${"a".repeat(64)}`;
const D3 = `sha256:${"b".repeat(64)}`;
const D1 = `sha256:${"c".repeat(64)}`;
const FLOOR = "nemar-floor";
const floor = fixtureRecipe(FLOOR);
if (!floor) throw new Error("missing compiled floor recipe");
const DERIVATIVES_BUCKET = "release-dispatch-derivatives";
const PUBLIC_BUCKET = "release-dispatch-public";
const handle = makeComputeApp();
const cron = (settings: Bindings) =>
  runComputePipelineDispatchCron({
    ...settings,
    ENVIRONMENT: "production",
    COMPUTE_PIPELINES_DISPATCH_ENABLED: "1",
  });
const seams = globalThis as {
  NEMAR_GITHUB_API_URL?: string;
  NEMAR_ZARR_INDEX_BASE?: string;
  NEMAR_COMPUTE_S3_URL?: string;
};
const previous = { github: seams.NEMAR_GITHUB_API_URL, index: seams.NEMAR_ZARR_INDEX_BASE };
let fx: LifecycleFixture;
let github: GithubCompareStandin;
let ids: Awaited<ReturnType<typeof seedComputeUsers>>;
let env: Bindings;

beforeAll(async () => {
  fx = await startLifecycleFixture();
  github = startGithubCompareStandin();
  seams.NEMAR_GITHUB_API_URL = github.url;
  seams.NEMAR_ZARR_INDEX_BASE = github.indexBase;
}, 120_000);

beforeEach(async () => {
  github.reset();
  await fx.reset();
  ids = await seedComputeUsers(fx.harness.db);
  env = fx.env({
    ENVIRONMENT: "development",
    COMPUTE_RUNNERS_ENABLED: "1",
    COMPUTE_RUNTIME_IMAGE: CUDA_REF,
  });
  await seedPipelinesAccount(env);
}, COMPUTE_RESET_BUDGET_MS);

afterAll(async () => {
  github?.stop();
  seams.NEMAR_GITHUB_API_URL = previous.github;
  seams.NEMAR_ZARR_INDEX_BASE = previous.index;
  await fx?.dispose();
}, 30_000);

let seq = 0;
async function dataset() {
  const id = `nm${String(41_000 + ++seq).padStart(6, "0")}`;
  await seedEegDataset(env, id);
  github.tag(id, "v1.0.0", COMMIT);
  github.index(id, sizedServingIndex(COMMIT));
  await sql(
    "UPDATE datasets SET zarr_source_commit = ?1, zarr_status = 'ready', zarr_store_count = 3 WHERE dataset_id = ?2",
    COMMIT,
    id,
  );
  return id;
}

const sql = (query: string, ...values: unknown[]) =>
  env.DB.prepare(query)
    .bind(...values)
    .run();
const row = <T>(query: string, ...values: unknown[]) =>
  env.DB.prepare(query)
    .bind(...values)
    .first<T>();
const job = (id: string) =>
  row<{
    image_digest: string;
    state: string;
    records_written_at: string | null;
    ended_at: string | null;
  }>(
    "SELECT image_digest, state, records_written_at, ended_at FROM compute_jobs WHERE id = ?1",
    id,
  );
const stamp = (id: number) =>
  row<{
    recipe: string;
    recipe_version: string;
    engine: string;
    input: string;
    state: string;
    refusal_code: string | null;
  }>(
    "SELECT recipe, recipe_version, engine, input, state, refusal_code FROM compute_pipeline_stamps WHERE id = ?1",
    id,
  );
const holds = () =>
  env.DB.prepare("SELECT job_id FROM compute_pipeline_stamps WHERE refusal_code = 'tuple_mismatch'")
    .all<{ job_id: string }>()
    .then(({ results }) => results);
const imageRef = (digest: string) => `${FIRST_PARTY_IMAGE_REPOSITORY}@${digest}`;
const spec = (id: string) =>
  fx.harness.records.get(recordKey(id, "spec.json")).then((object) => object?.json());

async function post(path: string, body: object, settings = env, who: "admin" | "owner" = "admin") {
  const response = await handle(
    new Request(`http://api.test/admin/compute/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${COMPUTE_KEYS[who]}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    settings,
  );
  return { status: response.status, body: await response.json() };
}

async function get(path: string) {
  const response = await handle(
    new Request(`http://api.test/admin/compute/${path}`, {
      headers: { Authorization: `Bearer ${COMPUTE_KEYS.admin}` },
    }),
    env,
  );
  return { status: response.status, body: await response.json() };
}

const print = (name: string) =>
  Bun.file(
    new URL(`../../test/fixtures/pipeline-release/${name}.print.txt`, import.meta.url),
  ).text();

async function admit(digest: string, manifest?: string) {
  const result = await post(
    "releases",
    {
      image: imageRef(digest),
      manifest: manifest ?? (await print("engine-unseen")),
      release: "0.1.12-test",
      apply: true,
    },
    env,
    "owner",
  );
  expect(result.status).toBe(200);
  return PipelineReleaseObjectSchema.parse(result.body.object);
}

async function pointer(action: "promote" | "rollback" | "clear", digest?: string) {
  const result = await post(
    `releases/${action}`,
    { cuda: digest, apply: true, ...(action === "promote" ? { accept: true } : {}) },
    env,
    "owner",
  );
  expect(result).toMatchObject({ status: 200 });
}

async function installPointer(object: PipelineReleaseObject, hash = object.manifest_sha256) {
  // The public promotion gate prevents incomplete manifests. Exercise the reader with a policy
  // version as it could be left by an older writer or by a different manifest format.
  const { policy, version } = await getPolicy(env.DB);
  const result = await putPolicy(
    env.DB,
    ids.owner,
    {
      ...policy,
      pipelines: {
        ...policy.pipelines,
        release: {
          provider: "nemar",
          release: object.release,
          images: { cuda: { digest: object.image.digest, manifest_sha256: hash } },
        },
      },
    },
    undefined,
    "policy",
    { releaseChange: true, expectedVersion: version },
  );
  expect(result.ok).toBe(true);
}

function offered(object: PipelineReleaseObject) {
  const parsed = parseManifestV0(object.manifest_text);
  if (!parsed.ok) throw new Error("invalid fixture print");
  const entry = parsed.manifest.recipes[FLOOR];
  if (!entry) throw new Error("fixture lacks floor recipe");
  return entry;
}

async function dispatch(id: string, settings = env, executor: "runner" | "tapis" = "runner") {
  return dispatchPipelineJob(settings, {
    datasetId: id,
    recipe: FLOOR,
    executor,
    actor: { kind: "admin", userId: ids.admin },
  });
}

async function run(id: string, executor: "runner" | "tapis" = "runner") {
  const result = await dispatch(id, env, executor);
  if (!result.ok) throw new Error(`dispatch refused ${result.code}`);
  return result;
}

async function finish(
  jobId: string,
  datasetId: string,
  tuple: { version: string; engine: string },
) {
  const [pkg, version] = tuple.engine.split("@", 2);
  const rows = [
    {
      path: "sub-01/eeg/sub-01_eeg.edf",
      group: "eeg",
      content_sha256: "ab".repeat(32),
      locations: "cd".repeat(32),
    },
  ];
  const text = recipeRecord({
    recipe: { id: FLOOR, version: tuple.version },
    engine: { package: pkg, version },
    dataset: { id: datasetId, version: "v1.0.0", source_commit: COMMIT },
    reader: "eegprep-lean@0.3.1+89abcdef0123456789abcdef0123456789abcdef",
    input: {
      kind: "zarr",
      zarr_engine_version: "0.4.2",
      input_digest: await inputDigestV2(rows),
      stores: rows.map(({ path }) => path),
      stores_content: rows,
      stores_unread: [],
    },
  });
  const manifest = [];
  for (const output of floorOutputs(text)) {
    const bytes = new TextEncoder().encode(output.content);
    await fx.harness.results.put(resultsOutputKey(jobId, output.path), bytes);
    manifest.push({ path: output.path, size: bytes.length, sha256: await sha256Hex(bytes) });
  }
  await fx.harness.results.put(
    resultsLauncherKey(jobId, "manifest.json"),
    JSON.stringify({ job_id: jobId, files: manifest }),
  );
  await sql(
    "UPDATE compute_jobs SET state = 'finished', ended_at = datetime('now') WHERE id = ?1",
    jobId,
  );
}

async function leaveRecordsUnwritten(jobId: string) {
  await fx.harness.records.delete(recordKey(jobId, "spec.json"));
  await sql(
    "UPDATE compute_jobs SET records_written_at = NULL, examined_at = NULL, created_at = datetime('now', '-61 minutes') WHERE id = ?1",
    jobId,
  );
}

test("no pointer claims the compiled tuple and uses the configured image", async () => {
  const id = await dataset();
  const result = await run(id);
  expect(await stamp(result.stampId)).toMatchObject({
    recipe: FLOOR,
    recipe_version: floor.version,
    engine: floor.engine,
    input: "zarr",
  });
  expect(await job(result.jobId)).toMatchObject({ image_digest: CUDA_DIGEST });
  expect(await spec(result.jobId)).toMatchObject({ image: CUDA_REF });
  expect(
    await pipelineDryRun(env, { recipe: FLOOR, datasetId: id, executor: "runner" }),
  ).toMatchObject({ config: { release: "none" } });
});

test("the promoted unseen tuple is claimed and sync accepts its finished record", async () => {
  const id = await dataset();
  const compiled = await run(id);
  await finish(compiled.jobId, id, floor);
  await syncPipelineStamps(env);
  const release = await admit(D2);
  await pointer("promote", D2);
  const actual = offered(release);
  expect(actual.version).not.toBe(floor.version);
  expect(actual.engine).not.toBe(floor.engine);
  expect(
    await pipelineDryRun(
      { ...env, COMPUTE_RUNTIME_IMAGE: undefined },
      { recipe: FLOOR, datasetId: id, executor: "runner" },
    ),
  ).toMatchObject({
    config: { runtime_image: false, release: "ok" },
    would_dispatch: [{ dataset_id: id, version: "v1.0.0" }],
  });
  const result = await run(id);
  const tuple = {
    recipe: FLOOR,
    recipe_version: actual.version,
    engine: actual.engine,
    input: "zarr",
  };
  expect(await stamp(result.stampId)).toMatchObject({ ...tuple, state: "dispatched" });
  expect(await job(result.jobId)).toMatchObject({ image_digest: D2 });
  expect(await spec(result.jobId)).toMatchObject({ image: imageRef(D2) });
  await finish(result.jobId, id, actual);
  expect(await syncPipelineStamps(env)).toMatchObject({ succeeded: 1 });
  expect(await stamp(result.stampId)).toMatchObject({ ...tuple, state: "succeeded" });
  expect(await holds()).toEqual([]);
  expect(
    (await pipelineCoverage(env, 1)).recipes.find((recipe) => recipe.recipe === FLOOR),
  ).toMatchObject({ recipe_version: actual.version, covered: 1 });
});

async function promoteWithTerminalExit() {
  const vector = vectors.valid.find(({ name }) => name === "v0.1.12_two_recipes");
  if (!vector) throw new Error("missing version 1 CUDA manifest vector");
  const manifest = JSON.parse(vector.text);
  const entry = manifest.pipelines.find(({ id }: { id: string }) => id === FLOOR);
  entry.terminal_exits = { "5": "nothing_to_process" };
  const admitted = await post("releases", {
    image: imageRef(D2),
    manifest: JSON.stringify(manifest),
    sif_digest: D3,
    apply: true,
  });
  expect(admitted.status).toBe(200);
  const object = PipelineReleaseObjectSchema.parse(admitted.body.object);
  await pointer("promote", D2);
  return object;
}

const endJob = (jobId: string, exit: number, detail = "entry_failed", state = "failed") =>
  sql(
    "UPDATE compute_jobs SET state = ?1, ended_at = datetime('now'), failure_code = ?2, failure_detail = ?3, entry_exit_code = ?4 WHERE id = ?5",
    state,
    state === "failed" ? "runtime_error" : null,
    state === "failed" ? detail : null,
    state === "failed" ? exit : null,
    jobId,
  );

test("sync uses the bound version 1 terminal exits and the unbound compiled exits", async () => {
  await fundPipelines(env);
  const fallback = await run(await dataset());
  await promoteWithTerminalExit();
  const released = await run(await dataset());
  expect(await job(released.jobId)).toMatchObject({ image_digest: D2 });

  await endJob(fallback.jobId, 5);
  await endJob(released.jobId, 5);
  expect(await syncPipelineStamps(env)).toMatchObject({ failed: 2, later: 0 });
  expect(await stamp(fallback.stampId)).toMatchObject({
    state: "failed",
    refusal_code: "runtime_error",
  });
  expect(await stamp(released.stampId)).toMatchObject({
    state: "failed",
    refusal_code: NOTHING_TO_PROCESS_WORD,
  });
});

test.each([
  ["cancelled", "entry_failed", "job_cancelled"],
  ["failed", "image_missing", "image_missing"],
  ["failed", "image_unverified", "image_unverified"],
])(
  "sync classifies a %s job with %s before reading its deleted release",
  async (state, detail, word) => {
    await promoteWithTerminalExit();
    const { jobId, stampId } = await run(await dataset());
    await endJob(jobId, 3, detail, state);
    await fx.harness.records.delete(releaseObjectKey(D2));

    const logs = await logged(async () => {
      expect(await syncPipelineStamps(env)).toMatchObject({ failed: 1, later: 0 });
    });
    expect(await stamp(stampId)).toMatchObject({ state: "failed", refusal_code: word });
    // Progress reconciliation independently attempts one read after the stamp closes.
    expect(
      logs.filter((line) => line === `[pipeline-release] release_absent digest=${D2}`),
    ).toHaveLength(1);
  },
);

test.each(["absent", "tampered", "schema-unreadable"] as const)(
  "sync ends the failed job with its own failure code when the bound release is %s",
  async (fault) => {
    const release = await promoteWithTerminalExit();
    const { jobId, stampId } = await run(await dataset());
    await endJob(jobId, 3);
    if (fault === "absent") await fx.harness.records.delete(releaseObjectKey(D2));
    else if (fault === "tampered") await tamper(release);
    else await fx.harness.records.put(releaseObjectKey(D2), "{}");

    expect(await syncPipelineStamps(env)).toMatchObject({ failed: 1, later: 0 });
    expect(await stamp(stampId)).toMatchObject({ state: "failed", refusal_code: "runtime_error" });
  },
);

test("sync keeps the failed job's stamp open after a retryable release read failure", async () => {
  await promoteWithTerminalExit();
  const { jobId, stampId } = await run(await dataset());
  await endJob(jobId, 5);

  const logs = await logged(async () => {
    expect(await syncPipelineStamps({ ...env, COMPUTE_RECORDS: undefined })).toMatchObject({
      failed: 0,
      later: 1,
    });
  });
  expect(logs).toContainEqual(expect.stringContaining(`sync_later stamp=${stampId}`));
  expect(await stamp(stampId)).toMatchObject({ state: "dispatched", refusal_code: null });
  expect(await syncPipelineStamps(env)).toMatchObject({ failed: 1, later: 0 });
  expect(await stamp(stampId)).toMatchObject({
    state: "failed",
    refusal_code: NOTHING_TO_PROCESS_WORD,
  });
});

test("sync uses the compiled terminal exits when the bound manifest names another recipe version", async () => {
  await promoteWithTerminalExit();
  const { jobId, stampId } = await run(await dataset());
  expect((await stamp(stampId))?.recipe_version).not.toBe(floor.version);
  await sql(
    "UPDATE compute_pipeline_stamps SET recipe_version = ?1 WHERE id = ?2",
    floor.version,
    stampId,
  );
  await endJob(jobId, 3);

  expect(await syncPipelineStamps(env)).toMatchObject({ failed: 1, later: 0 });
  expect(await stamp(stampId)).toMatchObject({
    state: "failed",
    refusal_code: NOTHING_TO_PROCESS_WORD,
  });
});

test("the tuple hold follows its image through promote, rollback and clear", async () => {
  const original = await admit(D2);
  await admit(D3);
  await pointer("promote", D2);
  const id = await dataset();
  const first = await run(id);
  await finish(first.jobId, id, { ...offered(original), engine: floor.engine });
  await syncPipelineStamps(env);
  expect(await holds()).toEqual([{ job_id: first.jobId }]);
  expect(await job(first.jobId)).toMatchObject({ image_digest: D2 });
  expect(await dispatch(await dataset())).toMatchObject({ ok: false, code: "registry_drift" });
  await pointer("promote", D3);
  const moved = await run(await dataset());
  expect(await job(moved.jobId)).toMatchObject({ image_digest: D3 });
  await pointer("rollback");
  expect(await dispatch(await dataset())).toMatchObject({ ok: false, code: "registry_drift" });
  await pointer("clear");
  const cleared = await run(await dataset());
  expect(await stamp(cleared.stampId)).toMatchObject({
    recipe_version: floor.version,
    engine: floor.engine,
  });
  expect(await holds()).toEqual([{ job_id: first.jobId }]);
});

test("replay uses the job's historical digest after another release is promoted", async () => {
  await admit(D2);
  await admit(D3);
  await pointer("promote", D2);
  const { jobId } = await run(await dataset());
  await pointer("promote", D3);
  for (const digest of [D3, D2]) {
    await leaveRecordsUnwritten(jobId);
    expect(
      await sweepRunnerLeases({ ...env, COMPUTE_RUNTIME_IMAGE: imageRef(digest) }),
    ).toMatchObject({ replayed: 1, records_lost: 0 });
    expect(await spec(jobId)).toMatchObject({ image: imageRef(D2) });
  }
});

test("replay also matches the configured docker reference after verifying the bound digest", async () => {
  const configured = { ...env, COMPUTE_RUNTIME_IMAGE: `docker://${imageRef(D2)}` };
  const dispatched = await dispatch(await dataset(), configured);
  if (!dispatched.ok) throw new Error(`dispatch refused ${dispatched.code}`);
  const { jobId } = dispatched;
  expect(await spec(jobId)).toMatchObject({ image: configured.COMPUTE_RUNTIME_IMAGE });
  await admit(D2);
  await pointer("promote", D2);
  await leaveRecordsUnwritten(jobId);
  expect(await sweepRunnerLeases(configured)).toMatchObject({ replayed: 1, records_lost: 0 });
  expect(await spec(jobId)).toMatchObject({ image: configured.COMPUTE_RUNTIME_IMAGE });
});

test.each(["missing", "tampered"] as const)(
  "a matching configured image cannot rescue replay with a %s bound object",
  async (fault) => {
    const release = await admit(D2);
    await pointer("promote", D2);
    const { jobId } = await run(await dataset());
    await leaveRecordsUnwritten(jobId);
    if (fault === "missing") await fx.harness.records.delete(releaseObjectKey(D2));
    else
      await fx.harness.records.put(
        releaseObjectKey(D2),
        JSON.stringify({ ...release, manifest_text: `${release.manifest_text} ` }),
      );
    const before = github.log.length;
    const logs = await logged(async () => {
      expect(
        await sweepRunnerLeases({ ...env, COMPUTE_RUNTIME_IMAGE: imageRef(D2) }),
      ).toMatchObject({ replayed: 0, records_lost: 0 });
    });
    expect(logs).toContain(
      `[pipeline-release] release_${fault === "missing" ? "absent" : "tampered"} digest=${D2}`,
    );
    expect(github.log).toHaveLength(before);
    expect(await spec(jobId)).toBeUndefined();
    expect(await job(jobId)).toMatchObject({ state: "created", records_written_at: null });
  },
);

test("the unbound digest can rebuild only from the matching configured image", async () => {
  const { jobId } = await run(await dataset());
  await leaveRecordsUnwritten(jobId);
  expect(await sweepRunnerLeases(env)).toMatchObject({ replayed: 1 });
  expect(await spec(jobId)).toMatchObject({ image: CUDA_REF });
  await leaveRecordsUnwritten(jobId);
  const before = github.log.length;
  expect(await sweepRunnerLeases({ ...env, COMPUTE_RUNTIME_IMAGE: imageRef(D3) })).toMatchObject({
    replayed: 0,
    records_lost: 1,
  });
  expect(await job(jobId)).toMatchObject({ state: "failed" });
  expect(github.log).toHaveLength(before);
});

test.each([
  ["unset", undefined],
  ["invalid", "runtime:tag"],
] as const)(
  "a stale unbound runner job waits when the configured image is %s",
  async (_label, runtime) => {
    const { jobId } = await run(await dataset());
    await leaveRecordsUnwritten(jobId);
    expect(await sweepRunnerLeases({ ...env, COMPUTE_RUNTIME_IMAGE: runtime })).toMatchObject({
      replayed: 0,
      records_lost: 0,
    });
    expect(await job(jobId)).toMatchObject({
      state: "created",
      records_written_at: null,
      ended_at: null,
    });
  },
);

const passedOnce = { passed: 1, failed: 0, skipped: 0, total: 1 };
const releaseProgress: Progress = {
  format: PROGRESS_FORMAT,
  checkpoint: "ica",
  counts: { import: passedOnce, preprocess: passedOnce, ica: passedOnce, quality: passedOnce },
  failures: [],
};

async function report(jobId: string) {
  const { runnerId } = await registerRunner(env.DB, ids.owner, {
    name: `release_fixture_${++seq}`,
    pool: "cpu",
    cores: 16,
    memory_mb: 64_000,
    gpus: 0,
    scratch_gb: 500,
    backend: "local",
    runtimes: ["docker"],
    arch: "amd64",
    accounting: "none",
    site: "lab_a",
    trust: "lab",
  });
  const issued = await exchangeRunnerSecret(env.DB, runnerId, "0.1.0");
  if (!issued) throw new Error("no runner token");
  const access = await resolveRunnerAccess(env.DB, issued.accessToken);
  if (access.kind !== "ok") throw new Error("no runner access");
  const claimed = (await claimRunnerJobs(env, access.runner, 1)).jobs[0];
  if (!claimed) throw new Error("nothing claimed");
  expect(claimed.id).toBe(jobId);
  return heartbeatRunnerJob(env, access.runner, {
    job_id: jobId,
    lease_id: claimed.lease_id,
    phase: "started",
    progress: releaseProgress,
  });
}

test("progress accepts the extra release checkpoint and refuses it without a pointer", async () => {
  const legacy = await run(await dataset());
  const logs = await logged(async () =>
    expect(await report(legacy.jobId)).toMatchObject({ ok: true }),
  );
  expect(logs).toContain(
    "[compute-pipeline-progress] heartbeat_progress_dropped reason=checkpoints_differ",
  );
  expect(
    await row("SELECT 1 FROM compute_pipeline_progress WHERE stamp_id = ?1", legacy.stampId),
  ).toBeNull();

  await admit(D2, await print("map-changed"));
  await pointer("promote", D2);
  const promoted = await run(await dataset());
  expect(await report(promoted.jobId)).toMatchObject({ ok: true });
  expect(
    await row(
      "SELECT passed FROM compute_pipeline_progress WHERE stamp_id = ?1 AND checkpoint = 'ica'",
      promoted.stampId,
    ),
  ).toEqual({ passed: 1 });
});

test("reconcile counts the checkpoints of the job's bound release", async () => {
  const release = await admit(D2, await print("map-changed"));
  await pointer("promote", D2);
  const id = await dataset();
  const completed = await run(id);
  await pointer("clear");
  await finish(completed.jobId, id, offered(release));
  expect(await syncPipelineStamps(env)).toMatchObject({ succeeded: 1, reconciled: 1 });
  expect(
    await row(
      "SELECT outcome, declared FROM compute_pipeline_stamps WHERE id = ?1",
      completed.stampId,
    ),
  ).toEqual({
    outcome: "reconciled",
    declared: JSON.stringify(["import", "preprocess", "ica", "quality", "stored"]),
  });
  expect(
    await row(
      "SELECT reconciled FROM compute_pipeline_progress WHERE stamp_id = ?1 AND checkpoint = 'ica'",
      completed.stampId,
    ),
  ).toEqual({ reconciled: 1 });
});

test.each(["absent", "tampered"] as const)(
  "sync refuses the record and reconciliation waits when the bound release is %s",
  async (fault) => {
    const release = await admit(D2, await print("map-changed"));
    await pointer("promote", D2);
    const id = await dataset();
    const completed = await run(id);
    await finish(completed.jobId, id, offered(release));
    if (fault === "absent") await fx.harness.records.delete(releaseObjectKey(D2));
    else await tamper(release);
    const logs = await logged(async () => {
      expect(await syncPipelineStamps(env)).toMatchObject({
        succeeded: 0,
        failed: 1,
        reconciled: 0,
        reconcile_later: 1,
      });
    });
    expect(logs).toContain(
      `[compute-pipeline-progress] reconcile_later stamp=${completed.stampId} reason=release_${fault}`,
    );
    expect(
      await row(
        "SELECT state, refusal_code, reconciled_at, outcome FROM compute_pipeline_stamps WHERE id = ?1",
        completed.stampId,
      ),
    ).toEqual({
      state: "failed",
      refusal_code: "recipe_unknown",
      reconciled_at: null,
      outcome: null,
    });
    await fx.harness.records.put(releaseObjectKey(D2), JSON.stringify(release));
    expect(await syncPipelineStamps(env)).toMatchObject({ reconciled: 1, reconcile_later: 0 });
  },
);

test("an absent release cannot starve a readable release beyond the reconcile window", async () => {
  const absent = await admit(D2, await print("map-changed"));
  await pointer("promote", D2);
  const refusedStamps = [];
  for (let i = 0; i < RECONCILE_RUNS_PER_CALL + 1; i++) {
    const id = await dataset();
    const completed = await run(id);
    await finish(completed.jobId, id, offered(absent));
    refusedStamps.push(completed.stampId);
  }
  const good = await admit(D3, await print("map-changed"));
  await pointer("promote", D3);
  const id = await dataset();
  const completed = await run(id);
  await finish(completed.jobId, id, offered(good));
  await fx.harness.records.delete(releaseObjectKey(D2));

  expect(await syncPipelineStamps(env)).toMatchObject({
    succeeded: 1,
    failed: RECONCILE_RUNS_PER_CALL + 1,
    reconciled: 1,
    reconcile_later: 1,
  });
  const runOutcome = (stampId: number) =>
    row(
      "SELECT state, refusal_code, outcome, reconciled_at FROM compute_pipeline_stamps WHERE id = ?1",
      stampId,
    );
  expect(await runOutcome(completed.stampId)).toMatchObject({
    state: "succeeded",
    outcome: "reconciled",
    reconciled_at: expect.any(String),
  });
  for (const stampId of refusedStamps) {
    expect(await runOutcome(stampId)).toEqual({
      state: "failed",
      refusal_code: "recipe_unknown",
      outcome: null,
      reconciled_at: null,
    });
  }
});

test("a heartbeat drops progress with release_unavailable while renewing its lease", async () => {
  const release = await admit(D2, await print("map-changed"));
  await pointer("promote", D2);
  const { jobId, stampId } = await run(await dataset());
  await tamper(release);
  const logs = await logged(async () => expect(await report(jobId)).toMatchObject({ ok: true }));
  expect(logs).toContain(
    "[compute-pipeline-progress] heartbeat_progress_dropped reason=release_unavailable",
  );
  expect(
    await row("SELECT 1 FROM compute_pipeline_progress WHERE stamp_id = ?1", stampId),
  ).toBeNull();
});

test("the progress callback asks for a retry when the bound release is unavailable", async () => {
  await fundPipelines(env);
  const release = await admit(D2, await print("map-changed"));
  await pointer("promote", D2);
  const { jobId, stampId } = await run(await dataset(), "tapis");
  const { tapis_uuid: uuid } = await reread(env, jobId);
  if (!uuid) throw new Error("the job was not submitted to Tapis");
  await tamper(release);
  const callback = makeRoutesApp();
  const respond = () =>
    callback(
      new Request(`http://api.test/compute/jobs/${jobId}/progress`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Compute-Job-Token": jobTokenSeenByTapis(fx, uuid),
        },
        body: JSON.stringify(releaseProgress),
      }),
      env,
    );
  const refused = await respond();
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({ code: "storage_unavailable" });
  expect(
    await row("SELECT 1 FROM compute_pipeline_progress WHERE stamp_id = ?1", stampId),
  ).toBeNull();
  await fx.harness.records.put(releaseObjectKey(D2), JSON.stringify(release));
  expect((await respond()).status).toBe(200);
});

async function derivatives(publicListing = false) {
  const keeper = await MiniflareKeeper.start({
    file: import.meta.path,
    start: () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response('ok') } }",
            compatibilityDate: "2024-12-01",
            r2Buckets: publicListing ? [DERIVATIVES_BUCKET, PUBLIC_BUCKET] : [DERIVATIVES_BUCKET],
          }),
        async (mf) => ({
          bucket: await mf.getR2Bucket(DERIVATIVES_BUCKET),
          publicBucket: publicListing ? await mf.getR2Bucket(PUBLIC_BUCKET) : null,
        }),
      ),
    probe: ({ bucket }) => bucket.list({ limit: 1 }),
  });
  const bucket = keeper.current.bucket as unknown as R2Bucket;
  const publicBucket = keeper.current.publicBucket as unknown as R2Bucket | null;
  const original = seams.NEMAR_COMPUTE_S3_URL;
  const standin: ComputeS3Standin = startComputeS3Standin({
    accessKeyId: fx.harness.standin.accessKeyId,
    secretAccessKey: fx.harness.standin.secretAccessKey,
    buckets: {
      [HARNESS_BUCKETS.records]: fx.harness.records,
      [HARNESS_BUCKETS.results]: fx.harness.results,
      [DERIVATIVES_BUCKET]: bucket,
      ...(publicBucket ? { [PUBLIC_BUCKET]: publicBucket } : {}),
    },
    versioned: publicBucket ? [PUBLIC_BUCKET] : [],
  });
  seams.NEMAR_COMPUTE_S3_URL = standin.url;
  return {
    env: {
      ...env,
      COMPUTE_DERIVATIVES: bucket,
      COMPUTE_DERIVATIVES_BUCKET_NAME: DERIVATIVES_BUCKET,
      ...(publicBucket && {
        S3_BUCKET: PUBLIC_BUCKET,
        S3_ENDPOINT_URL: `${standin.url}/${PUBLIC_BUCKET}`,
        AWS_REGION: "auto",
        AWS_ACCESS_KEY_ID: standin.accessKeyId,
        AWS_SECRET_ACCESS_KEY: standin.secretAccessKey,
        DERIVATIVES_HOSTNAME: "derivatives.test",
      }),
    },
    async dispose() {
      seams.NEMAR_COMPUTE_S3_URL = original;
      standin.stop();
      await keeper.dispose();
    },
  };
}

const derivativeMap = (id: string) =>
  row<{ checkpoint_map: string }>(
    "SELECT checkpoint_map FROM compute_derivatives WHERE job_id = ?1 AND state = 'stored'",
    id,
  ).then((result) => (result ? JSON.parse(result.checkpoint_map) : null));

test("promoted recipes supply the dispatch, grid, progress and derivative facts", async () => {
  const manifest = JSON.parse(await print("map-changed"));
  for (const { name } of RECIPE_TRAITS) {
    manifest.inputs[name] = ["zarr"];
    manifest.checkpoints[name][0].steps.push("manifest_probe");
  }
  const release = await admit(D2, JSON.stringify(manifest));
  await pointer("promote", D2);
  const parsed = parseManifestV0(release.manifest_text);
  if (!parsed.ok) throw new Error("invalid fixture print");
  for (const traits of RECIPE_TRAITS) {
    const frozen = fixtureRecipe(traits.name);
    if (!frozen) throw new Error(`No frozen recipe for ${traits.name}`);
    const entry = parsed.manifest.recipes[traits.name];
    expect(entry.version).not.toBe(frozen.version);
    expect(entry.engine).not.toBe(frozen.engine);
    expect(entry.inputs).toEqual(["zarr"]);
    expect(entry.inputs).not.toEqual(traits.inputs);
    expect(entry.checkpoints).not.toEqual(frozen.checkpoints);
    expect((await pipelineGrid(env, { recipe: traits, limit: 1 })).summary).toMatchObject({
      recipe_version: entry.version,
      columns: [...entry.checkpoints.map(({ checkpoint }) => checkpoint), "stored"],
    });
  }

  const id = await dataset();
  const actual = offered(release);
  const dryBinds: (readonly unknown[])[] = [];
  const dryEnv = {
    ...env,
    COMPUTE_RUNTIME_IMAGE: undefined,
    DB: wrapD1(env.DB, (statement, binds) => {
      if (statement.includes("state IN ('dispatched', 'succeeded')")) dryBinds.push(binds);
    }),
  };
  expect(
    await pipelineDryRun(dryEnv, { recipe: FLOOR, datasetId: id, executor: "runner" }),
  ).toMatchObject({
    recipe: FLOOR,
    input: "zarr",
    config: { runtime_image: false, release: "ok", runners_enabled: true },
    would_dispatch: [{ dataset_id: id }],
  });
  expect(dryBinds).toEqual([[id, "v1.0.0", FLOOR, actual.version, actual.engine, "zarr"]]);
  expect(await pipelineDryRun(env, { recipe: FLOOR, datasetId: id, executor: "tapis" })).toEqual({
    ok: false,
    code: "invalid_spec",
    field: "input",
  });

  const claimed = await run(id);
  expect(await stamp(claimed.stampId)).toMatchObject({
    recipe: FLOOR,
    input: "zarr",
    recipe_version: actual.version,
    engine: actual.engine,
  });
  expect(await stampForJob(env, claimed.jobId)).toMatchObject({
    ok: true,
    stamp: { checkpoints: actual.checkpoints },
  });
  await finish(claimed.jobId, id, actual);
  expect(await syncPipelineStamps(env)).toMatchObject({ succeeded: 1 });
  const store = await derivatives();
  try {
    expect(await syncDerivatives(store.env)).toMatchObject({ created: 1, stored: 1 });
    expect(await derivativeMap(claimed.jobId)).toEqual(actual.checkpoints);

    // A result claiming a frozen version on a bound image cannot acquire a legacy map.
    const wrongDataset = await dataset();
    const wrong = await run(wrongDataset);
    await finish(wrong.jobId, wrongDataset, { ...actual, version: floor.version });
    expect(await syncPipelineStamps(env)).toMatchObject({ succeeded: 1 });
    const logs = await logged(async () => {
      expect(await syncDerivatives(store.env)).toMatchObject({
        created: 0,
        derivative_unkeyable: { key_invalid: 1 },
      });
    });
    expect(logs).toContain(
      `[compute-derivatives] derivative_unkeyable stamp=${wrong.stampId} dataset=${wrongDataset} word=key_invalid field=recipe_version`,
    );
    expect(await derivativeMap(wrong.jobId)).toBeNull();
  } finally {
    await store.dispose();
  }

  // The eligible queue runs on Tapis. A Zarr-only offer refuses before it can select candidates.
  await fundPipelines(env);
  const candidateBinds: (readonly unknown[])[] = [];
  const candidateSql = pipelineCandidatesSql(env, "new");
  const queueEnv = {
    ...env,
    DB: wrapD1(env.DB, (statement, binds) => {
      if (statement === candidateSql) candidateBinds.push(binds);
    }),
  };
  const queueInput = {
    recipe: FLOOR,
    limit: 1,
    actor: { kind: "admin", userId: ids.admin },
  } as const;
  expect(await dispatchEligible(queueEnv, queueInput)).toMatchObject({
    dispatched: 0,
    stoppedBy: "invalid_spec",
  });
  expect(candidateBinds).toEqual([]);

  // Promote the same tuple and maps on a second digest whose offer includes the Tapis input.
  manifest.inputs[FLOOR] = ["bids", "zarr"];
  await admit(D3, JSON.stringify(manifest));
  await pointer("promote", D3);
  expect(await dispatchEligible(queueEnv, queueInput)).toMatchObject({ dispatched: 1 });
  expect(candidateBinds.map((binds) => binds.slice(1, 4))).toEqual([
    [FLOOR, actual.version, actual.engine],
  ]);
});

test("derivative keying waits for the bound object and stores its checkpoint map", async () => {
  const release = await admit(D2, await print("map-changed"));
  await pointer("promote", D2);
  const id = await dataset();
  const { jobId } = await run(id);
  await finish(jobId, id, offered(release));
  expect(await syncPipelineStamps(env)).toMatchObject({ succeeded: 1 });
  const store = await derivatives();
  try {
    await tamper(release);
    expect(await syncDerivatives(store.env)).toMatchObject({ later: 1, created: 0 });
    expect(await derivativeMap(jobId)).toBeNull();
    await fx.harness.records.put(releaseObjectKey(D2), JSON.stringify(release));
    const synced = await syncDerivatives(store.env);
    expect(synced).toMatchObject({ created: 1, stored: 1 });
    expect(await derivativeMap(jobId)).toEqual(offered(release).checkpoints);
  } finally {
    await store.dispose();
  }
});

test("admission is inert for run readers until a policy binds the digest", async () => {
  // Keep the tuple the same so the only difference in either reader is which map it selects.
  const manifest = JSON.parse(await print("map-changed"));
  manifest.recipes[FLOOR] = floor.version;
  manifest.eegprep = floor.engine.slice("eegprep@".length);
  const release = await admit(CUDA_DIGEST, JSON.stringify(manifest));
  const id = await dataset();
  const first = await run(id);
  const waiting = await run(await dataset());
  expect(await stampForJob(env, first.jobId)).toMatchObject({
    ok: true,
    stamp: { checkpoints: floor.checkpoints },
  });
  await leaveRecordsUnwritten(waiting.jobId);
  expect(await sweepRunnerLeases(env)).toMatchObject({ replayed: 1 });
  await finish(first.jobId, id, floor);
  const store = await derivatives();
  try {
    expect(await syncPipelineStamps(env)).toMatchObject({ succeeded: 1 });
    expect(await syncDerivatives(store.env)).toMatchObject({ stored: 1 });
    expect(await derivativeMap(first.jobId)).toEqual(floor.checkpoints);
    await pointer("promote", CUDA_DIGEST);
    expect(await stampForJob(env, waiting.jobId)).toMatchObject({
      ok: true,
      stamp: { checkpoints: offered(release).checkpoints },
    });
    const boundId = await dataset();
    const bound = await run(boundId);
    await finish(bound.jobId, boundId, offered(release));
    expect(await syncPipelineStamps(env)).toMatchObject({ succeeded: 1 });
    expect(await syncDerivatives(store.env)).toMatchObject({ stored: 1 });
    expect(await derivativeMap(bound.jobId)).toEqual(offered(release).checkpoints);
  } finally {
    await store.dispose();
  }
  await tamper(release);
  const logs = await logged(async () => {
    expect(await stampForJob(env, waiting.jobId)).toEqual({
      ok: false,
      reason: "release_unavailable",
    });
  });
  expect(logs).toContain(`[pipeline-release] release_tampered digest=${CUDA_DIGEST}`);
});

test("historical bindings tolerate unrelated policy changes and report unreadable rows", async () => {
  const manifest = JSON.parse(await print("map-changed"));
  manifest.recipes[FLOOR] = floor.version;
  manifest.eegprep = floor.engine.slice("eegprep@".length);
  const release = await admit(CUDA_DIGEST, JSON.stringify(manifest));
  const { jobId } = await run(await dataset());
  const { policy } = await getPolicy(env.DB);
  const append = async (value: unknown) =>
    row<{ version: number }>(
      "INSERT INTO compute_policy (policy_json, set_by) VALUES (?1, ?2) RETURNING version",
      JSON.stringify(value),
      ids.owner,
    );
  await append({
    ...policy,
    runners: "a historical shape this Worker cannot read",
    pipelines: {
      ...policy.pipelines,
      release: {
        provider: "nemar",
        release: release.release,
        images: { cuda: { digest: CUDA_DIGEST, manifest_sha256: release.manifest_sha256 } },
      },
    },
  });
  const bad = await append({ pipelines: { release: { images: { cuda: "unreadable" } } } });
  if (!bad) throw new Error("policy row was not appended");
  const logs = await logged(async () => {
    expect(await stampForJob(env, jobId)).toMatchObject({
      ok: true,
      stamp: { checkpoints: offered(release).checkpoints },
    });
  });
  expect(logs).toEqual([`[pipeline-release] policy_version_unreadable version=${bad.version}`]);
});

const tamper = (release: PipelineReleaseObject) =>
  fx.harness.records.put(
    releaseObjectKey(release.image.digest),
    JSON.stringify({ ...release, manifest_text: `${release.manifest_text} ` }),
  );

async function snapshot() {
  return Promise.all(
    ["compute_pipeline_stamps", "compute_jobs", "audit_log", "compute_ledger"].map((table) =>
      env.DB.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ),
  );
}

async function configureCanary(datasets: string[]) {
  const { policy } = await getPolicy(env.DB);
  const saved = await putPolicy(env.DB, ids.owner, {
    ...policy,
    pipelines: { ...policy.pipelines, canary: { datasets, recipes: [FLOOR], input: "zarr" } },
  });
  expect(saved.ok).toBe(true);
}

async function bindCandidate() {
  const bound = await post(`releases/${D2}/candidate`, { apply: true }, env, "owner");
  expect(bound.status).toBe(200);
}

const applyCanary = () => post(`releases/${D2}/canary`, { apply: true });
const showCanary = async () => (await get(`releases/${D2}`)).body.canary;

test("canary dispatch uses only its bound candidate, and other digests do not pass its verdict", async () => {
  const datasets = [await dataset(), await dataset()];
  const baseline = await print("v0.1.12-cuda");
  const current = await admit(D1, baseline);
  // This earlier floor output format can be placed in the public store under the grandfathered rule.
  const candidate = await admit(
    D2,
    baseline
      .replace('"nemar-floor": "1.0.0-b6"', '"nemar-floor": "1.0.0-b5"')
      .replace('"qc", "signal"', '"qc"'),
  );
  await pointer("promote", D1);
  await configureCanary(datasets);
  for (const id of datasets) {
    const plain = await run(id);
    expect(await job(plain.jobId)).toMatchObject({ image_digest: D1 });
    expect(await stamp(plain.stampId)).toMatchObject({ recipe_version: offered(current).version });
    await finish(plain.jobId, id, offered(current));
  }
  expect(await syncPipelineStamps(env)).toMatchObject({ succeeded: 2 });
  const before = await snapshot();
  expect(await applyCanary()).toMatchObject({
    status: 409,
    body: { code: "release_not_candidate" },
  });
  expect(await snapshot()).toEqual(before);
  await bindCandidate();
  await admit(D3, candidate.manifest_text);
  const beforeOther = await snapshot();
  expect(await post(`releases/${D3}/canary`, { apply: true })).toMatchObject({
    status: 409,
    body: { code: "release_not_candidate" },
  });
  expect(await snapshot()).toEqual(beforeOther);
  expect(await showCanary()).toMatchObject({
    verdict: "pending",
    pairs: [
      { dataset_id: datasets[0], stamp_id: null },
      { dataset_id: datasets[1], stamp_id: null },
    ],
  });
  const launched = await applyCanary();
  expect(launched.status).toBe(200);
  expect(launched.body.pairs).toEqual(
    datasets.map((dataset_id) => ({
      dataset_id,
      recipe: FLOOR,
      result: "waiting_for_runner",
      job_id: expect.any(String),
    })),
  );
  for (const { dataset_id, job_id } of launched.body.pairs) {
    expect(await job(job_id)).toMatchObject({ image_digest: D2 });
    expect(
      await row(
        "SELECT recipe_version, engine, state FROM compute_pipeline_stamps WHERE job_id = ?1",
        job_id,
      ),
    ).toMatchObject({
      recipe_version: offered(candidate).version,
      engine: offered(candidate).engine,
      state: "dispatched",
    });
  }
  expect(await showCanary()).toMatchObject({ verdict: "pending" });
  for (const { dataset_id, job_id } of launched.body.pairs) {
    await finish(job_id, dataset_id, offered(candidate));
  }
  expect(await syncPipelineStamps(env)).toMatchObject({ succeeded: 2 });
  expect(await showCanary()).toMatchObject({ verdict: "passed" });
  const store = await derivatives(true);
  try {
    expect(await syncDerivatives(store.env)).toMatchObject({ stored: 4 });
    for (const { dataset_id, job_id } of launched.body.pairs) {
      const stored = await row<{ key: string; retention: string; state: string }>(
        "SELECT key, retention, state FROM compute_derivatives WHERE job_id = ?1",
        job_id,
      );
      expect(stored).toMatchObject({ retention: "canary", state: "stored" });
      if (!stored) throw new Error("missing canary derivative");
      await sql(
        "UPDATE datasets SET license = 'CC-BY-4.0', license_tier = 'attribution' WHERE dataset_id = ?1",
        dataset_id,
      );
      const moved = await post(`derivatives/${stored.key}/relocate`, {}, store.env);
      expect(moved.status).toBe(200);
      const host = createDerivativesHostRoutes({ cache: () => null });
      const listing = await host.request(
        `http://api.test${DERIVATIVE_HOST_PROXY_MOUNT}/${dataset_id}/`,
        {},
        store.env,
      );
      expect(listing.status).toBe(200);
      expect(await listing.json()).toMatchObject({
        dataset_id,
        folders: [{ key: stored.key, retention: "canary", reviewed: false }],
      });
    }
  } finally {
    await store.dispose();
  }
});

test("a mismatching candidate rerun holds its digest and leaves the promoted tuple free", async () => {
  const first = await dataset();
  const second = await dataset();
  const candidate = await admit(D2);
  await admit(D1, await print("v0.1.12-cuda"));
  await pointer("promote", D1);
  await configureCanary([first, second]);
  await bindCandidate();
  const firstCanary = await applyCanary();
  expect(firstCanary.status).toBe(200);
  const baseline = firstCanary.body.pairs[0].job_id;
  await finish(baseline, first, offered(candidate));
  await finish(firstCanary.body.pairs[1].job_id, second, offered(candidate));
  await syncPipelineStamps(env);
  const beforeDry = await snapshot();
  const preview = await post(`releases/${D2}/canary`, {});
  expect(preview.body.pairs).toMatchObject([
    { dataset_id: first, result: "would_dispatch" },
    { dataset_id: second, result: "would_dispatch" },
  ]);
  expect(await snapshot()).toEqual(beforeDry);
  const initial = await applyCanary();
  expect(initial.status).toBe(200);
  const [one, two] = initial.body.pairs;
  expect(
    await row("SELECT rerun_of FROM compute_pipeline_stamps WHERE job_id = ?1", one.job_id),
  ).toEqual({
    rerun_of: (
      await row<{ id: number }>(
        "SELECT id FROM compute_pipeline_stamps WHERE job_id = ?1",
        baseline,
      )
    )?.id,
  });
  await finish(one.job_id, first, { ...offered(candidate), engine: floor.engine });
  await finish(two.job_id, second, offered(candidate));
  await syncPipelineStamps(env);
  expect(await holds()).toEqual([{ job_id: one.job_id }]);
  expect(await showCanary()).toMatchObject({ verdict: "failed" });
  expect((await applyCanary()).body.pairs).toEqual([
    { dataset_id: first, recipe: FLOOR, result: "registry_drift" },
    { dataset_id: second, recipe: FLOOR, result: "registry_drift" },
  ]);
  const plain = await run(await dataset());
  expect(await job(plain.jobId)).toMatchObject({ image_digest: D1 });
});

test.each(["fallback", "pointer"] as const)(
  "candidate binding refuses a tuple shared with the %s without writing",
  async (baseline) => {
    const id = await dataset();
    const manifest =
      baseline === "fallback"
        ? (await print("v0.1.12-cuda")).replaceAll("1.0.0-b6", "1.0.0-b7")
        : await print("engine-unseen");
    if (baseline === "pointer") {
      await admit(D1, manifest);
      await pointer("promote", D1);
    }
    await admit(D2, manifest);
    await configureCanary([id]);
    const before = await getPolicy(env.DB);
    const rows = await snapshot();
    for (const apply of [false, true]) {
      expect(await post(`releases/${D2}/candidate`, { apply }, env, "owner")).toMatchObject({
        status: 409,
        body: {
          code: "release_tuple_shared",
          error: expect.stringContaining("change a recipe version or the engine"),
        },
      });
    }
    expect(await getPolicy(env.DB)).toEqual(before);
    expect(await snapshot()).toEqual(rows);
  },
);

test("canary preview and apply refuse a tuple shared by a historical policy write", async () => {
  const id = await dataset();
  await admit(D2);
  await configureCanary([id]);
  await bindCandidate();
  await installPointer(await admit(D1));
  const before = await snapshot();
  for (const apply of [false, true]) {
    expect(await post(`releases/${D2}/canary`, { apply })).toMatchObject({
      status: 409,
      body: { code: "release_tuple_shared" },
    });
  }
  expect(await snapshot()).toEqual(before);
});

test("canary syncs stamps, audits before dispatch and reports partial progress on a throw", async () => {
  const datasets = [await dataset(), await dataset(), await dataset()];
  const baseline = await run(datasets[0]);
  await finish(baseline.jobId, datasets[0], floor);
  await admit(D2);
  await configureCanary(datasets);
  await bindCandidate();
  const real = env.DB;
  const db = wrapD1(real, async (query, binds) => {
    if (query.startsWith("INSERT INTO compute_pipeline_stamps") && binds[0] === datasets[0]) {
      expect(await stamp(baseline.stampId)).toMatchObject({ state: "succeeded" });
      expect(
        await row("SELECT resource_id FROM audit_log WHERE action = 'compute.release.canary'"),
      ).toEqual({ resource_id: D2 });
    }
    if (query.startsWith("INSERT INTO compute_pipeline_stamps") && binds[0] === datasets[1])
      throw new Error("the database failed");
  });
  const result = await post(`releases/${D2}/canary`, { apply: true }, { ...env, DB: db });
  expect(result.status).toBe(200);
  expect(result.body.stopped).toBe(true);
  expect(result.body.pairs).toEqual([
    {
      dataset_id: datasets[0],
      recipe: FLOOR,
      result: "waiting_for_runner",
      job_id: expect.any(String),
    },
    { dataset_id: datasets[1], recipe: FLOOR, result: "run_failed" },
    { dataset_id: datasets[2], recipe: FLOOR, result: "not_tried" },
  ]);
  expect(await job(result.body.pairs[0].job_id)).toMatchObject({ image_digest: D2 });
  expect(await row("SELECT count(*) AS n FROM compute_jobs WHERE image_digest = ?1", D2)).toEqual({
    n: 1,
  });
});

test.each(["refused", "failed"] as const)(
  "canary verdict ignores old no-job stamps and fails a new %s stamp of its tuple",
  async (state) => {
    const id = await dataset();
    const candidate = await admit(D2);
    const { version, engine } = offered(candidate);
    const insert = (attempt: number, recipeVersion = version) =>
      sql(
        `INSERT INTO compute_pipeline_stamps
        (dataset_id, version, recipe, recipe_version, engine, input, attempt, state, refusal_code)
        VALUES (?1, 'v1.0.0', ?2, ?3, ?4, 'zarr', ?5, ?6, 'create_failed')`,
        id,
        FLOOR,
        recipeVersion,
        engine,
        attempt,
        state,
      );
    await insert(1);
    await configureCanary([id]);
    await bindCandidate();
    expect(await showCanary()).toMatchObject({ verdict: "pending", pairs: [{ stamp_id: null }] });
    await insert(1, "other");
    expect(await showCanary()).toMatchObject({ verdict: "pending", pairs: [{ stamp_id: null }] });
    await insert(2);
    expect(await showCanary()).toMatchObject({
      verdict: "failed",
      pairs: [{ state, refusal_code: "create_failed" }],
    });
  },
);

test("nothing_to_process passes and only the candidate digest's hold outside the pairs fails it", async () => {
  const expected = await dataset();
  const outsider = await dataset();
  const current = await admit(D1, await print("v0.1.12-cuda"));
  await pointer("promote", D1);
  const other = await run(outsider);
  await finish(other.jobId, outsider, { ...offered(current), engine: "bad@1" });
  await syncPipelineStamps(env);
  expect(await holds()).toEqual([{ job_id: other.jobId }]);
  const candidate = await admit(D2);
  await configureCanary([expected]);
  await bindCandidate();
  const dispatched = await applyCanary();
  expect(dispatched.status).toBe(200);
  const pair = dispatched.body.pairs[0];
  await sql(
    "UPDATE compute_pipeline_stamps SET state = 'failed', refusal_code = ?1 WHERE job_id = ?2",
    NOTHING_TO_PROCESS_WORD,
    pair.job_id,
  );
  expect(await showCanary()).toMatchObject({
    verdict: "passed",
    pairs: [{ refusal_code: NOTHING_TO_PROCESS_WORD }],
  });
  const outside = await dispatchPipelineJob(env, {
    datasetId: outsider,
    recipe: FLOOR,
    executor: "runner",
    releaseDigest: D2,
    actor: { kind: "admin", userId: ids.admin },
  });
  if (!outside.ok) throw new Error(outside.code);
  await finish(outside.jobId, outsider, { ...offered(candidate), engine: "bad@1" });
  await syncPipelineStamps(env);
  expect(await holds()).toContainEqual({ job_id: outside.jobId });
  expect(await showCanary()).toMatchObject({
    verdict: "failed",
    pairs: [{ dataset_id: expected, refusal_code: NOTHING_TO_PROCESS_WORD }],
  });
});

test("named releases are refused from the cron and eligible queue without writes", async () => {
  const id = await dataset();
  const before = await snapshot();
  expect(
    await dispatchPipelineJob(env, {
      datasetId: id,
      recipe: FLOOR,
      releaseDigest: D2,
      actor: { kind: "cron" },
    }),
  ).toMatchObject({ ok: false, code: "invalid_spec", field: "release" });
  expect(
    await dispatchEligible(env, {
      recipe: FLOOR,
      limit: 1,
      releaseDigest: D2,
      actor: { kind: "admin", userId: ids.admin },
    }),
  ).toMatchObject({ dispatched: 0, results: [{ code: "invalid_spec", field: "release" }] });
  expect(await pipelineDryRun(env, { recipe: FLOOR, releaseDigest: D2 })).toMatchObject({
    ok: false,
    code: "invalid_spec",
    field: "release",
  });
  expect(await snapshot()).toEqual(before);
});

test("a revoked fallback stops the cron, named and eligible runs without writes", async () => {
  const id = await dataset();
  const { policy } = await getPolicy(env.DB);
  expect(
    (
      await putPolicy(env.DB, ids.owner, {
        ...policy,
        pipelines: { ...policy.pipelines, revoked: [CUDA_DIGEST] },
      })
    ).ok,
  ).toBe(true);
  const before = await snapshot();
  expect(await dispatch(id)).toMatchObject({ ok: false, code: "release_revoked" });
  expect(await cron(env)).toMatchObject({
    dispatched: 0,
    recipes: [{ recipe: FLOOR, stopped_by: "release_revoked" }],
  });
  expect(ENDS_THE_RUN.has("release_revoked")).toBe(true);
  expect(
    await dispatchEligible(env, {
      recipe: FLOOR,
      limit: 1,
      actor: { kind: "admin", userId: ids.admin },
    }),
  ).toMatchObject({ dispatched: 0, stoppedBy: "release_revoked" });
  for (const body of [{ dataset: id }, { dataset: id, executor: "runner" }, { eligible: true }]) {
    expect(await post("pipeline/run", { recipe: FLOOR, ...body })).toMatchObject({
      status: 409,
      body: {
        code: "release_revoked",
        error: "This image digest is revoked.",
      },
    });
  }
  expect(await snapshot()).toEqual(before);
});

test("a revocation during an eligible run stops it at the first refused pair", async () => {
  await dataset();
  await dataset();
  const { policy } = await getPolicy(env.DB);
  const sqlOfCandidates = pipelineCandidatesSql(env);
  const before = await snapshot();
  const db = wrapD1(env.DB, async (query) => {
    if (query === sqlOfCandidates) {
      expect(
        (
          await putPolicy(env.DB, ids.owner, {
            ...policy,
            pipelines: { ...policy.pipelines, revoked: [CUDA_DIGEST] },
          })
        ).ok,
      ).toBe(true);
    }
  });
  const result = await dispatchEligible(
    { ...env, DB: db },
    {
      recipe: FLOOR,
      limit: 2,
      actor: { kind: "admin", userId: ids.admin },
    },
  );
  expect(result).toMatchObject({
    dispatched: 0,
    stoppedBy: "release_revoked",
    results: [{ code: "release_revoked" }],
  });
  // The only audit is the concurrent revocation; the run created no stamp, job or charge.
  const [stamps, jobs, , ledger] = await snapshot();
  expect([stamps, jobs, ledger]).toEqual([before[0], before[1], before[3]]);
});

test("a tampered release refuses direct, named and eligible dispatch without writes", async () => {
  const release = await admit(D2);
  await pointer("promote", D2);
  const pending = await dataset();
  const open = await run(pending);
  await finish(open.jobId, pending, offered(release)); // A premature sync would now write.
  const next = await dataset();
  await tamper(release);
  const before = await snapshot();
  const logs = await logged(async () => {
    expect(await dispatch(next)).toMatchObject({ ok: false, code: "release_unavailable" });
    expect(
      await dispatchEligible(env, {
        recipe: FLOOR,
        limit: 1,
        actor: { kind: "admin", userId: ids.admin },
      }),
    ).toMatchObject({ dispatched: 0, stoppedBy: "release_unavailable" });
    for (const body of [{ dataset: next, executor: "runner" }, { eligible: true }]) {
      expect(await post("pipeline/run", { recipe: FLOOR, ...body })).toMatchObject({
        status: 503,
        body: { code: "release_unavailable" },
      });
    }
    expect(
      await pipelineDryRun(env, { recipe: FLOOR, datasetId: next, executor: "runner" }),
    ).toMatchObject({
      config: { release: "unavailable" },
      blocked: { code: "release_unavailable" },
      would_dispatch: [],
    });
  });
  expect(logs).toContain(`[pipeline-release] release_tampered digest=${D2}`);
  expect(await snapshot()).toEqual(before);
});

test.each(["absent", "unreadable"] as const)(
  "dispatch refuses an %s object under the release pointer",
  async (fault) => {
    await admit(D2);
    await pointer("promote", D2);
    const id = await dataset();
    const key = releaseObjectKey(D2);
    if (fault === "absent") await fx.harness.records.delete(key);
    else await fx.harness.records.put(key, "{");
    const before = await snapshot();
    const logs = await logged(async () => {
      expect(await dispatch(id)).toMatchObject({ ok: false, code: "release_unavailable" });
    });
    const line = `[pipeline-release] release_${fault} digest=${D2}`;
    expect(logs).toContain(fault === "unreadable" ? `${line} class=InvalidReleaseObject` : line);
    expect(await snapshot()).toEqual(before);
  },
);

test("dispatch logs the error class when the release bucket cannot be read", async () => {
  await admit(D2);
  await pointer("promote", D2);
  const id = await dataset();
  const logs = await logged(async () => {
    expect(await dispatch(id, { ...env, COMPUTE_RECORDS: undefined })).toMatchObject({
      ok: false,
      code: "release_unavailable",
    });
  });
  expect(logs).toContain(`[pipeline-release] release_unreadable digest=${D2} class=Error`);
});

test("the daily dispatch syncs ended stamps before a refused release stops dispatch", async () => {
  const release = await admit(D2);
  await pointer("promote", D2);
  const pending = await dataset();
  const open = await run(pending);
  await finish(open.jobId, pending, offered(release));
  await tamper(release);
  expect(await cron(env)).toMatchObject({
    synced: { succeeded: 0, failed: 1, reconciled: 0, reconcile_later: 1 },
    dispatched: 0,
    recipes: [{ recipe: FLOOR, stopped_by: "release_unavailable" }],
  });
  expect(await stamp(open.stampId)).toMatchObject({
    state: "failed",
    refusal_code: "recipe_unknown",
  });
});

test("the daily dispatch syncs ended stamps before reading an unreadable policy", async () => {
  const pending = await dataset();
  const open = await run(pending);
  await finish(open.jobId, pending, floor);
  await sql("INSERT INTO compute_policy (policy_json, set_by) VALUES ('{}', ?1)", ids.owner);
  expect(await cron(env)).toMatchObject({
    synced: { succeeded: 1, reconciled: 1 },
    dispatched: 0,
    errors: ["policy_unreadable"],
  });
  expect(await stamp(open.stampId)).toMatchObject({ state: "succeeded" });
});

test("eligible dispatch checks compute and Tapis before resolving the release", async () => {
  await admit(D2);
  await pointer("promote", D2);
  await fx.harness.records.delete(releaseObjectKey(D2));
  const noTapis = { ...env, TAPIS_AUTH_STRATEGY: undefined };
  const options = { recipe: FLOOR, limit: 1, actor: { kind: "admin", userId: ids.admin } } as const;
  const logs = await logged(async () => {
    expect(
      await dispatchEligible({ ...noTapis, COMPUTE_ENABLED: undefined }, options),
    ).toMatchObject({ dispatched: 0, stoppedBy: "compute_disabled" });
    expect(await dispatchEligible(noTapis, options)).toMatchObject({
      dispatched: 0,
      stoppedBy: "tapis_unconfigured",
    });
  });
  expect(logs).toEqual([]);
});

test("eligible dispatch syncs finished stamps on the fallback path", async () => {
  const pending = await dataset();
  const open = await run(pending);
  await finish(open.jobId, pending, floor);
  expect(
    await dispatchEligible(env, {
      recipe: FLOOR,
      limit: 1,
      actor: { kind: "admin", userId: ids.admin },
      room: { daily_left: 0, live_left: 1, tenant_left: 1 },
    }),
  ).toMatchObject({ dispatched: 0, stoppedBy: "daily_cap_reached" });
  expect(await stamp(open.stampId)).toMatchObject({ state: "succeeded" });
});

test("the pipeline grid shows the promoted release's recipe version", async () => {
  const release = await admit(D2);
  await pointer("promote", D2);
  expect((await pipelineGrid(env, { recipe: floor, limit: 1 })).summary.recipe_version).toBe(
    offered(release).version,
  );
});

test("the eligible queue claims the promoted tuple and image", async () => {
  await fundPipelines(env);
  const id = await dataset();
  await run(id, "tapis");
  const release = await admit(D2);
  await pointer("promote", D2);
  const batch = await dispatchEligible(env, {
    recipe: FLOOR,
    limit: 1,
    actor: { kind: "admin", userId: ids.admin },
  });
  expect(batch.dispatched).toBe(1);
  const [result] = batch.results;
  if (!result?.ok) throw new Error("queue did not dispatch");
  const actual = offered(release);
  expect(await stamp(result.stampId)).toMatchObject({
    recipe_version: actual.version,
    engine: actual.engine,
    input: "bids",
  });
  expect(await job(result.jobId)).toMatchObject({ image_digest: D2 });
  expect(await spec(result.jobId)).toMatchObject({ image: imageRef(D2) });
});

test("a verified object with a different policy hash still refuses dispatch", async () => {
  const release = await admit(D2);
  await installPointer(release, "0".repeat(64));
  expect(await dispatch(await dataset())).toMatchObject({ ok: false, code: "release_unavailable" });
});

async function installFloorOnlyRelease() {
  const manifest = JSON.parse(await print("engine-unseen"));
  for (const entries of [manifest.recipes, manifest.inputs, manifest.checkpoints])
    delete entries["nemar-ica"];
  const release = await admit(D2, JSON.stringify(manifest));
  await installPointer(release);
  return release;
}

test("a recipe absent from a verified release is refused without a sync or audit", async () => {
  const release = await installFloorOnlyRelease();
  const pending = await dataset();
  const open = await run(pending);
  await finish(open.jobId, pending, offered(release));
  const id = await dataset();
  const before = await snapshot();
  expect(
    await post("pipeline/run", { recipe: "nemar-ica", dataset: id, executor: "runner" }),
  ).toMatchObject({ status: 422, body: { code: "recipe_not_in_release" } });
  expect(await post("pipeline/run", { recipe: "nemar-ica", eligible: true })).toMatchObject({
    status: 422,
    body: { code: "recipe_not_in_release" },
  });
  expect(await snapshot()).toEqual(before);
});

test("coverage marks an omitted recipe as not offered and reports the offered recipe", async () => {
  const release = await installFloorOnlyRelease();
  await dataset();
  const result = await get("pipeline/coverage?days=1");
  expect(result.status).toBe(200);
  const coverage = ComputePipelineCoverageResponseSchema.parse(result.body);
  expect(coverage.recipes).toMatchObject([
    {
      recipe: FLOOR,
      offered: true,
      recipe_version: offered(release).version,
      eligible: 1,
      trend: [{ value: 0, total: 0 }],
    },
    { recipe: "nemar-ica", offered: false },
  ]);
});

test("run detail uses the stamp's declared order when its bound release is unavailable", async () => {
  const release = await admit(D2);
  await pointer("promote", D2);
  const { stampId } = await run(await dataset());
  const declared = offered(release)
    .checkpoints.map(({ checkpoint }) => checkpoint)
    .reverse();
  await sql(
    "UPDATE compute_pipeline_stamps SET declared = ?1 WHERE id = ?2",
    JSON.stringify(declared),
    stampId,
  );
  await fx.harness.records.delete(releaseObjectKey(D2));

  const result = await get(`pipeline/runs/${stampId}`);
  expect(result.status).toBe(200);
  const detail = ComputePipelineRunDetailResponseSchema.parse(result.body);
  expect(detail.checkpoints.map(({ checkpoint }) => checkpoint)).toEqual(declared);

  await sql("UPDATE compute_pipeline_stamps SET declared = '[0]' WHERE id = ?1", stampId);
  const withoutOrder = await get(`pipeline/runs/${stampId}`);
  expect(withoutOrder.status).toBe(503);
  expect(withoutOrder.body).toMatchObject({ code: "release_unavailable" });
});

test("run detail logs a permanent release_recipe_mismatch for an unoffered version", async () => {
  const release = await admit(D2);
  await pointer("promote", D2);
  const id = await dataset();
  const { stampId } = await run(id);
  expect((await get(`pipeline/runs/${stampId}`)).status).toBe(200);
  await sql(
    "UPDATE compute_pipeline_stamps SET recipe_version = ?1, declared = ?2 WHERE id = ?3",
    floor.version,
    JSON.stringify(offered(release).checkpoints.map(({ checkpoint }) => checkpoint)),
    stampId,
  );
  const logs = await logged(async () => {
    expect(await get(`pipeline/runs/${stampId}`)).toEqual({
      status: 409,
      body: {
        code: "release_recipe_mismatch",
        error:
          "The run's bound release does not offer its recorded recipe version. This mismatch is permanent.",
      },
    });
  });
  expect(logs).toContain(`[compute-pipeline-grid] release_recipe_mismatch stamp=${stampId}`);
});

test("missing or unverified images spend no dataset cooldown or attempts", async () => {
  await fundPipelines(env);
  const retryable: string[] = [];
  for (const detail of ["image_missing", "image_unverified", "entry_failed"]) {
    const id = await dataset();
    const result = await run(id, "tapis");
    await sql(
      "UPDATE compute_jobs SET state = 'failed', ended_at = datetime('now'), failure_code = 'runtime_error', failure_detail = ?1 WHERE id = ?2",
      detail,
      result.jobId,
    );
    expect(await syncPipelineStamps(env)).toMatchObject({ failed: 1 });
    expect(await stamp(result.stampId)).toMatchObject({
      state: "failed",
      refusal_code: detail === "entry_failed" ? "runtime_error" : detail,
    });
    if (detail !== "entry_failed") retryable.push(id);
  }
  const dry = await pipelineDryRun(env, { recipe: FLOOR, limit: 20 });
  if (!dry.ok) throw new Error(dry.code);
  expect(dry.would_dispatch.map(({ dataset_id }) => dataset_id)).toEqual(retryable);
});
