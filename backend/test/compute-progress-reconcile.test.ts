/**
 * Reconciliation of live progress when a pipeline run ends (ADR 0134 decision 4, epic #2324 phase 2), the
 * write gate of a report, and what a public page shows of a reconciled run (ADR 0134 decision 9 as amended
 * 2026-11-26, phase B4), driven through `syncPipelineStamps`, `reconcilePipelineProgress`, `recordProgress`
 * and `readPipelineExtensions` over real migrations, the Tapis stand-in and Miniflare's R2: a real
 * `nemar-floor` job dispatched and taken to its end, its recordings table written by the launcher the
 * lifecycle fixture plays. Job and stamp states, live rows and derivative rows are set with SQL the tables
 * accept, where a case is about what the code does with a row in that shape.
 *
 * What is pinned:
 *  - a finished run is reconciled from its table (counts, failures, a pending `stored` row, and on its run
 *    row the completed link with the record's digest and version); live counts that ran ahead are a
 *    disagreement, lag is not;
 *  - a failed run counts the recordings it never wrote as skipped `not_run`, its `stored` is final, and it
 *    keeps no link; a succeeded stamp's outcome without counts keeps the `completed` link of its record (it
 *    needs no checkpoint map), and a record that makes no link keeps none;
 *  - a public page shows the PROMOTED run only: its counts (with `stored` worked out as kept) and its link;
 *    a run in progress, a canary run, a failed run and a newer unpromoted run never replace them;
 *  - a `tuple_mismatch` hold stamp shares a job and is never reconciled: the queue moves on;
 *  - `stored` resolves from the declared order the run recorded, never the live registry; a row whose order
 *    cannot be read is resolved anyway and never blocks the rows behind it; each derivative decision;
 *  - the write gates: a report for a job that left an accepted state, of another lease or runner, or for an
 *    ended stamp writes nothing; a second reconcile gate and a stale write id write nothing;
 *  - a second sync changes nothing; the stalled SQL agrees with `pipelineRunStatus`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { pipelineRunStatus } from "../../shared/compute-checkpoints";
import { recipeRequiredOutputs } from "../../shared/compute-recipes";
import type { ComputeState } from "../../shared/compute-state";
import { resultsOutputKey } from "../../shared/contract/compute-launch";
import { PROGRESS_FORMAT, type Progress } from "../../shared/contract/compute-progress";
import {
  compileNeuroschemaValidator,
  formatAjvErrors,
} from "../../test/contract/neuroschema-validator";
import {
  TUPLE_MISMATCH_WORD,
  dispatchPipelineJob,
  syncPipelineStamps,
} from "../src/services/compute-pipeline";
import {
  HOLD_STAMP_WORD,
  PIPELINE_STALLED_SQL,
  RECONCILE_GATE_SQL,
  RECONCILE_ROW_SQL,
  STORED_CLAIM_SQL,
  readPipelineExtensions,
  reconcilePipelineProgress,
  recordProgress,
  stampForJob,
} from "../src/services/compute-pipeline-progress";
import type { Bindings } from "../src/types/bindings";
import { COMPUTE_RESET_BUDGET_MS } from "./helpers/compute-harness";
import { type LifecycleFixture, startLifecycleFixture } from "./helpers/compute-lifecycle-fixture";
import {
  finishAtTapis,
  fixtureRecipe,
  floorOutputs,
  floorTable,
  fundPipelines,
  recipeRecord,
  seedEegDataset,
  seedPipelinesAccount,
} from "./helpers/compute-pipeline-fixture";
import { logged } from "./helpers/logs";
import { seedDerivative } from "./helpers/quality-fixture";
import { HAS_RUN, NO_RUN, RUN_COLUMNS } from "./helpers/stamp-run";

let fx: LifecycleFixture;
let env: Bindings;

beforeAll(async () => {
  fx = await startLifecycleFixture({ githubTags: true });
}, 120_000);

beforeEach(async () => {
  await fx.reset();
  env = fx.env();
  await seedPipelinesAccount(env);
  await fundPipelines(env);
}, COMPUTE_RESET_BUDGET_MS);

afterAll(async () => {
  await fx?.dispose();
}, 30_000);

// biome-ignore lint/suspicious/noExplicitAny: rows are read field by field
type Loose = Record<string, any>;

const floor = fixtureRecipe("nemar-floor") as NonNullable<ReturnType<typeof fixtureRecipe>>;
const wanted = recipeRequiredOutputs(floor);
const ENGINE_VERSION = floor.engine.split("@")[1];
let seq = 0;

async function dispatched() {
  const datasetId = `nm${String(8000 + ++seq).padStart(6, "0")}`;
  await seedEegDataset(env, datasetId);
  const r = await dispatchPipelineJob(env, {
    recipe: "nemar-floor",
    datasetId,
    actor: { kind: "admin", userId: 1 },
  });
  if (!r.ok) throw new Error(`could not dispatch: ${r.code}`);
  return { jobId: r.jobId, stampId: r.stampId, datasetId };
}

/** A second run of a dataset that already has one: a newer version, so a new tuple and a new stamp. */
async function dispatchFor(datasetId: string) {
  await env.DB.prepare(
    "INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at) VALUES (?1, '1.0.1', ?2, 'ezid', '2026-02-02 03:04:05')",
  )
    .bind(datasetId, `10.82901/nemar.${datasetId}.v1.0.1`)
    .run();
  const r = await dispatchPipelineJob(env, {
    recipe: "nemar-floor",
    datasetId,
    actor: { kind: "admin", userId: 1 },
  });
  if (!r.ok) throw new Error(`could not dispatch: ${r.code}`);
  return { jobId: r.jobId, stampId: r.stampId, datasetId };
}

/** A record of the registry's own version; with a signalJourney version unless `linkable` is false. */
const recordOf = (over: Record<string, unknown> = {}, linkable = true) => {
  const base = JSON.parse(
    recipeRecord({
      recipe: { id: "nemar-floor", version: floor.version },
      engine: { package: "eegprep", version: ENGINE_VERSION },
      ...over,
    }),
  );
  return JSON.stringify(linkable ? { sj_version: "0.1.0", ...base } : base);
};
const RECORD = recordOf();
const TABLE = floorTable([
  ["sub-01/eeg/a.edf", "succeeded", null, null],
  ["sub-02/eeg/b.edf", "failed", "load_failed", "load"],
  ["sub-03/eeg/c.edf", "failed", "step_failed", "bad_channels"],
  ["sub-04/eeg/d.edf", "succeeded", null, null],
]);

async function finished(table = TABLE, record = RECORD) {
  const d = await dispatched();
  await finishAtTapis(fx, env, d.jobId, { outputs: floorOutputs(record, table) });
  return d;
}

async function failedRun(table: string | null) {
  const d = await dispatched();
  if (table !== null) {
    await fx.harness.results.put(resultsOutputKey(d.jobId, wanted.table), table);
  }
  await env.DB.prepare(
    "UPDATE compute_jobs SET state = 'failed', failure_code = 'runtime_error', ended_at = datetime('now') WHERE id = ?1",
  )
    .bind(d.jobId)
    .run();
  return d;
}

const rows = async (stampId: number) =>
  Object.fromEntries(
    (
      await env.DB.prepare(
        "SELECT checkpoint, passed, failed, skipped, total, failures, reconciled, disagreement, live_total FROM compute_pipeline_progress WHERE stamp_id = ?1",
      )
        .bind(stampId)
        .all<Loose>()
    ).results.map((r) => [r.checkpoint, r]),
  );
/** A stamp's run (migration 0197), or null when it has none (it never reported and was never reconciled). */
const runRow = (stampId: number) =>
  env.DB.prepare(`SELECT ${RUN_COLUMNS} FROM compute_pipeline_stamps WHERE id = ?1 AND ${HAS_RUN}`)
    .bind(stampId)
    .first<Loose>();
/** The link reconciliation kept on a run's stamp (migrations 0160 and 0197), parsed, or null. */
const linkOf = async (stampId: number) => {
  const r = await runRow(stampId);
  return r?.link ? JSON.parse(r.link) : null;
};
/** What metadata.json and the page bundle serve of a dataset's pipeline: its promoted runs' entries. */
const served = (datasetId: string) => readPipelineExtensions(env.DB, datasetId);
/**
 * Promote a run: its derivative row, stored and `catalog`, as the derivative store and an administrator's
 * promotion leave it (`stored_at` orders the current public one, as ADR 0137 decision 7 does).
 */
const promote = (
  d: { stampId: number; jobId: string; datasetId: string },
  storedAt = "2026-11-20 10:00:00",
) =>
  seedDerivative(env.DB, {
    datasetId: d.datasetId,
    stampId: d.stampId,
    jobId: d.jobId,
    recipe: "nemar-floor",
    recipeVersion: floor.version,
    retention: "catalog",
    storedAt,
    qualityPlugins: "[]",
  });
const stampState = (stampId: number) =>
  env.DB.prepare("SELECT state FROM compute_pipeline_stamps WHERE id = ?1")
    .bind(stampId)
    .first<Loose>();
const anyCount = async (table: string, where = "1 = 1", ...binds: unknown[]) =>
  (
    await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)
      .bind(...binds)
      .first<{ n: number }>()
  )?.n ?? 0;

async function seedLive(
  stampId: number,
  jobId: string,
  live: Record<string, [number, number, number, number]>,
) {
  await env.DB.prepare(
    "UPDATE compute_pipeline_stamps SET checkpoint = 'import', reported_at = datetime('now', '-30 seconds'), reports = 3, disagreement = 0 WHERE id = ?1 AND job_id = ?2",
  )
    .bind(stampId, jobId)
    .run();
  for (const [checkpoint, [p, f, s, t]] of Object.entries(live)) {
    await env.DB.prepare(
      "INSERT INTO compute_pipeline_progress (stamp_id, checkpoint, passed, failed, skipped, total, reported_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, datetime('now', '-30 seconds'))",
    )
      .bind(stampId, checkpoint, p, f, s, t)
      .run();
  }
}

const liveProgress = (total: number): Progress => ({
  format: PROGRESS_FORMAT,
  checkpoint: "import",
  counts: {
    import: { passed: 1, failed: 0, skipped: 0, total },
    preprocess: { passed: 0, failed: 0, skipped: 0, total },
    quality: { passed: 0, failed: 0, skipped: 0, total },
  },
  failures: [],
});

/** A dispatched run that has sent one accepted report. */
async function reportingRun(datasetId?: string) {
  const d = datasetId ? await dispatchFor(datasetId) : await dispatched();
  const lookup = await stampForJob(env, d.jobId);
  if (!lookup.ok) throw new Error(lookup.reason);
  expect(
    await recordProgress(env.DB, {
      jobId: d.jobId,
      stamp: lookup.stamp,
      reporter: { executor: "tapis" },
      progress: liveProgress(3),
    }),
  ).toBe("accepted");
  return d;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("a finished run", () => {
  test("is reconciled from its table: counts, failures, a pending stored row and a completed link (MUTATION: count from live rows)", async () => {
    const { stampId, datasetId } = await finished();
    const sync = await syncPipelineStamps(env);
    expect(sync).toMatchObject({ succeeded: 1, reconciled: 1, reconcile_errored: 0 });
    expect((await stampState(stampId))?.state).toBe("succeeded");
    const r = await rows(stampId);
    expect(r.import).toMatchObject({ passed: 3, failed: 1, skipped: 0, total: 4, reconciled: 1 });
    expect(r.preprocess).toMatchObject({ passed: 2, failed: 1, skipped: 1, total: 4 });
    expect(r.quality).toMatchObject({ passed: 2, failed: 0, skipped: 2, total: 4 });
    expect(r.stored).toMatchObject({ passed: 0, failed: 0, skipped: 2, total: 4, reconciled: 0 });
    expect(JSON.parse(r.import.failures)).toEqual([
      { path: "sub-02/eeg/b.edf", code: "load_failed", step: "load", checkpoint: "import" },
    ]);
    expect(await runRow(stampId)).toMatchObject({
      outcome: "reconciled",
      disagreement: 0,
      recipe_version: floor.version,
      declared: JSON.stringify(["import", "preprocess", "quality", "stored"]),
    });
    expect(await linkOf(stampId)).toEqual({
      recipe_version: floor.version,
      processing_status: "completed",
      location: wanted.record.replace(/^product\//, ""),
      sha256: await sha256Hex(RECORD),
      sj_version: "0.1.0",
    });
    // Reconciled is not promoted: a public page shows nothing of a run with no public derivative.
    expect(await served(datasetId)).toEqual({});
  });

  test("live counts that ran ahead are a disagreement; live counts that lag are not (MUTATION: compare totals only)", async () => {
    const ahead = await dispatched();
    await seedLive(ahead.stampId, ahead.jobId, {
      import: [4, 0, 0, 4],
      preprocess: [1, 0, 0, 4],
      quality: [0, 0, 0, 4],
    });
    await finishAtTapis(fx, env, ahead.jobId, { outputs: floorOutputs(RECORD, TABLE) });
    const lag = await dispatched();
    await seedLive(lag.stampId, lag.jobId, {
      import: [2, 1, 0, 4],
      preprocess: [1, 0, 0, 4],
      quality: [0, 0, 0, 4],
    });
    await finishAtTapis(fx, env, lag.jobId, { outputs: floorOutputs(RECORD, TABLE) });
    await syncPipelineStamps(env);
    expect((await runRow(ahead.stampId))?.disagreement).toBe(1);
    expect((await rows(ahead.stampId)).import).toMatchObject({ disagreement: 1, live_total: 4 });
    expect((await runRow(lag.stampId))?.disagreement).toBe(0);
  });

  test("two reconciliations racing for one run count it once (MUTATION: count reconciled without the gate's change)", async () => {
    const { stampId } = await finished();
    await syncPipelineStamps(env);
    // Undo the sync's own reconciliation, so two callers find the run unreconciled together.
    await env.DB.prepare("DELETE FROM compute_pipeline_progress WHERE stamp_id = ?1")
      .bind(stampId)
      .run();
    await env.DB.prepare(`UPDATE compute_pipeline_stamps SET ${NO_RUN} WHERE id = ?1`)
      .bind(stampId)
      .run();
    const [a, b] = await Promise.all([
      reconcilePipelineProgress(env),
      reconcilePipelineProgress(env),
    ]);
    expect(a.reconciled + b.reconciled).toBe(1);
    expect((await runRow(stampId))?.outcome).toBe("reconciled");
  });

  test("a second sync changes nothing and counts nothing", async () => {
    const { stampId } = await finished();
    await syncPipelineStamps(env);
    const before = await rows(stampId);
    const again = await syncPipelineStamps(env);
    expect(again.reconciled).toBe(0);
    expect(await rows(stampId)).toEqual(before);
  });

  test("a succeeded run whose record makes no link keeps none, and the earlier run's link stands (MUTATION: keep a link without a signalJourney version)", async () => {
    const first = await finished();
    await syncPipelineStamps(env);
    const completed = await linkOf(first.stampId);
    expect(completed?.processing_status).toBe("completed");
    const second = await reportingRun(first.datasetId);
    await finishAtTapis(fx, env, second.jobId, {
      outputs: floorOutputs(recordOf({}, false), TABLE),
    });
    await syncPipelineStamps(env);
    expect((await runRow(second.stampId))?.outcome).toBe("reconciled");
    expect(await linkOf(second.stampId)).toBeNull();
    expect(await linkOf(first.stampId)).toEqual(completed);
  });
});

describe("what a public page shows: the promoted run", () => {
  test("the promoted run's counts, with stored kept, and its link; the extensions validate (MUTATION: stored as never made)", async () => {
    const d = await finished();
    await syncPipelineStamps(env);
    // The derivative is stored and promoted; its pending stored row has not been resolved yet.
    await promote(d);
    expect((await rows(d.stampId)).stored.reconciled).toBe(0);
    const shown = await served(d.datasetId);
    expect(shown.processing?.recipes["nemar-floor"]).toEqual({
      recipe_version: floor.version,
      declared_checkpoints: ["import", "preprocess", "quality", "stored"],
      counts: {
        import: { passed: 3, failed: 1, skipped: 0, total: 4 },
        preprocess: { passed: 2, failed: 1, skipped: 1, total: 4 },
        quality: { passed: 2, failed: 0, skipped: 2, total: 4 },
        stored: { passed: 2, failed: 0, skipped: 2, total: 4 },
      },
    });
    expect(shown.signalJourney?.recipes["nemar-floor"]).toEqual(await linkOf(d.stampId));
    const nsc = compileNeuroschemaValidator("nsc:/extensions/extensionsContainer.schema.json");
    if (!nsc(shown)) throw new Error(formatAjvErrors(nsc));
    // The stored row, once resolved from the same stored derivative, says the same.
    expect((await reconcilePipelineProgress(env)).reconciled).toBe(1);
    const stored = (await rows(d.stampId)).stored;
    expect({
      passed: stored.passed,
      failed: stored.failed,
      skipped: stored.skipped,
      total: stored.total,
    }).toEqual(shown.processing?.recipes["nemar-floor"].counts.stored);
  });

  test("a run in progress, a newer canary run and a newer failed run never replace the promoted run (MUTATION: drop the public derivative term)", async () => {
    const first = await finished();
    await syncPipelineStamps(env);
    await promote(first);
    const before = await served(first.datasetId);
    expect(before.processing?.recipes["nemar-floor"]).toBeDefined();
    // A newer run reporting now.
    const second = await reportingRun(first.datasetId);
    expect(await served(first.datasetId)).toEqual(before);
    // It ends with a record of its own, is reconciled and stored as a canary: still not shown.
    await finishAtTapis(fx, env, second.jobId, {
      outputs: floorOutputs(recordOf({ note: "canary run" }), TABLE),
    });
    await syncPipelineStamps(env);
    expect((await runRow(second.stampId))?.outcome).toBe("reconciled");
    await seedDerivative(env.DB, {
      datasetId: second.datasetId,
      stampId: second.stampId,
      jobId: second.jobId,
      recipe: "nemar-floor",
      recipeVersion: floor.version,
      retention: "canary",
      storedAt: "2026-11-21 10:00:00",
      qualityPlugins: "[]",
    });
    expect(await served(first.datasetId)).toEqual(before);
    // A third run fails: nothing of it is shown either.
    await env.DB.prepare(
      "INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at) VALUES (?1, '1.0.2', ?2, 'ezid', '2026-02-03 03:04:05')",
    )
      .bind(first.datasetId, `10.82901/nemar.${first.datasetId}.v1.0.2`)
      .run();
    const r = await dispatchPipelineJob(env, {
      recipe: "nemar-floor",
      datasetId: first.datasetId,
      actor: { kind: "admin", userId: 1 },
    });
    if (!r.ok) throw new Error(r.code);
    await env.DB.prepare(
      "UPDATE compute_jobs SET state = 'failed', failure_code = 'runtime_error', ended_at = datetime('now') WHERE id = ?1",
    )
      .bind(r.jobId)
      .run();
    await syncPipelineStamps(env);
    expect((await runRow(r.stampId))?.outcome).toBe("table_missing");
    expect(await served(first.datasetId)).toEqual(before);
  });

  test("a promoted newer run replaces the older one on both namespaces together", async () => {
    const first = await finished();
    await syncPipelineStamps(env);
    await promote(first, "2026-11-20 10:00:00");
    const second = await dispatchFor(first.datasetId);
    const other = recordOf({ note: "second run" });
    const table = floorTable([
      ["sub-01/eeg/a.edf", "succeeded", null, null],
      ["sub-02/eeg/b.edf", "succeeded", null, null],
    ]);
    await finishAtTapis(fx, env, second.jobId, { outputs: floorOutputs(other, table) });
    await syncPipelineStamps(env);
    await promote(second, "2026-11-21 10:00:00");
    const shown = await served(first.datasetId);
    expect(shown.signalJourney?.recipes["nemar-floor"].sha256).toBe(await sha256Hex(other));
    expect(shown.processing?.recipes["nemar-floor"].counts.stored).toEqual({
      passed: 2,
      failed: 0,
      skipped: 0,
      total: 2,
    });
  });

  test("a promoted run with no checkpoint map shows its own link and no processing (MUTATION: write no link for an outcome without counts)", async () => {
    // Both runs of one dataset end before the sync: the second's record names another version, so its stamp
    // has no checkpoint map and the registry drifts.
    const first = await dispatched();
    await finishAtTapis(fx, env, first.jobId, { outputs: floorOutputs(RECORD, TABLE) });
    const second = await dispatchFor(first.datasetId);
    const drifted = recordOf({ recipe: { id: "nemar-floor", version: "9.0.0" } });
    await finishAtTapis(fx, env, second.jobId, { outputs: floorOutputs(drifted, TABLE) });
    await syncPipelineStamps(env);
    expect((await runRow(first.stampId))?.outcome).toBe("reconciled");
    expect((await runRow(second.stampId))?.outcome).toBe("no_checkpoint_map");
    const link = {
      recipe_version: "9.0.0",
      processing_status: "completed",
      location: wanted.record.replace(/^product\//, ""),
      sha256: await sha256Hex(drifted),
      sj_version: "0.1.0",
    };
    expect(await linkOf(second.stampId)).toEqual(link);
    await promote(second);
    const shown = await served(first.datasetId);
    expect(shown.signalJourney?.recipes["nemar-floor"]).toEqual(link);
    expect(shown.processing).toBeUndefined();
  });

  test("a succeeded run whose table names a recording twice gets no counts, and its promoted run shows its link and no processing (MUTATION: accept a repeated path)", async () => {
    const d = await finished(
      floorTable([
        ["sub-01/eeg/a.edf", "succeeded", null, null],
        ["sub-02/eeg/b.edf", "failed", "load_failed", "load"],
        ["sub-01/eeg/a.edf", "failed", "step_failed", "bad_channels"],
      ]),
    );
    await syncPipelineStamps(env);
    expect((await runRow(d.stampId))?.outcome).toBe("table_unreadable");
    expect(await rows(d.stampId)).toEqual({});
    await promote(d);
    const shown = await served(d.datasetId);
    expect(shown.processing).toBeUndefined();
    expect(shown.signalJourney?.recipes["nemar-floor"]).toEqual(await linkOf(d.stampId));
  });

  test("a succeeded run of a recipe the registry no longer knows keeps no link", async () => {
    const d = await finished();
    await env.DB.prepare("UPDATE compute_pipeline_stamps SET recipe = 'nemar-gone' WHERE id = ?1")
      .bind(d.stampId)
      .run();
    await syncPipelineStamps(env, 50);
    expect((await runRow(d.stampId))?.outcome).toBe("recipe_unknown");
    expect(await linkOf(d.stampId)).toBeNull();
  });

  test("a promoted run whose counts break the writer's rules shows its link and no processing, with a log line", async () => {
    const d = await finished();
    await syncPipelineStamps(env);
    await promote(d);
    await env.DB.prepare(
      "DELETE FROM compute_pipeline_progress WHERE stamp_id = ?1 AND checkpoint = 'preprocess'",
    )
      .bind(d.stampId)
      .run();
    let shown: Awaited<ReturnType<typeof served>> = {};
    const lines = await logged(async () => {
      shown = await served(d.datasetId);
    });
    expect(shown.processing).toBeUndefined();
    expect(shown.signalJourney?.recipes["nemar-floor"]).toEqual(await linkOf(d.stampId));
    expect(lines.join("\n")).toContain("processing_not_shown");
  });
});

describe("a failed run", () => {
  test("with a partial table: unwritten recordings are skipped not_run, stored is final and all skipped, and no link is kept or shown", async () => {
    const d = await failedRun(floorTable([["sub-01/eeg/a.edf", "succeeded", null, null]]));
    await seedLive(d.stampId, d.jobId, {
      import: [1, 0, 0, 3],
      preprocess: [1, 0, 0, 3],
      quality: [0, 0, 0, 3],
    });
    await syncPipelineStamps(env);
    expect((await stampState(d.stampId))?.state).toBe("failed");
    const r = await rows(d.stampId);
    expect(r.import).toMatchObject({ passed: 1, failed: 0, skipped: 2, total: 3 });
    expect(r.stored).toMatchObject({ passed: 0, failed: 0, skipped: 3, total: 3, reconciled: 1 });
    expect(await linkOf(d.stampId)).toBeNull();
    expect(await served(d.datasetId)).toEqual({});
  });

  test.each([
    ["no table", null, "table_missing"],
    ["a table with no step column", "path\tstatus\tcode\na\tsucceeded\tn/a\n", "table_unreadable"],
  ])("%s: the outcome is %s, no counts, and no link", async (_label, table, outcome) => {
    const d = await failedRun(table);
    await syncPipelineStamps(env);
    expect((await runRow(d.stampId))?.outcome).toBe(outcome);
    expect(await rows(d.stampId)).toEqual({});
    expect(await linkOf(d.stampId)).toBeNull();
  });

  test("a recipe version with no map, and a recipe the registry does not know, get their outcome", async () => {
    const a = await failedRun(TABLE);
    const b = await failedRun(TABLE);
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET recipe_version = '9.9.9' WHERE id = ?1",
    )
      .bind(a.stampId)
      .run();
    await env.DB.prepare("UPDATE compute_pipeline_stamps SET recipe = 'nemar-gone' WHERE id = ?1")
      .bind(b.stampId)
      .run();
    await syncPipelineStamps(env);
    expect((await runRow(a.stampId))?.outcome).toBe("no_checkpoint_map");
    expect((await runRow(b.stampId))?.outcome).toBe("recipe_unknown");
    expect(await rows(a.stampId)).toEqual({});
  });
});

describe("a hold stamp", () => {
  test("shares its job, is never reconciled, and the queue moves on (C1; MUTATION: drop the hold exclusion, or make the job index unique)", async () => {
    expect(HOLD_STAMP_WORD).toBe(TUPLE_MISMATCH_WORD);
    // A record of another version: the stamp is rewritten, and the claimed tuple is held by a second stamp
    // of the same job.
    // Both runs end before the sync: once the tuple is held, the registry is drifted and no run is dispatched.
    const d = await finished(TABLE, recordOf({ recipe: { id: "nemar-floor", version: "9.0.0" } }));
    const next = await finished();
    const sync = await syncPipelineStamps(env);
    const stamps = (
      await env.DB.prepare(
        "SELECT id, state, refusal_code FROM compute_pipeline_stamps WHERE job_id = ?1 ORDER BY id",
      )
        .bind(d.jobId)
        .all<Loose>()
    ).results;
    expect(stamps).toHaveLength(2);
    expect(stamps[1]).toMatchObject({ state: "failed", refusal_code: TUPLE_MISMATCH_WORD });
    expect(sync.reconcile_errored).toBe(0);
    expect((await runRow(d.stampId))?.outcome).toBe("no_checkpoint_map");
    expect(await runRow(stamps[1].id)).toBeNull();
    // The succeeded run's own record gives its completed link; a hold has no run row to write over it.
    expect(await linkOf(d.stampId)).toMatchObject({
      processing_status: "completed",
      recipe_version: "9.0.0",
    });
    expect((await runRow(next.stampId))?.outcome).toBe("reconciled");
    expect((await syncPipelineStamps(env)).reconcile_errored).toBe(0);
  });
});

describe("stored", () => {
  /** A finished, reconciled run whose `stored` row is pending. */
  async function pending() {
    const d = await finished();
    await syncPipelineStamps(env);
    expect((await rows(d.stampId)).stored.reconciled).toBe(0);
    return d;
  }
  const skip = (stampId: number) =>
    env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET derivative_skip = 'transient_failure', derivative_skip_at = datetime('now') WHERE id = ?1",
    )
      .bind(stampId)
      .run();
  const derivative = (
    d: { stampId: number; jobId: string; datasetId: string },
    state: string,
    storedAt: boolean,
  ) =>
    env.DB.prepare(
      `INSERT INTO compute_derivatives (key, dataset_id, version, recipe, recipe_version, engine, input, profile,
         input_digest, image_digest, job_id, stamp_id, state, failure, copied, object_count, bytes, stored_at)
       VALUES (?1, ?2, 'v1.0.0', 'nemar-floor', ?3, ?4, 'bids', 'archive', ?5, ?6, ?7, ?8, ?9, ?10, 2, 2, 100, ?11)`,
    )
      .bind(
        d.stampId.toString(16).padStart(64, "0"),
        d.datasetId,
        floor.version,
        floor.engine,
        `git:${"a".repeat(40)}`,
        `sha256:${"b".repeat(64)}`,
        d.jobId,
        d.stampId,
        state,
        state === "failed" ? "copy_failed" : null,
        storedAt ? "2026-11-20 00:00:00" : null,
      )
      .run();

  test.each([
    ["stored", true, { passed: 2, failed: 0, skipped: 2 }],
    ["failed", false, { passed: 0, failed: 2, skipped: 2 }],
    ["expired", true, { passed: 2, failed: 0, skipped: 2 }],
    ["expired", false, { passed: 0, failed: 0, skipped: 4 }],
  ] as const)(
    "derivative %s (stored_at %s) resolves stored as %o, once (MUTATION: swap kept and lost)",
    async (state, storedAt, expected) => {
      const d = await pending();
      await derivative(d, state, storedAt);
      expect((await reconcilePipelineProgress(env)).reconciled).toBe(1);
      expect((await rows(d.stampId)).stored).toMatchObject({
        ...expected,
        total: 4,
        reconciled: 1,
      });
      expect((await reconcilePipelineProgress(env)).reconciled).toBe(0);
    },
  );

  test("two resolvers racing for one stored row resolve it once (S2)", async () => {
    const d = await pending();
    await skip(d.stampId);
    const [a, b] = await Promise.all([
      reconcilePipelineProgress(env),
      reconcilePipelineProgress(env),
    ]);
    expect(a.reconciled + b.reconciled).toBe(1);
    expect((await rows(d.stampId)).stored).toMatchObject({
      passed: 0,
      failed: 0,
      skipped: 4,
      total: 4,
      reconciled: 1,
    });
  });

  test("a resolved stored row can no longer be claimed (S2; MUTATION: drop the pending guard of the claim)", async () => {
    const d = await pending();
    await skip(d.stampId);
    expect((await reconcilePipelineProgress(env)).reconciled).toBe(1);
    const claim = await env.DB.prepare(STORED_CLAIM_SQL).bind(d.stampId, "c".repeat(32)).run();
    expect(claim.meta.changes).toBe(0);
  });

  // The run's recipe version is its stamp's (migration 0197): the copy the run row kept was written from the stamp
  // at reconciliation, and a stamp's version is rewritten only while it is dispatched (`SUCCEED_STAMP_SQL`), so the
  // two never differed. Moving the stamp's version here only takes the registry's map away from the run.
  test("resolves from the order the run recorded, after the stamp's version moved, and the promoted run shows that order (I2; reviewer repro 3)", async () => {
    const d = await pending();
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET recipe_version = '9.9.9' WHERE id = ?1",
    )
      .bind(d.stampId)
      .run();
    await promote(d);
    expect((await reconcilePipelineProgress(env, 1)).reconciled).toBe(1);
    expect((await rows(d.stampId)).stored).toMatchObject({ passed: 2, skipped: 2, reconciled: 1 });
    expect((await served(d.datasetId)).processing?.recipes["nemar-floor"]).toMatchObject({
      recipe_version: "9.9.9",
      declared_checkpoints: ["import", "preprocess", "quality", "stored"],
    });
  });

  test("a missing middle row still resolves stored", async () => {
    const d = await pending();
    await env.DB.prepare(
      "DELETE FROM compute_pipeline_progress WHERE stamp_id = ?1 AND checkpoint = 'preprocess'",
    )
      .bind(d.stampId)
      .run();
    await skip(d.stampId);
    expect((await reconcilePipelineProgress(env)).reconciled).toBe(1);
    expect((await rows(d.stampId)).stored.reconciled).toBe(1);
  });

  test("with a limit of 1, a row whose order cannot be read is resolved with a log line and does not block the next (MUTATION: skip it unresolved)", async () => {
    const bad = await pending();
    const good = await pending();
    expect(bad.stampId).toBeLessThan(good.stampId);
    await env.DB.prepare("UPDATE compute_pipeline_stamps SET declared = '[\"x\"]' WHERE id = ?1")
      .bind(bad.stampId)
      .run();
    await skip(bad.stampId);
    await skip(good.stampId);
    const lines = await logged(async () => {
      await reconcilePipelineProgress(env, 1);
      await reconcilePipelineProgress(env, 1);
    });
    expect(
      await anyCount("compute_pipeline_progress", "checkpoint = 'stored' AND reconciled = 0"),
    ).toBe(0);
    expect(lines.join("\n")).toContain(`stored_without_order stamp=${bad.stampId}`);
    expect((await rows(good.stampId)).stored.total).toBe(4);
  });
});

describe("the gates", () => {
  test("a report for a job that left an accepted state after the stamp was read writes nothing (MUTATION: drop the job state term)", async () => {
    for (const state of ["archiving", "finished"] as const) {
      const d = await dispatched();
      const lookup = await stampForJob(env, d.jobId);
      if (!lookup.ok) throw new Error(lookup.reason);
      await env.DB.prepare("UPDATE compute_jobs SET state = ?1 WHERE id = ?2")
        .bind(state, d.jobId)
        .run();
      const result = await recordProgress(env.DB, {
        jobId: d.jobId,
        stamp: lookup.stamp,
        reporter: { executor: "tapis" },
        progress: liveProgress(3),
      });
      expect([state, result]).toEqual([state, "bad_state"]);
      expect(await anyCount("compute_pipeline_progress", "stamp_id = ?1", d.stampId)).toBe(0);
      expect(await anyCount("compute_pipeline_stamps", `id = ?1 AND ${HAS_RUN}`, d.stampId)).toBe(
        0,
      );
    }
  });

  test("a runner report with another lease or another runner writes nothing (MUTATION: drop the lease term)", async () => {
    const d = await dispatched();
    const lookup = await stampForJob(env, d.jobId);
    if (!lookup.ok) throw new Error(lookup.reason);
    const RUNNER = "rnr_0123456789abcdef01234567";
    // The job seeded as a running runner job held by one runner and lease (state seeding only).
    await env.DB.prepare(
      "UPDATE compute_jobs SET executor = 'runner', accounting = 'none', state = 'running', runner_id = ?1, lease_id = ?2 WHERE id = ?3",
    )
      .bind(RUNNER, "a".repeat(32), d.jobId)
      .run();
    for (const reporter of [
      { executor: "runner" as const, runnerId: RUNNER, leaseId: "b".repeat(32) },
      {
        executor: "runner" as const,
        runnerId: "rnr_ffffffffffffffffffffffff",
        leaseId: "a".repeat(32),
      },
    ]) {
      expect(
        await recordProgress(env.DB, {
          jobId: d.jobId,
          stamp: lookup.stamp,
          reporter,
          progress: liveProgress(3),
        }),
      ).toBe("bad_state");
    }
    expect(await anyCount("compute_pipeline_stamps", `id = ?1 AND ${HAS_RUN}`, d.stampId)).toBe(0);
    expect(
      await recordProgress(env.DB, {
        jobId: d.jobId,
        stamp: lookup.stamp,
        reporter: { executor: "runner", runnerId: RUNNER, leaseId: "a".repeat(32) },
        progress: liveProgress(3),
      }),
    ).toBe("accepted");
  });

  test("a report for a stamp deleted after it was read writes nothing (M5; MUTATION: drop the stamp term)", async () => {
    const d = await dispatched();
    const lookup = await stampForJob(env, d.jobId);
    if (!lookup.ok) throw new Error(lookup.reason);
    await env.DB.prepare("DELETE FROM compute_pipeline_stamps WHERE id = ?1").bind(d.stampId).run();
    expect(
      await recordProgress(env.DB, {
        jobId: d.jobId,
        stamp: lookup.stamp,
        reporter: { executor: "tapis" },
        progress: liveProgress(3),
      }),
    ).toBe("bad_state");
    expect(await anyCount("compute_pipeline_stamps", `id = ?1 AND ${HAS_RUN}`, d.stampId)).toBe(0);
  });

  test("the reconcile gate wins once, and a row with a stale write id is not written (MUTATION: drop the write-id guard)", async () => {
    const d = await failedRun(null);
    const gate = (writeId: string) =>
      env.DB.prepare(RECONCILE_GATE_SQL)
        .bind(d.stampId, d.jobId, writeId, "table_missing", 0, null, null)
        .run();
    // Any change: D1 counts the old run row a mirror trigger writes too (ADR 0177 decision 4).
    expect((await gate("1".repeat(32))).meta.changes).toBeGreaterThan(0);
    expect((await gate("2".repeat(32))).meta.changes).toBe(0);
    const stale = await env.DB.prepare(RECONCILE_ROW_SQL)
      .bind(d.stampId, "import", 1, 0, 0, 1, "[]", null, null, null, null, 1, 0, "2".repeat(32))
      .run();
    expect(stale.meta.changes).toBe(0);
    expect(await anyCount("compute_pipeline_progress", "stamp_id = ?1", d.stampId)).toBe(0);
  });
});

describe("stalled", () => {
  test("the SQL predicate agrees with pipelineRunStatus over stamp and job states and report ages", async () => {
    const d = await dispatched();
    const cases: Array<[string, ComputeState, number | null]> = [
      ["dispatched", "running", 179],
      ["dispatched", "running", 181],
      ["dispatched", "queued", 181],
      ["dispatched", "submitted", 181],
      ["dispatched", "archiving", 999],
      ["dispatched", "unreported", 10],
      ["dispatched", "finished", 999],
      ["dispatched", "created", 999],
      ["dispatched", "running", null],
      ["dispatched", "queued", null],
      ["succeeded", "running", 999],
      ["failed", "unreported", 999],
    ];
    for (const [stampState, jobState, age] of cases) {
      await env.DB.prepare(`UPDATE compute_pipeline_stamps SET ${NO_RUN}`).run();
      await env.DB.prepare("UPDATE compute_jobs SET state = ?1 WHERE id = ?2")
        .bind(jobState, d.jobId)
        .run();
      await env.DB.prepare(
        "UPDATE compute_pipeline_stamps SET state = ?1, refusal_code = CASE WHEN ?1 = 'failed' THEN 'x' ELSE NULL END WHERE id = ?2",
      )
        .bind(stampState, d.stampId)
        .run();
      if (age !== null) {
        await env.DB.prepare(
          `UPDATE compute_pipeline_stamps SET reported_at = datetime('now', '-${age} seconds'), reports = 1, disagreement = 0 WHERE id = ?1 AND job_id = ?2`,
        )
          .bind(d.stampId, d.jobId)
          .run();
      }
      const row = await env.DB.prepare(
        `SELECT ${PIPELINE_STALLED_SQL} AS stalled FROM compute_pipeline_stamps s
           JOIN compute_jobs j ON j.id = s.job_id WHERE s.id = ?1`,
      )
        .bind(d.stampId)
        .first<{ stalled: number | null }>();
      const now = Math.floor(Date.now() / 1000);
      const status = pipelineRunStatus({
        stampState: stampState as "dispatched" | "succeeded" | "failed",
        stampCode: null,
        jobState,
        reportedAt: age === null ? null : now - age,
        now,
      });
      expect([stampState, jobState, age, row?.stalled === 1]).toEqual([
        stampState,
        jobState,
        age,
        status === "stalled",
      ]);
    }
  });
});
