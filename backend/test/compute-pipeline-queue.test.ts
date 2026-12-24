/**
 * The queue and the dry run of NEMAR's own pipeline dispatch (epic #2005 phase A6, #2011; ADR 0118):
 * which datasets a recipe has not been run over, what a dry run says and writes (nothing), and a run over
 * the next datasets with a limit. Real migrations, the real ledger, Miniflare's R2, the Tapis stand-in;
 * the services are the production ones.
 *
 *  - the candidates are the eligible datasets whose newest version holds no live or succeeded stamp for
 *    the recipe's tuple, in dataset order, and a version without a data-plane tag is skipped;
 *  - a dry run writes NOTHING (no stamp, no job, no hold, no audit row, no request to Tapis), works in a
 *    non-production environment with compute off, says why a named dataset would be refused, and counts
 *    what blocks each term over the catalog;
 *  - a run over the queue with `limit` 2 dispatches two, stops at a hold the pool refused, and does not
 *    stop at a refusal that is about one dataset;
 *  - the tag's commit (ADR 0143): a credential fault stops the queue at the first dataset, one repository GitHub
 *    cannot answer is deferred and passed over, and datasets refused for a missing tag never fill the room.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { runComputeAdvanceCron } from "../src/services/compute-advance";
import {
  type TerminalPlan,
  advanceComputeJob,
  commitTerminal,
} from "../src/services/compute-lifecycle";
import {
  COUNTS_AS_FAILURE_SQL,
  MAX_FAILED_ATTEMPTS,
  PIPELINE_RUN_EXTRA_TRIES,
  RETRY_COOLDOWN_DAYS,
  SOURCE_COMMIT_DEFERRED_WORD,
  dispatchEligible,
  dispatchPipelineJob,
  pipelineCandidates,
  pipelineDryRun,
  recipeEstimateMilli,
  syncPipelineStamps,
} from "../src/services/compute-pipeline";
import type { Bindings } from "../src/types/bindings";
import { COMPUTE_RESET_BUDGET_MS } from "./helpers/compute-harness";
import {
  type LifecycleFixture,
  MINUTE,
  playLauncher,
  reread,
  setTapisTimes,
  startLifecycleFixture,
} from "./helpers/compute-lifecycle-fixture";
import {
  drive,
  finishAtTapis,
  fixtureRecipe,
  floorOutputs,
  fundPipelines,
  seedEegDataset,
  seedPipelinesAccount,
  setTapisExit,
} from "./helpers/compute-pipeline-fixture";
import { startGithubCompareStandin } from "./helpers/github-compare-standin";

let fx: LifecycleFixture;

beforeAll(async () => {
  fx = await startLifecycleFixture({ githubTags: true });
}, 120_000);

afterAll(async () => {
  await fx?.dispose();
}, 30_000);

beforeEach(async () => {
  await fx.reset();
}, COMPUTE_RESET_BUDGET_MS);

const floor = fixtureRecipe("nemar-floor");
if (!floor) throw new Error("no nemar-floor");
const ica = fixtureRecipe("nemar-ica");
if (!ica) throw new Error("no nemar-ica");
const ADMIN = { kind: "admin", userId: 1 } as const;

async function world(ids: string[] = ["nm000104", "nm000105", "nm000106"]) {
  const env = fx.env();
  await seedPipelinesAccount(env);
  await fundPipelines(env);
  for (const id of ids) await seedEegDataset(env, id);
  return env;
}

const counts = async (env: Bindings) => {
  const n = async (table: string) =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0;
  return {
    stamps: await n("compute_pipeline_stamps"),
    jobs: await n("compute_jobs"),
    ledger: await n("compute_ledger"),
    audit: await n("audit_log"),
    tapis: fx.tapis.log.length,
  };
};

describe("the candidates", () => {
  test("are the eligible datasets in order, and a dataset with a live stamp for the tuple is not one", async () => {
    const env = await world();
    expect((await pipelineCandidates(env, floor, 10)).map((c) => c.dataset_id)).toEqual([
      "nm000104",
      "nm000105",
      "nm000106",
    ]);
    await dispatchPipelineJob(env, { recipe: "nemar-floor", datasetId: "nm000105", actor: ADMIN });
    expect((await pipelineCandidates(env, floor, 10)).map((c) => c.dataset_id)).toEqual([
      "nm000104",
      "nm000106",
    ]);
    expect(await pipelineCandidates(env, floor, 1)).toEqual([
      { dataset_id: "nm000104", version: "1.0.0", tag: "v1.0.0" },
    ]);
  });

  test("a failed or refused stamp does not hide a dataset; a succeeded one does", async () => {
    const env = await world(["nm000104"]);
    const first = await dispatchPipelineJob(env, {
      recipe: "nemar-floor",
      datasetId: "nm000104",
      actor: ADMIN,
    });
    if (!first.ok) throw new Error("not dispatched");
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    await finishAtTapis(fx, env, first.jobId, { outputs: floorOutputs() });
    await syncPipelineStamps(env);
    // Succeeded, with the registry's own version and engine: the dataset is current.
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    // A failed stamp frees the tuple.
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET state = 'failed', refusal_code = 'job_failed', updated_at = datetime('now', '-30 days')",
    ).run();
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("only the newest version is considered: a stamp for an older one does not make the newest current", async () => {
    const env = fx.env();
    await seedEegDataset(env, "nm000104", {
      versions: [
        ["1.0.0", "2026-01-01 00:00:00"],
        ["1.1.0", "2026-02-01 00:00:00"],
      ],
    });
    await env.DB.prepare(
      `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state, job_id)
       VALUES ('nm000104', 'v1.0.0', 'nemar-floor', ?1, ?2, 1, 'succeeded', 'job_000000000000000000000001')`,
    )
      .bind(floor.version, floor.engine)
      .run();
    expect(await pipelineCandidates(env, floor, 10)).toEqual([
      { dataset_id: "nm000104", version: "1.1.0", tag: "v1.1.0" },
    ]);
  });

  test("a stamp for another recipe version or engine does not make the dataset current for this one", async () => {
    const env = fx.env();
    await seedEegDataset(env, "nm000104");
    for (const [rv, engine] of [
      ["0.9.0", floor.engine],
      [floor.version, "eegprep@0.4.0"],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state, job_id)
         VALUES ('nm000104', 'v1.0.0', 'nemar-floor', ?1, ?2, 1, 'succeeded', 'job_000000000000000000000001')`,
      )
        .bind(rv, engine)
        .run();
    }
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("a version with no data-plane tag is skipped, and the next dataset is still found", async () => {
    const env = fx.env();
    await seedEegDataset(env, "nm000104", { versions: [["1.0", "2026-01-01 00:00:00"]] });
    await seedEegDataset(env, "nm000105");
    expect((await pipelineCandidates(env, floor, 1)).map((c) => c.dataset_id)).toEqual([
      "nm000105",
    ]);
  });

  test("an ineligible dataset is not a candidate: private, withdrawn, non-EEG, a fixture", async () => {
    const env = fx.env();
    await seedEegDataset(env, "nm000104", { visibility: "private" });
    await seedEegDataset(env, "nm000105", { withdrawnAt: "2026-02-01 00:00:00" });
    await seedEegDataset(env, "nm000106", { modalities: "meg" });
    await seedEegDataset(env, "nm099950");
    await seedEegDataset(env, "nm000107");
    expect((await pipelineCandidates(env, floor, 10)).map((c) => c.dataset_id)).toEqual([
      "nm000107",
    ]);
  });

  test("a page full of skipped rows does not hide a candidate behind it", async () => {
    const env = fx.env();
    for (let i = 0; i < 30; i++) {
      await seedEegDataset(env, `nm0002${String(i).padStart(2, "0")}`, {
        versions: [["1.0", "2026-01-01 00:00:00"]],
      });
    }
    await seedEegDataset(env, "nm000900");
    expect((await pipelineCandidates(env, floor, 1)).map((c) => c.dataset_id)).toEqual([
      "nm000900",
    ]);
  });
});

describe("a dataset that keeps failing", () => {
  const failed = async (
    env: Bindings,
    dataset: string,
    attempts: number,
    updated = "-30 days",
    code = "job_failed",
  ) => {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      await env.DB.prepare(
        `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state, refusal_code, updated_at)
         VALUES (?1, 'v1.0.0', 'nemar-floor', ?2, ?3, ?4, 'failed', ?6, datetime('now', ?5))`,
      )
        .bind(dataset, floor.version, floor.engine, attempt, updated, code)
        .run();
    }
  };

  test("a head of datasets that failed lately does not block a dispatchable one behind it", async () => {
    const env = await world(["nm000104", "nm000105", "nm000106", "nm000107"]);
    for (const id of ["nm000104", "nm000105", "nm000106"]) await failed(env, id, 1, "-1 hours");
    expect((await pipelineCandidates(env, floor, 1)).map((c) => c.dataset_id)).toEqual([
      "nm000107",
    ]);
  });

  test("the cooldown holds: a failure inside it is not a candidate, one outside it is", async () => {
    const env = await world(["nm000104", "nm000105"]);
    await failed(env, "nm000104", 1, `-${RETRY_COOLDOWN_DAYS - 1} days`);
    await failed(env, "nm000105", 1, `-${RETRY_COOLDOWN_DAYS + 1} days`);
    expect((await pipelineCandidates(env, floor, 10)).map((c) => c.dataset_id)).toEqual([
      "nm000105",
    ]);
  });

  test("the cap holds: at the failed-attempt cap a tuple is never a candidate again, however old", async () => {
    const env = await world(["nm000104", "nm000105"]);
    await failed(env, "nm000104", MAX_FAILED_ATTEMPTS);
    await failed(env, "nm000105", MAX_FAILED_ATTEMPTS - 1);
    expect((await pipelineCandidates(env, floor, 10)).map((c) => c.dataset_id)).toEqual([
      "nm000105",
    ]);
  });

  test("failures that are the platform's or the registry's and consumed nothing never count: three on three days block nothing", async () => {
    const env = await world(["nm000104"]);
    for (const [i, code] of [
      "create_failed",
      "no_job",
      "tapis_error",
      "job_cancelled",
      "tuple_mismatch",
    ].entries()) {
      await env.DB.prepare(
        `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state, refusal_code, updated_at)
         VALUES ('nm000104', 'v1.0.0', 'nemar-floor', ?1, ?2, ?3, 'failed', ?4, datetime('now', ?5))`,
      )
        .bind(floor.version, floor.engine, i + 1, code, `-${i + 1} days`)
        .run();
    }
    // Five platform-coded failures, the freshest a day old: inside the cooldown and over the cap, if counted.
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  /**
   * One real dispatch, then the job ends the way a launcher run can end (a word, a charge) and the real
   * sync fails the stamp. `ageDays` backdates the stamp so a cooldown can be stepped past.
   */
  async function failedRun(
    env: ReturnType<typeof fx.env>,
    word: string,
    chargedMilli: number,
    ageDays = 0,
    detail: string | null = null,
  ): Promise<void> {
    const dispatched = await dispatchPipelineJob(env, {
      recipe: "nemar-floor",
      datasetId: "nm000104",
      actor: ADMIN,
    });
    if (!dispatched.ok) throw new Error(`not dispatched: ${JSON.stringify(dispatched)}`);
    await env.DB.prepare(
      "UPDATE compute_jobs SET state = 'failed', failure_code = ?2, charged_milli = ?3, failure_detail = ?4 WHERE id = ?1",
    )
      .bind(dispatched.jobId, word, chargedMilli, detail)
      .run();
    await syncPipelineStamps(env);
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET updated_at = datetime('now', ?2) WHERE id = ?1",
    )
      .bind(dispatched.stampId, `-${ageDays} days`)
      .run();
  }

  test("a run that failed AFTER consuming units is not dispatched again the next day", async () => {
    const env = await world(["nm000104"]);
    await failedRun(env, "result_upload_failed", 4000);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    // Past the cooldown it is a candidate again (the cap is 3, one failure so far).
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET updated_at = datetime('now', '-8 days')",
    ).run();
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("a verification failure and any charged failed job also count; an uncharged platform failure does not", async () => {
    const env = await world(["nm000104"]);
    await failedRun(env, "result_verification_failed", 0);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    await env.DB.prepare("DELETE FROM compute_pipeline_stamps").run();
    await failedRun(env, "launch_failed", 2500);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    await env.DB.prepare("DELETE FROM compute_pipeline_stamps").run();
    // Nothing charged and an early word: an immediate candidate, as before.
    await failedRun(env, "tapis_submit_failed", 0);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
    await env.DB.prepare("DELETE FROM compute_pipeline_stamps").run();
    await failedRun(env, "staging_failed", 0);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("a consumed failure keeps its own stamp word and cooldown with a platform detail", async () => {
    const env = await world(["nm000104"]);
    await failedRun(env, "result_upload_failed", 0, 0, "upload_failed");
    expect(
      await env.DB.prepare("SELECT refusal_code FROM compute_pipeline_stamps").first(),
    ).toEqual({ refusal_code: "result_upload_failed" });
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
  });

  test("a declared platform detail keeps the charged job's cooldown", async () => {
    const env = await world(["nm000104"]);
    await failedRun(env, "runtime_error", 2500, 1, "scratch_unavailable");
    expect(
      await env.DB.prepare("SELECT refusal_code FROM compute_pipeline_stamps").first(),
    ).toEqual({ refusal_code: "platform_failure" });
    // Past the interruption backoff, the charge still keeps the dataset out of the queue.
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET updated_at = datetime('now', '-8 days')",
    ).run();
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("a platform code with a detail declared for a different code keeps its own stamp word", async () => {
    const env = await world(["nm000104"]);
    await failedRun(env, "code_fetch_failed", 0, 0, "scratch_unavailable");
    expect(
      await env.DB.prepare("SELECT refusal_code FROM compute_pipeline_stamps").first(),
    ).toEqual({ refusal_code: "code_fetch_failed" });
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("a pipeline job whose Tapis record is lost fails its stamp `tapis_record_lost`: the tuple is not blocked, and the dataset waits the cooldown (it may have run)", async () => {
    const env = await world(["nm000104"]);
    const dispatched = await dispatchPipelineJob(env, {
      recipe: "nemar-floor",
      datasetId: "nm000104",
      actor: ADMIN,
    });
    if (!dispatched.ok) throw new Error("not dispatched");
    await env.DB.prepare(
      "UPDATE compute_jobs SET tapis_synced_at = datetime('now', '-8 days') WHERE id = ?1",
    )
      .bind(dispatched.jobId)
      .run();
    // The record is gone for good (404).
    fx.tapis.fail("GET /v3/jobs/:uuid", 404, 50);
    await runComputeAdvanceCron(env);
    expect(
      await env.DB.prepare("SELECT state, failure_code FROM compute_jobs WHERE id = ?1")
        .bind(dispatched.jobId)
        .first(),
    ).toEqual({ state: "failed", failure_code: "tapis_record_lost" });
    await syncPipelineStamps(env);
    expect(
      await env.DB.prepare("SELECT state, refusal_code FROM compute_pipeline_stamps").first(),
    ).toEqual({ state: "failed", refusal_code: "tapis_record_lost" });
    // It may have run for real, so it waits out the cooldown rather than being sent again at once.
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET updated_at = datetime('now', '-8 days')",
    ).run();
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("the third consumed failure stops the dataset for good", async () => {
    const env = await world(["nm000104"]);
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) {
      await failedRun(env, "result_upload_failed", 4000, RETRY_COOLDOWN_DAYS + 5 + i);
    }
    // Every stamp is outside the cooldown; only the cap holds.
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
  });

  test("failures a dataset causes do count: three on three days block it", async () => {
    const env = await world(["nm000104"]);
    for (const [i, code] of ["runtime_error", "time_limit", "out_of_memory"].entries()) {
      await env.DB.prepare(
        `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state, refusal_code, updated_at)
         VALUES ('nm000104', 'v1.0.0', 'nemar-floor', ?1, ?2, ?3, 'failed', ?4, datetime('now', ?5))`,
      )
        .bind(floor.version, floor.engine, i + 1, code, `-${i + 10} days`)
        .run();
    }
    // Outside the cooldown, but at the cap.
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
  });

  test("a refused stamp is not a failure: the pool's refusal does not cool a dataset down", async () => {
    const env = await world(["nm000104"]);
    await env.DB.prepare(
      `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state, refusal_code)
       VALUES ('nm000104', 'v1.0.0', 'nemar-floor', ?1, ?2, 1, 'refused', 'insufficient_balance')`,
    )
      .bind(floor.version, floor.engine)
      .run();
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("a failure of another tuple (another version or engine) does not cool this one down", async () => {
    const env = await world(["nm000104"]);
    await env.DB.prepare(
      `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state, refusal_code)
       VALUES ('nm000104', 'v1.0.0', 'nemar-floor', '0.9.0', ?1, 1, 'failed', 'job_failed'),
              ('nm000104', 'v0.9.0', 'nemar-floor', ?2, ?1, 1, 'failed', 'job_failed')`,
    )
      .bind(floor.engine, floor.version)
      .run();
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });
});

/**
 * A recipe's "nothing to process" exits (#2065; ADR 0118, amendment of 2026-12-02). Each case dispatches for real,
 * plays the launcher's end of a job whose entry exited non-zero (`runtime_error` / `entry_failed`, the entry's own
 * number in `result.json`), takes the job to Tapis `FAILED` through the lifecycle, and runs the real sync.
 */
describe("a dataset with nothing to process (#2065)", () => {
  const counted = async (env: Bindings) =>
    (
      await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM compute_pipeline_stamps f
          WHERE f.state = 'failed' AND ${COUNTS_AS_FAILURE_SQL("f")}`,
      ).first<{ n: number }>()
    )?.n ?? 0;

  /** One dispatch of nm000104 whose entry exits `entryExit`, ended by Tapis and the sync. */
  async function entryFailed(
    env: Bindings,
    entryExit: number,
    o: { untrusted?: boolean; detail?: string; recipe?: string } = {},
  ): Promise<{ jobId: string; stampId: number }> {
    const dispatched = await dispatchPipelineJob(env, {
      recipe: o.recipe ?? "nemar-floor",
      datasetId: "nm000104",
      actor: ADMIN,
    });
    if (!dispatched.ok) throw new Error(`not dispatched: ${JSON.stringify(dispatched)}`);
    const uuid = (await reread(env, dispatched.jobId)).tapis_uuid as string;
    await drive(fx, env, dispatched.jobId, uuid, "RUNNING");
    await playLauncher(fx, env, await reread(env, dispatched.jobId), uuid, {
      failureCode: "runtime_error",
      detail: o.detail ?? "entry_failed",
      entryExitCode: entryExit,
      ...(o.recipe === undefined ? { outputs: floorOutputs() } : {}),
      // Another job's result.json: the Worker does not trust it (ADR 0118 decision 7).
      ...(o.untrusted ? { jobIdInDocs: `job_${"9".repeat(24)}` } : {}),
    });
    fx.tapis.advance(uuid, "FAILED");
    setTapisTimes(fx, uuid, 10 * MINUTE, 0);
    setTapisExit(fx, uuid, 13);
    await advanceComputeJob(env, dispatched.jobId);
    await syncPipelineStamps(env);
    return { jobId: dispatched.jobId, stampId: dispatched.stampId };
  }

  const stamp = (env: Bindings, id: number) =>
    env.DB.prepare("SELECT state, refusal_code FROM compute_pipeline_stamps WHERE id = ?1")
      .bind(id)
      .first();
  const backdate = (env: Bindings, days: number) =>
    env.DB.prepare("UPDATE compute_pipeline_stamps SET updated_at = datetime('now', ?1)")
      .bind(`-${days} days`)
      .run();

  for (const exit of [3, 7]) {
    test(`exit ${exit} ends the stamp nothing_to_process: charged once, never a candidate again for that version, and never counted`, async () => {
      const env = await world(["nm000104"]);
      const run = await entryFailed(env, exit);
      const job = await reread(env, run.jobId);
      expect([job.state, job.failure_code, job.failure_detail, job.entry_exit_code]).toEqual([
        "failed",
        "runtime_error",
        "entry_failed",
        exit,
      ]);
      // The attempt that ran is charged as any started job is.
      expect(job.charged_milli).toBeGreaterThan(0);
      expect(await stamp(env, run.stampId)).toEqual({
        state: "failed",
        refusal_code: "nothing_to_process",
      });
      expect(await counted(env)).toBe(0);
      expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
      // Past the cooldown, and long past it: still not a candidate.
      await backdate(env, RETRY_COOLDOWN_DAYS + 1);
      expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
      await backdate(env, 400);
      expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
      expect(await counted(env)).toBe(0);
    });
  }

  test("nemar-ica's exit 17 (ica_data_gated) ends its stamp nothing_to_process: charged once, never a candidate again for that version and engine, and never counted (MUTATION: drop 17 from NEMAR_ICA_TERMINAL_EXITS)", async () => {
    // nemar-ica stages the serving index before it dispatches. In a production-shaped Worker the index cannot be
    // read here and the run is deferred, so this case runs in development with the index seam pointed at a
    // loopback stand-in of the serving copy that has no index for the dataset (404, `no_index`): the run is
    // dispatched at once without one, as it would be for a dataset whose Zarr copy holds none.
    const store = startGithubCompareStandin();
    const seam = globalThis as { NEMAR_ZARR_INDEX_BASE?: string };
    const previous = seam.NEMAR_ZARR_INDEX_BASE;
    seam.NEMAR_ZARR_INDEX_BASE = store.indexBase;
    try {
      const env = fx.env({ ENVIRONMENT: "development" });
      await seedPipelinesAccount(env);
      // Its pool is the GPU allocation.
      await fundPipelines(env, 100_000_000, true);
      await seedEegDataset(env, "nm000104");
      const run = await entryFailed(env, 17, { recipe: "nemar-ica" });
      const job = await reread(env, run.jobId);
      expect([job.state, job.failure_code, job.failure_detail, job.entry_exit_code]).toEqual([
        "failed",
        "runtime_error",
        "entry_failed",
        17,
      ]);
      expect(job.charged_milli).toBeGreaterThan(0);
      const row = await env.DB.prepare(
        "SELECT recipe, recipe_version, engine, state, refusal_code FROM compute_pipeline_stamps WHERE id = ?1",
      )
        .bind(run.stampId)
        .first();
      expect(row).toEqual({
        recipe: "nemar-ica",
        recipe_version: ica.version,
        engine: ica.engine,
        state: "failed",
        refusal_code: "nothing_to_process",
      });
      expect(await counted(env)).toBe(0);
      expect(await pipelineCandidates(env, ica, 10)).toHaveLength(0);
      await backdate(env, RETRY_COOLDOWN_DAYS + 1);
      expect(await pipelineCandidates(env, ica, 10)).toHaveLength(0);
      await backdate(env, 400);
      expect(await pipelineCandidates(env, ica, 10)).toHaveLength(0);
      expect(await counted(env)).toBe(0);
    } finally {
      seam.NEMAR_ZARR_INDEX_BASE = previous;
      store.stop();
    }
  });

  test("exit 17 is nemar-ica's alone: on nemar-floor it stays a counted failure, retried after the cooldown (MUTATION: add 17 to NEMAR_PROCESS_TERMINAL_EXITS)", async () => {
    const env = await world(["nm000104"]);
    const run = await entryFailed(env, 17);
    expect((await reread(env, run.jobId)).entry_exit_code).toBe(17);
    expect(await stamp(env, run.stampId)).toEqual({
      state: "failed",
      refusal_code: "runtime_error",
    });
    expect(await counted(env)).toBe(1);
    await backdate(env, RETRY_COOLDOWN_DAYS + 1);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("exit 4 (no recording succeeded) stays a counted failure, and is retried after the cooldown", async () => {
    const env = await world(["nm000104"]);
    const run = await entryFailed(env, 4);
    expect((await reread(env, run.jobId)).entry_exit_code).toBe(4);
    expect(await stamp(env, run.stampId)).toEqual({
      state: "failed",
      refusal_code: "runtime_error",
    });
    expect(await counted(env)).toBe(1);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    await backdate(env, RETRY_COOLDOWN_DAYS + 1);
    expect((await pipelineCandidates(env, floor, 10)).map((c) => c.dataset_id)).toEqual([
      "nm000104",
    ]);
  });

  test("an exit 3 under another detail (the entry was terminated) is not nothing to process", async () => {
    const env = await world(["nm000104"]);
    const run = await entryFailed(env, 3, { detail: "terminated" });
    expect(await stamp(env, run.stampId)).toEqual({
      state: "failed",
      refusal_code: "runtime_error",
    });
    expect(await counted(env)).toBe(1);
  });

  test("an untrusted result.json stores no exit code: the stamp is a counted failure, retried after the cooldown", async () => {
    const env = await world(["nm000104"]);
    const run = await entryFailed(env, 3, { untrusted: true });
    const job = await reread(env, run.jobId);
    expect(job.entry_exit_code).toBeNull();
    expect(job.flag_mismatch).toBe(1);
    const s = (await stamp(env, run.stampId)) as { state: string; refusal_code: string };
    expect(s.state).toBe("failed");
    expect(s.refusal_code).not.toBe("nothing_to_process");
    expect(await counted(env)).toBe(1);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    await backdate(env, RETRY_COOLDOWN_DAYS + 1);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(1);
  });

  test("the exit code is written only by the transition that wins: a losing commit carrying 3 leaves NULL, and the stamp is not nothing_to_process", async () => {
    const env = await world(["nm000104"]);
    const dispatched = await dispatchPipelineJob(env, {
      recipe: "nemar-floor",
      datasetId: "nm000104",
      actor: ADMIN,
    });
    if (!dispatched.ok) throw new Error("not dispatched");
    // Both writers read the row before either ended it.
    const stale = await reread(env, dispatched.jobId);
    const plan = (entryExitCode: number | null): TerminalPlan => ({
      to: "failed",
      failureCode: "runtime_error",
      failureDetail: "entry_failed",
      cancelReason: null,
      platformFailure: false,
      verified: false,
      mismatch: false,
      tapisStatus: "FAILED",
      remoteSubmittedAt: null,
      startedAt: null,
      endedAt: null,
      slurmJobId: null,
      settlement: { kind: "release" },
      unsubmittedOnly: false,
      entryExitCode,
    });
    expect(await commitTerminal(env, stale, plan(null), 7)).toBe(true);
    // The state a first batch leaves when its settlement could not be stamped (the repair path's): the row is
    // failed and unsettled, so only the transition itself can tell the winner from the loser.
    await env.DB.prepare("UPDATE compute_jobs SET settled_provisional_at = NULL WHERE id = ?1")
      .bind(dispatched.jobId)
      .run();
    expect(await commitTerminal(env, stale, plan(3), 7)).toBe(false);
    expect((await reread(env, dispatched.jobId)).entry_exit_code).toBeNull();
    await syncPipelineStamps(env);
    expect(await stamp(env, dispatched.stampId)).toEqual({
      state: "failed",
      refusal_code: "runtime_error",
    });
  });

  test("a recipe-version bump, or another engine, makes the tuple a candidate again", async () => {
    const env = await world(["nm000104"]);
    await entryFailed(env, 3);
    expect(await pipelineCandidates(env, floor, 10)).toHaveLength(0);
    expect(
      await pipelineCandidates(env, { ...floor, version: `${floor.version}.next` }, 10),
    ).toHaveLength(1);
    expect(
      await pipelineCandidates(env, { ...floor, engine: `${floor.engine}.next` }, 10),
    ).toHaveLength(1);
  });

  test("a nothing_to_process stamp of an older dataset version does not hide the newest", async () => {
    const env = fx.env();
    await seedPipelinesAccount(env);
    await fundPipelines(env);
    await seedEegDataset(env, "nm000104", {
      versions: [
        ["1.0.0", "2026-01-01 00:00:00"],
        ["1.1.0", "2026-02-01 00:00:00"],
      ],
    });
    await env.DB.prepare(
      `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state, refusal_code)
       VALUES ('nm000104', 'v1.0.0', 'nemar-floor', ?1, ?2, 1, 'failed', 'nothing_to_process')`,
    )
      .bind(floor.version, floor.engine)
      .run();
    expect(await pipelineCandidates(env, floor, 10)).toEqual([
      { dataset_id: "nm000104", version: "1.1.0", tag: "v1.1.0" },
    ]);
  });
});

describe("the dry run", () => {
  test("lists the next datasets, the estimate per job and in total, and the config a real run needs", async () => {
    const env = await world();
    const dry = await pipelineDryRun(env, { recipe: "nemar-floor", limit: 2 });
    if (!dry.ok) throw new Error("not ok");
    expect(dry.would_dispatch.map((d) => d.dataset_id)).toEqual(["nm000104", "nm000105"]);
    expect(dry.estimate_milli_per_job).toBe(recipeEstimateMilli(floor));
    expect(dry.estimate_milli_total).toBe(2 * recipeEstimateMilli(floor));
    // 16 GB is 8 core-units over 6 hours: 48 SU.
    expect(dry.estimate_milli_per_job).toBe(48_000);
    // S3c: a Tapis dry run also says whether Tapis is configured; the fixture environment configures it.
    expect(dry.config).toEqual({
      compute_enabled: true,
      runtime_image: true,
      release: "none",
      pipelines_account: true,
      tapis_configured: true,
    });
  });

  test("writes nothing: no stamp, no job, no hold, no audit row, no request to Tapis", async () => {
    const env = await world();
    const before = await counts(env);
    await pipelineDryRun(env, { recipe: "nemar-floor", limit: 5 });
    await pipelineDryRun(env, { recipe: "nemar-floor", datasetId: "nm000104" });
    await pipelineDryRun(env, { recipe: "nemar-floor", datasetId: "nm000999" });
    expect(await counts(env)).toEqual(before);
  });

  test("works in a non-production environment with compute off, and says what a real run would lack", async () => {
    const env = await world();
    const quiet = fx.env({
      ENVIRONMENT: "development",
      COMPUTE_ENABLED: undefined,
      COMPUTE_RUNTIME_IMAGE: undefined,
    });
    const before = await counts(env);
    const dry = await pipelineDryRun(quiet, { recipe: "nemar-floor", limit: 1 });
    if (!dry.ok) throw new Error("not ok");
    expect(dry.would_dispatch).toHaveLength(1);
    // The quiet environment turns off the compute switch and the image only; it keeps the fixture's Tapis
    // configuration, so Tapis is still configured here.
    expect(dry.config).toEqual({
      compute_enabled: false,
      runtime_image: false,
      release: "none",
      pipelines_account: true,
      tapis_configured: true,
    });
    expect(await counts(env)).toEqual(before);
  });

  test("for a named dataset gives the verdict a run would, with the terms that block it", async () => {
    const env = await world(["nm000104"]);
    await seedEegDataset(env, "nm000105", { visibility: "private", modalities: "meg" });
    const ok = await pipelineDryRun(env, { recipe: "nemar-floor", datasetId: "nm000104" });
    expect(ok).toMatchObject({
      ok: true,
      would_dispatch: [{ dataset_id: "nm000104", version: "v1.0.0" }],
      estimate_milli_total: 48_000,
    });
    const blocked = await pipelineDryRun(env, { recipe: "nemar-floor", datasetId: "nm000105" });
    if (!blocked.ok) throw new Error("not ok");
    expect(blocked.would_dispatch).toEqual([]);
    expect(blocked.estimate_milli_total).toBe(0);
    expect(blocked.blocked).toMatchObject({ code: "dataset_not_eligible" });
    expect(blocked.blocked?.blocked_by).toEqual(["public", "eeg"]);
    // The same dataset a real run refuses with the same words.
    expect(
      await dispatchPipelineJob(env, {
        recipe: "nemar-floor",
        datasetId: "nm000105",
        actor: ADMIN,
      }),
    ).toMatchObject({ ok: false, code: "dataset_not_eligible", blockedBy: ["public", "eeg"] });
  });

  test("a named dataset with a live stamp, a missing version and an unknown recipe", async () => {
    const env = await world(["nm000104"]);
    await dispatchPipelineJob(env, { recipe: "nemar-floor", datasetId: "nm000104", actor: ADMIN });
    expect(
      await pipelineDryRun(env, { recipe: "nemar-floor", datasetId: "nm000104" }),
    ).toMatchObject({ ok: true, blocked: { code: "live_attempt_exists" }, would_dispatch: [] });
    expect(
      await pipelineDryRun(env, { recipe: "nemar-floor", datasetId: "nm000104", version: "9.9.9" }),
    ).toMatchObject({ ok: true, blocked: { code: "version_not_found" } });
    expect(await pipelineDryRun(env, { recipe: "nemar-nope" })).toEqual({
      ok: false,
      code: "recipe_unknown",
    });
  });

  test("for the queue counts what blocks each term over the catalog", async () => {
    const env = await world(["nm000104"]);
    await seedEegDataset(env, "nm000105", { visibility: "private" });
    await seedEegDataset(env, "nm000106", { modalities: "meg" });
    await seedEegDataset(env, "nm000107", { modalities: "ieeg", visibility: "private" });
    const dry = await pipelineDryRun(env, { recipe: "nemar-floor", limit: 10 });
    if (!dry.ok) throw new Error("not ok");
    expect(dry.blocked_by_term).toMatchObject({ public: 2, eeg: 2, active: 0, not_anonymous: 0 });
  });
});

describe("a run over the queue", () => {
  test("--limit 2 dispatches two of three, in order, and the third stays a candidate", async () => {
    const env = await world();
    const run = await dispatchEligible(env, { recipe: "nemar-floor", limit: 2, actor: ADMIN });
    expect(run.dispatched).toBe(2);
    expect(run.stoppedBy).toBeNull();
    expect(run.results.map((r) => (r.ok ? r.datasetId : r.code))).toEqual(["nm000104", "nm000105"]);
    expect((await pipelineCandidates(env, floor, 10)).map((c) => c.dataset_id)).toEqual([
      "nm000106",
    ]);
    // Run it again: the third, and nothing more.
    const again = await dispatchEligible(env, { recipe: "nemar-floor", limit: 2, actor: ADMIN });
    expect(again.dispatched).toBe(1);
  });

  test("a hold the pool refused stops the run, with one refused stamp and no more attempts", async () => {
    const env = fx.env();
    await seedPipelinesAccount(env);
    for (const id of ["nm000104", "nm000105", "nm000106"]) await seedEegDataset(env, id);
    // Unfunded: the first hold is refused and the run does not go on to ask for the next two.
    const run = await dispatchEligible(env, { recipe: "nemar-floor", limit: 3, actor: ADMIN });
    expect(run.dispatched).toBe(0);
    expect(run.stoppedBy).toBe("insufficient_balance");
    expect(run.results).toHaveLength(1);
    expect((await counts(env)).stamps).toBe(1);
  });

  test("a refusal about one dataset does not stop the run", async () => {
    const env = await world(["nm000104", "nm000105"]);
    // A race: the first candidate is made private between the queue being read and the dispatch.
    let done = false;
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop !== "prepare") {
          const value = Reflect.get(target, prop) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (done || !sql.includes("AS newest_version")) return statement;
          return {
            bind: (...binds: unknown[]) => {
              const bound = statement.bind(...binds);
              return {
                all: async () => {
                  const rows = await bound.all();
                  done = true;
                  await target
                    .prepare(
                      "UPDATE datasets SET visibility = 'private' WHERE dataset_id = 'nm000104'",
                    )
                    .run();
                  return rows;
                },
              };
            },
          };
        };
      },
    }) as D1Database;
    const run = await dispatchEligible(
      { ...env, DB: db },
      { recipe: "nemar-floor", limit: 2, actor: ADMIN },
    );
    expect(run.stoppedBy).toBeNull();
    expect(run.dispatched).toBe(1);
    expect(run.results.map((r) => (r.ok ? r.datasetId : r.code))).toEqual([
      "dataset_not_eligible",
      "nm000105",
    ]);
  });

  test("a version over the manifest bound is never a candidate, so it cannot hold a place in the queue", async () => {
    const env = fx.env();
    await seedEegDataset(env, "nm000104", {
      versions: [["1.0.0", "2026-01-01 00:00:00", 38_001]],
    });
    await seedEegDataset(env, "nm000105");
    expect((await pipelineCandidates(env, floor, 1)).map((c) => c.dataset_id)).toEqual([
      "nm000105",
    ]);
  });

  test("an unknown recipe stops at once", async () => {
    const env = await world();
    const run = await dispatchEligible(env, { recipe: "nemar-nope", limit: 2, actor: ADMIN });
    expect(run).toMatchObject({ dispatched: 0, stoppedBy: "recipe_unknown" });
    expect((await counts(env)).stamps).toBe(0);
  });

  test("the stamps are synced first: a finished job's dataset is current and is not run again", async () => {
    const env = await world(["nm000104"]);
    const first = await dispatchEligible(env, { recipe: "nemar-floor", limit: 1, actor: ADMIN });
    const done = first.results[0];
    if (!done?.ok) throw new Error("not dispatched");
    await finishAtTapis(fx, env, done.jobId, { outputs: floorOutputs() });
    const again = await dispatchEligible(env, { recipe: "nemar-floor", limit: 1, actor: ADMIN });
    expect(again.dispatched).toBe(0);
    expect(
      (await env.DB.prepare("SELECT state FROM compute_pipeline_stamps").first<{ state: string }>())
        ?.state,
    ).toBe("succeeded");
  });
});

describe("a run over the queue reads each dataset's tag commit (ADR 0143)", () => {
  /** `count` datasets nm000201, nm000202, ... in that order, all eligible. */
  const ids = (count: number) =>
    Array.from({ length: count }, (_, i) => `nm${String(201 + i).padStart(6, "0")}`);
  const stampsOf = async (env: Bindings) =>
    (
      await env.DB.prepare(
        "SELECT dataset_id, state, refusal_code FROM compute_pipeline_stamps ORDER BY id",
      ).all<{ dataset_id: string; state: string; refusal_code: string | null }>()
    ).results;

  test("a credential fault stops the queue at the first dataset, with one deferral written (MUTATION: never stop on source_commit_deferred)", async () => {
    const env = await world(ids(3));
    // A production Worker without the GitHub App: every dataset would meet the same fault.
    const bare = fx.env({ GITHUB_APP_ID: undefined, GITHUB_APP_PRIVATE_KEY: undefined });
    const run = await dispatchEligible(bare, { recipe: "nemar-floor", limit: 2, actor: ADMIN });
    expect([run.dispatched, run.stoppedBy]).toEqual([0, "source_commit_deferred"]);
    expect(run.results).toHaveLength(1);
    expect(run.results[0]).toMatchObject({
      ok: false,
      code: "source_commit_deferred",
      reason: "no_github_credentials",
      datasetId: "nm000201",
    });
    expect(await stampsOf(env)).toEqual([
      { dataset_id: "nm000201", state: "refused", refusal_code: SOURCE_COMMIT_DEFERRED_WORD },
    ]);
  });

  test("one repository GitHub cannot answer is deferred and passed over: the next dataset dispatches (MUTATION: stop on every source_commit_deferred)", async () => {
    const env = await world(ids(3));
    fx.tags?.answer("nm000201", "v1.0.0", { http: 502 });
    const run = await dispatchEligible(env, { recipe: "nemar-floor", limit: 1, actor: ADMIN });
    expect(run.dispatched).toBe(1);
    expect(run.results.map((r) => [r.datasetId, r.ok ? "dispatched" : r.code])).toEqual([
      ["nm000201", "source_commit_deferred"],
      ["nm000202", "dispatched"],
    ]);
    expect(run.results[0]).toMatchObject({ reason: "github_unreadable" });
    expect(run.stoppedBy).not.toBe("source_commit_deferred");
  });

  test("ten datasets refused for a missing tag at the head of the order do not fill the room: the one behind them dispatches (MUTATION: ask for the room's worth of candidates only)", async () => {
    const all = ids(11);
    const env = await world(all);
    for (const id of all.slice(0, 10)) fx.tags?.answer(id, "v1.0.0", "absent");
    expect(PIPELINE_RUN_EXTRA_TRIES).toBeGreaterThanOrEqual(10);
    const run = await dispatchEligible(env, { recipe: "nemar-floor", limit: 1, actor: ADMIN });
    expect(run.dispatched).toBe(1);
    expect(run.results).toHaveLength(11);
    expect(run.results.slice(0, 10).every((r) => !r.ok && r.code === "version_tag_absent")).toBe(
      true,
    );
    expect(run.results[10]).toMatchObject({ ok: true, datasetId: "nm000211" });
    // A refusal for a missing tag writes nothing; the one dispatch is the only stamp.
    expect(await stampsOf(env)).toEqual([
      { dataset_id: "nm000211", state: "dispatched", refusal_code: null },
    ]);
  });
});
