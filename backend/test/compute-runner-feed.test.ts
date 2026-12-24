/**
 * CI TIER: process. The promoted runner queue runs against real SQLite and local R2.
 * GitHub and S3 reads reach loopback services. The transport refuses all other hosts.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { RECIPE_TRAITS, type RecipeExecutor, recipeTraits } from "../../shared/compute-recipes";
import { DEFAULT_COMPUTE_POLICY } from "../../shared/contract/compute";
import { COMPUTE_PIPELINE_RUN_PER_INVOCATION } from "../../shared/contract/compute-admin";
import vectors from "../../shared/contract/pipeline-manifest-vectors.v1.json";
import worker from "../src/index";
import { countD1, guardD1 } from "../src/lib/d1-guard";
import {
  D1_QUERIES_PER_INVOCATION,
  SUBREQUESTS_PER_INVOCATION,
} from "../src/lib/invocation-budget";
import {
  PIPELINE_RUN_EXTRA_TRIES,
  SYNC_STAMPS_PER_CALL,
  dispatchPipelineJob,
  poolOfRecipe,
} from "../src/services/compute-pipeline";
import {
  RUNNER_FEED_CANDIDATE_D1_QUERIES,
  RUNNER_FEED_CANDIDATE_DISPATCH_SUBREQUESTS,
  RUNNER_FEED_CANDIDATE_GITHUB_READS,
  RUNNER_FEED_CANDIDATE_INDEX_READS,
  RUNNER_FEED_CANDIDATE_PAGE_D1_QUERIES,
  RUNNER_FEED_CRON,
  RUNNER_FEED_RECIPES,
  RUNNER_FEED_SCAN_BUDGET,
  RUNNER_FEED_TICK_WORST_CASE,
  dispatchRunnerEligible,
  runComputeRunnerFeedCron,
} from "../src/services/compute-pipeline-runner-queue";
import { exchangeRunnerSecret, registerRunner } from "../src/services/compute-runners";
import { admitRelease, promoteRelease } from "../src/services/pipeline-release";
import { type ComputeHarness, startComputeHarness } from "./helpers/compute-harness";
import { seedEegDataset, seedPipelinesAccount } from "./helpers/compute-pipeline-fixture";
import { seedUser, setPolicy } from "./helpers/compute-seed";
import {
  GITHUB_TAGS_ENV,
  type GithubTags,
  startGithubTags,
  tagCommitOf,
} from "./helpers/github-tags";
import { sizedServingIndex } from "./helpers/serving-index-fixture";

const ON = {
  ENVIRONMENT: "production",
  COMPUTE_ENABLED: "1",
  COMPUTE_RUNNERS_ENABLED: "1",
  COMPUTE_RUNNER_FEED_ENABLED: "1",
};
const RECIPE = "nemar-floor";
const SECOND_CPU_RECIPE = "nemar-feed-fixture";

function cpuRecipes() {
  const floor = recipeTraits(RECIPE);
  const second = recipeTraits(SECOND_CPU_RECIPE);
  if (floor === null || second === null) throw new Error("missing CPU recipe traits");
  expect(poolOfRecipe(floor)).toBe("cpu");
  expect(poolOfRecipe(second)).toBe("cpu");
  return [floor, second];
}

function twoCpuRecipeManifest(): string {
  // The second CPU recipe has release-only traits (autoDispatch: false).
  // The fixture supplies it to exercise the tick loop’s gates for later recipes.
  const fixture = vectors.valid.find(({ name }) => name === "v0.1.12_two_recipes");
  if (!fixture) throw new Error("missing release manifest fixture");
  const manifest = JSON.parse(fixture.text);
  manifest.pipelines.push({ ...manifest.pipelines[0], id: SECOND_CPU_RECIPE });
  return JSON.stringify(manifest);
}
const TAG = "v1.0.0";
const S3_HOST = "feed-fixture.s3.us-west-2.amazonaws.com";

describe("the production runner feed", () => {
  const realFetch = globalThis.fetch;
  let harness: ComputeHarness | undefined;
  let tags: GithubTags | undefined;
  let s3: ReturnType<typeof Bun.serve> | undefined;
  const blockedHosts: string[] = [];

  afterEach(async () => {
    globalThis.fetch = realFetch;
    s3?.stop(true);
    tags?.stop();
    await harness?.dispose();
    s3 = undefined;
    tags = undefined;
    harness = undefined;
    const blocked = blockedHosts.splice(0);
    expect(blocked).toEqual([]);
  }, 30_000);

  async function world(count = 5, unsized = 0, { cpuCap = 3, secondRecipe = false } = {}) {
    harness = await startComputeHarness();
    tags = startGithubTags();
    const indexes = new Map<string, unknown>();
    const indexReads: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const id = new URL(req.url).pathname.split("/")[1] ?? "";
        indexReads.push(id);
        const index = indexes.get(id);
        return index === undefined ? new Response(null, { status: 404 }) : Response.json(index);
      },
    });
    s3 = server;
    // Route only the fixture's signed bucket requests to the loopback S3 stand-in.
    // The production S3 reader ignores its non-production endpoint override.
    globalThis.fetch = new Proxy(realFetch, {
      apply(fetch, _thisArg, [input, init]: Parameters<typeof fetch>) {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return fetch(input, init);
        if (url.hostname === S3_HOST) {
          return fetch(new Request(new URL(url.pathname, server.url), new Request(input, init)));
        }
        blockedHosts.push(url.hostname);
        return Promise.reject(new Error("runner feed fixture refuses external HTTP"));
      },
    });

    const env = harness.env({
      ...ON,
      ...GITHUB_TAGS_ENV,
      AWS_REGION: "us-west-2",
      S3_BUCKET: "feed-fixture",
      AWS_ACCESS_KEY_ID: "fixture",
      AWS_SECRET_ACCESS_KEY: "fixture",
      API_BASE_URL: "https://worker.example.test",
    });
    const db = env.DB;
    const owner = await seedUser(db, { role: "owner" });
    await seedPipelinesAccount(env);
    await setPolicy(db, owner, {
      // Runner feeding is independent of the Tapis dispatch switch and room.
      pipelines: { ...DEFAULT_COMPUTE_POLICY.pipelines, dailyJobCap: 0 },
      runners: { maxLiveJobs: { cpu: cpuCap, gpu: 8 } },
    });
    const digest = `sha256:${"f1".repeat(32)}`;
    const manifestRaw = await Bun.file(
      new URL("../../test/fixtures/pipeline-release/engine-unseen.print.txt", import.meta.url),
    ).text();
    await admitRelease(env, {
      ref: `ghcr.io/nemarorg/nemar-python@${digest}`,
      ...(secondRecipe
        ? { manifestRaw: twoCpuRecipeManifest(), sifDigest: `sha256:${"d".repeat(64)}` }
        : { manifestRaw, release: "0.1.12-test" }),
      userId: owner,
      apply: true,
    });
    await promoteRelease(env, owner, { cuda: digest, recompute: "all", accept: true, apply: true });
    const { runnerId } = await registerRunner(db, owner, {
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
    });
    expect(await exchangeRunnerSecret(db, runnerId, "0.1.0")).not.toBeNull();

    async function seedDatasets(count: number, unsized = 0) {
      const datasets = Array.from(
        { length: count },
        (_, i) => `nm${String(1000 + i).padStart(6, "0")}`,
      );
      for (const [i, id] of datasets.entries()) {
        const commit = tagCommitOf(id, TAG);
        await seedEegDataset(env, id, { owner });
        await db
          .prepare(
            "UPDATE datasets SET zarr_source_commit = ?1, zarr_status = 'ready', zarr_store_count = 3 WHERE dataset_id = ?2",
          )
          .bind(commit, id)
          .run();
        indexes.set(
          id,
          i < unsized
            ? {
                source_commit: commit,
                store_count: 1,
                stores: [{ groups: [{ modality: "EEG" }] }],
              }
            : sizedServingIndex(commit),
        );
      }
      return datasets;
    }
    const datasets = await seedDatasets(count, unsized);

    const jobs = async () =>
      (
        await db
          .prepare(
            `SELECT s.dataset_id, s.input, s.recipe_version, j.executor, j.accounting
         FROM compute_jobs j JOIN compute_pipeline_stamps s ON s.job_id = j.id ORDER BY s.dataset_id`,
          )
          .all()
      ).results;
    return { env, datasets, indexReads, jobs, owner, seedDatasets, sqlite: harness.db };
  }

  async function runScheduled(env: Awaited<ReturnType<typeof world>>["env"]) {
    const pending: Promise<unknown>[] = [];
    await worker.scheduled(
      { cron: RUNNER_FEED_CRON, scheduledTime: Date.now() } as ScheduledEvent,
      env,
      { waitUntil: (work: Promise<unknown>) => pending.push(work) } as ExecutionContext,
    );
    await Promise.all(pending);
  }

  test("development with all switches on returns null and issues no statements", async () => {
    const { env } = await world(0);
    const attempt = await countD1(() =>
      runComputeRunnerFeedCron({ ...env, DB: guardD1(env.DB), ENVIRONMENT: "development" }),
    );
    expect(attempt).toEqual({ value: null, calls: 0, statements: 0 });
  });

  test.each([undefined, "true", " 1"])(
    "production with feed binding %p issues no statements",
    async (value) => {
      const { env } = await world(0);
      const attempt = await countD1(() =>
        runComputeRunnerFeedCron({
          ...env,
          DB: guardD1(env.DB),
          COMPUTE_RUNNER_FEED_ENABLED: value,
        }),
      );
      expect(attempt).toEqual({ value: { outcome: "off" }, calls: 0, statements: 0 });
    },
  );

  test("production fills three slots from the promoted recipe and reports its stop word", async () => {
    const { env, datasets, indexReads, jobs } = await world();
    expect(await runComputeRunnerFeedCron(env)).toEqual({
      outcome: "ok",
      dispatched: 3,
      recipes: [{ recipe: RECIPE, dispatched: 3, stoppedBy: "live_cap", skipped: {} }],
    });
    expect(indexReads).toEqual(datasets.slice(0, 3));
    expect(await jobs()).toEqual(
      datasets.slice(0, 3).map((dataset_id) => ({
        dataset_id,
        input: "zarr",
        recipe_version: "9.9.9-test",
        executor: "runner",
        accounting: "none",
      })),
    );
  });

  test("the service requires the feed switch for cron runner jobs and refuses other non-Tapis executors", async () => {
    const { env, datasets, jobs } = await world(1);
    const input = {
      recipe: RECIPE,
      datasetId: datasets[0] as string,
      actor: { kind: "cron" },
      executor: "runner",
    } as const;
    expect(
      await dispatchPipelineJob({ ...env, COMPUTE_RUNNER_FEED_ENABLED: undefined }, input),
    ).toMatchObject({ ok: false, code: "runner_feed_off" });
    // There are only two registered executors. An untyped caller exercises this boundary.
    expect(
      await dispatchPipelineJob(env, { ...input, executor: "other" as RecipeExecutor }),
    ).toMatchObject({ ok: false, code: "recipe_not_automatic" });
    expect(await jobs()).toEqual([]);
    expect(await dispatchPipelineJob(env, input)).toMatchObject({
      ok: true,
      submit: "waiting_for_runner",
    });
  });

  test("the cron runner queue stops on a closed feed switch without dispatching", async () => {
    const { env, jobs } = await world(1);
    expect(
      await dispatchRunnerEligible(
        { ...env, COMPUTE_RUNNER_FEED_ENABLED: undefined },
        { recipe: RECIPE, limit: 1, sync: false, actor: { kind: "cron" } },
      ),
    ).toMatchObject({ stoppedBy: "run_failed", dispatched: 0, results: [] });
    expect(await jobs()).toEqual([]);
  });

  test("recipes sharing a full CPU pool skip the second queue before making any reads", async () => {
    const { env, jobs } = await world(5, 0, { secondRecipe: true });
    const recipes = cpuRecipes();
    expect(await runComputeRunnerFeedCron(env, recipes)).toEqual({
      outcome: "ok",
      dispatched: 3,
      recipes: recipes.map(({ name }, i) => ({
        recipe: name,
        dispatched: i === 0 ? 3 : 0,
        stoppedBy: "live_cap",
        skipped: {},
      })),
    });
    expect(await jobs()).toHaveLength(3);
    const countedEnv = { ...env, DB: guardD1(env.DB) };
    const first = await countD1(() => runComputeRunnerFeedCron(countedEnv, recipes.slice(0, 1)));
    const both = await countD1(() => runComputeRunnerFeedCron(countedEnv, recipes));
    expect(both.statements).toBe(first.statements);
  });

  test("the dispatch cap is shared and ten sized jobs fit the measured D1 bound", async () => {
    const { env, jobs, seedDatasets } = await world(0, 0, { cpuCap: 12, secondRecipe: true });
    const recipes = cpuRecipes();
    const countedEnv = { ...env, DB: guardD1(env.DB) };
    const base = await countD1(() => runComputeRunnerFeedCron(countedEnv, recipes.slice(0, 1)));
    expect(base.value).toMatchObject({ outcome: "ok", dispatched: 0 });
    await seedDatasets(16);
    const { value, statements } = await countD1(() =>
      runComputeRunnerFeedCron(countedEnv, recipes),
    );
    expect(value).toEqual({
      outcome: "ok",
      dispatched: 10,
      recipes: [
        { recipe: RECIPE, dispatched: 10, stoppedBy: null, skipped: {} },
        { recipe: SECOND_CPU_RECIPE, dispatched: 0, stoppedBy: "tick_cap", skipped: {} },
      ],
    });
    const dispatched = (await jobs()).length;
    expect(dispatched).toBe(10);
    // Ten admissions cost 180 measured D1 statements. The worst case allows 24 per candidate.
    expect(statements - base.statements).toBe(180);
    expect(statements - base.statements).toBeLessThanOrEqual(
      dispatched * RUNNER_FEED_CANDIDATE_D1_QUERIES,
    );
    expect(statements).toBeLessThan(RUNNER_FEED_TICK_WORST_CASE.d1Queries);
  });

  test("the scan stops after 16 serving-index reads even with room and a sized dataset next", async () => {
    const { env, datasets, indexReads, jobs } = await world(17, 16, { secondRecipe: true });
    const recipes = cpuRecipes();
    const countedEnv = { ...env, DB: guardD1(env.DB) };
    const first = await countD1(() => runComputeRunnerFeedCron(countedEnv, recipes.slice(0, 1)));
    indexReads.length = 0;
    const both = await countD1(() => runComputeRunnerFeedCron(countedEnv, recipes));
    expect(both.value).toEqual({
      outcome: "ok",
      dispatched: 0,
      recipes: [
        { recipe: RECIPE, dispatched: 0, stoppedBy: "scan_budget", skipped: { index_unsized: 16 } },
        { recipe: SECOND_CPU_RECIPE, dispatched: 0, stoppedBy: "scan_budget", skipped: {} },
      ],
    });
    expect(both.statements).toBe(first.statements);
    expect(indexReads).toEqual(datasets.slice(0, 16));
    expect(await jobs()).toEqual([]);
  });

  test("a schema-invalid policy row returns policy_unreadable", async () => {
    const { env, owner, jobs, sqlite } = await world();
    // The table checks that policy_json is a JSON object. The service validates its schema.
    sqlite
      .prepare("INSERT INTO compute_policy (policy_json, set_by) VALUES (?1, ?2)")
      .run(JSON.stringify({ runners: { maxLiveJobs: { cpu: "invalid", gpu: 8 } } }), owner);
    expect(await runComputeRunnerFeedCron(env)).toEqual({
      outcome: "policy_unreadable",
      error: "ComputePolicyUnreadable",
      dispatched: 0,
      recipes: [],
    });
    expect(await jobs()).toEqual([]);
  });

  test("a per-stamp sync error marks the tick run_failed", async () => {
    const { env, sqlite } = await world(1);
    expect(await runComputeRunnerFeedCron(env)).toMatchObject({ dispatched: 1 });
    // The first touch in stamp sync fails through SQLite while its other tables still work.
    sqlite.exec(`CREATE TRIGGER reject_stamp_touch BEFORE UPDATE ON compute_pipeline_stamps
      BEGIN SELECT RAISE(ABORT, 'fixture stamp write failure'); END`);
    expect(await runComputeRunnerFeedCron(env)).toMatchObject({
      outcome: "run_failed",
      dispatched: 0,
    });
  });

  test("a failed stamp scan reaches the cron catch and logs the error name without throwing", async () => {
    const { env, sqlite } = await world();
    sqlite.exec("ALTER TABLE compute_pipeline_stamps RENAME TO fixture_unreadable_stamps");
    expect(await runComputeRunnerFeedCron(env)).toEqual({
      outcome: "run_failed",
      error: "SQLiteError",
      dispatched: 0,
      recipes: [],
    });
    const errors = spyOn(console, "error");
    try {
      await runScheduled(env);
      const lines = errors.mock.calls
        .flat()
        .filter((line) => typeof line === "string" && line.startsWith("[compute-runner-feed]"));
      expect(lines).toEqual([
        "[compute-runner-feed] outcome=run_failed dispatched=0 error=SQLiteError recipes=[]",
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  test.each([
    { count: 1, unsized: 1, stop: null, skipped: { index_unsized: 1 } },
    { count: 1, unsized: 0, stop: "no_runner", skipped: {} },
  ])(
    "the scheduled feed warns for recipe stops or skips: %j",
    async ({ count, unsized, stop, skipped }) => {
      const { env, sqlite } = await world(count, unsized);
      if (stop === "no_runner") sqlite.exec("DELETE FROM compute_runners");
      const warnings = spyOn(console, "warn");
      try {
        await runScheduled(env);
        const lines = warnings.mock.calls
          .flat()
          .filter((line) => typeof line === "string" && line.startsWith("[compute-runner-feed]"));
        expect(lines).toEqual([
          `[compute-runner-feed] outcome=ok dispatched=0 recipes=${JSON.stringify([
            { recipe: RECIPE, dispatched: 0, stoppedBy: stop, skipped },
          ])}`,
        ]);
      } finally {
        warnings.mockRestore();
      }
    },
  );

  test("the scheduled feed logs a recipe create_failed stop as an error", async () => {
    const { env, jobs, sqlite } = await world(1);
    sqlite.exec(`CREATE TRIGGER reject_compute_job BEFORE INSERT ON compute_jobs
      BEGIN SELECT RAISE(ABORT, 'fixture job insert failure'); END`);
    const errors = spyOn(console, "error");
    try {
      await runScheduled(env);
      const lines = errors.mock.calls
        .flat()
        .filter((line) => typeof line === "string" && line.startsWith("[compute-runner-feed]"));
      expect(lines).toEqual([
        `[compute-runner-feed] outcome=run_failed dispatched=0 recipes=${JSON.stringify([
          { recipe: RECIPE, dispatched: 0, stoppedBy: "create_failed", skipped: {} },
        ])}`,
      ]);
      expect(await jobs()).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  test("the scheduled trigger records and runs only the runner feed", async () => {
    const { env, jobs } = await world(5);
    await runScheduled(env);
    expect(await jobs()).toHaveLength(3);
    const heartbeats = await env.DB.prepare(
      "SELECT job_id FROM job_heartbeats ORDER BY job_id",
    ).all<{ job_id: string }>();
    expect(heartbeats.results.map(({ job_id }) => job_id)).toEqual([
      "compute-runner-feed",
      "tick-runner-feed",
    ]);
  });
});

test("the default feed excludes release-only and administrator-only recipes", () => {
  expect(recipeTraits(SECOND_CPU_RECIPE)?.autoDispatch).toBe(false);
  const names = RUNNER_FEED_RECIPES.map(({ name }) => name);
  expect(names).not.toContain(SECOND_CPU_RECIPE);
  expect(names).not.toContain("nemar-ica");
});

test("the feed's computed worst case fits both budgets of its own invocation", () => {
  const recipes = RECIPE_TRAITS.filter(
    (recipe) => recipe.autoDispatch && recipe.executors.includes("runner"),
  ).length;
  const dispatches = COMPUTE_PIPELINE_RUN_PER_INVOCATION;
  const extraCandidates = RUNNER_FEED_SCAN_BUDGET - dispatches;
  expect(extraCandidates).toBeGreaterThan(0);
  expect(extraCandidates).toBeLessThanOrEqual(PIPELINE_RUN_EXTRA_TRIES);
  const stampSync = 1 + SYNC_STAMPS_PER_CALL * 9;
  const scans = dispatches + extraCandidates;
  const candidateReads =
    RUNNER_FEED_CANDIDATE_PAGE_D1_QUERIES *
    (Math.floor(scans / (1 + PIPELINE_RUN_EXTRA_TRIES)) + recipes);
  const ledger = 4;
  expect(RUNNER_FEED_TICK_WORST_CASE).toEqual({
    subrequests:
      stampSync +
      90 +
      ledger +
      8 * recipes +
      candidateReads +
      scans *
        (RUNNER_FEED_CANDIDATE_DISPATCH_SUBREQUESTS +
          RUNNER_FEED_CANDIDATE_INDEX_READS +
          RUNNER_FEED_CANDIDATE_GITHUB_READS),
    d1Queries:
      stampSync +
      52 +
      ledger +
      6 * recipes +
      candidateReads +
      scans * RUNNER_FEED_CANDIDATE_D1_QUERIES,
  });
  expect(RUNNER_FEED_TICK_WORST_CASE).toEqual({ subrequests: 1505, d1Queries: 937 });
  expect(RUNNER_FEED_TICK_WORST_CASE.subrequests).toBeLessThan(SUBREQUESTS_PER_INVOCATION);
  expect(RUNNER_FEED_TICK_WORST_CASE.d1Queries).toBeLessThan(D1_QUERIES_PER_INVOCATION);
});
