import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { Miniflare } from "miniflare";
import { freshDb, freshDbWithForeignKeys } from "./d1";
import { MiniflareKeeper, selectOne, startMiniflare } from "./miniflare-lifecycle";

const MIGRATIONS_DIR = join(import.meta.dir, "../../src/db/migrations");

function schema(db: Database): unknown[] {
  return db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
}

function migratedFromScratch(foreignKeys: boolean): Database {
  const db = new Database(":memory:");
  if (foreignKeys) db.exec("PRAGMA foreign_keys = ON");
  for (const f of readdirSync(MIGRATIONS_DIR)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf-8"));
  }
  return db;
}

describe("freshDb template copies", () => {
  test("schema equals a database migrated from scratch", () => {
    expect(schema(freshDb())).toEqual(schema(migratedFromScratch(false)));
    expect(schema(freshDbWithForeignKeys())).toEqual(schema(migratedFromScratch(true)));
  });

  test("copies are writable and independent", () => {
    const a = freshDb();
    const b = freshDb();
    a.exec("CREATE TABLE scratch_t (x INTEGER)");
    a.exec("INSERT INTO scratch_t VALUES (1)");
    expect(a.query("SELECT count(*) AS n FROM scratch_t").get()).toEqual({ n: 1 });
    expect(b.query("SELECT name FROM sqlite_master WHERE name = 'scratch_t'").get()).toBeNull();
    expect(
      freshDb().query("SELECT name FROM sqlite_master WHERE name = 'scratch_t'").get(),
    ).toBeNull();
  });

  test("foreign keys are enforced on each copy and not on freshDb", () => {
    expect(freshDbWithForeignKeys().query("PRAGMA foreign_keys").get()).toEqual({
      foreign_keys: 1,
    });
    expect(freshDbWithForeignKeys().query("PRAGMA foreign_keys").get()).toEqual({
      foreign_keys: 1,
    });
    expect(freshDb().query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 0 });
  });
});

test("the Miniflare keeper reports the signal that killed its workerd", async () => {
  const keeper = await MiniflareKeeper.start({
    file: import.meta.path,
    start: () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response('ok'); } };",
            d1Databases: ["DB"],
          }),
        async (mf) => ({ d1: await mf.getD1Database("DB") }),
      ),
    probe: ({ d1 }) => selectOne(d1),
  });
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args) => {
    warnings.push(String(args[0]));
    originalWarn(...args);
  };
  try {
    const pid = keeper.workerdPid;
    if (pid === undefined) throw new Error("No workerd PID for the keeper's instance");
    process.kill(pid, "SIGKILL");
    expect(await keeper.ensureAlive()).toBe(true);

    const file = relative(process.cwd(), import.meta.path);
    const warning = warnings.find((line) => line.startsWith(`[miniflare-lifecycle] ${file}:`));
    expect(warning).toContain(`workerd PID ${pid} exited at `);
    expect(warning).toContain("signal SIGKILL");
    expect(keeper.workerdPid).not.toBe(pid);
    expect(await keeper.ensureAlive()).toBe(false);
  } finally {
    console.warn = originalWarn;
    await keeper.dispose();
  }
}, 20_000);
