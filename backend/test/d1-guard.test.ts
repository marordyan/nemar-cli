/**
 * The D1 guard ("A transient backend condition answers 503 with Retry-After", #1508): a read that D1
 * refuses for a transient platform condition is retried within the invocation's budget, a write never
 * is, and a request that still fails answers 503 with `Retry-After` and reaches the error record with a
 * `d1-*` reason, never a bare 500.
 *
 * Driven through the entry point (`worker.fetch`) over a real migrated D1 (bun:sqlite behind `realD1`,
 * every migration applied) wrapped by `interceptingD1`, which throws D1's own error texts ahead of the
 * real statement: a platform fault injected around the real code path. The `ANALYTICS_ERRORS` binding
 * appends to an array (as in `server-errors.test.ts`). The guard's sleep is replaced by one that records
 * what it was asked to sleep and returns at once, and its jitter source answers 0, so nothing waits on
 * the clock and every sleep is exact (one case draws the largest jitter instead). The batch cases on
 * Miniflare's D1 prove by identity that the guard hands the binding its own statements back: measured,
 * Miniflare's `batch` would also run the guarded proxies, so a refusal could not show it. One case
 * holds, under workerd with the deployed compatibility settings, the platform fact the guard stands on:
 * an `AsyncLocalStorage` store reaches an awaited nested call and a `ctx.waitUntil` job.
 *
 * MUTATIONS (each fails a test below): delete `app.use("*", guardD1Requests)` in `index.ts` (the export,
 * write and overloaded cases); make `isReadOnlySql` accept any `WITH` (the `WITH ... INSERT` case);
 * raise `REQUEST_RETRY_POLICY.budgetMs` to infinity (the budget case); build a fresh guarded `DB` per
 * request (the identity case); copy the replaced response instead of building it fresh (the export
 * case's header assertions); mark the storage-timeout reset retried (case 13); drop the jitter, or
 * charge the budget the base delay only (case 14); invert the cause precedence (case 15); keep no
 * header of the response an escaping throw replaces (the escaping-throw case); retry `exec`, or turn a
 * synchronous throw into a rejection (the binding-surface case); count a batch as one statement, count
 * only the first attempt of a retried read, or count into the innermost scope only (the counts cases).
 *
 * CI TIER: unit-pure. A D1 in memory, an in-process Miniflare D1; no request leaves loopback.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { Miniflare } from "miniflare";
import worker from "../src/index";
import {
  type D1Counts,
  HANDLER_RETRY_POLICY,
  REQUEST_RETRY_POLICY,
  __setD1GuardTimingForTests,
  classifyD1Error,
  countD1,
  currentD1Counts,
  guardD1,
  guardD1Env,
  guardD1Handlers,
  guardD1Requests,
  guardD1Rpc,
  isReadOnlySql,
} from "../src/lib/d1-guard";
import {
  ERROR_POINTS_PER_MINUTE,
  ERROR_REASON_HEADER,
  type NonFetchHandlers,
  __resetServerErrorCapForTests,
  capKindOf,
  recordHandlerFailures,
  recordServerErrors,
} from "../src/middleware/server-errors";
import { ANONYMOUS_ERROR_DETAILS } from "../src/routes/datasets/catalog";
import { JWKS_SQL, rotateSigningKeys } from "../src/services/oidc-keys";
import { hashApiKey } from "../src/services/token";
import { hashCookieId } from "../src/services/web-session";
import type { Bindings, Variables } from "../src/types/bindings";
import { type BatchedStatement, freshDb, interceptingD1, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";
import { keepMiniflareForFile, selectOne, startMiniflare } from "./helpers/miniflare-lifecycle";
import { startOidcHarness } from "./helpers/oidc-harness";
import { wranglerCompatibility } from "./helpers/worker-bundle";

/** D1's own texts. The export one is the text production returned on 2026-09-24. */
const EXPORT = "D1_ERROR: Currently processing a long-running export.";
const RESET = "D1_ERROR: D1 DB reset because its code was updated.";
const OVERLOADED = "D1_ERROR: D1 DB is overloaded. Requests queued for too long.";
const NO_SUCH_COLUMN = "D1_ERROR: no such column: d.missing: SQLITE_ERROR";

const ID = "nm000777";
const KEY = "d1-guard-member-key-0123456789abcdef0123456789";
const COOKIE = "d1-guard-member-cookie-0123456789abcdef0123456";
const RAY = "8f1e2d3c4b5a6978-ORD";
const ORIGIN = "https://nemar.org";

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let db: Database;
let memberId: number;
let points: AnalyticsEngineDataPoint[];
let sleeps: number[];

function recorder(): AnalyticsEngineDataset {
  return {
    writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
      if (point) points.push(point);
    },
  } as AnalyticsEngineDataset;
}

beforeEach(async () => {
  db = freshDb();
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access)
     VALUES ('guarded', 'guarded@d1-guard.test', 'x', 'approved', 'member', 1, 0)`,
  ).run();
  memberId =
    db.query<{ id: number }, []>("SELECT id FROM users WHERE username = 'guarded'").get()?.id ?? 0;
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    memberId,
    await hashApiKey(KEY),
    KEY.slice(0, 8),
  );
  db.query(
    `INSERT INTO web_sessions (user_id, cookie_id_hash, expires_at, scope)
     VALUES (?, ?, datetime('now', '+1 day'), 'app')`,
  ).run(memberId, await hashCookieId(COOKIE));
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
     VALUES (?, 'Guarded', ?, 'active', 'public', 0)`,
  ).run(ID, memberId);
  db.query(
    `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
     VALUES (?, '1.0.0', '10.5072/FK2nm000777', 'ezid', '2026-11-01 00:00:00')`,
  ).run(ID);
  points = [];
  sleeps = [];
  __resetServerErrorCapForTests();
  __setD1GuardTimingForTests({
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
  });
});

afterAll(() => {
  __setD1GuardTimingForTests();
});

/** Each statement's SQL, once per attempt that reached the binding. */
interface Faults {
  attempts: string[];
  batches: BatchedStatement[][];
}

/**
 * A real D1 that throws `text` ahead of every statement `matches` accepts, `times` times (every time
 * when omitted), and records every attempt; `batchText` does the same for every batch.
 */
function faultyD1(
  opts: {
    matches?: (sql: string) => boolean;
    text?: string;
    times?: number;
    batchText?: string;
    batchTimes?: number;
  } = {},
): { DB: D1Database; faults: Faults } {
  const faults: Faults = { attempts: [], batches: [] };
  let left = opts.times ?? Number.POSITIVE_INFINITY;
  let batchLeft = opts.batchTimes ?? Number.POSITIVE_INFINITY;
  const DB = interceptingD1(
    realD1(db),
    (sql) => {
      faults.attempts.push(sql);
      if (opts.text && (opts.matches?.(sql) ?? true) && left > 0) {
        left -= 1;
        throw new Error(opts.text);
      }
    },
    (statements) => {
      faults.batches.push([...statements]);
      if (opts.batchText && batchLeft > 0) {
        batchLeft -= 1;
        throw new Error(opts.batchText);
      }
    },
  );
  return { DB, faults };
}

/** `development` takes the documented rate-limit bypass (`caches.default` does not exist under bun:test). */
function env(DB: D1Database, extra: Partial<Bindings> = {}): Bindings {
  return {
    DB,
    ENVIRONMENT: "development",
    API_BASE_URL: "https://api.nemar.org",
    APP_BASE_URL: "https://app.nemar.org",
    DATA_BASE_URL: "https://data.nemar.org",
    ANALYTICS_ERRORS: recorder(),
    ...extra,
  } as Bindings;
}

function platformRequest(url: string, init: RequestInit = {}): Request {
  const request = new Request(url, {
    ...init,
    headers: { "cf-ray": RAY, ...(init.headers as Record<string, string> | undefined) },
  });
  Object.defineProperty(request, "cf", { value: { colo: "ORD" } });
  return request;
}

/** `fn`'s answer, with its log lines kept out of the test output and kept in `lines`. */
let lines: string[] = [];
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  let out: { value: T } | undefined;
  let failure: { error: unknown } | undefined;
  lines = await logged(async () => {
    try {
      out = { value: await fn() };
    } catch (error) {
      failure = { error };
    }
  });
  if (failure) throw failure.error;
  return (out as { value: T }).value;
}

function quietFetch(request: Request, e: Bindings): Promise<Response> {
  return quiet(async () => worker.fetch(request, e, ctx));
}

const isMainCatalogQuery = (sql: string) => sql.includes("LIMIT ? OFFSET ?");

/** A `search_datasets` call on the mcp host, with no filters: one read batch (rows and count). */
function mcpSearchRequest(): Request {
  return platformRequest("https://mcp.nemar.org/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "search_datasets",
      "MCP-Protocol-Version": "2026-07-28",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "search_datasets",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}
const UNAVAILABLE_BODY = {
  error: "Service Unavailable",
  message: "The database is briefly unavailable. Retry after 10 seconds.",
  retry_after: 10,
};

describe("classifyD1Error and isReadOnlySql", () => {
  test("each transient text names its cause; anything else is not transient", () => {
    const cases: [string, string | null][] = [
      ["Currently processing a long-running export", "export"],
      ["D1 DB reset because its code was updated", "reset"],
      ["Internal error while starting up D1 DB storage caused object to be reset", "reset"],
      ["Internal error in D1 DB storage caused object to be reset", "reset"],
      ["D1 DB storage operation exceeded timeout which caused object to be reset", "reset"],
      ["Network connection lost", "reset"],
      ["Replica disconnected from primary", "reset"],
      ["Cannot resolve D1 DB due to transient issue on remote node", "reset"],
      ["D1 DB is overloaded", "overloaded"],
      ["no such column: x", null],
      ["UNIQUE constraint failed: users.email", null],
      ["D1 DB exceeded its CPU time limit and was reset", null],
      ["string or blob too big", null],
      // Case-sensitive: a text that only looks like one is not.
      ["currently processing a long-running export", null],
    ];
    for (const [text, cause] of cases) {
      expect([text, classifyD1Error(new Error(`D1_ERROR: ${text}.`))]).toEqual([text, cause]);
    }
    expect(classifyD1Error("Network connection lost")).toBe("reset");
    expect(classifyD1Error(undefined)).toBeNull();
    const throwingMessage = new Proxy(
      {},
      {
        get() {
          throw new Error("getter");
        },
      },
    );
    expect(classifyD1Error(throwingMessage)).toBeNull();
  });

  test("reads only, and the dangerous direction answers false", () => {
    const reads = [
      "SELECT 1",
      "select 1 -- comment\n",
      "  /* lead */ SELECT x FROM t;  -- trailing\n",
      "EXPLAIN QUERY PLAN SELECT * FROM t",
      "WITH x AS (SELECT 1) SELECT * FROM x",
      "SELECT 'DELETE' AS word FROM t",
      "SELECT 'it''s; DROP TABLE t' FROM t",
      'SELECT "update" FROM t',
      "SELECT `delete`, [insert] FROM t",
      "SELECT updated_at, deleted_at FROM users",
    ];
    for (const sql of reads) expect([sql, isReadOnlySql(sql)]).toEqual([sql, true]);
    const notReads = [
      "WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x",
      "SELECT 1; DELETE FROM t",
      "SELECT 1; ANALYZE",
      "SELECT 1;SELECT 2",
      "BEGIN",
      "/* SELECT */ DELETE FROM t",
      "-- SELECT\nUPDATE t SET a = 1",
      "INSERT INTO t VALUES (1)",
      "SELECT replace(name, 'a', 'b') FROM t",
      "PRAGMA table_info(t)",
      "(SELECT 1)",
      "SELECT 'unterminated",
      "SELECT 1 /* unterminated",
      "",
      "   ",
      ";",
    ];
    for (const sql of notReads) expect([sql, isReadOnlySql(sql)]).toEqual([sql, false]);
  });
});

describe("index.ts installs the guard at the entry", () => {
  test("`guardD1Requests` is inside error reporting and data CORS, before the host fork", () => {
    const source = readFileSync(join(import.meta.dir, "../src/index.ts"), "utf8");
    const appStart = source.indexOf("const app = new Hono");
    const uses = [...source.slice(appStart).matchAll(/^app\.use\("\*", ([A-Za-z0-9]+)\);$/gm)].map(
      (m) => m[1],
    );
    expect(uses.slice(0, 3)).toEqual([
      "recordServerErrors",
      "dataUnavailableCors",
      "guardD1Requests",
    ]);
    expect(source.indexOf("resolveHostRoute(", appStart)).toBeGreaterThan(
      source.indexOf('app.use("*", guardD1Requests);'),
    );
  });
});

describe("a request through the entry point (worker.fetch)", () => {
  test("(1) a catalog read refused twice by the export, then answered: 200 with the real rows, two sleeps", async () => {
    const { DB, faults } = faultyD1({ matches: isMainCatalogQuery, text: EXPORT, times: 2 });
    const res = await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(DB));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { datasets: { dataset_id: string }[] };
    expect(body.datasets.map((d) => d.dataset_id)).toEqual([ID]);
    expect(faults.attempts.filter(isMainCatalogQuery)).toHaveLength(3);
    expect(sleeps).toEqual([250, 1000]);
    expect(points).toEqual([]);
  });

  test("(2) the export on every attempt: a fresh 503 with Retry-After, one d1-export point", async () => {
    const { DB } = faultyD1({ text: EXPORT });
    const res = await quietFetch(
      platformRequest("https://api.nemar.org/datasets", { headers: { Origin: ORIGIN } }),
      env(DB),
    );
    expect(res.status).toBe(503);
    expect((await res.json()) as unknown).toEqual(UNAVAILABLE_BODY);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    // The CORS answer survives, so a browser can read the 503; nothing else of the 500 does (its
    // secure headers, its own content type).
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const names = [...res.headers.keys()];
    for (const name of names) {
      const allowed =
        ["content-type", "cache-control", "retry-after", "vary", "x-request-id"].includes(name) ||
        name.startsWith("access-control-");
      expect([name, allowed]).toEqual([name, true]);
    }
    expect(res.headers.get("x-content-type-options")).toBeNull();
    expect(points).toEqual([
      {
        indexes: ["api:503"],
        blobs: ["api", "GET", "/datasets", RAY, "ORD", "", "d1-export"],
        doubles: [503, 0],
      },
    ]);
    expect(capKindOf({ kind: "api", reason: "d1-export" })).toBe("d1");
    // One warning for the invocation, naming the cause and the retries, never the SQL.
    expect(lines.filter((l) => l.startsWith("[d1-guard]"))).toEqual([
      "[d1-guard] unavailable cause=export retries=3",
    ]);
  });

  test("(2') d1-* points count under their own cap of 20 a minute, not the response cap", async () => {
    const { DB } = faultyD1({ text: EXPORT });
    try {
      setSystemTime(new Date("2026-12-03T12:00:05Z"));
      for (let i = 0; i < 22; i++) {
        expect(
          (await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(DB))).status,
        ).toBe(503);
      }
      expect(ERROR_POINTS_PER_MINUTE.d1).toBe(20);
      expect(points).toHaveLength(20);
      // The response cap is untouched: a plain 500 in the same minute is still written.
      const plain = await quietFetch(
        platformRequest(`https://data.nemar.org/${ID}/v1.0.0/x.set`),
        env(undefined as unknown as D1Database),
      );
      expect(plain.status).toBe(500);
      expect(points).toHaveLength(21);
      expect(points.at(-1)?.blobs?.[6]).toBe("exception:TypeError");
      setSystemTime(new Date("2026-12-03T12:01:00Z"));
      await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(DB));
      expect(points.at(-1)?.doubles).toEqual([503, 2]);
    } finally {
      setSystemTime();
    }
  });

  test("(3) a write refused by the export is attempted once and answers 503 d1-export", async () => {
    const { DB, faults } = faultyD1({ batchText: EXPORT });
    const res = await quietFetch(
      platformRequest("https://api.nemar.org/users/me/email-preferences", {
        method: "PUT",
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ news: false }),
      }),
      env(DB),
    );
    expect(res.status).toBe(503);
    expect((await res.json()) as unknown).toEqual(UNAVAILABLE_BODY);
    expect(faults.batches).toHaveLength(1);
    expect(
      faults.batches[0]?.some((s) => s.sql.includes("UPDATE users SET email_preferences")),
    ).toBe(true);
    expect(sleeps).toEqual([]);
    expect(points.map((p) => [p.doubles?.[0], p.blobs?.[6]])).toEqual([[503, "d1-export"]]);
    // Nothing was written.
    expect(
      db
        .query<{ email_preferences: string | null }, [number]>(
          "SELECT email_preferences FROM users WHERE id = ?",
        )
        .get(memberId)?.email_preferences ?? null,
    ).toBeNull();
  });

  test("(4) a non-transient D1 error is attempted once and the route's own 500 is left as it is", async () => {
    const { DB, faults } = faultyD1({ text: NO_SUCH_COLUMN });
    const res = await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(DB));
    expect(res.status).toBe(500);
    expect((await res.json()) as unknown).toEqual({
      error: "Failed to retrieve datasets",
      details: ANONYMOUS_ERROR_DETAILS,
    });
    expect(res.headers.get("retry-after")).toBeNull();
    // The main query, its count, and the route's own fallback query: each once.
    expect(faults.attempts).toHaveLength(3);
    expect(new Set(faults.attempts).size).toBe(3);
    expect(sleeps).toEqual([]);
    expect(points.map((p) => [p.doubles?.[0], p.blobs?.[6]])).toEqual([[500, "unclassified"]]);
  });

  test("(5) a request whose reads keep failing stops retrying once 1,500 ms of sleep is spent", async () => {
    const { DB, faults } = faultyD1({ text: EXPORT });
    const res = await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(DB));
    expect(res.status).toBe(503);
    // Two reads in parallel (the page and its count): 250 + 250 + 1,000 fit, the second 1,000 does not.
    expect([...sleeps].sort((a, b) => a - b)).toEqual([250, 250, 1000]);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(REQUEST_RETRY_POLICY.budgetMs);
    expect(faults.attempts).toHaveLength(5);
  });

  test("(6) overloaded is never retried and answers 503 d1-overloaded with Retry-After 30", async () => {
    const { DB, faults } = faultyD1({ matches: isMainCatalogQuery, text: OVERLOADED });
    const res = await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(DB));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect((await res.json()) as unknown).toEqual({
      error: "Service Unavailable",
      message: "The database is briefly unavailable. Retry after 30 seconds.",
      retry_after: 30,
    });
    expect(faults.attempts.filter(isMainCatalogQuery)).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(points.map((p) => p.blobs?.[6])).toEqual(["d1-overloaded"]);
  });

  test("(7) a batch of reads (the mcp host's search_datasets) is retried and answered", async () => {
    const { DB, faults } = faultyD1({ batchText: EXPORT, batchTimes: 1 });
    const res = await quietFetch(mcpSearchRequest(), env(DB));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { isError?: boolean; structuredContent?: { count: number } };
    };
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent?.count).toBe(1);
    expect(faults.batches).toHaveLength(2);
    expect(faults.batches[0]?.every((s) => isReadOnlySql(s.sql))).toBe(true);
    expect(sleeps).toEqual([250]);
  });

  test("(8) the data host converts a dataset lookup refused by the export", async () => {
    const { DB, faults } = faultyD1({ text: EXPORT });
    const res = await quietFetch(
      platformRequest(`https://data.nemar.org/${ID}/v1.0.0/sub-01/eeg/sub-01_eeg.set`),
      env(DB),
    );
    expect(res.status).toBe(503);
    expect((await res.json()) as unknown).toEqual(UNAVAILABLE_BODY);
    expect(faults.attempts).toHaveLength(3);
    expect(points).toEqual([
      {
        indexes: [ID],
        blobs: [
          "data",
          "GET",
          `/${ID}/v1.0.0/sub-01/eeg/sub-01_eeg.set`,
          RAY,
          "ORD",
          ID,
          "d1-export",
        ],
        doubles: [503, 0],
      },
    ]);
  });

  test("(8z) the zarr host converts its visibility gate refused by the export, keeping its own CORS answer", async () => {
    // The zarr sub-app is dispatched from the host fork with its own `onError` (a 500 carrying the
    // zarr CORS headers) and never passes through the api stack; the entry's guard must still see it.
    const { DB, faults } = faultyD1({ text: EXPORT });
    const res = await quietFetch(
      platformRequest(`https://zarr.nemar.org/${ID}/zarr/index.json`, {
        headers: { Origin: ORIGIN },
      }),
      env(DB),
    );
    expect(res.status).toBe(503);
    expect((await res.json()) as unknown).toEqual(UNAVAILABLE_BODY);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    // The zarr sub-app's own CORS answer, not the api host's: its restricted method list and the
    // headers zarrita reads back.
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, HEAD, OPTIONS");
    expect(res.headers.get("access-control-expose-headers")).toBe(
      "ETag, Content-Length, Content-Range, Accept-Ranges",
    );
    expect(res.headers.get("vary")).toBe("Origin");
    // The one gate read, attempted three times on the request schedule.
    expect(faults.attempts).toEqual(
      Array(3).fill(
        "SELECT dataset_id, storage_location, visibility FROM datasets WHERE dataset_id = ?",
      ),
    );
    expect(sleeps).toEqual([250, 1000]);
    expect(points.map((p) => p.blobs?.at(-1))).toEqual(["d1-export"]);
  });

  test("(8') the mcp host gets the guarded D1; a tool that still fails is the SDK's 200, left as it is", async () => {
    // The MCP SDK answers a tool that threw as a JSON-RPC result with status 200, not a 500, so there is
    // nothing to convert: the guard replaces only a 500 or a 401 (a residual, stated in d1-guard.ts).
    const { DB, faults } = faultyD1({ batchText: EXPORT });
    const res = await quietFetch(mcpSearchRequest(), env(DB));
    expect(faults.batches).toHaveLength(3);
    expect(sleeps).toEqual([250, 1000]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { isError?: boolean } };
    expect(body.result.isError).toBe(true);
    expect(points).toEqual([]);
  });

  test("(9) a route sees one guarded DB across requests: the key set's per-binding memo still hits", async () => {
    const h = await startOidcHarness();
    expect((await rotateSigningKeys(h.env, { actorId: h.ids.owner })).ok).toBe(true);
    let keyReads = 0;
    // ONE binding object for both requests, as workerd hands a Worker (`oidc-jwks-memo-identity.test.ts`).
    const counted = interceptingD1(h.env.DB, (sql) => {
      if (sql === JWKS_SQL) keyReads += 1;
    });
    const first = await h.call("GET", "/oauth/jwks", { env: { DB: counted } });
    const second = await h.call("GET", "/oauth/jwks", { env: { DB: counted } });
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(second.text).toBe(first.text);
    expect(keyReads).toBe(1);
    expect(guardD1(counted)).toBe(guardD1(counted));
    expect(guardD1(guardD1(counted))).toBe(guardD1(counted));
  });

  test("(10) a deliberate 503 keeps its own answer and gets the reason; a 502 is left as it is", async () => {
    const { DB } = faultyD1({ text: EXPORT });
    const res = await quietFetch(
      platformRequest("https://api.nemar.org/data/", { headers: { Accept: "text/html" } }),
      env(DB),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).not.toContain("briefly unavailable");
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(points.map((p) => [p.doubles?.[0], p.blobs?.[6]])).toEqual([[503, "d1-export"]]);
  });

  test("(11) a signed-in request whose session read hits the export answers 503, not 401", async () => {
    const credentials: Record<string, string>[] = [
      { Cookie: `nemar_session=${COOKIE}` },
      { Authorization: `Bearer ${KEY}` },
    ];
    for (const headers of credentials) {
      points = [];
      sleeps = [];
      const { DB, faults } = faultyD1({
        matches: (sql) => sql.includes("FROM web_sessions") || sql.includes("FROM tokens t"),
        text: EXPORT,
      });
      const res = await quietFetch(
        platformRequest("https://api.nemar.org/users/me", {
          headers: headers as Record<string, string>,
        }),
        env(DB),
      );
      expect([Object.keys(headers)[0], res.status]).toEqual([Object.keys(headers)[0], 503]);
      expect((await res.json()) as unknown).toEqual(UNAVAILABLE_BODY);
      // The session read is a read: retried twice before the request gives up.
      expect(faults.attempts).toHaveLength(3);
      expect(sleeps).toEqual([250, 1000]);
      expect(points.map((p) => p.blobs?.[6])).toEqual(["d1-export"]);
    }
  });

  test("(11') the same cookie request with D1 answering is a 200 (the control)", async () => {
    const { DB } = faultyD1();
    const res = await quietFetch(
      platformRequest("https://api.nemar.org/users/me", {
        headers: { Cookie: `nemar_session=${COOKIE}` },
      }),
      env(DB),
    );
    expect(res.status).toBe(200);
  });

  test("(12) a write under a reset says the change may or may not have been saved", async () => {
    const { DB, faults } = faultyD1({ batchText: RESET });
    const res = await quietFetch(
      platformRequest("https://api.nemar.org/users/me/email-preferences", {
        method: "PUT",
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ news: false }),
      }),
      env(DB),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect((await res.json()) as unknown).toEqual({
      error: "Service Unavailable",
      message:
        "The database was briefly unavailable, and the change may or may not have been saved. Check before retrying.",
      retry_after: 10,
    });
    expect(faults.batches).toHaveLength(1);
    expect(points.map((p) => p.blobs?.[6])).toEqual(["d1-reset"]);
  });
});

describe("a request through the entry point: the schedule's edges", () => {
  test("(13) the storage-timeout reset is never retried and answers 503 d1-reset", async () => {
    const { DB, faults } = faultyD1({
      matches: isMainCatalogQuery,
      text: "D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.",
    });
    const res = await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(DB));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect((await res.json()) as unknown).toEqual(UNAVAILABLE_BODY);
    expect(faults.attempts.filter(isMainCatalogQuery)).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(points.map((p) => p.blobs?.[6])).toEqual(["d1-reset"]);
  });

  test("(14) the largest jitter is slept and charged against the budget", async () => {
    __setD1GuardTimingForTests({
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 1,
    });
    // One read alone: 250 and 1,000 with 20% added fill the 1,500 ms budget exactly.
    const one = faultyD1({ matches: isMainCatalogQuery, text: EXPORT, times: 2 });
    expect(
      (await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(one.DB))).status,
    ).toBe(200);
    expect(sleeps).toEqual([300, 1200]);
    // Two reads failing together, the first two sleeps at the largest jitter and the rest at none:
    // 300 + 300 leave 900 of the budget, which does not cover the next 1,000. Charging only the base
    // delays (250 + 250) would have left exactly 1,000, and a third sleep.
    sleeps = [];
    const draws = [1, 1];
    __setD1GuardTimingForTests({
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => draws.shift() ?? 0,
    });
    const both = faultyD1({ text: EXPORT });
    expect(
      (await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(both.DB))).status,
    ).toBe(503);
    expect(sleeps).toEqual([300, 300]);
  });

  test("(15) export outranks overloaded when one request runs into both", async () => {
    // The page read is refused as overloaded (not retried); its count, read beside it, by the export.
    const DB = interceptingD1(realD1(db), (sql) => {
      if (isMainCatalogQuery(sql)) throw new Error(OVERLOADED);
      if (sql.startsWith("SELECT COUNT(*) AS total")) throw new Error(EXPORT);
    });
    const res = await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(DB));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(points.map((p) => p.blobs?.[6])).toEqual(["d1-export"]);
  });
});

describe("the conversion rules, on the entry point's own two middlewares", () => {
  // Paths no route of the entry point reaches on demand (a 502 after a refused read, a throw that escapes
  // every error handler), on a Hono app that mounts the two middlewares exactly as `index.ts` does.
  function app(): Hono<{ Bindings: Bindings; Variables: Variables }> {
    const a = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    a.use("*", recordServerErrors);
    a.use("*", guardD1Requests);
    // As on `api`: the CORS answer is set before the handler runs.
    a.use("*", cors({ origin: (origin) => origin, credentials: true }));
    const refusedRead = async (c: { env: Bindings }) => {
      try {
        await c.env.DB.prepare("SELECT 1").first();
      } catch {
        // swallowed, as a route's own fallback would
      }
    };
    a.get("/502", async (c) => {
      await refusedRead(c);
      return c.json({ error: "upstream" }, 502, { "X-Own": "kept" });
    });
    a.get("/502-labeled", async (c) => {
      await refusedRead(c);
      return c.json({ error: "upstream" }, 502, { [ERROR_REASON_HEADER]: "annex-fetch-error" });
    });
    a.get("/404", async (c) => {
      await refusedRead(c);
      return c.json({ error: "Not found" }, 404);
    });
    a.get("/throw", async (c) => {
      await refusedRead(c);
      throw "not an Error, so Hono rethrows it";
    });
    return a;
  }

  test("a 502 keeps its body and headers and gets the d1 reason; one already labeled keeps its own", async () => {
    const { DB } = faultyD1({ text: EXPORT });
    const a = app();
    const res = await quiet(async () =>
      a.fetch(platformRequest("https://api.nemar.org/502"), env(DB), ctx),
    );
    expect(res.status).toBe(502);
    expect((await res.json()) as unknown).toEqual({ error: "upstream" });
    expect(res.headers.get("x-own")).toBe("kept");
    expect(res.headers.get("retry-after")).toBeNull();
    const labeled = await quiet(async () =>
      a.fetch(platformRequest("https://api.nemar.org/502-labeled"), env(DB), ctx),
    );
    expect(labeled.status).toBe(502);
    expect(points.map((p) => p.blobs?.[6])).toEqual(["d1-export", "annex-fetch-error"]);
  });

  test("a 404 is left exactly as it is", async () => {
    const { DB } = faultyD1({ text: EXPORT });
    const res = await quiet(async () =>
      app().fetch(platformRequest("https://api.nemar.org/404"), env(DB), ctx),
    );
    expect(res.status).toBe(404);
    expect((await res.json()) as unknown).toEqual({ error: "Not found" });
    expect(points).toEqual([]);
  });

  test("a throw that escapes every handler after a refused read answers the 503", async () => {
    const { DB } = faultyD1({ text: OVERLOADED });
    const res = await quiet(async () =>
      app().fetch(platformRequest("https://api.nemar.org/throw"), env(DB), ctx),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(points.map((p) => [p.doubles?.[0], p.blobs?.[6]])).toEqual([[503, "d1-overloaded"]]);
  });

  test("the escaping-throw 503 keeps the CORS answer the request had set", async () => {
    const { DB } = faultyD1({ text: EXPORT });
    const res = await quiet(async () =>
      app().fetch(
        platformRequest("https://api.nemar.org/throw", { headers: { Origin: ORIGIN } }),
        env(DB),
        ctx,
      ),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    expect((await res.json()) as unknown).toEqual(UNAVAILABLE_BODY);
  });

  test("with no transient refusal, an escaping throw still escapes", async () => {
    const { DB } = faultyD1();
    await expect(
      quiet(async () => app().fetch(platformRequest("https://api.nemar.org/throw"), env(DB), ctx)),
    ).rejects.toBe("not an Error, so Hono rethrows it");
  });
});

describe("the handlers and the service-binding methods", () => {
  test("a handler's reads are retried on the handler schedule; its env is a copy; its throw is still recorded", async () => {
    const { DB, faults } = faultyD1({ text: EXPORT });
    const original = env(DB);
    let seen: Bindings | undefined;
    const handlers = guardD1Handlers(
      recordHandlerFailures({
        fetch: () => new Response(null),
        queue: async (_batch: MessageBatch<unknown>, e: Bindings, _ctx: ExecutionContext) => {
          seen = e;
          await e.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
        },
        email: async () => {},
        scheduled: async () => {},
      }),
    );
    const batch = { queue: "nemar-email-events", messages: [] } as unknown as MessageBatch<unknown>;
    await expect(quiet(async () => handlers.queue(batch, original, ctx))).rejects.toThrow(EXPORT);
    expect(sleeps).toEqual([200, 600, 1500]);
    expect(faults.attempts).toHaveLength(4);
    expect(HANDLER_RETRY_POLICY.budgetMs).toBe(10_000);
    expect(seen).not.toBe(original);
    expect(seen?.DB).toBe(guardD1(DB));
    expect(original.DB).toBe(DB);
    expect(seen?.ANALYTICS_ERRORS).toBe(original.ANALYTICS_ERRORS);
    expect(points.map((p) => [p.blobs?.[0], p.blobs?.[6]])).toEqual([["queue", "exception:Error"]]);
  });

  test("a write in a handler is not retried", async () => {
    const { DB, faults } = faultyD1({ text: RESET });
    const handlers = guardD1Handlers(
      recordHandlerFailures({
        fetch: () => new Response(null),
        queue: async () => {},
        email: async () => {},
        scheduled: async (_event: ScheduledEvent, e: Bindings, _ctx: ExecutionContext) => {
          await e.DB.prepare("UPDATE users SET city = 'x' WHERE id = ?").bind(memberId).run();
        },
      }),
    );
    const event = { cron: "0 3 * * *", scheduledTime: 0 } as unknown as ScheduledEvent;
    await expect(quiet(async () => handlers.scheduled(event, env(DB), ctx))).rejects.toThrow(RESET);
    expect(faults.attempts).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  test("outside any invocation the guarded binding passes a failure through, untouched and unretried", async () => {
    const { DB, faults } = faultyD1({ text: EXPORT });
    await expect(guardD1(DB).prepare("SELECT 1").first()).rejects.toThrow(EXPORT);
    expect(faults.attempts).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(guardD1Env({} as Bindings)).toEqual({} as Bindings);
  });

  test("the binding surface: exec is never retried, a synchronous throw stays one, a session is guarded", async () => {
    // The bun:sqlite binding with the rest of D1's surface: `exec` refused by the export, a statement
    // whose `first` throws synchronously, and `withSession` handing back the same binding as a session.
    let execs = 0;
    const { DB: base, faults } = faultyD1({
      matches: (sql) => sql === "SELECT 2 AS two",
      text: EXPORT,
      times: 1,
    });
    const DB = new Proxy(base as object, {
      get(target, prop) {
        if (prop === "exec") {
          return async () => {
            execs += 1;
            throw new Error(EXPORT);
          };
        }
        if (prop === "withSession") return () => target;
        if (prop === "prepare") {
          return (sql: string) => {
            const statement = (target as D1Database).prepare(sql);
            if (sql !== "SELECT 'sync'") return statement;
            return new Proxy(statement as object, {
              get(inner, key) {
                if (key === "first") {
                  return () => {
                    throw new Error(EXPORT);
                  };
                }
                const value = Reflect.get(inner, key);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
    await quiet(async () =>
      guardD1Rpc({ DB } as Bindings, async (e) => {
        await expect(e.DB.exec("SELECT 1")).rejects.toThrow(EXPORT);
        expect(execs).toBe(1);
        let syncThrow: unknown;
        let returned: unknown;
        try {
          returned = e.DB.prepare("SELECT 'sync'").first();
        } catch (err) {
          syncThrow = err;
        }
        expect(returned).toBeUndefined();
        expect(String(syncThrow)).toContain(EXPORT);
        // A read through a session is retried like one through the binding.
        const session = e.DB.withSession();
        expect(await session.prepare("SELECT 2 AS two").first()).toBeTruthy();
      }),
    );
    expect(faults.attempts.filter((sql) => sql === "SELECT 2 AS two")).toHaveLength(2);
    expect(sleeps).toEqual([250]);
    expect(lines).toEqual(["[d1-guard] unavailable cause=export retries=1"]);
  });
});

describe("D1 counts per invocation and per scope", () => {
  /** The bun:sqlite binding with `raw` and `exec`, which `realD1` does not have, answered by SQLite. */
  function fullSurface(base: D1Database): D1Database {
    return new Proxy(base as object, {
      get(target, prop) {
        if (prop === "exec") {
          return async (sql: string) => {
            db.exec(sql);
            return { count: 1, duration: 0 };
          };
        }
        if (prop === "prepare") {
          return (sql: string) => {
            const statement = (target as D1Database).prepare(sql) as unknown as {
              bind(...values: unknown[]): unknown;
              all(): Promise<{ results: Record<string, unknown>[] }>;
            };
            const surface: object = new Proxy(statement as object, {
              get(inner, key) {
                if (key === "bind") {
                  return (...values: unknown[]) => {
                    statement.bind(...values);
                    return surface;
                  };
                }
                if (key === "raw") {
                  return async () => (await statement.all()).results.map((r) => Object.values(r));
                }
                const value = Reflect.get(inner, key);
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
            return surface;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
  }

  test("each statement call is one call and one statement, a batch one call and its length; nested scopes all count; results are unchanged", async () => {
    let inner: { value: unknown; calls: number; statements: number } | undefined;
    let seen: unknown[] = [];
    let totals = null as D1Counts | null;
    const handlers = guardD1Handlers<NonFetchHandlers>({
      queue: async () => {},
      email: async () => {},
      scheduled: async (_event, e) => {
        const outer = await countD1(async () => {
          const first = await e.DB.prepare("SELECT username FROM users WHERE id = ?")
            .bind(memberId)
            .first();
          const all = await e.DB.prepare("SELECT username FROM users WHERE id = ?")
            .bind(memberId)
            .all();
          inner = await countD1(async () => {
            const raw = await e.DB.prepare("SELECT username FROM users WHERE id = ?")
              .bind(memberId)
              .raw();
            const q = e.DB.prepare("SELECT 1 AS one");
            const batch = await e.DB.batch([q, q, q]);
            return [raw, batch.length];
          });
          const run = await e.DB.prepare("UPDATE users SET city = 'x' WHERE id = ?")
            .bind(memberId)
            .run();
          await e.DB.exec("SELECT 1");
          seen = [first, all.results, run.meta.changes];
          return "outer";
        });
        expect(outer).toEqual({ value: "outer", calls: 6, statements: 8 });
        totals = currentD1Counts();
      },
    });
    const event = { cron: "0 3 * * *", scheduledTime: 0 } as unknown as ScheduledEvent;
    await handlers.scheduled(event, env(fullSurface(realD1(db))), ctx);
    expect(inner).toEqual({ value: [[["guarded"]], 3], calls: 2, statements: 4 });
    expect(seen).toEqual([{ username: "guarded" }, [{ username: "guarded" }], 1]);
    expect(totals).toEqual({ calls: 6, statements: 8 });
    expect(currentD1Counts()).toBeNull();
  });

  test("a retried read counts every attempt D1 was handed, in the scope and the invocation", async () => {
    const { DB, faults } = faultyD1({ text: EXPORT, times: 2 });
    let counted: { calls: number; statements: number } | undefined;
    let totals = null as D1Counts | null;
    const handlers = guardD1Handlers<NonFetchHandlers>({
      queue: async () => {},
      email: async () => {},
      scheduled: async (_event, e) => {
        const { calls, statements } = await countD1(() =>
          e.DB.prepare("SELECT COUNT(*) AS n FROM users").first(),
        );
        counted = { calls, statements };
        totals = currentD1Counts();
      },
    });
    const event = { cron: "0 3 * * *", scheduledTime: 0 } as unknown as ScheduledEvent;
    await quiet(async () => handlers.scheduled(event, env(DB), ctx));
    expect(faults.attempts).toHaveLength(3);
    expect(counted).toEqual({ calls: 3, statements: 3 });
    expect(totals).toEqual({ calls: 3, statements: 3 });
  });

  test("a read-only batch of two refused once and retried is two calls and four statements", async () => {
    const { DB, faults } = faultyD1({ batchText: EXPORT, batchTimes: 1 });
    let counted: { value: number; calls: number; statements: number } | undefined;
    const handlers = guardD1Handlers<NonFetchHandlers>({
      queue: async () => {},
      email: async () => {},
      scheduled: async (_event, e) => {
        const q = e.DB.prepare("SELECT 1 AS one");
        counted = await countD1(async () => (await e.DB.batch([q, q])).length);
      },
    });
    const event = { cron: "0 3 * * *", scheduledTime: 0 } as unknown as ScheduledEvent;
    await quiet(async () => handlers.scheduled(event, env(DB), ctx));
    expect(faults.batches).toHaveLength(2);
    expect(counted).toEqual({ value: 2, calls: 2, statements: 4 });
  });

  test("outside any invocation a scope still counts, and a scope's rejection is the work's own", async () => {
    const DB = guardD1(realD1(db));
    const { calls, statements } = await countD1(async () => {
      await DB.prepare("SELECT 1").first();
    });
    expect({ calls, statements }).toEqual({ calls: 1, statements: 1 });
    const thrown = new TypeError("work");
    await expect(
      countD1(() => {
        throw thrown;
      }),
    ).rejects.toBe(thrown);
    expect(currentD1Counts()).toBeNull();
  });
});

describe("batch with something that is not an array", () => {
  test("goes to the binding unchanged: its own refusal, and a transient fault there is tried once", async () => {
    const { DB } = faultyD1();
    let counted = null as D1Counts | null;
    const refusal = await quiet(async () =>
      guardD1Rpc({ DB } as Bindings, async (e) => {
        try {
          return { answered: await e.DB.batch("not an array" as never) };
        } catch (error) {
          counted = currentD1Counts();
          return { refused: String(error) };
        }
      }),
    );
    // The binding's own error, not the answer to an empty batch.
    expect(refusal).not.toHaveProperty("answered");
    expect((refusal as { refused: string }).refused).toContain("TypeError");
    // One call handed to the binding, carrying no statement it could count.
    expect(counted).toEqual({ calls: 1, statements: 0 });

    let calls = 0;
    const faulty = new Proxy(DB as object, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: unknown) => {
            calls += 1;
            if (!Array.isArray(statements)) throw new Error(EXPORT);
            return (target as D1Database).batch(statements as D1PreparedStatement[]);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
    await expect(
      quiet(async () =>
        guardD1Rpc({ DB: faulty } as Bindings, async (e) => e.DB.batch("not an array" as never)),
      ),
    ).rejects.toThrow(EXPORT);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });
});

describe("batch on Miniflare's D1, the binding workerd hands a Worker", () => {
  let d1: D1Database;

  /** The table `t`, created by the start; each test's afterEach empties it, so every test starts empty. */
  const kept = keepMiniflareForFile({
    start: () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response(null); } };",
            compatibilityDate: "2024-12-01",
            d1Databases: ["DB"],
          }),
        async (mf) => {
          const db = (await mf.getD1Database("DB")) as unknown as D1Database;
          await db.prepare("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)").run();
          return { d1: db };
        },
      ),
    probe: ({ d1 }) => selectOne(d1),
  });

  beforeEach(() => {
    d1 = kept.current.d1;
  });

  afterEach(async () => {
    await d1.prepare("DELETE FROM t").run();
  });

  /**
   * Miniflare's own D1 whose `batch` records the statement objects it was handed and throws the next of
   * `texts` before it runs, while any are left.
   */
  function faultingBatch(texts: string[]): {
    DB: D1Database;
    calls: () => number;
    received: object[];
  } {
    let calls = 0;
    const received: object[] = [];
    const DB = new Proxy(d1 as object, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop === "batch") {
          return async (statements: object[]) => {
            calls += 1;
            received.push(...statements);
            const text = texts.shift();
            if (text) throw new Error(text);
            return (value as (s: unknown[]) => Promise<unknown>).call(target, statements);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
    return { DB, calls: () => calls, received };
  }

  test("the guarded binding hands Miniflare's batch Miniflare's statements, not its own", async () => {
    await d1.prepare("INSERT INTO t (v) VALUES ('a')").run();
    const { DB, received } = faultingBatch([]);
    const passed: object[] = [];
    const keep = <S extends object>(statement: S): S => {
      passed.push(statement);
      return statement;
    };
    const [rows] = await quiet(async () =>
      guardD1Rpc({ DB } as Bindings, async (e) =>
        e.DB.batch([
          keep(e.DB.prepare("SELECT v FROM t WHERE id = ?").bind(1)),
          keep(e.DB.prepare("SELECT 1 AS one")),
        ]),
      ),
    );
    expect(rows?.results).toEqual([{ v: "a" }]);
    // Measured: Miniflare's batch would also run the guarded proxies (it reads through them), so the
    // unwrapping is shown by identity: the binding received two statements, neither of them a guarded one.
    expect(received).toHaveLength(2);
    expect(received.filter((s) => passed.includes(s))).toEqual([]);
  });

  test("a batch of reads refused once by the export is retried and answered", async () => {
    await d1.prepare("INSERT INTO t (v) VALUES ('a'), ('b')").run();
    const { DB, calls } = faultingBatch([EXPORT]);
    const results = await quiet(async () =>
      guardD1Rpc({ DB } as Bindings, async (e) =>
        e.DB.batch([
          e.DB.prepare("SELECT v FROM t WHERE id = ?").bind(2),
          e.DB.prepare("SELECT COUNT(*) AS n FROM t"),
        ]),
      ),
    );
    expect(results.map((r) => r.results)).toEqual([[{ v: "b" }], [{ n: 2 }]]);
    expect(calls()).toBe(2);
    expect(sleeps).toEqual([250]);
  });

  test("a batch holding one write is not retried, and nothing in it ran", async () => {
    const { DB, calls } = faultingBatch([EXPORT]);
    await expect(
      quiet(async () =>
        guardD1Rpc({ DB } as Bindings, async (e) =>
          e.DB.batch([
            e.DB.prepare("INSERT INTO t (v) VALUES (?)").bind("w"),
            e.DB.prepare("SELECT COUNT(*) AS n FROM t"),
          ]),
        ),
      ),
    ).rejects.toThrow(EXPORT);
    expect(lines).toEqual(["[d1-guard] unavailable cause=export retries=0"]);
    expect(calls()).toBe(1);
    expect(sleeps).toEqual([]);
    expect(await d1.prepare("SELECT COUNT(*) AS n FROM t").first<number>("n")).toBe(0);
  });
});

describe("under workerd, with the deployed compatibility settings", () => {
  // The platform fact the guard stands on, as `oidc-jwks-memo-identity.test.ts` holds its own: the
  // per-invocation state lives in an `AsyncLocalStorage` store, which must reach an awaited nested call
  // (a host fork's sub-app) and a job handed to `ctx.waitUntil` after a timer. Not the guard itself:
  // workerd's local D1 cannot be made to return a transient text, so its retries are proven under Bun.
  const kept = keepMiniflareForFile({
    start: () => {
      const { date, flags } = wranglerCompatibility();
      return startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: `
        import { AsyncLocalStorage } from "node:async_hooks";
        const als = new AsyncLocalStorage();
        const seen = [];
        async function nested() {
          await null;
          return als.getStore()?.id ?? null;
        }
        export default {
          async fetch(request, env, ctx) {
            if (new URL(request.url).pathname === "/seen") return Response.json(seen);
            const state = { id: crypto.randomUUID() };
            return als.run(state, async () => {
              ctx.waitUntil(
                (async () => {
                  await new Promise((resolve) => setTimeout(resolve, 20));
                  seen.push({ expected: state.id, got: als.getStore()?.id ?? null });
                })(),
              );
              return Response.json({ expected: state.id, nested: await nested() });
            });
          },
        };
      `,
            compatibilityDate: date,
            compatibilityFlags: flags,
          }),
      );
    },
    // A read of the Worker's own record, which changes nothing the tests below count.
    probe: async ({ mf }) => {
      const res = await mf.dispatchFetch("http://localhost/seen");
      await res.arrayBuffer();
    },
  });

  test("an AsyncLocalStorage store reaches a nested call and a waitUntil job", async () => {
    const { mf } = kept.current;
    const answer = (await (await mf.dispatchFetch("http://localhost/a")).json()) as {
      expected: string;
      nested: string | null;
    };
    expect(answer.nested).toBe(answer.expected);
    let seen: { expected: string; got: string | null }[] = [];
    for (let i = 0; i < 50 && seen.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      seen = (await (await mf.dispatchFetch("http://localhost/seen")).json()) as typeof seen;
    }
    expect(seen).toEqual([{ expected: answer.expected, got: answer.expected }]);
  });
});
