/**
 * A test abandoned at its timeout no longer takes its file's Miniflare down (#2434, #2332, #1885).
 *
 * When a bun test times out, bun signals the child processes still alive (`killed 1 dangling
 * process`), and that usually includes the workerd the file's `beforeAll` started: in the 0.10.69
 * deploy gate one slow test in `compute-ledger-race.test.ts` took the 18 tests after it down with
 * `ECONNREFUSED`. `keepMiniflareForFile` (helpers/miniflare-lifecycle.ts) probes the instance before
 * each test and replaces a dead one; this file proves that through the real helper, a real Miniflare and
 * a real timeout.
 *
 * A test that times out fails, so the scenario cannot run in this process: the guard runs `bun test`
 * on this same file in a child, with `MINIFLARE_LIFECYCLE_SCENARIO` naming the scenario, and reads the
 * child's report. In each scenario the first test kills its file's workerd with SIGKILL itself and is
 * then abandoned at 300 ms: bun's own kill at the timeout usually takes workerd too, but not always (a
 * review saw the old workerd alive into the next test in 2 of 8 runs), and a guard whose precondition
 * depends on it is flaky. The kill comes either while a long D1 query is in flight (`in-flight`) or
 * while the test waits on nothing (`idle`, the deploy gate's signature). The next test must find the old
 * workerd gone and then read the tables the migrations made and write and read a row of its own.
 *
 * Two more scenarios cover what a replacement must repoint. `harness`: the compute harness with a D1
 * and a `setup` seed, whose `reset()` replaces the instance; the next test reads a migrated table and
 * the seeded row through `harness.d1`, and a record through the S3 stand-in, which must serve the new
 * instance's bucket. `keeper`: `keepMiniflareForFile` with a probe of its own (a D1 binding read from
 * `mf`, as `publication-review-d1.test.ts` does) and a bucket map captured by an S3 stand-in and
 * repointed in a `beforeEach`, as `compute-derivatives.test.ts` does.
 * A separate R2-only scenario withholds a real synchronous proxy reply. The stale reply must fail
 * the lifecycle probe even though the warm bucket list can still answer.
 *
 * CI TIER: process. It runs `bun test` in a child process, which starts workerd.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import childProcess, { type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { Miniflare } from "miniflare";
import { type ComputeS3Env, computeS3, presignGet } from "../src/services/compute-s3";
import { enginesForFile } from "./helpers/compute-engines";
import { COMPUTE_RESET_BUDGET_MS, HARNESS_BUCKETS } from "./helpers/compute-harness";
import { miniflareD1ForFile } from "./helpers/compute-ledger";
import { type LifecycleFixture, startLifecycleFixture } from "./helpers/compute-lifecycle-fixture";
import { type ComputeS3Standin, startComputeS3Standin } from "./helpers/compute-s3-standin";
import {
  MINIFLARE_DISPOSE_BUDGET_MS,
  MINIFLARE_HOOK_MARGIN_MS,
  MINIFLARE_START_BUDGET_MS,
  keepMiniflareForFile,
  selectOne,
  startMiniflare,
} from "./helpers/miniflare-lifecycle";
import { r2ForFile } from "./helpers/miniflare-r2";

const SCENARIO = process.env.MINIFLARE_LIFECYCLE_SCENARIO;
const ABANDONED = "abandoned at its timeout";
const NEXT = "the next test reads the migrated tables and writes a row";
const NEXT_HARNESS =
  "the next test reads the migrations and the seed through harness.d1 and a record through the S3 stand-in";
const NEXT_KEEPER = "the next test writes D1 and reads a record through the repointed bucket map";
const LOST_REPLY = "loses a synchronous R2 proxy reply";
const NEXT_R2 = "the next test reads the R2 object seeded on the replacement";

// Observe the real child handles in this guard's subprocess. This avoids a machine-wide process
// listing and only ever signals a workerd that this scenario started.
const workerdChildren: ChildProcess[] = [];
if (SCENARIO && SCENARIO !== "r2-sync-proxy") {
  const spawn = childProcess.spawn;
  childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    if (/^workerd(?:\.exe)?$/.test(basename(args[0]))) workerdChildren.push(child);
    return child;
  }) as typeof spawn;
  afterAll(() => {
    childProcess.spawn = spawn;
  });
}

/** The workerd the abandoned test killed; the next test checks that it is gone. */
let killed = 0;

function killWorkerd(): void {
  const live = workerdChildren.filter(
    (child) => child.exitCode === null && child.signalCode === null,
  );
  const pid = live[0]?.pid;
  if (live.length !== 1 || !pid)
    throw new Error(`expected one workerd child, found ${live.length}`);
  killed = pid;
  process.kill(killed, "SIGKILL");
}

/** The killed workerd no longer exists (it has been reaped), so the next test cannot be reaching it. */
function expectKilledWorkerdGone(): void {
  expect(killed).toBeGreaterThan(0);
  expect(() => process.kill(killed, 0)).toThrow();
  expect(workerdChildren.find((child) => child.pid === killed)?.signalCode).toBe("SIGKILL");
}

/** The first test of every scenario: kill workerd, then wait past the 300 ms timeout. */
async function killThenOutwait(inFlight?: Promise<unknown>): Promise<void> {
  if (inFlight) {
    inFlight.catch(() => {});
    // Long enough for the query to reach workerd, well inside the 300 ms timeout.
    await Bun.sleep(100);
  }
  killWorkerd();
  await Bun.sleep(3_000);
}

if (SCENARIO === "in-flight" || SCENARIO === "idle") {
  const ledger = SCENARIO === "idle" ? enginesForFile()[1] : miniflareD1ForFile();
  if (!ledger) throw new Error("the idle scenario needs its workerd D1 engine");

  test(ABANDONED, async () => {
    await ledger.d1.prepare("SELECT 1").first();
    await killThenOutwait(
      SCENARIO === "in-flight"
        ? // Seconds of work inside workerd, so the request is in flight when workerd is killed.
          ledger.d1
            .prepare(
              "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 30000000) SELECT count(*) AS n FROM c",
            )
            .first()
        : undefined,
    );
  }, 300);

  test(NEXT, async () => {
    expectKilledWorkerdGone();
    const d1 = ledger.d1;
    // The platform pools are seeded by a migration, so finding them proves the setup ran again.
    const pools = await d1
      .prepare("SELECT COUNT(*) AS n FROM compute_pools WHERE holder_kind = 'platform'")
      .first<{ n: number }>();
    expect(pools?.n).toBeGreaterThan(0);
    await d1
      .prepare(
        `INSERT INTO users (username, email, password_hash, status, role, signup_source, email_verified, service_access, account_kind)
         VALUES ('lifecycle-next', 'lifecycle-next@example.org', 'x', 'approved', 'member', 'cli', 1, 0, 'person')`,
      )
      .run();
    const row = await d1
      .prepare("SELECT email FROM users WHERE username = 'lifecycle-next'")
      .first<{ email: string }>();
    expect(row?.email).toBe("lifecycle-next@example.org");
  });
} else if (SCENARIO === "harness") {
  // The compute harness replaces its instance in `reset()`, which its suites call in `beforeEach`.
  let fixture: LifecycleFixture;
  let recover = false;
  beforeAll(async () => {
    fixture = await startLifecycleFixture({
      withD1: true,
      setup: async ({ d1 }) => {
        // On replacement, force setup across Bun's default hook budget without relying on host load.
        if (recover) await Bun.sleep(5_250);
        await d1
          ?.prepare(
            `INSERT INTO users (username, email, password_hash, status, role, signup_source, email_verified, service_access, account_kind)
             VALUES ('lifecycle-seed', 'lifecycle-seed@example.org', 'x', 'approved', 'member', 'cli', 1, 0, 'person')`,
          )
          .run();
      },
    });
  }, MINIFLARE_START_BUDGET_MS + MINIFLARE_HOOK_MARGIN_MS);
  beforeEach(() => fixture.reset(), COMPUTE_RESET_BUDGET_MS);
  afterAll(() => fixture?.dispose(), MINIFLARE_DISPOSE_BUDGET_MS + MINIFLARE_HOOK_MARGIN_MS);

  test(ABANDONED, async () => {
    await fixture.harness.records.list({ limit: 1 });
    recover = true;
    await killThenOutwait();
  }, 300);

  test(NEXT_HARNESS, async () => {
    expectKilledWorkerdGone();
    const { harness } = fixture;
    const d1 = harness.d1;
    if (!d1) throw new Error("the harness was started with a D1 and has none");
    const pools = await d1
      .prepare("SELECT COUNT(*) AS n FROM compute_pools WHERE holder_kind = 'platform'")
      .first<{ n: number }>();
    expect(pools?.n).toBeGreaterThan(0);
    const seeded = await d1
      .prepare("SELECT email FROM users WHERE username = 'lifecycle-seed'")
      .first<{ email: string }>();
    expect(seeded?.email).toBe("lifecycle-seed@example.org");
    await harness.records.put("records/lifecycle/spec.json", "{}");
    // Through the S3 interface too: the stand-in must serve the new instance's bucket, not the dead one's.
    const s3 = computeS3(harness.env());
    if (!s3) throw new Error("the harness environment names no S3 endpoint");
    const signed = await presignGet(s3, "records", "records/lifecycle/spec.json", {
      expiresIn: 60,
    });
    const res = await fetch(signed.url, { headers: signed.headers });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("{}");
  });
} else if (SCENARIO === "keeper") {
  // A file that builds its own instance, probes it its own way, and serves its bucket through a map.
  const kept = keepMiniflareForFile({
    start: () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
            compatibilityDate: "2024-12-01",
            r2Buckets: ["RECORDS"],
            d1Databases: ["DB"],
          }),
        async (mf) => {
          const bucket = (await mf.getR2Bucket("RECORDS")) as unknown as R2Bucket;
          await bucket.list({ limit: 1 });
          return { bucket };
        },
      ),
    probe: async ({ mf }) => selectOne(await mf.getD1Database("DB")),
  });
  /** What the S3 stand-in serves, read on every request. */
  const served: Record<string, R2Bucket> = {};
  let standin: ComputeS3Standin;
  beforeAll(() => {
    served[HARNESS_BUCKETS.records] = kept.current.bucket;
    standin = startComputeS3Standin({ buckets: served });
  });
  // Registered after the keeper's, so it runs after a replacement and points the map at the new bucket.
  beforeEach(() => {
    served[HARNESS_BUCKETS.records] = kept.current.bucket;
  });
  afterAll(() => standin?.stop());

  test(ABANDONED, async () => {
    await kept.current.bucket.list({ limit: 1 });
    await killThenOutwait();
  }, 300);

  test(NEXT_KEEPER, async () => {
    expectKilledWorkerdGone();
    const d1 = (await kept.current.mf.getD1Database("DB")) as unknown as D1Database;
    await d1.prepare("CREATE TABLE notes (body TEXT NOT NULL)").run();
    await d1.prepare("INSERT INTO notes (body) VALUES ('kept')").run();
    const row = await d1.prepare("SELECT body FROM notes").first<{ body: string }>();
    expect(row?.body).toBe("kept");
    await kept.current.bucket.put("records/lifecycle/spec.json", "{}");
    const env: ComputeS3Env = {
      COMPUTE_R2_S3_ENDPOINT: standin.url,
      COMPUTE_R2_ACCESS_KEY_ID: standin.accessKeyId,
      COMPUTE_R2_SECRET_ACCESS_KEY: standin.secretAccessKey,
      COMPUTE_RECORDS_BUCKET_NAME: HARNESS_BUCKETS.records,
      COMPUTE_RESULTS_BUCKET_NAME: HARNESS_BUCKETS.results,
    };
    const s3 = computeS3(env);
    if (!s3) throw new Error("the stand-in environment names no S3 endpoint");
    const signed = await presignGet(s3, "records", "records/lifecycle/spec.json", {
      expiresIn: 60,
    });
    const res = await fetch(signed.url, { headers: signed.headers });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("{}");
  });
} else if (SCENARIO === "r2-sync-proxy") {
  const key = "lifecycle-record";
  const contents = "lifecycle setup";
  const kept = keepMiniflareForFile({
    start: () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
            compatibilityDate: "2024-12-01",
            r2Buckets: ["RECORDS"],
          }),
        async (mf) => {
          const bucket = await mf.getR2Bucket("RECORDS");
          await bucket.list({ limit: 1 });
          await bucket.put(key, contents);
          return { bucket };
        },
      ),
    probe: ({ bucket }) => bucket.list({ limit: 1 }),
  });

  test(LOST_REPLY, async () => {
    const body = await kept.current.bucket.get(key);
    if (!body) throw new Error("the R2 seed is missing");

    // Miniflare reads this CommonJS export after its worker has enqueued the real reply.
    // Hide that receipt once, leaving the stale ID queued for the next synchronous call.
    const require = createRequire(import.meta.url);
    const threads = require("node:worker_threads") as typeof import("node:worker_threads");
    const receive = threads.receiveMessageOnPort;
    threads.receiveMessageOnPort = () => {
      threads.receiveMessageOnPort = receive;
      return undefined;
    };
    try {
      await body.text();
    } finally {
      threads.receiveMessageOnPort = receive;
    }
  });

  test(NEXT_R2, async () => {
    const body = await kept.current.bucket.get(key);
    expect(await body?.text()).toBe(contents);
  });
} else {
  interface ChildRun {
    code: number;
    output: string;
  }

  /** `bun test` on this file in a child whose environment names only the scenario and the basics. */
  async function runScenario(
    scenario: "in-flight" | "idle" | "harness" | "keeper" | "r2-sync-proxy",
  ): Promise<ChildRun> {
    const env: Record<string, string> = { MINIFLARE_LIFECYCLE_SCENARIO: scenario };
    for (const name of ["PATH", "HOME", "TMPDIR"]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    // Bun would otherwise load a backend/.env into this explicitly constructed environment.
    const child = Bun.spawn([process.execPath, "test", "--no-env-file", import.meta.path], {
      cwd: join(import.meta.dir, ".."),
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 45_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, output: `${stdout}\n${stderr}` };
  }

  /**
   * What every scenario must show: the abandoned test failed at its timeout, the instance was replaced,
   * and the next test (which itself checks that the killed workerd is gone) passed.
   */
  function expectOnlyTheAbandonedTestFailed(run: ChildRun, next = NEXT): void {
    expect(run.output).toContain(`(fail) ${ABANDONED}`);
    expect(run.output).toContain("this test timed out after 300ms");
    expect(run.output, run.output).toContain(`(pass) ${next}`);
    expect(run.output).toMatch(
      /\[miniflare-lifecycle\] test\/miniflare-lifecycle\.test\.ts: \d{4}-\d{2}-\d{2}T[\d:.]+Z the Miniflare instance did not answer its probe \(.+\); workerd PID \d+ (exited at \S+ with (signal \w+ \(sender unknown\)|exit code \d+)|still alive); replacing the instance and rerunning setup/,
    );
    expect(run.output).toMatch(/\b1 pass\b/);
    expect(run.output).toMatch(/\b1 fail\b/);
    expect(run.code).toBe(1);
  }

  describe("a test abandoned at its timeout spares the tests after it", () => {
    test("with a D1 request in flight, the next test reads and writes D1 on a new instance", async () => {
      expectOnlyTheAbandonedTestFailed(await runScenario("in-flight"));
    }, 60_000);

    test("with nothing in flight, as in the deploy gate, the next test reads and writes D1", async () => {
      expectOnlyTheAbandonedTestFailed(await runScenario("idle"));
    }, 60_000);

    test("in the compute harness with a D1, the next test's reset replaces the instance, reruns the seed and repoints d1 and the S3 stand-in", async () => {
      expectOnlyTheAbandonedTestFailed(await runScenario("harness"), NEXT_HARNESS);
    }, 60_000);

    test("in a file with its own instance, probe and bucket map, the next test reads D1 and the repointed map", async () => {
      expectOnlyTheAbandonedTestFailed(await runScenario("keeper"), NEXT_KEEPER);
    }, 60_000);
  });

  test("a lost R2-only synchronous proxy reply spares the next test", async () => {
    const run = await runScenario("r2-sync-proxy");
    expect(run.output, run.output).toContain(`(pass) ${NEXT_R2}`);
    expect(run.output).toContain(`(fail) ${LOST_REPLY}`);
    expect(run.output).toContain("message?.id === id");
    expect(run.output).toMatch(
      /the Miniflare instance did not answer its probe \(AssertionError: false == true\); workerd PID \d+ still alive; replacing the instance and rerunning setup/,
    );
    expect(run.output.match(/\[miniflare-lifecycle\]/g)).toHaveLength(1);
    expect(run.output).toMatch(/\b1 pass\b/);
    expect(run.output).toMatch(/\b1 fail\b/);
    expect(run.code).toBe(1);
  }, 60_000);

  test("r2ForFile with no bucket names throws before it registers a hook", () => {
    expect(() => r2ForFile()).toThrow("r2ForFile needs at least one bucket name");
  });
}
