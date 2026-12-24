import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Server } from "bun";
import { BIDS_CHECK_NAME, VERSION_CHECK_NAME } from "../../shared/dataset-checks";
import { NEMAR_APP_ID } from "../../shared/nemar-app";
import validator from "../../validator-version.json";
import { __resetRateLimitStateForTests } from "../src/services/github/transport";
import { sweepStuckPullRequestChecks } from "../src/services/pr-check-sweep";
import type { Bindings } from "../src/types/bindings";
import { CAPTURE_EMAIL, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";
import { projectOnto } from "./helpers/graphql-select";
import {
  GITHUB_ACTIONS_APP_ID,
  type PrSpec,
  SHA_A,
  SHA_B,
  SHA_C,
  bidsOk,
  prNode,
  versionOk,
} from "./helpers/pr-queue-fixtures";

const DATASET = "nm000901";
const ADMIN = "check-admin@example.org";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CAP_SUBJECT = "[NEMAR] Pull-request checks stopped retrying for 1 check(s)";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const pendingBids = {
  type: "run",
  name: BIDS_CHECK_NAME,
  status: "IN_PROGRESS",
  appId: NEMAR_APP_ID,
} as const;

type RestCheck = ReturnType<typeof completed>;
type RestAnswer = number | { total_count: number; check_runs: RestCheck[] };

let db: Database;
let server: Server;
let previousOrigin: string | undefined;
let pages: Record<string, unknown>[][];
let searchStatus: number;
let dispatchStatus: number;
let requests: string[];
let reads: { repo: string; sha: string; appId: string | null; pageSize: string | null }[];
let dispatches: unknown[];
const rest = new Map<string, RestAnswer>();
const globals = globalThis as { NEMAR_GITHUB_API_URL?: string };

function completed(name: string, conclusion = "success") {
  return {
    id: 10,
    name,
    app: { id: NEMAR_APP_ID },
    status: "completed",
    conclusion: conclusion as string | null,
    html_url: "https://github.com/example/checks/10",
    started_at: ago(7 * HOUR) as string | null,
  };
}

function running(name = BIDS_CHECK_NAME, age = 6 * HOUR + MINUTE): RestCheck {
  return { ...completed(name), status: "in_progress", conclusion: null, started_at: ago(age) };
}

function answer(sha: string, ...checks: RestCheck[]) {
  rest.set(sha, { total_count: checks.length, check_runs: checks });
}

function pr(overrides: Partial<PrSpec> = {}) {
  return prNode({
    ds: DATASET,
    n: 7,
    branch: "fix-readme",
    checks: [pendingBids, versionOk],
    ...overrides,
  });
}

function failing(status: number) {
  return new Response("{}", { status, headers: { "Retry-After": "0" } });
}

beforeEach(() => {
  db = freshDb();
  pages = [[pr()]];
  searchStatus = 200;
  dispatchStatus = 204;
  requests = [];
  reads = [];
  dispatches = [];
  rest.clear();
  answer(SHA_A, running(), completed(VERSION_CHECK_NAME));
  __resetRateLimitStateForTests();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      if (req.method === "POST" && url.pathname === "/graphql") {
        if (searchStatus !== 200) return failing(searchStatus);
        const { query, variables } = (await req.json()) as {
          query: string;
          variables: { after: string | null };
        };
        const page = Number(variables.after ?? 0);
        return Response.json({
          data: projectOnto(query, {
            search: {
              issueCount: pages.flat().length,
              pageInfo: { hasNextPage: page + 1 < pages.length, endCursor: String(page + 1) },
              nodes: pages[page] ?? [],
            },
          }),
        });
      }
      if (req.method === "POST" && url.pathname === "/repos/nemarDatasets/.github/dispatches") {
        dispatches.push(await req.json());
        return dispatchStatus === 204
          ? new Response(null, { status: 204 })
          : failing(dispatchStatus);
      }
      const head = /^\/repos\/nemarDatasets\/([^/]+)\/commits\/([^/]+)\/check-runs$/.exec(
        url.pathname,
      );
      if (req.method === "GET" && head) {
        const [, repo, sha] = head;
        reads.push({
          repo,
          sha,
          appId: url.searchParams.get("app_id"),
          pageSize: url.searchParams.get("per_page"),
        });
        const response = rest.get(sha);
        return typeof response === "number" || !response
          ? failing(response ?? 404)
          : Response.json(response);
      }
      return failing(404);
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

function env(overrides: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "production",
    CENTRAL_CHECK_DISPATCH: "1",
    GITHUB_ADMIN_PAT: "ghp_pr_check_sweep_test",
    EMAIL: CAPTURE_EMAIL,
    ...overrides,
  } as Bindings;
}

function run(
  overrides: Partial<Bindings> = {},
  budget?: number,
  readBudget?: number,
  clock?: () => number,
) {
  return withMailCapture(() =>
    sweepStuckPullRequestChecks(env(overrides), budget, readBudget, clock),
  );
}

function row(sha = SHA_A, check = BIDS_CHECK_NAME) {
  return db
    .query(
      "SELECT * FROM pr_check_redispatches WHERE dataset_id = ? AND head_sha = ? AND check_name = ?",
    )
    .get(DATASET, sha, check);
}

function ageLastAttempt() {
  db.run("UPDATE pr_check_redispatches SET last_at = ? WHERE head_sha = ?", [
    ago(HOUR + MINUTE),
    SHA_A,
  ]);
}

test("redispatches stuck BIDS with the PR head payload", async () => {
  expect(await run()).toMatchObject({ ran: true, redispatched: 1, stuck: 1, errors: 0 });
  expect(reads).toEqual([
    { repo: DATASET, sha: SHA_A, appId: String(NEMAR_APP_ID), pageSize: "100" },
  ]);
  expect(dispatches).toEqual([
    {
      event_type: "run-bids-validation",
      client_payload: {
        dataset_id: DATASET,
        ref: "fix-readme",
        head_sha: SHA_A,
        pr_number: "7",
        validator_version: validator.version,
      },
    },
  ]);
  expect(row()).toMatchObject({ pr_number: 7, count: 1, last_reason: "stuck" });
});

test("redispatches stuck version with exactly four payload keys", async () => {
  pages = [
    [
      pr({
        checks: [
          { ...pendingBids, status: "COMPLETED", conclusion: "SUCCESS" },
          { ...versionOk, status: "IN_PROGRESS", conclusion: null },
        ],
      }),
    ],
  ];
  answer(SHA_A, completed(BIDS_CHECK_NAME), running(VERSION_CHECK_NAME));
  expect(await run()).toMatchObject({ redispatched: 1, stuck: 1, errors: 0 });
  expect(dispatches).toEqual([
    {
      event_type: "run-version-check",
      client_payload: { dataset_id: DATASET, ref: "fix-readme", head_sha: SHA_A, pr_number: "7" },
    },
  ]);
  expect(row(SHA_A, VERSION_CHECK_NAME)).toMatchObject({ count: 1, last_reason: "stuck" });
});

test("redispatches both absent App checks and ignores another App", async () => {
  answer(SHA_A, { ...completed(BIDS_CHECK_NAME), app: { id: GITHUB_ACTIONS_APP_ID } });
  expect(await run()).toMatchObject({ redispatched: 2, stuck: 0, errors: 0 });
  expect(dispatches).toMatchObject([
    { event_type: "run-bids-validation" },
    { event_type: "run-version-check" },
  ]);
  expect(row()).toMatchObject({ count: 1, last_reason: "absent" });
  expect(row(SHA_A, VERSION_CHECK_NAME)).toMatchObject({ count: 1, last_reason: "absent" });
});

test("waits for a check started less than six hours ago", async () => {
  answer(SHA_A, running(BIDS_CHECK_NAME, 6 * HOUR - MINUTE), completed(VERSION_CHECK_NAME));
  expect(await run()).toMatchObject({ redispatched: 0, stuck: 0, errors: 0 });
  expect(dispatches).toEqual([]);
});

test.each(["cancelled", "timed_out", "stale"])("redispatches a %s check", async (conclusion) => {
  answer(SHA_A, completed(BIDS_CHECK_NAME, conclusion), completed(VERSION_CHECK_NAME));
  expect(await run()).toMatchObject({ redispatched: 1, stuck: 0, errors: 0 });
  expect(row()).toMatchObject({ count: 1, last_reason: conclusion });
});

test.each(["failure", "success", "neutral"])("leaves a %s check alone", async (conclusion) => {
  answer(SHA_A, completed(BIDS_CHECK_NAME, conclusion), completed(VERSION_CHECK_NAME));
  expect(await run()).toMatchObject({ redispatched: 0, errors: 0 });
  expect(dispatches).toEqual([]);
  expect(row()).toBeNull();
});

test("skips REST reads when both queue checks pass", async () => {
  pages = [[prNode({ ds: DATASET, n: 7 })]];
  expect(await run()).toMatchObject({ open: 1, candidates: 0, headsRead: 0, errors: 0 });
  expect(reads).toEqual([]);
});

test("caps at three attempts and records one audit and mail", async () => {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, signup_source)
     VALUES ('checkadmin', ?, 'x', 'approved', 'admin', 'cli')`,
    [ADMIN],
  );
  await withMailCapture(async (mail) => {
    for (let count = 1; count <= 3; count++) {
      ageLastAttempt();
      expect(await sweepStuckPullRequestChecks(env())).toMatchObject({
        redispatched: 1,
        capped: 0,
      });
      expect(dispatches).toHaveLength(count);
      expect(row()).toMatchObject({ count, capped_at: null });
    }
    ageLastAttempt();
    const fourth = await sweepStuckPullRequestChecks(env());
    expect(fourth).toEqual({
      ran: true,
      open: 1,
      candidates: 1,
      headsRead: 1,
      readDeferred: 0,
      redispatched: 0,
      stuck: 1,
      capped: 1,
      deferred: 0,
      errors: 0,
      truncated: false,
    });
    expect(dispatches).toHaveLength(3);
    const audits = () =>
      db
        .query<{ resource_id: string; details: string }, []>(
          "SELECT resource_id, details FROM audit_log WHERE action = 'pr_check_redispatch_capped'",
        )
        .all();
    expect(audits()).toEqual([
      {
        resource_id: DATASET,
        details: expect.any(String),
      },
    ]);
    expect(JSON.parse(audits()[0].details)).toEqual({
      pr_number: 7,
      head_sha: SHA_A,
      check: BIDS_CHECK_NAME,
      reason: "stuck",
      check_url: "https://github.com/example/checks/10",
      attempts: 3,
    });
    expect(mail).toHaveLength(1);
    const [message] = sendsTo(mail, ADMIN);
    expect(message?.subject).toBe(CAP_SUBJECT);
    expect(message.html).toContain(
      "A new push to the pull request starts a new count; closing and reopening it dispatches both checks once more through the webhook, but the sweep does not retry that commit again.",
    );
    expect(message.html).toContain(DATASET);
    expect(message.html).toContain(`https://github.com/nemarDatasets/${DATASET}/pull/7`);
    expect(message.html).toContain(SHA_A);
    expect(await sweepStuckPullRequestChecks(env())).toMatchObject({ capped: 1, redispatched: 0 });
    expect(dispatches).toHaveLength(3);
    expect(audits()).toHaveLength(1);
    expect(mail).toHaveLength(1);
  });
});

test("a capped check without the EMAIL binding keeps its audit and reports the refusal", async () => {
  for (let count = 1; count <= 3; count++) {
    ageLastAttempt();
    await run();
  }
  ageLastAttempt();

  const refusals: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    refusals.push(args.map(String).join(" "));
  };
  try {
    await withMailCapture(async (mail) => {
      const summary = await sweepStuckPullRequestChecks(env({ EMAIL: undefined }));
      expect(summary).toMatchObject({ capped: 1, redispatched: 0, errors: 1 });
      expect(mail).toHaveLength(0);
    });
  } finally {
    console.error = original;
  }
  expect(refusals.join("\n")).toContain("the EMAIL send_email binding is not configured");
  expect(dispatches).toHaveLength(3);
  expect(
    db.query("SELECT 1 FROM audit_log WHERE action = 'pr_check_redispatch_capped'").all(),
  ).toHaveLength(1);
});

test("starts at one on a new head after the old head capped", async () => {
  db.run(
    `INSERT INTO pr_check_redispatches (dataset_id, head_sha, check_name, pr_number, count, last_reason, capped_at)
     VALUES (?, ?, ?, 7, 3, 'stuck', ?)`,
    [DATASET, SHA_A, BIDS_CHECK_NAME, ago(HOUR)],
  );
  pages = [[pr({ sha: SHA_B })]];
  answer(SHA_B, running(), completed(VERSION_CHECK_NAME));
  expect(await run()).toMatchObject({ redispatched: 1, capped: 0 });
  expect(dispatches).toMatchObject([{ client_payload: { head_sha: SHA_B } }]);
  expect(row(SHA_B)).toMatchObject({ count: 1 });
  expect(row()).toMatchObject({ count: 3 });
});

test("backs off within the hour after a dispatch", async () => {
  expect(await run()).toMatchObject({ redispatched: 1 });
  expect(await run()).toMatchObject({ redispatched: 0, stuck: 1, errors: 0 });
  expect(dispatches).toHaveLength(1);
  expect(row()).toMatchObject({ count: 1 });
});

test("limits redispatches across sorted search pages", async () => {
  pages = [[pr({ ds: "nm000903", sha: SHA_C })], [pr(), pr({ ds: "nm000902", sha: SHA_B })]];
  answer(SHA_B, running(), completed(VERSION_CHECK_NAME));
  answer(SHA_C, running(), completed(VERSION_CHECK_NAME));
  expect(await run({}, 2)).toMatchObject({ redispatched: 2, deferred: 1, headsRead: 3, errors: 0 });
  expect(dispatches).toMatchObject([
    { client_payload: { head_sha: SHA_A } },
    { client_payload: { head_sha: SHA_B } },
  ]);
});

test("limits REST reads independently of the redispatch budget", async () => {
  pages = [[pr(), pr({ ds: "nm000902", sha: SHA_B })]];
  expect(await run({}, undefined, 1, () => 0)).toMatchObject({
    headsRead: 1,
    readDeferred: 1,
    redispatched: 1,
    errors: 0,
  });
  expect(reads).toHaveLength(1);
});

test("rotates the REST read window across UTC days", async () => {
  const day = 24 * HOUR;
  pages = [[pr(), pr({ ds: "nm000902", sha: SHA_B }), pr({ ds: "nm000903", sha: SHA_C })]];
  for (const sha of [SHA_A, SHA_B, SHA_C]) {
    answer(sha, completed(BIDS_CHECK_NAME), completed(VERSION_CHECK_NAME));
  }
  for (const now of [2 * day, 3 * day]) {
    expect(await run({}, undefined, 1, () => now)).toMatchObject({
      headsRead: 1,
      readDeferred: 2,
      errors: 0,
    });
  }
  expect(reads.map(({ sha }) => sha)).toEqual([SHA_C, SHA_A]);
});

test("keeps the daily read window when a PR is updated between days", async () => {
  const day = 24 * HOUR;
  const three = () => [
    pr(),
    pr({ ds: "nm000902", sha: SHA_B }),
    pr({ ds: "nm000903", sha: SHA_C }),
  ];
  for (const sha of [SHA_A, SHA_B, SHA_C]) {
    answer(sha, completed(BIDS_CHECK_NAME), completed(VERSION_CHECK_NAME));
  }
  pages = [three()];
  expect(await run({}, undefined, 1, () => 3 * day)).toMatchObject({ headsRead: 1, errors: 0 });
  const [a, b, c] = three();
  pages = [[a, { ...b, updatedAt: "2026-12-01T00:00:00Z" }, c]];
  expect(await run({}, undefined, 1, () => 4 * day)).toMatchObject({ headsRead: 1, errors: 0 });
  expect(reads.map(({ sha }) => sha)).toEqual([SHA_A, SHA_B]);
});

test("reads the same window on two runs of one UTC day", async () => {
  const day = 24 * HOUR;
  const [a, b, c] = [pr(), pr({ ds: "nm000902", sha: SHA_B }), pr({ ds: "nm000903", sha: SHA_C })];
  for (const sha of [SHA_A, SHA_B, SHA_C]) {
    answer(sha, completed(BIDS_CHECK_NAME), completed(VERSION_CHECK_NAME));
  }
  pages = [[a, b, c]];
  expect(await run({}, undefined, 1, () => 4 * day + HOUR)).toMatchObject({ headsRead: 1 });
  pages = [[a, b, { ...c, updatedAt: "2026-12-01T00:00:00Z" }]];
  expect(await run({}, undefined, 1, () => 4 * day + 20 * HOUR)).toMatchObject({ headsRead: 1 });
  expect(reads.map(({ sha }) => sha)).toEqual([SHA_B, SHA_B]);
});

test("ages a check without a start from its own first sighting", async () => {
  const queued = { ...running(), id: 41, status: "queued", started_at: null };
  answer(SHA_A, queued, completed(BIDS_CHECK_NAME), completed(VERSION_CHECK_NAME));
  expect(await run()).toMatchObject({ redispatched: 0, stuck: 0, errors: 0 });
  expect(row()).toMatchObject({ count: 0, seen_check_id: 41, seen_at: expect.any(String) });
  db.run("UPDATE pr_check_redispatches SET seen_at = ?", [ago(6 * HOUR + MINUTE)]);
  expect(await run()).toMatchObject({ redispatched: 1, stuck: 1, errors: 0 });
  answer(SHA_A, queued, { ...queued, id: 42 }, completed(VERSION_CHECK_NAME));
  expect(await run()).toMatchObject({ redispatched: 0, stuck: 0, errors: 0 });
  expect(row()).toMatchObject({ count: 1, seen_check_id: 42 });
});

test("loses the claim without dispatching when another writer advances the count", async () => {
  expect(await run()).toMatchObject({ redispatched: 1 });
  ageLastAttempt();
  let intercepted = false;
  const dbWithWriter = interceptingD1(realD1(db), (sql) => {
    if (!sql.includes("count = pr_check_redispatches.count + 1")) return;
    intercepted = true;
    db.run("UPDATE pr_check_redispatches SET count = 2 WHERE head_sha = ?", [SHA_A]);
  });
  expect(await run({ DB: dbWithWriter })).toMatchObject({ redispatched: 0, errors: 0 });
  expect(intercepted).toBe(true);
  expect(dispatches).toHaveLength(1);
  expect(row()).toMatchObject({ count: 2 });
});

test.each([
  ["absent", undefined],
  ["0", "0"],
  ["true", "true"],
] as const)("makes no calls with the switch set to %s", async (_, switchValue) => {
  const d1Calls: string[] = [];
  const DB = interceptingD1(realD1(db), (sql) => {
    d1Calls.push(sql);
  });
  expect(await run({ DB, CENTRAL_CHECK_DISPATCH: switchValue })).toMatchObject({ ran: false });
  expect(requests).toEqual([]);
  expect(d1Calls).toEqual([]);
});

test.each([
  ["development", "development"],
  ["staging", "staging"],
  ["test", "test"],
  ["unset", undefined],
] as const)("makes no calls outside production (%s)", async (_, environment) => {
  const d1Calls: string[] = [];
  const DB = interceptingD1(realD1(db), (sql) => {
    d1Calls.push(sql);
  });
  expect(await run({ DB, ENVIRONMENT: environment })).toMatchObject({ ran: false });
  expect(requests).toEqual([]);
  expect(d1Calls).toEqual([]);
});

test("skips dev-owned repositories and the shared fixture", async () => {
  pages = [[pr({ ds: "xx090001" }), pr({ ds: "nm099999" })]];
  expect(await run()).toMatchObject({ open: 2, candidates: 0, headsRead: 0, errors: 0 });
  expect(reads).toEqual([]);
  expect(dispatches).toEqual([]);
  expect(db.query("SELECT * FROM pr_check_redispatches").all()).toEqual([]);
});

test("resolves with one error when GraphQL fails", async () => {
  searchStatus = 500;
  expect(await run()).toMatchObject({ ran: true, errors: 1, headsRead: 0, redispatched: 0 });
  expect(reads).toEqual([]);
  expect(dispatches).toEqual([]);
});

test("continues with other PRs after a check-run read fails", async () => {
  pages = [[pr(), pr({ ds: "nm000902", sha: SHA_B })]];
  rest.set(SHA_A, 500);
  answer(SHA_B, running(), completed(VERSION_CHECK_NAME));
  expect(await run()).toMatchObject({ headsRead: 2, redispatched: 1, errors: 1 });
  expect(dispatches).toMatchObject([{ client_payload: { head_sha: SHA_B } }]);
});

test("treats a partial check-run list as unreadable", async () => {
  rest.set(SHA_A, { total_count: 101, check_runs: [completed(VERSION_CHECK_NAME)] });
  expect(await run()).toMatchObject({ errors: 1, redispatched: 0 });
  expect(dispatches).toEqual([]);
  expect(row()).toBeNull();
});

test("keeps a claimed attempt after dispatch returns 422", async () => {
  dispatchStatus = 422;
  expect(await run()).toMatchObject({ errors: 1, redispatched: 0 });
  expect(dispatches).toHaveLength(1);
  expect(row()).toMatchObject({ count: 1, last_reason: "stuck" });
});

test("skips the REST read for an early repository with both checks green", async () => {
  pages = [[pr({ ds: "nm000103", checks: [bidsOk("nm000103"), versionOk] })]];
  expect(await run()).toMatchObject({ candidates: 0, headsRead: 0, redispatched: 0, errors: 0 });
  expect(reads).toEqual([]);
  expect(dispatches).toEqual([]);
});

test("uses the fork head branch from headRefName", async () => {
  pages = [[pr({ forkOwner: "contributor", branch: "fork/dataset-edits" })]];
  expect(await run()).toMatchObject({ redispatched: 1, errors: 0 });
  expect(dispatches).toMatchObject([{ client_payload: { ref: "fork/dataset-edits" } }]);
});

test("prunes rows older than 30 days and leaves younger rows alone", async () => {
  pages = [[]];
  db.run(
    `INSERT INTO pr_check_redispatches (dataset_id, head_sha, check_name, pr_number, updated_at)
     VALUES (?, ?, ?, 7, datetime('now', '-31 days')), (?, ?, ?, 7, datetime('now', '-29 days'))`,
    [DATASET, SHA_A, BIDS_CHECK_NAME, DATASET, SHA_B, BIDS_CHECK_NAME],
  );
  expect(await run()).toMatchObject({ open: 0, redispatched: 0, errors: 0 });
  expect(row()).toBeNull();
  expect(row(SHA_B)).not.toBeNull();
});
