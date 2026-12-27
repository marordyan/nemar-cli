/**
 * The heartbeat ledger through the real entry point (the ADR "Every scheduled job reports to one
 * heartbeat ledger"): `worker.scheduled` (`import worker from "../src/index"`), as the dev Worker, over a
 * real D1 (bun:sqlite with every migration applied, behind `realD1`) and a `ctx` that collects every
 * `waitUntil` promise, which each case then awaits. The ledger rows are read back from that database.
 *
 * On the dev Worker's 30-minute tick only auto-import runs, and its OpenNeuro read is never reached:
 * the switch is off (case 1), the emergency brake query fails (case 2) or the brake refuses (case 3). A fault is
 * injected with `interceptingD1`, which throws D1's own error text ahead of the real statement. The
 * system clock is pinned, so no assertion waits on time.
 *
 * Its own file, not `heartbeat.test.ts`: importing the entry point pulls every backend module into the
 * test type check, which `heartbeat.test.ts` is listed in (`backend/tsconfig.test.json`).
 *
 * MUTATIONS (each fails a case below): export `guardD1Handlers(workerHandlers)` from the entry point
 * again (every case); drop `beat` from the auto-import site (cases 1 to 3); drop `tick-mesh` from the
 * registry (case 4). Drop the finalization log or swallow the ledger's waitUntil error (error cases).
 *
 * CI TIER: unit-pure. A D1 in memory; no request leaves loopback.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import worker from "../src/index";
import { __setD1GuardTimingForTests } from "../src/lib/d1-guard";
import { AUTO_IMPORT_GATE_QUERY } from "../src/services/auto-import";
import type { JobHeartbeatRow, ScheduledTickRunRow } from "../src/services/heartbeat";
import type { Bindings } from "../src/types/bindings";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";

const HALF_HOUR = "*/30 * * * *";
const MESH = "20 5 * * *";
const START = Date.parse("2026-12-04T10:30:00Z");

let db: Database;
let clockMs: number;
let waits: Promise<unknown>[];

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    waits.push(p);
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

beforeEach(() => {
  db = freshDb();
  clockMs = START;
  waits = [];
  __setD1GuardTimingForTests({ sleep: async () => {}, random: () => 0 });
});

afterAll(() => {
  __setD1GuardTimingForTests();
  setSystemTime();
});

function envOf(DB: D1Database, extra: Partial<Bindings> = {}): Bindings {
  return { DB, ENVIRONMENT: "development", ...extra } as unknown as Bindings;
}

/** Awaits every `waitUntil` job, the ones registered while waiting included. */
async function drain(): Promise<void> {
  for (let done = 0; done < waits.length; ) {
    const batch = waits.slice(done);
    done = waits.length;
    await Promise.all(batch);
  }
}

/** `worker.scheduled` with the system clock, which the entry point's ledger reads, pinned at `clockMs`. */
async function fire(cron: string, env: Bindings, context = ctx): Promise<void> {
  setSystemTime(new Date(clockMs));
  try {
    try {
      await worker.scheduled({ cron, scheduledTime: clockMs } as ScheduledEvent, env, context);
    } finally {
      await drain();
    }
  } finally {
    setSystemTime();
  }
}

function heartbeat(id: string): JobHeartbeatRow | null {
  return db
    .query<JobHeartbeatRow, [string]>("SELECT * FROM job_heartbeats WHERE job_id = ?")
    .get(id);
}

function heartbeatIds(): string[] {
  return db
    .query<{ job_id: string }, []>("SELECT job_id FROM job_heartbeats ORDER BY job_id")
    .all()
    .map((r) => r.job_id);
}

function ticks(): ScheduledTickRunRow[] {
  return db.query<ScheduledTickRunRow, []>("SELECT * FROM scheduled_tick_runs ORDER BY id").all();
}

describe("worker.scheduled as the dev Worker", () => {
  test("(1) */30 with AUTO_IMPORT_ENABLED unset: auto-import and tick-30m are ok, and the tick row is finished with the ledger's own statements", async () => {
    await logged(() => fire(HALF_HOUR, envOf(realD1(db))));
    expect(heartbeat("auto-import")).toMatchObject({
      source: "worker",
      last_outcome: "ok",
      last_ok_at: "2026-12-04 10:30:00",
      consecutive_failures: 0,
    });
    expect(heartbeat("tick-30m")).toMatchObject({ last_outcome: "ok", consecutive_failures: 0 });
    // The dev Worker runs no production-only job.
    expect(heartbeatIds()).toEqual(["auto-import", "tick-30m"]);
    const [row] = ticks();
    expect(ticks()).toHaveLength(1);
    expect(row).toMatchObject({
      cron: HALF_HOUR,
      finished_at: "2026-12-04 10:30:00",
      jobs: 1,
      jobs_failed: 0,
    });
    // The start's batch (its row and tick-30m) and the job's upsert, at least.
    expect(row?.d1_statements).toBeGreaterThanOrEqual(3);
  });

  test.each(["read-only", "full"] as const)(
    "%s maintenance: auto-import does not run and its row is not written, and the tick still finishes (#3310)",
    async (mode) => {
      const lines = await logged(() =>
        fire(HALF_HOUR, envOf(realD1(db), { MAINTENANCE_MODE: mode })),
      );
      expect(lines).toContain("[maintenance] skipped job=auto-import");
      expect(heartbeat("auto-import")).toBeNull();
      expect(heartbeat("tick-30m")).toMatchObject({ last_outcome: "ok" });
      expect(ticks()[0]).toMatchObject({ jobs: 0, jobs_failed: 0 });
    },
  );

  test("(2) and (3) the brake query fails: auto-import is failed and its own line is logged; then the brake refuses: ok again", async () => {
    // D1's own text for a missing table, thrown ahead of the real gate statement, so the tick fails
    // before any request could leave loopback.
    let brakeRead = false;
    const failing = interceptingD1(realD1(db), (sql) => {
      if (sql === AUTO_IMPORT_GATE_QUERY) {
        brakeRead = true;
        throw new Error("D1_ERROR: no such table: audit_log: SQLITE_ERROR");
      }
    });
    const on = {
      AUTO_IMPORT_ENABLED: "true",
      AUTO_IMPORT_MIN_INTERVAL_MIN: "30",
    } satisfies Partial<Bindings>;

    const lines = await logged(() => fire(HALF_HOUR, envOf(failing, on)));
    expect(brakeRead).toBe(true);
    expect(heartbeat("auto-import")).toMatchObject({
      last_outcome: "failed",
      last_error: "Error",
      consecutive_failures: 1,
      last_ok_at: null,
      last_failed_at: "2026-12-04 10:30:00",
    });
    expect(lines.some((l) => l.startsWith("[auto-import] tick failed:"))).toBe(true);
    expect(ticks()[0]).toMatchObject({ jobs: 1, jobs_failed: 1 });

    // A dispatch twenty minutes before the next tick: the brake refuses, so nothing is discovered over
    // the network.
    db.query(
      "INSERT INTO audit_log (timestamp, action, resource_id) VALUES ('2026-12-04 10:40:00', 'auto_import_dispatch', 'ds000001')",
    ).run();
    clockMs += 30 * 60_000;
    const gated = await logged(() => fire(HALF_HOUR, envOf(realD1(db), on)));
    expect(gated.some((l) => l.startsWith("[auto-import] braked:"))).toBe(true);
    expect(heartbeat("auto-import")).toMatchObject({
      last_outcome: "ok",
      consecutive_failures: 0,
      last_ok_at: "2026-12-04 11:00:00",
      last_failed_at: "2026-12-04 10:30:00",
      last_error: "Error",
    });
    expect(ticks().map((t) => [t.jobs, t.jobs_failed])).toEqual([
      [1, 1],
      [1, 0],
    ]);
  });

  test("a finishTick waitUntil failure preserves the scheduled handler's own error", async () => {
    const handlerError = new RangeError("job waitUntil refused");
    const finishError = new TypeError("ledger waitUntil refused");
    const rejectingCtx = {
      ...ctx,
      waitUntil(p: Promise<unknown>) {
        waits.push(p);
        throw waits.length === 1 ? handlerError : finishError;
      },
    };
    const lines = await logged(async () => {
      await expect(fire(HALF_HOUR, envOf(realD1(db)), rejectingCtx)).rejects.toBe(handlerError);
    });
    expect(waits).toHaveLength(2);
    expect(lines).toContain(
      "[heartbeat] tick finalization waitUntil failed tick=*/30 * * * * error=TypeError",
    );
  });

  test("a finishTick waitUntil failure reaches the caller when the scheduled handler succeeds", async () => {
    const finishError = new TypeError("ledger waitUntil refused");
    const rejectingCtx = {
      ...ctx,
      waitUntil(p: Promise<unknown>) {
        waits.push(p);
        if (waits.length === 2) throw finishError;
      },
    };
    await logged(async () => {
      await expect(fire(HALF_HOUR, envOf(realD1(db)), rejectingCtx)).rejects.toBe(finishError);
    });
    expect(waits).toHaveLength(2);
    expect(heartbeat("auto-import")).toMatchObject({ last_outcome: "ok" });
  });

  test("(4) the MeSH trigger on the dev Worker: its tick row and tick-mesh, and no mesh-sync row (the job is production-only)", async () => {
    await logged(() => fire(MESH, envOf(realD1(db))));
    expect(heartbeatIds()).toEqual(["tick-mesh"]);
    expect(ticks()).toHaveLength(1);
    expect(ticks()[0]).toMatchObject({
      cron: MESH,
      finished_at: "2026-12-04 10:30:00",
      jobs: 0,
      jobs_failed: 0,
    });
  });
});
