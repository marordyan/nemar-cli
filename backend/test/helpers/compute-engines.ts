/**
 * The two SQL engines a compute migration is proven on (epic #2005 phase A3, #2008): bun:sqlite,
 * which every other suite uses, and Miniflare's D1, the implementation `wrangler --local` runs.
 * bun:sqlite is more permissive than the SQLite D1 ships (a GLOB that D1 calls too complex, a
 * construct it compiles differently), so a CHECK, a trigger or an index proven only on the first is
 * not proven. Both carry the same real migrations; by default they apply every file.
 */

import { afterAll, beforeAll } from "bun:test";
import { freshDb, realD1 } from "./d1";
import { migrationFiles, miniflareD1ForFile } from "./miniflare-d1";

export interface Engine {
  name: string;
  d1: D1Database;
  /** Run a statement; the error text when the engine refused it, else null. */
  run(sql: string, ...binds: unknown[]): Promise<string | null>;
  all<T>(sql: string, ...binds: unknown[]): Promise<T[]>;
}

/** Register recovery in the calling suite. If given, `upTo` is the last migration number to apply. */
export function enginesForFile(upTo?: number): Engine[] {
  const files =
    upTo === undefined
      ? undefined
      : migrationFiles().filter((file) => Number.parseInt(file, 10) <= upTo);
  const ledger = miniflareD1ForFile({ files });
  let db: ReturnType<typeof freshDb>;
  let sqlite: D1Database;
  beforeAll(() => {
    db = freshDb(files);
    sqlite = realD1(db);
  });
  afterAll(() => db?.close());
  return [
    {
      name: "bun:sqlite",
      get d1() {
        return sqlite;
      },
      async run(sql, ...binds) {
        try {
          db.prepare(sql).run(...(binds as never[]));
          return null;
        } catch (err) {
          return String(err);
        }
      },
      async all<T>(sql: string, ...binds: unknown[]) {
        return db.prepare(sql).all(...(binds as never[])) as T[];
      },
    },
    {
      name: "Miniflare D1",
      get d1() {
        return ledger.d1;
      },
      async run(sql, ...binds) {
        try {
          await ledger.d1
            .prepare(sql)
            .bind(...binds)
            .run();
          return null;
        } catch (err) {
          return String(err);
        }
      },
      async all<T>(sql: string, ...binds: unknown[]) {
        return (
          await ledger.d1
            .prepare(sql)
            .bind(...binds)
            .all<T>()
        ).results;
      },
    },
  ];
}
