/**
 * `nemar admin compute pipeline run|stamps` (epic #2005 phase A6, #2011; ADR 0118), driven through the
 * real entry point against the REAL routes: the Worker's admin router behind its real authentication and
 * admin middleware, over real SQLite carrying every migration, Miniflare's R2 through the Worker's own
 * bindings and the Tapis stand-in behind it (which recorded nothing from a real tenant), served on a
 * loopback port and reached through TEST_API_URL. What the command prints is what the route answers.
 *
 * The properties, each with a test of its own: `--eligible --limit 2` dispatches two; one dataset, with and
 * without a version, is dispatched; a dry run WRITES NOTHING, against a Worker that is not production and
 * has compute off; a live run against a Worker with compute off exits 1 with its word; a refused dataset
 * exits 1 with the word and the terms that block it; `--json` prints the Worker's answer and nothing else on
 * standard output; wrong arguments are refused before anything is sent; a member's key and no key exit 1;
 * `stamps` prints, filters and pages; an answer with keys the CLI does not know is shown, not refused; and
 * no token, address or identity is printed.
 *
 * CI TIER: integration, like the other CLI suites that start the binary against a local server.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "bun";
import { Miniflare } from "miniflare";
import { registerRunner } from "../backend/src/services/compute-runners";
import type { Bindings } from "../backend/src/types/bindings";
import {
  COMPUTE_KEYS,
  type ComputeWho,
  makeComputeApp,
  seedComputeUsers,
} from "../backend/test/helpers/compute-app";
import { COMPUTE_RESET_BUDGET_MS } from "../backend/test/helpers/compute-harness";
import {
  type LifecycleFixture,
  startLifecycleFixture,
} from "../backend/test/helpers/compute-lifecycle-fixture";
import {
  FLOOR_TUPLE,
  drive,
  finishAtTapis,
  floorOutputs,
  fundPipelines,
  seedEegDataset,
  seedPipelinesAccount,
} from "../backend/test/helpers/compute-pipeline-fixture";
import { setPolicy } from "../backend/test/helpers/compute-seed";
import {
  type GithubCompareStandin,
  startGithubCompareStandin,
} from "../backend/test/helpers/github-compare-standin";
import { keepMiniflareForFile } from "../backend/test/helpers/miniflare-lifecycle";
import { newJobId, seedDerivative, seedIcaStamp } from "../backend/test/helpers/quality-fixture";
import { sizedServingIndex } from "../backend/test/helpers/serving-index-fixture";
import { DEFAULT_COMPUTE_POLICY } from "../shared/contract/compute";
import {
  ComputePipelineGridResponseSchema,
  ComputePipelineRunDetailResponseSchema,
  ComputePipelineRunResponseSchema,
  ComputePipelineStatusResponseSchema,
  ComputeRunQualityResponseSchema,
  PIPELINE_RELEASE_REFUSALS,
  PIPELINE_RUN_RELEASE_REFUSALS,
} from "../shared/contract/compute-admin";
import { cellText, refusalText } from "../src/commands/admin-compute-pipeline";

const CLI_ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const REPO_ROOT = join(import.meta.dir, "..");
const handle = makeComputeApp();
/** The registry's current nemar-floor version and engine, escaped for a pattern. */
const reText = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const FLOOR_VERSION_RE = reText(FLOOR_TUPLE.version);
const FLOOR_ENGINE_RE = reText(FLOOR_TUPLE.engine);

let fx: LifecycleFixture;
let configDir: string;
/** Requests the server saw (the `/notices` call of the CLI is not counted). */
let seen: string[] = [];
let augment = false;
let returnRefusalAsResult = false;
/** What the Worker's environment is for a request: production with compute on, unless a test says. */
let workerEnv: Partial<Bindings> = {};

const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/notices") return Response.json({ notices: [] });
    seen.push(`${req.method} ${url.pathname}${url.search}`);
    const res = await handle(req, fx.env(workerEnv));
    if (
      returnRefusalAsResult &&
      res.status === 409 &&
      url.pathname === "/admin/compute/pipeline/run"
    ) {
      // The current runner route returns a named refusal as HTTP 409. Exercise the CLI's result
      // formatter by carrying that real refusal in the run response's results array.
      return Response.json({
        ok: true,
        dry_run: false,
        recipe: "nemar-floor",
        executor: "runner",
        results: [await res.json()],
        dispatched: 0,
        stopped_by: null,
      });
    }
    if (augment && res.ok) {
      const body = (await res.json()) as Record<string, any>;
      body.future_top_level = { added: "by a newer worker" };
      for (const r of body.results ?? []) r.future_nested = 7;
      for (const s of body.stamps ?? []) s.future_nested = 7;
      for (const r of body.rows ?? []) r.future_nested = 7;
      return Response.json(body, { status: res.status });
    }
    return res;
  },
});
const API = `http://127.0.0.1:${server.port}`;

beforeAll(async () => {
  fx = await startLifecycleFixture({ githubTags: true });
}, 120_000);

afterAll(async () => {
  server.stop(true);
  await fx?.dispose();
}, 30_000);

beforeEach(async () => {
  await fx.reset();
  await seedComputeUsers(fx.harness.db);
  seen = [];
  augment = false;
  returnRefusalAsResult = false;
  workerEnv = {};
  configDir = mkdtempSync(join(tmpdir(), "nemar-compute-pipeline-cli-"));
}, COMPUTE_RESET_BUDGET_MS);

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

interface Ran {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCli(who: ComputeWho | null, args: string[]): Promise<Ran> {
  if (who === null) {
    rmSync(join(configDir, "config.json"), { force: true });
  } else {
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
        activeAccount: "computecli",
        accounts: { computecli: { apiKey: COMPUTE_KEYS[who] } },
      }),
    );
  }
  const env = {
    NEMAR_CONFIG_DIR: configDir,
    TEST_API_URL: API,
    NEMAR_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
  };
  const proc = spawn({
    cmd: [process.execPath, "run", CLI_ENTRY, "admin", "compute", "pipeline", ...args],
    cwd: REPO_ROOT,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return { stdout, stderr, exitCode: await proc.exited };
}

async function world(ids = ["nm000104", "nm000105", "nm000106"]) {
  const env = fx.env();
  await seedPipelinesAccount(env);
  await fundPipelines(env);
  for (const id of ids) await seedEegDataset(env, id);
  return env;
}

const count = async (env: Bindings, table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0;

/** No credential of any strategy: the Worker cannot submit to Tapis. */
const NO_TAPIS: Partial<Bindings> = {
  TAPIS_USERNAME: undefined,
  TAPIS_PASSWORD: undefined,
  TAPIS_SERVICE_TOKEN: undefined,
};

describe("run --eligible", () => {
  test("its help says what is eligible, the dry run, and that a live run needs compute", async () => {
    const r = await runCli("admin", ["run", "--help-all"]);
    expect(r.exitCode).toBe(0);
    for (const text of ["--dry-run", "--eligible", "live_attempt_exists", "compute_disabled"]) {
      expect(r.stdout).toContain(text);
    }
  });

  test("its help says the run is bounded by the live cap, the daily cap and 10 per invocation", async () => {
    const r = await runCli("admin", ["run", "--help-all"]);
    expect(r.exitCode).toBe(0);
    const text = r.stdout.replace(/\s+/g, " ");
    for (const phrase of [
      "bounded by the live cap of the pool, the daily cap and at most 10 per invocation",
      "over_concurrency or daily_cap_reached",
      "counts toward the daily cap and is not refused by it",
    ]) {
      expect(text).toContain(phrase);
    }
  });

  test("a pool with room for 2 dispatches 2 of 5, stops by over_concurrency, and prints the room", async () => {
    await setPolicy(fx.env().DB, fx.ownerId, {
      pipelines: {
        ...DEFAULT_COMPUTE_POLICY.pipelines,
        maxLiveJobs: { cpu: 2, gpu: 4 },
      },
    });
    const env = await world(["nm000104", "nm000105", "nm000106", "nm000107", "nm000108"]);
    const r = await runCli("admin", ["run", "nemar-floor", "--eligible", "--limit", "5"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("nemar-floor: dispatched 2 of 2 tried");
    expect(r.stdout).toContain("stopped by over_concurrency");
    expect(r.stdout).toContain(
      "room before the run: 50 left of the daily cap, 2 left of the live cap, 12 left under the tenant ceiling; bounded by the live cap of the pool",
    );
    expect(await count(env, "compute_jobs")).toBe(2);
    const again = await runCli("admin", ["run", "nemar-floor", "--eligible", "--limit", "5"]);
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain("dispatched 0 of 0 tried");
    expect(again.stdout).toContain("stopped by over_concurrency");
    expect(await count(env, "compute_jobs")).toBe(2);
  });

  test("a named dataset on a full pool exits 1 with over_concurrency and its sentence", async () => {
    await setPolicy(fx.env().DB, fx.ownerId, {
      pipelines: { ...DEFAULT_COMPUTE_POLICY.pipelines, maxLiveJobs: { cpu: 1, gpu: 4 } },
    });
    await world();
    expect((await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104"])).exitCode).toBe(
      0,
    );
    const r = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000105"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr + r.stdout).toContain("over_concurrency");
    expect(r.stderr + r.stdout).toContain(
      "NEMAR's pipelines already have as many live jobs as the owner allows.",
    );
  });

  test("--eligible --limit 2 dispatches two of three and says which", async () => {
    const env = await world();
    const r = await runCli("admin", ["run", "nemar-floor", "--eligible", "--limit", "2"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("nemar-floor: dispatched 2 of 2 tried");
    expect(r.stdout).toContain("nm000104 v1.0.0: dispatched (attempt 1, job job_");
    expect(r.stdout).toContain("nm000105 v1.0.0: dispatched");
    expect(r.stdout).not.toContain("nm000106");
    expect(await count(env, "compute_pipeline_stamps")).toBe(2);
    expect(await count(env, "compute_jobs")).toBe(2);
    expect(seen).toEqual(["POST /admin/compute/pipeline/run"]);
  });

  test("a pool that refuses is said: stopped by insufficient_balance, exit 0", async () => {
    const env = fx.env();
    await seedPipelinesAccount(env);
    await seedEegDataset(env, "nm000104");
    const r = await runCli("owner", ["run", "nemar-floor", "--eligible"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("dispatched 0 of 1 tried");
    expect(r.stdout).toContain("refused, insufficient_balance");
    expect(r.stdout).toContain("stopped by insufficient_balance");
  });
});

describe("run --dataset", () => {
  test("one dataset is dispatched at its newest version, and a version can be named", async () => {
    const env = fx.env();
    await seedPipelinesAccount(env);
    await fundPipelines(env);
    await seedEegDataset(env, "nm000104", {
      versions: [
        ["1.0.0", "2026-01-01 00:00:00"],
        ["1.1.0", "2026-02-01 00:00:00"],
      ],
    });
    const newest = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104"]);
    expect(newest.exitCode).toBe(0);
    expect(newest.stdout).toContain("nm000104 v1.1.0: dispatched");
    const named = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104@1.0.0"]);
    expect(named.exitCode).toBe(0);
    expect(named.stdout).toContain("nm000104 v1.0.0: dispatched");
  });

  test("--rerun runs a finished dataset again and says which stamp it follows; without it the Worker refuses (MUTATION: drop request.rerun)", async () => {
    const env = await world(["nm000104"]);
    const first = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104", "--json"]);
    expect(first.exitCode).toBe(0);
    const made = JSON.parse(first.stdout).results[0];
    await finishAtTapis(fx, env, made.job_id, { outputs: floorOutputs() });

    const plain = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104"]);
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr + plain.stdout).toContain("live_attempt_exists");

    const again = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104", "--rerun"]);
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain(
      `nm000104 v1.0.0: dispatched (attempt 2, rerun of stamp ${made.stamp_id}`,
    );
    const stamps = await runCli("admin", ["stamps"]);
    expect(stamps.stdout).toContain(`attempt 2 (rerun of ${made.stamp_id})`);
  });

  test("a refused dataset exits 1 with the Worker's word and the terms that block it", async () => {
    const env = await world(["nm000104"]);
    await seedEegDataset(env, "nm000105", { visibility: "private", modalities: "meg" });
    const r = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000105"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("dataset_not_eligible, blocked by public, eeg");
    expect(await count(env, "compute_pipeline_stamps")).toBe(0);
    await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104"]);
    const again = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104"]);
    expect(again.exitCode).toBe(1);
    expect(again.stdout + again.stderr).toContain("live_attempt_exists");
  });

  test("a live run against a Worker with compute off exits 1 with compute_disabled and writes nothing", async () => {
    const env = await world(["nm000104"]);
    workerEnv = { COMPUTE_ENABLED: undefined };
    const r = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("compute_disabled");
    expect(await count(env, "compute_pipeline_stamps")).toBe(0);
  });

  test("a live run against a Worker with no Tapis credential exits 1 with tapis_unconfigured and writes nothing", async () => {
    const env = await world(["nm000104"]);
    workerEnv = NO_TAPIS;
    const r = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("tapis_unconfigured");
    expect(await count(env, "compute_pipeline_stamps")).toBe(0);
    expect(await count(env, "compute_jobs")).toBe(0);
    expect(await count(env, "audit_log")).toBe(0);
  });
});

describe("--dry-run", () => {
  test("against a Worker that is not production and has compute off, it answers and writes nothing", async () => {
    const env = await world();
    workerEnv = {
      ENVIRONMENT: "development",
      COMPUTE_ENABLED: undefined,
      COMPUTE_RUNTIME_IMAGE: undefined,
    };
    const before = [
      await count(env, "compute_pipeline_stamps"),
      await count(env, "compute_jobs"),
      await count(env, "compute_ledger"),
      await count(env, "audit_log"),
      fx.tapis.log.length,
    ];
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--eligible",
      "--limit",
      "2",
      "--dry-run",
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("dry run of nemar-floor: nothing was written");
    expect(r.stdout).toContain("estimated hold per job: 48 SU, in total 96 SU");
    expect(r.stdout).toContain("compute OFF, runtime image NOT SET, pipelines account present");
    expect(r.stdout).toContain("would dispatch 2:");
    expect(r.stdout).toContain("nm000104 v1.0.0");
    expect(r.stdout).toContain(
      "room now: 50 left of the daily cap, 8 left of the live cap, 12 left under the tenant ceiling; bounded by the limit asked for",
    );
    expect([
      await count(env, "compute_pipeline_stamps"),
      await count(env, "compute_jobs"),
      await count(env, "compute_ledger"),
      await count(env, "audit_log"),
      fx.tapis.log.length,
    ]).toEqual(before);
  });

  test("a Tapis dry run says whether Tapis is configured (MUTATION: drop the Tapis part of the needs line)", async () => {
    await world(["nm000104"]);
    const args = ["run", "nemar-floor", "--dataset", "nm000104", "--dry-run"];
    const on = await runCli("admin", args);
    expect(on.exitCode).toBe(0);
    expect(on.stdout).toContain("pipelines account present, Tapis configured");
    workerEnv = NO_TAPIS;
    const off = await runCli("admin", args);
    expect(off.exitCode).toBe(0);
    expect(off.stdout).toContain("pipelines account present, Tapis NOT CONFIGURED");
    const json = await runCli("admin", [...args, "--json"]);
    const answer = JSON.parse(json.stdout);
    expect(ComputePipelineRunResponseSchema.safeParse(answer).success).toBe(true);
    expect(answer.config.tapis_configured).toBe(false);
  });

  test("the queue's dry run is trimmed to 10 per invocation, and says so", async () => {
    await setPolicy(fx.env().DB, fx.ownerId, {
      pipelines: {
        ...DEFAULT_COMPUTE_POLICY.pipelines,
        dailyJobCap: 100,
        maxLiveJobs: { cpu: 100, gpu: 4 },
      },
    });
    await world(Array.from({ length: 12 }, (_, i) => `nm${String(104 + i).padStart(6, "0")}`));
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--eligible",
      "--limit",
      "100",
      "--dry-run",
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("would dispatch 10:");
    expect(r.stdout).toContain("bounded by the bound of 10 per invocation, run it again for more");
  });

  test("for one dataset it says what blocks it", async () => {
    await world(["nm000104"]);
    const env = fx.env();
    await seedEegDataset(env, "nm000105", { withdrawnAt: "2026-02-01 00:00:00" });
    const r = await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000105", "--dry-run"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("would dispatch 0:");
    expect(r.stdout).toContain("blocked: dataset_not_eligible [not_withdrawn]");
  });

  test("the queue's dry run counts what fails each term", async () => {
    const env = await world(["nm000104"]);
    await seedEegDataset(env, "nm000105", { visibility: "private" });
    const r = await runCli("admin", ["run", "nemar-floor", "--eligible", "--dry-run"]);
    expect(r.stdout).toContain("datasets failing each term: public 1");
    expect(await count(env, "compute_pipeline_stamps")).toBe(0);
  });

  test("--json prints the Worker's answer, and only that, on standard output", async () => {
    await world();
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--eligible",
      "--limit",
      "1",
      "--dry-run",
      "--json",
    ]);
    expect(r.exitCode).toBe(0);
    const body = JSON.parse(r.stdout);
    expect(ComputePipelineRunResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({
      ok: true,
      dry_run: true,
      would_dispatch: [{ dataset_id: "nm000104" }],
    });
    expect(r.stderr.trim()).toBe("");
  });
});

describe("refusals before anything is sent", () => {
  const bad: Array<[string, string[]]> = [
    ["neither a dataset nor --eligible", ["run", "nemar-floor"]],
    [
      "both a dataset and --eligible",
      ["run", "nemar-floor", "--dataset", "nm000104", "--eligible"],
    ],
    ["a malformed recipe", ["run", "Nemar_Floor", "--eligible"]],
    ["a malformed dataset", ["run", "nemar-floor", "--dataset", "../etc/passwd"]],
    ["a dataset with two versions", ["run", "nemar-floor", "--dataset", "nm000104@1@2"]],
    ["a malformed version", ["run", "nemar-floor", "--dataset", "nm000104@1 0"]],
    ["a limit with a dataset", ["run", "nemar-floor", "--dataset", "nm000104", "--limit", "2"]],
    ["a limit of 0", ["run", "nemar-floor", "--eligible", "--limit", "0"]],
    ["a limit over the maximum", ["run", "nemar-floor", "--eligible", "--limit", "101"]],
    ["a fractional limit", ["run", "nemar-floor", "--eligible", "--limit", "1.5"]],
    ["a rerun of the eligible datasets", ["run", "nemar-floor", "--eligible", "--rerun"]],
    [
      "a rerun that is a dry run",
      ["run", "nemar-floor", "--dataset", "nm000104", "--rerun", "--dry-run"],
    ],
    ["a stamps state that is not one", ["stamps", "--state", "done"]],
    ["a stamps dataset that is not one", ["stamps", "--dataset", "nope"]],
    ["a stamps limit over the maximum", ["stamps", "--limit", "201"]],
    ["a stamps cursor that is not a number", ["stamps", "--before", "x"]],
    ["a stamps recipe that is not one", ["stamps", "--recipe", "A B"]],
    ["a grid status that is not one", ["status", "--status", "sleeping"]],
    ["a grid executor that is not one", ["status", "--executor", "ssh"]],
    ["a grid runner that is not one", ["status", "--runner", "rnr_x"]],
    [
      "a grid runner with --executor tapis",
      ["status", "--executor", "tapis", "--runner", `rnr_${"ab".repeat(12)}`],
    ],
    ["a grid limit over the maximum", ["status", "--limit", "501"]],
    ["a grid cursor that is not a dataset", ["status", "--after", "nope"]],
    ["a grid recipe version that is not one", ["status", "--recipe-version", "a/b"]],
    ["the stamp list's --state on the grid", ["status", "--state", "failed"]],
    ["the stamp list's --before on the grid", ["status", "--before", "3"]],
    ["a stamp id that is not one", ["failures", "abc"]],
    ["a stamp id of 0", ["failures", "0"]],
  ];
  for (const [name, args] of bad) {
    test(`${name}: exit 1, and nothing is sent`, async () => {
      const r = await runCli("admin", args);
      expect([name, r.exitCode]).toEqual([name, 1]);
      expect(seen).toEqual([]);
    });
  }

  test("a member's key and no key at all exit 1", async () => {
    await world(["nm000104"]);
    for (const args of [
      ["run", "nemar-floor", "--eligible", "--dry-run"],
      ["stamps"],
      ["status"],
      ["failures", "1"],
    ]) {
      expect((await runCli("member", args)).exitCode).toBe(1);
      expect((await runCli(null, args)).exitCode).toBe(1);
    }
  });

  test("an unknown recipe exits 1 with recipe_unknown", async () => {
    await world(["nm000104"]);
    const r = await runCli("admin", ["run", "nemar-nope", "--dataset", "nm000104"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("recipe_unknown");
  });
});

describe("stamps", () => {
  async function stamped() {
    const env = await world();
    await runCli("admin", ["run", "nemar-floor", "--eligible", "--limit", "3"]);
    seen = [];
    return env;
  }

  test("prints each stamp on a line, newest first, with its state and job", async () => {
    await stamped();
    const r = await runCli("admin", ["stamps"]);
    expect(r.exitCode).toBe(0);
    const lines = r.stdout.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(
      new RegExp(
        `nm000106 v1\\.0\\.0\\s+nemar-floor ${FLOOR_VERSION_RE} ${FLOOR_ENGINE_RE} bids attempt 1\\s+dispatched job job_[0-9a-f]{24}`,
      ),
    );
    expect(lines[2]).toContain("nm000104");
  });

  test("filters are sent and applied, and a page says how to continue", async () => {
    await stamped();
    const one = await runCli("admin", ["stamps", "--dataset", "nm000105"]);
    expect(one.stdout.trim().split("\n")).toHaveLength(1);
    expect(seen.at(-1)).toBe("GET /admin/compute/pipeline/status?dataset=nm000105");
    expect((await runCli("admin", ["stamps", "--state", "succeeded"])).stdout).toContain(
      "no stamps",
    );
    const page = await runCli("admin", ["stamps", "--limit", "2"]);
    expect(page.stdout).toMatch(/more: --before \d+/);
    const next = await runCli("admin", [
      "stamps",
      "--limit",
      "2",
      "--before",
      page.stdout.match(/--before (\d+)/)?.[1] as string,
    ]);
    expect(next.stdout.trim().split("\n")).toHaveLength(1);
  });

  test("a finished job shows as succeeded, and a failure shows its word", async () => {
    const env = await world(["nm000104", "nm000105"]);
    await runCli("admin", ["run", "nemar-floor", "--eligible", "--limit", "2"]);
    const jobOf = async (dataset: string) =>
      (
        await env.DB.prepare(
          `SELECT j.id, j.tapis_uuid FROM compute_pipeline_stamps s JOIN compute_jobs j ON j.id = s.job_id
            WHERE s.dataset_id = ?1`,
        )
          .bind(dataset)
          .first<{ id: string; tapis_uuid: string }>()
      )?.id as string;
    await finishAtTapis(fx, env, await jobOf("nm000104"), { outputs: floorOutputs() });
    const failing = await jobOf("nm000105");
    const uuid = (
      await env.DB.prepare("SELECT tapis_uuid FROM compute_jobs WHERE id = ?1")
        .bind(failing)
        .first<{ tapis_uuid: string }>()
    )?.tapis_uuid as string;
    await drive(fx, env, failing, uuid, "FAILED", "JOB_LAUNCH_FAILURE");
    const r = await runCli("admin", ["stamps"]);
    expect(r.stdout).toMatch(/nm000104 .*succeeded job job_/);
    expect(r.stdout).toMatch(/nm000105 .*failed launch_failed job job_/);
  });

  test("--json prints the Worker's answer, and only that", async () => {
    await stamped();
    const r = await runCli("admin", ["stamps", "--json"]);
    expect(r.exitCode).toBe(0);
    const body = JSON.parse(r.stdout);
    expect(ComputePipelineStatusResponseSchema.safeParse(body).success).toBe(true);
    expect(body.stamps).toHaveLength(3);
    expect(r.stderr.trim()).toBe("");
  });
});

describe("status: the grid (ADR 0134 decision 5, epic #2324 phase 4a)", () => {
  async function finishedOne() {
    const env = await world(["nm000104", "nm000105"]);
    await runCli("admin", ["run", "nemar-floor", "--dataset", "nm000104"]);
    const job = (
      await env.DB.prepare(
        "SELECT j.id FROM compute_pipeline_stamps s JOIN compute_jobs j ON j.id = s.job_id WHERE s.dataset_id = 'nm000104'",
      ).first<{ id: string }>()
    )?.id as string;
    await finishAtTapis(fx, env, job, { outputs: floorOutputs() });
    seen = [];
    return env;
  }

  test("--json prints the Worker's answer and only that, and asks for a sync unless --no-sync", async () => {
    await finishedOne();
    const r = await runCli("admin", ["status", "--json"]);
    expect(r.exitCode).toBe(0);
    expect(r.stderr.trim()).toBe("");
    const body = JSON.parse(r.stdout);
    expect(ComputePipelineGridResponseSchema.safeParse(body).success).toBe(true);
    expect(seen).toEqual(["GET /admin/compute/pipeline/grid?recipe=nemar-floor&sync=1"]);
    // The sync reached the finished run, so its row shows its end.
    expect(body.rows.find((x: Record<string, any>) => x.dataset_id === "nm000104").status).toBe(
      "finished",
    );
    seen = [];
    await runCli("admin", ["status", "--json", "--no-sync"]);
    expect(seen).toEqual(["GET /admin/compute/pipeline/grid?recipe=nemar-floor"]);
  });

  test("every option is sent as its query parameter (MUTATION: drop one)", async () => {
    await world(["nm000104"]);
    const runner = `rnr_${"ab".repeat(12)}`;
    const r = await runCli("admin", [
      "status",
      "--recipe",
      "nemar-floor",
      "--status",
      "finished",
      "--recipe-version",
      "1.0.0-b2",
      "--executor",
      "runner",
      "--runner",
      runner,
      "--dataset",
      "nm000104",
      "--limit",
      "2",
      "--after",
      "nm000103",
      "--no-sync",
      "--json",
    ]);
    expect(r.exitCode).toBe(0);
    expect(seen).toEqual([
      `GET /admin/compute/pipeline/grid?recipe=nemar-floor&recipe_version=1.0.0-b2&executor=runner&runner=${runner}&status=finished&dataset=nm000104&after=nm000103&limit=2`,
    ]);
  });

  test("the table has the coverage, the legend, a row per dataset and its cells", async () => {
    await finishedOne();
    const r = await runCli("admin", ["status"]);
    expect(r.exitCode).toBe(0);
    const lines = r.stdout.trim().split("\n");
    expect(lines[0]).toMatch(
      new RegExp(
        `^nemar-floor ${FLOOR_VERSION_RE}: covered 1 of 2 eligible \\(50%\\), complete [01], at any recipe version 1$`,
      ),
    );
    expect(r.stdout).toContain("cells: passed/total; F<n> n failed");
    const header = lines.find((l) => l.startsWith("dataset")) as string;
    expect(header).toMatch(
      /dataset\s+version\s+run\s+exec\s+status\s+import\s+preprocess\s+quality\s+stored/,
    );
    expect(lines.find((l) => l.startsWith("nm000104"))).toMatch(
      /nm000104\s+v1\.0\.0\s+#\d+\s+tapis\s+finished\s+\S/,
    );
    expect(lines.find((l) => l.startsWith("nm000105"))).toMatch(
      /nm000105\s+1\.0\.0\s+-\s+-\s+not_started\s+-\s+-\s+-\s+-/,
    );
    const page = await runCli("admin", ["status", "--limit", "1"]);
    expect(page.stdout).toContain("more: --after nm000104");
  });

  test("status filters interrupted runs and shows I in the cells", async () => {
    const env = await finishedOne();
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET state = 'failed', refusal_code = 'runner_interrupted' WHERE dataset_id = 'nm000104'",
    ).run();
    const r = await runCli("admin", ["status", "--status", "interrupted", "--no-sync"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("interrupted 1");
    expect(r.stdout).toContain("I interrupted");
    expect(r.stdout.split("\n").find((line) => line.startsWith("nm000104"))).toMatch(
      /\sinterrupted\s+(?:\d+\/\d+ )?I\s/,
    );
    expect(r.stdout).not.toContain("nm000105");
  });

  test("status filters held tuples and shows H in the cells", async () => {
    const env = await finishedOne();
    await env.DB.prepare(
      "UPDATE compute_pipeline_stamps SET state = 'failed', refusal_code = 'runner_interrupted' WHERE dataset_id = 'nm000104'",
    ).run();
    await env.DB.prepare(
      `INSERT INTO compute_pipeline_stamps
         (dataset_id, version, recipe, recipe_version, engine, input, attempt, state, refusal_code)
       SELECT s.dataset_id, s.version, s.recipe, s.recipe_version, s.engine, s.input,
              s.attempt + copies.value, s.state, s.refusal_code
         FROM compute_pipeline_stamps s CROSS JOIN json_each('[1,2,3,4]') copies
        WHERE s.dataset_id = 'nm000104'`,
    ).run();
    const r = await runCli("admin", ["status", "--status", "held", "--no-sync"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("held 1");
    expect(r.stdout.split("\n").find((line) => line.startsWith("nm000104"))).toMatch(
      /\sheld\s+(?:\d+\/\d+ )?H\s/,
    );
  });

  test("a cell's mark that is an Object prototype word is printed as the word, not looked up (MUTATION: index the table)", () => {
    for (const mark of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const text = cellText({
        mark,
        counts: { passed: 1, failed: 0, skipped: 0, total: 2 },
        reconciled: false,
        disagreement: false,
        listed: 0,
      });
      expect([mark, text]).toEqual([mark, `1/2 ${mark}`]);
    }
    expect(
      cellText({
        mark: "failed",
        counts: { passed: 1, failed: 1, skipped: 0, total: 2 },
        reconciled: true,
        disagreement: false,
        listed: 1,
      }),
    ).toBe("1/2 F1");
  });

  test("--state and --before point to the stamp list", async () => {
    const r = await runCli("admin", ["status", "--state", "failed"]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("pipeline stamps");
  });

  test("failures prints a run's checkpoints and failures, and --json the Worker's answer", async () => {
    const env = await finishedOne();
    const stamp = (
      await env.DB.prepare(
        "SELECT id FROM compute_pipeline_stamps WHERE dataset_id = 'nm000104'",
      ).first<{ id: number }>()
    )?.id as number;
    await runCli("admin", ["status"]); // syncs, so the run is reconciled
    const json = await runCli("admin", ["failures", String(stamp), "--json"]);
    expect(json.exitCode).toBe(0);
    expect(ComputePipelineRunDetailResponseSchema.safeParse(JSON.parse(json.stdout)).success).toBe(
      true,
    );
    const text = await runCli("admin", ["failures", String(stamp)]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain(`stamp ${stamp}: nm000104 v1.0.0 nemar-floor`);
    expect(text.stdout).toMatch(/import: \w+, \d+ passed, \d+ failed, \d+ skipped of \d+/);
    seen = [];
    const big = await runCli("admin", ["failures", "1000000001"]);
    expect(big.exitCode).toBe(1);
    expect(seen).toEqual(["GET /admin/compute/pipeline/runs/1000000001"]);
    expect(big.stdout + big.stderr).toContain("There is no such pipeline stamp.");
    const missing = await runCli("admin", ["failures", "999999"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout + missing.stderr).toContain("There is no such pipeline stamp.");
  });
});

describe("quality <stamp-id>", () => {
  const derivativesHost = keepMiniflareForFile({
    start: async () => {
      const mf = new Miniflare({
        modules: true,
        script: "export default { fetch() { return new Response('ok') } }",
        compatibilityDate: "2024-12-01",
        r2Buckets: ["COMPUTE_DERIVATIVES"],
      });
      try {
        const bucket = (await mf.getR2Bucket("COMPUTE_DERIVATIVES")) as unknown as R2Bucket;
        await bucket.list({ limit: 1 });
        return { mf, bucket };
      } catch (err) {
        await mf.dispose().catch(() => {});
        throw err;
      }
    },
    probe: ({ bucket }) => bucket.list({ limit: 1 }),
  });

  /** A stored canary derivative of a nemar-ica run, with a recordings table of `n` succeeded rows. */
  async function canary(n: number): Promise<number> {
    workerEnv = {
      COMPUTE_DERIVATIVES: derivativesHost.current.bucket,
      COMPUTE_DERIVATIVES_BUCKET_NAME: "nemar-compute-derivatives",
    };
    const db = fx.env().DB;
    const jobId = newJobId();
    const stampId = await seedIcaStamp(db, { datasetId: "nm000104", jobId });
    const key = await seedDerivative(db, { datasetId: "nm000104", stampId, jobId });
    const rows = ["path\tstatus\tcode\tstep"];
    for (let i = 0; i < n; i++) {
      const sub = `sub-${String(i).padStart(3, "0")}`;
      rows.push(`${sub}/eeg/${sub}_task-rest_eeg.edf\tsucceeded\tn/a\tn/a`);
    }
    await derivativesHost.current.bucket.put(
      `d/${key}/desc-nemarica_recordings.tsv`,
      `${rows.join("\n")}\n`,
    );
    return stampId;
  }

  test("prints the derivative's word, its dates and a page of succeeded recordings; --after pages on", async () => {
    const stamp = await canary(120);
    const first = await runCli("admin", ["quality", String(stamp)]);
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toContain(`stamp ${stamp}: nm000104 v1.0.0 nemar-ica`);
    expect(first.stdout).toContain(", canary");
    expect(first.stdout).toContain("stored; administrators only");
    expect(first.stdout).toContain("stored 2026-11-20 10:00:00, expires 2099-01-01 00:00:00");
    expect(first.stdout).toContain("120 succeeded recordings");
    expect(first.stdout).toContain("    sub-000/eeg/sub-000_task-rest_eeg.edf");
    expect(first.stdout).not.toContain("sub-100/");
    expect(first.stdout).toContain("more: --after sub-099/eeg/sub-099_task-rest_eeg.edf");
    seen = [];
    const next = await runCli("admin", [
      "quality",
      String(stamp),
      "--after",
      "sub-099/eeg/sub-099_task-rest_eeg.edf",
    ]);
    expect(next.exitCode).toBe(0);
    expect(seen).toEqual([
      `GET /admin/compute/pipeline/runs/${stamp}/quality?after=sub-099%2Feeg%2Fsub-099_task-rest_eeg.edf`,
    ]);
    expect(next.stdout).toContain("    sub-100/eeg/sub-100_task-rest_eeg.edf");
    expect(next.stdout).toContain("    sub-119/eeg/sub-119_task-rest_eeg.edf");
    expect(next.stdout).not.toContain("more:");
  });

  test("a partial derivative says how many stores it lacks (ADR 0123, amendment 2026-12-04)", async () => {
    const stamp = await canary(1);
    const before = await runCli("admin", ["quality", String(stamp)]);
    expect(before.stdout).not.toContain("partial");
    // The fixture's row is an archive one; a partial derivative is a Zarr one, so the row becomes one.
    await fx
      .env()
      .DB.prepare(
        `UPDATE compute_derivatives SET input = 'zarr', profile = 'serving', input_digest = ?1,
           unread_stores = 1 WHERE stamp_id = ?2`,
      )
      .bind(`sha256:${"d".repeat(64)}`, stamp)
      .run();
    const after = await runCli("admin", ["quality", String(stamp)]);
    expect(after.exitCode).toBe(0);
    expect(after.stdout).toContain("  partial: 1 store in scope not read");
  });

  test("--json prints the Worker's answer; a run with no derivative prints its word", async () => {
    const stamp = await canary(2);
    const json = await runCli("admin", ["quality", String(stamp), "--json"]);
    expect(json.exitCode).toBe(0);
    const body = JSON.parse(json.stdout);
    expect(ComputeRunQualityResponseSchema.safeParse(body).success).toBe(true);
    expect(body.recordings.succeeded).toBe(2);
    const failed = await seedIcaStamp(fx.env().DB, {
      datasetId: "nm000104",
      jobId: newJobId(),
      state: "failed",
      version: "v1.0.9",
    });
    const text = await runCli("admin", ["quality", String(failed)]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("run_not_succeeded");
    expect(text.stdout).toContain("recordings: not_stored");
  });

  test("a wrong stamp id or an empty cursor is refused before anything is sent; a forged one by the Worker", async () => {
    const stamp = await canary(1);
    seen = [];
    for (const args of [
      ["quality", "abc"],
      ["quality", "0"],
      ["quality", String(stamp), "--after", ""],
      ["quality", String(stamp), "--after", `sub-01/${"x".repeat(1030)}_eeg.edf`],
    ]) {
      const r = await runCli("admin", args);
      expect([args.join(" "), r.exitCode]).toEqual([args.join(" "), 1]);
    }
    expect(seen).toEqual([]);
    const forged = await runCli("admin", ["quality", String(stamp), "--after", "../x_eeg.edf"]);
    expect(forged.exitCode).toBe(1);
    expect(forged.stdout + forged.stderr).toContain("after");
    const missing = await runCli("admin", ["quality", "999999"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout + missing.stderr).toContain("There is no such pipeline stamp.");
    const member = await runCli("member", ["quality", String(stamp)]);
    expect(member.exitCode).toBe(1);
  });
});

describe("what is printed", () => {
  test("every release word a run is refused with prints its shared sentence; any other word prints plainly", () => {
    for (const code of PIPELINE_RUN_RELEASE_REFUSALS)
      expect([code, refusalText(code)]).toEqual([code, PIPELINE_RELEASE_REFUSALS[code].sentence]);
    // A release word a run is never refused with, and a word that is not a release word, print as words.
    expect(refusalText("release_exists")).toBe("release_exists");
    expect(refusalText("over_concurrency")).toBe("over_concurrency");
    expect(refusalText("toString")).toBe("toString");
  });

  test("an answer with keys the CLI does not know is shown, not refused", async () => {
    await world(["nm000104"]);
    augment = true;
    const run = await runCli("admin", ["run", "nemar-floor", "--eligible"]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("dispatched 1");
    const status = await runCli("admin", ["stamps"]);
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain("nm000104");
    const grid = await runCli("admin", ["status"]);
    expect(grid.exitCode).toBe(0);
    expect(grid.stdout).toContain("nm000104");
  });

  test("no token, address, specification or identity is on standard output or standard error", async () => {
    await world(["nm000104"]);
    const outs = [
      await runCli("admin", ["run", "nemar-floor", "--eligible"]),
      await runCli("admin", ["stamps", "--json"]),
    ];
    const user = fx.harness.db
      .query("SELECT username, email FROM users WHERE username = 'nemar-pipelines'")
      .get() as {
      username: string;
      email: string;
    };
    for (const out of outs) {
      const all = out.stdout + out.stderr;
      for (const word of [
        fx.tapis.url,
        "NEMAR_LAUNCH_SPEC",
        "job_token",
        "ghcr.io",
        "sha256:",
        "/data/nm000104",
        user.email,
      ]) {
        expect([word, all.includes(word)]).toEqual([word, false]);
      }
    }
  });
});

describe("run --executor runner (portable compute, ADR 0121)", () => {
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  // The Zarr source check reads GitHub and the serving index (external services, a real loopback server) and
  // honors its index seam only outside production: the Worker runs as `development` for these cases.
  const ZARR_WORKER: Partial<Bindings> = { ENVIRONMENT: "development" };
  const seams = globalThis as { NEMAR_GITHUB_API_URL?: string; NEMAR_ZARR_INDEX_BASE?: string };
  let github: GithubCompareStandin;
  const previousSeams = { github: seams.NEMAR_GITHUB_API_URL, index: seams.NEMAR_ZARR_INDEX_BASE };
  beforeAll(() => {
    github = startGithubCompareStandin();
    seams.NEMAR_GITHUB_API_URL = github.url;
    seams.NEMAR_ZARR_INDEX_BASE = github.indexBase;
  });
  afterAll(() => {
    github.stop();
    seams.NEMAR_GITHUB_API_URL = previousSeams.github;
    seams.NEMAR_ZARR_INDEX_BASE = previousSeams.index;
  });

  async function zarrWorld(datasets = ["nm000104"]) {
    const env = fx.env();
    await seedPipelinesAccount(env);
    github.reset();
    for (const id of datasets) {
      await seedEegDataset(env, id);
      github.tag(id, "v1.0.0", COMMIT);
      github.index(id, sizedServingIndex(COMMIT));
      await env.DB.prepare(
        "UPDATE datasets SET zarr_source_commit = ?1, zarr_status = 'ready', zarr_store_count = 3 WHERE dataset_id = ?2",
      )
        .bind(COMMIT, id)
        .run();
    }
    return env;
  }

  test("its help names --executor, the runner's cap, and what a runner run is not bounded by", async () => {
    const r = await runCli("admin", ["run", "--help-all"]);
    expect(r.exitCode).toBe(0);
    const text = r.stdout.replace(/\s+/g, " ");
    for (const phrase of [
      "--executor <who>",
      "(nemar-floor on both)",
      "--input <kind>",
      "bids (the dataset's files, on tapis) or zarr (its Zarr serving copy, on a runner)",
      "refused as invalid_spec naming input",
      "runners_disabled",
      "never by the daily cap or the tenant ceiling",
    ]) {
      expect(text).toContain(phrase);
    }
  });

  test("a dry run says runner, no SU, the runners' room and whether the switch is on; nothing is written (MUTATION: drop the runner room line)", async () => {
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1" };
    const env = await zarrWorld();
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--dataset",
      "nm000104",
      "--executor",
      "runner",
      "--dry-run",
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("dry run of nemar-floor on a runner: nothing was written");
    expect(r.stdout).toContain(
      "executor: runner (no hold, no service units; a runner pulls the job)",
    );
    expect(r.stdout).toContain("runners on");
    expect(r.stdout).not.toContain("Tapis");
    expect(r.stdout).toContain("runner room now: 64 left of the runners' live cap of 64");
    expect(r.stdout).toContain("nm000104 v1.0.0");
    expect(r.stdout).not.toContain("estimated hold per job");
    expect(await count(env, "compute_jobs")).toBe(0);
    const json = await runCli("admin", [
      "run",
      "nemar-floor",
      "--dataset",
      "nm000104",
      "--executor",
      "runner",
      "--dry-run",
      "--json",
    ]);
    expect(ComputePipelineRunResponseSchema.safeParse(JSON.parse(json.stdout)).success).toBe(true);
    expect(JSON.parse(json.stdout)).toMatchObject({
      executor: "runner",
      runner_room: { live_left: 64 },
    });
    // The world's index sizes its stores (the floor writes signals from 1.0.0-b6, so an unsized index is refused
    // `index_unsized`); they reach the 16384 MiB ceiling, and the line says the figure was sized.
    expect(r.stdout).toContain("nm000104 v1.0.0, memory 16384 MiB (sized from the serving index)");
  });

  test("a runner dry run prints the memory sized from the serving index (ADR 0163; MUTATION: drop the memory from the dataset line)", async () => {
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1" };
    await zarrWorld();
    // Three stores of 64 channels by 75,000 samples: one worker needs 824 MiB, three at once 256 + 3 * 824 = 2728,
    // rounded up to 3072.
    const group = {
      name: "eeg_250hz",
      modality: "EEG",
      rate: 250,
      n_channels: 64,
      n_samples: 75_000,
    };
    github.index("nm000104", {
      source_commit: COMMIT,
      store_count: 3,
      stores: [1, 2, 3].map((n) => ({
        path: `sub-0${n}/eeg/sub-0${n}_task-rest_eeg.set`,
        zarr: `sub-0${n}/eeg/sub-0${n}_task-rest_eeg.zarr`,
        groups: [group],
      })),
    });
    const args = [
      "run",
      "nemar-floor",
      "--dataset",
      "nm000104",
      "--executor",
      "runner",
      "--dry-run",
    ];
    const r = await runCli("admin", args);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("nm000104 v1.0.0, memory 3072 MiB (sized from the serving index)");
    const json = JSON.parse((await runCli("admin", [...args, "--json"])).stdout);
    expect(json.would_dispatch).toEqual([
      { dataset_id: "nm000104", version: "v1.0.0", memory_mb: 3072, memory_basis: "sized" },
    ]);
  });

  async function oversizedRunArgs() {
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1" };
    await zarrWorld();
    github.index("nm000104", sizedServingIndex(COMMIT, { channels: 46, samples: 21_595_500 }));
    return ["run", "nemar-floor", "--dataset", "nm000104", "--executor", "runner"];
  }

  test("a runner refusal prints the required memory", async () => {
    const args = await oversizedRunArgs();
    const r = await runCli("admin", args);
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toContain("(needs_runner_memory, needs 104,960 MiB)");
    const json = await runCli("admin", [...args, "--json"]);
    expect(json.exitCode).toBe(1);
    expect(json.stdout).toBe("");
    expect(json.stderr.trim().endsWith("(needs_runner_memory)")).toBe(true);
  });

  test("a blocked runner dry run prints the required memory", async () => {
    const args = [...(await oversizedRunArgs()), "--dry-run"];
    const r = await runCli("admin", args);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("blocked: needs_runner_memory, needs 104,960 MiB");
    const json = await runCli("admin", [...args, "--json"]);
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout).blocked).toMatchObject({
      code: "needs_runner_memory",
      memory_mb: 104_960,
    });
  });

  test("a refused result line prints the required memory", async () => {
    returnRefusalAsResult = true;
    const args = await oversizedRunArgs();
    const r = await runCli("admin", args);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("nm000104 v1.0.0: refused, needs_runner_memory, needs 104,960 MiB");
    const json = await runCli("admin", [...args, "--json"]);
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout).results).toMatchObject([
      { dataset_id: "nm000104", ok: false, code: "needs_runner_memory", memory_mb: 104_960 },
    ]);
  });

  test("a live run makes a runner job that waits: no hold, no ledger entry, and says so (MUTATION: drop the (runner) label)", async () => {
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1" };
    const env = await zarrWorld();
    const ledger = await count(env, "compute_ledger");
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--dataset",
      "nm000104",
      "--executor",
      "runner",
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("nemar-floor (runner): dispatched 1 of 1 tried");
    expect(r.stdout).toContain("submit waiting_for_runner");
    expect(await count(env, "compute_jobs")).toBe(1);
    expect(await count(env, "compute_ledger")).toBe(ledger);
    const job = fx.harness.db
      .query("SELECT executor, accounting, state FROM compute_jobs")
      .get() as Record<string, string>;
    expect(job).toEqual({ executor: "runner", accounting: "none", state: "created" });
  });

  test("a run whose records did not land says so and still exits 0 (MUTATION: drop the records note)", async () => {
    let left = 2;
    const real = fx.harness.records;
    const failing = {
      put: async (key: string, value: unknown, options?: unknown) => {
        if (left-- > 0) throw new Error("the store is down");
        return real.put(key, value as ArrayBuffer, options as Parameters<R2Bucket["put"]>[2]);
      },
      get: (key: string) => real.get(key),
      head: (key: string) => real.head(key),
      delete: (key: string) => real.delete(key),
      list: (o?: Parameters<R2Bucket["list"]>[0]) => real.list(o),
    } as unknown as R2Bucket;
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1", COMPUTE_RECORDS: failing };
    await zarrWorld();
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--dataset",
      "nm000104",
      "--executor",
      "runner",
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("submit records_not_written");
    expect(r.stdout).toContain("its records were NOT written");
  });

  test("a copy that is not ready is refused with its word and nothing is made", async () => {
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1" };
    const env = await zarrWorld();
    await env.DB.prepare(
      "UPDATE datasets SET zarr_status = 'failed' WHERE dataset_id = 'nm000104'",
    ).run();
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--dataset",
      "nm000104",
      "--executor",
      "runner",
    ]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr + r.stdout).toContain("zarr_copy_not_ready");
    expect(await count(env, "compute_jobs")).toBe(0);
  });

  test("a copy that could not be shown to be the tagged version's says why, live, in a dry run and as dry-run JSON (MUTATION: drop the reason from the CLI)", async () => {
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1" };
    const env = await zarrWorld();
    // The index was built from another commit and GitHub's compare says the copy is behind the tag.
    const other = "89abcdef0123456789abcdef0123456789abcdef";
    github.index("nm000104", sizedServingIndex(other));
    github.compare("nm000104", COMMIT, other, { status: "behind", behind_by: 1, files: [] });
    const args = ["run", "nemar-floor", "--dataset", "nm000104", "--executor", "runner"];
    const live = await runCli("admin", args);
    expect(live.exitCode).toBe(1);
    expect(live.stderr + live.stdout).toContain("zarr_source_mismatch, reason compare_behind");
    const dry = await runCli("admin", [...args, "--dry-run"]);
    expect(dry.exitCode).toBe(0);
    expect(dry.stdout).toContain("blocked: zarr_source_mismatch, reason compare_behind");
    // Unverifiable: the same two, with its own reasons.
    github.index("nm000104", { http: 502 });
    const unread = await runCli("admin", args);
    expect(unread.exitCode).toBe(1);
    expect(unread.stderr + unread.stdout).toContain(
      "zarr_source_unverifiable, reason index_unreadable",
    );
    const asJson = await runCli("admin", [...args, "--dry-run", "--json"]);
    expect(asJson.exitCode).toBe(0);
    expect(JSON.parse(asJson.stdout).blocked).toMatchObject({
      code: "zarr_source_unverifiable",
      reason: "index_unreadable",
    });
    expect(await count(env, "compute_jobs")).toBe(0);
  });

  test("with the switch off a live run exits 1 with runners_disabled", async () => {
    const env = await zarrWorld();
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--dataset",
      "nm000104",
      "--executor",
      "runner",
    ]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr + r.stdout).toContain("runners_disabled");
    expect(await count(env, "compute_jobs")).toBe(0);
  });

  test("an input the executor does not run exits 1 as invalid_spec naming input, and writes nothing (MUTATION: allow bids on a runner)", async () => {
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1" };
    const env = await zarrWorld();
    for (const args of [
      ["run", "nemar-floor", "--dataset", "nm000104", "--input", "zarr"],
      ["run", "nemar-floor", "--dataset", "nm000104", "--executor", "runner", "--input", "bids"],
      [
        "run",
        "nemar-floor",
        "--dataset",
        "nm000104",
        "--executor",
        "runner",
        "--input",
        "bids",
        "--dry-run",
      ],
    ]) {
      const r = await runCli("admin", args);
      expect([args, r.exitCode]).toEqual([args, 1]);
      expect(r.stderr + r.stdout).toContain("input");
      expect(r.stderr + r.stdout).toContain("invalid_spec");
    }
    expect(await count(env, "compute_jobs")).toBe(0);
    expect(await count(env, "compute_pipeline_stamps")).toBe(0);
  });

  test("--input zarr on a runner is the default's own word: the run is made and the stamp reads zarr", async () => {
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1" };
    const env = await zarrWorld();
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--dataset",
      "nm000104",
      "--executor",
      "runner",
      "--input",
      "zarr",
      "--json",
    ]);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      executor: "runner",
      input: "zarr",
      dispatched: 1,
    });
    expect(await count(env, "compute_pipeline_stamps")).toBe(1);
    const status = await runCli("admin", ["stamps", "--dataset", "nm000104"]);
    expect(status.stdout).toMatch(
      new RegExp(`nemar-floor ${FLOOR_VERSION_RE} ${FLOOR_ENGINE_RE} zarr attempt 1\\s+dispatched`),
    );
  });

  async function runnerQueueWorld(extraIds: string[] = []) {
    workerEnv = { ...ZARR_WORKER, COMPUTE_RUNNERS_ENABLED: "1" };
    const env = await zarrWorld([
      "nm000104",
      "nm000105",
      "nm000106",
      "nm000107",
      "nm000108",
      ...extraIds,
    ]);
    github.index("nm000104", {
      source_commit: COMMIT,
      store_count: 1,
      stores: [{ groups: [{ modality: "EEG" }] }],
    });
    github.index("nm000105", sizedServingIndex(COMMIT, { channels: 46, samples: 21_595_500 }));
    await registerRunner(env.DB, fx.ownerId, {
      name: "queue_cpu",
      pool: "cpu",
      cores: 16,
      memory_mb: 64_000,
      gpus: 0,
      scratch_gb: 500,
      backend: "local",
      runtimes: ["docker"],
      arch: "amd64",
      accounting: "none",
      site: "lab_a",
      trust: "lab",
    });
    return env;
  }

  test("runner --eligible --limit 2 --dry-run prints memory, skipped counts and free live slots", async () => {
    const env = await runnerQueueWorld();
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--executor",
      "runner",
      "--eligible",
      "--limit",
      "2",
      "--dry-run",
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("runner room now: 64 left of the runners' live cap of 64");
    expect(r.stdout).toContain("skipped 1 with unsized serving indexes");
    expect(r.stdout).toContain("skipped 1: needs_runner_memory");
    expect(r.stdout).toContain("nm000106 v1.0.0, memory");
    expect(r.stdout).toContain("nm000107 v1.0.0, memory");
    expect(r.stdout).not.toContain("nm000108");
    expect(r.stdout + r.stderr).not.toContain("A runner run names one dataset with --dataset");
    expect(await count(env, "compute_jobs")).toBe(0);
  });

  test("runner --eligible --dry-run reports scan_budget alongside a partial preview", async () => {
    const datasets = Array.from({ length: 51 }, (_, i) => `nm${String(104 + i).padStart(6, "0")}`);
    const env = await runnerQueueWorld(datasets.slice(5));
    for (const id of datasets.slice(1)) {
      github.index(id, {
        source_commit: COMMIT,
        store_count: 1,
        stores: [{ groups: [{ modality: "EEG" }] }],
      });
    }
    github.index("nm000104", sizedServingIndex(COMMIT));
    const r = await runCli("admin", [
      "run",
      "nemar-floor",
      "--executor",
      "runner",
      "--eligible",
      "--limit",
      "2",
      "--dry-run",
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("nm000104 v1.0.0, memory");
    expect(r.stdout).toContain("skipped 49 with unsized serving indexes");
    expect(r.stdout).toContain(
      "The run read its 50 serving indexes without filling the room; run it again, or repair the unsized indexes it skipped. (scan_budget)",
    );
    expect(await count(env, "compute_pipeline_stamps")).toBe(0);
  });

  test("runner --eligible prints the live_cap stop and the room before dispatch", async () => {
    const env = await runnerQueueWorld();
    await setPolicy(env.DB, fx.ownerId, { runners: { maxLiveJobs: { cpu: 1, gpu: 8 } } });
    const r = await runCli("admin", ["run", "nemar-floor", "--eligible", "--executor", "runner"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("dispatched 1");
    expect(r.stdout).toContain("The runner pool has reached its live cap. (live_cap)");
    expect(r.stdout).toContain("runner room before the run: 1 left of the runners' live cap of 1");
    expect(await count(env, "compute_jobs")).toBe(1);
  });

  test("an executor that is not a word and an input that is not a word are refused before anything is sent (MUTATION: drop the local check)", async () => {
    for (const args of [
      ["run", "nemar-floor", "--dataset", "nm000104", "--executor", "ssh"],
      ["run", "nemar-floor", "--dataset", "nm000104", "--input", "parquet"],
    ]) {
      const r = await runCli("admin", args);
      expect([args, r.exitCode]).toEqual([args, 1]);
      expect(r.stderr + r.stdout).toMatch(/--executor|--input/);
    }
    expect(seen).toEqual([]);
  });
});
