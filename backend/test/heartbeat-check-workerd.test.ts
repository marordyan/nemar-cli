/**
 * The daily heartbeat check on its first production run, in workerd.
 *
 * Release 0.10.71 ran the check for the first time and its ledger row read `failed`, `TypeError`,
 * after about a second. Bun's `fetch` accepts `redirect: "error"`; workerd's refuses it with a
 * TypeError before any request leaves. Every guarded read swallowed that and reported "could not
 * read", and the first unguarded call (the tracking issue list) rejected the whole check.
 *
 * WHAT RUNS IN WORKERD: the api Worker's own default export (`src/index.ts`: the D1 guard, the
 * heartbeat wrapper, the real `scheduled` handler with every job of the 30-minute tick, the
 * production gate and the check's `beat` and its log lines), bundled by Bun, with the deployed
 * compatibility settings, on Miniflare's D1 with every migration applied. The one thing added is in
 * `helpers/heartbeat-check-worker.ts`: the GitHub address is pointed at a stand-in on loopback.
 * Outbound requests to anywhere else are refused and counted.
 * CI TIER: unit-pure. An in-process Miniflare; no request leaves loopback.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Glob } from "bun";
import { Miniflare } from "miniflare";
import ts from "typescript";
import type { JobHeartbeatRow } from "../src/services/heartbeat";
import { HEARTBEAT_REGISTRY } from "../src/services/heartbeat-registry";
import { startMiniflareWithD1Template } from "./helpers/miniflare-d1";
import { keepMiniflareForFile, selectOne } from "./helpers/miniflare-lifecycle";
import { wranglerCompatibility } from "./helpers/worker-bundle";

const PAT = "loopback-fixture-token";
const CRON = "*/30 * * * *";
const TRACKING_ISSUES = "/repos/nemarDatasets/.github/issues";
const NIGHTLY = "/repos/nemarOrg/nemar-cli/actions/workflows/nightly-tests.yml";
const ELSEWHERE = "/elsewhere";
const DAY_MS = 86_400_000;

/**
 * The Worker stamps a claimed run with its real clock, and a day is claimed once, so both ticks are
 * placed from today: the first late on this UTC day (production's first run was a 21:30 tick), the
 * second at noon two days on, which is past the first run's stamp whenever this file runs.
 */
const TODAY = Math.floor(Date.now() / DAY_MS) * DAY_MS;
const FIRST_RUN = new Date(TODAY + 21.5 * 3_600_000);
const LATER_RUN = new Date(TODAY + 2 * DAY_MS + 12 * 3_600_000);

type Seen = { method: string; path: string; authorization: string | null };

let server: ReturnType<typeof Bun.serve>;
let bundled = "";
let seen: Seen[] = [];
const outside: string[] = [];
let logs = "";
let instant = FIRST_RUN;
let redirected: string | null = null;
let tracker: { number: number; title: string; state: string; body: string } | null = null;

beforeAll(async () => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname: path } = new URL(req.url);
      seen.push({ method: req.method, path, authorization: req.headers.get("Authorization") });
      if (path === redirected) {
        return new Response(null, {
          status: 302,
          headers: { Location: `${server.url.origin}${ELSEWHERE}` },
        });
      }
      if (path === ELSEWHERE) return Response.json({ state: "active" });
      if (path === TRACKING_ISSUES && req.method === "GET") {
        return Response.json(tracker ? [tracker] : []);
      }
      if (path === TRACKING_ISSUES && req.method === "POST") {
        const { title, body } = (await req.json()) as { title: string; body: string };
        tracker = { number: 12, title, state: "open", body };
        return Response.json(tracker, { status: 201 });
      }
      if (path === `${TRACKING_ISSUES}/12` && req.method === "PATCH" && tracker) {
        tracker = { ...tracker, ...((await req.json()) as { body?: string }) };
        return Response.json(tracker);
      }
      if (path === `${TRACKING_ISSUES}/12/comments` && req.method === "POST") {
        return Response.json({ id: 1 }, { status: 201 });
      }
      const runs = /^\/repos\/(.+)\/actions\/workflows\/[^/]+\/runs$/.exec(path);
      if (runs) {
        const time = instant.toISOString().replace(".000Z", "Z");
        return Response.json({
          workflow_runs: [
            {
              conclusion: "success",
              created_at: time,
              updated_at: time,
              html_url: `https://github.com/${runs[1]}/actions/runs/42`,
            },
          ],
        });
      }
      if (/\/actions\/workflows\/[^/]+$/.test(path)) return Response.json({ state: "active" });
      if (path.endsWith("/actions/runs")) return Response.json({ workflow_runs: [] });
      if (path === "/rate_limit") return Response.json({});
      return new Response(null, { status: 404 });
    },
  });
  // The api Worker is bundled here, once, in a hook with its own budget; every start reads the text.
  const build = await Bun.build({
    entrypoints: [`${import.meta.dir}/helpers/heartbeat-check-worker.ts`],
    target: "browser",
    format: "esm",
    external: ["node:*", "cloudflare:*"],
  });
  const [output] = build.outputs;
  if (!build.success || !output) {
    throw new Error(`bundling the Worker failed: ${build.logs.join("\n")}`);
  }
  bundled = await output.text();
}, 120_000);

/**
 * The api Worker in workerd with its database, kept by the lifecycle helper. A replacement instance
 * starts from the same first-run ledger a new one does, with every migration applied and no row. Its
 * later tests share that one ledger, so a replacement mid-file still fails them: the ledger starts
 * empty again, and the tests after it expect the rows an earlier tick wrote.
 */
const kept = keepMiniflareForFile({
  start: () => {
    const { date, flags } = wranglerCompatibility();
    return startMiniflareWithD1Template(
      ["DB"],
      (d1Persist) =>
        new Miniflare({
          modules: true,
          script: bundled,
          compatibilityDate: date,
          compatibilityFlags: flags,
          d1Databases: ["DB"],
          d1Persist,
          // What the Bun tests of the check hand the Worker: the database, production, the token.
          bindings: {
            ENVIRONMENT: "production",
            GITHUB_ADMIN_PAT: PAT,
            GITHUB_API_STAND_IN: server.url.origin,
          },
          // Every request the Worker sends passes here; only the stand-in is reachable.
          outboundService: async (request) => {
            const url = new URL(request.url);
            if (url.origin !== server.url.origin) {
              outside.push(url.origin);
              return new Response(null, { status: 599 }) as never;
            }
            return (await fetch(url, {
              method: request.method,
              headers: [...request.headers],
              body: request.body === null ? undefined : await request.arrayBuffer(),
              redirect: "manual",
            })) as never;
          },
          handleRuntimeStdio(stdout, stderr) {
            for (const stream of [stdout, stderr]) {
              stream.on("data", (chunk: Buffer) => {
                logs += chunk.toString();
              });
            }
          },
        }),
    );
  },
  probe: async ({ mf }) => selectOne(await mf.getD1Database("DB")),
});

afterAll(async () => {
  server?.stop(true);
  expect(outside).toEqual([]);
});

/** One tick of the real scheduled handler; the check's own log lines, once its line has arrived. */
async function tick(at: Date): Promise<string[]> {
  instant = at;
  seen = [];
  logs = "";
  const worker = await kept.current.mf.getWorker();
  await worker.scheduled({ cron: CRON, scheduledTime: at });
  const lines = () => logs.split("\n").filter((line) => line.startsWith("[heartbeat-check]"));
  // The runtime's output arrives on a stream, after the tick has settled.
  for (let waited = 0; lines().length === 0 && waited < 5_000; waited += 20) await Bun.sleep(20);
  return lines();
}

async function checkRow(): Promise<JobHeartbeatRow | null> {
  const d1 = await kept.current.mf.getD1Database("DB");
  return d1
    .prepare("SELECT * FROM job_heartbeats WHERE job_id = 'heartbeat-check'")
    .first<JobHeartbeatRow>();
}

test("the first production run reads GitHub, files the issue and is recorded ok", async () => {
  const lines = await tick(FIRST_RUN);

  // The Worker's own account of the run: its report line, not `tick failed: TypeError: ...`.
  expect(lines).toHaveLength(1);
  // Lateness is not asserted: the tick's other jobs are stamped with the runtime's real clock.
  expect(lines[0]).toStartWith("[heartbeat-check] late=");
  // This PAT-only fixture cannot read the private backup workflow or its repository discovery.
  expect(lines[0]).toContain(" unreadable=2 ");
  expect(tracker?.body).toContain("| db-backup | github | unreadable |");
  expect(lines[0]).toEndWith("issue=created");

  // The ledger row production showed as `failed`, `TypeError`.
  expect(await checkRow()).toMatchObject({
    last_outcome: "ok",
    last_error: null,
    consecutive_failures: 0,
  });
  const d1 = await kept.current.mf.getD1Database("DB");
  const { results: seeded } = await d1.prepare("SELECT job_id FROM job_heartbeats").all();
  expect(seeded.length).toBe(HEARTBEAT_REGISTRY.length);

  // Every kind of GitHub call left the Worker: workflow reads, discovery, the credential probe,
  // the issue list and the issue itself. Each carried the token; nothing was retried without it.
  const paths = seen.map(({ method, path }) => `${method} ${path}`);
  expect(paths).toContain(`GET ${NIGHTLY}`);
  expect(paths).toContain(`GET ${NIGHTLY}/runs`);
  expect(paths).toContain("GET /repos/nemarOrg/nemar-cli/actions/runs");
  expect(paths).toContain("GET /rate_limit");
  expect(paths).toContain(`GET ${TRACKING_ISSUES}`);
  expect(paths).toContain(`POST ${TRACKING_ISSUES}`);
  expect(seen.filter(({ authorization }) => authorization !== `Bearer ${PAT}`)).toEqual([]);

  // The token was probed, so it has a credential row.
  const credential = await d1
    .prepare("SELECT state FROM credential_states WHERE label = 'GITHUB_ADMIN_PAT'")
    .first<{ state: string }>();
  expect(credential).toEqual({ state: "no_expiry" });
});

test("a redirect is not followed in workerd: the target is never asked and the read is unreadable", async () => {
  redirected = NIGHTLY;
  const lines = await tick(LATER_RUN);
  redirected = null;

  // The redirect was answered, and nothing, with or without the token, went to its target.
  expect(seen.filter(({ path }) => path === NIGHTLY)).toEqual([
    { method: "GET", path: NIGHTLY, authorization: `Bearer ${PAT}` },
  ]);
  expect(seen.filter(({ path }) => path === ELSEWHERE)).toEqual([]);

  // The read failed: not `ok`, not an absent workflow, but "could not read", in the count and the issue.
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(" unreadable=3 ");
  expect(tracker?.body).toContain("| nightly-tests | github | unreadable |");
  expect((await checkRow())?.last_outcome).toBe("ok");
});

/**
 * Every `redirect: "error"` written as a property with a literal value, whatever the key's quoting,
 * the line breaks or the comments around it. A value that reaches `fetch` through a constant, a
 * spread or a computed key is NOT found: text and syntax cannot follow a value, so the workerd run
 * above is the proof for the check, and this is only a net for the plain spelling elsewhere.
 */
function redirectErrorLines(file: string): string[] {
  const text = readFileSync(file, "utf-8");
  if (!text.includes("redirect")) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
      node.name.text === "redirect" &&
      ts.isStringLiteralLike(node.initializer) &&
      node.initializer.text === "error"
    ) {
      found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test('no Worker source writes redirect: "error", which workerd refuses', () => {
  // The Worker bundles `shared/` beside its own source.
  const roots = [`${import.meta.dir}/../src`, `${import.meta.dir}/../../shared`];
  const files = roots.flatMap((root) =>
    [...new Glob("**/*.ts").scanSync(root)].map((file) => `${root}/${file}`),
  );
  expect(files.length).toBeGreaterThan(100);
  expect(files.flatMap(redirectErrorLines)).toEqual([]);
});

test("the guard sees a quoted key, a value on the next line and a commented neighbor, and skips comments", () => {
  const dir = `${tmpdir()}/nemar-redirect-guard-${process.pid}`;
  const cases: [string, number][] = [
    ['fetch(u, { redirect: "error" });', 1],
    ["fetch(u, { 'redirect': 'error' });", 1],
    ["fetch(u, {\n  redirect:\n    // why\n    `error`,\n});", 1],
    ["fetch('https://h/x', { /* a */ redirect /* b */ : 'error' }); // tail", 1],
    [
      '// fetch(u, { redirect: "error" });\n/*\n * redirect: "error"\n */\nfetch(u, { redirect: "manual" });',
      0,
    ],
    ['const text = "redirect: \\"error\\"";', 0],
  ];
  mkdirSync(dir);
  try {
    for (const [index, [code, count]] of cases.entries()) {
      const file = `${dir}/case-${index}.ts`;
      writeFileSync(file, code);
      expect(redirectErrorLines(file)).toHaveLength(count);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
