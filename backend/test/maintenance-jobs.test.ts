/**
 * Which scheduled jobs run while MAINTENANCE_MODE is on (#3310), through the real `beat`.
 *
 * CI TIER: unit-pure. A D1 in memory; no network.
 */

import { expect, test } from "bun:test";
import worker from "../src/index";
import { adminRoutes } from "../src/routes/admin";
import { MAINTENANCE_JOBS } from "../src/services/cron-safety";
import { MaintenanceSkip, beat, heartbeatHandlers } from "../src/services/heartbeat";
import { HEARTBEAT_REGISTRY } from "../src/services/heartbeat-registry";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";

/** Runs `ids` as jobs of one tick and returns those whose work ran. */
async function ran(ids: string[], mode?: string): Promise<string[]> {
  const done: string[] = [];
  const waits: Promise<unknown>[] = [];
  const handlers = heartbeatHandlers({
    scheduled: async () => {
      for (const id of ids) {
        beat(id, () => done.push(id)).catch((err) => {
          if (!(err instanceof MaintenanceSkip)) throw err;
        });
      }
    },
  } as unknown as Parameters<typeof heartbeatHandlers>[0]);
  await logged(async () => {
    await handlers.scheduled(
      { cron: "*/30 * * * *", scheduledTime: 0 } as ScheduledEvent,
      { DB: realD1(freshDb()), MAINTENANCE_MODE: mode } as unknown as Bindings,
      { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext,
    );
    await Promise.all(waits);
  });
  return done;
}

const WORKER_JOBS = HEARTBEAT_REGISTRY.filter(
  ({ id, source }) => source === "worker" && !id.startsWith("tick-"),
).map(({ id }) => id);

test("every id in the list is a registered Worker job", () => {
  expect([...MAINTENANCE_JOBS].filter((id) => !WORKER_JOBS.includes(id))).toEqual([]);
});

test("maintenance runs the listed jobs and nothing else; off runs all", async () => {
  for (const mode of ["read-only", "full"]) {
    expect((await ran(WORKER_JOBS, mode)).sort()).toEqual([...MAINTENANCE_JOBS].sort());
  }
  expect(await ran(WORKER_JOBS)).toEqual(WORKER_JOBS);
});

test("a skipped job with no .catch does not reject waitUntil, and a real failure still does", async () => {
  const outcome = async (work: () => Promise<unknown>) => {
    const waits: Promise<unknown>[] = [];
    const handlers = heartbeatHandlers({
      scheduled: async (_event: ScheduledEvent, _env: Bindings, ctx: ExecutionContext) => {
        ctx.waitUntil(work());
      },
    } as unknown as Parameters<typeof heartbeatHandlers>[0]);
    await handlers.scheduled(
      { cron: "*/30 * * * *", scheduledTime: 0 } as ScheduledEvent,
      { DB: realD1(freshDb()), MAINTENANCE_MODE: "read-only" } as unknown as Bindings,
      { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext,
    );
    return (await Promise.allSettled(waits)).map((r) => r.status);
  };
  await logged(async () => {
    expect(await outcome(() => beat("auto-import", () => 1))).not.toContain("rejected");
    expect(
      await outcome(() => beat("compute-cancel", () => Promise.reject(new Error("real")))),
    ).toContain("rejected");
  });
});

test("the production import tick skips its sweep and the publication sweep chained to it", async () => {
  const waits: Promise<unknown>[] = [];
  const lines = await logged(async () => {
    await worker.scheduled(
      { cron: "15,45 * * * *", scheduledTime: 0 } as ScheduledEvent,
      {
        DB: realD1(freshDb()),
        ENVIRONMENT: "production",
        MAINTENANCE_MODE: "read-only",
      } as unknown as Bindings,
      { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext,
    );
    for (let done = 0; done < waits.length; ) {
      const batch = waits.slice(done);
      done = waits.length;
      await Promise.all(batch);
    }
  });
  expect(lines).toContain("[maintenance] skipped job=import-release-sweep");
  expect(lines).toContain("[maintenance] skipped job=publication-pending-sweep");
});

test("the real admin router keeps its publication-queue writes under /publish/", () => {
  // The middleware closes `/admin/publish/`; a route moved out of it would stay open in maintenance.
  const writes = adminRoutes.routes.filter(({ method }) => method === "POST").map((r) => r.path);
  for (const path of [
    "/publish/:id/approve",
    "/publish/:id/approve-dispatch",
    "/publish/:id/deny",
    "/publish/:id/identifier-screen",
    "/publish/:id/review/start",
    "/publish/acknowledge-batch",
    "/publish/screen-batches",
  ]) {
    expect(writes).toContain(path);
  }
});

test("no job that sends publication mail or starts a screen is in the list", () => {
  for (const id of [
    "auto-deny-digest",
    "auto-deny-resume",
    "identifier-screen-sweep",
    "identifier-sweep",
    "import-release-sweep",
    "publication-pending-sweep",
    "publication-review-sweep",
    "scheduled-cleanup",
  ]) {
    expect(WORKER_JOBS).toContain(id);
    expect(MAINTENANCE_JOBS.has(id)).toBe(false);
  }
});
