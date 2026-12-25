#!/usr/bin/env bun
/**
 * Replay every D1 migration through REAL D1 and diff the result against
 * bun:sqlite (#1254 review; ADR 0043).
 *
 * NOT SAFE TO RUN CONCURRENTLY in one worktree: every invocation wipes and
 * rebuilds the local D1 state under backend/.wrangler/state/v3/d1, so two
 * overlapping runs race each other and fail on unrelated early migrations
 * ("no such table"). Run it sequentially; a spurious failure clears by
 * deleting that directory and rerunning.
 *
 * WHY THIS EXISTS. Every migration test in this repo runs on bun:sqlite, and
 * bun:sqlite is more permissive than the SQLite build D1 ships. Migration 0077
 * was written with one character-class GLOB per digit -- 79 characters -- which
 * bun:sqlite executes happily and D1 rejects with
 * `LIKE or GLOB pattern too complex: SQLITE_ERROR`. Every test was green and
 * the deploy would have aborted mid-file, after the ALTER had already landed.
 *
 * D1's compile-time limits found so far, both verified with
 * `wrangler d1 execute --local`:
 *   * LIKE/GLOB pattern: 50 characters (51 fails).
 *   * Compound SELECT terms: a 7-branch `UNION ALL` fails with
 *     `too many terms in compound SELECT`.
 * There are more. The point of this script is not to enumerate them but to
 * stop guessing: if D1 will not run it, this fails before a deploy does.
 *
 * WHAT IT DOES
 *   1. Wipes the local D1 state and replays every migration in order through
 *      `wrangler d1 execute --local --file`, one file at a time, so a failure
 *      names the file that broke.
 *   2. Builds the same schema with bun:sqlite and diffs the two catalogs:
 *      the object inventory (`sqlite_master` type + name) and every table's
 *      COLUMNS (`PRAGMA table_info`).
 *
 * The column comparison is deliberately structural rather than a diff of the
 * stored DDL text, because the two SQLite builds legitimately disagree about
 * that text and neither is wrong. `ALTER TABLE ... RENAME` regenerates the
 * stored `CREATE` statement, and D1's newer SQLite drops the original comments
 * and rewrites a renamed table's FK targets (`REFERENCES users_new(id)` ->
 * `REFERENCES "users"(id)`) where bun:sqlite's older one leaves both alone.
 * Migration 0026 documents that rewrite as the thing it relies on -- so a text
 * diff here would fail forever on a difference that is not a defect.
 *
 * FULL-LINE COMMENTS ARE STRIPPED before the SQL reaches wrangler, and that is
 * a workaround for wrangler, not for D1: wrangler scans the file text for
 * `BEGIN TRANSACTION` / `COMMIT` and refuses "a file containing several
 * transactions" -- including when those words appear only inside a `--`
 * comment, which is the case in 0021, 0031, 0063, 0064, 0071, 0075 and 0077.
 * Stripping only whole-line comments keeps every statement byte-identical, and
 * the schema diff in step 2 is what proves it.
 *
 * SEEDED DIRTY DATA (#1275). Unless `--no-fixture` is passed, the replay also
 * seeds a small dirty catalog just before migration 0075 and asserts the
 * repaired state after 0075 and 0077 (the grant and demotion predicates, the
 * duplicate flagging, the partial unique indexes), then applies 0075 a second
 * time to prove the grant lands exactly once. The rows and expectations live in
 * `scripts/d1-migration-fixture.ts`; `test/d1-migration-fixture.unit.test.ts`
 * proves the assertions fail when a repair statement is broken.
 *
 * USAGE
 *   bun run migrations:d1-check
 *   bun run migrations:d1-check --no-fixture   # replay on an empty database only
 *
 * About 104 s measured, with the seeded fixture (one wrangler invocation per
 * migration), so it is a gate run by hand, not a per-PR CI job (see
 * .rules/testing.md, Test cost).
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Engine, type Row, replayWithFixture } from "./d1-migration-fixture";
import { parseWranglerJson } from "./lib/wrangler-json";
import { migrationPrefixProblems } from "./migration-prefixes";

const REPO_ROOT = join(import.meta.dir, "..");
const BACKEND = join(REPO_ROOT, "backend");
const MIGRATIONS_DIR = join(BACKEND, "src/db/migrations");
const WRANGLER = join(BACKEND, "node_modules/.bin/wrangler");
const CONFIG = "wrangler-sccn.toml";
const DB_NAME = "nemar-db";
const LOCAL_STATE = join(BACKEND, ".wrangler/state/v3/d1");

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

/**
 * Drop whole-line `--` comments; every statement is left byte-identical.
 *
 * INVARIANT: no migration may contain a multi-line string literal whose
 * continuation line starts with `--`. Such a line would be stripped as a
 * comment and silently corrupt the string VALUE, and the catalog diff below
 * would not catch it -- that compares schema, not the data a migration writes.
 */
function stripFullLineComments(sql: string): string {
  return sql
    .split("\n")
    .filter((line) => !/^\s*--/.test(line))
    .join("\n");
}

interface MasterRow {
  type: string;
  name: string;
}

interface ColumnRow {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

/**
 * Objects a migration created, as `type name`.
 *
 * `sqlite_autoindex_*` are unnamed constraint indexes SQLite invents, and
 * `_cf_METADATA` / `d1_migrations` are D1's own bookkeeping tables -- none come
 * from a migration file, so none belong in a cross-engine diff.
 */
function objectInventory(rows: MasterRow[]): string[] {
  return rows
    .filter(
      (r) =>
        !r.name.startsWith("sqlite_autoindex_") &&
        r.name !== "_cf_METADATA" &&
        r.name !== "d1_migrations",
    )
    .map((r) => `${r.type} ${r.name}`)
    .sort();
}

/** One table's columns, flattened so a diff names the column that moved. */
function columnSignature(cols: ColumnRow[]): string {
  return cols
    .map((c) => `${c.name}:${c.type}:notnull=${c.notnull}:default=${c.dflt_value ?? ""}:pk=${c.pk}`)
    .join(" | ");
}

function bunSqliteCatalog(): { objects: string[]; columns: Map<string, string> } {
  const db = new Database(":memory:");
  for (const file of migrationFiles()) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"));
  }
  const master = db.query<MasterRow, []>("SELECT type, name FROM sqlite_master").all();
  const columns = new Map<string, string>();
  for (const row of master) {
    if (row.type !== "table" || row.name.startsWith("sqlite_")) continue;
    const cols = db.query<ColumnRow, []>(`PRAGMA table_info("${row.name}")`).all();
    columns.set(row.name, columnSignature(cols));
  }
  db.close();
  return { objects: objectInventory(master), columns };
}

/** The wrangler child in flight, so a signal that ends this run ends it too and leaves no orphan. */
let running: { kill(): void } | undefined;

async function wrangler(args: string[]): Promise<{ ok: boolean; output: string }> {
  const proc = Bun.spawn({
    cmd: [WRANGLER, "d1", ...args],
    cwd: BACKEND,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  running = proc;
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  running = undefined;
  return { ok: code === 0, output: `${stdout}\n${stderr}` };
}

/** Run SQL text through real local D1, one temp file per call. */
async function d1File(tmp: string, name: string, sql: string, json: boolean) {
  const path = join(tmp, name);
  writeFileSync(path, sql);
  const args = ["execute", DB_NAME, "-c", CONFIG, "--local", "--file", path];
  if (json) args.push("--json");
  args.push("-y");
  const res = await wrangler(args);
  rmSync(path, { force: true });
  return res;
}

/** The fixture's view of real D1. */
function d1Engine(tmp: string): Engine {
  return {
    async exec(sql) {
      const res = await d1File(tmp, "fixture-exec.sql", sql, false);
      if (!res.ok) throw new Error(res.output.trim());
    },
    async query(sqls) {
      const res = await d1File(tmp, "fixture-query.sql", sqls.map((q) => `${q};`).join("\n"), true);
      if (!res.ok) throw new Error(res.output.trim());
      const sets = parseWranglerJson(res.output);
      if (!sets) throw new Error(`no JSON in wrangler output:\n${res.output.slice(0, 2000)}`);
      return sets.map((s) => s.results as Row[]);
    },
  };
}

async function main(): Promise<void> {
  if (!existsSync(WRANGLER)) {
    console.error(`wrangler not found at ${WRANGLER}. Run 'bun install' in backend/ first.`);
    process.exit(1);
  }

  const prefixProblems = migrationPrefixProblems(MIGRATIONS_DIR);
  if (prefixProblems.length > 0) {
    for (const problem of prefixProblems) console.error(problem);
    console.error("wrangler tracks migrations by file name (scripts/migration-prefixes.ts).");
    process.exit(1);
  }

  console.log("Wiping local D1 state...");
  rmSync(LOCAL_STATE, { recursive: true, force: true });

  // Every SQL file of this run, the catalog query included, lives in a directory of the run's own:
  // a fixed name under the system temp directory is shared by every checkout on the machine, and two
  // runs overwrote and deleted each other's query (#2860). It is removed when the process ends by
  // a `process.exit` below, a normal return, an uncaught error, or an interrupt or termination signal
  // (which also end the wrangler child in flight and exit with the conventional 130 and 143). A SIGKILL, which no process sees, leaves it.
  const tmp = mkdtempSync(join(tmpdir(), "nemar-d1-check-"));
  process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
  const endOn = (status: number) => () => {
    running?.kill();
    process.exit(status);
  };
  process.on("SIGINT", endOn(130));
  process.on("SIGTERM", endOn(143));
  const files = migrationFiles();
  console.log(`Replaying ${files.length} migrations through real D1...`);

  const seeded = !process.argv.includes("--no-fixture");
  if (seeded) console.log("Seeding dirty rows before 0075 and asserting the repairs (#1275).");

  /** Apply one migration; a failure here is reported and ends the run. */
  const apply = async (file: string): Promise<void> => {
    const stripped = stripFullLineComments(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"));
    const res = await d1File(tmp, file, stripped, false);
    if (!res.ok) {
      console.error(`\nFAILED on ${file}\n`);
      console.error(res.output.trim());
      console.error(
        "\nThis SQL runs on bun:sqlite and NOT on D1 (or, with the seeded fixture, fails on " +
          "the dirty rows: rerun with --no-fixture to tell which). Rewrite the statement; do " +
          "not relax the check. See the header of 0077_identity_uniqueness.sql for the " +
          "GLOB-length case.",
      );
      process.exit(1);
    }
  };
  const progress = (): void => {
    process.stdout.write(".");
  };

  if (seeded) {
    let failures: string[];
    try {
      failures = await replayWithFixture(files, apply, d1Engine(tmp), progress);
    } catch (error) {
      console.error(`\nFixture step failed: ${error instanceof Error ? error.message : error}`);
      process.exit(1);
    }
    if (failures.length > 0) {
      console.error("\nSeeded-data assertions FAILED on real D1:");
      for (const failure of failures) console.error(`  ${failure}`);
      process.exit(1);
    }
  } else {
    for (const file of files) {
      await apply(file);
      progress();
    }
  }
  console.log(
    seeded
      ? "\nAll migrations applied on real D1; seeded repairs verified."
      : "\nAll migrations applied on real D1.",
  );

  // Cross-engine catalog diff. A mismatch means the two SQLite builds
  // disagreed about what the same files produce.
  const bun = bunSqliteCatalog();
  const tableNames = [...bun.columns.keys()].sort();

  // One file: the object inventory, then `PRAGMA table_info` per table in a
  // fixed order, so the result sets can be zipped back to table names.
  const dump = await d1File(
    tmp,
    "catalog.sql",
    [
      "SELECT type, name FROM sqlite_master;",
      ...tableNames.map((t) => `PRAGMA table_info("${t}");`),
    ].join("\n"),
    true,
  );
  if (!dump.ok) {
    console.error("Could not read the resulting D1 catalog:\n", dump.output.trim());
    process.exit(1);
  }
  const resultSets = parseWranglerJson(dump.output);
  if (!resultSets) {
    console.error(
      "Could not find the JSON catalog in wrangler's output:\n",
      dump.output.slice(0, 2000),
    );
    process.exit(1);
  }
  if (resultSets.length !== tableNames.length + 1) {
    console.error(
      `Expected ${tableNames.length + 1} result sets from D1, got ${resultSets.length}.`,
    );
    process.exit(1);
  }

  let failed = false;

  const d1Objects = objectInventory(resultSets[0].results as MasterRow[]);
  for (const o of bun.objects) {
    if (!d1Objects.includes(o)) {
      console.error(`  only in bun:sqlite: ${o}`);
      failed = true;
    }
  }
  for (const o of d1Objects) {
    if (!bun.objects.includes(o)) {
      console.error(`  only in D1: ${o}`);
      failed = true;
    }
  }

  tableNames.forEach((table, i) => {
    const d1Cols = columnSignature(resultSets[i + 1].results as ColumnRow[]);
    const bunCols = bun.columns.get(table) as string;
    if (d1Cols !== bunCols) {
      console.error(`  columns differ: ${table}\n    bun: ${bunCols}\n    d1 : ${d1Cols}`);
      failed = true;
    }
  });

  if (failed) {
    console.error("\nCatalog MISMATCH between real D1 and bun:sqlite.");
    process.exit(1);
  }
  console.log(
    `Catalog matches bun:sqlite (${bun.objects.length} objects, ${tableNames.length} tables). OK.`,
  );
}

await main();
