/**
 * Epic #775 Phase 2 — the auto-import engine; no pace cap since ADR 0158.
 *
 * No mocks: the pure decisions (brake, pick, id-map, timestamp parse) are tested
 * directly; the tick itself runs for real over the production schema in SQLite, with
 * a local Bun.serve stand-in for GitHub (the `NEMAR_GITHUB_API_URL` override) and
 * for OpenNeuro's GraphQL endpoint (discovery's injectable fetch, which only moves
 * the destination); the import-state callback that ends a lease is the real route.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { OPENNEURO_MIRROR_LAG_MARKER } from "../../shared/import-markers";
import webhooks from "../src/routes/webhooks";
import {
  AUTO_IMPORT_BACKOFF_STATE_QUERY,
  AUTO_IMPORT_GATE_QUERY,
  type FailedJobInfo,
  ORG_WORKFLOW_PATH,
  PER_DATASET_CONCURRENCY_GROUP,
  autoImportTick,
  decideAutoImportGate,
  mapToNemarId,
  parseSqliteUtc,
  pickEligibleDatasets,
  readBackoffState,
  resolveMinIntervalMs,
} from "../src/services/auto-import";
import { triggerOpenNeuroOnboard } from "../src/services/github";
import { buildOpenNeuroOnboardPayload } from "../src/services/github/dispatch";
import {
  IMPORT_RETRY_CANDIDATES_QUERY,
  LEASED_SOURCE_IDS_QUERY,
  retryCandidateInput,
  runDailyRetryTick,
} from "../src/services/import-retry";
import type { DiscoveredDataset } from "../src/services/openneuro-discovery";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const ds = (id: string): DiscoveredDataset => ({
  id,
  latestTag: "1.0.0",
  latestCreated: null,
  modalities: ["eeg"],
});
/** An emergency brake of 25 minutes, as an owner might set one (ADR 0158: none by default). */
const GATE_MS = 25 * 60 * 1000;

describe("mapToNemarId", () => {
  test("ds###### -> on######; rejects bad shapes", () => {
    expect(mapToNemarId("ds007964")).toBe("on007964");
    expect(mapToNemarId("ds000001")).toBe("on000001");
    expect(mapToNemarId("on007964")).toBeNull();
    expect(mapToNemarId("ds12345")).toBeNull();
    expect(mapToNemarId("")).toBeNull();
  });
});

describe("parseSqliteUtc", () => {
  test("parses SQLite datetime() (space, zoneless) as UTC, not local", () => {
    // 12:00:00 UTC -> known epoch; must NOT be shifted by the test machine's tz.
    expect(parseSqliteUtc("2026-06-17 12:00:00")).toBe(Date.parse("2026-06-17T12:00:00Z"));
    expect(parseSqliteUtc("2026-06-17T12:00:00Z")).toBe(Date.parse("2026-06-17T12:00:00Z"));
    expect(parseSqliteUtc(null)).toBeNull();
    expect(parseSqliteUtc("not-a-date")).toBeNull();
  });
});

describe("resolveMinIntervalMs (the emergency brake, ADR 0158)", () => {
  test("a positive AUTO_IMPORT_MIN_INTERVAL_MIN is a brake, in ms", () => {
    expect(resolveMinIntervalMs({ AUTO_IMPORT_MIN_INTERVAL_MIN: "45" })).toBe(45 * 60 * 1000);
    expect(resolveMinIntervalMs({ AUTO_IMPORT_MIN_INTERVAL_MIN: "90" })).toBe(90 * 60 * 1000);
  });
  test("unset, 0, or not a positive number means no brake at all", () => {
    expect(resolveMinIntervalMs({})).toBe(0);
    expect(resolveMinIntervalMs({ AUTO_IMPORT_MIN_INTERVAL_MIN: undefined })).toBe(0);
    expect(resolveMinIntervalMs({ AUTO_IMPORT_MIN_INTERVAL_MIN: "" })).toBe(0);
    expect(resolveMinIntervalMs({ AUTO_IMPORT_MIN_INTERVAL_MIN: "abc" })).toBe(0);
    expect(resolveMinIntervalMs({ AUTO_IMPORT_MIN_INTERVAL_MIN: "0" })).toBe(0);
    expect(resolveMinIntervalMs({ AUTO_IMPORT_MIN_INTERVAL_MIN: "-5" })).toBe(0);
  });
});

describe("decideAutoImportGate (the emergency brake, when one is set)", () => {
  const now = Date.parse("2026-06-17T12:00:00Z");
  test("never dispatched -> proceed", () => {
    expect(
      decideAutoImportGate({ lastDispatchAt: null, now, minIntervalMs: GATE_MS }).proceed,
    ).toBe(true);
  });
  test("a 25-minute brake: under 25 min since the last dispatch -> braked", () => {
    const last = "2026-06-17 11:50:00"; // 10 min ago
    expect(
      decideAutoImportGate({ lastDispatchAt: last, now, minIntervalMs: GATE_MS }).proceed,
    ).toBe(false);
  });
  test("a 25-minute brake: 25 min or more since the last dispatch -> proceed", () => {
    const last = "2026-06-17 11:30:00"; // 30 min ago (one cron tick)
    expect(
      decideAutoImportGate({ lastDispatchAt: last, now, minIntervalMs: GATE_MS }).proceed,
    ).toBe(true);
  });
  test("unparseable last -> proceed (fail open, don't stall forever)", () => {
    expect(
      decideAutoImportGate({ lastDispatchAt: "garbage", now, minIntervalMs: GATE_MS }).proceed,
    ).toBe(true);
  });
});

describe("pickEligibleDatasets", () => {
  const now = Date.parse("2026-06-17T12:00:00Z");
  const opts = { maxAttempts: 3, backoffMs: 6 * 60 * 60 * 1000, now };
  const recent = "2026-06-17 11:30:00"; // 30 min ago (within 6h backoff)
  const old = "2026-06-10 12:00:00"; // a week ago (past backoff)
  const ids = (list: DiscoveredDataset[]) => list.map((d) => d.id);

  test("every fresh dataset, in discovered order", () => {
    expect(ids(pickEligibleDatasets([ds("dsA"), ds("dsB"), ds("dsC")], new Map(), opts))).toEqual([
      "dsA",
      "dsB",
      "dsC",
    ]);
  });

  test("fresh before a failed candidate", () => {
    const jobInfo: FailedJobInfo = new Map([["dsA", { autoAttempts: 1, updatedAt: old }]]);
    expect(ids(pickEligibleDatasets([ds("dsA"), ds("dsB")], jobInfo, opts))).toEqual([
      "dsB",
      "dsA",
    ]);
  });

  test("failed candidate in backoff is excluded", () => {
    const jobInfo: FailedJobInfo = new Map([["dsA", { autoAttempts: 1, updatedAt: recent }]]);
    expect(pickEligibleDatasets([ds("dsA")], jobInfo, opts)).toEqual([]);
  });

  test("failed candidate at the retry cap is excluded (bounded)", () => {
    const jobInfo: FailedJobInfo = new Map([["dsA", { autoAttempts: 3, updatedAt: old }]]);
    expect(pickEligibleDatasets([ds("dsA")], jobInfo, opts)).toEqual([]);
  });

  test("among only-failed candidates, the oldest failure (past backoff) comes first", () => {
    const jobInfo: FailedJobInfo = new Map([
      ["dsA", { autoAttempts: 1, updatedAt: "2026-06-12 12:00:00" }],
      ["dsB", { autoAttempts: 1, updatedAt: "2026-06-10 12:00:00" }], // older
    ]);
    expect(ids(pickEligibleDatasets([ds("dsA"), ds("dsB")], jobInfo, opts))).toEqual([
      "dsB",
      "dsA",
    ]);
  });

  test("empty candidates -> none", () => {
    expect(pickEligibleDatasets([], new Map(), opts)).toEqual([]);
  });
});

describe("triggerOpenNeuroOnboard, which dispatchOnboard wraps (injected fetch, real Response)", () => {
  function capturing(): { fetchImpl: typeof fetch; body: () => Record<string, unknown> } {
    let captured: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), init: init ?? {} };
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    return {
      fetchImpl,
      body: () => {
        const cap = captured as unknown as { url: string; init: RequestInit };
        expect(cap.url).toMatch(/\/repos\/nemarDatasets\/\.github\/dispatches$/);
        expect(cap.init.method).toBe("POST");
        return JSON.parse(cap.init.body as string);
      },
    };
  }

  test("POSTs the onboard-openneuro repository_dispatch with the ids", async () => {
    let captured: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), init: init ?? {} };
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    await triggerOpenNeuroOnboard("ds007964", "tok123", { fetchImpl });

    expect(captured).not.toBeNull();
    const cap = captured as unknown as { url: string; init: RequestInit };
    expect(cap.url).toMatch(/\/repos\/nemarDatasets\/\.github\/dispatches$/);
    expect(cap.init.method).toBe("POST");
    expect((cap.init.headers as Record<string, string>).Authorization).toBe("Bearer tok123");
    const body = JSON.parse(cap.init.body as string);
    expect(body.event_type).toBe("onboard-openneuro");
    expect(body.client_payload.openneuro_ids).toBe("ds007964");
  });

  test("the discovered tag rides in the payload (ADR 0111 decision 10)", async () => {
    const c = capturing();
    await triggerOpenNeuroOnboard("ds004362", "tok", { tag: "1.0.1", fetchImpl: c.fetchImpl });
    expect(c.body().client_payload).toEqual({ openneuro_ids: "ds004362", openneuro_tag: "1.0.1" });
  });

  test("no tag, no key: the retry engine's dispatch, and an older workflow's shape", async () => {
    for (const tag of [undefined, null]) {
      const c = capturing();
      await triggerOpenNeuroOnboard("ds004362", "tok", { tag, fetchImpl: c.fetchImpl });
      expect(c.body().client_payload).toEqual({ openneuro_ids: "ds004362" });
    }
  });

  test("a malformed tag is left out rather than sent: the import resolves the latest itself", () => {
    for (const tag of ["", "1.0.0; rm -rf /", "-x", "../main", "1..2", "a/b", "x".repeat(65)]) {
      expect(buildOpenNeuroOnboardPayload("ds004362", tag).client_payload).toEqual({
        openneuro_ids: "ds004362",
      });
    }
    expect(buildOpenNeuroOnboardPayload("ds004362", "00001").client_payload.openneuro_tag).toBe(
      "00001",
    );
  });

  test("non-2xx throws", async () => {
    const fetchImpl = (async () =>
      new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
    await expect(triggerOpenNeuroOnboard("ds1", "tok", { fetchImpl })).rejects.toThrow(/HTTP 403/);
  });
});

describe("AUTO_IMPORT_GATE_QUERY against a real audit_log", () => {
  // Regression guard: the column is `timestamp` (migration 0001), not
  // `created_at` -- the wrong name made the gate query throw and the tick never
  // fire. Run the real query against the real audit_log shape.
  test("reads the latest auto_import_dispatch timestamp and feeds the brake", () => {
    const db = freshDb();
    db.run(
      "INSERT INTO audit_log (timestamp, action, resource_id) VALUES ('2026-06-17 10:00:00','auto_import_dispatch','ds1'), ('2026-06-17 11:00:00','other','x')",
    );
    const row = db.query(AUTO_IMPORT_GATE_QUERY).get() as { timestamp: string } | null;
    expect(row?.timestamp).toBe("2026-06-17 10:00:00"); // the dispatch row, not 'other'
    const gate = decideAutoImportGate({
      lastDispatchAt: row?.timestamp ?? null,
      now: Date.parse("2026-06-17T12:00:00Z"),
      minIntervalMs: GATE_MS,
    });
    expect(gate.proceed).toBe(true); // 120 min elapsed >= 25 min gate
  });
});

describe("migration 0047: import_jobs.auto_attempts", () => {
  const migrations = join(import.meta.dir, "../src/db/migrations");
  const migration = "0047_import_jobs_auto_attempts.sql";
  const earlierMigrations = readdirSync(migrations)
    .filter((file) => file.endsWith(".sql") && file < migration)
    .sort();
  const migrationSql = readFileSync(join(migrations, migration), "utf8");

  test("column defaults 0 and increments", () => {
    const db = freshDb(earlierMigrations);
    db.exec(migrationSql);
    db.run(
      "INSERT INTO import_jobs (dataset_id, source, source_id, status) VALUES ('on1','openneuro','ds1','failed')",
    );
    const before = db
      .query("SELECT auto_attempts FROM import_jobs WHERE dataset_id='on1'")
      .get() as {
      auto_attempts: number;
    };
    expect(before.auto_attempts).toBe(0);
    db.run("UPDATE import_jobs SET auto_attempts = auto_attempts + 1 WHERE dataset_id='on1'");
    const after = db
      .query("SELECT auto_attempts FROM import_jobs WHERE dataset_id='on1'")
      .get() as {
      auto_attempts: number;
    };
    expect(after.auto_attempts).toBe(1);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// The tick (ADR 0158): no pace cap, a lease per dispatch, back-off on rate signals
// ---------------------------------------------------------------------------

/** What the stand-in answers, set per test, and what it saw. */
const standIn = {
  queued: 0,
  queuedStatus: 200,
  /** Answers for the next dispatches, in order; 204 once empty. */
  dispatchStatuses: [] as Array<
    number | { status: number; headers?: Record<string, string>; body?: string }
  >,
  queuedAnswer: null as null | { status: number; headers?: Record<string, string>; body?: string },
  openNeuroStatus: 200,
  /** What OpenNeuro counts beyond what it lists: above 0, the scan is not exact. */
  uncounted: 0,
  fieldErrorPath: null as Array<string | number> | null,
  unusableSnapshots: [] as string[],
  outOfScopeId: null as string | null,
  unresolvedEdges: [] as (null | { node: Record<string, never> })[],
  /** The org copy of the workflow: the per-dataset group, the old one, or no file. */
  orgWorkflow: "per-dataset" as "per-dataset" | "old" | "missing",
  orgReads: 0,
  /** The OpenNeuro ids discovery lists. */
  listed: [] as string[],
  /** OpenNeuro ids of every dispatch GitHub accepted, in order. */
  sent: [] as string[],
  dispatchAttempts: 0,
  queueReads: 0,
};
let server: ReturnType<typeof Bun.serve>;
let base = "";

function resetStandIn(listed: string[]): void {
  standIn.queued = 0;
  standIn.queuedStatus = 200;
  standIn.dispatchStatuses = [];
  standIn.openNeuroStatus = 200;
  standIn.uncounted = 0;
  standIn.fieldErrorPath = null;
  standIn.unusableSnapshots = [];
  standIn.outOfScopeId = null;
  standIn.unresolvedEdges = [];
  standIn.orgWorkflow = "per-dataset";
  standIn.orgReads = 0;
  standIn.queuedAnswer = null;
  standIn.listed = listed;
  standIn.sent = [];
  standIn.dispatchAttempts = 0;
  standIn.queueReads = 0;
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/repos/nemarDatasets/.github/actions/runs") {
        standIn.queueReads++;
        expect(url.searchParams.get("status")).toBe("queued");
        const a = standIn.queuedAnswer;
        if (a) return new Response(a.body ?? "no", { status: a.status, headers: a.headers });
        if (standIn.queuedStatus !== 200)
          return new Response("no", { status: standIn.queuedStatus });
        return Response.json({ total_count: standIn.queued, workflow_runs: [] });
      }
      if (req.method === "POST" && url.pathname === "/repos/nemarDatasets/.github/dispatches") {
        standIn.dispatchAttempts++;
        const next = standIn.dispatchStatuses.shift() ?? 204;
        const answer = typeof next === "number" ? { status: next } : next;
        const body = (await req.json()) as { client_payload: { openneuro_ids: string } };
        if (answer.status !== 204) {
          return new Response(answer.body ?? "refused", {
            status: answer.status,
            headers: answer.headers,
          });
        }
        standIn.sent.push(body.client_payload.openneuro_ids);
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST" && url.pathname === "/graphql") {
        if (standIn.openNeuroStatus !== 200) {
          return new Response("busy", { status: standIn.openNeuroStatus });
        }
        const edges = [
          ...standIn.unresolvedEdges,
          ...standIn.listed.map((id) => ({
            node: {
              id,
              latestSnapshot: standIn.unusableSnapshots.includes(id)
                ? null
                : {
                    tag: "1.0.0",
                    created: id === standIn.outOfScopeId ? null : "2026-12-01T00:00:00.000Z",
                    summary: { modalities: [id === standIn.outOfScopeId ? "MRI" : "EEG"] },
                  },
            },
          })),
        ];
        return Response.json({
          errors: standIn.fieldErrorPath
            ? [{ message: "Not Found", path: standIn.fieldErrorPath }]
            : undefined,
          data: {
            datasets: {
              pageInfo: {
                count: edges.length + standIn.uncounted,
                hasNextPage: false,
                endCursor: null,
              },
              edges,
            },
          },
        });
      }
      if (
        req.method === "GET" &&
        url.pathname === `/nemarDatasets/.github/main/${ORG_WORKFLOW_PATH}`
      ) {
        standIn.orgReads++;
        expect(req.headers.get("authorization")).toBe("Bearer test-pat");
        if (standIn.orgWorkflow === "missing") {
          return new Response("404: Not Found", { status: 404 });
        }
        return new Response(
          standIn.orgWorkflow === "per-dataset"
            ? AUTHORING_WORKFLOW
            : AUTHORING_WORKFLOW.replace(
                `group: ${PER_DATASET_CONCURRENCY_GROUP}`,
                "group: onboard-openneuro-${{ github.ref }}",
              ),
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = base;
});

afterAll(() => {
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  server.stop(true);
});

/** Discovery's fetch, sent to the stand-in instead of openneuro.org. */
const openNeuroFetch = ((_input: string | URL | Request, init?: RequestInit) =>
  fetch(`${base}/graphql`, init)) as typeof fetch;

function tickEnv(db: Database, vars: Record<string, string> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "production",
    AUTO_IMPORT_ENABLED: "true",
    GITHUB_ADMIN_PAT: "test-pat",
    GITHUB_RAW_BASE: base,
    ...vars,
  } as unknown as Bindings;
}

/** The authoring copy of the workflow, which the org copy must match. */
const AUTHORING_WORKFLOW = readFileSync(
  join(import.meta.dir, "..", "..", ".github", "dataset-workflows", "onboard-openneuro.yml"),
  "utf8",
);

const FIVE = ["ds000001", "ds000002", "ds000003", "ds000004", "ds000005"];
const MIN = 60 * 1000;

function sqliteAt(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, "");
}

describe("autoImportTick dispatches every eligible dataset", () => {
  test("five eligible datasets give five dispatches in one tick, one id each, each attempt stamped", async () => {
    resetStandIn(FIVE);
    const db = freshDb();
    const r = await autoImportTick(tickEnv(db), { openNeuroFetch, now: Date.now() });

    expect(r.dispatched).toEqual(FIVE);
    expect(standIn.sent).toEqual(FIVE);
    const jobs = db
      .query("SELECT source_id, status, attempt_started_at FROM import_jobs ORDER BY source_id")
      .all() as { source_id: string; status: string; attempt_started_at: string | null }[];
    expect(jobs.map((j) => j.source_id)).toEqual(FIVE);
    for (const j of jobs) {
      expect(j.status).toBe("preparing");
      expect(j.attempt_started_at).not.toBeNull();
    }
    const leases = db
      .query("SELECT resource_id, details FROM audit_log WHERE action = 'auto_import_dispatch'")
      .all() as { resource_id: string; details: string }[];
    expect(leases.map((l) => l.resource_id)).toEqual(FIVE);
    for (const l of leases) {
      expect(JSON.parse(l.details).dispatched_until).toMatch(
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
      );
    }
  });

  test("the headroom bounds one tick: 38 queued leave room for two", async () => {
    resetStandIn(FIVE);
    standIn.queued = 38;
    const r = await autoImportTick(tickEnv(freshDb()), { openNeuroFetch, now: Date.now() });
    expect(r.dispatched).toEqual(["ds000001", "ds000002"]);
  });

  test("no brake by default; a positive AUTO_IMPORT_MIN_INTERVAL_MIN still brakes", async () => {
    resetStandIn(FIVE);
    const db = freshDb();
    db.run(
      "INSERT INTO audit_log (action, resource_id, details) VALUES ('auto_import_dispatch', 'ds000099', '{}')",
    );
    const braked = await autoImportTick(tickEnv(db, { AUTO_IMPORT_MIN_INTERVAL_MIN: "60" }), {
      openNeuroFetch,
      now: Date.now(),
    });
    expect(braked.skipped).toMatch(/^brake/);
    expect(standIn.dispatchAttempts).toBe(0);
    const free = await autoImportTick(tickEnv(db, { AUTO_IMPORT_MIN_INTERVAL_MIN: "0" }), {
      openNeuroFetch,
      now: Date.now(),
    });
    expect(free.dispatched).toEqual(FIVE);
  });

  test("a failed dispatch stops the tick; a 500 is no rate signal, so nothing backs off", async () => {
    resetStandIn(FIVE);
    standIn.dispatchStatuses = [204, 500];
    const db = freshDb();
    const r = await autoImportTick(tickEnv(db), { openNeuroFetch, now: Date.now() });
    expect(r.dispatched).toEqual(["ds000001"]);
    expect(standIn.dispatchAttempts).toBe(2);
    expect(r.backoff).toBeUndefined();
    expect(db.query(AUTO_IMPORT_BACKOFF_STATE_QUERY).get()).toBeNull();
  });

  test("a queue read that fails without a rate signal sends nothing and records nothing", async () => {
    resetStandIn(FIVE);
    standIn.queuedStatus = 500;
    const db = freshDb();
    const r = await autoImportTick(tickEnv(db), { openNeuroFetch, now: Date.now() });
    expect(r.skipped).toBe("queue unread");
    expect(standIn.dispatchAttempts).toBe(0);
    expect(db.query(AUTO_IMPORT_BACKOFF_STATE_QUERY).get()).toBeNull();
  });
});

describe("autoImportTick leases what it dispatched", () => {
  /** A failed first import of ds000007, failed 7 hours ago: past the tick's own six-hour backoff,
   *  never retried by the engine, and no dataset row, so it is a candidate of the tick AND of the
   *  fast first retry. Only the lease keeps the second from re-sending what the first sent. */
  function failedSevenHoursAgo(db: Database, now: number): void {
    const at = sqliteAt(now - 7 * 60 * MIN);
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, last_error,
                                updated_at, completed_at, workflow_run_url)
       VALUES ('on000007', 'openneuro', 'ds000007', 'copy', 'failed', 'stuck > 6h (scheduled sweep)',
               ?, ?, 'https://github.com/nemarDatasets/.github/actions/runs/1')`,
      [at, at],
    );
  }
  const leased = (db: Database, now: number) =>
    (db.query(LEASED_SOURCE_IDS_QUERY).all(sqliteAt(now)) as { resource_id: string }[]).map(
      (r) => r.resource_id,
    );

  test("a leased (queued) dataset is not re-sent, in the same tick or the next", async () => {
    resetStandIn(["ds000007"]);
    const db = freshDb();
    const now = Date.now();
    failedSevenHoursAgo(db, now);

    const first = await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(first.dispatched).toEqual(["ds000007"]);
    expect(first.retried).toBe(0);
    const second = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 30 * MIN });
    expect(second.dispatched).toEqual([]);
    expect(second.retried).toBe(0);
    expect(standIn.sent).toEqual(["ds000007"]);
    expect(leased(db, now + 30 * MIN)).toEqual(["ds000007"]);
  });

  test("a dispatch whose job write was lost is not re-sent while leased", async () => {
    resetStandIn(["ds000011"]);
    const db = freshDb();
    const now = Date.now();
    const first = await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(first.dispatched).toEqual(["ds000011"]);
    // The state a failed job write leaves: the dispatch went, no job row says so.
    db.run("DELETE FROM import_jobs WHERE source_id = 'ds000011'");
    const second = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 30 * MIN });
    expect(second.dispatched).toEqual([]);
    const after = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 181 * MIN });
    expect(after.dispatched).toEqual(["ds000011"]);
  });

  test("the lease ends at the run's first callback, and at dispatched_until", async () => {
    resetStandIn(["ds000007"]);
    const db = freshDb();
    const now = Date.now();
    failedSevenHoursAgo(db, now);
    await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(leased(db, now)).toEqual(["ds000007"]);
    // No callback yet: the lease runs to dispatched_until, three hours on.
    expect(leased(db, now + 179 * MIN)).toEqual(["ds000007"]);
    expect(leased(db, now + 181 * MIN)).toEqual([]);

    const app = new Hono();
    app.route("/webhooks", webhooks);
    const res = await app.request(
      "/webhooks/import-state",
      {
        method: "POST",
        headers: { "X-Webhook-Token": "tok", "Content-Type": "application/json" },
        body: JSON.stringify({
          dataset_id: "on000007",
          source: "openneuro",
          source_id: "ds000007",
          stage: "copy",
          status: "copying",
          shards_total: 8,
          workflow_run_url: "https://github.com/nemarDatasets/.github/actions/runs/2",
        }),
      },
      { DB: realD1(db), NEMAR_WEBHOOK_TOKEN: "tok", ENVIRONMENT: "test" } as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    expect(res.status).toBe(200);
    expect(leased(db, now)).toEqual([]);
  });
});

describe("autoImportTick backs off on rate signals, not on a pace", () => {
  test("41 queued runs stop dispatch until the back-off ends; the next tick with headroom clears it", async () => {
    resetStandIn(FIVE);
    standIn.queued = 41;
    const db = freshDb();
    const now = Date.now();
    const first = await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(first.skipped).toBe("backoff");
    expect(first.backoff).toEqual({ signal: "41 queued runs (> 40)", minutes: 15 });
    expect(standIn.dispatchAttempts).toBe(0);

    standIn.queued = 0;
    const during = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 10 * MIN });
    expect(during.skipped).toBe("backoff");
    expect(standIn.queueReads).toBe(1); // nothing is asked of GitHub while backing off

    const after = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 16 * MIN });
    expect(after.dispatched).toEqual(FIVE);
    const state = readBackoffState(db.query(AUTO_IMPORT_BACKOFF_STATE_QUERY).get() as never);
    expect(state).toEqual({ untilMs: null, lastMinutes: null });
  });

  test("a GitHub 429 on a dispatch backs off, doubling while it repeats; a 4xx leaves no lease", async () => {
    resetStandIn(FIVE);
    standIn.dispatchStatuses = [429];
    const db = freshDb();
    const now = Date.now();
    const first = await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(first.dispatched).toEqual([]);
    expect(first.backoff).toEqual({ signal: "github 429", minutes: 15 });

    standIn.dispatchStatuses = [429];
    const again = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 16 * MIN });
    expect(again.backoff).toEqual({ signal: "github 429", minutes: 30 });

    const during = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 40 * MIN });
    expect(during.skipped).toBe("backoff");
    // A refused dispatch queued no run, so it leaves no lease behind: all five go.
    const after = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 47 * MIN });
    expect(after.dispatched).toEqual(FIVE);
  });

  test("an OpenNeuro 503 backs off", async () => {
    resetStandIn(FIVE);
    standIn.openNeuroStatus = 503;
    const r = await autoImportTick(tickEnv(freshDb()), { openNeuroFetch, now: Date.now() });
    expect(r.backoff).toEqual({ signal: "openneuro 503", minutes: 15 });
    expect(standIn.dispatchAttempts).toBe(0);
  });
});

describe("autoImportTick retries a failure fast, once, and recovers quarantines by cause", () => {
  test("a mirror lag's first retry goes out 30 to 60 minutes after it failed, by the tick", async () => {
    resetStandIn([]);
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, last_error,
                                updated_at, completed_at)
       VALUES ('on000008', 'openneuro', 'ds000008', 'prepare', 'quarantined', ?, ?, ?)`,
      [
        `${OPENNEURO_MIRROR_LAG_MARKER} ds000008: upstream tag 1.0.0 is not on the mirror yet`,
        sqliteAt(now - 20 * MIN),
        sqliteAt(now - 20 * MIN),
      ],
    );
    const early = await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(early.retried).toBe(0);
    const due = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 15 * MIN });
    expect(due.retried).toBe(1);
    expect(standIn.sent).toEqual(["ds000008"]);
    const job = db
      .query(
        "SELECT recovery_attempts, attempt_started_at FROM import_jobs WHERE dataset_id = 'on000008'",
      )
      .get() as { recovery_attempts: number; attempt_started_at: string | null };
    expect(job.recovery_attempts).toBe(1);
    expect(job.attempt_started_at).not.toBeNull();
    // Later retries are the daily engine's.
    const later = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 45 * MIN });
    expect(later.retried).toBe(0);
  });

  test("not_found_dataset is re-checked against discovery once: listed -> retried, else noted", async () => {
    resetStandIn(["ds000009"]);
    const db = freshDb();
    const now = Date.now();
    const old = sqliteAt(now - 2 * 24 * 60 * MIN);
    for (const id of ["000009", "000010"]) {
      db.run(
        `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, last_error,
                                  updated_at, completed_at)
         VALUES (?, 'openneuro', ?, 'prepare', 'quarantined', 'quarantined: not_found_dataset', ?, ?)`,
        [`on${id}`, `ds${id}`, old, old],
      );
    }
    const r = await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    // ds000009 is listed upstream: into the retry lane, and its first retry goes in this tick.
    expect(r.retried).toBe(1);
    expect(standIn.sent).toEqual(["ds000009"]);
    const rows = db
      .query("SELECT dataset_id, status, last_error FROM import_jobs ORDER BY dataset_id")
      .all() as { dataset_id: string; status: string; last_error: string }[];
    expect(rows[1]).toEqual({
      dataset_id: "on000010",
      status: "quarantined",
      last_error: `quarantined: not_found_dataset (not listed by OpenNeuro's in-scope discovery on ${new Date(now).toISOString().slice(0, 10)})`,
    });

    // Once: a second tick neither re-checks nor re-notes.
    await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 30 * MIN });
    const again = db
      .query("SELECT last_error FROM import_jobs WHERE dataset_id = 'on000010'")
      .get() as { last_error: string };
    expect(again.last_error).toBe(rows[1]?.last_error as string);
  });
});

describe("autoImportTick sends one dispatch until the org copy carries the per-dataset group", () => {
  test("the authoring copy carries the group the readback looks for", () => {
    expect(AUTHORING_WORKFLOW.split("\n").map((l) => l.trim())).toContain(
      `group: ${PER_DATASET_CONCURRENCY_GROUP}`,
    );
  });

  for (const state of ["old", "missing"] as const) {
    test(`an org copy that is ${state === "old" ? "the old one" : "unreadable"}: one dispatch, read once`, async () => {
      resetStandIn(FIVE);
      standIn.orgWorkflow = state;
      const r = await autoImportTick(tickEnv(freshDb()), { openNeuroFetch, now: Date.now() });
      expect(r.dispatched).toEqual(["ds000001"]);
      expect(standIn.orgReads).toBe(1);
    });
  }

  test("the per-dataset org copy: every eligible dataset, the org copy read once", async () => {
    resetStandIn(FIVE);
    const r = await autoImportTick(tickEnv(freshDb()), { openNeuroFetch, now: Date.now() });
    expect(r.dispatched).toEqual(FIVE);
    expect(standIn.orgReads).toBe(1);
  });
});

describe("autoImportTick counts in-flight imports against the headroom", () => {
  function inFlight(db: Database, n: number): void {
    for (let i = 0; i < n; i++) {
      db.run(
        `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status)
         VALUES (?, 'openneuro', ?, 'copy', 'copying')`,
        [`on10000${i}`, `ds10000${i}`],
      );
    }
  }

  test("30 queued and 8 importing leave room for two", async () => {
    resetStandIn(FIVE);
    standIn.queued = 30;
    const db = freshDb();
    inFlight(db, 8);
    const r = await autoImportTick(tickEnv(db), { openNeuroFetch, now: Date.now() });
    expect(r.dispatched).toEqual(["ds000001", "ds000002"]);
  });

  test("a tick with no headroom sends nothing and does not clear an expired back-off", async () => {
    resetStandIn(FIVE);
    standIn.queued = 41;
    const db = freshDb();
    const now = Date.now();
    await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    standIn.queued = 32;
    inFlight(db, 8);
    const full = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 16 * MIN });
    expect(full.dispatched).toEqual([]);
    const state = readBackoffState(db.query(AUTO_IMPORT_BACKOFF_STATE_QUERY).get() as never);
    expect(state.lastMinutes).toBe(15);
  });
});

describe("autoImportTick reads a GitHub 403 as a rate signal only with evidence", () => {
  test("a 403 with x-ratelimit-remaining: 0 backs off; a plain 403 stops the tick and ends the lease", async () => {
    resetStandIn(FIVE);
    standIn.dispatchStatuses = [{ status: 403, headers: { "x-ratelimit-remaining": "0" } }];
    const db = freshDb();
    const now = Date.now();
    const limited = await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(limited.backoff?.signal).toBe("github 403 (x-ratelimit-remaining: 0)");

    resetStandIn(FIVE);
    standIn.dispatchStatuses = [{ status: 403, body: "Resource not accessible by integration" }];
    const db2 = freshDb();
    const plain = await autoImportTick(tickEnv(db2), { openNeuroFetch, now });
    expect(plain.dispatched).toEqual([]);
    expect(plain.backoff).toBeUndefined();
    expect(db2.query(AUTO_IMPORT_BACKOFF_STATE_QUERY).get()).toBeNull();
    // A 4xx queued no run: the next tick may send ds000001 again.
    const next = await autoImportTick(tickEnv(db2), { openNeuroFetch, now: now + 30 * MIN });
    expect(next.dispatched).toEqual(FIVE);
  });

  test("a 403 with retry-after or the secondary-rate-limit words backs off", async () => {
    for (const answer of [
      { status: 403, headers: { "retry-after": "60" } },
      { status: 403, body: '{"message":"You have exceeded a secondary rate limit."}' },
    ]) {
      resetStandIn(FIVE);
      standIn.dispatchStatuses = [answer];
      const r = await autoImportTick(tickEnv(freshDb()), { openNeuroFetch, now: Date.now() });
      expect(r.backoff?.minutes).toBe(15);
    }
  });

  test("a plain 403 on the queue read skips the tick without a back-off", async () => {
    resetStandIn(FIVE);
    standIn.queuedAnswer = { status: 403, body: "Resource not accessible by integration" };
    const db = freshDb();
    const r = await autoImportTick(tickEnv(db), { openNeuroFetch, now: Date.now() });
    expect(r.skipped).toBe("queue unread");
    expect(db.query(AUTO_IMPORT_BACKOFF_STATE_QUERY).get()).toBeNull();
  });

  test("a 5xx on a dispatch keeps the lease: GitHub may have queued the run", async () => {
    resetStandIn(FIVE);
    standIn.dispatchStatuses = [502];
    const db = freshDb();
    const now = Date.now();
    await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    const next = await autoImportTick(tickEnv(db), { openNeuroFetch, now: now + 30 * MIN });
    expect(next.dispatched).toEqual(["ds000002", "ds000003", "ds000004", "ds000005"]);
  });
});

describe("autoImportTick recovers not_found_dataset from completed scans", () => {
  const now = Date.parse("2026-12-12T12:00:00Z");
  const reason = "quarantined: not_found_dataset";

  function quarantinedPair(): Database {
    const db = freshDb();
    const old = sqliteAt(now - 2 * 24 * 60 * MIN);
    for (const id of ["000009", "000010"]) {
      db.run(
        `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, last_error,
                                  updated_at, completed_at)
         VALUES (?, 'openneuro', ?, 'prepare', 'quarantined', ?, ?, ?)`,
        [`on${id}`, `ds${id}`, reason, old, old],
      );
    }
    return db;
  }

  const decisions = (db: Database) =>
    db
      .query(
        `SELECT resource_id, json_extract(details, '$.action') AS decision
         FROM audit_log WHERE action = 'import_quarantine_recovered' ORDER BY resource_id`,
      )
      .all();
  const jobs = (db: Database) =>
    db
      .query(
        `SELECT dataset_id, status, last_error FROM import_jobs
        WHERE dataset_id IN ('on000009', 'on000010') ORDER BY dataset_id`,
      )
      .all();

  test("matching a listed id re-admits it despite a count mismatch; the missing id waits", async () => {
    const others = Array.from({ length: 19 }, (_, i) => `ds2000${String(i).padStart(2, "0")}`);
    resetStandIn([...others, "ds000009"]);
    // OpenNeuro counts 21 and the scan sees 20, inside the truncation guard's tolerance.
    standIn.uncounted = 1;
    const db = quarantinedPair();
    await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(jobs(db)).toEqual([
      { dataset_id: "on000009", status: "failed", last_error: reason },
      { dataset_id: "on000010", status: "quarantined", last_error: reason },
    ]);
    expect(decisions(db)).toEqual([{ resource_id: "on000009", decision: "toRetry" }]);
  });

  test.each([
    {
      label: "a field error on another node allows the note",
      brokenId: "ds000011",
      pathIndex: 1,
      note: true,
    },
    {
      label: "a field error on its own node defers the note",
      brokenId: "ds000010",
      pathIndex: 1,
      errorOnCreated: true,
      note: false,
    },
    {
      label: "an unresolved field error defers every note",
      brokenId: "ds000011",
      pathIndex: null,
      note: false,
    },
    {
      label: "a null snapshot without a GraphQL error defers the note",
      brokenId: "ds000010",
      pathIndex: undefined,
      note: false,
    },
  ])("$label", async ({ brokenId, pathIndex, errorOnCreated, note }) => {
    resetStandIn(["ds000009", brokenId]);
    if (errorOnCreated) standIn.outOfScopeId = brokenId;
    else standIn.unusableSnapshots = [brokenId];
    if (pathIndex !== undefined) {
      standIn.fieldErrorPath =
        pathIndex === null
          ? ["datasets", "pageInfo", "count"]
          : ["datasets", "edges", pathIndex, "node", "latestSnapshot"];
      if (errorOnCreated) standIn.fieldErrorPath.push("created");
    }
    const db = quarantinedPair();
    await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(jobs(db)).toEqual([
      { dataset_id: "on000009", status: "failed", last_error: reason },
      {
        dataset_id: "on000010",
        status: "quarantined",
        last_error: note
          ? `${reason} (not listed by OpenNeuro's in-scope discovery on 2026-12-12)`
          : reason,
      },
    ]);
    expect(decisions(db)).toEqual([
      { resource_id: "on000009", decision: "toRetry" },
      ...(note ? [{ resource_id: "on000010", decision: "notFoundUpstream" }] : []),
    ]);
  });

  test.each([
    { label: "a null edge", edge: null },
    { label: "a node without an id", edge: { node: {} } },
  ])("$label defers the note without a GraphQL error", async ({ edge }) => {
    resetStandIn(["ds000009"]);
    standIn.unresolvedEdges = [edge];
    const db = quarantinedPair();
    await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(jobs(db)).toEqual([
      { dataset_id: "on000009", status: "failed", last_error: reason },
      { dataset_id: "on000010", status: "quarantined", last_error: reason },
    ]);
    expect(decisions(db)).toEqual([{ resource_id: "on000009", decision: "toRetry" }]);
  });

  test("a truncated scan makes no quarantine decision", async () => {
    resetStandIn(["ds000009"]);
    standIn.uncounted = 99;
    const db = quarantinedPair();
    await expect(autoImportTick(tickEnv(db), { openNeuroFetch, now })).rejects.toThrow(/truncated/);
    expect(jobs(db)).toEqual([
      { dataset_id: "on000009", status: "quarantined", last_error: reason },
      { dataset_id: "on000010", status: "quarantined", last_error: reason },
    ]);
    expect(decisions(db)).toEqual([]);
  });
});

describe("the fast first retry leases what it sends", () => {
  test("a retried dataset is leased like a new one", async () => {
    resetStandIn([]);
    const db = freshDb();
    const now = Date.now();
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, last_error,
                                updated_at, completed_at)
       VALUES ('on000008', 'openneuro', 'ds000008', 'prepare', 'quarantined', ?, ?, ?)`,
      [
        `${OPENNEURO_MIRROR_LAG_MARKER} ds000008: not mirrored yet`,
        sqliteAt(now - 40 * MIN),
        sqliteAt(now - 40 * MIN),
      ],
    );
    const r = await autoImportTick(tickEnv(db), { openNeuroFetch, now });
    expect(r.retried).toBe(1);
    const leasedIds = (
      db.query(LEASED_SOURCE_IDS_QUERY).all(sqliteAt(now)) as { resource_id: string }[]
    ).map((x) => x.resource_id);
    expect(leasedIds).toEqual(["ds000008"]);
  });
});

describe("under the old org copy, one dispatch into an empty queue, shared with the daily sweep", () => {
  test("one preparing import and the old org copy: nothing is sent", async () => {
    resetStandIn(FIVE);
    standIn.orgWorkflow = "old";
    const db = freshDb();
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status)
       VALUES ('on100000', 'openneuro', 'ds100000', 'prepare', 'preparing')`,
    );
    const r = await autoImportTick(tickEnv(db), { openNeuroFetch, now: Date.now() });
    expect(r.dispatched).toEqual([]);
    expect(standIn.dispatchAttempts).toBe(0);
  });

  test("the tick and the daily sweep firing in the same minute send one between them", async () => {
    resetStandIn(FIVE);
    standIn.orgWorkflow = "old";
    const db = freshDb();
    const now = Date.now();
    const old = sqliteAt(now - 8 * 60 * MIN);
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, last_error,
                                updated_at, completed_at)
       VALUES ('on000077', 'openneuro', 'ds000077', 'copy', 'failed',
               'copy failed with no CLI failure line captured (see run log)', ?, ?)`,
      [old, old],
    );
    const inputs = (db.query(IMPORT_RETRY_CANDIDATES_QUERY).all(sqliteAt(now), 25) as never[]).map(
      (row) => retryCandidateInput(row, { complete: false }, now),
    );
    const [tick, daily] = await Promise.all([
      autoImportTick(tickEnv(db), { openNeuroFetch, now }),
      runDailyRetryTick(tickEnv(db), inputs, now),
    ]);
    expect(tick.dispatched.length + tick.retried + daily.dispatched).toBe(1);
    expect(standIn.sent).toHaveLength(1);
  });
});
