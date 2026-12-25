/**
 * A read the CLI sends through `request()` waits out a transient backend condition (#1995): a 503
 * with `Retry-After` is retried after that many seconds (capped at 30, at most twice). Any other 5xx
 * is sent once, since routes answer them on purpose; a 503 write is sent exactly once; a short 429
 * is retried for any method; the maintenance 503 is not retried; `retryTransient: false` opts out
 * of both the 429 and the 503 retry; and a caller's abort ends the wait.
 *
 * Driven against a loopback `Bun.serve` stand-in that counts requests, through the real `request()`.
 * The wait goes through `setTransientRetrySleepForTests`, so nothing sleeps on the wall clock.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentUser } from "../src/lib/api/auth";
import {
  API_URL_OVERRIDE_ENV,
  request,
  setTransientRetrySleepForTests,
} from "../src/lib/api/client";
import { getMyComputeJob } from "../src/lib/api/compute";
import { requestUploadCredentials } from "../src/lib/api/data";
import { ApiError, MaintenanceError } from "../src/lib/api/errors";
import { approvePublication } from "../src/lib/api/publish";
import { triggerOpportunisticRefresh } from "../src/lib/completion/refresh";
import {
  enableDebug,
  getRecordedHttpEntries,
  resetDebugStateForTesting,
} from "../src/lib/debug-log";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

let script: Answer[] = [];
let received: { method: string; path: string; body: string }[] = [];
let waits: number[] = [];
let stderrLines: string[] = [];
let server: ReturnType<typeof Bun.serve> | undefined;
let previousApiUrl: string | undefined;
let previousConfigDir: string | undefined;
let previousVerbose: string | undefined;
let configDir = "";
const originalStderrWrite = process.stderr.write.bind(process.stderr);

const OK: Answer = { status: 200, body: { ok: true } };
const UNAVAILABLE_10: Answer = {
  status: 503,
  headers: { "Retry-After": "10", "Cache-Control": "no-store" },
  body: {
    error: "Service Unavailable",
    message: "The database is briefly unavailable. Retry after 10 seconds.",
    retry_after: 10,
  },
};
const BARE_500: Answer = { status: 500, body: "Internal Server Error" };

beforeAll(() => {
  previousApiUrl = process.env[API_URL_OVERRIDE_ENV];
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      received.push({
        method: req.method,
        path: new URL(req.url).pathname,
        body: await req.text(),
      });
      const answer = script.shift() ?? OK;
      const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
      return new Response(text, {
        status: answer.status,
        headers: { "Content-Type": "application/json", ...answer.headers },
      });
    },
  });
  process.env[API_URL_OVERRIDE_ENV] = `http://127.0.0.1:${server.port}`;
  // An isolated config with a throwaway key, so the authenticated reads below have a credential
  // and nothing touches a real config directory.
  configDir = mkdtempSync(join(tmpdir(), "nemar-transient-retry-"));
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({ activeAccount: "t", accounts: { t: { apiKey: "nemar_test_key" } } }),
  );
  previousConfigDir = process.env.NEMAR_CONFIG_DIR;
  process.env.NEMAR_CONFIG_DIR = configDir;
  previousVerbose = process.env.VERBOSE;
});

afterAll(() => {
  server?.stop(true);
  if (previousApiUrl === undefined) Reflect.deleteProperty(process.env, API_URL_OVERRIDE_ENV);
  else process.env[API_URL_OVERRIDE_ENV] = previousApiUrl;
  if (previousConfigDir === undefined) Reflect.deleteProperty(process.env, "NEMAR_CONFIG_DIR");
  else process.env.NEMAR_CONFIG_DIR = previousConfigDir;
  rmSync(configDir, { recursive: true, force: true });
});

beforeEach(() => {
  script = [];
  received = [];
  waits = [];
  stderrLines = [];
  setTransientRetrySleepForTests(async (ms) => {
    waits.push(ms);
  });
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrLines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
});

afterEach(() => {
  process.stderr.write = originalStderrWrite;
  setTransientRetrySleepForTests(undefined);
  resetDebugStateForTesting();
  if (previousVerbose === undefined) Reflect.deleteProperty(process.env, "VERBOSE");
  else process.env.VERBOSE = previousVerbose;
});

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the request to reject");
}

describe("request() retries a transient 503 on a read", () => {
  test("a GET answered 503 + Retry-After: 10 twice, then 200, resolves after two 10 s waits", async () => {
    script = [UNAVAILABLE_10, UNAVAILABLE_10, OK];
    const result = await request<{ ok: boolean }>("/admin/repulls/1/screens");
    expect(result).toEqual({ ok: true });
    expect(received.length).toBe(3);
    expect(waits).toEqual([10_000, 10_000]);
    expect(stderrLines).toEqual([
      "NEMAR answered 503; retrying in 10 s (1 of 2).\n",
      "NEMAR answered 503; retrying in 10 s (2 of 2).\n",
    ]);
  });

  test("a GET answered 503 + Retry-After: 10 three times rejects with the last 503", async () => {
    script = [UNAVAILABLE_10, UNAVAILABLE_10, UNAVAILABLE_10];
    const error = await rejection(request("/admin/repulls/1/screens"));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(MaintenanceError);
    expect((error as ApiError).statusCode).toBe(503);
    expect((error as ApiError).retryAfterSeconds).toBe(10);
    expect(received.length).toBe(3);
    expect(waits).toEqual([10_000, 10_000]);
  });

  test("a Retry-After of 600 is capped at 30 s", async () => {
    script = [{ ...UNAVAILABLE_10, headers: { "Retry-After": "600" } }, OK];
    await request("/datasets");
    expect(received.length).toBe(2);
    expect(waits).toEqual([30_000]);
  });

  test("a bare 500, a 502, a 503 without Retry-After and a 500 with one are each sent once", async () => {
    for (const answer of [
      BARE_500,
      { status: 502, body: { error: "upstream" } },
      { status: 504, body: "Gateway Timeout" },
      {
        status: 503,
        body: { error: "policy_unavailable" },
      },
      { status: 500, headers: { "Retry-After": "1" }, body: { error: "boom" } },
    ] satisfies Answer[]) {
      script = [answer, OK];
      received = [];
      const error = await rejection(request("/admin/repulls/1/screens"));
      expect((error as ApiError).statusCode).toBe(answer.status);
      expect(received.length).toBe(1);
    }
    expect(waits).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  test("a HEAD is retried like a GET, and a lower-case get is a GET", async () => {
    script = [UNAVAILABLE_10, OK];
    await request("/datasets", { method: "get" });
    expect(received.length).toBe(2);
    script = [
      { ...UNAVAILABLE_10, body: "" },
      { status: 200, body: "" },
    ];
    received = [];
    await request("/datasets", { method: "HEAD" }, false, undefined, "text");
    expect(received.map((r) => r.method)).toEqual(["HEAD", "HEAD"]);
  });

  test("retryTransient: false sends a GET once and prints nothing", async () => {
    script = [UNAVAILABLE_10, OK];
    const error = await rejection(request("/datasets/facets", { retryTransient: false }));
    expect((error as ApiError).statusCode).toBe(503);
    expect((error as ApiError).retryAfterSeconds).toBe(10);
    expect(received.length).toBe(1);
    expect(waits).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  test("only whole delay-seconds count: an empty, blank, fractional or date Retry-After is sent once", async () => {
    for (const header of ["", "   ", "1.5", "-1", "Wed, 21 Oct 2026 07:28:00 GMT"]) {
      script = [{ ...UNAVAILABLE_10, headers: { "Retry-After": header } }, OK];
      received = [];
      const error = await rejection(request("/datasets"));
      expect([header, (error as ApiError).statusCode]).toEqual([header, 503]);
      expect([header, received.length]).toEqual([header, 1]);
    }
    expect(waits).toEqual([]);
    script = [{ ...UNAVAILABLE_10, headers: { "Retry-After": " 5 " } }, OK];
    received = [];
    await request("/datasets");
    expect(received.length).toBe(2);
    expect(waits).toEqual([5_000]);
  });

  test("with --debug, each attempt is recorded with its index and the wait before a retry", async () => {
    enableDebug();
    script = [UNAVAILABLE_10, UNAVAILABLE_10, OK];
    await request("/admin/repulls/1/screens");
    const entries = getRecordedHttpEntries().map((e) => [e.status, e.attempt, e.retryWaitSeconds]);
    expect(entries).toEqual([
      [503, 1, 10],
      [503, 2, 10],
      [200, 3, undefined],
    ]);
  });

  test("a 4xx on a GET is not retried", async () => {
    script = [{ status: 404, body: { error: "Dataset not found" } }];
    const error = await rejection(request("/datasets/nm000000"));
    expect((error as ApiError).statusCode).toBe(404);
    expect(received.length).toBe(1);
    expect(waits).toEqual([]);
  });
});

describe("request() never retries a write", () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "post"]) {
    for (const answer of [
      { ...UNAVAILABLE_10, headers: { "Retry-After": "1" } },
      BARE_500,
    ] satisfies Answer[]) {
      test(`${method} answered ${answer.status} is sent exactly once`, async () => {
        script = [answer, OK, OK];
        const error = await rejection(
          request("/datasets/nm099999/publish", { method, body: JSON.stringify({ n: 1 }) }),
        );
        expect((error as ApiError).statusCode).toBe(answer.status);
        expect(received.length).toBe(1);
        expect(waits).toEqual([]);
        expect(stderrLines).toEqual([]);
      });
    }
  }
});

describe("request() does not retry maintenance", () => {
  test("a maintenance 503 is sent once and rejects with MaintenanceError", async () => {
    script = [
      {
        status: 503,
        headers: { "Retry-After": "3600" },
        body: { error: "Service Unavailable", message: "freeze", mode: "read-only", eta: null },
      },
      OK,
    ];
    const error = await rejection(request("/datasets"));
    expect(error).toBeInstanceOf(MaintenanceError);
    expect(received.length).toBe(1);
    expect(waits).toEqual([]);
  });
});

describe("a caller's abort ends the wait", () => {
  test("an abort during the wait rejects and sends no further request", async () => {
    const controller = new AbortController();
    setTransientRetrySleepForTests(
      (ms, signal) =>
        new Promise((resolve) => {
          waits.push(ms);
          signal?.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(() => controller.abort(new Error("canceled by the caller")), 0);
        }),
    );
    script = [UNAVAILABLE_10, OK];
    const error = await rejection(request("/datasets", { signal: controller.signal }));
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).statusCode).toBe(0);
    expect((error as ApiError).message).toBe("Request aborted while waiting to retry");
    expect((error as ApiError).details).toEqual({
      httpStatus: 503,
      retryAfterSeconds: 10,
      originalError: "canceled by the caller",
    });
    expect(received.length).toBe(1);
    expect(waits).toEqual([10_000]);
  });

  test("the production wait honors the abort (a 30 s Retry-After ends at once)", async () => {
    setTransientRetrySleepForTests(undefined);
    const controller = new AbortController();
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrLines.push(String(chunk));
      setTimeout(() => controller.abort(), 0);
      return true;
    }) as typeof process.stderr.write;
    script = [{ ...UNAVAILABLE_10, headers: { "Retry-After": "30" } }, OK];
    // Without the abort this would wait 30 s and the test's 5 s timeout would fail it.
    const error = await rejection(request("/datasets", { signal: controller.signal }));
    expect((error as ApiError).statusCode).toBe(0);
    expect(received.length).toBe(1);
  });
});

describe("the production reads that opt out send once", () => {
  test("getMyComputeJob with retryTransient: false sends once; with no options it retries", async () => {
    script = [UNAVAILABLE_10, OK];
    const error = await rejection(getMyComputeJob("j1", { retryTransient: false }));
    expect((error as ApiError).statusCode).toBe(503);
    expect(received.length).toBe(1);
    expect(waits).toEqual([]);

    // The control: the same answers, no opt-out. The 200's body is not a job, so the call still
    // rejects (on the contract); what matters is that it was sent twice.
    script = [UNAVAILABLE_10, OK];
    received = [];
    await getMyComputeJob("j1").catch(() => undefined);
    expect(received.length).toBe(2);
    expect(waits).toEqual([10_000]);
  });

  test("getCurrentUser with retryTransient: false (the ORCID link wait's read) sends once", async () => {
    script = [UNAVAILABLE_10, OK];
    const error = await rejection(getCurrentUser({ retryTransient: false }));
    expect((error as ApiError).statusCode).toBe(503);
    expect(received.length).toBe(1);
    expect(waits).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  test("triggerOpportunisticRefresh sends once and writes no retry line", async () => {
    // VERBOSE makes the swallowed failure print one line, which is how this test knows the
    // fire-and-forget read has settled; without it the refresh prints nothing at all.
    process.env.VERBOSE = "1";
    script = [UNAVAILABLE_10, OK];
    triggerOpportunisticRefresh();
    // Bounded, so a regression fails on the counts below rather than on the test's timeout.
    for (let turn = 0; turn < 200; turn++) {
      if (stderrLines.some((l) => l.startsWith("[completion] opportunistic refresh failed"))) break;
      await Bun.sleep(1);
    }
    expect(received.length).toBe(1);
    expect(waits).toEqual([]);
    expect(stderrLines.filter((l) => l.startsWith("NEMAR answered"))).toEqual([]);
    expect(stderrLines).toHaveLength(1);
  });
});

// A 429 refusal carries its own short wait (ADR 0153 amendment): a whole-second Retry-After of 0 to
// 30 is retried for any method, at most twice; 31 or more is refused at once with the wait printed;
// and `retryTransient: false` opts the caller out of both the retry and the printed line. These ran
// in a child process per case (`test/api-client-429.test.ts`, one of them a real 30 s sleep); they
// now run here through the real `request()`, so the recorded waits stand in for elapsed time.
function rateLimited(header: string | null, status = 429): Answer {
  return {
    status,
    headers: header === null ? {} : { "Retry-After": header },
    body: { error: "Rate limit exceeded" },
  };
}

describe("request() retries a short 429 refusal", () => {
  test.each(["0", "1", "30"])("a 429 + Retry-After: %s retries once, then resolves", async (s) => {
    script = [rateLimited(s), OK];
    const result = await request<{ ok: boolean }>("/test");
    expect(result).toEqual({ ok: true });
    expect(received.length).toBe(2);
    expect(waits).toEqual([Number(s) * 1000]);
    expect(stderrLines).toEqual([`NEMAR answered 429; retrying in ${s} s (1 of 2).\n`]);
  });

  test.each(["31", "3600"])(
    "a 429 + Retry-After: %s is refused at once, wait printed",
    async (s) => {
      script = [rateLimited(s)];
      const error = await rejection(request("/test"));
      expect((error as ApiError).statusCode).toBe(429);
      expect(received.length).toBe(1);
      expect(waits).toEqual([]);
      expect(stderrLines).toEqual([`NEMAR answered 429; retry after ${s} s.\n`]);
    },
  );

  test.each([null, "", "invalid", "-1", "0.5", "Wed, 21 Oct 2030 07:28:00 GMT"])(
    "a 429 with Retry-After %p invents no wait and prints nothing",
    async (header) => {
      script = [rateLimited(header)];
      const error = await rejection(request("/test"));
      expect((error as ApiError).statusCode).toBe(429);
      expect(received.length).toBe(1);
      expect(waits).toEqual([]);
      expect(stderrLines).toEqual([]);
    },
  );

  test("a refused POST is retried with the identical body", async () => {
    script = [rateLimited("0"), OK];
    const result = await request<{ ok: boolean }>("/test", {
      method: "POST",
      body: JSON.stringify({ value: "unchanged" }),
    });
    expect(result).toEqual({ ok: true });
    expect(received.map((r) => [r.method, r.body])).toEqual([
      ["POST", JSON.stringify({ value: "unchanged" })],
      ["POST", JSON.stringify({ value: "unchanged" })],
    ]);
  });

  test("a 429 stops after two retries", async () => {
    script = [rateLimited("0"), rateLimited("0"), rateLimited("0")];
    const error = await rejection(request("/test"));
    expect((error as ApiError).statusCode).toBe(429);
    expect(received.length).toBe(3);
    expect(waits).toEqual([0, 0]);
    expect(stderrLines).toEqual([
      "NEMAR answered 429; retrying in 0 s (1 of 2).\n",
      "NEMAR answered 429; retrying in 0 s (2 of 2).\n",
      "NEMAR answered 429; retry after 0 s.\n",
    ]);
  });

  test("retryTransient: false sends once and writes nothing to stderr", async () => {
    script = [rateLimited("0")];
    const error = await rejection(request("/test", { retryTransient: false }));
    expect((error as ApiError).statusCode).toBe(429);
    expect(received.length).toBe(1);
    expect(waits).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  test("a refused 503 write is still sent exactly once", async () => {
    script = [rateLimited("0", 503), OK];
    const error = await rejection(
      request("/test", { method: "POST", body: JSON.stringify({ value: "unchanged" }) }),
    );
    expect((error as ApiError).statusCode).toBe(503);
    expect(received.length).toBe(1);
    expect(waits).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  test("upload credentials opt out of the transport retry", async () => {
    script = [rateLimited("0")];
    const error = await rejection(requestUploadCredentials("nm099999"));
    expect((error as ApiError).statusCode).toBe(429);
    expect(received.length).toBe(1);
    expect(received[0]?.path).toBe("/datasets/nm099999/upload-credentials");
    expect(waits).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  test("publication approval keeps its resume-aware retry ladder", async () => {
    const previous = process.env.NEMAR_APPROVE_RETRY_DELAY_MS;
    process.env.NEMAR_APPROVE_RETRY_DELAY_MS = "0";
    try {
      script = [rateLimited("0"), OK];
      const result = await approvePublication("nm099999");
      expect(result).toEqual({ ok: true });
      expect(received.length).toBe(2);
      expect(received.map((r) => r.path)).toEqual([
        "/admin/publish/nm099999/approve",
        "/admin/publish/nm099999/approve",
      ]);
      expect(received.map((r) => (JSON.parse(r.body) as { resume: boolean }).resume)).toEqual([
        false,
        true,
      ]);
      // The approval loop owns the retry, so the transport neither retries nor prints its 429 line.
      expect(waits).toEqual([]);
      expect(stderrLines.filter((l) => l.startsWith("NEMAR answered"))).toEqual([]);
    } finally {
      if (previous === undefined)
        Reflect.deleteProperty(process.env, "NEMAR_APPROVE_RETRY_DELAY_MS");
      else process.env.NEMAR_APPROVE_RETRY_DELAY_MS = previous;
    }
  });
});
