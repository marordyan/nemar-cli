// CI TIER: unit-pure
// Compare persisted copies with an independent migration run in local workerd.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as WorkerThreads from "node:worker_threads";
import { Miniflare } from "miniflare";
import {
  type MiniflareD1,
  applyMigrations,
  d1DatabaseFileName,
  d1PoolForFile,
  d1TemplateBuildCount,
  migrationFiles,
  startMiniflareWithD1Template,
  waitForMiniflareProxyReply,
} from "./helpers/miniflare-d1";
import {
  MiniflareKeeper,
  keepMiniflareForFile,
  selectOne,
  startMiniflare,
} from "./helpers/miniflare-lifecycle";

let buildsBeforePools: number;
beforeAll(() => {
  buildsBeforePools = d1TemplateBuildCount();
});
const pool = d1PoolForFile(2);
const secondPool = d1PoolForFile(1);

const referenceDirs: string[] = [];
const reference = keepMiniflareForFile({
  start: () => {
    const d1Persist = mkdtempSync(join(tmpdir(), "nemar-d1-reference-"));
    referenceDirs.push(d1Persist);
    return startMiniflare(
      () =>
        new Miniflare({
          modules: true,
          script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
          compatibilityDate: "2024-12-01",
          d1Databases: ["DB"],
          d1Persist,
        }),
      async (mf) => {
        const d1 = await mf.getD1Database("DB");
        await applyMigrations(d1, migrationFiles());
        return { d1, d1Persist };
      },
    );
  },
  probe: ({ d1 }) => selectOne(d1),
});
afterAll(() => {
  for (const dir of referenceDirs) rmSync(dir, { recursive: true, force: true });
});

async function tableNames(d1: MiniflareD1): Promise<string[]> {
  const { results } = await d1
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all<{ name: string }>();
  return results.map(({ name }) => name);
}

async function seededRows(d1: MiniflareD1): Promise<unknown[][]> {
  const queries = [
    "SELECT id, username FROM users ORDER BY id",
    "SELECT prefix, next_number FROM id_sequence ORDER BY prefix",
    "SELECT holder_kind, holder_ref, pool FROM compute_pools ORDER BY id",
    "SELECT tag, restricted, strategy FROM mail_queues ORDER BY tag",
    "SELECT id FROM upstream_repull_scheduler",
    "SELECT id FROM mesh_sync_state",
  ];
  return (await d1.batch(queries.map((query) => d1.prepare(query)))).map(({ results }) => results);
}

test("pool databases have the migrated schema and rows, and writes stay in their copy", async () => {
  const first = await pool.next();
  const second = await pool.next();
  const other = await secondPool.next();
  const tables = await tableNames(reference.current.d1);
  const rows = await seededRows(reference.current.d1);
  for (const copy of [first, second, other]) {
    expect(await tableNames(copy)).toEqual(tables);
    expect(await seededRows(copy)).toEqual(rows);
  }

  await first.prepare("INSERT INTO id_sequence (prefix, next_number) VALUES ('test', 1)").run();
  const inserted = (db: MiniflareD1) =>
    db.prepare("SELECT next_number FROM id_sequence WHERE prefix = 'test'").first("next_number");
  expect(await inserted(first)).toBe(1);
  expect(await inserted(second)).toBeNull();
  expect(await inserted(other)).toBeNull();
});

test("two pool starts share one migrated template and derive Miniflare's actual file name", () => {
  const entries = readdirSync(join(reference.current.d1Persist, "miniflare-D1DatabaseObject"));
  expect(entries).toContain(d1DatabaseFileName("DB"));
  expect(d1TemplateBuildCount()).toBe(1);
  expect(d1TemplateBuildCount() - buildsBeforePools).toBe(buildsBeforePools === 0 ? 1 : 0);
});

test("a Miniflare proxy reply that never changes the completion word times out", () => {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  expect(() => waitForMiniflareProxyReply(Atomics.wait, Atomics, signal, 0, 0, 5)).toThrow(
    "Miniflare proxy reply did not arrive within 60 s after an early wakeup",
  );
});

test("a delayed proxy notification cannot consume the next copied D1 binding reply", async () => {
  const threads = createRequire(import.meta.url)("node:worker_threads") as typeof WorkerThreads;
  const { Worker } = threads;
  const wait = Atomics.wait;
  const gate = new Int32Array(new SharedArrayBuffer(4));
  let completion: Int32Array | undefined;
  let waits = 0;

  // Schedule the real Miniflare worker as if it were preempted after publishing reply zero.
  // Hold it there until the caller starts waiting for reply one, then deliver the old wakeup.
  // The window after the wake leaves the second reply pending for the unfixed caller.
  const notify = "Atomics.notify(notifyHandle, /* index */ 0);";
  threads.Worker = class extends Worker {
    constructor(source: string | URL, options?: WorkerThreads.WorkerOptions) {
      let workerSource = source;
      let workerOptions = options;
      if (options?.workerData?.notifyHandle && typeof source === "string") {
        if (!source.includes(notify)) throw new Error("Miniflare's proxy wakeup changed");
        completion = options.workerData.notifyHandle;
        workerSource = source.replace(
          notify,
          `if (id === 0) {
            const { gate } = workerData;
            Atomics.store(gate, 0, 1);
            Atomics.notify(gate, 0);
            Atomics.wait(gate, 0, 1, 5000);
            const deadline = Date.now() + 5000;
            while (Atomics.notify(notifyHandle, 0) === 0 && Date.now() < deadline) {}
            Atomics.wait(gate, 0, 2, 250);
          } else { ${notify} }`,
        );
        workerOptions = { ...options, workerData: { ...options.workerData, gate } };
      }
      super(workerSource, workerOptions);
    }
  };
  Atomics.wait = new Proxy(wait, {
    apply(wait, target, args) {
      if (args[0] === completion) {
        waits += 1;
        if (waits === 1) {
          wait(gate, 0, 0, 5000);
          expect(Atomics.load(gate, 0)).toBe(1);
        }
        if (waits === 2) {
          Atomics.store(gate, 0, 2);
          Atomics.notify(gate, 0);
        }
      }
      return Reflect.apply(wait, target, args);
    },
  });
  try {
    const keeper = await MiniflareKeeper.start({
      start: () =>
        startMiniflareWithD1Template(
          ["DB"],
          (d1Persist) =>
            new Miniflare({
              modules: true,
              script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
              compatibilityDate: "2024-12-01",
              d1Databases: ["DB"],
              d1Persist,
            }),
        ),
      probe: async ({ mf }) => selectOne(await mf.getD1Database("DB")),
    });
    try {
      const d1 = await keeper.current.mf.getD1Database("DB");
      expect(await d1.prepare("SELECT COUNT(*) AS count FROM compute_pools").first("count")).toBe(
        4,
      );
      expect(Atomics.load(gate, 0)).toBe(2);
    } finally {
      await keeper.dispose();
    }
  } finally {
    Atomics.wait = wait;
    threads.Worker = Worker;
  }
});
