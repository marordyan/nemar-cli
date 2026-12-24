/**
 * #774: /webhooks/zarr-ready persists per-dataset conversion-failure state
 * for the observability dashboard. Since #1189 the `zarr_data_failures`
 * column carries a bounded summary (entry count + a pointer to the Zarr
 * index's `failures` list), never the per-entry detail -- the inlined array
 * is what made the D1 backup unrestorable (#1188).
 *
 * Two parts, no mocks:
 *  - zarrFailureColumns(): the pure derivation of the failure columns from the
 *    callback body (clean / partial / total-failure / garbage inputs).
 *  - migration 0046 + the exact UPDATE SQL the handler runs, against a real
 *    bun:sqlite datasets table: a partial 'ready' and a total 'failed' both
 *    record the detail; a clean 'ready' clears zarr_failed_at.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { zarrFailureColumns } from "../backend/src/routes/callbacks/zarr-ready";
import { freshDb } from "../backend/test/helpers/d1";

describe("zarrFailureColumns (#774)", () => {
  test("clean run: no errors -> cleared, hadErrors false", () => {
    const f = zarrFailureColumns({ errors: 0, data_failures: [] });
    expect(f).toEqual({
      errors: 0,
      failureCount: 0,
      deterministic: 0,
      dataFailuresJson: null,
      hadErrors: false,
    });
  });

  test("partial run: typed data failures -> bounded summary + counts, not yet terminal", () => {
    // #1189: the column stores a count and a pointer to the Zarr index's
    // `failures` list, never the entries themselves (the inlined array is
    // what made the D1 backup unrestorable, #1188).
    const df = [{ path: "sub-01_meg.fif", code: "maxshield", reason: "needs MaxFilter" }];
    const f = zarrFailureColumns({
      errors: 3,
      failure_count: 1,
      deterministic: false,
      data_failures: df,
    });
    expect(f.errors).toBe(3);
    expect(f.failureCount).toBe(1);
    expect(f.deterministic).toBe(0);
    expect(JSON.parse(f.dataFailuresJson as string)).toEqual({
      count: 1,
      detail_ref: "zarr/index.json",
      codes: { maxshield: 1 },
    });
    expect(f.hadErrors).toBe(true);
  });

  test("total deterministic failure -> deterministic=1", () => {
    const df = [
      { path: "a.fif", code: "maxshield" },
      { path: "b.fif", code: "maxshield" },
    ];
    const f = zarrFailureColumns({ errors: 2, deterministic: true, data_failures: df });
    expect(f.deterministic).toBe(1);
    // failure_count defaults to data_failures length when omitted.
    expect(f.failureCount).toBe(2);
    expect(f.hadErrors).toBe(true);
  });

  test("garbage / missing fields default safely (always-200 contract)", () => {
    expect(zarrFailureColumns({})).toEqual({
      errors: 0,
      failureCount: 0,
      deterministic: 0,
      dataFailuresJson: null,
      hadErrors: false,
    });
    const f = zarrFailureColumns({
      errors: Number.NaN,
      failure_count: -5,
      // @ts-expect-error deliberately wrong shape
      data_failures: "nope",
      // @ts-expect-error deliberately wrong shape
      deterministic: "true",
    });
    expect(f.errors).toBe(0);
    expect(f.failureCount).toBe(0);
    expect(f.deterministic).toBe(0); // only boolean true counts
    expect(f.dataFailuresJson).toBeNull();
  });

  test("failure_count is clamped to total errors (data failures are a subset)", () => {
    // Converter bug / missing failure_count must not render "3 data of 1 error".
    expect(zarrFailureColumns({ errors: 1, failure_count: 3 }).failureCount).toBe(1);
    expect(
      zarrFailureColumns({ errors: 1, data_failures: [{ code: "a" }, { code: "b" }] }).failureCount,
    ).toBe(1);
  });

  test("a coverage body's failure_count is the index's, unclamped by this run's errors (#1666)", () => {
    // A body that carries `pending_count` describes the published index, whose
    // failures can be carried from earlier runs; `errors` counts only this run's.
    for (let errors = 0; errors <= 3; errors++) {
      for (let failureCount = 0; failureCount <= 3; failureCount++) {
        const entries = Array.from({ length: failureCount }, (_, i) => ({
          path: `sub-0${i}/eeg/sub-0${i}_task-rest_eeg.edf`,
          code: "corrupt_or_truncated",
        }));
        const label = JSON.stringify({ errors, failureCount });
        const coverage = zarrFailureColumns({
          errors,
          failure_count: failureCount,
          data_failures: entries,
          pending_count: 1,
          discovered_count: 2 + failureCount,
        });
        expect(coverage.failureCount, label).toBe(failureCount);
        expect(coverage.hadErrors, label).toBe(errors > 0 || failureCount > 0);
        expect(JSON.parse(coverage.dataFailuresJson as string).count, label).toBe(failureCount);
        // Without coverage counts the clamp to this run's errors still holds.
        const legacy = zarrFailureColumns({
          errors,
          failure_count: failureCount,
          data_failures: entries,
        });
        expect(legacy.failureCount, label).toBe(Math.min(failureCount, errors));
        expect(legacy.hadErrors, label).toBe(errors > 0);
      }
    }
  });

  test("stored payload size is independent of the entries (counts + pointer only)", () => {
    // Successor to the old per-entry sanitize/length-cap test: since #1189
    // nothing from an entry is stored but its code, counted (#1805), so a huge
    // or malformed item cannot bloat the row: a long code is cut to 64
    // characters and every other field is dropped.
    const f = zarrFailureColumns({
      errors: 3,
      data_failures: [
        { path: "p", code: "c", reason: "r", junk: { huge: "x".repeat(99999) } },
        "not-an-object",
        { code: "x".repeat(200) },
      ],
    });
    const cutCode = `${"x".repeat(63)}…`;
    expect(JSON.parse(f.dataFailuresJson as string)).toEqual({
      count: 3,
      detail_ref: "zarr/index.json",
      codes: { c: 1, [cutCode]: 1 },
    });
    expect((f.dataFailuresJson as string).length).toBeLessThan(150);
    expect(f.dataFailuresJson).not.toContain("x".repeat(64));
    expect(f.dataFailuresJson).not.toContain("huge");
  });
});

describe("migration 0046", () => {
  const migrations = join(import.meta.dir, "..", "backend/src/db/migrations");
  const migration = "0046_dataset_zarr_failures.sql";
  const earlierMigrations = readdirSync(migrations)
    .filter((file) => file.endsWith(".sql") && file < migration)
    .sort();
  const migrationSql = readFileSync(join(migrations, migration), "utf8");

  test("migration adds the 5 failure columns + the index", () => {
    const db = freshDb(earlierMigrations);
    db.run(
      "INSERT INTO datasets (dataset_id, name, owner_user_id) VALUES ('on007523', 'Zarr fixture', 1)",
    );
    db.exec(migrationSql);
    const cols = (db.query("PRAGMA table_info(datasets)").all() as { name: string }[]).map(
      (r) => r.name,
    );
    for (const c of [
      "zarr_errors",
      "zarr_failure_count",
      "zarr_deterministic",
      "zarr_data_failures",
      "zarr_failed_at",
    ]) {
      expect(cols).toContain(c);
    }
    const idx = db
      .query(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_datasets_zarr_failed_at'",
      )
      .get();
    expect(idx).toBeTruthy();
    db.close();
  });
});

describe("zarr-ready handler SQL", () => {
  let db: Database;

  beforeEach(() => {
    db = freshDb();
    db.run(
      "INSERT INTO datasets (dataset_id, name, owner_user_id) VALUES ('on007523', 'Zarr fixture', 1)",
    );
  });

  const READY_SQL = `UPDATE datasets
     SET zarr_status='ready', zarr_converted_at=datetime('now'), zarr_store_count=?,
         zarr_index_etag=?, zarr_source_commit=?, zarr_errors=?, zarr_failure_count=?,
         zarr_deterministic=?, zarr_data_failures=?,
         zarr_failed_at = CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END
     WHERE dataset_id=?`;
  const FAILED_SQL = `UPDATE datasets
     SET zarr_status='failed', zarr_errors=?, zarr_failure_count=?, zarr_deterministic=?,
         zarr_data_failures=?, zarr_failed_at=datetime('now')
     WHERE dataset_id=?`;
  const CONVERTING_SQL = `UPDATE datasets
     SET zarr_status='pending', zarr_errors=NULL, zarr_failure_count=NULL,
         zarr_deterministic=NULL, zarr_data_failures=NULL, zarr_failed_at=NULL
     WHERE dataset_id=?`;
  const row = () =>
    db.query("SELECT * FROM datasets WHERE dataset_id='on007523'").get() as Record<string, unknown>;

  test("partial ready run records detail + stamps zarr_failed_at", () => {
    const f = zarrFailureColumns({
      errors: 2,
      failure_count: 2,
      deterministic: false,
      data_failures: [{ path: "a.fif", code: "maxshield" }],
    });
    db.run(READY_SQL, [
      5,
      "etag",
      "abc123",
      f.errors,
      f.failureCount,
      f.deterministic,
      f.dataFailuresJson,
      f.hadErrors ? 1 : 0,
      "on007523",
    ]);
    const r = row();
    expect(r.zarr_status).toBe("ready");
    expect(r.zarr_store_count).toBe(5);
    expect(r.zarr_errors).toBe(2);
    expect(r.zarr_deterministic).toBe(0);
    expect(JSON.parse(r.zarr_data_failures as string)).toEqual({
      count: 1,
      detail_ref: "zarr/index.json",
      codes: { maxshield: 1 },
    });
    expect(r.zarr_failed_at).not.toBeNull();
  });

  test("total failed run records deterministic detail", () => {
    const f = zarrFailureColumns({
      errors: 4,
      deterministic: true,
      data_failures: [{ code: "maxshield" }],
    });
    db.run(FAILED_SQL, [f.errors, f.failureCount, f.deterministic, f.dataFailuresJson, "on007523"]);
    const r = row();
    expect(r.zarr_status).toBe("failed");
    expect(r.zarr_errors).toBe(4);
    expect(r.zarr_deterministic).toBe(1);
    expect(r.zarr_failed_at).not.toBeNull();
  });

  test("converting signal sets pending (Processing) + clears prior failure detail", () => {
    // A dataset that previously failed, now being re-converted: the in-progress
    // signal flips it to 'pending' (the dashboard's Processing tile) and clears
    // the stale failure detail so it doesn't show as failed while converting.
    const fail = zarrFailureColumns({ errors: 3, deterministic: false });
    db.run(FAILED_SQL, [
      fail.errors,
      fail.failureCount,
      fail.deterministic,
      fail.dataFailuresJson,
      "on007523",
    ]);
    expect(row().zarr_status).toBe("failed");

    db.run(CONVERTING_SQL, ["on007523"]);
    const r = row();
    expect(r.zarr_status).toBe("pending");
    expect(r.zarr_errors).toBeNull();
    expect(r.zarr_data_failures).toBeNull();
    expect(r.zarr_failed_at).toBeNull();
  });

  test("clean ready run clears zarr_failed_at", () => {
    // First fail, then a clean reconvert.
    const fail = zarrFailureColumns({ errors: 4, deterministic: true });
    db.run(FAILED_SQL, [
      fail.errors,
      fail.failureCount,
      fail.deterministic,
      fail.dataFailuresJson,
      "on007523",
    ]);
    expect(row().zarr_failed_at).not.toBeNull();

    const ok = zarrFailureColumns({ errors: 0, data_failures: [] });
    db.run(READY_SQL, [
      9,
      "etag2",
      "def456",
      ok.errors,
      ok.failureCount,
      ok.deterministic,
      ok.dataFailuresJson,
      ok.hadErrors ? 1 : 0,
      "on007523",
    ]);
    const r = row();
    expect(r.zarr_status).toBe("ready");
    expect(r.zarr_errors).toBe(0);
    expect(r.zarr_failed_at).toBeNull();
    expect(r.zarr_data_failures).toBeNull();
  });
});
