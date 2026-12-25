/**
 * The MeSH mirror's daily cron: the REAL `scheduled()` entry point fired with the mirror's own cron
 * string, and `runMeshSyncCron` (what that branch starts) called directly, on Miniflare D1 with
 * every migration applied, against the `Bun.serve` stand-in for NLM's download directory serving
 * the committed desc2026 excerpt (14 descriptors, 88 terms) at `desc<now's UTC year>.gz`.
 *
 * `scheduled()` receives a recording `ctx` whose `waitUntil` collects the promises it is handed:
 * exactly one job handoff in production proves the mirror's branch returned before the daily
 * section. The heartbeat wrapper registers one additional handoff to finish each tick's ledger row.
 * Every env handed over carries no credential and points every MeSH base URL at the stand-in,
 * and a fence on `fetch` refuses any host but loopback for the whole file, so even a mutant that
 * falls through to the daily section reaches nothing real.
 *
 * MUTATIONS (each fails a test below): remove the early `return` of the mirror's branch in
 * `scheduled()` (extra job handoffs); drop its job handoff (only the ledger finishes); drop its
 * production guard (a job handoff outside production); stop counting chunk steps (the 4-chunk
 * test); continue after `failed` (the 503 test); drop the alert's evaluation before the steps (the stalled-load test) or after them (the
 * failed-check test); log the summary through `console.log` whatever its level (the production
 * `scheduled()` test). The log line's error rule and the committed triggers are tested in
 * `mesh-cron-config.test.ts`.
 *
 * CI TIER: unit-pure. Miniflare D1 in memory and a loopback stand-in; nothing is spawned.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import worker from "../src/index";
import { MESH_SYNC_CRON, runMeshSyncCron } from "../src/services/mesh/cron";
import {
  beginMeshGeneration,
  readMeshMirrorState,
  writeMeshSyncState,
} from "../src/services/mesh/store";
import type { Bindings } from "../src/types/bindings";
import { CAPTURE_EMAIL, subjects, withMailCapture } from "./helpers/cloudflare-email";
import { startMiniflareWithD1Template } from "./helpers/miniflare-d1";
import {
  MINIFLARE_START_BUDGET_MS,
  keepMiniflareForFile,
  selectOne,
} from "./helpers/miniflare-lifecycle";
import {
  type NlmMeshDownloadStandin,
  startNlmMeshDownloadStandin,
} from "./helpers/nlm-mesh-download-standin";

const FIXTURE_XML = new Uint8Array(
  readFileSync(join(import.meta.dir, "fixtures/mesh/desc2026-excerpt.xml")),
);
const TEST_FLOORS = { minDescriptors: 1, minTerms: 1, minShareOfActive: 0.9 };
const NOW = new Date("2026-03-02T05:20:00Z");
const YEAR = NOW.getUTCFullYear();
const LAST_MODIFIED = "Wed, 12 Aug 2026 18:33:47 GMT";
const ETAG = '"1008a44-658ddd3fe86cb"';

let nlm: NlmMeshDownloadStandin;
let counter = 0;
const DB_COUNT = 12;
let db: D1Database;
const realFetch = globalThis.fetch;
const refusedHosts: string[] = [];

beforeAll(() => {
  // Loopback only: the stand-in, Miniflare's D1 proxy. Anything else is recorded and refused.
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      refusedHosts.push(url.hostname);
      return Promise.reject(new Error(`test fence: ${url.hostname} is not reachable from here`));
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  nlm = startNlmMeshDownloadStandin();
});

/**
 * The file's Miniflare with twelve databases. Each test takes the next one in its `beforeEach`; the
 * start resets the count, because a replacement instance has all twelve untouched.
 */
const d1Databases = Object.fromEntries(
  Array.from({ length: DB_COUNT }, (_, i) => [`DB${i + 1}`, `mesh-cron-${i + 1}`]),
);
const kept = keepMiniflareForFile({
  start: () => {
    counter = 0;
    return startMiniflareWithD1Template(
      Object.values(d1Databases),
      (d1Persist) =>
        new Miniflare({
          d1Persist,
          modules: true,
          script: "export default { fetch() { return new Response('ok'); } }",
          d1Databases,
        }),
    );
  },
  probe: async ({ mf }) => selectOne(await mf.getD1Database("DB1")),
});

afterAll(() => {
  nlm.stop();
  globalThis.fetch = realFetch;
});

beforeEach(async () => {
  counter += 1;
  if (counter > DB_COUNT) throw new Error("raise DB_COUNT");
  db = (await kept.current.mf.getD1Database(`DB${counter}`)) as unknown as D1Database;
  nlm.files.clear();
  nlm.headStatus.clear();
  nlm.getOverride = null;
  nlm.log.length = 0;
  refusedHosts.length = 0;
  nlm.files.set(YEAR, { xml: FIXTURE_XML, lastModified: LAST_MODIFIED, etag: ETAG });
}, MINIFLARE_START_BUDGET_MS);

/** No credential of any kind, and every MeSH origin at the stand-in. */
function env(environment: string): Bindings {
  return {
    DB: db,
    ENVIRONMENT: environment,
    MESH_DOWNLOAD_BASE_URL: nlm.url,
    MESH_NLM_BASE_URL: nlm.url,
    MESH_OLS_BASE_URL: nlm.url,
  } as unknown as Bindings;
}

/**
 * Run `fn`, keeping what it logged through console.log and console.warn apart from what it logged
 * through console.error, so a test can tell a routine line from an error line. Observation only;
 * the three functions are restored whatever happens.
 */
async function loggedByLevel(
  fn: () => Promise<void>,
): Promise<{ lines: string[]; errors: string[] }> {
  const lines: string[] = [];
  const errors: string[] = [];
  const { log, warn, error } = console;
  const into =
    (to: string[]) =>
    (...args: unknown[]) =>
      void to.push(args.map(String).join(" "));
  console.log = into(lines);
  console.warn = into(lines);
  console.error = into(errors);
  try {
    await fn();
  } finally {
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
  return { lines, errors };
}

/** Fire `scheduled()` with the mirror's cron and count its job handoffs and ledger finalization. */
async function fire(
  environment: string,
): Promise<{ jobWaits: number; ledgerFinishes: number; lines: string[]; errors: string[] }> {
  const handed: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void handed.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  const event = { cron: MESH_SYNC_CRON, scheduledTime: NOW.getTime() } as ScheduledEvent;
  const { lines, errors } = await loggedByLevel(async () => {
    await worker.scheduled(event, env(environment), ctx);
    // The wrapper registers finishTick last, after the scheduled handler returns.
    const finishTick = handed.pop();
    expect(finishTick).toBeDefined();
    await Promise.allSettled([...handed, finishTick]);
  });
  const ledgerFinishes = await rows(
    "SELECT COUNT(*) AS n FROM scheduled_tick_runs WHERE finished_at IS NOT NULL",
  );
  return { jobWaits: handed.length, ledgerFinishes, lines, errors };
}

async function syncRow(): Promise<unknown> {
  // Rows only: a result's `meta` carries a duration that differs from call to call.
  return (await db.prepare("SELECT * FROM mesh_sync_state").all()).results;
}

async function rows(sql: string): Promise<number> {
  const row = await db.prepare(sql).first<{ n: number }>();
  return row?.n ?? -1;
}

describe("scheduled() with the mirror's cron", () => {
  test("in production: one job handoff and one ledger finish, with the 14-record load refused under the production floors", async () => {
    const { jobWaits, ledgerFinishes, lines, errors } = await fire("production");
    expect(ledgerFinishes).toBe(1);
    expect(jobWaits).toBe(1);
    expect(refusedHosts).toEqual([]);

    const state = await readMeshMirrorState(db);
    expect(state.active).toBeNull();
    expect(state.loading).toBeNull();
    expect(state.sync.refused).toMatchObject({
      year: YEAR,
      lastModified: LAST_MODIFIED,
      etag: ETAG,
      at: NOW.toISOString(),
    });
    expect(state.sync.lastCheckOkAt).toBe(NOW.toISOString());
    expect(lines[0]).toBe("[mesh-sync] start");
    const summary =
      "[mesh-sync] steps=2 last=activation_refused freshness=empty reasons=none alerted=none";
    expect(errors).toContain(summary);
    expect(lines).not.toContain(summary);
    expect(nlm.log.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      `GET /desc${YEAR}.gz`,
      `HEAD /desc${YEAR}.gz`,
      `HEAD /desc${YEAR + 1}.gz`,
    ]);
  });

  for (const environment of ["staging", "development", "test"]) {
    test(`in ${environment}: one ledger finish, no job handoff, request or MeSH write`, async () => {
      const before = await syncRow();
      const { jobWaits, ledgerFinishes } = await fire(environment);
      expect(ledgerFinishes).toBe(1);
      expect(jobWaits).toBe(0);
      expect(nlm.log).toHaveLength(0);
      expect(refusedHosts).toEqual([]);
      expect(await rows("SELECT COUNT(*) AS n FROM mesh_releases")).toBe(0);
      expect(await rows("SELECT COUNT(*) AS n FROM audit_log")).toBe(0);
      expect(await syncRow()).toEqual(before);
    });
  }
});

describe("runMeshSyncCron", () => {
  test("loads and activates the fixture in one run at 5 records a chunk, then idles", async () => {
    const r = await runMeshSyncCron(env("production"), {
      now: NOW,
      floors: TEST_FLOORS,
      chunkDescriptors: 5,
    });
    expect(r).toEqual({
      steps: 5,
      last: "idle",
      freshness: { status: "current", reasons: [] },
      alerted: [],
    });
    expect(nlm.log.filter((q) => q.method === "GET")).toHaveLength(3);
    expect((await readMeshMirrorState(db)).active?.descriptorCount).toBe(14);
  });

  test("stops after 4 chunk steps, and the next run finishes the load", async () => {
    const opts = { now: NOW, floors: TEST_FLOORS, chunkDescriptors: 3 };
    const first = await runMeshSyncCron(env("production"), opts);
    expect(first).toMatchObject({ steps: 5, last: "loaded_chunk" });
    expect(nlm.log.filter((q) => q.method === "GET")).toHaveLength(4);
    expect((await readMeshMirrorState(db)).loading?.cursor).toBe(12);

    const second = await runMeshSyncCron(env("production"), opts);
    expect(second).toMatchObject({
      steps: 2,
      last: "idle",
      freshness: { status: "current", reasons: [] },
    });
    expect((await readMeshMirrorState(db)).active?.descriptorCount).toBe(14);
  });

  test("stops at a failed check after one step", async () => {
    nlm.headStatus.set(YEAR, 503);
    nlm.headStatus.set(YEAR + 1, 503);
    const r = await runMeshSyncCron(env("production"), { now: NOW, floors: TEST_FLOORS });
    expect(r).toMatchObject({ steps: 1, last: "failed", freshness: { status: "empty" } });
    expect(nlm.log.filter((q) => q.method === "HEAD")).toHaveLength(2);
  });

  test("refuses outside production on its own", async () => {
    expect(await runMeshSyncCron(env("staging"), { now: NOW })).toBeNull();
    expect(nlm.log).toHaveLength(0);
  });
});

/** One approved admin, the only recipient of the run's alert. */
async function seedAdmin(): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified)
       VALUES ('meshcronadmin', 'mesh-cron-admin@example.org', 'x', 'approved', 'admin', 1)`,
    )
    .run();
}

/** Production, with a recording EMAIL binding and nothing else. */
function mailingEnv(): Bindings {
  return {
    ...env("production"),
    EMAIL: CAPTURE_EMAIL,
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
  } as Bindings;
}

async function alertRows(): Promise<number> {
  return rows("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'mesh_mirror_alert'");
}

describe("the run's alert", () => {
  test("is evaluated before the steps: a run that never finishes its first step has already mailed", async () => {
    await seedAdmin();
    // An earlier run attempted a check and opened a load that has not been written to for 3 days.
    const threeDaysAgo = new Date(NOW.getTime() - 3 * 24 * 60 * 60 * 1000);
    await writeMeshSyncState(db, { lastCheckAt: threeDaysAgo.toISOString() }, threeDaysAgo);
    await beginMeshGeneration(
      db,
      {
        meshYear: YEAR,
        url: `${nlm.url}/desc${YEAR}.gz`,
        lastModified: LAST_MODIFIED,
        etag: ETAG,
      },
      threeDaysAgo,
    );
    nlm.getOverride = { stall: "headers" };
    await withMailCapture(async (calls) => {
      const run = runMeshSyncCron(mailingEnv(), { now: NOW });
      // The chunk's GET stalls, as a run the platform ends mid-load would stop there.
      for (let i = 0; i < 500 && !nlm.log.some((q) => q.method === "GET"); i++) {
        await Bun.sleep(10);
      }
      expect(nlm.log.some((q) => q.method === "GET")).toBe(true);
      expect(subjects(calls)).toEqual(["[NEMAR] MeSH mirror: The MeSH mirror serves no release"]);
      expect(await alertRows()).toBe(1);
      nlm.releaseStalled();
      const r = await run;
      // The second evaluation finds this week's claim and mails nothing more.
      expect(r).toMatchObject({ steps: 1, last: "failed", alerted: ["empty"] });
      expect(subjects(calls)).toHaveLength(1);
    });
    expect(await alertRows()).toBe(1);
  });

  test("a run whose check fails on an empty mirror mails the admins under mesh_alerts", async () => {
    await seedAdmin();
    nlm.headStatus.set(YEAR, 503);
    nlm.headStatus.set(YEAR + 1, 503);
    const { r, sent } = await withMailCapture(async (calls) => {
      // Before the steps no check has been attempted, so only the evaluation after them mails.
      const r = await runMeshSyncCron(mailingEnv(), { now: NOW });
      return { r, sent: subjects(calls) };
    });
    expect(r).toMatchObject({ steps: 1, last: "failed", alerted: ["empty"] });
    expect(sent).toEqual(["[NEMAR] MeSH mirror: The MeSH mirror serves no release"]);
    expect(await alertRows()).toBe(1);
    expect(refusedHosts).toEqual([]);
  });
});
