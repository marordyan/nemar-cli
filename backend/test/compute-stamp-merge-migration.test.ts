/**
 * Migration 0197_compute_pipeline_stamps_merge.sql (ADR 0177; nemar-cli #3038, plan derivative-store-direct card
 * SCHEMA), on two engines: bun:sqlite and Miniflare's D1, the implementation `wrangler --local` runs. bun:sqlite is
 * more permissive than the SQLite D1 ships, so a CHECK, a trigger or an `UPDATE ... FROM` proven only on the first
 * is not proven.
 *
 * What is pinned:
 *  - THE BACKFILL. A database seeded, in production's shape, with rows of `compute_pipeline_progress_runs`,
 *    `compute_quality_documents` and `compute_derivative_skips` ends with every stamp carrying its rows' values, a
 *    stamp with none carrying NULL in all fourteen columns (a hold stamp among them), no other column of a stamp
 *    touched (`updated_at` included), `quality_entry` the stamp's last column, and a skip whose stamp is gone left
 *    where it was.
 *  - THE CHECKS. Each new column refuses what the column it replaces refused.
 *  - THE DEPLOY WINDOW. After the migration the old Worker (the SQL of `dev` before this card, copied below as it
 *    ran) and the new one (this module's statements) run side by side. What either writes, the other reads: the old
 *    Worker's run row, summary and skip reach the stamp, the new Worker's stamp reaches the old tables, the guards
 *    each writes under (the run's write id, "not yet reconciled", a summary and a skip decided once, the report
 *    floor) hold across the two, no write moves `updated_at`, and a stamp's deletion takes its old rows with it.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { PROGRESS_FORMAT } from "../../shared/contract/compute-progress";
import { RESTORE_REPOINT_SQL, SKIP_STAMP_SQL } from "../src/services/compute-derivatives";
import {
  PROGRESS_ROW_SQL,
  QUALITY_DOCUMENT_SQL,
  RECONCILE_GATE_SQL,
  STORED_CLAIM_SQL,
  progressGateSql,
  recordProgress,
  stampForJob,
} from "../src/services/compute-pipeline-progress";
import { fixtureRecipe } from "./helpers/compute-pipeline-fixture";
import { realD1 } from "./helpers/d1";
import {
  MIGRATIONS_DIR,
  applyMigrations,
  migrationCall,
  migrationFiles,
} from "./helpers/miniflare-d1";
import { keepMiniflareForFile, selectOne, startMiniflare } from "./helpers/miniflare-lifecycle";

const FILE = "0197_compute_pipeline_stamps_merge.sql";
const SQL = readFileSync(join(MIGRATIONS_DIR, FILE), "utf-8");

type Row = Record<string, unknown>;

/** The fourteen columns, in the order the migration adds them. */
const MERGED = [
  "checkpoint",
  "write_id",
  "reported_at",
  "reports",
  "reconciled_at",
  "outcome",
  "disagreement",
  "declared",
  "link",
  "quality_record_sha256",
  "derivative_skip",
  "derivative_skip_at",
  "derivative_held_by",
  "quality_entry",
] as const;

// --- The old Worker's statements, as `dev` ran them before this card -------------------------------------------

const OLD_STAMP_GATE = `EXISTS (SELECT 1 FROM compute_pipeline_stamps s
      WHERE s.id = ?1 AND s.job_id = ?2 AND s.state = 'dispatched')`;

const OLD_GATE_TAPIS = `INSERT INTO compute_pipeline_progress_runs
      (stamp_id, job_id, checkpoint, write_id, reported_at, reports)
    SELECT ?1, ?2, ?3, ?4, datetime('now'), 1
     WHERE EXISTS (SELECT 1 FROM compute_jobs j WHERE j.id = ?2 AND j.executor = 'tapis' AND j.state IN ('submitted', 'queued', 'running'))
       AND ${OLD_STAMP_GATE}
    ON CONFLICT(stamp_id) DO UPDATE SET
      checkpoint = excluded.checkpoint,
      write_id = excluded.write_id,
      reported_at = excluded.reported_at,
      reports = compute_pipeline_progress_runs.reports + 1
     WHERE compute_pipeline_progress_runs.reconciled_at IS NULL
       AND compute_pipeline_progress_runs.job_id = excluded.job_id
       AND (compute_pipeline_progress_runs.reported_at IS NULL
         OR compute_pipeline_progress_runs.reported_at
           <= datetime('now', '-50 seconds'))`;

const OLD_PROGRESS_ROW = `INSERT INTO compute_pipeline_progress
    (stamp_id, checkpoint, passed, failed, skipped, total, failures, reported_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now') WHERE EXISTS (SELECT 1
    FROM compute_pipeline_progress_runs r
   WHERE r.stamp_id = ?1 AND r.write_id = ?8 AND r.reconciled_at IS NULL)
  ON CONFLICT(stamp_id, checkpoint) DO UPDATE SET
    passed = excluded.passed, failed = excluded.failed, skipped = excluded.skipped,
    total = excluded.total, failures = excluded.failures, reported_at = excluded.reported_at
   WHERE compute_pipeline_progress.reconciled = 0`;

const OLD_RECONCILE_GATE = `INSERT INTO compute_pipeline_progress_runs
    (stamp_id, job_id, write_id, reconciled_at, outcome, disagreement, recipe_version, declared, link)
  VALUES (?1, ?2, ?3, datetime('now'), ?4, ?5, ?6, ?7, ?8)
  ON CONFLICT(stamp_id) DO UPDATE SET
    write_id = excluded.write_id, reconciled_at = excluded.reconciled_at,
    outcome = excluded.outcome, disagreement = excluded.disagreement,
    recipe_version = excluded.recipe_version, declared = excluded.declared, link = excluded.link
   WHERE compute_pipeline_progress_runs.reconciled_at IS NULL`;

const OLD_QUALITY = `INSERT INTO compute_quality_documents
    (stamp_id, dataset_id, recipe, entry, record_sha256)
  SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1
    FROM compute_pipeline_progress_runs r
   WHERE r.stamp_id = ?1 AND r.write_id = ?6)
  ON CONFLICT(stamp_id) DO NOTHING`;

const OLD_STORED_CLAIM = `UPDATE compute_pipeline_progress_runs SET write_id = ?2
  WHERE stamp_id = ?1 AND EXISTS (SELECT 1 FROM compute_pipeline_progress
    WHERE stamp_id = ?1 AND checkpoint = 'stored' AND reconciled = 0)`;

const OLD_SKIP = `INSERT OR IGNORE INTO compute_derivative_skips (stamp_id, word, held_by)
  SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM compute_derivatives WHERE stamp_id = ?1)`;

const OLD_REPOINT = `UPDATE compute_derivative_skips SET held_by = ?2
 WHERE word = 'duplicate_key' AND held_by = ?3
   AND EXISTS (SELECT 1 FROM compute_derivatives WHERE key = ?1 AND stamp_id = ?2)`;

/** The old deletion's three statements for a dataset's stamps, in its order. */
const OLD_DELETION = [
  "DELETE FROM compute_pipeline_progress_runs WHERE stamp_id IN (SELECT id FROM compute_pipeline_stamps WHERE dataset_id = ?1)",
  "DELETE FROM compute_quality_documents WHERE dataset_id = ?1",
  "DELETE FROM compute_pipeline_stamps WHERE dataset_id = ?1",
];

// --- Two engines per case ----------------------------------------------------------------------------------------

interface Engine {
  name: string;
  /** The engine as the Worker's code reads it. */
  d1: D1Database;
  /** Run a statement; the error text when the engine refused it, else null. */
  run(sql: string, ...binds: unknown[]): Promise<string | null>;
  /** Run a statement and return how many rows it changed (throws when refused). */
  changes(sql: string, ...binds: unknown[]): Promise<number>;
  all<T = Row>(sql: string, ...binds: unknown[]): Promise<T[]>;
  /** Apply migration 0197 to this engine; the error text when it was refused. */
  migrate(): Promise<string | null>;
}

const DB_COUNT = 8;
let nextDatabase = 0;
const kept = keepMiniflareForFile({
  start: () =>
    startMiniflare(
      () =>
        new Miniflare({
          modules: true,
          script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
          compatibilityDate: "2024-12-01",
          d1Databases: Array.from({ length: DB_COUNT }, (_, i) => `DB${i + 1}`),
        }),
    ),
  probe: async ({ mf }) => selectOne(await mf.getD1Database("DB1")),
});

/** Both engines with every migration BEFORE 0197 applied, each on a database of its own. */
async function engines(): Promise<Engine[]> {
  const before = migrationFiles().filter((f) => f < FILE);
  const db = new Database(":memory:");
  for (const f of before) db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf-8"));
  nextDatabase += 1;
  if (nextDatabase > DB_COUNT) throw new Error("raise DB_COUNT");
  const d1 = await kept.current.mf.getD1Database(`DB${nextDatabase}`);
  await applyMigrations(d1, before);
  return [
    {
      name: "bun:sqlite",
      d1: realD1(db),
      async run(sql, ...binds) {
        try {
          db.prepare(sql).run(...(binds as never[]));
          return null;
        } catch (err) {
          return String(err);
        }
      },
      async changes(sql, ...binds) {
        return db.prepare(sql).run(...(binds as never[])).changes;
      },
      async all<T>(sql: string, ...binds: unknown[]) {
        return db.prepare(sql).all(...(binds as never[])) as T[];
      },
      async migrate() {
        try {
          db.exec(SQL);
          return null;
        } catch (err) {
          return String(err);
        }
      },
    },
    {
      name: "Miniflare D1",
      d1: d1 as unknown as D1Database,
      async run(sql, ...binds) {
        try {
          await d1
            .prepare(sql)
            .bind(...binds)
            .run();
          return null;
        } catch (err) {
          return String(err);
        }
      },
      async changes(sql, ...binds) {
        return (
          (
            await d1
              .prepare(sql)
              .bind(...binds)
              .run()
          ).meta.changes ?? 0
        );
      },
      async all<T>(sql: string, ...binds: unknown[]) {
        return (
          await d1
            .prepare(sql)
            .bind(...binds)
            .all<T>()
        ).results;
      },
      async migrate() {
        try {
          await d1.prepare(migrationCall(SQL)).run();
          return null;
        } catch (err) {
          return String(err);
        }
      },
    },
  ];
}

/** Run `body` on each engine of a fresh pair, naming the engine in a failure. */
function onEveryEngine(name: string, body: (e: Engine) => Promise<void>) {
  test(name, async () => {
    const pair = await engines();
    expect(pair).toHaveLength(2);
    for (const e of pair) {
      try {
        await body(e);
      } catch (err) {
        throw new Error(`${e.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
}

/**
 * A gate's count when the gate won and a mirror trigger wrote the other side: D1, which production runs, counts the
 * trigger's row too, so it is 2 there; bun:sqlite counts it or not by Bun version (1.4.3 does, 1.4.5 does not), so
 * there it is only above 0. Why the code reads a gate as won on any change (`gateWon`, ADR 0177 decision 4).
 */
function expectMirroredWin(e: Engine, changes: number): void {
  if (e.name === "Miniflare D1") expect(changes).toBe(2);
  else expect(changes).toBeGreaterThan(0);
}

/** An engine with 0197 applied, refusing loudly. */
async function migrated(e: Engine): Promise<Engine> {
  expect(await e.migrate()).toBeNull();
  return e;
}

// --- Fixtures ----------------------------------------------------------------------------------------------------

const JOB = (n: number) => `job_${n.toString(16).padStart(24, "0")}`;
const WRITE = (c: string) => c.repeat(32);
const SHA = (c: string) => c.repeat(64);
const LINK = JSON.stringify({
  recipe_version: "1.0.0-b5",
  processing_status: "completed",
  location: "desc-nemarfloor_signalJourney.json",
  sha256: SHA("4"),
  sj_version: "0.1.0",
});
const DECLARED = JSON.stringify(["import", "preprocess", "quality", "stored"]);
const ENTRY = JSON.stringify({ recipe_version: "1.0.0-b5", counts: { total: 4 } });
/** A fixed time, so a trigger that wrote `updated_at` would be seen. */
const UPDATED = "2026-12-01 00:00:00";

/** A stamp as production holds it; `updated_at` fixed. Returns its id. */
async function stamp(e: Engine, over: Row): Promise<number> {
  const row: Row = {
    version: "v1.0.0",
    recipe: "nemar-floor",
    recipe_version: "1.0.0-b5",
    engine: "eegprep@0.5.0",
    attempt: 1,
    state: "succeeded",
    input: "bids",
    updated_at: UPDATED,
    ...over,
  };
  const names = Object.keys(row);
  const error = await e.run(
    `INSERT INTO compute_pipeline_stamps (${names.join(", ")}) VALUES (${names.map((_, i) => `?${i + 1}`).join(", ")})`,
    ...names.map((n) => row[n]),
  );
  expect(error).toBeNull();
  const [{ id }] = await e.all<{ id: number }>("SELECT MAX(id) AS id FROM compute_pipeline_stamps");
  return id;
}

/** A pipeline job in a state, run on the supercomputer (the gate's simplest executor). */
async function job(e: Engine, id: string, state = "running"): Promise<void> {
  expect(
    await e.run(
      `INSERT INTO compute_jobs (id, account_id, source, kind, app_id, app_version, spec_digest, partition, pool,
         nodes, cores_per_node, minutes, state, held_milli)
       VALUES (?1, 1, 'pipeline', 'batch', 'nemar-launch', '1.0.0', ?2, 'shared', 'cpu', 1, 4, 60, ?3, 0)`,
      id,
      SHA(id.slice(-1)),
      state,
    ),
  ).toBeNull();
}

async function merged(e: Engine, id: number): Promise<Row> {
  const [row] = await e.all(
    `SELECT ${MERGED.join(", ")}, updated_at FROM compute_pipeline_stamps WHERE id = ?1`,
    id,
  );
  return row;
}

const runRowOf = async (e: Engine, id: number) =>
  (await e.all("SELECT * FROM compute_pipeline_progress_runs WHERE stamp_id = ?1", id))[0] ?? null;
const qualityRowOf = async (e: Engine, id: number) =>
  (await e.all("SELECT * FROM compute_quality_documents WHERE stamp_id = ?1", id))[0] ?? null;
const skipRowOf = async (e: Engine, id: number) =>
  (await e.all("SELECT * FROM compute_derivative_skips WHERE stamp_id = ?1", id))[0] ?? null;

/** The stamp's run columns and the old run row hold the same values. */
async function expectRunEqual(e: Engine, id: number): Promise<void> {
  const s = await merged(e, id);
  const r = await runRowOf(e, id);
  expect(r).not.toBeNull();
  for (const c of [
    "checkpoint",
    "write_id",
    "reported_at",
    "reports",
    "reconciled_at",
    "outcome",
    "disagreement",
    "declared",
    "link",
  ]) {
    expect([c, s[c]]).toEqual([c, (r as Row)[c]]);
  }
}

// --- The backfill ------------------------------------------------------------------------------------------------

describe("migration 0197 over rows that exist", () => {
  onEveryEngine(
    "every stamp carries its rows' values, a stamp with none carries nulls, and nothing else moves",
    async (e) => {
      // A reconciled run with its summary and a duplicate skip held by another stamp.
      const holder = await stamp(e, { dataset_id: "nm000104", job_id: JOB(1) });
      const a = await stamp(e, {
        dataset_id: "nm000104",
        version: "v1.0.1",
        job_id: JOB(2),
        rerun_of: 0,
      });
      expect(
        await e.run(
          `INSERT INTO compute_pipeline_progress_runs (stamp_id, job_id, checkpoint, write_id, reported_at, reports,
             reconciled_at, outcome, disagreement, recipe_version, declared, link, created_at)
           VALUES (?1, ?2, 'quality', ?3, '2026-12-01 01:00:00', 7, '2026-12-01 02:00:00', 'reconciled', 1,
             '1.0.0-b5', ?4, ?5, '2026-12-01 00:30:00')`,
          a,
          JOB(2),
          WRITE("a"),
          DECLARED,
          LINK,
        ),
      ).toBeNull();
      expect(
        await e.run(
          `INSERT INTO compute_quality_documents (stamp_id, dataset_id, recipe, entry, record_sha256, written_at)
           VALUES (?1, 'nm000104', 'nemar-floor', ?2, ?3, '2026-12-01 02:00:00')`,
          a,
          ENTRY,
          SHA("b"),
        ),
      ).toBeNull();
      expect(
        await e.run(
          "INSERT INTO compute_derivative_skips (stamp_id, word, decided_at, held_by) VALUES (?1, 'duplicate_key', '2026-12-01 03:00:00', ?2)",
          a,
          holder,
        ),
      ).toBeNull();
      // A run still reporting: no outcome, no summary, no skip.
      const live = await stamp(e, {
        dataset_id: "nm000105",
        state: "dispatched",
        job_id: JOB(3),
      });
      expect(
        await e.run(
          `INSERT INTO compute_pipeline_progress_runs (stamp_id, job_id, checkpoint, write_id, reported_at, reports)
           VALUES (?1, ?2, 'import', ?3, '2026-12-01 04:00:00', 3)`,
          live,
          JOB(3),
          WRITE("c"),
        ),
      ).toBeNull();
      // Its hold: a failed tuple_mismatch stamp sharing the job, which no table has a row for.
      const hold = await stamp(e, {
        dataset_id: "nm000105",
        version: "v1.0.1",
        state: "failed",
        refusal_code: "tuple_mismatch",
        job_id: JOB(3),
      });
      // A run reconciled without reports, and a stamp only skipped as unkeyable.
      const missing = await stamp(e, {
        dataset_id: "nm000106",
        state: "failed",
        refusal_code: "runtime_error",
        job_id: JOB(4),
      });
      expect(
        await e.run(
          `INSERT INTO compute_pipeline_progress_runs (stamp_id, job_id, write_id, reconciled_at, outcome, recipe_version)
           VALUES (?1, ?2, ?3, '2026-12-01 05:00:00', 'table_missing', '1.0.0-b5')`,
          missing,
          JOB(4),
          WRITE("d"),
        ),
      ).toBeNull();
      const unkeyable = await stamp(e, { dataset_id: "nm000107", job_id: JOB(5) });
      expect(
        await e.run(
          "INSERT INTO compute_derivative_skips (stamp_id, word, decided_at) VALUES (?1, 'input_digest_missing', '2026-12-01 06:00:00')",
          unkeyable,
        ),
      ).toBeNull();
      // A refusal with no job, and a skip left behind by a deleted dataset's stamp (the leak).
      const refused = await stamp(e, {
        dataset_id: "nm000108",
        state: "refused",
        refusal_code: "suspended",
      });
      const orphan = refused + 100;
      expect(
        await e.run(
          "INSERT INTO compute_derivative_skips (stamp_id, word) VALUES (?1, 'derivative_unkeyable')",
          orphan,
        ),
      ).toBeNull();
      // The fixture is in production's shape: no copied column disagrees with its stamp.
      expect(
        await e.all(
          `SELECT r.stamp_id FROM compute_pipeline_progress_runs r JOIN compute_pipeline_stamps s ON s.id = r.stamp_id
            WHERE r.job_id IS NOT s.job_id OR (r.recipe_version IS NOT NULL AND r.recipe_version IS NOT s.recipe_version)
           UNION ALL
           SELECT q.stamp_id FROM compute_quality_documents q JOIN compute_pipeline_stamps s ON s.id = q.stamp_id
            WHERE q.dataset_id IS NOT s.dataset_id OR q.recipe IS NOT s.recipe`,
        ),
      ).toEqual([]);
      const before = await e.all("SELECT * FROM compute_pipeline_stamps ORDER BY id");

      expect(await e.migrate()).toBeNull();

      expect(await merged(e, a)).toEqual({
        checkpoint: "quality",
        write_id: WRITE("a"),
        reported_at: "2026-12-01 01:00:00",
        reports: 7,
        reconciled_at: "2026-12-01 02:00:00",
        outcome: "reconciled",
        disagreement: 1,
        declared: DECLARED,
        link: LINK,
        quality_record_sha256: SHA("b"),
        derivative_skip: "duplicate_key",
        derivative_skip_at: "2026-12-01 03:00:00",
        derivative_held_by: holder,
        quality_entry: ENTRY,
        updated_at: UPDATED,
      });
      expect(await merged(e, live)).toMatchObject({
        checkpoint: "import",
        write_id: WRITE("c"),
        reported_at: "2026-12-01 04:00:00",
        reports: 3,
        reconciled_at: null,
        outcome: null,
        disagreement: 0,
        quality_entry: null,
        derivative_skip: null,
      });
      expect(await merged(e, missing)).toMatchObject({
        reports: 0,
        disagreement: 0,
        reconciled_at: "2026-12-01 05:00:00",
        outcome: "table_missing",
        reported_at: null,
      });
      expect(await merged(e, unkeyable)).toMatchObject({
        reports: null,
        derivative_skip: "input_digest_missing",
        derivative_skip_at: "2026-12-01 06:00:00",
        derivative_held_by: null,
      });
      const empty = Object.fromEntries([...MERGED.map((c) => [c, null]), ["updated_at", UPDATED]]);
      for (const id of [holder, hold, refused]) expect(await merged(e, id)).toEqual(empty);
      // No column the stamp had moves.
      const after = await e.all("SELECT * FROM compute_pipeline_stamps ORDER BY id");
      expect(
        after.map((r) => Object.fromEntries(Object.keys(before[0]).map((k) => [k, r[k]]))),
      ).toEqual(before);
      // The orphan skip stays in its table and reaches no stamp; the old rows are untouched.
      expect(await skipRowOf(e, orphan)).toMatchObject({ word: "derivative_unkeyable" });
      expect(
        await e.all(
          "SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE derivative_skip = 'derivative_unkeyable'",
        ),
      ).toEqual([{ n: 0 }]);
      expect(await e.all("SELECT COUNT(*) AS n FROM compute_pipeline_progress_runs")).toEqual([
        { n: 3 },
      ]);
      // The summary is the stamp's last column.
      const cols = await e.all<{ name: string }>(
        "SELECT name FROM pragma_table_info('compute_pipeline_stamps') ORDER BY cid",
      );
      expect(cols.slice(-MERGED.length).map((c) => c.name)).toEqual([...MERGED]);
      expect(cols[cols.length - 1].name).toBe("quality_entry");
    },
  );
});

// --- The checks --------------------------------------------------------------------------------------------------

describe("each new column refuses what the column it replaces refused", () => {
  onEveryEngine("every CHECK refuses its bad value by name and takes its good one", async (pre) => {
    const e = await migrated(pre);
    const id = await stamp(e, { dataset_id: "nm000104", job_id: JOB(1) });
    const set = (sets: string, ...binds: unknown[]) =>
      e.run(
        `UPDATE compute_pipeline_stamps SET ${sets} WHERE id = ?${binds.length + 1}`,
        ...binds,
        id,
      );
    const bad: [string, string, unknown[]][] = [
      ["compute_pipeline_stamps_checkpoint", "checkpoint = ?1", ["Import"]],
      ["compute_pipeline_stamps_write", "write_id = ?1", ["g".repeat(32)]],
      ["compute_pipeline_stamps_reported", "reported_at = ?1", ["2026-12-01"]],
      ["compute_pipeline_stamps_reports", "reports = ?1, disagreement = 0", [-1]],
      ["compute_pipeline_stamps_reconciled", "reconciled_at = ?1, outcome = 'reconciled'", ["x"]],
      [
        "compute_pipeline_stamps_outcome",
        "reconciled_at = datetime('now'), outcome = ?1",
        ["done"],
      ],
      ["compute_pipeline_stamps_outcome", "outcome = ?1", ["reconciled"]],
      ["compute_pipeline_stamps_disagreement", "reports = 1, disagreement = ?1", [2]],
      ["compute_pipeline_stamps_disagreement", "reports = ?1", [1]],
      ["compute_pipeline_stamps_declared", "declared = ?1", ["import"]],
      ["compute_pipeline_stamps_link", "link = ?1", ["[1]"]],
      [
        "compute_pipeline_stamps_quality_record",
        "quality_record_sha256 = ?1, quality_entry = '{}'",
        ["x"],
      ],
      ["compute_pipeline_stamps_quality_entry", "quality_entry = ?1", ["{}"]],
      [
        "compute_pipeline_stamps_quality_entry",
        "quality_entry = ?1, quality_record_sha256 = ?2",
        ["[]", SHA("a")],
      ],
      [
        "compute_pipeline_stamps_derivative_skip",
        "derivative_skip = ?1, derivative_skip_at = datetime('now')",
        ["Bad word"],
      ],
      ["compute_pipeline_stamps_derivative_skip_at", "derivative_skip = ?1", ["key_invalid"]],
      [
        "compute_pipeline_stamps_derivative_held_by",
        "derivative_skip = 'key_invalid', derivative_skip_at = datetime('now'), derivative_held_by = ?1",
        [1],
      ],
      ["compute_pipeline_stamps_derivative_held_by", "derivative_held_by = ?1", [1]],
    ];
    for (const [name, sets, binds] of bad) {
      expect([name, sets, await set(sets, ...binds)]).toEqual([
        name,
        sets,
        expect.stringContaining(name),
      ]);
    }
    expect(
      await set(
        `checkpoint = 'import', write_id = ?1, reported_at = datetime('now'), reports = 2, disagreement = 0,
         reconciled_at = datetime('now'), outcome = 'reconciled', declared = ?2, link = ?3,
         quality_entry = ?4, quality_record_sha256 = ?5,
         derivative_skip = 'duplicate_key', derivative_skip_at = datetime('now'), derivative_held_by = ?6`,
        WRITE("a"),
        DECLARED,
        LINK,
        ENTRY,
        SHA("a"),
        id,
      ),
    ).toBeNull();
  });
});

// --- The deploy window -------------------------------------------------------------------------------------------

describe("the deploy window: the old Worker and the new one side by side", () => {
  onEveryEngine(
    "an old Worker's report, reconciliation, summary and claim reach the stamp, without moving updated_at",
    async (pre) => {
      const e = await migrated(pre);
      await job(e, JOB(1));
      const id = await stamp(e, { dataset_id: "nm000104", state: "dispatched", job_id: JOB(1) });
      // A report: the run row is made and the stamp takes it in the same statement. D1 counts the stamp the
      // trigger writes, so the old Worker, which reads its gate as won only on exactly 1, reads this won report as
      // refused (`too_soon`); nothing it stored is lost (ADR 0177 decision 4).
      expectMirroredWin(e, await e.changes(OLD_GATE_TAPIS, id, JOB(1), "import", WRITE("a")));
      await expectRunEqual(e, id);
      expect(await merged(e, id)).toMatchObject({
        reports: 1,
        write_id: WRITE("a"),
        updated_at: UPDATED,
      });
      // Its later statement writes under the write id, which the stamp now names too.
      expect(
        await e.changes(OLD_PROGRESS_ROW, id, "import", 1, 0, 0, 4, "[]", WRITE("a")),
      ).toBeGreaterThan(0);
      // Too soon for the new Worker: the floor is read from the stamp, which the old report set.
      expect(await e.changes(progressGateSql("tapis"), id, JOB(1), "preprocess", WRITE("b"))).toBe(
        0,
      );
      await e.run(
        "UPDATE compute_pipeline_progress_runs SET reported_at = datetime('now', '-60 seconds') WHERE stamp_id = ?1",
        id,
      );
      expect((await merged(e, id)).reported_at).toEqual((await runRowOf(e, id))?.reported_at);
      // The run ends and the old Worker reconciles it, with its summary.
      await e.run("UPDATE compute_jobs SET state = 'finished' WHERE id = ?1", JOB(1));
      await e.run("UPDATE compute_pipeline_stamps SET state = 'succeeded' WHERE id = ?1", id);
      await e.run("UPDATE compute_pipeline_stamps SET updated_at = ?1 WHERE id = ?2", UPDATED, id);
      // The same count: the old Worker undercounts this reconciliation as lost (ADR 0177 decision 4).
      expectMirroredWin(
        e,
        await e.changes(
          OLD_RECONCILE_GATE,
          id,
          JOB(1),
          WRITE("c"),
          "reconciled",
          0,
          "1.0.0-b5",
          DECLARED,
          LINK,
        ),
      );
      expect(
        await e.changes(OLD_QUALITY, id, "nm000104", "nemar-floor", ENTRY, SHA("d"), WRITE("c")),
      ).toBeGreaterThan(0);
      await expectRunEqual(e, id);
      expect(await merged(e, id)).toMatchObject({
        reports: 1,
        outcome: "reconciled",
        declared: DECLARED,
        link: LINK,
        quality_entry: ENTRY,
        quality_record_sha256: SHA("d"),
        updated_at: UPDATED,
      });
      // The new Worker sees it reconciled: its gate refuses a report and a second reconciliation.
      expect(
        await e.changes(
          RECONCILE_GATE_SQL,
          id,
          JOB(1),
          WRITE("e"),
          "reconciled",
          0,
          DECLARED,
          LINK,
        ),
      ).toBe(0);
      // A pending stored row claimed by the old Worker moves the stamp's write id, so the new resolve reads it.
      await e.run(
        "INSERT INTO compute_pipeline_progress (stamp_id, checkpoint, passed, failed, skipped, total, reported_at) VALUES (?1, 'stored', 0, 0, 4, 4, datetime('now'))",
        id,
      );
      expect(await e.changes(OLD_STORED_CLAIM, id, WRITE("f"))).toBeGreaterThan(0);
      expect((await merged(e, id)).write_id).toBe(WRITE("f"));
      expect((await merged(e, id)).updated_at).toBe(UPDATED);
    },
  );

  onEveryEngine(
    "a new Worker's report, reconciliation, summary and claim reach the old tables, so the old Worker's guards hold",
    async (pre) => {
      const e = await migrated(pre);
      await job(e, JOB(1));
      const id = await stamp(e, { dataset_id: "nm000104", state: "dispatched", job_id: JOB(1) });
      // D1 counts the run row the trigger writes as well as the stamp (bun:sqlite does by Bun version), which is
      // why the code reads a gate as won on any change (`gateWon`), never on exactly 1.
      expectMirroredWin(
        e,
        await e.changes(progressGateSql("tapis"), id, JOB(1), "import", WRITE("a")),
      );
      expect(await runRowOf(e, id)).toMatchObject({
        job_id: JOB(1),
        checkpoint: "import",
        write_id: WRITE("a"),
        reports: 1,
        disagreement: 0,
        recipe_version: null,
      });
      await expectRunEqual(e, id);
      // The old Worker, a second later, is refused by the floor the new report set.
      expect(await e.changes(OLD_GATE_TAPIS, id, JOB(1), "preprocess", WRITE("b"))).toBe(0);
      // A stale write id writes nothing on either side; the winner's does.
      expect(await e.changes(OLD_PROGRESS_ROW, id, "import", 1, 0, 0, 4, "[]", WRITE("b"))).toBe(0);
      expect(await e.changes(PROGRESS_ROW_SQL, id, "import", 1, 0, 0, 4, "[]", WRITE("b"))).toBe(0);
      expect(
        await e.changes(OLD_PROGRESS_ROW, id, "import", 1, 0, 0, 4, "[]", WRITE("a")),
      ).toBeGreaterThan(0);
      // The new Worker reconciles; the old one finds the run reconciled.
      await e.run("UPDATE compute_jobs SET state = 'finished' WHERE id = ?1", JOB(1));
      await e.run(
        "UPDATE compute_pipeline_stamps SET state = 'succeeded', updated_at = ?1 WHERE id = ?2",
        UPDATED,
        id,
      );
      expect(
        await e.changes(
          RECONCILE_GATE_SQL,
          id,
          JOB(1),
          WRITE("c"),
          "reconciled",
          1,
          DECLARED,
          LINK,
        ),
      ).toBeGreaterThan(0);
      expect(
        await e.changes(QUALITY_DOCUMENT_SQL, id, ENTRY, SHA("d"), WRITE("c")),
      ).toBeGreaterThan(0);
      expect(await runRowOf(e, id)).toMatchObject({
        outcome: "reconciled",
        disagreement: 1,
        recipe_version: "1.0.0-b5",
        declared: DECLARED,
        link: LINK,
        write_id: WRITE("c"),
      });
      await expectRunEqual(e, id);
      expect(await qualityRowOf(e, id)).toMatchObject({
        dataset_id: "nm000104",
        recipe: "nemar-floor",
        entry: ENTRY,
        record_sha256: SHA("d"),
      });
      expect(
        await e.changes(
          OLD_RECONCILE_GATE,
          id,
          JOB(1),
          WRITE("e"),
          "reconciled",
          0,
          "1.0.0-b5",
          DECLARED,
          null,
        ),
      ).toBe(0);
      // A summary is written once, whichever Worker comes second.
      expect(
        await e.changes(OLD_QUALITY, id, "nm000104", "nemar-floor", "{}", SHA("e"), WRITE("c")),
      ).toBe(0);
      expect(await e.changes(QUALITY_DOCUMENT_SQL, id, "{}", SHA("e"), WRITE("c"))).toBe(0);
      expect((await merged(e, id)).quality_entry).toBe(ENTRY);
      // The new claim of a pending stored row reaches the old run row.
      await e.run(
        "INSERT INTO compute_pipeline_progress (stamp_id, checkpoint, passed, failed, skipped, total, reported_at) VALUES (?1, 'stored', 0, 0, 4, 4, datetime('now'))",
        id,
      );
      expect(await e.changes(STORED_CLAIM_SQL, id, WRITE("f"))).toBeGreaterThan(0);
      expect((await runRowOf(e, id))?.write_id).toBe(WRITE("f"));
      expect((await merged(e, id)).updated_at).toBe(UPDATED);
    },
  );

  onEveryEngine(
    "the new Worker's report is accepted, although D1 counts the run row its trigger writes (MUTATION: read a gate as won only on exactly 1)",
    async (pre) => {
      const e = await migrated(pre);
      await job(e, JOB(1));
      const recipe = fixtureRecipe("nemar-floor");
      if (!recipe) throw new Error("no nemar-floor in the registry");
      const id = await stamp(e, {
        dataset_id: "nm000104",
        state: "dispatched",
        job_id: JOB(1),
        recipe_version: recipe.version,
      });
      const lookup = await stampForJob({ DB: e.d1 }, JOB(1));
      if (!lookup.ok) throw new Error(lookup.reason);
      const counts = Object.fromEntries(
        lookup.stamp.checkpoints.map((c) => [
          c.checkpoint,
          { passed: 0, failed: 0, skipped: 0, total: 2 },
        ]),
      );
      const report = () =>
        recordProgress(e.d1, {
          jobId: JOB(1),
          stamp: lookup.stamp,
          reporter: { executor: "tapis" },
          progress: {
            format: PROGRESS_FORMAT,
            checkpoint: lookup.stamp.checkpoints[0].checkpoint,
            counts,
            failures: [],
          },
        });
      expect(await report()).toBe("accepted");
      expect(await report()).toBe("too_soon");
      await expectRunEqual(e, id);
      expect(await merged(e, id)).toMatchObject({ reports: 1, updated_at: UPDATED });
    },
  );

  onEveryEngine(
    "a skip is decided once and repointed on both sides, whichever Worker writes it",
    async (pre) => {
      const e = await migrated(pre);
      const holder = await stamp(e, { dataset_id: "nm000104", job_id: JOB(1) });
      const restored = await stamp(e, {
        dataset_id: "nm000104",
        version: "v1.0.1",
        job_id: JOB(2),
      });
      const byOld = await stamp(e, { dataset_id: "nm000104", version: "v1.0.2", job_id: JOB(3) });
      const byNew = await stamp(e, { dataset_id: "nm000104", version: "v1.0.3", job_id: JOB(4) });
      // The old Worker's skip reaches the stamp; the new Worker cannot decide it again.
      expect(await e.changes(OLD_SKIP, byOld, "duplicate_key", holder)).toBeGreaterThan(0);
      expect(await merged(e, byOld)).toMatchObject({
        derivative_skip: "duplicate_key",
        derivative_held_by: holder,
        updated_at: UPDATED,
      });
      expect(await e.changes(SKIP_STAMP_SQL, byOld, "key_invalid", null)).toBe(0);
      // The new Worker's skip reaches the old table; the old Worker cannot decide it again.
      expect(await e.changes(SKIP_STAMP_SQL, byNew, "duplicate_key", holder)).toBeGreaterThan(0);
      expect(await skipRowOf(e, byNew)).toMatchObject({ word: "duplicate_key", held_by: holder });
      expect((await skipRowOf(e, byNew))?.decided_at).toBe(
        (await merged(e, byNew)).derivative_skip_at,
      );
      expect(await e.changes(OLD_SKIP, byNew, "key_invalid", null)).toBe(0);
      expect((await merged(e, byNew)).derivative_skip).toBe("duplicate_key");
      // A restore moves the key to another stamp: either Worker's repoint moves both sides.
      expect(
        await e.run(
          `INSERT INTO compute_derivatives (key, dataset_id, version, recipe, recipe_version, engine, input, profile,
             input_digest, image_digest, job_id, stamp_id, object_count, bytes)
           VALUES (?1, 'nm000104', 'v1.0.1', 'nemar-floor', '1.0.0-b5', 'eegprep@0.5.0', 'bids', 'archive', ?2, ?3,
             ?4, ?5, 1, 1)`,
          SHA("e"),
          `git:${"a".repeat(40)}`,
          `sha256:${SHA("b")}`,
          JOB(2),
          restored,
        ),
      ).toBeNull();
      expect(await e.changes(OLD_REPOINT, SHA("e"), restored, holder)).toBeGreaterThan(0);
      expect((await merged(e, byOld)).derivative_held_by).toBe(restored);
      expect((await merged(e, byNew)).derivative_held_by).toBe(restored);
      for (const id of [byOld, byNew]) {
        expect([id, (await skipRowOf(e, id))?.held_by]).toEqual([id, restored]);
      }
      // The new repoint only follows a key its new stamp holds, and moves the old rows too.
      expect(await e.changes(RESTORE_REPOINT_SQL, SHA("e"), holder, restored)).toBe(0);
      expect(
        await e.run(
          `INSERT INTO compute_derivatives (key, dataset_id, version, recipe, recipe_version, engine, input, profile,
             input_digest, image_digest, job_id, stamp_id, object_count, bytes)
           VALUES (?1, 'nm000104', 'v1.0.0', 'nemar-floor', '1.0.0-b5', 'eegprep@0.5.0', 'bids', 'archive', ?2, ?3,
             ?4, ?5, 1, 1)`,
          SHA("f"),
          `git:${"a".repeat(40)}`,
          `sha256:${SHA("b")}`,
          JOB(1),
          holder,
        ),
      ).toBeNull();
      expect(await e.changes(RESTORE_REPOINT_SQL, SHA("f"), holder, restored)).toBeGreaterThan(0);
      for (const id of [byOld, byNew]) {
        expect([id, (await skipRowOf(e, id))?.held_by]).toEqual([id, holder]);
        expect([id, (await merged(e, id)).derivative_held_by]).toEqual([id, holder]);
        expect((await merged(e, id)).updated_at).toBe(UPDATED);
      }
      // A skip row deleted by hand (an owner re-deciding) clears the stamp.
      await e.run("DELETE FROM compute_derivative_skips WHERE stamp_id = ?1", byOld);
      expect(await merged(e, byOld)).toMatchObject({
        derivative_skip: null,
        derivative_skip_at: null,
        derivative_held_by: null,
      });
    },
  );

  onEveryEngine(
    "a hold stamp keeps its columns empty while its job's run reports and reconciles",
    async (pre) => {
      const e = await migrated(pre);
      await job(e, JOB(1));
      const run = await stamp(e, { dataset_id: "nm000104", state: "dispatched", job_id: JOB(1) });
      const hold = await stamp(e, {
        dataset_id: "nm000104",
        version: "v1.0.1",
        state: "failed",
        refusal_code: "tuple_mismatch",
        job_id: JOB(1),
      });
      expect(
        await e.changes(progressGateSql("tapis"), run, JOB(1), "import", WRITE("a")),
      ).toBeGreaterThan(0);
      // The gate names the dispatched stamp: the hold, which shares the job, is refused.
      expect(await e.changes(progressGateSql("tapis"), hold, JOB(1), "import", WRITE("b"))).toBe(0);
      expect(await e.changes(OLD_GATE_TAPIS, hold, JOB(1), "import", WRITE("b"))).toBe(0);
      await e.run("UPDATE compute_pipeline_stamps SET state = 'succeeded' WHERE id = ?1", run);
      expect(
        await e.changes(
          RECONCILE_GATE_SQL,
          run,
          JOB(1),
          WRITE("c"),
          "reconciled",
          0,
          DECLARED,
          LINK,
        ),
      ).toBeGreaterThan(0);
      expect(await merged(e, hold)).toEqual(
        Object.fromEntries([...MERGED.map((c) => [c, null]), ["updated_at", UPDATED]]),
      );
      expect(await runRowOf(e, hold)).toBeNull();
    },
  );

  onEveryEngine(
    "a stamp's deletion, by the new Worker or the old, takes its rows of the three tables with it",
    async (pre) => {
      const e = await migrated(pre);
      for (const [dataset, n] of [
        ["nm000104", 1],
        ["nm000105", 2],
        ["nm000106", 3],
      ] as const) {
        const id = await stamp(e, { dataset_id: dataset, job_id: JOB(n) });
        expect(
          await e.changes(
            `UPDATE compute_pipeline_stamps SET reports = 0, disagreement = 0, reconciled_at = datetime('now'),
               outcome = 'reconciled', quality_entry = ?1, quality_record_sha256 = ?2,
               derivative_skip = 'key_invalid', derivative_skip_at = datetime('now') WHERE id = ?3`,
            ENTRY,
            SHA("a"),
            id,
          ),
        ).toBeGreaterThan(0);
        expect(await runRowOf(e, id)).not.toBeNull();
        expect(await qualityRowOf(e, id)).not.toBeNull();
        expect(await skipRowOf(e, id)).not.toBeNull();
      }
      const count = async () =>
        (
          await e.all<{ n: number }>(
            `SELECT (SELECT COUNT(*) FROM compute_pipeline_progress_runs) + (SELECT COUNT(*) FROM compute_quality_documents)
               + (SELECT COUNT(*) FROM compute_derivative_skips) AS n`,
          )
        )[0].n;
      expect(await count()).toBe(9);
      // The new deletion deletes the stamps only.
      expect(
        await e.changes("DELETE FROM compute_pipeline_stamps WHERE dataset_id = ?1", "nm000104"),
      ).toBeGreaterThan(0);
      expect(await count()).toBe(6);
      // The old deletion's three statements, the skip it never deleted included.
      for (const sql of OLD_DELETION) expect(await e.run(sql, "nm000105")).toBeNull();
      expect(await count()).toBe(3);
      expect(
        await e.all(
          "SELECT COUNT(*) AS n FROM compute_derivative_skips k JOIN compute_pipeline_stamps s ON s.id = k.stamp_id WHERE s.dataset_id = 'nm000106'",
        ),
      ).toEqual([{ n: 1 }]);
    },
  );
});
