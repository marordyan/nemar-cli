/** CI TIER: unit-pure. Migrated in-memory SQLite and a loopback GitHub HTTP server. */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Server } from "bun";
import { guardD1Handlers } from "../src/lib/d1-guard";
import { __resetRateLimitStateForTests } from "../src/services/github/transport";
import { type JobHeartbeatRow, beat, heartbeatHandlers } from "../src/services/heartbeat";
import { sweepUntaggedMerges } from "../src/services/pr-merge-tag-sweep";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";
import { SHA_A, SHA_B } from "./helpers/pr-queue-fixtures";
import { seedUser } from "./helpers/publication-review";

const NOW = new Date("2026-12-17T12:00:00Z");
const MINUTE = 60_000;
const DATASET = "nm000901";
const NEXT_DATASET = "on000902";
const VERSION = "2.0.0";
const PR = 7;
const REPORT = "pr_merge_untagged";
const REDISPATCH = "pr_merge_redispatch";
const SEARCH = "/search/issues";
const DISPATCH = "/repos/nemarDatasets/.github/dispatches";
const globals = globalThis as { NEMAR_GITHUB_API_URL?: string };

function repo(id = DATASET) {
  return `/repos/nemarDatasets/${id}`;
}

function searchItem(id = DATASET, ageMinutes = 120, pr = PR) {
  return {
    number: pr,
    closed_at: new Date(NOW.getTime() - ageMinutes * MINUTE).toISOString(),
    repository_url: `https://api.github.com${repo(id)}`,
  };
}

let db: Database;
let owner: number;
let server: Server;
let previousOrigin: string | undefined;
let items: { number: number; closed_at: string; repository_url: string }[];
let searchTotal: number | undefined;
let incompleteResults: boolean;
let dispatchStatus: number;
let requests: { method: string; path: string }[];
let dispatches: unknown[];
let responses: Map<string, () => Response>;

function seedDataset(id: string, visibility = "public") {
  db.run("INSERT INTO datasets (dataset_id, name, owner_user_id, visibility) VALUES (?, ?, ?, ?)", [
    id,
    "Merge sweep fixture",
    owner,
    visibility,
  ]);
}

function addCandidate(id: string, visibility = "public") {
  seedDataset(id, visibility);
  items.push(searchItem(id));
}

beforeEach(async () => {
  db = freshDb();
  owner = await seedUser(db, "pr-merge-sweep-owner", "member", "test-pr-merge-sweep-owner-key");
  seedDataset(DATASET);
  items = [searchItem()];
  searchTotal = undefined;
  incompleteResults = false;
  dispatchStatus = 204;
  requests = [];
  dispatches = [];
  responses = new Map();
  __resetRateLimitStateForTests();

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const { pathname } = url;
      requests.push({ method: request.method, path: pathname + url.search });
      if (request.method === "POST" && pathname === DISPATCH) {
        dispatches.push(await request.json());
        return new Response(null, { status: dispatchStatus });
      }
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const answer = responses.get(pathname);
      if (answer) return answer();
      if (pathname === SEARCH) {
        return Response.json({
          total_count: searchTotal ?? items.length,
          incomplete_results: incompleteResults,
          items,
        });
      }
      if (pathname.endsWith("/contents/dataset_description.json")) {
        // Read at the merge commit the pull request names, never at a moving branch.
        if (url.searchParams.get("ref") !== SHA_A) return new Response(null, { status: 422 });
        if (request.headers.get("Accept") !== "application/vnd.github.raw+json")
          return new Response(null, { status: 406 });
        return Response.json({ Version: VERSION });
      }
      if (pathname.includes("/git/ref/tags/")) return new Response(null, { status: 404 });
      if (pathname.endsWith("/commits/main")) return Response.json({ sha: SHA_A });
      if (/\/pulls\/\d+$/.test(pathname))
        return Response.json({ merge_commit_sha: SHA_A, merged: true, base: { ref: "main" } });
      return new Response(null, { status: 400 });
    },
  });
  previousOrigin = globals.NEMAR_GITHUB_API_URL;
  globals.NEMAR_GITHUB_API_URL = `http://127.0.0.1:${server.port}`;
});

afterEach(() => {
  globals.NEMAR_GITHUB_API_URL = previousOrigin;
  server.stop(true);
  db.close();
  __resetRateLimitStateForTests();
});

function bindings(dispatchEnabled?: string, environment = "production"): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: environment,
    CENTRAL_CHECK_DISPATCH: "0",
    GITHUB_ADMIN_PAT: "test-merge-sweep-token",
    ...(dispatchEnabled === undefined
      ? {}
      : { PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED: dispatchEnabled }),
  } as Bindings;
}

function run(dispatchEnabled?: string, environment = "production") {
  return sweepUntaggedMerges(bindings(dispatchEnabled, environment), NOW);
}

function audits() {
  const rows = db
    .query<{ action: string; resource_type: string; resource_id: string; details: string }, []>(
      "SELECT action, resource_type, resource_id, details FROM audit_log ORDER BY id",
    )
    .all();
  return rows.map((row) => ({ ...row, details: JSON.parse(row.details) }));
}

function expectNoDispatch() {
  expect(dispatches).toEqual([]);
  expect(audits().filter((row) => row.action === REDISPATCH)).toEqual([]);
}

test("reports an untagged merge without dispatch when the owner switch is absent", async () => {
  expect(await run()).toEqual({
    ran: true,
    dispatchEnabled: false,
    merged: 1,
    candidates: 1,
    tagged: 0,
    moved: 0,
    untagged: 1,
    dispatched: 0,
    capped: 0,
    deferred: 0,
    notPublished: 0,
    errors: 0,
    truncated: false,
  });
  expect(audits()).toEqual([
    {
      action: REPORT,
      resource_type: "dataset_pr",
      resource_id: `${DATASET}#${PR}`,
      details: { pr: PR, version: VERSION, merge_commit_sha: SHA_A, dispatch_enabled: false },
    },
  ]);
  const url = new URL(requests[0].path, "https://api.github.com");
  expect(url.searchParams.get("q")).toBe(
    "org:nemarDatasets is:pr is:merged base:main merged:>=2026-12-14T12:00:00+00:00",
  );
  expect(url.searchParams.get("per_page")).toBe("100");
  expect(url.searchParams.get("sort")).toBe("updated");
  expect(url.searchParams.get("order")).toBe("desc");
  expect(requests.slice(1)).toEqual(
    [
      `${repo()}/pulls/${PR}`,
      `${repo()}/contents/dataset_description.json?ref=${SHA_A}`,
      `${repo()}/git/ref/tags/v${VERSION}`,
      `${repo()}/commits/main`,
    ].map((path) => ({ method: "GET", path })),
  );
  expectNoDispatch();
});

test.each(["0", "true", "1 "])("owner switch %j leaves the sweep report-only", async (value) => {
  expect(await run(value)).toMatchObject({ dispatchEnabled: false, untagged: 1, dispatched: 0 });
  expectNoDispatch();
});

test("dispatches run-pr-merge and audits its status when the owner switch is exactly 1", async () => {
  expect(await run("1")).toMatchObject({ dispatchEnabled: true, untagged: 1, dispatched: 1 });
  expect(dispatches).toEqual([
    { event_type: "run-pr-merge", client_payload: { dataset_id: DATASET, pr_number: String(PR) } },
  ]);
  expect(audits()).toEqual([
    {
      action: REPORT,
      resource_type: "dataset_pr",
      resource_id: `${DATASET}#${PR}`,
      details: { pr: PR, version: VERSION, merge_commit_sha: SHA_A, dispatch_enabled: true },
    },
    {
      action: REDISPATCH,
      resource_type: "dataset_pr",
      resource_id: `${DATASET}#${PR}`,
      details: { pr: PR, version: VERSION, status: 204 },
    },
  ]);
});

test("never dispatches an untagged merge after main has moved", async () => {
  responses.set(`${repo()}/commits/main`, () => Response.json({ sha: SHA_B }));
  expect(await run("1")).toMatchObject({ moved: 1, untagged: 0, dispatched: 0 });
  expect(audits()).toEqual([]);
  expectNoDispatch();
});

test("stops at a present version tag", async () => {
  responses.set(`${repo()}/git/ref/tags/v${VERSION}`, () =>
    Response.json({ ref: `refs/tags/v${VERSION}` }),
  );
  expect(await run("1")).toMatchObject({ tagged: 1, untagged: 0, dispatched: 0 });
  expect(requests.map((request) => request.path)).not.toContain(`${repo()}/commits/main`);
  expect(audits()).toEqual([]);
  expectNoDispatch();
});

test.each([{}, { Version: "" }])(
  "uses the workflow's default version for %j",
  async (description) => {
    responses.set(`${repo()}/contents/dataset_description.json`, () => Response.json(description));
    expect(await run()).toMatchObject({ untagged: 1 });
    expect(audits()[0]?.details.version).toBe("1.0.0");
    expect(requests).toContainEqual({ method: "GET", path: `${repo()}/git/ref/tags/v1.0.0` });
  },
);

test("ignores a merge from ten minutes ago", async () => {
  items = [searchItem(DATASET, 10)];
  expect(await run("1")).toMatchObject({ merged: 1, candidates: 0, dispatched: 0 });
  expect(requests).toHaveLength(1);
  expectNoDispatch();
});

test("keeps the newest eligible merge per dataset inside the 72-hour window", async () => {
  items = [
    searchItem(DATASET, 3_000, PR - 1),
    searchItem(DATASET, 30, PR),
    searchItem(DATASET, 10, PR + 1),
    searchItem(NEXT_DATASET, 72 * 60 + 1),
  ];
  seedDataset(NEXT_DATASET);
  expect(await run()).toMatchObject({ merged: 4, candidates: 1, untagged: 1 });
  expect(audits().map((row) => row.resource_id)).toEqual([`${DATASET}#${PR}`]);
});

test("requires both a catalog row and evidence of publication", async () => {
  db.run("DELETE FROM datasets WHERE dataset_id = ?", [DATASET]);
  addCandidate(NEXT_DATASET, "private");
  expect(await run("1")).toMatchObject({ candidates: 2, notPublished: 2, dispatched: 0 });
  expect(requests).toHaveLength(1);
  expect(audits()).toEqual([]);
  expectNoDispatch();
});

test("caps a merge after two prior dispatches", async () => {
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await run("1")).toMatchObject({ dispatched: 1, capped: 0 });
  expect(await run("1")).toMatchObject({ untagged: 1, dispatched: 0, capped: 1 });
  expect(dispatches).toHaveLength(2);
  expect(audits().map((row) => row.action)).toEqual([
    REPORT,
    REDISPATCH,
    REPORT,
    REDISPATCH,
    REPORT,
  ]);
});

test.each([
  ["contents/dataset_description.json", 500],
  [`git/ref/tags/v${VERSION}`, 502],
  [`pulls/${PR}`, 502],
  ["commits/main", 502],
])("defers a failed %s read and processes the next dataset", async (path, status) => {
  addCandidate(NEXT_DATASET);
  const failed = `${repo()}/${path}`;
  responses.set(failed, () => new Response(null, { status }));
  expect(await run("1")).toMatchObject({ errors: 1, deferred: 1, untagged: 1, dispatched: 1 });
  expect(requests.filter((request) => request.path.split("?")[0] === failed)).toHaveLength(1);
  expect(dispatches).toEqual([
    {
      event_type: "run-pr-merge",
      client_payload: { dataset_id: NEXT_DATASET, pr_number: String(PR) },
    },
  ]);
  expect(audits().map((row) => row.resource_id)).toEqual([
    `${NEXT_DATASET}#${PR}`,
    `${NEXT_DATASET}#${PR}`,
  ]);
});

test("defers an unexpected response even when GitHub returns HTTP 200", async () => {
  responses.set(`${repo()}/pulls/${PR}`, () => Response.json({ merge_commit_sha: SHA_A }));
  expect(await run("1")).toMatchObject({ errors: 1, deferred: 1, untagged: 0, dispatched: 0 });
  expectNoDispatch();
});

test("never reads dev repositories, the shared fixtures, other orgs, or invalid dataset IDs", async () => {
  for (const id of ["nm099999", "nm099998", "xx099901", "nm900001", "nm000903", "nm000904"])
    seedDataset(id);
  items.push(
    searchItem("nm099999"),
    searchItem("nm099998"),
    searchItem("xx099901"),
    searchItem("nm900001"),
    { ...searchItem(), repository_url: "https://api.github.com/repos/otherOrg/nm000903" },
    { ...searchItem(), repository_url: "https://api.github.com/repos/nemarDatasets/../x/nm000904" },
  );
  expect(await run("1")).toMatchObject({ merged: 7, candidates: 1, dispatched: 1 });
  for (const id of ["nm099999", "nm099998", "xx099901", "nm900001", "nm000903", "nm000904"])
    expect(requests.some(({ path }) => path.includes(`/${id}`))).toBe(false);
  expect(dispatches).toHaveLength(1);
});

test("returns before any read outside exact production", async () => {
  db.close();
  expect(await run("1", "development")).toMatchObject({ ran: false, dispatched: 0, errors: 0 });
  expect(requests).toEqual([]);
});

test("reports all six untagged merges and dispatches at most five per run", async () => {
  for (let i = 2; i <= 6; i++) addCandidate(`nm00090${i}`);
  expect(await run("1")).toMatchObject({ candidates: 6, untagged: 6, dispatched: 5, deferred: 1 });
  expect(dispatches).toHaveLength(5);
  expect(audits().filter((row) => row.action === REPORT)).toHaveLength(6);
  expect(audits().filter((row) => row.action === REDISPATCH)).toHaveLength(5);
});

test("a run past its dispatch cap counts no more prior dispatches", async () => {
  for (let i = 2; i <= 6; i++) addCandidate(`nm00090${i}`);
  // For each prior-dispatch count query, how many sends had reached GitHub when it was prepared.
  const sendsAtCount: number[] = [];
  const env = bindings("1");
  const d1 = env.DB;
  env.DB = new Proxy(d1, {
    get(target, key, receiver) {
      if (key !== "prepare") return Reflect.get(target, key, receiver);
      return (sql: string) => {
        if (sql.includes("COUNT(*)") && sql.includes("pr_merge_redispatch"))
          sendsAtCount.push(dispatches.length);
        return target.prepare(sql);
      };
    },
  });
  expect(await sweepUntaggedMerges(env, NOW)).toMatchObject({ dispatched: 5, deferred: 1 });
  expect(sendsAtCount).toEqual([0, 1, 2, 3, 4]);
});

test("records a failed dispatch and still counts its slot against the run cap", async () => {
  for (let i = 2; i <= 6; i++) addCandidate(`nm00090${i}`);
  dispatchStatus = 422;
  expect(await run("1")).toMatchObject({ untagged: 6, dispatched: 0, deferred: 6, errors: 5 });
  expect(dispatches).toHaveLength(5);
  const attempts = audits().filter((row) => row.action === REDISPATCH);
  expect(attempts.map((row) => row.details.status)).toEqual([422, 422, 422, 422, 422]);
});

test("caps candidate reads at forty and reports truncation", async () => {
  for (let i = 0; i < 40; i++) addCandidate(`nm0010${String(i).padStart(2, "0")}`);
  expect(await run()).toMatchObject({ merged: 41, candidates: 40, untagged: 40, truncated: true });
  expect(requests).toHaveLength(1 + 4 * 40);
});

test("reports a page GitHub calls incomplete as truncated", async () => {
  incompleteResults = true;
  expect(await run()).toMatchObject({ merged: 1, candidates: 1, untagged: 1, truncated: true });
});

test("reports search truncation without asking GitHub for a second page", async () => {
  searchTotal = 101;
  expect(await run()).toMatchObject({ merged: 101, candidates: 1, untagged: 1, truncated: true });
  expect(requests.filter(({ path }) => path.startsWith(SEARCH))).toHaveLength(1);
});

test.each([500, 403])(
  "a search answered HTTP %d rethrows after logging, and nothing is read or sent",
  async (status) => {
    responses.set(SEARCH, () => new Response(null, { status }));
    let thrown: unknown;
    const lines = await logged(async () => {
      thrown = await run("1").catch((error: unknown) => error);
    });
    expect(thrown).toBeInstanceOf(Error);
    expect(requests).toHaveLength(1);
    expect(lines).toContain(
      "[pr-merge-tag-sweep] merged=0 candidates=0 tagged=0 moved=0 untagged=0 dispatched=0 capped=0 deferred=0 not_published=0 errors=1 truncated=false dispatch_enabled=true",
    );
    expect(audits()).toEqual([]);
    expectNoDispatch();
  },
);

test("an invalid search page rethrows", async () => {
  responses.set(SEARCH, () => Response.json({ total_count: 0, items: {} }));
  await expect(run("1")).rejects.toThrow("Merge search: invalid result page");
  expectNoDispatch();
});

test("a token that cannot be had rethrows before any request", async () => {
  const env = { ...bindings("1"), GITHUB_ADMIN_PAT: undefined } as Bindings;
  await expect(sweepUntaggedMerges(env, NOW)).rejects.toThrow("No GitHub auth configured");
  expect(requests).toEqual([]);
});

test("a failed search makes the scheduled job's heartbeat read failed", async () => {
  responses.set(SEARCH, () => new Response(null, { status: 500 }));
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void waits.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  const handlers = guardD1Handlers(
    heartbeatHandlers({
      fetch: () => new Response(null),
      queue: async () => {},
      email: async () => {},
      scheduled: async (_event, env, c) => {
        // The production wiring in scheduled(), with the test clock: the sweep inside beat, which
        // records the failure, and an empty catch outside so the rejection stays out of waitUntil.
        c.waitUntil(
          beat("pr-merge-tag-sweep", () => sweepUntaggedMerges(env, NOW)).catch(() => {}),
        );
      },
    }),
  );
  await logged(async () => {
    await handlers.scheduled(
      { cron: "0 3 * * *", scheduledTime: NOW.getTime() } as unknown as ScheduledEvent,
      bindings("1"),
      ctx,
    );
    for (let done = 0; done < waits.length; ) {
      const batch = waits.slice(done);
      done = waits.length;
      await Promise.all(batch);
    }
  });
  const row = db
    .query<JobHeartbeatRow, [string]>("SELECT * FROM job_heartbeats WHERE job_id = ?")
    .get("pr-merge-tag-sweep");
  expect(row).toMatchObject({
    last_outcome: "failed",
    consecutive_failures: 1,
    last_error: "Error",
  });
  expectNoDispatch();
});

test("every GitHub read refuses to follow a redirect in a way workerd accepts", async () => {
  const modes: (RequestRedirect | undefined)[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "GET") modes.push(init?.redirect);
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    expect(await run()).toMatchObject({ untagged: 1 });
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(modes).toEqual(["manual", "manual", "manual", "manual", "manual"]);
});

test("a redirected read is deferred, not followed", async () => {
  addCandidate(NEXT_DATASET);
  const moved = `${repo()}/moved-elsewhere`;
  responses.set(`${repo()}/pulls/${PR}`, () =>
    Response.redirect(`${globals.NEMAR_GITHUB_API_URL}${moved}`, 301),
  );
  expect(await run("1")).toMatchObject({ errors: 1, deferred: 1, untagged: 1, dispatched: 1 });
  expect(requests.map(({ path }) => path)).not.toContain(moved);
  expect(dispatches).toHaveLength(1);
});

test("a dispatch the transport throttles before sending writes no redispatch row", async () => {
  // main's read reports the core bucket nearly spent, so the dispatch is refused before it leaves.
  const reset = String(Math.ceil(Date.now() / 1000) + 3_600);
  responses.set(`${repo()}/commits/main`, () =>
    Response.json(
      { sha: SHA_A },
      {
        headers: {
          "X-RateLimit-Remaining": "3",
          "X-RateLimit-Reset": reset,
          "X-RateLimit-Resource": "core",
        },
      },
    ),
  );
  expect(await run("1")).toMatchObject({ untagged: 1, dispatched: 0, deferred: 1, errors: 1 });
  expect(requests.filter(({ method }) => method === "POST")).toEqual([]);
  expectNoDispatch();
  expect(audits().map((row) => row.action)).toEqual([REPORT]);
});
