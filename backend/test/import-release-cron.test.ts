/**
 * The held-mirror release sweep's own cron (ADR 0156): the REAL `scheduled()` entry point fired
 * with `HELD_IMPORT_SWEEP_CRON` ("15,45 * * * *") and with the auto-import tick (`AUTO_IMPORT_CRON`),
 * on bun:sqlite behind `realD1` with every migration applied and one held mirror request the sweep
 * would release (a complete import whose data check covers the screened commit, a clean screen).
 *
 * The sweep is observed by what it leaves in the database: it stamps `auto_release_tried_at` on
 * every request it tries, and the release it starts writes its audit row (`RELEASE_AUDIT_ACTION`)
 * and dispatches `approve-publication`. GitHub is a `Bun.serve()` stand-in for api.github.com
 * (NEMAR_GITHUB_API_URL) answering `main`'s head and recording each dispatch; a fence on `fetch`
 * answers every other host 503 and records it, so a job of the tick reaches nothing real.
 *
 * `scheduled()` receives a recording `ctx` whose `waitUntil` collects the promises it is handed:
 * the ledger finalizer hands it one, and the sweep adds one in production. The daily section hands
 * it many, so these counts pin the early return and production guard.
 *
 * MUTATIONS (each fails a test below): move the `sweepHeldImports` call back into the tick's
 * branch (the production test finds no stamp and the tick test finds one); drop the production
 * guard of the sweep's branch (the staging test counts an extra `waitUntil`); drop the branch's early
 * `return` (extra `waitUntil` calls); drop either heartbeat (missing ledger row). The wiring and
 * committed triggers are pinned in `cron-sweep-wiring.test.ts`.
 *
 * CI TIER: unit-pure. bun:sqlite in memory and a loopback stand-in; nothing is spawned.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import worker from "../src/index";
import { AUTO_IMPORT_CRON } from "../src/services/auto-import";
import { HELD_IMPORT_SWEEP_CRON, RELEASE_AUDIT_ACTION } from "../src/services/import-release";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { SCREENED_HEAD, markScreen } from "./helpers/identifier-screen";

const DATASET = "on000611";
const NOW = new Date("2026-12-03T12:15:00Z");
/** The tick's jobs run against an empty database and a fenced network; they settle well inside this. */
const SETTLE_TIMEOUT_MS = 20_000;

let server: Server;
let dispatches: string[] = [];
let ciReads: string[] = [];
let contentReads = 0;
let missingEthics = false;
let offHost: string[] = [];
let db: Database;
let requestId: number;
const realFetch = globalThis.fetch;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (req.method === "POST" && p === "/repos/nemarDatasets/.github/dispatches") {
        dispatches.push(((await req.json()) as { event_type: string }).event_type);
        return new Response(null, { status: 204 });
      }
      if (/^\/repos\/nemarDatasets\/[^/]+\/git\/ref\/heads\/main$/.test(p)) {
        return Response.json({
          ref: "refs/heads/main",
          object: { sha: SCREENED_HEAD, type: "commit" },
        });
      }
      if (p.endsWith("/actions/workflows/bids-validation.yml/runs")) {
        ciReads.push(p);
        return Response.json({ workflow_runs: [{ status: "completed", conclusion: "success" }] });
      }
      if (p.endsWith("/contents/dataset_description.json")) {
        contentReads++;
        return Response.json({
          encoding: "base64",
          content: btoa(
            JSON.stringify({
              Name: "A sufficiently descriptive dataset title",
              Authors: ["Ada Lovelace"],
              EthicsApprovals: missingEthics ? [] : ["Approved by the institutional review board"],
            }),
          ),
        });
      }
      if (p.includes("/contents/README")) contentReads++;
      return new Response("not found", { status: 404 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${server.port}`;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const host = new URL(req.url).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") {
      offHost.push(host);
      return Promise.resolve(new Response("refused by the test", { status: 503 }));
    }
    return realFetch(req);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  server.stop(true);
});

beforeEach(() => {
  db = freshDb();
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES ('nemaradmin', 'nemaradmin@example.org', 'x', 'approved', 'admin', 1)`,
  );
  const importerId = db
    .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'nemaradmin'")
    .get()?.id as number;
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox,
                           github_repo, source)
     VALUES (?, 'A mirrored dataset', ?, 'active', 'private', 0, ?, 'openneuro')`,
    [DATASET, importerId, `nemarDatasets/${DATASET}`],
  );
  db.run(
    `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, attempt_started_at,
                              data_verified_at, data_verified_commit, data_verified_keys)
     VALUES (?, 'openneuro', 'ds000611', 'finalize', 'complete', datetime('now', '-1 hour'),
             datetime('now'), ?, 3)`,
    [DATASET, SCREENED_HEAD],
  );
  db.run(
    `INSERT INTO publication_requests (dataset_id, requested_by, status, requested_at, updated_at)
     VALUES (?, ?, 'requested', datetime('now', '-30 minutes'), datetime('now', '-30 minutes'))`,
    [DATASET, importerId],
  );
  requestId = db.query<{ id: number }, []>("SELECT MAX(id) AS id FROM publication_requests").get()
    ?.id as number;
  markScreen(db, requestId, DATASET, { status: "clean", head: SCREENED_HEAD });
});

afterEach(() => {
  dispatches = [];
  ciReads = [];
  contentReads = 0;
  missingEthics = false;
  offHost = [];
});

function env(environment: string): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: environment,
    GITHUB_ADMIN_PAT: "ghp_import_release_cron_test",
    PRESCREEN_CALLBACK_SECRET: "import-release-cron-secret",
    API_BASE_URL: "https://api.test.nemar.org",
  } as Bindings;
}

/** Fire `scheduled()` with `cron`, quietly; the promises it handed to `waitUntil`, all settled. */
async function fire(cron: string, environment: string): Promise<Promise<unknown>[]> {
  const handed: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void handed.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  const event = { cron, scheduledTime: NOW.getTime() } as ScheduledEvent;
  const { log, warn, error } = console;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  try {
    await worker.scheduled(event, env(environment), ctx);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(handed),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the handed jobs did not settle")),
          SETTLE_TIMEOUT_MS,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  } finally {
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
  return handed;
}

function triedAt(): string | null {
  return (
    db
      .query<{ t: string | null }, [number]>(
        "SELECT auto_release_tried_at AS t FROM publication_requests WHERE id = ?",
      )
      .get(requestId)?.t ?? null
  );
}

function releaseRows(): number {
  return (
    db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?")
      .get(RELEASE_AUDIT_ACTION)?.n ?? -1
  );
}

function releaseHeartbeats() {
  return db
    .query(
      `SELECT job_id, last_outcome FROM job_heartbeats
       WHERE job_id IN ('import-release-sweep', 'publication-pending-sweep', 'tick-import-release')
         AND last_outcome IS NOT NULL
       ORDER BY job_id`,
    )
    .all();
}

function releaseTicks() {
  return db
    .query("SELECT jobs, jobs_failed FROM scheduled_tick_runs WHERE cron = ?")
    .all(HELD_IMPORT_SWEEP_CRON);
}

describe("scheduled() and the release sweep's own cron", () => {
  test("the sweep's cron is not the tick's", () => {
    expect(HELD_IMPORT_SWEEP_CRON).toBe("15,45 * * * *");
    expect(HELD_IMPORT_SWEEP_CRON).not.toBe(AUTO_IMPORT_CRON);
  });

  test("in production, releases the held mirror and records the trigger and both release-cron jobs", async () => {
    const handed = await fire(HELD_IMPORT_SWEEP_CRON, "production");
    expect(handed).toHaveLength(2);
    expect(triedAt()).not.toBeNull();
    expect(releaseRows()).toBe(1);
    expect(dispatches).toEqual(["approve-publication"]);
    expect(offHost).toEqual([]);
    expect(releaseHeartbeats()).toEqual([
      { job_id: "import-release-sweep", last_outcome: "ok" },
      { job_id: "publication-pending-sweep", last_outcome: "ok" },
      { job_id: "tick-import-release", last_outcome: "ok" },
    ]);
    expect(releaseTicks()).toEqual([{ jobs: 2, jobs_failed: 0 }]);
  });

  for (const environment of ["staging", "development", "test"]) {
    test(`in ${environment}, its cron hands no job and leaves the request alone`, async () => {
      const handed = await fire(HELD_IMPORT_SWEEP_CRON, environment);
      expect(handed).toHaveLength(1);
      expect(triedAt()).toBeNull();
      expect(releaseRows()).toBe(0);
      expect(dispatches).toEqual([]);
      // These fixtures invoke a production-only trigger directly. Only the ledger finalizer runs.
      expect(releaseHeartbeats()).toEqual([{ job_id: "tick-import-release", last_outcome: "ok" }]);
      expect(releaseTicks()).toEqual([{ jobs: 0, jobs_failed: 0 }]);
    });
  }

  test("in production, the 30-minute tick no longer runs the sweep", async () => {
    const handed = await fire(AUTO_IMPORT_CRON, "production");
    // The tick still ran its own jobs, so the request was reachable and simply not swept.
    expect(handed.length).toBeGreaterThan(1);
    expect(triedAt()).toBeNull();
    expect(releaseRows()).toBe(0);
    expect(dispatches).not.toContain("approve-publication");
    // The registry check may seed first-seen rows, but it cannot report a release invocation.
    expect(releaseHeartbeats()).toEqual([]);
    expect(releaseTicks()).toEqual([]);
  }, 30_000);
});

function seedPending(
  id: string,
  reason = "bids_validation_pending",
  source: string | null = null,
): void {
  db.run(
    "INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, source) VALUES (?, ?, 1, ?, ?)",
    [id, id, `nemarDatasets/${id}`, source],
  );
  db.run(
    "INSERT INTO publication_requests (dataset_id, requested_by, status, block_reason, min_requirements_head) VALUES (?, 1, 'blocked', ?, ?)",
    [id, reason, "a".repeat(40)],
  );
}
function state(id: string): string | undefined {
  return db
    .query<{ status: string }, [string]>(
      "SELECT status FROM publication_requests WHERE dataset_id = ?",
    )
    .get(id)?.status;
}

describe("the release sweep's cron retries CI-pending publication requests", () => {
  test("caps releases, starts screens, and leaves other blocks alone", async () => {
    for (let i = 0; i < 12; i++)
      seedPending(
        `nm000${700 + i}`,
        i % 2 ? "bids_validation_in_progress" : "bids_validation_pending",
      );
    seedPending("nm000720", "min_requirements_failed");
    seedPending("nm000721", "bids_validation_failed");
    await fire(HELD_IMPORT_SWEEP_CRON, "production");
    expect(
      Array.from({ length: 12 }, (_, i) => state(`nm000${700 + i}`)).filter(
        (s) => s === "requested",
      ),
    ).toHaveLength(10);
    expect(dispatches.filter((d) => d === "run-identifier-screen")).toHaveLength(10);
    expect(state("nm000720")).toBe("blocked");
    expect(state("nm000721")).toBe("blocked");
    expect(ciReads.some((p) => /nm00072[01]/.test(p))).toBe(false);
    expect(
      db
        .query<{ last_outcome: string }, []>(
          "SELECT last_outcome FROM job_heartbeats WHERE job_id = 'publication-pending-sweep'",
        )
        .get()?.last_outcome,
    ).toBe("ok");
  }, 30_000);

  test("shares the gate budget across pending rows", async () => {
    missingEthics = true;
    for (let i = 0; i < 25; i++) seedPending(`nm000${700 + i}`);
    await fire(HELD_IMPORT_SWEEP_CRON, "production");
    // Each completed gate costs a head plus five file reads. 100 reads allow
    // sixteen verdicts and a partial seventeenth, not twenty-five verdicts.
    expect(
      db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM publication_requests WHERE block_reason = 'min_requirements_failed'",
        )
        .get()?.n,
    ).toBe(16);
    expect(contentReads).toBe(83);
    expect(dispatches).not.toContain("run-identifier-screen");
  }, 30_000);

  test("a pending mirror skips CI but an inconsistent mirror row keeps the gate", async () => {
    seedPending("on000700", "bids_validation_pending", "openneuro");
    seedPending("on000701", "bids_validation_pending", null);
    await fire(HELD_IMPORT_SWEEP_CRON, "production");
    expect(state("on000700")).toBe("requested");
    expect(state("on000701")).toBe("requested");
    expect(ciReads.some((p) => p.includes("/on000700/"))).toBe(false);
    expect(ciReads.some((p) => p.includes("/on000701/"))).toBe(true);
    expect(dispatches.filter((d) => d === "run-identifier-screen")).toHaveLength(2);
  }, 30_000);

  test("staging does not run the pending-publication job", async () => {
    seedPending("nm000700");
    await fire(HELD_IMPORT_SWEEP_CRON, "staging");
    expect(state("nm000700")).toBe("blocked");
    expect(ciReads).toEqual([]);
    expect(
      db
        .query<{ last_outcome: string | null }, []>(
          "SELECT last_outcome FROM job_heartbeats WHERE job_id = 'publication-pending-sweep'",
        )
        .get()?.last_outcome ?? null,
    ).toBeNull();
    expect(dispatches).not.toContain("run-identifier-screen");
  }, 30_000);
});
