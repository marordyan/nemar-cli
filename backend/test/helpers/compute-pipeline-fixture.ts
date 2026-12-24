/**
 * Seeds and steps for the pipeline-dispatch suites (epic #2005 phase A6, #2011; ADR 0118), on top of
 * the lifecycle fixture: the service account NEMAR's own jobs are made for, a funded platform
 * `pipelines` pool, public EEG dataset rows, and the Tapis and launcher steps that take a job to its end.
 *
 * Nothing here decides anything NEMAR decides. The rows are written with SQL the production tables
 * accept, the account is made through the same columns the owner's runbook sets, and the launcher's
 * end is `playLauncher`, whose scope and limits the lifecycle fixture states.
 */

import { findRecipe, recipeRequiredOutputs } from "../../../shared/compute-recipes";
import { PIPELINES_TAPIS_OWNER } from "../../../shared/contract/compute";
import { GRANDFATHERED_RECIPES } from "../../../shared/contract/derivative-public-view";
import { frozenRecipe } from "../../../test/helpers/frozen-recipes";
import { advanceComputeJob } from "../../src/services/compute-lifecycle";
import { pipelineKey } from "../../src/services/compute-pipeline";
import type { Bindings } from "../../src/types/bindings";
import {
  type LifecycleFixture,
  MINUTE,
  playLauncher,
  reread,
  setTapisTimes,
} from "./compute-lifecycle-fixture";
import { fundPlatform, seedUser } from "./compute-seed";

/**
 * The service account `nemar-pipelines`, made the way the owner's runbook makes it (kind `service`).
 * With `reuse` an account that is already there (a database that is never reset) is returned.
 */
export async function seedPipelinesAccount(
  env: Bindings,
  over: { kind?: string; status?: string; deleted?: boolean; reuse?: boolean } = {},
): Promise<number> {
  if (over.reuse) {
    const there = await env.DB.prepare("SELECT id FROM users WHERE username = ?1")
      .bind(PIPELINES_TAPIS_OWNER)
      .first<{ id: number }>();
    if (there) return there.id;
  }
  const id = await seedUser(env.DB, {
    username: PIPELINES_TAPIS_OWNER,
    email: "nemar-pipelines@example.org",
    status: over.status ?? "approved",
    deleted_at: over.deleted ? "2026-01-01 00:00:00" : null,
  });
  await env.DB.prepare("UPDATE users SET account_kind = ?1 WHERE id = ?2")
    .bind(over.kind ?? "service", id)
    .run();
  return id;
}

/** A funded `pipelines` platform budget of the CPU pool and, optionally, the GPU pool. */
export async function fundPipelines(env: Bindings, milli = 10_000_000, gpu = false): Promise<void> {
  await fundPlatform(env.DB, "pipelines", milli, "cpu");
  if (gpu) await fundPlatform(env.DB, "pipelines", milli, "gpu");
}

export interface DatasetOver {
  /** The owning user's id; -1 (the catalog sentinel) is right only where foreign keys are not enforced. */
  owner?: number;
  status?: string;
  visibility?: string;
  anonymous?: number;
  firstPublishedAt?: string | null;
  withdrawnAt?: string | null;
  ezidStatus?: string | null;
  modalities?: string | null;
  versions?: Array<[version: string, createdAt: string, totalFiles?: number | null]>;
}

/** A public EEG dataset with one version `1.0.0` unless told otherwise. */
export async function seedEegDataset(
  env: Bindings,
  id: string,
  over: DatasetOver = {},
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, anonymous,
                           first_published_at, withdrawn_at, ezid_status, modalities)
     VALUES (?1, ?2, ?10, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  )
    .bind(
      id,
      `Dataset ${id}`,
      over.status ?? "active",
      over.visibility ?? "public",
      over.anonymous ?? 0,
      over.firstPublishedAt === undefined ? "2026-01-02 03:04:05" : over.firstPublishedAt,
      over.withdrawnAt ?? null,
      over.ezidStatus ?? null,
      over.modalities === undefined ? "eeg" : over.modalities,
      over.owner ?? -1,
    )
    .run();
  for (const [version, createdAt, totalFiles] of over.versions ?? [
    ["1.0.0", "2026-01-02 03:04:05", null],
  ]) {
    await env.DB.prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at, total_files)
       VALUES (?1, ?2, ?3, 'ezid', ?4, ?5)`,
    )
      .bind(id, version, `10.82901/nemar.${id}.v${version}`, createdAt, totalFiles ?? null)
      .run();
  }
}

/** Move the Tapis job and let the Worker read it back, as the tick and the webhook both do. */
export async function drive(
  fx: LifecycleFixture,
  env: Bindings,
  jobId: string,
  uuid: string,
  status: string,
  cond?: string,
) {
  fx.tapis.advance(uuid, status, cond);
  return advanceComputeJob(env, jobId);
}

/** The exit code Tapis reports for the job (`remoteResultInfo`, as the lifecycle suites set it). */
export function setTapisExit(fx: LifecycleFixture, uuid: string, exit: number): void {
  const record = fx.tapis.jobs.get(uuid)?.record;
  if (record) record.remoteResultInfo = String(exit);
}

/** The effective recipe used by the pipeline tests with no release pointer. */
export const fixtureRecipe = frozenRecipe;

/**
 * The registry's current `nemar-floor` tuple: its version and engine, and the engine split as a record states
 * it (`eegprep@<version>` is `{package: "eegprep", version}`). Suites that mean "whatever the registry
 * declares now" read it here rather than repeat the literals.
 */
export const FLOOR_TUPLE = (() => {
  const floor = fixtureRecipe("nemar-floor");
  if (!floor) throw new Error("the registry declares no nemar-floor");
  const at = floor.engine.indexOf("@");
  return Object.freeze({
    version: floor.version,
    engine: floor.engine,
    enginePackage: floor.engine.slice(0, at),
    engineVersion: floor.engine.slice(at + 1),
  });
})();

/**
 * The `nemar-floor` version the derivative-store worlds (cards D2, D3 and D4) pin every stamp to: the one
 * `GRANDFATHERED_RECIPES` publishes as written (`1.0.0-b5`), never the registry's current version (card B6, the
 * lead's ruling of 2026-12-11). A world dispatches through the real route, which claims the registry's tuple, and
 * then pins its stamp here ({@link pinGrandfatheredFloor}) and has its record name this version, so a case's
 * product goes direct or is relocated as written whatever the registry declares; a separated version is a case's
 * own, through the `NEMAR_SEPARATED_RECIPES` seam.
 */
export const GRANDFATHERED_FLOOR_VERSION = (() => {
  const found = GRANDFATHERED_RECIPES.filter((r) => r.recipe === "nemar-floor");
  if (found.length !== 1)
    throw new Error("GRANDFATHERED_RECIPES must hold exactly one nemar-floor version");
  return (found[0] as { recipe_version: string }).recipe_version;
})();

/**
 * Pin a dispatched stamp to {@link GRANDFATHERED_FLOOR_VERSION} (or `version`), as its world's records name it. The
 * claim numbered the stamp's attempt and chose its rerun key within the registry's tuple; pinned, it takes them
 * within the pinned tuple as the claim states them (migrations 0141 and 0169): the next attempt number, and for an
 * administrator's `rerun` the id of the tuple's newest `succeeded` stamp (0 when there is none), the stamp itself
 * left out of both. A pinned version is never the registry's current one (refused), so it writes no signals: the
 * signal bytes the claim kept for the registry's signal recipe are cleared, and the job's bound is the policy's
 * alone, unless a case that is about signals says `signals` (ADR 0176 decision 11).
 */
export async function pinGrandfatheredFloor(
  db: D1Database,
  stampId: number,
  o: { version?: string; rerun?: boolean; signals?: boolean } = {},
): Promise<void> {
  const version = o.version ?? GRANDFATHERED_FLOOR_VERSION;
  if (version === FLOOR_TUPLE.version) {
    throw new Error(`a world never pins the registry's current version ${version}`);
  }
  const r = await db
    .prepare(
      `UPDATE compute_pipeline_stamps AS s
          SET recipe_version = ?1,
              attempt = 1 + COALESCE((SELECT MAX(t.attempt) FROM compute_pipeline_stamps t
                 WHERE t.dataset_id = s.dataset_id AND t.version = s.version AND t.recipe = s.recipe
                   AND t.recipe_version = ?1 AND t.engine = s.engine AND t.input = s.input
                   AND t.id <> s.id), 0),
              rerun_of = CASE WHEN ?3 = 1 THEN COALESCE((SELECT MAX(t.id) FROM compute_pipeline_stamps t
                 WHERE t.dataset_id = s.dataset_id AND t.version = s.version AND t.recipe = s.recipe
                   AND t.recipe_version = ?1 AND t.engine = s.engine AND t.input = s.input
                   AND t.state = 'succeeded' AND t.id <> s.id), 0) ELSE 0 END,
              signal_bytes = CASE WHEN ?4 = 1 THEN signal_bytes ELSE NULL END
        WHERE s.id = ?2`,
    )
    .bind(version, stampId, o.rerun === true ? 1 : 0, o.signals === true ? 1 : 0)
    .run();
  if ((r.meta?.changes ?? 0) < 1) throw new Error(`stamp ${stampId} was not pinned to ${version}`);
  // The job's idempotency key is the attempt's (`pipelineKey`): the pinned stamp's, as a claim of the pinned tuple
  // made it, so the next claim of the registry's tuple (attempt 1 again) makes a job of its own.
  const stamp = await db
    .prepare(
      "SELECT dataset_id, version, recipe, recipe_version, engine, input, attempt, job_id FROM compute_pipeline_stamps WHERE id = ?1",
    )
    .bind(stampId)
    .first<Parameters<typeof pipelineKey>[0] & { job_id: string | null }>();
  if (stamp?.job_id) {
    await db
      .prepare("UPDATE compute_jobs SET idempotency_key = ?1 WHERE id = ?2")
      .bind(await pipelineKey(stamp), stamp.job_id)
      .run();
  }
}

/**
 * The record a `nemar-floor` run writes, in the shape `readRecipeRecord` reads: the version and the engine
 * the nemar-process image reports (its `RECIPE_VERSION`, and eegprep with the commit the lock pins). The
 * tuple is the registry's current one ({@link FLOOR_TUPLE}), so a run these suites finish matches its claim;
 * the registry's own values are pinned by "the recipe registry" in `compute-runner-jobs.test.ts` and
 * compared with nemar-process by `test/compute-recipes-process-drift.unit.test.ts`.
 */
export function recipeRecord(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    extensions: {
      nemar: {
        recipe: { id: "nemar-floor", version: FLOOR_TUPLE.version },
        engine: { package: FLOOR_TUPLE.enginePackage, version: FLOOR_TUPLE.engineVersion },
        counts: { discovered: 2, succeeded: 2, failed: 0, skipped: 0 },
        ...over,
      },
    },
  });
}

/**
 * The columns of the floor's recordings table, as nemar-process's docs/recipes.md names them ("The
 * recordings table and the dataset record"), in order.
 */
export const FLOOR_TABLE_COLUMNS = [
  "path",
  "datatype",
  "status",
  "code",
  "step",
  "detail",
  "n_channels",
  "n_signal_channels",
  "duration_s",
  "srate_hz",
  "plan_hash",
  "pct_good_channels",
  "pct_good_samples",
  "line_hz",
  "line_basis",
  "line_db_before",
  "line_db_after",
  "line_step",
  "n_bad_channels",
  "n_not_assessed",
  "n_bad_segments",
  "skipped_steps",
  "record_content_sha256",
] as const;

/**
 * A floor recordings table: the real header and one row per recording, `n/a` in every column the
 * counting rules do not read. A row is `[path, status, code, step]`; `n/a` is written for a null.
 */
export function floorTable(
  rows: Array<[path: string, status: string, code: string | null, step: string | null]> = [
    ["sub-01/eeg/sub-01_eeg.edf", "succeeded", null, null],
  ],
): string {
  const line = ([path, status, code, step]: (typeof rows)[number]) =>
    [
      path,
      "eeg",
      status,
      code ?? "n/a",
      step ?? "n/a",
      ...Array(FLOOR_TABLE_COLUMNS.length - 5).fill("n/a"),
    ].join("\t");
  return `${FLOOR_TABLE_COLUMNS.join("\t")}\n${rows.map(line).join("\n")}${rows.length > 0 ? "\n" : ""}`;
}

/** The product a successful floor run uploads: the dataset record and the recordings table. */
export function floorOutputs(
  recordText: string = recipeRecord(),
  table: string = floorTable(),
): Array<{
  path: string;
  content: string;
}> {
  const floor = findRecipe("nemar-floor");
  if (!floor) throw new Error("no nemar-floor");
  const wanted = recipeRequiredOutputs(floor);
  return [
    { path: wanted.record, content: recordText },
    { path: wanted.table, content: table },
  ];
}

/** Take a submitted job to Tapis `FINISHED` with a launcher that did what the plan says. */
export async function finishAtTapis(
  fx: LifecycleFixture,
  env: Bindings,
  jobId: string,
  plan: Parameters<typeof playLauncher>[4] = {},
  usedMs = 30 * MINUTE,
) {
  const uuid = (await reread(env, jobId)).tapis_uuid as string;
  await drive(fx, env, jobId, uuid, "RUNNING");
  await drive(fx, env, jobId, uuid, "ARCHIVING");
  await playLauncher(fx, env, await reread(env, jobId), uuid, plan);
  fx.tapis.advance(uuid, "FINISHED");
  setTapisTimes(fx, uuid, usedMs, 0);
  setTapisExit(fx, uuid, plan.exitNumber ?? 0);
  return advanceComputeJob(env, jobId);
}
