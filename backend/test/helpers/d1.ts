// Shared real-engine test DB helpers for backend unit tests (#904).
//
// `freshDb()` applies every migration in order to an in-memory bun:sqlite
// database, so tests run against the production schema. `realD1()` is a
// thin D1-shaped passthrough over that database: not a mock — no canned
// responses; every result comes from SQLite executing the production SQL.
// Mirrors the per-file copies in hed-write.test.ts and the CLI package test/catalog-dual-write.test.ts
// (extracting those to this helper is deliberately out of scope for #904).

import { Database } from "bun:sqlite";
import { chmodSync, closeSync, openSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const MIGRATIONS_DIR = join(import.meta.dir, "../../src/db/migrations");

function migrate(
  db: Database,
  files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort(),
): Database {
  for (const file of files) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"));
  }
  return db;
}

// Migrating a database costs ~43 ms (every migration is re-read and re-run), and a suite calls
// the helpers below hundreds of times. The migrated schema is built once per process, lazily, and
// every call gets its own independent copy deserialized from those bytes (~0.04 ms). The result is
// the same production schema, not a stand-in: a copy is a real, writable SQLite database.
let template: Uint8Array | undefined;
let templateWithForeignKeys: Uint8Array | undefined;

export function freshDb(files?: string[]): Database {
  if (files !== undefined) return migrate(new Database(":memory:"), files);
  template ??= migrate(new Database(":memory:")).serialize();
  return Database.deserialize(template);
}

/**
 * {@link freshDb} with foreign keys ENFORCED while the migrations run and afterwards, as D1 does.
 * The difference is visible in the schema: SQLite rewrites the `REFERENCES` clauses of child
 * tables when a parent is renamed only if foreign keys are on at that moment, so migration 0026's
 * rename of `users_new` leaves every child pointing at a table that no longer exists in the
 * default `freshDb()` (and any write to one then fails), and converges to `users(id)` here, as it
 * does in D1 (probed on Miniflare). For a test of what a foreign key refuses.
 */
export function freshDbWithForeignKeys(): Database {
  if (!templateWithForeignKeys) {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    templateWithForeignKeys = migrate(db).serialize();
  }
  // The pragma is a connection setting, not part of the serialized bytes.
  const db = Database.deserialize(templateWithForeignKeys);
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

/** The table a persistent database records its applied migrations in (the stack's, not production's). */
export const APPLIED_MIGRATIONS_TABLE = "_applied_migrations";

/**
 * A database FILE carrying every production migration, for a process that outlives a test: the long-running
 * local control-plane stack of `backend/scripts/compute-local-stack.ts`. The file is created mode 0600.
 * Each migration file is applied once and recorded in {@link APPLIED_MIGRATIONS_TABLE}; opening a database
 * that is already there applies only the files it has not recorded, in order, and NEVER resets it. A file
 * that holds tables but no record (not one this function made) is refused rather than guessed at.
 * `files` restricts the set (default: every file), which a test uses to leave one migration unapplied.
 * Returns the connection and the names applied by this call.
 */
export function openMigratedDb(
  path: string,
  files: string[] = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort(),
): { db: Database; applied: string[] } {
  closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  const db = new Database(path);
  const hasTables = () =>
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .get() !== null;
  if (!tableExists(db, APPLIED_MIGRATIONS_TABLE)) {
    if (hasTables()) {
      db.close();
      throw new Error(
        `${path} holds tables but no migration record; it was not made by this stack`,
      );
    }
    db.exec(
      "CREATE TABLE _applied_migrations (file TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))",
    );
  }
  const recorded = new Set(
    (db.query(`SELECT file FROM ${APPLIED_MIGRATIONS_TABLE}`).all() as { file: string }[]).map(
      (r) => r.file,
    ),
  );
  const applied: string[] = [];
  for (const file of files) {
    if (recorded.has(file)) continue;
    const text = readFileSync(join(MIGRATIONS_DIR, file), "utf-8");
    // One transaction per file, as D1 runs a file, unless the file sets a pragma (they cannot run inside one).
    const atomic = !/\bPRAGMA\b/i.test(text);
    try {
      if (atomic) db.exec("BEGIN");
      db.exec(text);
      db.query(`INSERT INTO ${APPLIED_MIGRATIONS_TABLE} (file) VALUES (?)`).run(file);
      if (atomic) db.exec("COMMIT");
    } catch (err) {
      if (atomic && db.inTransaction) db.exec("ROLLBACK");
      db.close();
      throw new Error(`migration ${file} failed: ${err}`);
    }
    applied.push(file);
  }
  return { db, applied };
}

function tableExists(db: Database, name: string): boolean {
  return (
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null
  );
}

export function realD1(db: Database): D1Database {
  return {
    prepare(sql: string) {
      const stmt = db.query(sql);
      let bound: unknown[] = [];
      const api = {
        bind(...p: unknown[]) {
          bound = p;
          return api;
        },
        run() {
          const r = stmt.run(...(bound as never[]));
          return Promise.resolve({
            success: true,
            meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) },
          });
        },
        first<T>() {
          return Promise.resolve((stmt.get(...(bound as never[])) as T) ?? null);
        },
        all<T>() {
          return Promise.resolve({ results: stmt.all(...(bound as never[])) as T[] });
        },
        // Internal-only: what `batch()` below actually calls. Not part of
        // the public D1PreparedStatement surface, so it is not typed on the
        // return value -- `batch()` reaches it directly on this closure.
        __execForBatch() {
          // Real D1 runs every statement in a batch as if `.all()` had been
          // called on it (Cloudflare's own documented behavior), REGARDLESS
          // of whether the statement is a read or a write -- a `D1Result`
          // always carries `results` (rows, empty for a write with no
          // RETURNING clause) alongside `meta`. bun:sqlite's `.all()` on an
          // INSERT/UPDATE/DELETE executes it exactly once (same as `.run()`
          // would) and simply returns `[]`; calling `.run()` afterward would
          // be a SECOND execution and must never happen. `changes()` /
          // `last_insert_rowid()` are read as a follow-up SQL query on the
          // same connection -- both reflect the statement that just ran,
          // for a write or a read alike, so this works uniformly for every
          // statement in a batch, not just the ones this test suite happens
          // to put first.
          const results = stmt.all(...(bound as never[]));
          const meta = db
            .query("SELECT changes() AS changes, last_insert_rowid() AS last_row_id")
            .get() as { changes: number; last_row_id: number };
          return {
            success: true,
            results,
            meta: { changes: meta.changes, last_row_id: meta.last_row_id },
          };
        },
      };
      return api;
    },
    // D1 batch = one implicit transaction; mirror that so route code using
    // db.batch() (e.g. relinkIdentity, #913; the device-auth mint pair,
    // #1281) keeps its all-or-nothing semantics AND its read-back semantics
    // (a SELECT queued alongside a write sees that write's row) under this
    // passthrough too.
    async batch(stmts: { __execForBatch(): unknown }[]) {
      db.exec("BEGIN");
      try {
        const results = [];
        for (const s of stmts) results.push(s.__execForBatch());
        db.exec("COMMIT");
        return results;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;
}

/** One statement of a batch, as a batch hook sees it. */
export interface BatchedStatement {
  sql: string;
  binds: readonly unknown[];
}

/**
 * Wrap a D1 so `before(sql, binds)` runs, and is awaited, ahead of every
 * statement executes; `binds` are the values the statement was bound with, so
 * a fault can be aimed at one row's statement and not at every row's. Statements
 * built by the wrapper keep `__execForBatch`, so `batch()` still works through it.
 *
 * `beforeBatch(statements)`, when given, runs and is awaited ahead of every
 * `batch()`, with each statement's SQL and binds, so a fault can be injected into
 * a batch as into a single statement (a throw fails the whole batch, as D1 does,
 * and nothing in it runs). Without it a batch runs no hook, as before.
 */
export function wrapD1(
  d1: D1Database,
  before: (sql: string, binds: readonly unknown[]) => void | Promise<void>,
  beforeBatch?: (statements: readonly BatchedStatement[]) => void | Promise<void>,
): D1Database {
  return {
    prepare(sql: string) {
      const inner = d1.prepare(sql) as unknown as {
        bind(...p: unknown[]): unknown;
        run(): Promise<unknown>;
        first(): Promise<unknown>;
        all(): Promise<unknown>;
        __execForBatch(): unknown;
      };
      let binds: readonly unknown[] = [];
      const api = {
        bind(...p: unknown[]) {
          binds = p;
          inner.bind(...p);
          return api;
        },
        async run() {
          await before(sql, binds);
          return inner.run();
        },
        async first() {
          await before(sql, binds);
          return inner.first();
        },
        async all() {
          await before(sql, binds);
          return inner.all();
        },
        __execForBatch() {
          return inner.__execForBatch();
        },
        __batched(): BatchedStatement {
          return { sql, binds };
        },
      };
      return api;
    },
    async batch(stmts: unknown[]) {
      if (beforeBatch) {
        await beforeBatch(stmts.map((s) => (s as { __batched(): BatchedStatement }).__batched()));
      }
      return (d1 as unknown as { batch(s: unknown[]): unknown }).batch(stmts);
    },
  } as unknown as D1Database;
}

/**
 * A D1 whose every statement waits a macrotask before it runs.
 *
 * `realD1` executes each statement synchronously, so two requests started
 * together run one after the other and a read-then-write that is NOT atomic
 * still appears to be. Real D1 is a network round trip per statement, so
 * concurrent requests interleave BETWEEN a route's statements. Yielding here
 * puts that gap back: a test that races two requests through this wrapper
 * fails for a non-atomic claim, which the synchronous shim cannot show.
 */
export function yieldingD1(d1: D1Database): D1Database {
  return wrapD1(d1, () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

/**
 * A D1 that runs `hook(sql)` before each statement, to land another writer
 * exactly between a route's read and its write (a request that gets published
 * after the route read it, or a claim another clicker takes). The hook writes
 * through the real database, so the interleaving is real, only deterministic.
 */
export function interceptingD1(
  d1: D1Database,
  hook: (sql: string, binds: readonly unknown[]) => void | Promise<void>,
  batchHook?: (statements: readonly BatchedStatement[]) => void | Promise<void>,
): D1Database {
  return wrapD1(d1, hook, batchHook);
}

/**
 * A D1 on which a statement, or a batch, fails when `hit` says yes to its SQL: before it took effect, or after, as
 * when only the answer was lost.
 */
export function failingD1(
  d1: D1Database,
  when: "before" | "after",
  hit: (sql: string) => boolean,
): D1Database {
  const once = async <T>(sql: string, run: () => Promise<T>): Promise<T> => {
    const fails = hit(sql);
    if (fails && when === "before") throw new Error("D1 did not answer (test)");
    const result = await run();
    if (fails) throw new Error("D1's answer was lost (test)");
    return result;
  };
  return {
    prepare(sql: string) {
      const inner = d1.prepare(sql) as D1PreparedStatement & { __execForBatch(): unknown };
      const api = {
        bind(...values: unknown[]) {
          inner.bind(...values);
          return api;
        },
        run: () => once(sql, () => inner.run()),
        first: () => once(sql, () => inner.first()),
        all: () => once(sql, () => inner.all()),
        __execForBatch: () => inner.__execForBatch(),
        __batched: () => ({ sql }),
      };
      return api;
    },
    batch: (statements: Array<D1PreparedStatement & { __batched(): { sql: string } }>) =>
      once(statements.map((s) => s.__batched().sql).join(";\n"), () => d1.batch(statements)),
  } as unknown as D1Database;
}
