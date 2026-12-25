/** The real admin routes on Miniflare D1, with GitHub dispatch counted on loopback. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PublicationDispatchRun } from "../../shared/contract/publication-review-admin";
import { parseScreenReport } from "../../shared/identifier-screen-report";
import { PUBLICATION_REVIEW_DEADLINE_MINUTES } from "../../shared/publication-review";
import { assertLoopbackApi } from "../../test/helpers/loopback-api";
import { SCREEN_REPORT_DEADLINE_MINUTES } from "../src/services/identifier-screen";
import { hashApiKey } from "../src/services/token";
import type { Bindings } from "../src/types/bindings";
import { CAPTURE_EMAIL, withMailCapture } from "./helpers/cloudflare-email";
import { SCREENED_HEAD, mainRefAnswer } from "./helpers/identifier-screen";
import { miniflareD1ForFile } from "./helpers/miniflare-d1";
import { screenReportBodyFor } from "./helpers/publication-review";
import { makePublicationReviewApp } from "./helpers/publication-review-app";

const ADMIN_KEY = "repeat-admin-key-0123456789abcdef0123456789abcdef";
const OTHER_HEAD = "d".repeat(40);
const db = miniflareD1ForFile({
  async seed(d1) {
    await d1
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, status, role, email_verified)
       VALUES (1, 'repeatadmin', 'repeatadmin@example.org', 'x', 'approved', 'admin', 1)`,
      )
      .run();
    await d1
      .prepare("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (1, ?, ?)")
      .bind(await hashApiKey(ADMIN_KEY), ADMIN_KEY.slice(0, 8))
      .run();
  },
});

const app = makePublicationReviewApp();
const headers = { Authorization: `Bearer ${ADMIN_KEY}` };
const dispatches: Array<{ event_type: string; client_payload: { dataset_id: string } }> = [];
let failNext = false;
const gitHubGlobal = globalThis as { NEMAR_GITHUB_API_URL?: string };
const originalGitHubUrl = gitHubGlobal.NEMAR_GITHUB_API_URL;
let github: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  github = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/repos/nemarDatasets/.github/dispatches") {
        dispatches.push((await req.json()) as (typeof dispatches)[number]);
        if (failNext) {
          failNext = false;
          return new Response("Dispatch refused", { status: 500 });
        }
        return new Response(null, { status: 204 });
      }
      return mainRefAnswer(req, SCREENED_HEAD) ?? new Response(null, { status: 404 });
    },
  });
  gitHubGlobal.NEMAR_GITHUB_API_URL = github.url.origin;
});

afterAll(() => {
  gitHubGlobal.NEMAR_GITHUB_API_URL = originalGitHubUrl;
  github?.stop(true);
});

function env(): Bindings {
  return {
    DB: db.d1 as unknown as D1Database,
    ENVIRONMENT: "production",
    API_BASE_URL: "http://127.0.0.1",
    PRESCREEN_CALLBACK_SECRET: "repeat-callback-secret",
    PUBLICATION_REVIEW_ENABLED: "1",
    GITHUB_ADMIN_PAT: "ghp_repeat_test",
    // With no EMAIL binding, an attempted send fails before calling the service.
  } as Bindings;
}

function screenReport(dataset: string, head = SCREENED_HEAD): string {
  return JSON.stringify(parseScreenReport(screenReportBodyFor(dataset, "clean", head)));
}

async function seedRequest(dataset: string) {
  await db.d1
    .prepare(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, github_repo)
     VALUES (?, 'A local repeat-dispatch fixture', 1, 'active', 'private', ?)`,
    )
    .bind(dataset, `nemarDatasets/${dataset}`)
    .run();
  const row = await db.d1
    .prepare(
      `INSERT INTO publication_requests (dataset_id, requested_by, status, anonymous,
                                       identifier_screen_status, identifier_screen_report)
     VALUES (?, 1, 'requested', 0, 'clean', ?) RETURNING id`,
    )
    .bind(dataset, screenReport(dataset))
    .first<{ id: number }>();
  if (!row) throw new Error("Publication request did not seed");
  return row.id;
}

const OPERATIONS = [
  { command: "start", path: "review/start", event: "run-publication-review", state: "dispatched" },
  {
    command: "screen",
    path: "identifier-screen",
    event: "run-identifier-screen",
    state: "pending",
  },
] as const;

function post(path: string, bindings = env()) {
  return app.handle(new Request(`http://127.0.0.1${path}`, { method: "POST", headers }), bindings);
}

type CliResponse = "normal" | "dropped response" | "HTTP 500" | "HTTP 500 before forwarding";

async function runCli(
  command: string,
  dataset: string,
  endpoint: string,
  responseMode: CliResponse,
) {
  const calls: string[] = [];
  const config = mkdtempSync(join(tmpdir(), "nemar-dispatch-cli-"));
  writeFileSync(
    join(config, "config.json"),
    JSON.stringify({
      activeAccount: "repeatadmin",
      accounts: { repeatadmin: { apiKey: ADMIN_KEY } },
    }),
  );
  const preload = join(config, "clock.ts");
  // The Worker and its D1 keep real time. Skew only the CLI's wall clock so the old age check
  // would accept the unchanged 60-second-old run.
  const skewed = responseMode === "HTTP 500 before forwarding";
  if (skewed) {
    writeFileSync(preload, "const now = Date.now; Date.now = () => now() - 120_000;\n");
  }
  const api = createServer(async (req, res) => {
    if (req.url === "/notices" || req.url === "/datasets/facets") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ notices: [] }));
      return;
    }
    calls.push(`${req.method} ${req.url}`);
    const isDispatch = req.method === "POST" && req.url === endpoint;
    if (isDispatch && responseMode === "HTTP 500 before forwarding") {
      res
        .writeHead(500, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: "Dispatch never reached the Worker" }));
      return;
    }
    const response = await app.handle(
      new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: { Authorization: req.headers.authorization ?? "" },
      }),
      env(),
    );
    if (isDispatch && response.status === 202) {
      if (responseMode === "dropped response") {
        req.socket.destroy();
        return;
      }
      if (responseMode === "HTTP 500") {
        res.writeHead(500).end("Lost dispatch result");
        return;
      }
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      api.once("error", reject);
      api.listen(0, "127.0.0.1", resolve);
    });
    const address = api.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP port");
    const childEnv = {
      NEMAR_CONFIG_DIR: config,
      TEST_API_URL: `http://127.0.0.1:${address.port}`,
      NEMAR_GITHUB_API_URL: github.url.origin,
      NEMAR_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
    };
    assertLoopbackApi(childEnv, "publish-repeat-safe");
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "run",
        ...(skewed ? ["--preload", preload] : []),
        join(import.meta.dir, "../../src/index.ts"),
        "admin",
        "repo",
        "publish",
        command,
        dataset,
      ],
      env: childEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exit, output: stdout + stderr, calls };
  } finally {
    api.close();
    rmSync(config, { recursive: true, force: true });
  }
}

async function ageDispatch(requestId: number, command: string, seconds: number) {
  const review = command === "start";
  const row = await db.d1
    .prepare(
      review
        ? `UPDATE publication_reviews SET created_at = datetime('now', ?) WHERE request_id = ?
          RETURNING id, state, created_at AS started_at`
        : `UPDATE publication_requests SET identifier_screen_dispatched_at = datetime('now', ?)
          WHERE id = ? RETURNING id, identifier_screen_status AS state,
          identifier_screen_dispatched_at AS started_at`,
    )
    .bind(`-${seconds} seconds`, requestId)
    .first<PublicationDispatchRun>();
  if (row === null) throw new Error("No dispatch to age");
  return row;
}

for (const [index, operation] of OPERATIONS.entries()) {
  const { command, path, event, state } = operation;
  const conflict =
    command === "start" ? { code: "running" } : { error: "identifier_screen_pending" };
  const count = (dataset: string) =>
    dispatches.filter(
      (call) => call.event_type === event && call.client_payload.dataset_id === dataset,
    ).length;

  test(`${command} refuses a repeat and lets a stale dispatch be replaced`, async () => {
    const dataset = `nm00092${index}`;
    const requestId = await seedRequest(dataset);
    const endpoint = `/admin/publish/${dataset}/${path}`;
    const first = await post(endpoint);
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { review_id?: number };

    const repeat = await post(endpoint);
    expect(count(dataset)).toBe(1);
    expect(repeat.status).toBe(409);
    expect(await repeat.json()).toMatchObject({
      ...conflict,
      run: { id: firstBody.review_id ?? requestId, state, started_at: expect.any(String) },
    });

    if (command === "start") {
      // The previous review is still in flight while another screen is pending.
      await db.d1
        .prepare(
          "UPDATE publication_requests SET identifier_screen_status = 'pending' WHERE id = ?",
        )
        .bind(requestId)
        .run();
      const duringScreen = await post(endpoint);
      expect(await duringScreen.json()).toMatchObject(conflict);
      // A newly screened commit still cannot start while the previous review is in flight.
      await db.d1
        .prepare(
          "UPDATE publication_requests SET identifier_screen_status = 'clean', identifier_screen_report = ? WHERE id = ?",
        )
        .bind(screenReport(dataset, OTHER_HEAD), requestId)
        .run();
      expect((await post(endpoint)).status).toBe(409);
      expect(count(dataset)).toBe(1);
      await db.d1
        .prepare("UPDATE publication_reviews SET created_at = datetime('now', ?) WHERE id = ?")
        .bind(`-${PUBLICATION_REVIEW_DEADLINE_MINUTES + 1} minutes`, firstBody.review_id)
        .run();
    } else {
      await db.d1
        .prepare(
          "UPDATE publication_requests SET identifier_screen_dispatched_at = datetime('now', ?) WHERE id = ?",
        )
        .bind(`-${SCREEN_REPORT_DEADLINE_MINUTES + 1} minutes`, requestId)
        .run();
    }
    expect((await post(endpoint)).status).toBe(202);
    expect(count(dataset)).toBe(2);
  });

  test(`${command} lets only one concurrent request dispatch`, async () => {
    const dataset = `nm00095${index}`;
    const requestId = await seedRequest(dataset);
    const endpoint = `/admin/publish/${dataset}/${path}`;
    const [accepted, refused] = (await Promise.all([post(endpoint), post(endpoint)])).sort(
      (a, b) => a.status - b.status,
    );
    expect([accepted.status, refused.status]).toEqual([202, 409]);
    const { review_id } = (await accepted.json()) as { review_id?: number };
    const body = await refused.json();
    expect(body).toMatchObject({
      ...conflict,
      run: { id: review_id ?? requestId, state, started_at: expect.any(String) },
    });
    if (command === "screen") expect(body).not.toHaveProperty("code");
    expect(count(dataset)).toBe(1);
  });

  test(`${command} can dispatch again after GitHub refuses the claim's dispatch`, async () => {
    const dataset = `nm00096${index}`;
    await seedRequest(dataset);
    const endpoint = `/admin/publish/${dataset}/${path}`;
    await withMailCapture(async (calls) => {
      const bindings = { ...env(), EMAIL: CAPTURE_EMAIL };
      failNext = true;
      try {
        const failed = await post(endpoint, bindings);
        expect(failed.status).toBe(command === "start" ? 502 : 202);
        expect(await failed.json()).toMatchObject(
          command === "start" ? { code: "dispatch_failed" } : { status: "error" },
        );
        expect(count(dataset)).toBe(1);
        await app.settled();
        expect(calls).toEqual([
          expect.objectContaining({
            to: "repeatadmin@example.org",
            subject: expect.stringContaining(dataset),
          }),
        ]);
        const next = await post(endpoint);
        expect(next.status).toBe(202);
        expect(await next.json()).toMatchObject(
          command === "start" ? { started: true } : { status: "pending" },
        );
        expect(count(dataset)).toBe(2);
      } finally {
        failNext = false;
      }
    });
  });

  for (const failure of ["dropped response", "HTTP 500"] as const) {
    test(`${command} checks the stored run after a ${failure}`, async () => {
      const dataset = `nm0009${failure === "HTTP 500" ? 4 : 3}${index}`;
      const requestId = await seedRequest(dataset);
      const endpoint = `/admin/publish/${dataset}/${path}`;
      if (failure === "HTTP 500") {
        // A stale review restarts with the same id, so its changed created_at must count.
        expect((await post(endpoint)).status).toBe(202);
        const minutes =
          command === "start"
            ? PUBLICATION_REVIEW_DEADLINE_MINUTES
            : SCREEN_REPORT_DEADLINE_MINUTES;
        await ageDispatch(requestId, command, (minutes + 1) * 60);
      }

      const result = await runCli(command, dataset, endpoint, failure);
      const read = `GET /admin/publish/${dataset}/review`;
      expect(result).toEqual({
        exit: 0,
        output: expect.stringContaining("The earlier request landed"),
        calls: [read, `POST ${endpoint}`, read],
      });
      expect(count(dataset)).toBe(failure === "HTTP 500" ? 2 : 1);
    });
  }

  test(`${command} describes a running dispatch on a fresh invocation`, async () => {
    const dataset = `nm00097${index}`;
    const requestId = await seedRequest(dataset);
    const endpoint = `/admin/publish/${dataset}/${path}`;
    expect((await post(endpoint)).status).toBe(202);
    const run = await ageDispatch(requestId, command, 60);

    const result = await runCli(command, dataset, endpoint, "normal");

    expect(result.exit).toBe(0);
    const label = command === "start" ? "Review" : "Identifier screen";
    expect(result.output).toContain(
      `${label} #${run.id} (${run.state}, started ${run.started_at}) is already in flight; not started again.`,
    );
    expect(result.output).not.toContain("request landed");
    expect(result.calls).toEqual([`GET /admin/publish/${dataset}/review`, `POST ${endpoint}`]);
    expect(count(dataset)).toBe(1);
  });

  test(`${command} leaves an unchanged older run alone after an unforwarded HTTP 500`, async () => {
    const dataset = `nm00098${index}`;
    const requestId = await seedRequest(dataset);
    const endpoint = `/admin/publish/${dataset}/${path}`;
    expect((await post(endpoint)).status).toBe(202);
    await ageDispatch(requestId, command, 60);
    const before = count(dataset);

    const result = await runCli(command, dataset, endpoint, "HTTP 500 before forwarding");

    expect(result.exit).toBe(1);
    expect(result.output).toContain("Dispatch never reached the Worker");
    expect(result.output).not.toContain("request landed");
    const read = `GET /admin/publish/${dataset}/review`;
    expect(result.calls).toEqual([read, `POST ${endpoint}`, read]);
    expect(count(dataset) - before).toBe(0);
  });
}

test("screen refuses a running screen on a different request of the same dataset", async () => {
  const dataset = "nm000990";
  const activeId = await seedRequest(dataset);
  const previous = await db.d1
    .prepare(
      `INSERT INTO publication_requests
         (dataset_id, requested_by, status, anonymous, requested_at,
          identifier_screen_status, identifier_screen_dispatched_at)
       VALUES (?, 1, 'denied', 0, datetime('now', '-1 day'), 'pending', datetime('now'))
       RETURNING id, identifier_screen_dispatched_at AS started_at`,
    )
    .bind(dataset)
    .first<{ id: number; started_at: string }>();
  expect(previous?.id).not.toBe(activeId);

  const refused = await post(`/admin/publish/${dataset}/identifier-screen`);

  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    error: "identifier_screen_pending",
    run: { ...previous, state: "pending" },
  });
  expect(dispatches.filter((call) => call.client_payload.dataset_id === dataset)).toHaveLength(0);
});
