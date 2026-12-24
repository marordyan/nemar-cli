/**
 * The runner queue through NEMAR's REAL routes (portable compute, card DM-07; ADR 0121 decisions 2, 4 and 6;
 * plan D2, D4 and D6): claim, heartbeat, complete, leases, deadlines, cancels and the settlement of an
 * `accounting = 'none'` job, over a real migrated database (bun:sqlite behind `realD1`, and Miniflare's D1
 * for the races), Miniflare's R2 and the real local S3 interface the presigned PUTs reach.
 *
 * THE RUNNER IS A CLIENT OF THE REAL ROUTES over a real loopback port: it claims, sends heartbeats, uploads
 * its outputs through the bundle-less outputs and complete routes WITH the lease header and its job token,
 * and completes. The only thing played is what a container would write (the launcher's three documents), built
 * from the launch specification the Worker answered, never from a number the Worker stored. NO NEMAR DECISION
 * IS STOOD IN FOR: rows are aged and states are set with SQL the tables accept, where a case is about what
 * the sweep does with a row in that shape.
 *
 * What is pinned, each group with the mutation that kills it named in its tests (the list is in the PR):
 *  (a) the claim: the winner test (50 races on both engines never give a job to two runners), a list of
 *      three, a misfit that is skipped, a dataset made private after dispatch, `runner_outdated`, the
 *      statement's predicates;
 *  (b) a whole run: claim, `started`, outputs through the routes under the lease, `uploading`, `complete`;
 *      finished, digest set, usage set, settled with charge 0, no ledger row, records copied, a repeat
 *      answers the same state, a stale lease is refused;
 *  (c) leases and deadlines: three unstarted expiries, a silent started job, outputs that completed, a
 *      revoked runner's job, a deadline, a cancel that reaches the runner;
 *  (d) security: a claim that outlived a revoke, a demotion or a deletion wins nothing; a cleared lease
 *      refuses the three launcher routes; a cleared nonce is minted again; every state, revoked and expiry of
 *      a cancel-requested job; the statements' text;
 *  (e) lifecycle: records that never landed are replayed, a waiting job's cancel ends in SQL and frees its
 *      tuple and its slot, the records copy, the two attention words, and a cancel-requested `unreported`
 *      row that DM-05's revoke left;
 *  (f) eligible dispatch: (a) the unsized test kills claiming an unsized stamp, (b) the fills-room test
 *      kills using Tapis room, (c) the recompute test kills ignoring none, (d) the held-tuple test kills
 *      removing the preflight hold, and (e) the unserved-pool test kills removing the no_runner stop.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import {
  RECIPE_INPUTS,
  RECIPE_TRAITS,
  findRecipe,
  jobByteBound,
  recipeRunsInput,
} from "../../shared/compute-recipes";
import {
  DEFAULT_COMPUTE_POLICY,
  LAUNCHER_FILES,
  type PipelineRecompute,
} from "../../shared/contract/compute";
import { ComputeStatusResponseSchema } from "../../shared/contract/compute-admin";
import {
  LaunchSpecSchema,
  decodeLaunchSpecEnv,
  launchStagedBytes,
} from "../../shared/contract/compute-launch";
import {
  RUNNER_LEASE_HEADER,
  RUNNER_PROTOCOL,
  RunnerClaimResponseSchema,
  RunnerCompleteResponseSchema,
  RunnerHeartbeatResponseSchema,
} from "../../shared/contract/compute-runner";
import { adminRoutes } from "../src/routes/admin";
import { computeRoutes } from "../src/routes/compute";
import { computeRunnerRoutes } from "../src/routes/compute-runners";
import { floorStoreSizes, recipeMemory } from "../src/services/compute-floor-memory";
import { getJob } from "../src/services/compute-jobs";
import { LAUNCH_DATASET_LIMITS, UNCOPIED_TERMINAL_SQL } from "../src/services/compute-lifecycle";
import { RUNNER_TERMINAL_TRANSITION_SQL } from "../src/services/compute-lifecycle";
import {
  PIPELINE_CANDIDATES_SQL,
  PIPELINE_CANDIDATES_SQL_NONPROD,
  RETRY_COOLDOWN_DAYS,
  dispatchPipelineJob,
  getStamp,
  pipelineDryRun,
  poolOfRecipe,
  recipeJobSpec,
  runnerCandidatesSql,
  syncPipelineStamps,
} from "../src/services/compute-pipeline";
import { dispatchRunnerEligible } from "../src/services/compute-pipeline-runner-queue";
import { recordKey, sha256Hex } from "../src/services/compute-records";
import {
  CLAIM_RUNNER_JOB_DISK_SQL,
  CLAIM_RUNNER_JOB_DISK_SQL_NONPROD,
  CLAIM_RUNNER_JOB_SQL,
  CLAIM_RUNNER_JOB_SQL_NONPROD,
  claimRunnerJobSql,
  claimRunnerJobs,
  completeRunnerJob,
  jobDiskBytes,
  jobSignalBytes,
  runnerVersionAtLeast,
  sweepRunnerLeases,
} from "../src/services/compute-runner-queue";
import {
  type RunnerPrincipal,
  exchangeRunnerSecret,
  registerRunner,
  resolveRunnerAccess,
} from "../src/services/compute-runners";
import { admitRelease, promoteRelease } from "../src/services/pipeline-release";
import type { Bindings, Variables } from "../src/types/bindings";
import { COMPUTE_KEYS, seedComputeUsers } from "./helpers/compute-app";
import {
  COMPUTE_RESET_BUDGET_MS,
  type ComputeHarness,
  startComputeHarness,
} from "./helpers/compute-harness";
import {
  type LifecycleFixture,
  RUNTIME_IMAGE,
  RUNTIME_IMAGE_DIGEST,
  startLifecycleFixture,
} from "./helpers/compute-lifecycle-fixture";
import { seedEegDataset, seedPipelinesAccount } from "./helpers/compute-pipeline-fixture";
import { roundTripD1, seedUser, setPolicy } from "./helpers/compute-seed";
import { wrapD1 } from "./helpers/d1";
import {
  type GithubCompareStandin,
  startGithubCompareStandin,
} from "./helpers/github-compare-standin";
import { CUDA_DIGEST, CUDA_REF } from "./helpers/recipe-version-fixture";
import { sizedServingIndex } from "./helpers/serving-index-fixture";

// --- The world ---------------------------------------------------------------------------------------

let fx: LifecycleFixture;
let ids: Record<keyof typeof COMPUTE_KEYS, number>;
let env: Bindings;
let base = "";
let server: ReturnType<typeof Bun.serve>;
const pending: Promise<unknown>[] = [];

/**
 * The two external services the Zarr source check reads (GitHub, and the serving copy's index), as one real
 * loopback server: the happy world is the tag and the index naming one commit. A Zarr dispatch runs in
 * `development` (the check honors its seams only outside production).
 */
let github: GithubCompareStandin;
const seams = globalThis as { NEMAR_GITHUB_API_URL?: string; NEMAR_ZARR_INDEX_BASE?: string };
const previousSeams = { github: seams.NEMAR_GITHUB_API_URL, index: seams.NEMAR_ZARR_INDEX_BASE };

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
app.route("/admin", adminRoutes);
app.route("/compute/runners", computeRunnerRoutes);
app.route("/compute", computeRoutes);
const handle = (req: Request, e: Bindings) =>
  app.fetch(req, e, {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext);

/** Wait for everything the routes handed to `waitUntil` (the records copy after a completion). */
const flush = async () => {
  while (pending.length > 0) await pending.shift();
};

beforeAll(async () => {
  fx = await startLifecycleFixture({ withD1: true });
  github = startGithubCompareStandin();
  seams.NEMAR_GITHUB_API_URL = github.url;
  seams.NEMAR_ZARR_INDEX_BASE = github.indexBase;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => handle(req, env),
  });
  base = `http://127.0.0.1:${server.port}`;
}, 120_000);

beforeEach(async () => {
  // What the last case handed to `waitUntil` runs against that case's database: let it end first.
  await flush();
  github?.reset();
  await fx.reset();
  ids = await seedComputeUsers(fx.harness.db);
  env = fx.env({ ENVIRONMENT: "development", COMPUTE_RUNNERS_ENABLED: "1", API_BASE_URL: base });
  await seedPipelinesAccount(env);
}, COMPUTE_RESET_BUDGET_MS);

afterAll(async () => {
  server?.stop(true);
  github?.stop();
  seams.NEMAR_GITHUB_API_URL = previousSeams.github;
  seams.NEMAR_ZARR_INDEX_BASE = previousSeams.index;
  await fx?.dispose();
}, 30_000);

/** A row or a JSON body read back by a case, whose fields the assertions name. */
// biome-ignore lint/suspicious/noExplicitAny: test rows and bodies are read field by field
type Loose = Record<string, any>;

const sql = (statement: string, ...binds: unknown[]) =>
  env.DB.prepare(statement)
    .bind(...binds)
    .run();
const row = async (id: string) =>
  (await env.DB.prepare("SELECT * FROM compute_jobs WHERE id = ?1")
    .bind(id)
    .first<Loose>()) as Loose;
const count = async (statement: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(statement)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n ?? 0;

// --- Seeds ---------------------------------------------------------------------------------------------

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/**
 * The minutes a job of the Zarr input is sized for: the registry's, so a number the owner adjusts there is
 * the number these cases age by (the runner's deadline is these minutes plus a 15-minute grace).
 */
const FLOOR_MINUTES = (findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>)
  .minutes;
let seq = 0;

/** A public EEG dataset with a ready Zarr serving copy, and its id. */
async function dataset(e: Bindings = env, owner?: number): Promise<string> {
  const id = `nm${String(1000 + ++seq).padStart(6, "0")}`;
  await seedEegDataset(e, id, { owner });
  github.tag(id, "v1.0.0", COMMIT);
  github.index(id, sizedServingIndex(COMMIT));
  await e.DB.prepare(
    "UPDATE datasets SET zarr_source_commit = ?1, zarr_status = 'ready', zarr_store_count = 3 WHERE dataset_id = ?2",
  )
    .bind(COMMIT, id)
    .run();
  return id;
}

/** A runner job dispatched the way an administrator dispatches one: stamp, job, records. Its id. */
async function dispatch(e: Bindings = env, datasetId?: string): Promise<string> {
  const id = datasetId ?? (await dataset(e));
  const admin = ids?.admin ?? 1;
  const r = await dispatchPipelineJob(e, {
    recipe: "nemar-floor",
    datasetId: id,
    actor: { kind: "admin", userId: admin },
    executor: "runner",
  });
  if (!r.ok) throw new Error(`could not dispatch: ${r.code}`);
  return r.jobId;
}

const REGISTRATION = {
  name: "lab_a_cpu",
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
} as const;

interface Runner {
  id: string;
  token: string;
  principal: RunnerPrincipal;
}

/** A registered runner with an access token: the owner's registration and the runner's exchange, as production does them. */
async function runner(
  e: Bindings = env,
  over: Record<string, unknown> = {},
  owner: number = ids.owner,
): Promise<Runner> {
  const body = { ...REGISTRATION, name: `runner_${++seq}`, ...over } as Parameters<
    typeof registerRunner
  >[2];
  const { runnerId, secret } = await registerRunner(e.DB, owner, body);
  void secret;
  const issued = await exchangeRunnerSecret(e.DB, runnerId, "0.1.0");
  if (!issued) throw new Error("no token");
  const access = await resolveRunnerAccess(e.DB, issued.accessToken);
  if (access.kind !== "ok") throw new Error("no access");
  return { id: runnerId, token: issued.accessToken, principal: access.runner };
}

describe("the promoted Zarr runner queue", () => {
  const recipe = "nemar-floor";
  const releaseVersion = "9.9.9-test";
  const limit = 10;
  let harness: ComputeHarness | undefined;

  afterEach(async () => {
    await harness?.dispose();
    harness = undefined;
  }, 30_000);

  async function world(recompute: PipelineRecompute | null = "all", registered = true) {
    harness = await startComputeHarness({ withD1: true });
    const db = harness.d1 as D1Database;
    const e = harness.env({
      DB: db,
      ENVIRONMENT: "development",
      COMPUTE_ENABLED: "1",
      COMPUTE_RUNNERS_ENABLED: "1",
      COMPUTE_RUNTIME_IMAGE: RUNTIME_IMAGE,
      API_BASE_URL: base,
    });
    const owner = await seedUser(db, { role: "owner" });
    const actor = { kind: "admin", userId: owner } as const;
    await seedPipelinesAccount(e);
    // A Tapis room read would stop at zero. The runner queue has three slots.
    await setPolicy(db, owner, {
      pipelines: { ...DEFAULT_COMPUTE_POLICY.pipelines, dailyJobCap: 0 },
      runners: { maxLiveJobs: { cpu: 3, gpu: 8 } },
    });
    const digest = `sha256:${"f1".repeat(32)}`;
    const manifestRaw = await Bun.file(
      new URL("../../test/fixtures/pipeline-release/engine-unseen.print.txt", import.meta.url),
    ).text();
    await admitRelease(e, {
      ref: `ghcr.io/nemarorg/nemar-python@${digest}`,
      manifestRaw,
      release: "0.1.12-test",
      userId: owner,
      apply: true,
    });
    const promote = (scope: PipelineRecompute) =>
      promoteRelease(e, owner, { cuda: digest, recompute: scope, accept: true, apply: true });
    if (recompute !== null) await promote(recompute);
    if (registered) await runner(e, {}, owner);
    const seed = () => dataset(e, owner);
    const dispatchQueue = () => dispatchRunnerEligible(e, { recipe, limit, actor });
    const snapshot = async () => {
      const jobs = await db
        .prepare(
          `SELECT s.dataset_id, s.input, s.recipe_version, j.id, j.executor, j.accounting, j.memory_mb, j.state
         FROM compute_jobs j JOIN compute_pipeline_stamps s ON s.job_id = j.id ORDER BY s.dataset_id`,
        )
        .all<{ dataset_id: string; id: string; memory_mb: number; state: string }>();
      return jobs.results;
    };
    return { db, e, actor, seed, dispatchQueue, promote, snapshot };
  }

  async function unsizedDataset(seed: () => Promise<string>) {
    const id = await seed();
    github.index(id, {
      source_commit: COMMIT,
      store_count: 1,
      stores: [{ groups: [{ modality: "EEG" }] }],
    });
    return id;
  }

  test("fills runner room in ID order, regardless of Tapis caps, and refills a freed slot", async () => {
    const { db, e, seed, dispatchQueue, snapshot } = await world();
    const unsized = await unsizedDataset(seed);
    const datasets: string[] = [];
    for (let i = 0; i < 5; i++) datasets.push(await seed());
    const namedMemory = [];
    for (const datasetId of datasets.slice(0, 3)) {
      const dry = await pipelineDryRun(e, { recipe, datasetId, executor: "runner" });
      if (!dry.ok) throw new Error(dry.code);
      namedMemory.push(dry.would_dispatch[0]?.memory_mb);
    }
    expect(await dispatchQueue()).toMatchObject({
      dispatched: 3,
      stoppedBy: "live_cap",
      skipped: { index_unsized: 1 },
      room: { live_cap: 3, live_left: 3 },
    });
    const first = await snapshot();
    expect(first.map(({ dataset_id }) => dataset_id)).toEqual(datasets.slice(0, 3));
    expect(first.map(({ memory_mb }) => memory_mb)).toEqual(namedMemory);
    for (const job of first) {
      expect(job).toMatchObject({
        executor: "runner",
        accounting: "none",
        input: "zarr",
        recipe_version: releaseVersion,
      });
    }
    expect(await dispatchQueue()).toMatchObject({
      dispatched: 0,
      stoppedBy: "live_cap",
      room: { live_left: 0 },
    });
    // Finish the job and its stamp so the next slot belongs to the next dataset.
    await db.batch([
      db.prepare("UPDATE compute_jobs SET state = 'finished' WHERE id = ?1").bind(first[0]?.id),
      db
        .prepare("UPDATE compute_pipeline_stamps SET state = 'succeeded' WHERE job_id = ?1")
        .bind(first[0]?.id),
    ]);
    expect(await dispatchQueue()).toMatchObject({
      dispatched: 1,
      stoppedBy: "live_cap",
      skipped: { index_unsized: 1 },
    });
    expect((await snapshot()).map(({ dataset_id }) => dataset_id)).toEqual(datasets.slice(0, 4));
    expect(
      await db
        .prepare("SELECT id FROM compute_pipeline_stamps WHERE dataset_id = ?1")
        .bind(unsized)
        .first(),
    ).toBeNull();
  }, 30_000);

  test("skips the unsized index on every attempt without claiming a stamp", async () => {
    const { db, seed, dispatchQueue } = await world();
    const id = await unsizedDataset(seed);
    for (let i = 0; i < 2; i++) {
      expect(await dispatchQueue()).toMatchObject({
        dispatched: 0,
        skipped: { index_unsized: 1 },
        results: [],
      });
      expect(
        await db
          .prepare("SELECT id FROM compute_pipeline_stamps WHERE dataset_id = ?1")
          .bind(id)
          .first(),
      ).toBeNull();
    }
  }, 30_000);

  test("pages past eleven unsized indexes to dispatch three jobs in ID order", async () => {
    const { db, seed, dispatchQueue, snapshot } = await world();
    for (let i = 0; i < 11; i++) await unsizedDataset(seed);
    const sized = [await seed(), await seed(), await seed()];
    expect(await dispatchQueue()).toMatchObject({
      dispatched: 3,
      stoppedBy: "live_cap",
      skipped: { index_unsized: 11 },
    });
    expect((await snapshot()).map(({ dataset_id }) => dataset_id)).toEqual(sized);
    expect(
      await db.prepare("SELECT id FROM compute_pipeline_stamps WHERE state = 'refused'").first(),
    ).toBeNull();
  }, 30_000);

  test("stops after reading 50 serving indexes even when none size a job", async () => {
    const { seed, dispatchQueue, snapshot } = await world();
    for (let i = 0; i < 50; i++) await unsizedDataset(seed);
    await seed();
    expect(await dispatchQueue()).toMatchObject({
      dispatched: 0,
      skipped: { index_unsized: 50 },
      stoppedBy: "scan_budget",
    });
    expect(await snapshot()).toEqual([]);
  }, 30_000);

  test("counts a memory refusal without duplicating its stamp and retries with a larger runner", async () => {
    const { db, e, actor, seed, dispatchQueue, snapshot } = await world();
    const oversized = await seed();
    github.index(oversized, sizedServingIndex(COMMIT, { channels: 46, samples: 21_595_500 }));
    for (let i = 0; i < 2; i++) {
      expect(await dispatchQueue()).toMatchObject({
        dispatched: 0,
        skipped: { needs_runner_memory: 1 },
      });
    }
    const refusals = await db
      .prepare("SELECT state, refusal_code FROM compute_pipeline_stamps WHERE dataset_id = ?")
      .bind(oversized)
      .all();
    expect(refusals.results).toEqual([{ state: "refused", refusal_code: "needs_runner_memory" }]);
    await runner(e, { memory_mb: 128_000 }, actor.userId);
    expect(await dispatchQueue()).toMatchObject({ dispatched: 1, skipped: {} });
    expect((await snapshot()).map(({ dataset_id }) => dataset_id)).toEqual([oversized]);
  }, 30_000);

  test("an unserved pool stops with no_runner before writing anything", async () => {
    const { db, seed, dispatchQueue, snapshot } = await world("all", false);
    await seed();
    expect(await dispatchQueue()).toMatchObject({
      dispatched: 0,
      stoppedBy: "no_runner",
      results: [],
    });
    expect(await snapshot()).toEqual([]);
    expect(await db.prepare("SELECT id FROM compute_pipeline_stamps").first()).toBeNull();
  }, 30_000);

  test("honors recompute none, then new and all over a previously succeeded Zarr dataset", async () => {
    const { db, e, actor, seed, dispatchQueue, promote, snapshot } = await world(null);
    const covered = await seed();
    const previous = await dispatchPipelineJob(e, {
      recipe,
      datasetId: covered,
      actor,
      executor: "runner",
    });
    if (!previous.ok) throw new Error(previous.code);
    await db.batch([
      db.prepare("UPDATE compute_jobs SET state = 'finished' WHERE id = ?1").bind(previous.jobId),
      db
        .prepare("UPDATE compute_pipeline_stamps SET state = 'succeeded' WHERE id = ?1")
        .bind(previous.stampId),
    ]);
    const fresh = await seed();
    await promote("none");
    expect(await dispatchQueue()).toMatchObject({ dispatched: 0, stoppedBy: "recompute_none" });
    expect((await snapshot()).map(({ dataset_id }) => dataset_id)).toEqual([covered]);
    await promote("new");
    expect(await dispatchQueue()).toMatchObject({ dispatched: 1 });
    expect((await snapshot()).map(({ dataset_id }) => dataset_id)).toEqual([covered, fresh]);
    await promote("all");
    expect(await dispatchQueue()).toMatchObject({ dispatched: 1 });
    expect((await snapshot()).map(({ dataset_id }) => dataset_id)).toEqual([
      covered,
      covered,
      fresh,
    ]);
  }, 30_000);

  test("a held Zarr tuple ends the queue before it reads room or attempts a dataset", async () => {
    const { db, seed, dispatchQueue, snapshot } = await world();
    const id = await seed();
    const failed = await seed();
    expect(await dispatchQueue()).toMatchObject({ dispatched: 2 });
    await db
      .prepare(
        "UPDATE compute_pipeline_stamps SET state = 'failed', refusal_code = 'tuple_mismatch' WHERE dataset_id = ?1",
      )
      .bind(id)
      .run();
    await db
      .prepare(
        "UPDATE compute_jobs SET state = 'cancelled' WHERE id = (SELECT job_id FROM compute_pipeline_stamps WHERE dataset_id = ?)",
      )
      .bind(failed)
      .run();
    await seed();
    expect(await dispatchQueue()).toMatchObject({
      dispatched: 0,
      stoppedBy: "registry_drift",
      room: null,
      results: [],
    });
    expect(await snapshot()).toHaveLength(2);
    expect(
      await db
        .prepare("SELECT state FROM compute_pipeline_stamps WHERE dataset_id = ?")
        .bind(failed)
        .first(),
    ).toMatchObject({ state: "failed" });
  }, 30_000);

  test("racing runner queues cannot exceed the live INSERT guard", async () => {
    const { seed, dispatchQueue, snapshot } = await world();
    for (let i = 0; i < 6; i++) await seed();
    const runs = await Promise.all([dispatchQueue(), dispatchQueue()]);
    const jobs = await snapshot();
    expect(jobs).toHaveLength(3);
    expect(jobs.every(({ state }) => state === "created")).toBe(true);
    expect(runs.reduce((sum, run) => sum + run.dispatched, 0)).toBe(jobs.length);
    expect(runs.map(({ stoppedBy }) => stoppedBy)).toContain("over_concurrency");
  }, 30_000);

  test("pins both Tapis candidate statements with the shared failure policy", () => {
    const hash = (sql: string) => new Bun.CryptoHasher("sha256").update(sql).digest("hex");
    expect(hash(PIPELINE_CANDIDATES_SQL)).toBe(
      "018c7ae526652b00b423a44d21ac5b1cc6d764e5e697d9fb6cfbd9f89276896a",
    );
    expect(hash(PIPELINE_CANDIDATES_SQL_NONPROD)).toBe(
      "6c41463a8fb5b792694e267497729b66f968ca0db3badb56d8b42500064f3b94",
    );
  });

  test("the Zarr candidate statements seek into the stamps index in both scopes", async () => {
    const { db, seed } = await world();
    await seed();
    for (const ENVIRONMENT of ["production", "development"] as const) {
      for (const scope of ["all", "new"] as const) {
        const statement = runnerCandidatesSql({ ENVIRONMENT }, scope);
        const { results } = await db
          .prepare(`EXPLAIN QUERY PLAN ${statement}`)
          .bind(
            "",
            recipe,
            releaseVersion,
            "eegprep@9.9.9",
            limit,
            "-7 days",
            3,
            "zarr",
            ...(scope === "new" ? ["[]"] : []),
          )
          .all<{ detail: string }>();
        const stampAliases = scope === "new" ? ["s", "n", "f", "c", "r"] : ["s", "n", "f", "c"];
        const plan = results.map(({ detail }) => detail);
        for (const alias of stampAliases) {
          expect(plan.some((line) => line.startsWith(`SEARCH ${alias} USING INDEX `))).toBe(true);
          expect(plan.some((line) => line.startsWith(`SCAN ${alias}`))).toBe(false);
        }
        console.info(`EXPLAIN runner candidates (${ENVIRONMENT}, ${scope}): ${plan.join(" | ")}`);
      }
    }
  }, 30_000);
});

interface Reply {
  status: number;
  body: Loose;
}

async function post(path: string, token: string | null, body: unknown): Promise<Reply> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Loose = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body: parsed };
}

const CLAIM = (free_slots: number, over: Record<string, unknown> = {}) => ({
  protocol: RUNNER_PROTOCOL,
  free_slots,
  runtimes: ["docker"],
  arch: "amd64",
  runner_version: "0.1.0",
  ...over,
});

const claim = (r: Runner, n = 1, over: Record<string, unknown> = {}) =>
  post("/compute/runners/claim", r.token, CLAIM(n, over));
const heartbeat = (r: Runner, job_id: string, lease_id: string, phase: "started" | "uploading") =>
  post("/compute/runners/heartbeat", r.token, { job_id, lease_id, phase });
const complete = (
  r: Runner,
  job_id: string,
  lease_id: string,
  over: Record<string, unknown> = {},
) =>
  post("/compute/runners/complete", r.token, {
    job_id,
    lease_id,
    exit_number: 0,
    launcher_failure_code: null,
    launcher_detail: null,
    usage: { wall_seconds: 120, cpu_seconds: 400, max_rss_mb: 2048 },
    usage_partial: false,
    scratch_discarded: true,
    ...over,
  });

type Claimed = { id: string; lease_id: string; launch_spec_env: string; lease_expires_at: string };

/** Claim one job and return its entry (and fail the case if the answer is not one entry). */
async function claimOne(r: Runner): Promise<Claimed> {
  const res = await claim(r, 1);
  expect(res.status).toBe(200);
  const parsed = RunnerClaimResponseSchema.parse(res.body);
  expect(parsed.jobs).toHaveLength(1);
  return parsed.jobs[0] as unknown as Claimed;
}

/** A job dispatched and claimed, and the runner that holds it. */
async function claimed(over: Record<string, unknown> = {}) {
  const r = await runner(env, over);
  const jobId = await dispatch();
  const entry = await claimOne(r);
  expect(entry.id).toBe(jobId);
  return { r, jobId, entry };
}

const sha = async (text: string) => sha256Hex(new TextEncoder().encode(text));

interface Uploaded {
  outputs: number;
  puts: number[];
  complete: number;
}

/**
 * What the runner's launcher does with the routes, from the launch specification the Worker answered: the
 * outputs call, the presigned PUTs, the complete call. `lease` is the `X-Compute-Lease` value sent (null: no
 * header). Never asserts: a refusal is a status the case reads.
 */
async function uploadAs(
  entry: Claimed,
  o: {
    lease?: string | null;
    files?: Array<{ path: string; content: string }>;
    /** Declare and upload, but never call outputs-complete (a runner that went silent first). */
    skipComplete?: boolean;
    /** The image digest the launcher records (the job's own for a recipe that pins another image). */
    imageDigest?: string;
    /** The runner's device decision, which the launcher records only when one was made. */
    device?: Record<string, unknown>;
    /** Fields of `result.json` that differ from a clean end (a failure the launcher recorded). */
    result?: Record<string, unknown>;
  } = {},
): Promise<Uploaded> {
  const decoded = decodeLaunchSpecEnv(entry.launch_spec_env);
  if (!decoded.ok) throw new Error("the launcher would refuse the launch specification");
  const spec = LaunchSpecSchema.parse(JSON.parse(decoded.text));
  const files = o.files ?? [{ path: "report.txt", content: "the report" }];
  const enc = new TextEncoder();
  const launcherText: Record<string, string> = {
    [LAUNCHER_FILES.result]: JSON.stringify({
      job_id: entry.id,
      failure_code: null,
      detail: null,
      exit_number: 0,
      entry_exit_code: 0,
      ...o.result,
    }),
    [LAUNCHER_FILES.provenance]: JSON.stringify({
      job_id: entry.id,
      // What the launcher hashed: the text it decoded, never a number the Worker stored.
      launch_spec_digest: await sha(decoded.text),
      bundle_digest: null,
      image: { uri: spec.image.uri, digest: o.imageDigest ?? RUNTIME_IMAGE_DIGEST },
      runtime_version: "queue-test 1.0",
      staging: [],
      timings: { run: 1 },
      slurm_job_id: null,
      entry_exit_code: 0,
      ...(o.device === undefined ? {} : { device: o.device }),
    }),
    [LAUNCHER_FILES.manifest]: JSON.stringify({
      job_id: entry.id,
      files: await Promise.all(
        files.map(async (f) => ({
          path: f.path,
          size: enc.encode(f.content).length,
          sha256: await sha(f.content),
        })),
      ),
    }),
    [LAUNCHER_FILES.log]: "launcher log line\n",
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Compute-Job-Token": spec.job_token,
  };
  const lease = o.lease === undefined ? entry.lease_id : o.lease;
  if (lease !== null) headers[RUNNER_LEASE_HEADER] = lease;
  const outputsRes = await fetch(`${spec.api_base}/compute/jobs/${entry.id}/outputs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      outputs: await Promise.all(
        files.map(async (f) => ({
          path: f.path,
          size: enc.encode(f.content).length,
          sha256: await sha(f.content),
        })),
      ),
      launcher: Object.values(LAUNCHER_FILES).map((name) => ({
        name,
        size: enc.encode(launcherText[name] as string).length,
      })),
    }),
  });
  const result: Uploaded = { outputs: outputsRes.status, puts: [], complete: 0 };
  if (outputsRes.status === 200) {
    const { uploads } = (await outputsRes.json()) as {
      uploads: Array<{ path: string; url: string }>;
    };
    for (const u of uploads) {
      const content = u.path.startsWith("outputs/")
        ? (files.find((f) => `outputs/${f.path}` === u.path)?.content as string)
        : (launcherText[u.path.replace("launcher/", "")] as string);
      const put = await fetch(u.url, { method: "PUT", body: enc.encode(content) });
      result.puts.push(put.status);
    }
  } else {
    await outputsRes.text();
  }
  if (o.skipComplete) return result;
  const completeRes = await fetch(`${spec.api_base}/compute/jobs/${entry.id}/outputs/complete`, {
    method: "POST",
    headers,
  });
  result.complete = completeRes.status;
  await completeRes.text();
  return result;
}

const age = (id: string, column: string, modifier: string) =>
  sql(`UPDATE compute_jobs SET ${column} = datetime('now', ?2) WHERE id = ?1`, id, modifier);

/** The admin routes, as an owner or an administrator. */
async function admin(
  method: "GET" | "POST",
  path: string,
  who: "owner" | "admin" = "admin",
  body?: unknown,
) {
  const res = await handle(
    new Request(`http://api.test/admin${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${COMPUTE_KEYS[who]}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  const text = await res.text();
  let parsed: Loose = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body: parsed };
}

const revokeRunner = (id: string) => admin("POST", `/compute/runners/${id}/revoke`, "owner", {});

/** A real bucket that fails its next `n` writes, as an outage of the store would. */
const failing = (n: number): R2Bucket => {
  let left = n;
  const real = fx.harness.records;
  return {
    put: async (key: string, value: unknown, options?: unknown) => {
      if (left-- > 0) throw new Error("the store is down");
      return real.put(key, value as ArrayBuffer, options as Parameters<R2Bucket["put"]>[2]);
    },
    get: (key: string) => real.get(key),
    head: (key: string) => real.head(key),
    delete: (key: string) => real.delete(key),
    list: (o?: Parameters<R2Bucket["list"]>[0]) => real.list(o),
  } as unknown as R2Bucket;
};

// --- (a) The claim -----------------------------------------------------------------------------------------

describe("the claim", () => {
  test.each([{}, { free_disk_bytes: 100 * 1024 ** 3 }])(
    "a revoked waiting digest is skipped without reordering other jobs (%j)",
    async (disk) => {
      const revoked = await dispatch();
      const alternative = `sha256:${"f".repeat(64)}`;
      const nonRevoked = {
        ...env,
        COMPUTE_RUNTIME_IMAGE: CUDA_REF.replace(CUDA_DIGEST, alternative),
      };
      const first = await dispatch(nonRevoked);
      const second = await dispatch(nonRevoked);
      await age(revoked, "created_at", "-3 minutes");
      await age(first, "created_at", "-2 minutes");
      await age(second, "created_at", "-1 minutes");
      const by = await runner();
      const policy = (revoked: string[]) => ({
        pipelines: { ...DEFAULT_COMPUTE_POLICY.pipelines, revoked },
      });
      await setPolicy(env.DB, ids.owner, policy([RUNTIME_IMAGE_DIGEST]));
      const picked = RunnerClaimResponseSchema.parse((await claim(by, 3, disk)).body);
      expect(picked.jobs.map(({ id }) => id)).toEqual([first, second]);
      expect(await row(revoked)).toMatchObject({
        state: "created",
        runner_claimed_at: null,
        claim_attempts: 0,
      });
      await setPolicy(env.DB, ids.owner, policy([]));
      const next = RunnerClaimResponseSchema.parse((await claim(by, 1, disk)).body);
      expect(next.jobs.map(({ id }) => id)).toEqual([revoked]);
    },
  );

  test.each([undefined, 100 * 1024 ** 3])(
    "a revocation committed between claim statements stops the next lease (disk %s)",
    async (disk) => {
      const by = await runner();
      const first = await dispatch();
      const waiting = await dispatch();
      await age(first, "created_at", "-2 minutes");
      await age(waiting, "created_at", "-1 minutes");
      let claims = 0;
      const db = wrapD1(env.DB, async (query) => {
        if (query.includes("claim_attempts = claim_attempts + 1") && ++claims === 2)
          await setPolicy(env.DB, ids.owner, {
            pipelines: { ...DEFAULT_COMPUTE_POLICY.pipelines, revoked: [RUNTIME_IMAGE_DIGEST] },
          });
      });
      const answered = await claimRunnerJobs({ ...env, DB: db }, by.principal, 2, disk);
      expect(answered.jobs.map(({ id }) => id)).toEqual([first]);
      expect(await row(waiting)).toMatchObject({ state: "created", runner_claimed_at: null });
    },
  );

  test("an unreadable policy leaves every job unclaimed even without a free-disk figure", async () => {
    const by = await runner();
    const id = await dispatch();
    await env.DB.prepare("INSERT INTO compute_policy (policy_json, set_by) VALUES ('{}', ?1)")
      .bind(ids.owner)
      .run();
    const result = await claim(by);
    expect(result.status).toBe(200);
    expect(RunnerClaimResponseSchema.parse(result.body).jobs).toEqual([]);
    expect(await row(id)).toMatchObject({
      state: "created",
      runner_claimed_at: null,
      claim_attempts: 0,
    });
  });

  test("answers the lease, the specification and the image, and records the claim (MUTATION: drop the launch digest write)", async () => {
    const r = await runner();
    const jobId = await dispatch();
    const res = await claim(r, 1);
    expect(res.status).toBe(200);
    const parsed = RunnerClaimResponseSchema.parse(res.body);
    expect(parsed.min_runner_version).toBe("0.1.0");
    expect(parsed.jobs).toHaveLength(1);
    const entry = parsed.jobs[0] as unknown as Claimed & {
      image: { digest: string };
      cores: number;
      memory_mb: number;
      minutes: number;
    };
    expect(entry).toMatchObject({ id: jobId, cores: 4, memory_mb: 16384, minutes: FLOOR_MINUTES });
    expect(entry.image.digest).toBe(RUNTIME_IMAGE_DIGEST);
    const job = await row(jobId);
    expect(job).toMatchObject({
      state: "created",
      runner_id: r.id,
      runner_backend: "local",
      lease_id: entry.lease_id,
      claim_attempts: 1,
      executor: "runner",
      accounting: "none",
    });
    expect(job.runner_claimed_at).not.toBeNull();
    expect(job.lease_expires_at).not.toBeNull();
    // The digest is the SHA-256 of the specification TEXT the runner decodes from what it was answered.
    const decoded = decodeLaunchSpecEnv(entry.launch_spec_env);
    expect(decoded.ok).toBe(true);
    expect(job.launch_spec_digest).toBe(await sha((decoded as { text: string }).text));
    // Nothing waits for the same runner any more.
    expect(RunnerClaimResponseSchema.parse((await claim(r, 1)).body).jobs).toHaveLength(0);
  });

  test("a claim for three slots with three fitting jobs answers three distinct jobs with three distinct leases", async () => {
    const r = await runner();
    const wanted = [await dispatch(), await dispatch(), await dispatch()];
    // `created_at` has one-second resolution: make the order they were made in a fact of the rows.
    for (const [i, id] of wanted.entries()) await age(id, "created_at", `-${3 - i} minutes`);
    const res = await claim(r, 3);
    const jobs = RunnerClaimResponseSchema.parse(res.body).jobs as unknown as Claimed[];
    expect(new Set(jobs.map((j) => j.id))).toEqual(new Set(wanted));
    expect(new Set(jobs.map((j) => j.lease_id)).size).toBe(3);
    // The oldest first: the order they were made in.
    expect(jobs.map((j) => j.id)).toEqual(wanted);
  });

  test("a job the runner cannot hold is not claimed, and does not block a newer one that fits (MUTATION: drop the cores term)", async () => {
    const small = await runner(env, { cores: 2 });
    const big = await runner();
    const jobId = await dispatch();
    expect(RunnerClaimResponseSchema.parse((await claim(small, 1)).body).jobs).toHaveLength(0);
    expect((await row(jobId)).runner_id).toBeNull();
    expect((await claimOne(big)).id).toBe(jobId);
    // A memory misfit and a GPU misfit likewise.
    const lean = await runner(env, { memory_mb: 1000 });
    await dispatch();
    expect(RunnerClaimResponseSchema.parse((await claim(lean, 1)).body).jobs).toHaveLength(0);
  });

  test("a runner of another pool claims nothing", async () => {
    const gpu = await runner(env, { pool: "gpu", gpus: 1 });
    await dispatch();
    expect(RunnerClaimResponseSchema.parse((await claim(gpu, 1)).body).jobs).toHaveLength(0);
  });

  test("a dataset made private after dispatch is not claimed, and its waiting job is ended by the sweep the claim runs (MUTATION: drop the eligibility term)", async () => {
    const r = await runner();
    const id = await dataset();
    const jobId = await dispatch(env, id);
    await sql("UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1", id);
    // Past the sweep's minimum age (a job seconds old may still be linking its stamp).
    await age(jobId, "created_at", "-11 minutes");
    expect(RunnerClaimResponseSchema.parse((await claim(r, 1)).body).jobs).toHaveLength(0);
    expect((await row(jobId)).runner_id).toBeNull();
    // The claim route's own sweep already ended it: a second sweep finds nothing.
    expect(await sweepRunnerLeases(env)).toMatchObject({ ineligible: 0 });
    expect(await row(jobId)).toMatchObject({
      state: "failed",
      failure_detail: "dataset_ineligible",
    });
  });

  test("a job whose cancel is recorded, or whose claims are used up, is not claimed", async () => {
    const r = await runner();
    const a = await dispatch();
    const b = await dispatch();
    await sql("UPDATE compute_jobs SET cancel_requested_at = datetime('now') WHERE id = ?1", a);
    await sql("UPDATE compute_jobs SET claim_attempts = 3 WHERE id = ?1", b);
    expect(RunnerClaimResponseSchema.parse((await claim(r, 2)).body).jobs).toHaveLength(0);
  });

  test("an outdated runner is refused runner_outdated before anything is claimed; another protocol is its own word; a bad body is invalid_body", async () => {
    const r = await runner();
    await dispatch();
    const old = await claim(r, 1, { runner_version: "0.0.9" });
    expect([old.status, old.body.error]).toEqual([426, "runner_outdated"]);
    const other = await post(
      "/compute/runners/claim",
      r.token,
      CLAIM(1, { protocol: "nemar.runner.v2" }),
    );
    expect([other.status, other.body.error]).toEqual([426, "protocol_unsupported"]);
    const bad = await post("/compute/runners/claim", r.token, CLAIM(0));
    expect([bad.status, bad.body.error]).toEqual([400, "invalid_body"]);
    const extra = await post("/compute/runners/claim", r.token, { ...CLAIM(1), surprise: 1 });
    expect([extra.status, extra.body.error]).toEqual([400, "invalid_body"]);
    expect(await count("SELECT COUNT(*) AS n FROM compute_jobs WHERE runner_id IS NOT NULL")).toBe(
      0,
    );
    const none = await post("/compute/runners/claim", null, CLAIM(1));
    expect([none.status, none.body.error]).toEqual([401, "runner_unknown"]);
  });

  test("the version rule: at least 0.1.0, a pre-release below its release", () => {
    expect(runnerVersionAtLeast("0.1.0")).toBe(true);
    expect(runnerVersionAtLeast("0.1.1")).toBe(true);
    expect(runnerVersionAtLeast("1.0.0")).toBe(true);
    expect(runnerVersionAtLeast("0.0.9")).toBe(false);
    expect(runnerVersionAtLeast("0.1.0-rc1")).toBe(false);
    expect(runnerVersionAtLeast("0.2.0-rc1")).toBe(true);
    expect(runnerVersionAtLeast("not a version")).toBe(false);
  });

  test("the statement carries every predicate, literally, for the picked row AND the row written (MUTATION: delete any one)", () => {
    const s = CLAIM_RUNNER_JOB_SQL;
    // The terms of `claimable`: each is there twice, once over the subselect's `j` and once over the outer row.
    for (const alias of ["j", "compute_jobs"]) {
      for (const term of [
        `${alias}.executor = 'runner'`,
        `${alias}.accounting = 'none'`,
        `${alias}.state = 'created'`,
        `${alias}.runner_claimed_at IS NULL`,
        `${alias}.records_written_at IS NOT NULL`,
        `${alias}.cancel_requested_at IS NULL`,
        `${alias}.claim_attempts < ?5`,
        `${alias}.pool = ?6`,
        `+ ${alias}.cores_per_node <= ?7`,
        `+ COALESCE(${alias}.memory_mb, 0) <= ?8`,
        `+ ${alias}.gpus <= ?9`,
        `WHERE s.job_id = ${alias}.id AND d.status = 'active'`,
      ]) {
        expect([alias, term, s.includes(term)]).toEqual([alias, term, true]);
      }
    }
    for (const term of [
      "FROM compute_runners r JOIN users u ON u.id = r.registered_by",
      "r.revoked_at IS NULL",
      "u.role = 'owner' AND u.status = 'approved' AND u.deleted_at IS NULL",
      "d.visibility = 'public'",
      "d.anonymous = 0",
      "ORDER BY j.created_at ASC",
      "l.runner_id = ?1",
    ]) {
      expect(s).toContain(term);
    }
  });
});

// --- The race ---------------------------------------------------------------------------------------------------

describe("two runners racing for one job", () => {
  const worlds = () => [
    {
      name: "bun:sqlite",
      d1: fx.env().DB,
      racing: (e: Bindings) => ({ ...e, DB: roundTripD1(e.DB) }),
    },
    { name: "Miniflare D1", d1: fx.harness.d1 as D1Database, racing: (e: Bindings) => e },
  ];
  for (const which of [0, 1]) {
    test(`50 rounds never give a job to both [${which === 0 ? "bun:sqlite" : "Miniflare D1"}] (MUTATION: drop runner_claimed_at IS NULL from the claim)`, async () => {
      const w = worlds()[which] as ReturnType<typeof worlds>[number];
      const e = fx.env({
        ENVIRONMENT: "development",
        DB: w.d1,
        COMPUTE_RUNNERS_ENABLED: "1",
        API_BASE_URL: base,
      });
      if (which === 1) {
        await seedPipelinesAccount(e, { reuse: true });
      }
      const owner = which === 0 ? ids.owner : await seedUser(w.d1, { role: "owner" });
      // Room for every round: a runner is handed only what its registered capacity still holds.
      const big = { cores: 256, memory_mb: 16_777_216 };
      const a = await runner(e, big, owner);
      const b = await runner(e, big, owner);
      const racing = w.racing(e);
      let rounds = 0;
      for (let i = 0; i < 50; i++) {
        const jobId = await dispatch(e);
        const [x, y] = await Promise.all([
          claimRunnerJobs(racing, a.principal, 1),
          claimRunnerJobs(racing, b.principal, 1),
        ]);
        expect(x.jobs.length + y.jobs.length).toBe(1);
        const job = (await getJob(e.DB, jobId)) as NonNullable<Awaited<ReturnType<typeof getJob>>>;
        expect(job.claim_attempts).toBe(1);
        expect([a.id, b.id]).toContain(job.runner_id as string);
        const winner = x.jobs.length === 1 ? x.jobs[0] : y.jobs[0];
        expect(job.lease_id).toBe(winner?.lease_id as string);
        rounds++;
      }
      expect(rounds).toBe(50);
    }, 240_000);
  }
});

// --- (b) A whole run ----------------------------------------------------------------------------------------------

describe("one job's whole run through the routes", () => {
  test("claim, started, outputs under the lease, uploading, complete: finished, settled with charge 0, no ledger, records copied (MUTATION: write a ledger row, or drop settled_final_at from the stamp)", async () => {
    const r = await runner();
    const jobId = await dispatch();
    const entry = await claimOne(r);
    const beat = await heartbeat(r, jobId, entry.lease_id, "started");
    expect(beat.status).toBe(200);
    expect(RunnerHeartbeatResponseSchema.parse(beat.body).cancel).toBe(false);
    expect(await row(jobId)).toMatchObject({ state: "running" });
    expect((await row(jobId)).started_at).not.toBeNull();

    const up = await uploadAs(entry);
    expect(up.outputs).toBe(200);
    expect(up.puts.every((s) => s === 200)).toBe(true);
    expect(up.complete).toBe(200);
    expect((await row(jobId)).outputs_completed_at).not.toBeNull();

    expect((await heartbeat(r, jobId, entry.lease_id, "uploading")).status).toBe(200);
    expect(await row(jobId)).toMatchObject({ state: "archiving" });

    const done = await complete(r, jobId, entry.lease_id);
    expect(done.status).toBe(200);
    expect(RunnerCompleteResponseSchema.parse(done.body).state).toBe("finished");
    await flush();

    const job = await row(jobId);
    expect(job).toMatchObject({
      state: "finished",
      failure_code: null,
      charged_milli: 0,
      held_milli: 0,
      runner_wall_seconds: 120,
      runner_cpu_seconds: 400,
      runner_max_rss_mb: 2048,
      executor: "runner",
      accounting: "none",
      lease_id: entry.lease_id,
    });
    expect(job.launch_spec_digest).not.toBeNull();
    expect(job.results_verified_at).not.toBeNull();
    expect(job.settled_provisional_at).not.toBeNull();
    expect(job.settled_final_at).not.toBeNull();
    expect(job.ended_at).not.toBeNull();
    expect(job.result_records_at).not.toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM compute_ledger WHERE job_id = ?1", jobId)).toBe(
      0,
    );
    expect(await fx.harness.records.head(recordKey(jobId, "result.json"))).not.toBeNull();
    expect(await fx.harness.records.head(recordKey(jobId, "provenance.json"))).not.toBeNull();

    // A repeat answers the same state and writes nothing; a different usage is not taken.
    const again = await complete(r, jobId, entry.lease_id, {
      usage: { wall_seconds: 9, cpu_seconds: 9, max_rss_mb: 9 },
    });
    expect(again.status).toBe(200);
    expect(again.body.state).toBe("finished");
    expect(await row(jobId)).toMatchObject({ runner_wall_seconds: 120, ended_at: job.ended_at });
    // The lease is kept, so a heartbeat on a terminal job is lease_lost.
    const late = await heartbeat(r, jobId, entry.lease_id, "uploading");
    expect([late.status, late.body.error]).toEqual([409, "lease_lost"]);
  });

  test("a stale lease's outputs and complete are refused: a lease the sweep released and another runner replaced (MUTATION: drop the lease header check)", async () => {
    const a = await runner();
    const b = await runner();
    const jobId = await dispatch();
    const first = await claimOne(a);
    await age(jobId, "lease_expires_at", "-1 minute");
    await sweepRunnerLeases(env);
    expect((await row(jobId)).runner_id).toBeNull();
    const second = await claimOne(b);
    expect(second.lease_id).not.toBe(first.lease_id);
    expect(await row(jobId)).toMatchObject({ claim_attempts: 2, runner_id: b.id });

    // The first runner's lease: outputs, outputs-complete, heartbeat and complete are all refused.
    const stale = await uploadAs(first, { lease: first.lease_id });
    expect(stale.outputs).toBe(404);
    expect(stale.complete).toBe(404);
    expect((await heartbeat(a, jobId, first.lease_id, "started")).body.error).toBe("lease_lost");
    const late = await complete(a, jobId, first.lease_id);
    expect([late.status, late.body.error]).toEqual([409, "lease_lost"]);
    expect((await row(jobId)).state).toBe("created");
    // The second runner's lease is the one that works, with the first claim's token (the token is the job's).
    const ok = await uploadAs(second);
    expect(ok.outputs).toBe(200);
  });

  test("a failure the runner reports without launcher documents: its declared code and detail, the code its exit number names, or runner_lost", async () => {
    const reports: Array<[Record<string, unknown>, string, string | null]> = [
      [
        {
          exit_number: 13,
          launcher_failure_code: "runtime_error",
          launcher_detail: "entry_failed",
        },
        "runtime_error",
        "entry_failed",
      ],
      // A detail not declared for its code is not used; the exit number names the code.
      [
        { exit_number: 13, launcher_failure_code: "runtime_error", launcher_detail: "made_up" },
        "runtime_error",
        null,
      ],
      [{ exit_number: 15, launcher_failure_code: null, launcher_detail: null }, "time_limit", null],
      [
        { exit_number: 99, launcher_failure_code: null, launcher_detail: null },
        "runner_lost",
        "lease_expired",
      ],
    ];
    for (const [over, code, detail] of reports) {
      const { r, jobId, entry } = await claimed();
      const res = await complete(r, jobId, entry.lease_id, over);
      expect(res.body.state).toBe("failed");
      await flush();
      const job = await row(jobId);
      expect([job.failure_code, job.failure_detail]).toEqual([code, detail]);
      expect(job).toMatchObject({ charged_milli: 0 });
      expect(job.settled_final_at).not.toBeNull();
      expect(await count("SELECT COUNT(*) AS n FROM compute_ledger WHERE job_id = ?1", jobId)).toBe(
        0,
      );
    }
  });

  test("platform interruptions back off, allow a retry, and hold at five", async () => {
    const datasetId = await dataset();
    const r = await runner();
    const jobId = await dispatch(env, datasetId);
    const first = await claimOne(r);
    expect(first.id).toBe(jobId);
    const dispatchEligible = () =>
      dispatchRunnerEligible(env, {
        recipe: "nemar-floor",
        limit: 1,
        actor: { kind: "admin", userId: ids.admin },
      });
    const stampOf = (id: string) =>
      env.DB.prepare("SELECT refusal_code FROM compute_pipeline_stamps WHERE job_id = ?1")
        .bind(id)
        .first();

    let entry = first;
    const reports = [
      ["terminated", "runner_interrupted", "runner_stopping"],
      ["runner_stopping", "runner_interrupted"],
      ["scratch_unavailable", "platform_failure"],
      ["scratch_unavailable", "platform_failure"],
      ["runner_stopping", "runner_interrupted"],
    ] as const;
    for (const [index, [detail, stampWord, stoppedFor]] of reports.entries()) {
      const interrupted = await complete(r, entry.id, entry.lease_id, {
        exit_number: 13,
        launcher_failure_code: "runtime_error",
        launcher_detail: detail,
        stopped_for: stoppedFor,
      });
      expect([interrupted.status, interrupted.body.state]).toEqual([200, "failed"]);
      await flush();
      expect(await row(entry.id)).toMatchObject({
        failure_code: "runtime_error",
        failure_detail: stoppedFor ?? detail,
        platform_failure: 1,
      });
      await syncPipelineStamps(env);
      expect(await stampOf(entry.id)).toEqual({ refusal_code: stampWord });
      await sql(
        "UPDATE compute_pipeline_stamps SET updated_at = datetime('now', '-59 minutes') WHERE job_id = ?1",
        entry.id,
      );
      expect((await dispatchEligible()).scanned).toBe(0);
      await sql(
        "UPDATE compute_pipeline_stamps SET updated_at = datetime('now', '-61 minutes') WHERE job_id = ?1",
        entry.id,
      );
      const retried = await dispatchEligible();
      if (index === reports.length - 1) {
        expect(retried.scanned).toBe(0);
        break;
      }
      expect(retried.dispatched).toBe(1);
      const result = retried.results[0];
      if (!result?.ok) throw new Error("retry did not dispatch");
      expect(await getStamp(env.DB, result.stampId)).toMatchObject({ dataset_id: datasetId });
      entry = await claimOne(r);
      expect(entry.id).toBe(result.jobId);
    }

    // The named path bypasses the automatic retry hold.
    expect(await dispatch(env, datasetId)).not.toBe(entry.id);
    await sql(
      `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
       VALUES (?1, '2.0.0', ?2, 'ezid', datetime('now'))`,
      datasetId,
      `10.82901/nemar.${datasetId}.v2.0.0`,
    );
    github.tag(datasetId, "v2.0.0", COMMIT);
    const nextVersion = await dispatchEligible();
    expect(nextVersion.dispatched).toBe(1);
    const result = nextVersion.results[0];
    if (!result?.ok) throw new Error("new version did not dispatch");
    expect(await getStamp(env.DB, result.stampId)).toMatchObject({ version: "v2.0.0" });
  });

  test("a plain terminated entry uses the dataset failure cooldown", async () => {
    const { r, entry, jobId } = await claimed();
    const ended = await complete(r, entry.id, entry.lease_id, {
      exit_number: 13,
      launcher_failure_code: "runtime_error",
      launcher_detail: "terminated",
    });
    expect([ended.status, ended.body.state]).toEqual([200, "failed"]);
    await flush();
    expect(await row(entry.id)).toMatchObject({
      failure_code: "runtime_error",
      failure_detail: "terminated",
      platform_failure: 0,
    });
    const dispatchEligible = () =>
      dispatchRunnerEligible(env, {
        recipe: "nemar-floor",
        limit: 1,
        actor: { kind: "admin", userId: ids.admin },
      });
    expect((await dispatchEligible()).scanned).toBe(0);
    expect(
      await env.DB.prepare("SELECT refusal_code FROM compute_pipeline_stamps WHERE job_id = ?1")
        .bind(jobId)
        .first(),
    ).toEqual({ refusal_code: "runtime_error" });
    await sql(
      "UPDATE compute_pipeline_stamps SET updated_at = datetime('now', '-61 minutes') WHERE job_id = ?1",
      jobId,
    );
    expect((await dispatchEligible()).scanned).toBe(0);
    await sql(
      "UPDATE compute_pipeline_stamps SET updated_at = datetime('now', ?1) WHERE job_id = ?2",
      `-${RETRY_COOLDOWN_DAYS + 1} days`,
      jobId,
    );
    expect((await dispatchEligible()).dispatched).toBe(1);
  });

  test("the runner stop reason survives a launcher document that says terminated", async () => {
    const { r, jobId, entry } = await claimed();
    const up = await uploadAs(entry, {
      result: {
        failure_code: "runtime_error",
        detail: "terminated",
        exit_number: 13,
        entry_exit_code: -15,
      },
    });
    expect(up.outputs).toBe(200);
    const ended = await complete(r, jobId, entry.lease_id, {
      exit_number: 13,
      launcher_failure_code: "runtime_error",
      launcher_detail: "terminated",
      stopped_for: "runner_stopping",
    });
    await flush();
    expect([ended.status, ended.body.state]).toEqual([200, "failed"]);
    expect(await row(jobId)).toMatchObject({
      failure_code: "runtime_error",
      failure_detail: "runner_stopping",
      entry_exit_code: -15,
    });
  });

  test("an entry that exited non-zero: a trusted result.json's entry exit code is kept and a declared terminal exit ends the stamp nothing_to_process; an untrusted one keeps none (#2065)", async () => {
    const failed = {
      failure_code: "runtime_error",
      detail: "entry_failed",
      exit_number: 13,
    };
    const end = {
      exit_number: 13,
      launcher_failure_code: "runtime_error",
      launcher_detail: "entry_failed",
    };
    const cases: Array<[number, string | undefined, number | null, string]> = [
      [3, undefined, 3, "nothing_to_process"],
      [7, undefined, 7, "nothing_to_process"],
      [4, undefined, 4, "runtime_error"],
      // another job's result.json: not trusted, so the runner's declared word stands and no number is kept
      [3, `job_${"9".repeat(24)}`, null, "runtime_error"],
    ];
    for (const [entryExit, otherJob, kept, word] of cases) {
      await sql("DELETE FROM compute_pipeline_stamps");
      const { r, jobId, entry } = await claimed();
      const up = await uploadAs(entry, {
        result: {
          ...failed,
          entry_exit_code: entryExit,
          ...(otherJob ? { job_id: otherJob } : {}),
        },
      });
      expect(up.outputs).toBe(200);
      const res = await complete(r, jobId, entry.lease_id, end);
      expect(res.body.state).toBe("failed");
      await flush();
      const job = await row(jobId);
      expect([entryExit, job.failure_code, job.failure_detail, job.entry_exit_code]).toEqual([
        entryExit,
        "runtime_error",
        "entry_failed",
        kept,
      ]);
      await syncPipelineStamps(env);
      expect(
        await env.DB.prepare(
          "SELECT state, refusal_code FROM compute_pipeline_stamps WHERE job_id = ?1",
        )
          .bind(jobId)
          .first(),
      ).toEqual({ state: "failed", refusal_code: word });
    }
  });

  test("a lease that is not the job's, a job of another runner and a job nobody made are all lease_lost, on heartbeat and complete (MUTATION: drop the lease compare of complete)", async () => {
    const { r, jobId, entry } = await claimed();
    const other = await runner();
    const wrong = "ab".repeat(16);
    for (const phase of ["started", "uploading"] as const) {
      const beat = await heartbeat(r, jobId, wrong, phase);
      expect([beat.status, beat.body.error]).toEqual([409, "lease_lost"]);
      expect((await heartbeat(other, jobId, entry.lease_id, phase)).body.error).toBe("lease_lost");
      expect((await heartbeat(r, `job_${"0".repeat(24)}`, wrong, phase)).body.error).toBe(
        "lease_lost",
      );
    }
    for (const [who, lease] of [
      [r, wrong],
      [other, entry.lease_id],
    ] as const) {
      const res = await complete(who, jobId, lease);
      expect([res.status, res.body.error]).toEqual([409, "lease_lost"]);
    }
    expect(await row(jobId)).toMatchObject({ state: "created", runner_wall_seconds: null });
  });

  test("the usage is written once per job (MUTATION: drop the IS NULL term)", async () => {
    const { r, jobId, entry } = await claimed();
    await sql("UPDATE compute_jobs SET runner_wall_seconds = 5 WHERE id = ?1", jobId);
    expect((await complete(r, jobId, entry.lease_id, { exit_number: 13 })).body.state).toBe(
      "failed",
    );
    expect((await row(jobId)).runner_wall_seconds).toBe(5);
  });

  test("an exit of 0 with no outputs completed fails verification (result_upload_failed, not_completed)", async () => {
    const { r, jobId, entry } = await claimed();
    const res = await complete(r, jobId, entry.lease_id);
    expect(res.body.state).toBe("failed");
    expect(await row(jobId)).toMatchObject({
      failure_code: "result_upload_failed",
      failure_detail: "not_completed",
    });
  });

  test("two completions at once end the job once (acceptance is at most once)", async () => {
    const { r, jobId, entry } = await claimed();
    await heartbeat(r, jobId, entry.lease_id, "started");
    await uploadAs(entry);
    const racing = [complete(r, jobId, entry.lease_id), complete(r, jobId, entry.lease_id)];
    const answers = await Promise.all(racing);
    expect(answers.map((a) => a.body.state)).toEqual(["finished", "finished"]);
    await flush();
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM compute_jobs WHERE id = ?1 AND state = 'finished'",
        jobId,
      ),
    ).toBe(1);
  });
});

// --- (c) Leases, deadlines and cancels -----------------------------------------------------------------------------------

describe("leases and deadlines", () => {
  test("three unstarted expiries release the claim twice and then fail claims_exhausted (MUTATION: claim_attempts >= to > in the exhausted rows)", async () => {
    const r = await runner();
    const jobId = await dispatch();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const entry = await claimOne(r);
      expect(entry.id).toBe(jobId);
      expect((await row(jobId)).claim_attempts).toBe(attempt);
      await age(jobId, "lease_expires_at", "-1 minute");
      await sweepRunnerLeases(env);
      if (attempt < 3) {
        expect(await row(jobId)).toMatchObject({
          state: "created",
          runner_id: null,
          lease_id: null,
        });
      }
    }
    const job = await row(jobId);
    expect(job).toMatchObject({
      state: "failed",
      failure_code: "runner_lost",
      failure_detail: "claims_exhausted",
      platform_failure: 1,
      charged_milli: 0,
    });
    expect(job.settled_final_at).not.toBeNull();
  });

  test("a job whose last claim a revoke gave back is failed claims_exhausted too, not left waiting for ever", async () => {
    const r = await runner();
    const jobId = await dispatch();
    await claimOne(r);
    await sql("UPDATE compute_jobs SET claim_attempts = 3 WHERE id = ?1", jobId);
    expect((await revokeRunner(r.id)).status).toBe(200);
    expect(await row(jobId)).toMatchObject({ state: "created", runner_id: null });
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({ state: "failed", failure_detail: "claims_exhausted" });
  });

  test("a silent started job goes unreported keeping its lease, then fails lease_expired after the give-up wait (MUTATION: unreport on a current lease)", async () => {
    const { r, jobId, entry } = await claimed();
    await heartbeat(r, jobId, entry.lease_id, "started");
    // A lease that is still current changes nothing.
    await sweepRunnerLeases(env);
    expect((await row(jobId)).state).toBe("running");
    await age(jobId, "lease_expires_at", "-1 minute");
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({ state: "unreported", lease_id: entry.lease_id });
    // Not yet: the give-up wait is 60 minutes.
    await sweepRunnerLeases(env);
    expect((await row(jobId)).state).toBe("unreported");
    await age(jobId, "lease_expires_at", "-61 minutes");
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({
      state: "failed",
      failure_code: "runner_lost",
      failure_detail: "lease_expired",
      charged_milli: 0,
    });
    await syncPipelineStamps(env);
    expect(
      await env.DB.prepare("SELECT refusal_code FROM compute_pipeline_stamps WHERE job_id = ?1")
        .bind(jobId)
        .first(),
    ).toEqual({ refusal_code: "runner_lost" });
    const dispatchEligible = () =>
      dispatchRunnerEligible(env, {
        recipe: "nemar-floor",
        limit: 1,
        actor: { kind: "admin", userId: ids.admin },
      });
    expect((await dispatchEligible()).scanned).toBe(0);
    await sql(
      "UPDATE compute_pipeline_stamps SET updated_at = datetime('now', '-61 minutes') WHERE job_id = ?1",
      jobId,
    );
    expect((await dispatchEligible()).dispatched).toBe(1);
  });

  test("a heartbeat renews an unreported job's lease, so a runner that is still alive is not given up on (MUTATION: renew only live-state rows other than unreported)", async () => {
    const { r, jobId, entry } = await claimed();
    await heartbeat(r, jobId, entry.lease_id, "started");
    await age(jobId, "lease_expires_at", "-1 minute");
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({ state: "unreported", lease_id: entry.lease_id });
    // The runner was only partitioned: its next heartbeat is accepted and renews the lease.
    const beat = await heartbeat(r, jobId, entry.lease_id, "uploading");
    expect(beat.status).toBe(200);
    // Past the give-up wait since the ORIGINAL expiry, but the lease was renewed, so it is not given up on.
    await sweepRunnerLeases(env);
    expect((await row(jobId)).state).toBe("unreported");
    await age(jobId, "lease_expires_at", "-61 minutes");
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({ state: "failed", failure_detail: "lease_expired" });
  });

  test("a job whose outputs completed is verified to finished when its runner goes silent (MUTATION: fail it instead)", async () => {
    const { r, jobId, entry } = await claimed();
    await heartbeat(r, jobId, entry.lease_id, "started");
    expect((await uploadAs(entry)).complete).toBe(200);
    await age(jobId, "lease_expires_at", "-1 minute");
    await sweepRunnerLeases(env);
    const job = await row(jobId);
    expect(job).toMatchObject({ state: "finished", charged_milli: 0, failure_code: null });
    expect(job.results_verified_at).not.toBeNull();
    expect(job.settled_final_at).not.toBeNull();
    // The copy of its files followed in the same call.
    expect(job.result_records_at).not.toBeNull();
  });

  test("a revoked runner's started job without completed outputs fails runner_revoked on the next sweep; one whose outputs completed is verified (MUTATION: wait the give-up minutes)", async () => {
    const r = await runner();
    const silent = await dispatch();
    const loaded = await dispatch();
    await age(silent, "created_at", "-2 minutes");
    await age(loaded, "created_at", "-1 minutes");
    const [s, l] = RunnerClaimResponseSchema.parse((await claim(r, 2)).body)
      .jobs as unknown as Claimed[];
    expect([s?.id, l?.id]).toEqual([silent, loaded]);
    for (const e of [s, l] as Claimed[]) await heartbeat(r, e.id, e.lease_id, "started");
    expect((await uploadAs(l as Claimed)).complete).toBe(200);

    const revoked = await revokeRunner(r.id);
    expect(revoked.status).toBe(200);
    for (const id of [silent, loaded]) {
      expect(await row(id)).toMatchObject({
        state: "unreported",
        lease_id: null,
        lease_expires_at: null,
        runner_id: r.id,
      });
    }
    // The dead runner's lease can no longer land anything.
    expect((await uploadAs(s as Claimed)).outputs).toBe(404);

    await sweepRunnerLeases(env);
    expect(await row(silent)).toMatchObject({
      state: "failed",
      failure_code: "runner_lost",
      failure_detail: "runner_revoked",
    });
    const verified = await row(loaded);
    expect(verified).toMatchObject({ state: "finished", failure_code: null });
    expect(verified.results_verified_at).not.toBeNull();
  });

  test("runner_revoked is written nowhere but the queue (a source search)", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, e.name);
        if (e.isDirectory()) walk(path);
        else if (e.name.endsWith(".ts")) {
          // Code lines only: a comment may name the word.
          const code = readFileSync(path, "utf8")
            .split("\n")
            .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
            .join("\n");
          if (/["'`]runner_revoked["'`]/.test(code))
            hits.push(path.replace(/^.*backend\/src\//, ""));
        }
      }
    };
    walk(join(import.meta.dir, "../src"));
    expect(hits).toEqual(["services/compute-runner-queue.ts"]);
  });

  test("a started job past its minutes plus the grace fails deadline_exceeded, even with its lease current (MUTATION: drop the grace)", async () => {
    const { r, jobId, entry } = await claimed();
    await heartbeat(r, jobId, entry.lease_id, "started");
    // The recipe's minutes plus 15: not yet one minute short of it, past one minute over it.
    await age(jobId, "started_at", `-${FLOOR_MINUTES + 14} minutes`);
    await sweepRunnerLeases(env);
    expect((await row(jobId)).state).toBe("running");
    await age(jobId, "started_at", `-${FLOOR_MINUTES + 16} minutes`);
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({
      state: "failed",
      failure_code: "runner_lost",
      failure_detail: "deadline_exceeded",
    });
  });

  test("a cancel reaches the runner on its heartbeat and the job ends cancelled; a started heartbeat cannot walk it back (MUTATION: drop the cancel guard of the started write)", async () => {
    const { r, jobId, entry } = await claimed();
    const cancelled = await admin("POST", `/compute/jobs/${jobId}/cancel`);
    expect(cancelled.status).toBe(200);
    // A claimed job keeps the intent; nothing ended it.
    expect(cancelled.body.job.state).toBe("created");
    const beat = await heartbeat(r, jobId, entry.lease_id, "started");
    expect(RunnerHeartbeatResponseSchema.parse(beat.body).cancel).toBe(true);
    expect((await row(jobId)).state).toBe("created");
    const done = await complete(r, jobId, entry.lease_id, { exit_number: 143 });
    expect(done.body.state).toBe("cancelled");
    await flush();
    const job = await row(jobId);
    expect(job).toMatchObject({ state: "cancelled", cancel_reason: "admin", charged_milli: 0 });
    expect(job.settled_final_at).not.toBeNull();
    expect(job.result_records_at).not.toBeNull();
  });
});

// --- (d) Security -----------------------------------------------------------------------------------------------------------

describe("a claim that outlived the runner's standing wins nothing", () => {
  test("a runner context captured before a revoke admits nothing after the revoke committed (MUTATION: drop the revoked_at term)", async () => {
    const r = await runner();
    const jobId = await dispatch();
    expect((await revokeRunner(r.id)).status).toBe(200);
    const claimedNow = await claimRunnerJobs(env, r.principal, 3);
    expect(claimedNow.jobs).toEqual([]);
    expect(await row(jobId)).toMatchObject({
      runner_id: null,
      claim_attempts: 0,
      state: "created",
    });
  });

  test("so does one whose registering owner was demoted, or deleted (MUTATION: drop the owner standing term)", async () => {
    const jobId = await dispatch();
    for (const change of [
      "UPDATE users SET role = 'admin' WHERE id = ?1",
      "UPDATE users SET deleted_at = datetime('now') WHERE id = ?1",
      "UPDATE users SET status = 'revoked' WHERE id = ?1",
    ]) {
      const owner = await seedUser(env.DB, { role: "owner" });
      const r = await runner(env, {}, owner);
      await sql(change, owner);
      expect((await claimRunnerJobs(env, r.principal, 3)).jobs).toEqual([]);
    }
    expect(await row(jobId)).toMatchObject({ runner_id: null, claim_attempts: 0 });
  });
});

describe("the launcher routes of a runner job need the current lease", () => {
  test("with the row's lease_id NULL, bundle, outputs and outputs-complete are refused, with no header and with a well-formed one (MUTATION: compare (header ?? null) === lease_id)", async () => {
    const { jobId, entry } = await claimed();
    await sql("UPDATE compute_jobs SET lease_id = NULL WHERE id = ?1", jobId);
    const decoded = decodeLaunchSpecEnv(entry.launch_spec_env) as { text: string };
    const spec = LaunchSpecSchema.parse(JSON.parse(decoded.text));
    for (const lease of [null, entry.lease_id, "0".repeat(32)]) {
      for (const path of ["bundle", "outputs", "outputs/complete"]) {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "X-Compute-Job-Token": spec.job_token,
        };
        if (lease !== null) headers[RUNNER_LEASE_HEADER] = lease;
        const res = await fetch(`${base}/compute/jobs/${jobId}/${path}`, {
          method: "POST",
          headers,
          body: path === "outputs" ? JSON.stringify({ outputs: [], launcher: [] }) : undefined,
        });
        expect([lease, path, res.status]).toEqual([lease, path, 404]);
        expect((await res.json()) as { code: string }).toMatchObject({ code: "job_not_found" });
      }
    }
  });

  test("a missing or malformed header is refused while the lease is set, and the right one is accepted", async () => {
    const { entry } = await claimed();
    expect((await uploadAs(entry, { lease: null })).outputs).toBe(404);
    expect((await uploadAs(entry, { lease: "XYZ" })).outputs).toBe(404);
    expect((await uploadAs(entry, { lease: entry.lease_id.toUpperCase() })).outputs).toBe(404);
    expect((await uploadAs(entry)).outputs).toBe(200);
  });

  test("a claimed job whose webhook nonce was cleared gets a fresh one, and its job token works (MUTATION: drop the COALESCE)", async () => {
    const r = await runner();
    const jobId = await dispatch();
    await sql("UPDATE compute_jobs SET webhook_nonce = NULL WHERE id = ?1", jobId);
    const entry = await claimOne(r);
    expect((await row(jobId)).webhook_nonce).not.toBeNull();
    expect((await uploadAs(entry)).outputs).toBe(200);
  });

  test("a Tapis job's launcher routes do not look at a lease header", async () => {
    // The lease check is for `executor = 'runner'` only: the Tapis callbacks suite pins the Tapis path, and
    // a runner job's check is the only branch that reads the header (a source search).
    const src = readFileSync(
      join(import.meta.dir, "../src/routes/callbacks/compute-job-callbacks.ts"),
      "utf8",
    );
    expect(src).toContain('job.executor !== "tapis" && !holdsCurrentLease(c, job)');
  });
});

describe("no cancel-requested runner job stays live unless its lease is current", () => {
  const STATES = ["created", "running", "archiving", "unreported"] as const;
  for (const state of STATES) {
    for (const revoked of [false, true]) {
      for (const expired of [false, true]) {
        test(`${state}, runner revoked ${revoked}, lease expired ${expired} (MUTATION: drop the expiry term of the cancelled rows)`, async () => {
          const { r, jobId, entry } = await claimed();
          if (state !== "created") {
            await sql(
              "UPDATE compute_jobs SET state = ?2, started_at = datetime('now', '-5 minutes') WHERE id = ?1",
              jobId,
              state,
            );
          }
          await admin("POST", `/compute/jobs/${jobId}/cancel`);
          expect((await row(jobId)).cancel_requested_at).not.toBeNull();
          if (revoked) {
            await sql(
              "UPDATE compute_runners SET revoked_at = datetime('now'), revoke_reason = 'owner_revoked' WHERE id = ?1",
              r.id,
            );
          }
          if (expired) await age(jobId, "lease_expires_at", "-1 minute");
          await sweepRunnerLeases(env);
          const after = await row(jobId);
          if (!revoked && !expired) {
            expect(["created", "running", "archiving", "unreported"]).toContain(after.state);
            expect(after.state).toBe(state);
          } else {
            expect(after.state).toBe("cancelled");
            expect(after.settled_final_at).not.toBeNull();
            expect(after.charged_milli).toBe(0);
          }
          void entry;
        });
      }
    }
  }
});

describe("the statements' text (a source search)", () => {
  const src = readFileSync(
    join(import.meta.dir, "../src/services/compute-runner-queue.ts"),
    "utf8",
  );
  const literals = [...src.matchAll(/`([^`]*)`/g)].map((m) => m[1] as string);

  test("every statement that writes a live state to a runner job carries cancel_requested_at IS NULL (MUTATION: drop it from one)", () => {
    const writers = literals.filter((t) => {
      if (!/^\s*UPDATE compute_jobs\b/.test(t)) return false;
      const set = /\bSET\b([\s\S]*?)\bWHERE\b/.exec(t)?.[1] ?? "";
      return /\bstate\s*=\s*'(running|archiving|unreported)'/.test(set);
    });
    // Three: the started write, the uploading write, and the move to unreported.
    expect(writers).toHaveLength(3);
    for (const w of writers) expect(w).toContain("cancel_requested_at IS NULL");
  });

  test("the claim statement contains the compute_runners revoked_at IS NULL predicate", () => {
    expect(CLAIM_RUNNER_JOB_SQL).toMatch(/FROM compute_runners r[\s\S]*r\.revoked_at IS NULL/);
  });
});

// --- (e) Lifecycle ------------------------------------------------------------------------------------------------------------

describe("records that never landed", () => {
  test("a runner job created with recordsWritten false is not claimed; after the replay sweep the next claim admits it (MUTATION: skip the replay)", async () => {
    const r = await runner();
    const bad = fx.env({
      ENVIRONMENT: "development",
      COMPUTE_RUNNERS_ENABLED: "1",
      API_BASE_URL: base,
      COMPUTE_RECORDS: failing(2),
    });
    const id = await dataset();
    const made = await dispatchPipelineJob(bad, {
      recipe: "nemar-floor",
      datasetId: id,
      actor: { kind: "admin", userId: ids.admin },
      executor: "runner",
    });
    expect(made.ok && made.recordsWritten).toBe(false);
    const jobId = (made as { jobId: string }).jobId;
    expect((await row(jobId)).records_written_at).toBeNull();
    expect(RunnerClaimResponseSchema.parse((await claim(r, 1)).body).jobs).toHaveLength(0);

    // Too young to replay: the dispatch's own retry is not over.
    await sweepRunnerLeases(env);
    expect((await row(jobId)).records_written_at).toBeNull();
    await age(jobId, "created_at", "-6 minutes");
    const swept = await sweepRunnerLeases(env);
    expect(swept.replayed).toBe(1);
    expect((await row(jobId)).records_written_at).not.toBeNull();
    expect((await claimOne(r)).id).toBe(jobId);
  });

  test("a row whose specification cannot be rebuilt as the recorded digest is left alone, not written with another", async () => {
    const bad = fx.env({
      ENVIRONMENT: "development",
      COMPUTE_RUNNERS_ENABLED: "1",
      API_BASE_URL: base,
      COMPUTE_RECORDS: failing(2),
    });
    const id = await dataset();
    const made = await dispatchPipelineJob(bad, {
      recipe: "nemar-floor",
      datasetId: id,
      actor: { kind: "admin", userId: ids.admin },
      executor: "runner",
    });
    const jobId = (made as { jobId: string }).jobId;
    await age(jobId, "created_at", "-6 minutes");
    // The tag moved since: the rebuilt text is another text (or the check cannot say).
    github.tag(id, "v1.0.0", "f".repeat(40));
    const swept = await sweepRunnerLeases(env);
    expect(swept.replayed).toBe(0);
    expect((await row(jobId)).records_written_at).toBeNull();
    expect(await fx.harness.records.head(recordKey(jobId, "spec.json"))).toBeNull();
  });
});

describe("a waiting job whose stamp carries the retired recipe name", () => {
  test("cannot be rebuilt: the replay finds a mismatch and writes nothing, and a stale one is given up on, while the same job with the live name is replayed (MUTATION: fall back to nemar-floor when the stamp's recipe is unknown)", async () => {
    const bad = fx.env({
      ENVIRONMENT: "development",
      COMPUTE_RUNNERS_ENABLED: "1",
      API_BASE_URL: base,
      COMPUTE_RECORDS: failing(4),
    });
    const wait = async () => {
      const id = await dataset();
      const made = await dispatchPipelineJob(bad, {
        recipe: "nemar-floor",
        datasetId: id,
        actor: { kind: "admin", userId: ids.admin },
        executor: "runner",
      });
      if (!made.ok) throw new Error("could not dispatch");
      expect(made.recordsWritten).toBe(false);
      return made.jobId;
    };
    const old = await wait();
    const live = await wait();
    // A job that was waiting when migration 0141 landed: its stamp says the old name, with input zarr.
    await sql(
      "UPDATE compute_pipeline_stamps SET recipe = 'nemar-floor-zarr' WHERE job_id = ?1",
      old,
    );
    for (const jobId of [old, live]) await age(jobId, "created_at", "-6 minutes");

    // The control is rebuilt and written; the old name is a mismatch (the registry has lost the recipe),
    // which writes nothing and, being young, is left alone.
    const first = await sweepRunnerLeases(env);
    expect([first.replayed, first.records_lost]).toEqual([1, 0]);
    expect((await row(live)).records_written_at).not.toBeNull();
    expect((await row(old)).records_written_at).toBeNull();
    expect(await fx.harness.records.head(recordKey(old, "spec.json"))).toBeNull();
    expect((await row(old)).state).toBe("created");

    // Past the window, only a mismatch is given up on (an unreachable source is not), so the job ends.
    await age(old, "created_at", "-61 minutes");
    await age(old, "examined_at", "-10 minutes");
    const second = await sweepRunnerLeases(env);
    expect(second.records_lost).toBe(1);
    expect(await row(old)).toMatchObject({ state: "failed", failure_code: "records_unavailable" });
  });
});

describe("the cancel of a waiting runner job", () => {
  test("ends in SQL: cancelled, settled with charge 0, the slot and the tuple freed (MUTATION: drop the stamp end, or the settled stamp)", async () => {
    const owner = ids.owner;
    await setPolicy(env.DB, owner, { runners: { maxLiveJobs: { cpu: 1, gpu: 8 } } });
    const id = await dataset();
    const first = await dispatch(env, id);
    // The cap is full: a second job is refused.
    const second = await dispatchPipelineJob(env, {
      recipe: "nemar-floor",
      datasetId: await dataset(),
      actor: { kind: "admin", userId: ids.admin },
      executor: "runner",
    });
    expect(second).toMatchObject({ ok: false, code: "over_concurrency" });
    // The tuple is held: the same dataset again is a live attempt.
    const again = await dispatchPipelineJob(env, {
      recipe: "nemar-floor",
      datasetId: id,
      actor: { kind: "admin", userId: ids.admin },
      executor: "runner",
    });
    expect(again).toMatchObject({ ok: false, code: "live_attempt_exists" });

    const res = await admin("POST", `/compute/jobs/${first}/cancel`);
    expect(res.status).toBe(200);
    expect(res.body.job).toMatchObject({ state: "cancelled", settled: true, charged_milli: 0 });
    // The answer says it ended in this call, not that a cancel was merely recorded.
    expect(res.body.outcome).toBe("cancelled");
    const job = await row(first);
    expect(job).toMatchObject({ state: "cancelled", cancel_reason: "admin", charged_milli: 0 });
    expect(job.settled_provisional_at).not.toBeNull();
    expect(job.settled_final_at).not.toBeNull();
    expect(job.ended_at).not.toBeNull();
    expect(job.retention_until).not.toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM compute_ledger WHERE job_id = ?1", first)).toBe(
      0,
    );
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE job_id = ?1 AND state = 'dispatched'",
        first,
      ),
    ).toBe(0);

    // The slot is free: a second runner job fits; the tuple is free: a new dispatch of it succeeds.
    const fits = await dispatchPipelineJob(env, {
      recipe: "nemar-floor",
      datasetId: id,
      actor: { kind: "admin", userId: ids.admin },
      executor: "runner",
    });
    expect(fits.ok).toBe(true);
    // And the person's route says the same for a job that is already over.
    const replay = await admin("POST", `/compute/jobs/${first}/cancel`);
    expect(replay.body.outcome).toBe("already_cancelled");
  });

  test("a claim that won first keeps the intent: nothing ends the job from under its runner", async () => {
    const { r, jobId, entry } = await claimed();
    const res = await admin("POST", `/compute/jobs/${jobId}/cancel`);
    expect(res.body.job.state).toBe("created");
    expect(res.body.outcome).toBe("cancel_requested");
    expect((await row(jobId)).cancel_requested_at).not.toBeNull();
    expect(
      RunnerHeartbeatResponseSchema.parse(
        (await heartbeat(r, jobId, entry.lease_id, "started")).body,
      ).cancel,
    ).toBe(true);
  });

  test("an unclaimed job whose cancel was recorded and never carried out is ended by the sweep", async () => {
    const jobId = await dispatch();
    await sql(
      "UPDATE compute_jobs SET cancel_requested_at = datetime('now'), cancel_reason = 'user' WHERE id = ?1",
      jobId,
    );
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({ state: "cancelled", cancel_reason: "user" });
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE job_id = ?1 AND state = 'dispatched'",
        jobId,
      ),
    ).toBe(0);
  });

  test("an unreported row DM-05's revoke left (runner set, lease and expiry NULL) with a cancel ends cancelled on one sweep", async () => {
    const { jobId } = await claimed();
    await sql(
      `UPDATE compute_jobs SET state = 'unreported', lease_id = NULL, lease_expires_at = NULL,
              started_at = datetime('now', '-3 minutes'), cancel_requested_at = datetime('now') WHERE id = ?1`,
      jobId,
    );
    const swept = await sweepRunnerLeases(env);
    expect(swept.cancelled).toBe(1);
    expect(await row(jobId)).toMatchObject({ state: "cancelled", charged_milli: 0 });
  });
});

describe("the records copy of a runner job", () => {
  test("complete copies the records; one whose first copy failed is copied by the sweep (MUTATION: drop the sweep's copy step)", async () => {
    const r = await runner();
    const jobId = await dispatch();
    const entry = await claimOne(r);
    await heartbeat(r, jobId, entry.lease_id, "started");
    expect((await uploadAs(entry)).complete).toBe(200);
    // The store is down for the completion's copy: the answer still says finished.
    const saved = env;
    env = fx.env({ ENVIRONMENT: "development", COMPUTE_RUNNERS_ENABLED: "1", API_BASE_URL: base });
    const down = failing(1000);
    env = { ...env, COMPUTE_RECORDS: down };
    const done = await complete(r, jobId, entry.lease_id);
    expect(done.body.state).toBe("finished");
    await flush();
    expect((await row(jobId)).result_records_at).toBeNull();
    env = saved;
    const swept = await sweepRunnerLeases(env);
    expect(swept.copied).toBe(1);
    expect((await row(jobId)).result_records_at).not.toBeNull();
    expect(await fx.harness.records.head(recordKey(jobId, "result.json"))).not.toBeNull();
  });
});

describe("the two attention words", () => {
  test("GET /admin/compute/status counts a live runner row cancelled 61 minutes ago and a terminal row left uncopied past the window (MUTATION: drop the executor term)", async () => {
    const { jobId } = await claimed();
    await sql(
      "UPDATE compute_jobs SET cancel_requested_at = datetime('now', '-61 minutes') WHERE id = ?1",
      jobId,
    );
    const other = await dispatch();
    await sql(
      `UPDATE compute_jobs SET state = 'finished', settled_provisional_at = datetime('now'),
              settled_final_at = datetime('now'), ended_at = datetime('now', '-4 days'),
              results_verified_at = datetime('now'), outputs_completed_at = datetime('now') WHERE id = ?1`,
      other,
    );
    const res = await admin("GET", "/compute/status");
    expect(res.status).toBe(200);
    expect(ComputeStatusResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.attention).toMatchObject({
      runner_cancel_pending_failed: 1,
      runner_copy_abandoned: 1,
      cancel_pending_failed: 0,
      copy_abandoned: 0,
    });
  });

  test("a cancel 59 minutes old and a terminal row inside the window are not counted", async () => {
    const { jobId } = await claimed();
    await sql(
      "UPDATE compute_jobs SET cancel_requested_at = datetime('now', '-59 minutes') WHERE id = ?1",
      jobId,
    );
    const other = await dispatch();
    await sql(
      `UPDATE compute_jobs SET state = 'finished', settled_provisional_at = datetime('now'),
              settled_final_at = datetime('now'), ended_at = datetime('now', '-2 days') WHERE id = ?1`,
      other,
    );
    const res = await admin("GET", "/compute/status");
    expect(res.body.attention).toMatchObject({
      runner_cancel_pending_failed: 0,
      runner_copy_abandoned: 0,
    });
  });
});

describe("the recipe of a runner job is the recipe's", () => {
  test("the registry entry the queue relies on", () => {
    const floor = findRecipe("nemar-floor");
    expect(floor?.executors).toEqual(["tapis", "runner"]);
    expect(floor?.inputs).toEqual(["bids", "zarr"]);
  });
});

/**
 * `nemar-ica` over the Zarr serving copy on a runner (portable compute card Q1z): its job is the GPU pool's, so a
 * runner of that pool with a GPU claims it and one registered there with none does not. The image is the CUDA one,
 * the single image `COMPUTE_RUNTIME_IMAGE` pins for every recipe; here it is `CUDA_REF` (nemar-process v0.1.12's CUDA
 * image, a test value, not the deployed pin). The `test/fixtures/nemar-recipe-version*.json` files record CPU images'
 * prints, not this image.
 */
describe("nemar-ica's Zarr job is claimed by a runner with a GPU in its pool", () => {
  /** An administrator's runner dispatch of nemar-ica over a fresh dataset's serving copy, and its job id. */
  async function dispatchIca(e: Bindings): Promise<string> {
    const r = await dispatchPipelineJob(e, {
      recipe: "nemar-ica",
      datasetId: await dataset(e),
      actor: { kind: "admin", userId: ids.admin },
      executor: "runner",
      input: "zarr",
    });
    if (!r.ok) throw new Error(`could not dispatch: ${r.code}`);
    return r.jobId;
  }

  test("a GPU runner of poolOfRecipe(nemar-ica) claims it, with the CUDA image, one GPU, 16384 MB and no ICA option (MUTATION: gpus 0; an --ica-max-iter argument)", async () => {
    const e = { ...env, COMPUTE_RUNTIME_IMAGE: CUDA_REF };
    const ica = findRecipe("nemar-ica") as NonNullable<ReturnType<typeof findRecipe>>;
    expect(poolOfRecipe(ica)).toBe("gpu");
    const r = await runner(e, { pool: poolOfRecipe(ica), gpus: 1 });
    const jobId = await dispatchIca(e);
    const res = await claim(r, 1);
    expect(res.status).toBe(200);
    const jobs = RunnerClaimResponseSchema.parse(res.body).jobs as unknown as (Claimed & {
      image: { digest: string };
      memory_mb: number;
    })[];
    expect(jobs.map((j) => [j.id, j.memory_mb, j.image.digest])).toEqual([
      [jobId, 16384, CUDA_DIGEST],
    ]);
    const decoded = decodeLaunchSpecEnv((jobs[0] as Claimed).launch_spec_env);
    if (!decoded.ok) throw new Error(`no specification: ${decoded.reason}`);
    const spec = LaunchSpecSchema.parse(JSON.parse(decoded.text));
    expect([spec.image.uri.replace(/^docker:\/\//, ""), spec.resources.gpus, spec.command]).toEqual(
      [CUDA_REF, 1, ["nemar-recipe", "run", "nemar-ica", "--input", "zarr"]],
    );
    expect(spec.datasets).toEqual([]);
    expect(spec.args.filter((a) => a.startsWith("--ica-"))).toEqual([]);
  });

  test("a GPU runner's provenance with its device decision verifies: finished, and the record shows the device (MUTATION: drop device from LauncherProvenanceSchema or PROVENANCE_FIELDS)", async () => {
    const e = { ...env, COMPUTE_RUNTIME_IMAGE: CUDA_REF };
    const ica = findRecipe("nemar-ica") as NonNullable<ReturnType<typeof findRecipe>>;
    const r = await runner(e, { pool: poolOfRecipe(ica), gpus: 1 });
    const jobId = await dispatchIca(e);
    const entry = await claimOne(r);
    expect(entry.id).toBe(jobId);
    expect((await heartbeat(r, jobId, entry.lease_id, "started")).status).toBe(200);
    // The device block a staging GPU runner's launcher wrote for a nemar-ica job (nemar-process 240980d).
    const device = { device: "cuda", reason: "gpu_idle", gpu_index: 0, memory_mb: 11258 };
    const up = await uploadAs(entry, { imageDigest: CUDA_DIGEST, device });
    expect([up.outputs, up.complete]).toEqual([200, 200]);
    expect(up.puts.every((s) => s === 200)).toBe(true);
    expect((await heartbeat(r, jobId, entry.lease_id, "uploading")).status).toBe(200);
    const done = await complete(r, jobId, entry.lease_id);
    expect(done.status).toBe(200);
    await flush();
    expect(await row(jobId)).toMatchObject({
      state: "finished",
      failure_code: null,
      failure_detail: null,
    });
    expect((await row(jobId)).results_verified_at).not.toBeNull();
    const record = await admin("GET", `/compute/records/${jobId}`);
    expect(record.status).toBe(200);
    expect(record.body.provenance.device).toEqual(device);
  });

  test("a runner of that pool registered with no GPU claims nothing, and the job stays waiting (MUTATION: drop the gpus term)", async () => {
    const e = { ...env, COMPUTE_RUNTIME_IMAGE: CUDA_REF };
    const ica = findRecipe("nemar-ica") as NonNullable<ReturnType<typeof findRecipe>>;
    const none = await runner(e, { pool: poolOfRecipe(ica), gpus: 0 });
    const jobId = await dispatchIca(e);
    expect(RunnerClaimResponseSchema.parse((await claim(none, 1)).body).jobs).toHaveLength(0);
    expect(await row(jobId)).toMatchObject({ state: "created", runner_id: null });
    // A CPU runner, however large, does not claim it either.
    const cpu = await runner(e, { cores: 64, memory_mb: 256_000 });
    expect(RunnerClaimResponseSchema.parse((await claim(cpu, 1)).body).jobs).toHaveLength(0);
    // The GPU runner does.
    const gpu = await runner(e, { pool: poolOfRecipe(ica), gpus: 1 });
    expect((await claimOne(gpu)).id).toBe(jobId);
  });

  test("a runner of exactly nemar-ica's shape claims it, and one a megabyte short does not (MUTATION: drop the memory term)", async () => {
    const e = { ...env, COMPUTE_RUNTIME_IMAGE: CUDA_REF };
    const ica = findRecipe("nemar-ica") as NonNullable<ReturnType<typeof findRecipe>>;
    const shape = {
      pool: poolOfRecipe(ica),
      cores: ica.cores,
      memory_mb: ica.memoryMb as number,
      gpus: ica.gpus,
    };
    // This is the rule by which a registration at the earlier 13,312 MB is never offered the job, so GPU runners are re-registered at 16,384 MB or more.
    const short = await runner(e, { ...shape, memory_mb: shape.memory_mb - 1 });
    const jobId = await dispatchIca(e);
    expect(RunnerClaimResponseSchema.parse((await claim(short, 1)).body).jobs).toHaveLength(0);
    expect((await row(jobId)).runner_id).toBeNull();
    const exact = await runner(e, shape);
    expect((await claimOne(exact)).id).toBe(jobId);
  });
});

// --- Review round 1 ---------------------------------------------------------------------------------------------

type D1Statement = {
  bind(...p: unknown[]): unknown;
  run(): Promise<unknown>;
  first(): Promise<unknown>;
  all(): Promise<unknown>;
  __execForBatch(): unknown;
};

/**
 * A database that lets ONE other writer in before the first statement whose text holds `match` runs: the
 * interleaving a real database has between two requests, made exact. Nothing is replaced: every statement
 * still runs on the real database, in the real order, and `fn` is what the other request did meanwhile.
 */
function hookD1(d1: D1Database, match: string, fn: () => Promise<void>): D1Database {
  let fired = false;
  const fire = async (sqlText: string) => {
    if (fired || !sqlText.includes(match)) return;
    fired = true;
    await fn();
  };
  return {
    prepare(sqlText: string) {
      const inner = d1.prepare(sqlText) as unknown as D1Statement;
      const api = {
        __sql: sqlText,
        bind(...p: unknown[]) {
          inner.bind(...p);
          return api;
        },
        async run() {
          await fire(sqlText);
          return inner.run();
        },
        async first() {
          await fire(sqlText);
          return inner.first();
        },
        async all() {
          await fire(sqlText);
          return inner.all();
        },
        __execForBatch() {
          return inner.__execForBatch();
        },
      };
      return api;
    },
    async batch(stmts: Array<{ __sql?: string }>) {
      for (const st of stmts) await fire(st.__sql ?? "");
      return (d1 as unknown as { batch(s: unknown[]): Promise<unknown> }).batch(stmts);
    },
  } as unknown as D1Database;
}

/** The other request: the job's lease expires, the sweep releases it, and `thief` claims it under a NEW lease. */
async function stealLease(jobId: string, thief: Runner): Promise<Claimed> {
  await age(jobId, "lease_expires_at", "-1 minute");
  await sweepRunnerLeases(env);
  const taken = await claimRunnerJobs(env, thief.principal, 1);
  expect(taken.jobs.map((j) => j.id)).toEqual([jobId]);
  return taken.jobs[0] as unknown as Claimed;
}

const completeBody = (jobId: string, leaseId: string, over: Record<string, unknown> = {}) => ({
  job_id: jobId,
  lease_id: leaseId,
  exit_number: 13,
  launcher_failure_code: null,
  launcher_detail: null,
  usage: { wall_seconds: 77, cpu_seconds: 88, max_rss_mb: 99 },
  usage_partial: false,
  scratch_discarded: true,
  ...over,
});

describe("at most once acceptance, under a race", () => {
  const MARK = "failure_detail = COALESCE(?5";

  test("a completion that lost its lease between the check and the write (the claim released and taken again) ends nothing, records no usage and is lease_lost (MUTATION: drop the lease from RUNNER_TERMINAL_TRANSITION_SQL, or from RECORD_USAGE_SQL)", async () => {
    const { r, jobId, entry } = await claimed();
    expect(RUNNER_TERMINAL_TRANSITION_SQL).toContain("AND lease_id IS ?19");
    const hooked = { ...env, DB: hookD1(env.DB, MARK, () => stealLease(jobId, r)) };
    const res = await completeRunnerJob(
      hooked,
      r.principal,
      completeBody(jobId, entry.lease_id) as never,
    );
    expect(res).toEqual({ ok: false, refusal: "lease_lost" });
    const job = await row(jobId);
    expect(job).toMatchObject({
      state: "created",
      failure_code: null,
      runner_wall_seconds: null,
      runner_id: r.id,
      claim_attempts: 2,
    });
    expect(job.lease_id).not.toBe(entry.lease_id);
    expect(job.settled_provisional_at).toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM compute_ledger WHERE job_id = ?1", jobId)).toBe(
      0,
    );
  });

  test("so does one whose runner another runner replaced", async () => {
    const { r, jobId, entry } = await claimed();
    const b = await runner();
    const hooked = { ...env, DB: hookD1(env.DB, MARK, () => stealLease(jobId, b)) };
    const res = await completeRunnerJob(
      hooked,
      r.principal,
      completeBody(jobId, entry.lease_id) as never,
    );
    expect(res).toEqual({ ok: false, refusal: "lease_lost" });
    expect(await row(jobId)).toMatchObject({
      state: "created",
      runner_id: b.id,
      failure_code: null,
    });
  });

  test("and a completion that passed the check before a revoke cleared the lease cannot decide the end after it", async () => {
    const { r, jobId, entry } = await claimed();
    const hooked = {
      ...env,
      DB: hookD1(env.DB, MARK, async () => {
        expect((await revokeRunner(r.id)).status).toBe(200);
      }),
    };
    const res = await completeRunnerJob(
      hooked,
      r.principal,
      completeBody(jobId, entry.lease_id) as never,
    );
    expect(res).toEqual({ ok: false, refusal: "lease_lost" });
    expect(await row(jobId)).toMatchObject({
      state: "created",
      lease_id: null,
      failure_code: null,
      runner_wall_seconds: null,
    });
  });

  test("outputs-complete under a lease a revoke cleared between the route's check and the write changes nothing (MUTATION: drop the lease term of COMPLETE_OUTPUTS_SQL)", async () => {
    const { r, jobId, entry } = await claimed();
    const saved = env;
    env = {
      ...saved,
      DB: hookD1(saved.DB, "SET outputs_completed_at", async () => {
        env = saved;
        expect((await revokeRunner(r.id)).status).toBe(200);
      }),
    };
    try {
      const up = await uploadAs(entry);
      expect(up.outputs).toBe(200);
      expect(up.complete).toBe(409);
    } finally {
      env = saved;
    }
    const job = await row(jobId);
    expect(job.outputs_completed_at).toBeNull();
    expect(job.lease_id).toBeNull();
  });

  test("the claim of the declared bytes under a replaced lease changes nothing (MUTATION: drop the lease term of CLAIM_RESULTS_BYTES_SQL)", async () => {
    const { r, jobId, entry } = await claimed();
    const saved = env;
    let renewed: Claimed | null = null;
    env = {
      ...saved,
      DB: hookD1(saved.DB, "SET results_bytes", async () => {
        env = saved;
        renewed = await stealLease(jobId, r);
      }),
    };
    try {
      const up = await uploadAs(entry);
      expect(up.outputs).not.toBe(200);
    } finally {
      env = saved;
    }
    const job = await row(jobId);
    expect(job.results_bytes).toBeNull();
    expect(job.lease_id).not.toBe(entry.lease_id);
    // The stale request recorded NOTHING on the new holder's job (a refusal written under its lease would
    // fail its own outputs call and end the job result_upload_failed): MUTATION: record under the row's lease.
    expect(job.failure_detail).toBeNull();
    const holder = renewed as unknown as Claimed;
    expect((await uploadAs(holder)).outputs).toBe(200);
    expect((await row(jobId)).state).toBe("created");
  });

  test("a launch digest written under a lease that was replaced is refused, and that claim is not answered (MUTATION: drop the lease term of LAUNCH_DIGEST_UNDER_LEASE_SQL)", async () => {
    const r = await runner();
    const jobId = await dispatch();
    const hooked = {
      ...env,
      DB: hookD1(env.DB, "SET launch_spec_digest", () => stealLease(jobId, r)),
    };
    const first = await claimRunnerJobs(hooked, r.principal, 1);
    expect(first.jobs).toEqual([]);
    const job = await row(jobId);
    // The second claim (the thief's, the same runner under another lease) is the one that stands.
    expect(job).toMatchObject({ runner_id: r.id, claim_attempts: 2 });
    expect(job.launch_spec_digest).not.toBeNull();
  });
});

describe("a claim never burns a job's claims for a fault of NEMAR's", () => {
  test("a Worker with no API base address claims nothing, however often the runner polls (MUTATION: drop the configuration check)", async () => {
    const r = await runner();
    const jobId = await dispatch();
    const saved = env;
    env = { ...saved, API_BASE_URL: undefined } as unknown as Bindings;
    try {
      for (let i = 0; i < 5; i++) {
        const res = await claim(r, 1);
        expect(res.status).toBe(200);
        expect(res.body.jobs).toEqual([]);
      }
    } finally {
      env = saved;
    }
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({
      state: "created",
      runner_id: null,
      claim_attempts: 0,
    });
    // Nothing was even tried: no claim statement ran (a claim given back is a write that should not happen).
    let tried = false;
    const watching = {
      ...env,
      API_BASE_URL: undefined,
      DB: hookD1(env.DB, "claim_attempts + 1", async () => {
        tried = true;
      }),
    } as unknown as Bindings;
    expect((await claimRunnerJobs(watching, r.principal, 3)).jobs).toEqual([]);
    expect(tried).toBe(false);
    // Nor with no runtime image: a poll that claimed one job only to give it back would still be a write.
    let triedNoImage = false;
    const noImage = {
      ...env,
      COMPUTE_RUNTIME_IMAGE: undefined,
      DB: hookD1(env.DB, "claim_attempts + 1", async () => {
        triedNoImage = true;
      }),
    } as unknown as Bindings;
    expect((await claimRunnerJobs(noImage, r.principal, 3)).jobs).toEqual([]);
    expect(triedNoImage).toBe(false);
    // The same holds for the secret and the records bucket, through the service.
    for (const gap of [
      { PRESCREEN_CALLBACK_SECRET: undefined },
      { COMPUTE_RECORDS: undefined },
      { COMPUTE_RUNTIME_IMAGE: undefined },
    ]) {
      expect((await claimRunnerJobs({ ...env, ...gap } as Bindings, r.principal, 3)).jobs).toEqual(
        [],
      );
    }
    expect((await row(jobId)).claim_attempts).toBe(0);
    expect((await claimOne(r)).id).toBe(jobId);
  });

  test("a records bucket that throws for one job COUNTS its claim, goes on to the next job, and ends the poisoned row claims_exhausted after three (MUTATION: uncount the give-back, or stop at the first throw)", async () => {
    const r = await runner();
    const [one, two, three] = [await dispatch(), await dispatch(), await dispatch()] as [
      string,
      string,
      string,
    ];
    for (const [i, id] of [one, two, three].entries()) {
      await age(id, "created_at", `-${3 - i} minutes`);
    }
    const real = fx.harness.records;
    const down = {
      put: (k: string, v: unknown, o?: unknown) =>
        real.put(k, v as ArrayBuffer, o as Parameters<R2Bucket["put"]>[2]),
      get: async (key: string) => {
        if (key === recordKey(two, "spec.json")) throw new Error("the store is down for this one");
        return real.get(key);
      },
      head: (k: string) => real.head(k),
      delete: (k: string) => real.delete(k),
      list: (o?: Parameters<R2Bucket["list"]>[0]) => real.list(o),
    } as unknown as R2Bucket;
    const broken = { ...env, COMPUTE_RECORDS: down };
    // Call 1: the first job is answered; the poisoned one is claimed twice more (counted) and given back each time.
    const first = await claimRunnerJobs(broken, r.principal, 3);
    expect(first.jobs.map((j) => j.id)).toEqual([one]);
    expect(await row(two)).toMatchObject({ state: "created", runner_id: null, claim_attempts: 2 });
    // Call 2: its third claim is counted too, and then the NEXT job is claimed (the pool is not stalled).
    const second = await claimRunnerJobs(broken, r.principal, 3);
    expect(second.jobs.map((j) => j.id)).toEqual([three]);
    expect(await row(two)).toMatchObject({ claim_attempts: 3, runner_id: null });
    // And the sweep ends it: three counted claims.
    await sweepRunnerLeases(env);
    expect(await row(two)).toMatchObject({
      state: "failed",
      failure_code: "runner_lost",
      failure_detail: "claims_exhausted",
    });
  });

  test("a database that fails the second claim statement still answers the job already built, and does not throw (MUTATION: drop the try around the claim statement)", async () => {
    const r = await runner();
    const [one, two] = [await dispatch(), await dispatch()] as [string, string];
    await age(one, "created_at", "-2 minutes");
    await age(two, "created_at", "-1 minutes");
    let n = 0;
    const real = env.DB;
    const flaky = {
      prepare(text: string) {
        const st = real.prepare(text) as unknown as D1Statement;
        const api = {
          bind(...p: unknown[]) {
            st.bind(...p);
            return api;
          },
          async run() {
            if (text.includes("claim_attempts + 1") && ++n === 2)
              throw new Error("the database failed");
            return st.run();
          },
          first: () => st.first(),
          all: () => st.all(),
          __execForBatch: () => st.__execForBatch(),
        };
        return api;
      },
      batch: (stmts: unknown[]) =>
        (real as unknown as { batch(s: unknown[]): unknown }).batch(stmts),
    } as unknown as D1Database;
    const answered = await claimRunnerJobs({ ...env, DB: flaky }, r.principal, 3);
    expect(answered.jobs.map((j) => j.id)).toEqual([one]);
    expect((await row(two)).runner_id).toBeNull();
  });

  test("a specification that can never be built ends the job failed launch_failed (invalid_spec), settled with charge 0, and the next job is still answered", async () => {
    const r = await runner();
    const bad = await dispatch();
    const good = await dispatch();
    await age(bad, "created_at", "-2 minutes");
    await age(good, "created_at", "-1 minutes");
    await fx.harness.records.delete(recordKey(bad, "spec.json"));
    const answered = await claimRunnerJobs(env, r.principal, 2);
    expect(answered.jobs.map((j) => j.id)).toEqual([good]);
    const job = await row(bad);
    expect(job).toMatchObject({
      state: "failed",
      failure_code: "launch_failed",
      failure_detail: "invalid_spec",
      charged_milli: 0,
      platform_failure: 1,
    });
    expect(job.settled_final_at).not.toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM compute_ledger WHERE job_id = ?1", bad)).toBe(0);
  });
});

describe("the sweep cannot be starved", () => {
  /** Waiting rows whose records never landed and whose specification can no longer be rebuilt. */
  async function unreplayable(n: number): Promise<string[]> {
    const bad = { ...env, COMPUTE_RECORDS: failing(1_000_000) };
    const made: string[] = [];
    for (let i = 0; i < n; i++) {
      const id = await dataset();
      const r = await dispatchPipelineJob(bad, {
        recipe: "nemar-floor",
        datasetId: id,
        actor: { kind: "admin", userId: ids.admin },
        executor: "runner",
      });
      if (!r.ok) throw new Error(`could not dispatch: ${r.code}`);
      await age(r.jobId, "created_at", "-6 minutes");
      github.tag(id, "v1.0.0", "f".repeat(40));
      made.push(r.jobId);
    }
    return made;
  }

  test("ten or more rows the replay can never rebuild do not stop the other steps, and rotate (MUTATION: one shared budget; or drop the examined_at order)", async () => {
    // A claimed job with a recorded cancel and an expired lease: step 2 must still end it.
    const { jobId } = await claimed();
    const stuck = await unreplayable(11);
    await admin("POST", `/compute/jobs/${jobId}/cancel`);
    await age(jobId, "lease_expires_at", "-1 minute");

    const first = await sweepRunnerLeases(env);
    expect(first.cancelled).toBe(1);
    expect((await row(jobId)).state).toBe("cancelled");
    expect(first.saturated).toBeGreaterThanOrEqual(1);
    const examined = async () =>
      await count(
        `SELECT COUNT(*) AS n FROM compute_jobs WHERE id IN (${stuck.map(() => "?").join(",")}) AND examined_at IS NOT NULL`,
        ...stuck,
      );
    expect(await examined()).toBe(10);
    // Rotation: the one the first call did not reach is the first of the second.
    await sweepRunnerLeases(env);
    expect(await examined()).toBe(11);
    expect((await row(stuck[0] as string)).state).toBe("created");
  });

  test("a row whose records never landed and could not be replayed for an hour ends failed records_unavailable, which frees its slot (MUTATION: drop the give-up step)", async () => {
    const stuck = await unreplayable(11);
    for (const id of stuck) await age(id, "created_at", "-61 minutes");
    const first = await sweepRunnerLeases(env);
    expect(first.records_lost).toBe(10);
    const second = await sweepRunnerLeases(env);
    expect(second.records_lost).toBe(1);
    for (const id of stuck) {
      const job = await row(id);
      expect(job).toMatchObject({
        state: "failed",
        failure_code: "records_unavailable",
        failure_detail: "records_unreadable",
        charged_milli: 0,
      });
      expect(job.settled_final_at).not.toBeNull();
    }
  });

  test("a row left unwritten well past the window is an attention word (runner_records_unwritten)", async () => {
    const [id] = await unreplayable(1);
    await age(id as string, "created_at", "-130 minutes");
    const res = await admin("GET", "/compute/status");
    expect(res.body.attention).toMatchObject({ runner_records_unwritten: 1 });
    expect(ComputeStatusResponseSchema.safeParse(res.body).success).toBe(true);
  });
});

describe("outputs that completed are never run again", () => {
  test("an uploading heartbeat starts a created job, so its deadline runs", async () => {
    const { r, jobId, entry } = await claimed();
    expect((await heartbeat(r, jobId, entry.lease_id, "uploading")).status).toBe(200);
    const job = await row(jobId);
    expect(job.state).toBe("archiving");
    expect(job.started_at).not.toBeNull();
  });

  test("a claim whose outputs completed but never sent started is verified, not released and run again (MUTATION: drop the outputs term of the release)", async () => {
    const { jobId, entry } = await claimed();
    expect((await uploadAs(entry)).complete).toBe(200);
    await age(jobId, "lease_expires_at", "-1 minute");
    const swept = await sweepRunnerLeases(env);
    expect(swept.released).toBe(0);
    const job = await row(jobId);
    expect(job).toMatchObject({ state: "finished", claim_attempts: 1, charged_milli: 0 });
    expect(job.results_verified_at).not.toBeNull();
  });
});

describe("outputs that completed are verified even when no claims are left", () => {
  test("a claim on its last attempt whose outputs completed is verified, not failed claims_exhausted (MUTATION: drop the outputs term of the exhausted rows)", async () => {
    const { jobId, entry } = await claimed();
    expect((await uploadAs(entry)).complete).toBe(200);
    await sql("UPDATE compute_jobs SET claim_attempts = 3 WHERE id = ?1", jobId);
    await age(jobId, "lease_expires_at", "-1 minute");
    const swept = await sweepRunnerLeases(env);
    expect(swept.exhausted).toBe(0);
    expect(await row(jobId)).toMatchObject({ state: "finished", failure_code: null });
  });
});

describe("a runner that ignores a cancel", () => {
  test("keeps renewing its lease and is ended cancelled at the deadline (MUTATION: exclude cancel-requested rows from the deadline)", async () => {
    const { r, jobId, entry } = await claimed();
    await heartbeat(r, jobId, entry.lease_id, "started");
    await admin("POST", `/compute/jobs/${jobId}/cancel`);
    await age(jobId, "started_at", `-${FLOOR_MINUTES + 16} minutes`);
    expect((await heartbeat(r, jobId, entry.lease_id, "uploading")).body.cancel).toBe(true);
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({
      state: "cancelled",
      cancel_reason: "admin",
      failure_code: null,
    });
  });
});

describe("a claim is bounded by what the runner registered", () => {
  test("two jobs fit eight cores and 40 GB, the third waits for room, however many slots are asked for (MUTATION: drop the held terms)", async () => {
    const r = await runner(env, { cores: 8, memory_mb: 40_000 });
    const wanted = [await dispatch(), await dispatch(), await dispatch()];
    for (const [i, id] of wanted.entries()) await age(id, "created_at", `-${3 - i} minutes`);
    const jobs = RunnerClaimResponseSchema.parse((await claim(r, 32)).body)
      .jobs as unknown as Claimed[];
    expect(jobs.map((j) => j.id)).toEqual([wanted[0], wanted[1]]);
    expect((await row(wanted[2] as string)).runner_id).toBeNull();
    // A job that ends gives its room back.
    const first = jobs[0] as Claimed;
    expect((await complete(r, first.id, first.lease_id, { exit_number: 13 })).body.state).toBe(
      "failed",
    );
    expect((await claimOne(r)).id).toBe(wanted[2]);
  });
});

describe("a poll does not wait on the slow steps", () => {
  test("a claim answers while a verification waits on the results bucket, and the verification finishes afterwards (MUTATION: run the slow steps inline)", async () => {
    const { r: a, jobId: slowJob, entry } = await claimed();
    await heartbeat(a, slowJob, entry.lease_id, "started");
    expect((await uploadAs(entry)).complete).toBe(200);
    await age(slowJob, "lease_expires_at", "-1 minute");
    const waiting = await dispatch();
    const b = await runner();

    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const real = fx.harness.results;
    const gated = {
      put: (k: string, v: unknown, o?: unknown) =>
        real.put(k, v as ArrayBuffer, o as Parameters<R2Bucket["put"]>[2]),
      get: (k: string) => real.get(k),
      head: (k: string) => real.head(k),
      delete: (k: string) => real.delete(k),
      list: async (o?: Parameters<R2Bucket["list"]>[0]) => {
        await gate;
        return real.list(o);
      },
    } as unknown as R2Bucket;
    const saved = env;
    env = { ...saved, COMPUTE_RESULTS: gated };
    let answered: Reply;
    try {
      answered = await claim(b, 1);
    } finally {
      env = saved;
    }
    // Answered with the waiting job, while the verification still waits.
    expect((answered.body.jobs as Array<{ id: string }>).map((j) => j.id)).toEqual([waiting]);
    expect((await row(slowJob)).state).toBe("unreported");
    open();
    await flush();
    expect(await row(slowJob)).toMatchObject({ state: "finished", charged_milli: 0 });
  });
});

describe("the runner sweep ignores what is not a runner's", () => {
  test("a Tapis row that is terminal and uncopied is not copied by the runner sweep (MUTATION: drop executor = 'runner' from RUNNER_UNCOPIED_SQL)", async () => {
    await sql(
      `INSERT INTO compute_jobs
         (id, source, kind, state, app_id, app_version, spec_digest, partition, pool, nodes,
          cores_per_node, minutes, ended_at, settled_provisional_at)
       VALUES ('job_${"7".repeat(24)}', 'pipeline', 'batch', 'finished', 'a', '1', ?1, 'shared', 'cpu',
               1, 1, 1, datetime('now'), datetime('now'))`,
      "a".repeat(64),
    );
    // The Tapis list still holds it (the runner sweep must not be the one that takes it).
    const tapisList = (await env.DB.prepare(UNCOPIED_TERMINAL_SQL).bind(10).all()).results;
    expect(tapisList).toHaveLength(1);
    const swept = await sweepRunnerLeases(env);
    expect(swept.copied).toBe(0);
    expect((await row(`job_${"7".repeat(24)}`)).result_records_at).toBeNull();
  });

  test("a claim with no claims left is failed, not released (MUTATION: drop claim_attempts < from the release)", async () => {
    const { jobId } = await claimed();
    await sql("UPDATE compute_jobs SET claim_attempts = 3 WHERE id = ?1", jobId);
    await age(jobId, "lease_expires_at", "-1 minute");
    const swept = await sweepRunnerLeases(env);
    expect(swept.released).toBe(0);
    expect(swept.exhausted).toBe(1);
    expect(await row(jobId)).toMatchObject({ state: "failed", failure_detail: "claims_exhausted" });
  });
});

// --- Review round 2 ---------------------------------------------------------------------------------------------

describe("the replay of records is throttled, bounded and last", () => {
  /** Waiting rows whose records never landed (the store was down), old enough to replay. */
  async function unwritten(n: number, minutes = 6): Promise<Array<{ jobId: string; id: string }>> {
    const bad = { ...env, COMPUTE_RECORDS: failing(1_000_000) };
    const made: Array<{ jobId: string; id: string }> = [];
    for (let i = 0; i < n; i++) {
      const id = await dataset();
      const r = await dispatchPipelineJob(bad, {
        recipe: "nemar-floor",
        datasetId: id,
        actor: { kind: "admin", userId: ids.admin },
        executor: "runner",
      });
      if (!r.ok) throw new Error(`could not dispatch: ${r.code}`);
      await age(r.jobId, "created_at", `-${minutes} minutes`);
      made.push({ jobId: r.jobId, id });
    }
    return made;
  }

  test("with ten unwritten rows and the store down, a second poll within five minutes asks GitHub for nothing; five minutes later it asks again (MUTATION: drop the examined_at throttle)", async () => {
    const rows = await unwritten(10);
    const down = { ...env, COMPUTE_RECORDS: failing(1_000_000) };
    github.log.length = 0;
    const first = await sweepRunnerLeases(down);
    const asked = github.log.length;
    expect(asked).toBeGreaterThan(0);
    expect(first.replayed).toBe(0);
    await sweepRunnerLeases(down);
    await sweepRunnerLeases(down);
    expect(github.log.length).toBe(asked);
    for (const { jobId } of rows) await age(jobId, "examined_at", "-6 minutes");
    await sweepRunnerLeases(down);
    expect(github.log.length).toBeGreaterThan(asked);
  });

  test("verifications and copies run before the replays, so a slow GitHub keeps neither from running (MUTATION: run the replays first)", async () => {
    const { r, jobId, entry } = await claimed();
    await heartbeat(r, jobId, entry.lease_id, "started");
    expect((await uploadAs(entry)).complete).toBe(200);
    await age(jobId, "lease_expires_at", "-1 minute");
    await unwritten(1);
    github.stall(2500, "github");
    let settled = false;
    let deferred: Promise<unknown> = Promise.resolve();
    await sweepRunnerLeases(env, env.DB, {
      defer: (p) => {
        deferred = p.then(() => {
          settled = true;
        });
      },
      replayBoundMs: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    // The replay still waits on GitHub; the verification and the copy are done.
    expect(settled).toBe(false);
    const job = await row(jobId);
    expect(job.state).toBe("finished");
    expect(job.result_records_at).not.toBeNull();
    await deferred;
  });

  test("one replay is bounded: a GitHub that stalls for seconds holds the slow phase for the bound only (MUTATION: drop the bound)", async () => {
    await unwritten(1);
    github.stall(2500, "github");
    let deferred: Promise<unknown> = Promise.resolve();
    await sweepRunnerLeases(env, env.DB, {
      defer: (p) => {
        deferred = p;
      },
      replayBoundMs: 200,
    });
    const started = Date.now();
    await deferred;
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("no replay starts after the phase's allowance (MUTATION: drop the allowance)", async () => {
    await unwritten(3);
    github.stall(400, "github");
    let deferred: Promise<unknown> = Promise.resolve();
    github.log.length = 0;
    await sweepRunnerLeases(env, env.DB, {
      defer: (p) => {
        deferred = p;
      },
      replayBoundMs: 5000,
      replayPhaseMs: 100,
    });
    await deferred;
    // The first replay runs (the allowance is checked before each one after the first has started the clock), the rest do not.
    const rows = github.log.filter((l) => l.path.includes("/commits/")).length;
    expect(rows).toBeLessThanOrEqual(1);
  });

  test("a row aged past the window whose replay now succeeds is replayed, not given up on, and no records are written onto a failed row (MUTATION: give up before the replay)", async () => {
    const [stuck] = await unwritten(1, 61);
    const swept = await sweepRunnerLeases(env);
    expect(swept.replayed).toBe(1);
    expect(swept.records_lost).toBe(0);
    const job = await row(stuck?.jobId as string);
    expect(job.state).toBe("created");
    expect(job.records_written_at).not.toBeNull();
  });

  test("a row aged past the window whose source cannot be reached is not given up on: an unreachable source is not a mismatch (MUTATION: treat unreachable as a mismatch)", async () => {
    const [stuck] = await unwritten(1, 61);
    github.tag(stuck?.id as string, "v1.0.0", { http: 500 });
    const swept = await sweepRunnerLeases(env);
    expect(swept.records_lost).toBe(0);
    expect(swept.replayed).toBe(0);
    expect((await row(stuck?.jobId as string)).state).toBe("created");
  });

  test("a row aged past the window whose source no longer says what was recorded is given up on, in the same call as its replay", async () => {
    const [stuck] = await unwritten(1, 61);
    github.tag(stuck?.id as string, "v1.0.0", "f".repeat(40));
    const swept = await sweepRunnerLeases(env);
    expect(swept.records_lost).toBe(1);
    expect(swept.replayed).toBe(0);
    expect(await row(stuck?.jobId as string)).toMatchObject({
      state: "failed",
      failure_code: "records_unavailable",
    });
  });
});

describe("a claim whose outputs were declared is never released", () => {
  test("declared but not completed: not released, unreported keeping its lease, and given up on after the wait (MUTATION: drop results_bytes IS NULL from the release)", async () => {
    const { jobId, entry } = await claimed();
    expect((await uploadAs(entry, { skipComplete: true })).outputs).toBe(200);
    await age(jobId, "lease_expires_at", "-1 minute");
    const swept = await sweepRunnerLeases(env);
    expect(swept.released).toBe(0);
    expect(await row(jobId)).toMatchObject({
      state: "unreported",
      lease_id: entry.lease_id,
      claim_attempts: 1,
    });
    await age(jobId, "lease_expires_at", "-61 minutes");
    await sweepRunnerLeases(env);
    expect(await row(jobId)).toMatchObject({ state: "failed", failure_detail: "lease_expired" });
  });

  test("declared on the last claim: unreported too, not failed claims_exhausted (MUTATION: drop the results_bytes term of the exhausted rows)", async () => {
    const { jobId, entry } = await claimed();
    expect((await uploadAs(entry, { skipComplete: true })).outputs).toBe(200);
    await sql("UPDATE compute_jobs SET claim_attempts = 3 WHERE id = ?1", jobId);
    await age(jobId, "lease_expires_at", "-1 minute");
    const swept = await sweepRunnerLeases(env);
    expect(swept.exhausted).toBe(0);
    expect((await row(jobId)).state).toBe("unreported");
  });
});

describe("a completion that lost its commit to a heartbeat", () => {
  test("is committed again from the row read anew, and answers the end state (MUTATION: no second commit)", async () => {
    const { r, jobId, entry } = await claimed();
    await heartbeat(r, jobId, entry.lease_id, "started");
    expect((await row(jobId)).state).toBe("running");
    const hooked = {
      ...env,
      DB: hookD1(env.DB, "failure_detail = COALESCE(?5", async () => {
        expect((await heartbeat(r, jobId, entry.lease_id, "uploading")).status).toBe(200);
      }),
    };
    const res = await completeRunnerJob(
      hooked,
      r.principal,
      completeBody(jobId, entry.lease_id) as never,
    );
    expect(res).toMatchObject({ ok: true, state: "failed" });
    const job = await row(jobId);
    expect(job).toMatchObject({
      state: "failed",
      failure_code: "runtime_error",
      runner_wall_seconds: 77,
    });
    expect(job.settled_final_at).not.toBeNull();
  });
});

describe("the lease statement is chosen fail-closed (a source search)", () => {
  test("commitTerminal carries the lease for anything that is not a Tapis row (MUTATION: === runner)", () => {
    const src = readFileSync(join(import.meta.dir, "../src/services/compute-lifecycle.ts"), "utf8");
    expect(src).toContain('const runnerRow = job.executor !== "tapis";');
  });
});

describe("a waiting job that can never be claimed does not hold a slot", () => {
  const live = () =>
    count("SELECT COUNT(*) AS n FROM compute_jobs WHERE executor = 'runner' AND state = 'created'");

  test("a dataset made private (or withdrawn) is ended dataset_ineligible, its slot freed; an eligible job is untouched", async () => {
    await setPolicy(env.DB, ids.owner, { runners: { maxLiveJobs: { cpu: 2, gpu: 8 } } });
    const gone = await dataset();
    const withdrawn = await dataset();
    const kept = await dispatch();
    const goneJob = await dispatch(env, gone);
    expect(await live()).toBe(2);
    await sql("UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?1", gone);
    await age(goneJob, "created_at", "-11 minutes");
    await age(kept, "created_at", "-11 minutes");
    const swept = await sweepRunnerLeases(env);
    expect(swept.ineligible).toBe(1);
    expect(await row(goneJob)).toMatchObject({
      state: "failed",
      failure_code: "runner_lost",
      failure_detail: "dataset_ineligible",
      charged_milli: 0,
    });
    expect((await row(kept)).state).toBe("created");
    // The slot is free again: a job over the (eligible) dataset fits.
    const fits = await dispatchPipelineJob(env, {
      recipe: "nemar-floor",
      datasetId: withdrawn,
      actor: { kind: "admin", userId: ids.admin },
      executor: "runner",
    });
    expect(fits.ok).toBe(true);
    // A withdrawn dataset is ended too.
    if (fits.ok) {
      await sql(
        "UPDATE datasets SET withdrawn_at = datetime('now') WHERE dataset_id = ?1",
        withdrawn,
      );
      await age(fits.jobId, "created_at", "-11 minutes");
      expect((await sweepRunnerLeases(env)).ineligible).toBe(1);
      expect((await row(fits.jobId)).failure_detail).toBe("dataset_ineligible");
    }
  });

  test("a deleted dataset ends its waiting job on the next sweep", async () => {
    const id = await dataset();
    const jobId = await dispatch(env, id);
    await sql("PRAGMA foreign_keys = OFF");
    await sql("DELETE FROM datasets WHERE dataset_id = ?1", id);
    await age(jobId, "created_at", "-11 minutes");
    const swept = await sweepRunnerLeases(env);
    expect(swept.ineligible).toBe(1);
    expect(await row(jobId)).toMatchObject({
      state: "failed",
      failure_detail: "dataset_ineligible",
    });
  });

  test("a job seconds old with no stamp linked yet is being dispatched, not an orphan (MUTATION: drop the age guard)", async () => {
    const jobId = await dispatch();
    // The window between the job insert and LINK_STAMP_SQL: the job exists, no stamp names it yet.
    await sql("UPDATE compute_pipeline_stamps SET job_id = NULL WHERE job_id = ?1", jobId);
    expect((await sweepRunnerLeases(env)).ineligible).toBe(0);
    expect((await row(jobId)).state).toBe("created");
    // Once it is old enough to have been linked, an unlinked job is an orphan.
    await age(jobId, "created_at", "-11 minutes");
    expect((await sweepRunnerLeases(env)).ineligible).toBe(1);
  });

  test("a job waiting over a day is the runner_waiting_stale attention word; a fresh one is not", async () => {
    const stale = await dispatch();
    await dispatch();
    await age(stale, "created_at", "-25 hours");
    const res = await admin("GET", "/compute/status");
    expect(res.body.attention).toMatchObject({ runner_waiting_stale: 1 });
    expect(ComputeStatusResponseSchema.safeParse(res.body).success).toBe(true);
  });
});

// --- A floor job's memory, sized from its dataset (ADR 0163) ------------------------------------------------------

describe("a floor job's memory is sized from its dataset's serving index (ADR 0163)", () => {
  /** An index of `n` stores of 64 channels by 75,000 samples: one worker 824 MiB, three at once 3072 granted. */
  const smallIndex = (n: number, over: Record<string, unknown> = {}) => ({
    source_commit: COMMIT,
    store_count: n,
    stores: Array.from({ length: n }, (_, i) => ({
      path: `sub-${i}/eeg/sub-${i}_task-rest_eeg.set`,
      zarr: `sub-${i}/eeg/sub-${i}_task-rest_eeg.zarr`,
      groups: [
        {
          name: "eeg_250hz",
          modality: "EEG",
          rate: 250,
          n_channels: 64,
          n_samples: 75_000,
          ...over,
        },
      ],
    })),
  });

  /** A dataset whose index lists `index`'s stores. */
  async function sizedDataset(index: Record<string, unknown>): Promise<string> {
    const id = await dataset();
    github.index(id, index);
    return id;
  }

  test("the job row, the claim's answer and the dry run carry the sized figure (MUTATION: grant the registry's figure)", async () => {
    const id = await sizedDataset(smallIndex(3));
    const dry = await pipelineDryRun(env, {
      recipe: "nemar-floor",
      datasetId: id,
      executor: "runner",
    });
    expect(dry).toMatchObject({
      ok: true,
      would_dispatch: [
        { dataset_id: id, version: "v1.0.0", memory_mb: 3072, memory_basis: "sized" },
      ],
    });
    const jobId = await dispatch(env, id);
    expect(await row(jobId)).toMatchObject({ memory_mb: 3072, cores_per_node: 4 });
    const spec = JSON.parse(
      await ((await fx.harness.records.get(recordKey(jobId, "spec.json"))) as R2ObjectBody).text(),
    );
    expect(spec.memory_mb).toBe(3072);
    const entry = (await claimOne(await runner())) as Claimed & { memory_mb: number };
    expect([entry.id, entry.memory_mb]).toEqual([jobId, 3072]);
  });

  test("the claim holds the sized figure against the registration: 8192 MB admits two jobs of 3072 and not a third, and no job of the registry's 16384 (MUTATION: hold the registry's figure)", async () => {
    const r = await runner(env, { memory_mb: 8192 });
    const wanted = [
      await dispatch(env, await sizedDataset(smallIndex(3))),
      await dispatch(env, await sizedDataset(smallIndex(3))),
      await dispatch(env, await sizedDataset(smallIndex(3))),
    ];
    for (const [i, id] of wanted.entries()) await age(id, "created_at", `-${3 - i} minutes`);
    const first = RunnerClaimResponseSchema.parse((await claim(r, 3)).body)
      .jobs as unknown as Claimed[];
    expect(first.map((j) => j.id)).toEqual(wanted.slice(0, 2));
    expect(RunnerClaimResponseSchema.parse((await claim(r, 3)).body).jobs).toHaveLength(0);
    // A dataset whose index lists no stores is granted the registry's figure, which this runner cannot hold at all.
    const other = await runner(env, { memory_mb: 8192 });
    const unsized = await dispatch(env, await sizedDataset(smallIndex(0)));
    expect((await row(unsized)).memory_mb).toBe(16384);
    const answered = RunnerClaimResponseSchema.parse((await claim(other, 3)).body)
      .jobs as unknown as Claimed[];
    expect(answered.map((j) => j.id)).toEqual([wanted[2]]);
  });

  test("an index that does not state a store's size gives the registry's figure, and the floor, which writes signals from 1.0.0-b6, is not dispatched on it: the dry run is blocked index_unsized (MUTATION: size from the stores that are known)", async () => {
    const index = smallIndex(3, { n_samples: null });
    const floor = findRecipe("nemar-floor") as NonNullable<ReturnType<typeof findRecipe>>;
    expect(recipeMemory(floor, "zarr", floorStoreSizes(index))).toEqual({
      basis: "registry",
      memoryMb: 16384,
    });
    // ADR 0176 decision 11 (card SIG1c): a signal recipe's Zarr job needs every store's size for its bound, so the
    // registry's figure is never a dispatched floor job's on such an index
    const id = await sizedDataset(index);
    const dry = await pipelineDryRun(env, {
      recipe: "nemar-floor",
      datasetId: id,
      executor: "runner",
    });
    expect(dry).toMatchObject({ would_dispatch: [], blocked: { code: "index_unsized" } });
  });

  const large = { n_channels: 49, n_samples: 10_498_750 };
  const larger = { n_channels: 46, n_samples: 21_595_500 };
  const run = (id: string, dryRun = false) =>
    admin("POST", "/compute/pipeline/run", "admin", {
      recipe: "nemar-floor",
      dataset: id,
      executor: "runner",
      dry_run: dryRun,
    });

  test("a live 96 GiB CPU registration admits a 54,784 MiB job and the dry run previews the same grant (MUTATION: cap the grant at 16 GiB)", async () => {
    await runner(env, { memory_mb: 16_384 });
    const bigRunner = await runner(env, { memory_mb: 98_304 });
    const id = await sizedDataset(smallIndex(1, large));
    expect((await run(id, true)).body).toMatchObject({
      ok: true,
      would_dispatch: [
        { dataset_id: id, version: "v1.0.0", memory_mb: 54_784, memory_basis: "sized" },
      ],
    });
    const jobId = await dispatch(env, id);
    expect((await row(jobId)).memory_mb).toBe(54_784);
    expect(await count("SELECT COUNT(*) AS n FROM compute_jobs")).toBe(1);

    await revokeRunner(bigRunner.id);
    const duplicate = await run(id);
    expect([duplicate.status, duplicate.body.code]).toEqual([409, "live_attempt_exists"]);
  });

  test("needs_runner_memory names 104,960 MiB, records a refusal, and admits a later dispatch with a bigger runner (MUTATION: drop the refusal or use a fixed runner limit)", async () => {
    await runner(env, { memory_mb: 16_384 });
    await runner(env, { memory_mb: 98_304 });
    const id = await sizedDataset(smallIndex(1, larger));
    const refused = await run(id);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({
      ok: false,
      code: "needs_runner_memory",
      error:
        "That dataset's largest recording needs more memory than any live CPU runner has (memory_mb says how much), so no job was made; register a larger runner, or wait for the chunked floor.",
      dataset_id: id,
      version: "v1.0.0",
      stamp_id: expect.any(Number),
      memory_mb: 104_960,
    });
    const stamps = await env.DB.prepare(
      "SELECT state, refusal_code, job_id FROM compute_pipeline_stamps WHERE dataset_id = ?",
    )
      .bind(id)
      .all();
    expect(stamps.results).toEqual([
      { state: "refused", refusal_code: "needs_runner_memory", job_id: null },
    ]);
    expect(await count("SELECT COUNT(*) AS n FROM compute_jobs")).toBe(0);

    const preview = await run(id, true);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      ok: true,
      would_dispatch: [],
      blocked: {
        code: "needs_runner_memory",
        blocked_by: [],
        version: "v1.0.0",
        memory_mb: 104_960,
      },
    });
    await runner(env, { memory_mb: 131_072 });
    expect((await row(await dispatch(env, id))).memory_mb).toBe(104_960);
  });

  test("revoked CPU and live GPU registrations do not raise the CPU limit (MUTATION: drop the revoke or pool term)", async () => {
    await runner(env, { memory_mb: 16_384 });
    const revoked = await runner(env, { memory_mb: 98_304 });
    expect((await revokeRunner(revoked.id)).status).toBe(200);
    await runner(env, { pool: "gpu", gpus: 1, memory_mb: 200_000 });
    const id = await sizedDataset(smallIndex(1, large));
    const refused = await run(id);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      ok: false,
      code: "needs_runner_memory",
      memory_mb: 54_784,
    });
    expect((await run(id, true)).body).toMatchObject({
      would_dispatch: [],
      blocked: { code: "needs_runner_memory", memory_mb: 54_784 },
    });
  });

  test("without a CPU registration whose owner still stands, the live memory limit falls back to 16 GiB", async () => {
    await runner(env, { memory_mb: 98_304 });
    await sql("UPDATE users SET role = 'admin' WHERE id = ?1", ids.owner);
    const smallId = await sizedDataset(smallIndex(8, { n_channels: 60, n_samples: 1_000_000 }));
    expect((await row(await dispatch(env, smallId))).memory_mb).toBe(16_384);
    const largeId = await sizedDataset(smallIndex(1, large));
    expect((await run(largeId)).body).toMatchObject({
      ok: false,
      code: "needs_runner_memory",
      memory_mb: 54_784,
    });
  });

  test("a job above 16 GiB replays its stored grant after the large runner is revoked (MUTATION: omit the stored grant from the rebuilt specification)", async () => {
    const bad = fx.env({
      ENVIRONMENT: "development",
      COMPUTE_RUNNERS_ENABLED: "1",
      API_BASE_URL: base,
      COMPUTE_RECORDS: failing(2),
    });
    const largeRunner = await runner(env, { memory_mb: 98_304 });
    const id = await sizedDataset(smallIndex(1, large));
    const made = await dispatchPipelineJob(bad, {
      recipe: "nemar-floor",
      datasetId: id,
      actor: { kind: "admin", userId: ids.admin },
      executor: "runner",
    });
    expect(made.ok && made.recordsWritten).toBe(false);
    const jobId = (made as { jobId: string }).jobId;
    expect((await row(jobId)).memory_mb).toBe(54_784);
    expect((await revokeRunner(largeRunner.id)).status).toBe(200);
    await age(jobId, "created_at", "-6 minutes");
    expect((await sweepRunnerLeases(env)).replayed).toBe(1);
    expect((await row(jobId)).records_written_at).not.toBeNull();
    expect((await row(jobId)).memory_mb).toBe(54_784);
  });
});

// --- A signal recipe's job bound and the runner's free disk (card SIG1c; ADR 0176 decision 11) --------------------

describe("a signal recipe's job is bounded by its dataset's stores, and a runner's free disk by that bound (card SIG1c)", () => {
  const GIB = 1024 ** 3;
  const signalSeam = globalThis as { NEMAR_SIGNAL_RECIPES?: unknown };

  /** An index of 120 EEG stores of 64 channels whose `int16` level 0 sums to exactly 30 GiB. */
  const thirtyGibIndex = (over: Record<string, unknown> = {}) => ({
    source_commit: COMMIT,
    store_count: 120,
    stores: Array.from({ length: 120 }, (_, i) => ({
      path: `sub-${i}/eeg/sub-${i}_task-rest_eeg.set`,
      zarr: `sub-${i}/eeg/sub-${i}_task-rest_eeg.zarr`,
      groups: [
        {
          name: "eeg_250hz",
          modality: "EEG",
          rate: 250,
          n_channels: 64,
          n_samples: 2_097_152,
          ...over,
        },
      ],
    })),
  });

  /**
   * An index that lists no EEG store: the floor's Zarr job over it adds no signal bytes, so its bound is the policy's
   * alone. nemar-floor writes signals from 1.0.0-b6 on (card B6), so this is how a case makes a job of the policy's
   * bound beside a signal job.
   */
  const noEegIndex = () => ({ source_commit: COMMIT, store_count: 0, stores: [] });

  async function indexed(index: Record<string, unknown>): Promise<string> {
    const id = await dataset();
    github.index(id, index);
    return id;
  }

  const stampOf = async (jobId: string) =>
    (await env.DB.prepare("SELECT id, signal_bytes FROM compute_pipeline_stamps WHERE job_id = ?1")
      .bind(jobId)
      .first<{ id: number; signal_bytes: number | null }>()) as {
      id: number;
      signal_bytes: number | null;
    };

  /** Dispatch the floor, which writes signals (its own entry since card B6; the seam that stood for it is harmless). */
  async function dispatchSignals(datasetId: string): Promise<string> {
    signalSeam.NEMAR_SIGNAL_RECIPES = ["nemar-floor"];
    try {
      return await dispatch(env, datasetId);
    } finally {
      signalSeam.NEMAR_SIGNAL_RECIPES = undefined;
    }
  }

  test("the dispatch keeps 30 GiB of int16 on the stamp of a signal recipe's job, so its bound is 50 GiB; an index of no EEG store keeps 0 (MUTATION: write the bytes for every recipe)", async () => {
    const jobId = await dispatchSignals(await indexed(thirtyGibIndex()));
    expect((await stampOf(jobId)).signal_bytes).toBe(30 * GIB);
    const job = (await getJob(env.DB, jobId)) as NonNullable<Awaited<ReturnType<typeof getJob>>>;
    // The default policy's 20 GiB a job, plus the stamp's 30.
    expect(jobByteBound(20 * GIB, await jobSignalBytes(env.DB, job))).toBe(50 * GIB);
    const plain = await dispatch(env, await indexed(noEegIndex()));
    expect((await stampOf(plain)).signal_bytes).toBe(0);
  });

  /** Dispatch the floor as a signal recipe and return the refusal, which a case expects. */
  async function refusedSignals(datasetId: string) {
    signalSeam.NEMAR_SIGNAL_RECIPES = ["nemar-floor"];
    try {
      return await dispatchPipelineJob(env, {
        recipe: "nemar-floor",
        datasetId,
        actor: { kind: "admin", userId: ids.admin },
        executor: "runner",
      });
    } finally {
      signalSeam.NEMAR_SIGNAL_RECIPES = undefined;
    }
  }

  const twoEegGroups = () => ({
    source_commit: COMMIT,
    store_count: 1,
    stores: [
      {
        path: "sub-0/eeg/sub-0_task-rest_eeg.set",
        zarr: "sub-0/eeg/sub-0_task-rest_eeg.zarr",
        groups: [
          { name: "eeg_a", modality: "EEG", rate: 250, n_channels: 32, n_samples: 1000 },
          { name: "eeg_b", modality: "EEG", rate: 500, n_channels: 32, n_samples: 2000 },
        ],
      },
    ],
  });

  test("an index that does not size every store fails closed: no job, the stamp refused index_unsized, the dry run blocked alike (MUTATION: dispatch with the policy's bound alone)", async () => {
    for (const index of [thirtyGibIndex({ n_samples: null }), twoEegGroups()]) {
      const id = await indexed(index);
      signalSeam.NEMAR_SIGNAL_RECIPES = ["nemar-floor"];
      let dry: Awaited<ReturnType<typeof pipelineDryRun>>;
      try {
        dry = await pipelineDryRun(env, {
          recipe: "nemar-floor",
          datasetId: id,
          executor: "runner",
        });
      } finally {
        signalSeam.NEMAR_SIGNAL_RECIPES = undefined;
      }
      expect(dry).toMatchObject({ would_dispatch: [], blocked: { code: "index_unsized" } });
      const r = await refusedSignals(id);
      expect(r).toMatchObject({ ok: false, code: "index_unsized", datasetId: id });
      const stamps = await env.DB.prepare(
        "SELECT state, refusal_code, job_id FROM compute_pipeline_stamps WHERE dataset_id = ?1",
      )
        .bind(id)
        .all();
      expect(stamps.results).toEqual([
        { state: "refused", refusal_code: "index_unsized", job_id: null },
      ]);
    }
    expect(await count("SELECT COUNT(*) AS n FROM compute_jobs")).toBe(0);
  });

  test("a stamp the bytes could not be written to ends create_failed, and no job is made (MUTATION: go on without checking the write)", async () => {
    const id = await indexed(thirtyGibIndex());
    // SQLite's own way to skip a write: the UPDATE runs and changes no row.
    await sql(`CREATE TRIGGER skip_signal_bytes BEFORE UPDATE OF signal_bytes ON compute_pipeline_stamps
               BEGIN SELECT RAISE(IGNORE); END`);
    try {
      const r = await refusedSignals(id);
      expect(r).toMatchObject({ ok: false, code: "create_failed" });
    } finally {
      await sql("DROP TRIGGER skip_signal_bytes");
    }
    const stamp = await env.DB.prepare(
      "SELECT state, refusal_code, job_id FROM compute_pipeline_stamps WHERE dataset_id = ?1",
    )
      .bind(id)
      .first();
    expect(stamp).toEqual({ state: "failed", refusal_code: "create_failed", job_id: null });
    expect(await count("SELECT COUNT(*) AS n FROM compute_jobs")).toBe(0);
  });

  test("the column holds a whole number of bytes, zero or more (migration 0201's CHECK)", async () => {
    const jobId = await dispatchSignals(await indexed(thirtyGibIndex()));
    const { id } = await stampOf(jobId);
    for (const bad of [-1, 1.5, "thirty"]) {
      await expect(
        (async () =>
          sql("UPDATE compute_pipeline_stamps SET signal_bytes = ?1 WHERE id = ?2", bad, id))(),
      ).rejects.toThrow(/CHECK constraint failed/);
    }
    await sql("UPDATE compute_pipeline_stamps SET signal_bytes = 0 WHERE id = ?1", id);
    expect((await stampOf(jobId)).signal_bytes).toBe(0);
  });

  test("a runner stating 10 GiB free is not handed a 50 GiB job, and a runner stating none is (MUTATION: drop the free-disk term)", async () => {
    const jobId = await dispatchSignals(await indexed(thirtyGibIndex()));
    const small = await runner();
    const tenFree = await claim(small, 3, { free_disk_bytes: 10 * GIB });
    expect(tenFree.status).toBe(200);
    expect(RunnerClaimResponseSchema.parse(tenFree.body).jobs).toHaveLength(0);
    // 50 GiB less one byte is still short of the bound; exactly the bound is enough.
    const almost = await claim(small, 3, { free_disk_bytes: 50 * GIB - 1 });
    expect(RunnerClaimResponseSchema.parse(almost.body).jobs).toHaveLength(0);
    const none = RunnerClaimResponseSchema.parse((await claim(await runner(), 3)).body)
      .jobs as unknown as Claimed[];
    expect(none.map((j) => j.id)).toEqual([jobId]);
  });

  test("a stated disk is used up by each job one claim hands out: 60 GiB admits one 50 GiB job, not two (MUTATION: compare each job with the whole figure)", async () => {
    const first = await dispatchSignals(await indexed(thirtyGibIndex()));
    const second = await dispatchSignals(await indexed(thirtyGibIndex()));
    await age(first, "created_at", "-2 minutes");
    await age(second, "created_at", "-1 minutes");
    const r = await runner();
    const answered = RunnerClaimResponseSchema.parse(
      (await claim(r, 3, { free_disk_bytes: 60 * GIB })).body,
    ).jobs as unknown as Claimed[];
    expect(answered.map((j) => j.id)).toEqual([first]);
    // A job of the policy's bound alone fits beside it in 70 GiB: 50 + 20.
    const plain = await dispatch(env, await indexed(noEegIndex()));
    const other = await runner();
    const both = RunnerClaimResponseSchema.parse(
      (await claim(other, 3, { free_disk_bytes: 70 * GIB })).body,
    ).jobs as unknown as Claimed[];
    expect(both.map((j) => j.id)).toEqual([second, plain]);
  });

  test("a stated free disk below the policy's bound is handed no job at all; zero is a valid figure (MUTATION: skip jobs with no signal bytes)", async () => {
    await dispatch(env, await indexed(noEegIndex()));
    const r = await runner();
    for (const free of [0, 20 * GIB - 1]) {
      const res = await claim(r, 1, { free_disk_bytes: free });
      expect([free, res.status, RunnerClaimResponseSchema.parse(res.body).jobs.length]).toEqual([
        free,
        200,
        0,
      ]);
    }
    expect(
      RunnerClaimResponseSchema.parse((await claim(r, 1, { free_disk_bytes: 20 * GIB })).body).jobs,
    ).toHaveLength(1);
  });

  test("both runner claim forms read revocations twice and the disk form checks the byte bound", () => {
    expect(claimRunnerJobSql({ ENVIRONMENT: "production" } as Bindings)).toBe(CLAIM_RUNNER_JOB_SQL);
    expect(claimRunnerJobSql({ ENVIRONMENT: "production" } as Bindings, true)).toBe(
      CLAIM_RUNNER_JOB_DISK_SQL,
    );
    expect(CLAIM_RUNNER_JOB_SQL).not.toContain("<= ?10");
    const currentRevocations =
      "(SELECT policy_json FROM compute_policy ORDER BY version DESC LIMIT 1), '$.pipelines.revoked'";
    expect(CLAIM_RUNNER_JOB_SQL.split(currentRevocations)).toHaveLength(3);
    expect(CLAIM_RUNNER_JOB_DISK_SQL.split(currentRevocations)).toHaveLength(3);
    expect(CLAIM_RUNNER_JOB_DISK_SQL).toContain("<= ?10");
    // The job's own bound and the held jobs' bounds, over the picked row and the written row.
    expect(CLAIM_RUNNER_JOB_DISK_SQL.split("?11 + COALESCE")).toHaveLength(5);
    expect(claimRunnerJobSql({ ENVIRONMENT: "development" } as Bindings, true)).toBe(
      CLAIM_RUNNER_JOB_DISK_SQL_NONPROD,
    );
    expect(claimRunnerJobSql({ ENVIRONMENT: "development" } as Bindings)).toBe(
      CLAIM_RUNNER_JOB_SQL_NONPROD,
    );
  });

  test("a runner's stated disk counts the jobs it already holds: 60 GiB holding a live 50 GiB job is handed nothing more, 100 GiB is (MUTATION: drop the held jobs' bounds)", async () => {
    const first = await dispatchSignals(await indexed(thirtyGibIndex()));
    const second = await dispatchSignals(await indexed(thirtyGibIndex()));
    await age(first, "created_at", "-2 minutes");
    await age(second, "created_at", "-1 minutes");
    const r = await runner();
    const one = RunnerClaimResponseSchema.parse(
      (await claim(r, 1, { free_disk_bytes: 60 * GIB })).body,
    ).jobs as unknown as Claimed[];
    expect(one.map((j) => j.id)).toEqual([first]);
    // The first job is running: its 50 GiB are still on the runner's disk.
    expect((await heartbeat(r, first, (one[0] as Claimed).lease_id, "started")).status).toBe(200);
    const again = await claim(r, 1, { free_disk_bytes: 60 * GIB });
    expect(RunnerClaimResponseSchema.parse(again.body).jobs).toHaveLength(0);
    const more = RunnerClaimResponseSchema.parse(
      (await claim(r, 1, { free_disk_bytes: 100 * GIB })).body,
    ).jobs as unknown as Claimed[];
    expect(more.map((j) => j.id)).toEqual([second]);
  });

  test("two claims of one runner sent at once, each stating 60 GiB, get at most one 50 GiB job between them (MUTATION: drop the held jobs' bounds)", async () => {
    const racing = { ...env, DB: roundTripD1(env.DB) } as Bindings;
    for (let round = 0; round < 5; round++) {
      // Two more waiting 50 GiB jobs each round; a fresh runner each round (a job an earlier round left waiting is
      // still claimable, so the oldest waiting job is the one won).
      await dispatchSignals(await indexed(thirtyGibIndex()));
      await dispatchSignals(await indexed(thirtyGibIndex()));
      const r = await runner();
      const [x, y] = await Promise.all([
        claimRunnerJobs(racing, r.principal, 1, 60 * GIB),
        claimRunnerJobs(racing, r.principal, 1, 60 * GIB),
      ]);
      expect([round, x.jobs.length + y.jobs.length]).toEqual([round, 1]);
      const held = await count("SELECT COUNT(*) AS n FROM compute_jobs WHERE runner_id = ?1", r.id);
      expect([round, held]).toEqual([round, 1]);
    }
  });

  describe("each job's disk need counts what its launch stages, and the answer states it (card NP4)", () => {
    test("a Zarr runner job's answer states disk_bytes equal to its bound: 50 GiB for a signal job, 20 GiB for one without; a claim without the disk states none (MUTATION: drop disk_bytes)", async () => {
      const signal = await dispatchSignals(await indexed(thirtyGibIndex()));
      const plain = await dispatch(env, await indexed(noEegIndex()));
      await age(signal, "created_at", "-2 minutes");
      await age(plain, "created_at", "-1 minutes");
      const r = await runner();
      const answered = RunnerClaimResponseSchema.parse(
        (await claim(r, 2, { free_disk_bytes: 100 * GIB })).body,
      ).jobs;
      expect(answered.map((j) => [j.id, j.disk_bytes])).toEqual([
        [signal, 50 * GIB],
        [plain, 20 * GIB],
      ]);
      // Each is the job's bound: a Zarr launch stages nothing on the runner's disk.
      for (const job of answered) {
        const text = decodeLaunchSpecEnv(job.launch_spec_env);
        if (!text.ok) throw new Error("the answer's launch value does not decode");
        expect(launchStagedBytes(LaunchSpecSchema.parse(JSON.parse(text.text)))).toBe(0);
      }
      // A claim that states no disk is answered as before, with no disk need.
      await dispatch(env, await indexed(noEegIndex()));
      const before = RunnerClaimResponseSchema.parse((await claim(await runner(), 1)).body).jobs;
      expect(before).toHaveLength(1);
      expect(Object.keys(before[0] as object)).not.toContain("disk_bytes");
    });

    /**
     * The day a runner job's recorded specification stages input: the record names a dataset, which the launch
     * stages up to its selection cap. The row's digest is the record's, as the dispatch writes it.
     */
    async function stageInput(jobId: string): Promise<void> {
      const key = recordKey(jobId, "spec.json");
      const recorded = JSON.parse(
        await ((await fx.harness.records.get(key)) as R2ObjectBody).text(),
      ) as { datasets: unknown[] };
      const datasetId = (
        (await env.DB.prepare("SELECT dataset_id FROM compute_pipeline_stamps WHERE job_id = ?1")
          .bind(jobId)
          .first()) as { dataset_id: string }
      ).dataset_id;
      recorded.datasets = [{ id: datasetId, version: "v1.0.0" }];
      const text = JSON.stringify(recorded);
      await fx.harness.records.put(key, text);
      await sql("UPDATE compute_jobs SET spec_digest = ?1 WHERE id = ?2", await sha(text), jobId);
    }

    test("a job handed before a staged one in the same answer is still answered, and the staged one is given back uncounted (MUTATION: drop the jobs already handed)", async () => {
      const ordinary = await dispatch(env, await indexed(noEegIndex()));
      const staged = await dispatch(env, await indexed(noEegIndex()));
      await age(ordinary, "created_at", "-3 minutes");
      await age(staged, "created_at", "-2 minutes");
      await stageInput(staged);
      const spy = spyOn(console, "error").mockImplementation(() => {});
      let answered: Claimed[];
      try {
        answered = RunnerClaimResponseSchema.parse(
          (await claim(await runner(), 3, { free_disk_bytes: 100 * GIB })).body,
        ).jobs as unknown as Claimed[];
      } finally {
        spy.mockRestore();
      }
      expect(answered.map((j) => [j.id, j.disk_bytes])).toEqual([[ordinary, 20 * GIB]]);
      const back = await row(staged);
      expect([back.runner_claimed_at, back.lease_id, back.claim_attempts]).toEqual([null, null, 0]);
      expect((await row(ordinary)).lease_id).toBe(answered[0]?.lease_id);
    });

    test("a disk claim never hands a job whose recorded launch stages bytes: its claim goes back uncounted, it is logged, and nothing more is handed in that answer; a claim without the disk is handed it as before (MUTATION: drop the check, count the give-back, or go on to the next job)", async () => {
      const staged = await dispatch(env, await indexed(noEegIndex()));
      const after = await dispatch(env, await indexed(noEegIndex()));
      await age(staged, "created_at", "-2 minutes");
      await age(after, "created_at", "-1 minutes");
      await stageInput(staged);

      const logged: string[] = [];
      const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      });
      let answered: Claimed[];
      try {
        answered = RunnerClaimResponseSchema.parse(
          (await claim(await runner(), 3, { free_disk_bytes: 100 * GIB })).body,
        ).jobs as unknown as Claimed[];
      } finally {
        spy.mockRestore();
      }
      expect(answered).toEqual([]);
      // Once: the answer stops there, and does not claim the given-back job again for the other two slots.
      expect(logged.filter((l) => l.includes("claim_disk_staged_uncounted"))).toEqual([
        "[compute-runner-queue] claim_disk_staged_uncounted",
      ]);
      for (const id of [staged, after]) {
        const r = await row(id);
        expect([id, r.runner_claimed_at, r.lease_id, r.claim_attempts]).toEqual([
          id,
          null,
          null,
          0,
        ]);
      }
      // A claim that states no disk is handed jobs as before.
      const plain = RunnerClaimResponseSchema.parse((await claim(await runner(), 1)).body).jobs;
      expect(plain.map((j) => j.id)).toEqual([staged]);
    });

    test("the pure computation: a 40 GiB bound and a spec staging a 15 GiB derivative input and a 0-byte serving index need 55 GiB; a bundle and a dataset selection count too (MUTATION: leave out any member)", () => {
      const none = { datasets: [], limits: { max_total_bytes: 7 * GIB } };
      // A spec value: the launch schema caps a derivative input at 256 MiB, the arithmetic is the rule.
      const staged = launchStagedBytes({
        ...none,
        derivative_inputs: [{ size: 15 * GIB }],
        serving_index: { size: 0 },
      });
      expect(staged).toBe(15 * GIB);
      expect(jobDiskBytes(20 * GIB, 20 * GIB, staged)).toBe(55 * GIB);
      expect(jobDiskBytes(20 * GIB, null, 0)).toBe(20 * GIB);
      expect(launchStagedBytes({ ...none, bundle: { size: 3 } })).toBe(3);
      expect(launchStagedBytes({ ...none, serving_index: { size: 5 } })).toBe(5);
      expect(launchStagedBytes({ ...none, derivative_inputs: [{ size: 1 }, { size: 2 }] })).toBe(3);
      // A dataset entry states no size: the launch's cap on the selection is the most it stages.
      expect(launchStagedBytes({ ...none, datasets: [{ id: "nm000001" }] })).toBe(7 * GIB);
      expect(launchStagedBytes(none)).toBe(0);
    });

    test("GUARD: no job a runner can claim stages anything, so the claim statement may count each held job's bound alone (fails the day one does: then the statement must count the staged bytes)", () => {
      // The statement reads `compute_jobs` and the stamps; the staged part lives in the launch specification in
      // the records bucket. Every input a runner runs, of every recipe, is checked through the dispatch's own
      // builder: the members `buildLaunch` copies into the launch must stage nothing.
      let checked = 0;
      for (const recipe of RECIPE_TRAITS) {
        for (const input of RECIPE_INPUTS) {
          if (!recipeRunsInput(recipe, input, "runner")) continue;
          const spec = recipeJobSpec(recipe, {
            datasetId: "nm099996",
            tag: "v1.0.0",
            input,
            image: {
              ref: `ghcr.io/example/nemar-python@${RUNTIME_IMAGE_DIGEST}`,
              digest: RUNTIME_IMAGE_DIGEST,
            },
            zarrSource: {
              sourceCommit: COMMIT,
              tagCommit: COMMIT,
              equivalence: "exact",
              deltaPaths: [],
            },
            sourceCommit: COMMIT,
            servingIndex: { staged: true, sha256: "a".repeat(64), size: 1 },
            env: { ENVIRONMENT: "production" },
          } as Parameters<typeof recipeJobSpec>[1]);
          const members = spec as unknown as Record<string, unknown>;
          const staged = launchStagedBytes({
            bundle: spec.bundle,
            serving_index:
              spec.serving_index !== undefined && "size" in spec.serving_index
                ? spec.serving_index
                : undefined,
            derivative_inputs: members.derivative_inputs as { size: number }[] | undefined,
            datasets: spec.datasets,
            limits: { max_total_bytes: LAUNCH_DATASET_LIMITS.maxTotalBytes },
          });
          expect([recipe.name, input, staged]).toEqual([recipe.name, input, 0]);
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(0);
    });
  });
});
