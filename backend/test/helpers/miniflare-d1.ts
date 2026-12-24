// Apply migration files to a Miniflare D1 database: the D1 implementation
// `wrangler dev` and `wrangler d1 ... --local` run, in real workerd, rather
// than bun:sqlite.
//
// Each file is sent in ONE call, the way a migration reaches D1, with two
// changes to its text, neither of which touches a statement:
//   * full-line `--` comments are dropped, exactly as
//     `scripts/d1-migration-check.ts` drops them;
//   * `SELECT 1;` is appended, because a trailing inline comment after a
//     file's last statement otherwise reads as an empty statement and the
//     local runtime refuses the whole call.
// Miniflare runs the call as one transaction, so a failing file leaves
// nothing behind.

import { createHash, createHmac } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import {
  MiniflareKeeper,
  keepMiniflareForFile,
  selectOne,
  startMiniflare,
} from "./miniflare-lifecycle";

export function waitForMiniflareProxyReply(
  wait: typeof Atomics.wait,
  target: unknown,
  signal: Int32Array,
  index: number,
  expected: number,
  timeoutMs = 60_000,
): void {
  const deadline = Date.now() + timeoutMs;
  while (Atomics.load(signal, index) === expected) {
    const remaining = Math.max(0, deadline - Date.now());
    if (remaining === 0) {
      throw new Error("Miniflare proxy reply did not arrive within 60 s after an early wakeup");
    }
    Reflect.apply(wait, target, [signal, index, expected, remaining]);
  }
}

// Miniflare 4.20260424.0 reuses a single completion word for its synchronous proxy requests.
// A worker preempted between storing completion and notifying can wake the *next* request.
// Require the current completion word to change before Miniflare reads its reply.
Atomics.wait = new Proxy(Atomics.wait, {
  apply(wait, target, args) {
    const result = Reflect.apply(wait, target, args);
    const [signal, index, expected, timeout] = args;
    if (
      result === "ok" &&
      timeout === undefined &&
      signal instanceof Int32Array &&
      signal.length === 1 &&
      index === 0 &&
      expected === 0 &&
      Atomics.load(signal, index) === expected
    ) {
      // Other Atomics.wait callers may deliberately use a notification without changing their word.
      const stack = new Error().stack ?? "";
      if (/\bat fetch \([^\n]*[\/\\]miniflare[\/\\]dist[\/\\]src[\/\\]index\.js:/.test(stack)) {
        waitForMiniflareProxyReply(wait, target, signal, index, expected);
      }
    }
    return result;
  },
});

/**
 * The D1 binding Miniflare hands out. Named from Miniflare rather than the Workers global, so a
 * test is type-checked under the root configuration (Bun types) as well as the backend's.
 */
export type MiniflareD1 = Awaited<ReturnType<Miniflare["getD1Database"]>>;

export const MIGRATIONS_DIR = join(import.meta.dir, "../../src/db/migrations");

/** Every migration file name, in apply order. */
export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

/** One migration's text as a single call Miniflare's D1 will take. */
export function migrationCall(sql: string): string {
  const body = sql
    .split("\n")
    .filter((line) => !/^\s*--/.test(line))
    .join("\n");
  return `${body}\nSELECT 1;`;
}

/** Apply the named files, in order, failing loudly on the first that D1 refuses. */
export async function applyMigrations(d1: MiniflareD1, files: string[]): Promise<void> {
  for (const file of files) {
    try {
      await d1.prepare(migrationCall(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"))).run();
    } catch (err) {
      throw new Error(`migration ${file} failed on Miniflare D1: ${err}`, { cause: err });
    }
  }
}

const D1_NAMESPACE = "miniflare-D1DatabaseObject";
const directories = new Set<string>();

/** Miniflare 4.20260424.0, dist/src/index.js:58538–58566 and 80910. Pass the ID from `d1Databases`. */
export function d1DatabaseFileName(databaseId: string): string {
  const key = createHash("sha256").update(D1_NAMESPACE).digest();
  const name = createHmac("sha256", key).update(databaseId).digest().subarray(0, 16);
  const checksum = createHmac("sha256", key).update(name).digest().subarray(0, 16);
  return `${Buffer.concat([name, checksum]).toString("hex")}.sqlite`;
}

function d1TempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.add(directory);
  return directory;
}

function removeD1TempDir(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
  directories.delete(directory);
}

process.once("exit", () => {
  for (const directory of directories) removeD1TempDir(directory);
});

interface D1Snapshot {
  sqlite: Buffer;
  wal?: Buffer;
}

let template: Promise<D1Snapshot> | undefined;
let builds = 0;

export function d1TemplateBuildCount(): number {
  return builds;
}

const TEST_WORKER = "export default { fetch() { return new Response(null, { status: 204 }); } };";

async function buildD1Template(): Promise<D1Snapshot> {
  builds += 1;
  const directory = d1TempDir("nemar-d1-template-");
  try {
    const keeper = await MiniflareKeeper.start({
      start: () =>
        startMiniflare(
          () =>
            new Miniflare({
              modules: true,
              script: TEST_WORKER,
              compatibilityDate: "2024-12-01",
              d1Databases: ["DB"],
              d1Persist: directory,
            }),
          async (mf) => {
            const d1 = await mf.getD1Database("DB");
            await applyMigrations(d1, migrationFiles());
            return { d1 };
          },
        ),
      probe: ({ d1 }) => selectOne(d1),
    });
    // Wait for workerd to close SQLite before reading the database and any remaining WAL.
    await keeper.current.mf.dispose();
    const file = join(directory, D1_NAMESPACE, d1DatabaseFileName("DB"));
    if (!existsSync(file)) {
      throw new Error(
        `Miniflare's D1 file layout changed: ${file} was not written; see d1DatabaseFileName`,
      );
    }
    const wal = `${file}-wal`;
    return { sqlite: readFileSync(file), wal: existsSync(wal) ? readFileSync(wal) : undefined };
  } finally {
    // Bun's test runner skips process exit callbacks. Keep the closed file's bytes for later suites.
    removeD1TempDir(directory);
  }
}

/** Materialize one fresh copy of the process-wide D1 template for each database ID. */
export async function templateD1Persist(databaseIds: readonly string[]): Promise<string> {
  template ??= buildD1Template();
  const snapshot = await template;
  const directory = d1TempDir("nemar-d1-copy-");
  try {
    const namespace = join(directory, D1_NAMESPACE);
    mkdirSync(namespace);
    for (const id of databaseIds) {
      const file = join(namespace, d1DatabaseFileName(id));
      writeFileSync(file, snapshot.sqlite);
      if (snapshot.wal) writeFileSync(`${file}-wal`, snapshot.wal);
    }
    return directory;
  } catch (err) {
    removeD1TempDir(directory);
    throw err;
  }
}

/** Start with copied D1 files and tie their lifetime to the keeper's disposal. */
export async function startMiniflareWithD1Template<T extends object = object>(
  databaseIds: readonly string[] | undefined,
  create: (d1Persist: string | undefined) => Miniflare,
  setup?: (mf: Miniflare) => Promise<T>,
): Promise<{ mf: Miniflare } & T> {
  if (!databaseIds) return startMiniflare(() => create(undefined), setup);
  const directory = await templateD1Persist(databaseIds);
  let mf: Miniflare;
  try {
    mf = create(directory);
  } catch (err) {
    removeD1TempDir(directory);
    throw err;
  }
  // Registering afterAll from a running Bun hook cleans up when that hook returns.
  // The keeper already disposes the instance at file teardown, on failed setup and on replacement.
  const dispose = mf.dispose.bind(mf);
  mf.dispose = async () => {
    try {
      await dispose();
    } finally {
      removeD1TempDir(directory);
    }
  };
  return startMiniflare(() => mf, setup);
}

/**
 * The file's Miniflare D1. Each start gets a fresh schema and runs `seed` again.
 * Read `d1` in each test or in a `beforeEach` registered after this call.
 */
export interface MiniflareD1Options {
  /** An explicit migration subset in apply order. Defaults to the full template. */
  files?: string[];
  /** Runs after the migrations on every start, so a replacement instance is seeded again. */
  seed?: (d1: MiniflareD1) => Promise<void>;
}

export function miniflareD1ForFile(options: MiniflareD1Options = {}): { readonly d1: MiniflareD1 } {
  const kept = keepMiniflareForFile({
    start: () =>
      startMiniflareWithD1Template(
        options.files === undefined ? ["DB"] : undefined,
        (d1Persist) =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
            compatibilityDate: "2024-12-01",
            d1Databases: ["DB"],
            d1Persist,
          }),
        async (mf) => {
          const d1 = await mf.getD1Database("DB");
          if (options.files !== undefined) await applyMigrations(d1, options.files);
          await options.seed?.(d1);
          return { d1 };
        },
      ),
    probe: ({ d1 }) => selectOne(d1),
  });
  return {
    get d1() {
      return kept.current.d1;
    },
  };
}

/**
 * `count` databases on one kept instance, one per test: each `next()` takes the next name, so a test
 * never sees another test's rows. A replacement instance has every database untouched, so its start
 * resets the count with it. `count` may be a function, for a file that learns how many tests it has
 * only as they are declared.
 */
export function d1PoolForFile(
  count: number | (() => number),
  options: { empty?: boolean } = {},
): { next(): Promise<MiniflareD1> } {
  const size = (): number => (typeof count === "number" ? count : count());
  let taken = 0;
  const kept = keepMiniflareForFile({
    start: () => {
      taken = 0;
      const databaseIds = Array.from({ length: size() }, (_, i) => `DB${i + 1}`);
      return startMiniflareWithD1Template(
        options.empty ? undefined : databaseIds,
        (d1Persist) =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
            compatibilityDate: "2024-12-01",
            d1Databases: databaseIds,
            d1Persist,
          }),
      );
    },
    probe: async ({ mf }) => selectOne(await mf.getD1Database("DB1")),
  });
  return {
    async next() {
      taken += 1;
      if (taken > size())
        throw new Error(`raise the database count: test ${taken} has no database`);
      return kept.current.mf.getD1Database(`DB${taken}`);
    },
  };
}
