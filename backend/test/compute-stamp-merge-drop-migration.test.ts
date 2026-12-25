// CI TIER: unit-pure
// Prove the drop in "A pipeline run is one stamp row, and compute_jobs is frozen" on both engines.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { realD1 } from "./helpers/d1";
import {
  MIGRATIONS_DIR,
  applyMigrations,
  d1PoolForFile,
  migrationCall,
  migrationFiles,
} from "./helpers/miniflare-d1";

const FILE = "0206_compute_stamp_merge_drop.sql";
const SQL = readFileSync(join(MIGRATIONS_DIR, FILE), "utf-8");
const before = migrationFiles().filter((file) => file < FILE);
const pool = d1PoolForFile(1, { empty: true });

const DATASET = "xx000104";
const TIME = "2026-12-01 00:00:00";
const SHA = "a".repeat(64);
const ENTRY = JSON.stringify({ recipe_version: "1.0.0-b5", counts: { total: 4 } });
const DECLARED = JSON.stringify(["import", "preprocess", "quality", "stored"]);
const LINK = JSON.stringify({
  recipe_version: "1.0.0-b5",
  processing_status: "completed",
  location: "desc-nemarfloor_signalJourney.json",
  sha256: SHA,
  sj_version: "0.1.0",
});

async function run(db: D1Database, sql: string, ...binds: unknown[]): Promise<number> {
  return (
    await db
      .prepare(sql)
      .bind(...binds)
      .run()
  ).meta.changes;
}

async function seed(db: D1Database): Promise<void> {
  for (const id of [1, 2, 3, 4]) {
    const job = `job_${id.toString(16).padStart(24, "0")}`;
    await run(
      db,
      `INSERT INTO compute_jobs (id, account_id, source, kind, app_id, app_version, spec_digest,
         partition, pool, nodes, cores_per_node, minutes, state, held_milli)
       VALUES (?1, 1, 'pipeline', 'batch', 'nemar-launch', '1.0.0', ?2, 'shared', 'cpu', 1, 4, 60, 'running', 0)`,
      job,
      SHA,
    );
    await run(
      db,
      `INSERT INTO compute_pipeline_stamps (id, dataset_id, version, recipe, recipe_version, engine,
         attempt, state, job_id, input, updated_at)
       VALUES (?1, ?2, ?3, 'nemar-floor', '1.0.0-b5', 'eegprep@0.5.0', 1, ?4, ?5, 'bids', ?6)`,
      id,
      DATASET,
      `v1.0.${id}`,
      id === 2 ? "succeeded" : "dispatched",
      job,
      TIME,
    );
    if (id === 4) break; // This stamp has no legacy rows.
    await run(
      db,
      `INSERT INTO compute_pipeline_progress_runs (stamp_id, job_id, checkpoint, write_id, reported_at, reports)
       VALUES (?1, ?2, 'import', ?3, ?4, 1)`,
      id,
      job,
      "a".repeat(32),
      TIME,
    );
  }
  await run(
    db,
    `UPDATE compute_pipeline_progress_runs SET reconciled_at = ?1, outcome = 'reconciled',
       disagreement = 1, recipe_version = '1.0.0-b5', declared = ?2, link = ?3 WHERE stamp_id = 2`,
    TIME,
    DECLARED,
    LINK,
  );
  await run(
    db,
    `INSERT INTO compute_quality_documents (stamp_id, dataset_id, recipe, entry, record_sha256)
     VALUES (2, ?1, 'nemar-floor', ?2, ?3)`,
    DATASET,
    ENTRY,
    SHA,
  );
  await run(
    db,
    `INSERT INTO compute_derivative_skips (stamp_id, word, decided_at, held_by)
     VALUES (3, 'duplicate_key', ?1, 2), (5, 'duplicate_key', ?1, 2)`,
    TIME,
  );
}

async function checkDrop(db: D1Database, migrate: () => Promise<void>): Promise<void> {
  expect(await db.prepare("PRAGMA foreign_keys").first()).toEqual({ foreign_keys: 1 });
  await seed(db);
  const stamps = "SELECT * FROM compute_pipeline_stamps ORDER BY id";
  const { results: snapshot } = await db.prepare(stamps).all();
  expect(snapshot).toMatchObject([
    { id: 1, checkpoint: "import", reports: 1 },
    {
      id: 2,
      reports: 1,
      reconciled_at: TIME,
      outcome: "reconciled",
      disagreement: 1,
      declared: DECLARED,
      link: LINK,
      quality_record_sha256: SHA,
      quality_entry: ENTRY,
    },
    {
      id: 3,
      reports: 1,
      derivative_skip: "duplicate_key",
      derivative_skip_at: TIME,
      derivative_held_by: 2,
    },
    { id: 4, reports: null, quality_entry: null, derivative_skip: null },
  ]);

  await migrate();
  expect((await db.prepare(stamps).all()).results).toEqual(snapshot);

  // Exercise the stamp before inspecting sqlite_master so a leftover trigger fails its statement.
  expect(
    await run(
      db,
      "UPDATE compute_pipeline_stamps SET write_id = ?1, reports = 2 WHERE id = 1",
      "b".repeat(32),
    ),
  ).toBe(1);
  expect(
    await run(
      db,
      "UPDATE compute_pipeline_stamps SET quality_record_sha256 = ?1, quality_entry = ?2 WHERE id = 1",
      SHA,
      ENTRY,
    ),
  ).toBe(1);
  expect(
    await run(
      db,
      `UPDATE compute_pipeline_stamps SET derivative_skip = 'duplicate_key', derivative_skip_at = ?1,
         derivative_held_by = 2 WHERE id = 1`,
      TIME,
    ),
  ).toBe(1);
  expect(
    await run(
      db,
      `UPDATE compute_pipeline_stamps SET derivative_skip = NULL, derivative_skip_at = NULL,
         derivative_held_by = NULL WHERE id = 1`,
    ),
  ).toBe(1);
  expect(await run(db, "DELETE FROM compute_pipeline_stamps WHERE id = ?1", 1)).toBe(1);

  const schema = await db
    .prepare(
      `SELECT type, name FROM sqlite_master
     WHERE (type IN ('table', 'index') AND tbl_name IN (
       'compute_pipeline_progress_runs', 'compute_quality_documents', 'compute_derivative_skips'
     )) OR (type = 'trigger' AND name GLOB 'compute_stamp_merge_*')`,
    )
    .all();
  expect(schema.results).toEqual([]);
}

test("stamp merge drop preserves rows and stamp writes on bun:sqlite", async () => {
  using db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of before) db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"));
  await checkDrop(realD1(db), async () => {
    db.exec(SQL);
  });
});

test("stamp merge drop preserves rows and stamp writes on Miniflare D1", async () => {
  const d1 = await pool.next();
  await applyMigrations(d1, before);
  await checkDrop(d1 as unknown as D1Database, async () => {
    await d1.prepare(migrationCall(SQL)).run();
  });
});
