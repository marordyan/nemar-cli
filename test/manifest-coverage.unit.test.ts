/**
 * Unit tests for manifest-coverage: the per-row schema classifier, the totals tally, and the
 * error kinds of a failed probe (#632).
 *
 * Dependency-injection note: `probeSummary` accepts a `SummaryFetcher`
 * function so the classifier tests can stub the S3 read directly without swapping
 * `globalThis.fetch` or constructing a fake Bindings object. Production
 * wires the fetcher to `loadSummary()` (direct S3 SigV4).
 *
 * The error-kind describe at the end uses no stub: `buildCoverageReport(env)` runs the REAL
 * `loadSummary` against a loopback S3 stand-in reached through `S3_ENDPOINT_URL`, over a real D1
 * (every migration applied), so the kinds are those the production read path produces.
 *
 * MUTATIONS (each fails a test below): throw a plain Error instead of S3ReadError in
 * `loadVersionJson` (the permission and upstream cases); sign and send the fallback in one try
 * (the signed-fetch transport case reads `permission`); drop the timeout race (the held case
 * hangs); classify 404 as an error (the dangerous-direction case).
 *
 * CI TIER: unit-pure. A D1 in memory and loopback HTTP and TCP stand-ins; no process is spawned.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server, TCPSocketListener } from "bun";
import { publicStorageRoot, storageRootDatasetId } from "../shared/storage-location";

import { freshDb, realD1 } from "../backend/test/helpers/d1";

import {
  CORRUPT_SUMMARY_LOG_TAG,
  type CoverageReport,
  type SummaryFetcher,
  buildCoverageReport,
  probeSummary,
} from "../backend/src/services/manifest-coverage";
import type { Bindings } from "../backend/src/types/bindings";

/** Build a SummaryFetcher that always returns the same scripted result. */
function stubFetcher(
  scripted: { kind: "ok"; body: unknown } | { kind: "null" } | { kind: "throw"; error: Error },
): SummaryFetcher {
  return async () => {
    if (scripted.kind === "null") return null;
    if (scripted.kind === "throw") throw scripted.error;
    return JSON.stringify(scripted.body);
  };
}

describe("probeSummary schema classification", () => {
  test("schema 1.1 → ok", async () => {
    const state = await probeSummary(
      stubFetcher({ kind: "ok", body: { schema_version: "1.1" } }),
      publicStorageRoot("nm000999"),
      "1.0.0",
    );
    expect(state.kind).toBe("ok");
    if (state.kind === "ok") expect(state.schema_version).toBe("1.1");
  });

  test("schema 1.0 (legacy) → stale", async () => {
    const state = await probeSummary(
      stubFetcher({ kind: "ok", body: { schema_version: "1.0" } }),
      publicStorageRoot("nm000999"),
      "1.0.0",
    );
    expect(state.kind).toBe("stale");
    if (state.kind === "stale") expect(state.schema_version).toBe("1.0");
  });

  test("schema 1.2 (future minor) → ok (forward-compatible)", async () => {
    // Pin this: the comparator must NOT flip 1.2 to stale just because the
    // current TARGET_SCHEMA is 1.1. A future bump updates the target; the
    // comparator should keep treating already-newer payloads as ok in the
    // meantime.
    const state = await probeSummary(
      stubFetcher({ kind: "ok", body: { schema_version: "1.2" } }),
      publicStorageRoot("nm000999"),
      "1.0.0",
    );
    expect(state.kind).toBe("ok");
    if (state.kind === "ok") expect(state.schema_version).toBe("1.2");
  });

  test("schema 2.0 (future major) → ok", async () => {
    const state = await probeSummary(
      stubFetcher({ kind: "ok", body: { schema_version: "2.0" } }),
      publicStorageRoot("nm000999"),
      "1.0.0",
    );
    expect(state.kind).toBe("ok");
  });

  test("fetcher returns null → missing", async () => {
    // SummaryFetcher's contract: null means "definitely not there" (S3 404).
    // probeSummary maps that to {kind: missing}.
    const state = await probeSummary(
      stubFetcher({ kind: "null" }),
      publicStorageRoot("nm000999"),
      "1.0.0",
    );
    expect(state.kind).toBe("missing");
  });

  test("fetcher throws a plain Error → transport error (status=0 sentinel)", async () => {
    // A throw that is neither an S3ReadError nor the probe's own timeout (the unsigned
    // fetch's network failure, a stub's error) is `transport`, so the whole sweep doesn't
    // abort on one bad row.
    const state = await probeSummary(
      stubFetcher({ kind: "throw", error: new Error("S3 503 Service Unavailable") }),
      publicStorageRoot("nm000999"),
      "1.0.0",
    );
    expect(state.kind).toBe("error");
    if (state.kind === "error") {
      expect(state.error_kind).toBe("transport");
      expect(state.status).toBe(0);
      expect(state.message).toContain("S3 503");
    }
  });

  test("malformed JSON → corrupt, with a preview of the raw body (#631)", async () => {
    // A summary.json that exists but cannot be parsed is its own state: a re-run
    // of the generator does not clear it, so it must not read like a soft
    // "missing schema_version" error.
    const stub: SummaryFetcher = async () => "{not: valid json}";
    const state = await probeSummary(stub, publicStorageRoot("nm000999"), "1.0.0");
    expect(state.kind).toBe("corrupt");
    if (state.kind === "corrupt") {
      expect(state.reason).toContain("invalid JSON");
      expect(state.preview).toBe("{not: valid json}");
    }
  });

  test("corrupt preview is capped at 200 characters of the raw body (#631)", async () => {
    const raw = `<html>${"x".repeat(500)}`;
    const state = await probeSummary(async () => raw, publicStorageRoot("nm000999"), "1.0.0");
    expect(state.kind).toBe("corrupt");
    if (state.kind === "corrupt") {
      expect(state.preview).toBe(raw.slice(0, 200));
      expect(state.preview.length).toBe(200);
    }
  });

  test.each([
    ["null", "null"],
    ["a number", "42"],
    ["a string", '"1.1"'],
    ["an array", "[1, 2]"],
  ])("valid JSON that is not an object (%s) → corrupt, not error (#631)", async (kind, raw) => {
    const state = await probeSummary(async () => raw, publicStorageRoot("nm000999"), "1.0.0");
    expect(state.kind).toBe("corrupt");
    if (state.kind === "corrupt") {
      expect(state.reason).toContain("not a JSON object");
      expect(state.preview).toBe(raw);
    }
  });

  test("corrupt logs one line with the stable tag, dataset and version (#631)", async () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      await probeSummary(async () => "<html>half-written", publicStorageRoot("nm000999"), "1.0.0");
    } finally {
      console.error = original;
    }
    const tagged = lines.filter((l) => l.includes(CORRUPT_SUMMARY_LOG_TAG));
    expect(tagged).toHaveLength(1);
    expect(tagged[0]).toContain("dataset=nm000999");
    expect(tagged[0]).toContain("version=1.0.0");
  });

  test("empty schema_version string is classified as error, NOT stale", async () => {
    // Ordering invariant: probeSummary short-circuits an empty schema_version
    // to {kind: error} BEFORE compareSchemas runs. If those checks ever swap,
    // an empty string would parse to "0.0" and become "stale", which would
    // mass-dispatch every malformed-payload version on --fix.
    const state = await probeSummary(
      stubFetcher({ kind: "ok", body: { schema_version: "" } }),
      publicStorageRoot("nm000999"),
      "1.0.0",
    );
    expect(state.kind).toBe("error");
    if (state.kind === "error") {
      expect(state.error_kind).toBe("invalid");
      expect(state.status).toBe(200);
      expect(state.message).toContain("schema_version");
    }
  });

  test("missing schema_version key → error", async () => {
    const state = await probeSummary(
      stubFetcher({ kind: "ok", body: { totals: { files: 0 } } }),
      publicStorageRoot("nm000999"),
      "1.0.0",
    );
    expect(state.kind).toBe("error");
  });

  test("non-string schema_version (number) → error", async () => {
    // Defensive: a generator regression that emits `schema_version: 1.1`
    // (number, not string) would otherwise silently classify as error
    // because `typeof !== "string"`. Pin the contract.
    const state = await probeSummary(
      stubFetcher({ kind: "ok", body: { schema_version: 1.1 } }),
      publicStorageRoot("nm000999"),
      "1.0.0",
    );
    expect(state.kind).toBe("error");
  });

  test("fetcher receives the exact (datasetId, version) passed to probeSummary", async () => {
    // Pin the wire contract — defends against a refactor that accidentally
    // swaps the args or normalises them before handing to the fetcher.
    //
    // Note: the `v` prefix normalisation that used to live in probeSummary
    // (when this probed `data.nemar.org/<id>/v<version>/summary.json`) now
    // lives in `loadSummary` (backend/src/services/s3.ts, line ~493). Tests
    // for that normalisation belong with loadSummary, not here.
    let captured: { root: string; version: string } | null = null;
    const stub: SummaryFetcher = async (root, version) => {
      captured = { root, version };
      return JSON.stringify({ schema_version: "1.1" });
    };
    await probeSummary(stub, publicStorageRoot("on007315"), "v2.1.0");
    expect(captured).toEqual({ root: "on007315/", version: "v2.1.0" });
  });

  test("hanging fetcher times out at the injected cap instead of starving the slot", async () => {
    // The cap is injected (production's is PROBE_TIMEOUT_MS, 8 s), so nothing here waits on a
    // wall clock: if probeSummary did not race the fetcher, this would hang to the test timeout.
    const hangingFetcher: SummaryFetcher = () => new Promise(() => {});
    const state = await probeSummary(hangingFetcher, publicStorageRoot("nm000999"), "1.0.0", 20);
    expect(state.kind).toBe("error");
    if (state.kind === "error") {
      expect(state.error_kind).toBe("timeout");
      expect(state.status).toBe(0);
      expect(state.message).toBe("probe timeout after 20ms");
    }
  });
});

describe("buildCoverageReport", () => {
  /**
   * Smallest viable D1 stub: enough to satisfy `env.DB.prepare(...).all<T>()`.
   * Per project no-mocks rule, this is dependency-injection at the published
   * function boundary (buildCoverageReport accepts `fetchSummary?` as its
   * second arg), NOT a mock of a database. The D1 surface we exercise here
   * is one prepared query; faking it lets us pin the totals tally without
   * standing up a real D1.
   */
  function stubEnv(
    rows: { dataset_id: string; version: string; doi: string; concept_doi: string | null }[],
  ): Bindings {
    const fakeDB = {
      prepare: (_sql: string) => ({
        all: async <T>() => ({
          results: rows.map((row) => ({ ...row, storage_location: "public" })) as unknown as T[],
          success: true,
          meta: {},
        }),
      }),
    };
    return { DB: fakeDB } as unknown as Bindings;
  }

  test("totals tally matches the per-row classifier output", async () => {
    // Pin the classifier→totals mapping. A typo like `ok++` vs `stale++`
    // would silently mis-color the dashboard; nothing currently catches it.
    const env = stubEnv([
      { dataset_id: "nm000100", version: "1.0.0", doi: "d", concept_doi: "c" },
      { dataset_id: "nm000101", version: "1.0.0", doi: "d", concept_doi: "c" },
      { dataset_id: "nm000102", version: "1.0.0", doi: "d", concept_doi: "c" },
      { dataset_id: "nm000103", version: "1.0.0", doi: "d", concept_doi: "c" },
      { dataset_id: "nm000104", version: "1.0.0", doi: "d", concept_doi: "c" },
      { dataset_id: "nm000105", version: "1.0.0", doi: "d", concept_doi: "c" },
    ]);
    const scripted: Record<string, () => Promise<string | null>> = {
      nm000100: async () => JSON.stringify({ schema_version: "1.1" }), // ok
      nm000101: async () => JSON.stringify({ schema_version: "1.0" }), // stale
      nm000102: async () => null, // missing
      nm000103: async () => {
        throw new Error("S3 503");
      }, // error
      nm000104: async () => JSON.stringify({ schema_version: "1.1" }), // ok
      nm000105: async () => "<html>not json", // corrupt
    };
    const fetcher: SummaryFetcher = (root) =>
      scripted[storageRootDatasetId(root)]?.() ?? Promise.resolve(null);

    const report = await buildCoverageReport(env, fetcher);

    expect(report.totals).toEqual({
      versions: 6,
      ok: 2,
      stale: 1,
      missing: 1,
      corrupt: 1,
      error: 1,
      error_permission: 0,
      error_transport: 1,
      error_upstream: 0,
      error_timeout: 0,
      error_invalid: 0,
    });
    expect(report.target_schema).toBe("1.1");
  });

  test("probeAll preserves input row order even when fetchers resolve out of order", async () => {
    // The CLI table and cron markdown rely on out[i] === rows[i] ordering.
    // A future refactor to out.push(...) would silently break this.
    const env = stubEnv([
      { dataset_id: "nm000201", version: "1.0.0", doi: "d", concept_doi: "c" },
      { dataset_id: "nm000202", version: "1.0.0", doi: "d", concept_doi: "c" },
      { dataset_id: "nm000203", version: "1.0.0", doi: "d", concept_doi: "c" },
      { dataset_id: "nm000204", version: "1.0.0", doi: "d", concept_doi: "c" },
    ]);
    // Reverse delays: first row sleeps longest, so out-of-order completion
    // is forced. If the implementation pushes (not index-assigns), the
    // returned order would be the inverse of the input.
    const fetcher: SummaryFetcher = async (root) => {
      const delay =
        { nm000201: 80, nm000202: 60, nm000203: 40, nm000204: 20 }[storageRootDatasetId(root)] ?? 0;
      await new Promise((resolve) => setTimeout(resolve, delay));
      return JSON.stringify({ schema_version: "1.1" });
    };

    const report = await buildCoverageReport(env, fetcher);

    expect(report.versions.map((v) => v.dataset_id)).toEqual([
      "nm000201",
      "nm000202",
      "nm000203",
      "nm000204",
    ]);
  });
});

describe("error kinds through buildCoverageReport, real loadSummary against an S3 stand-in (#632)", () => {
  // What the stand-in answers for each dataset's summary.json, keyed by dataset id.
  type Answer =
    | "403"
    | "500"
    | "429"
    | "408"
    | "403-then-503"
    | "hold"
    | "empty"
    | "404"
    | "corrupt"
    | "ok";
  const ANSWERS: Record<string, Answer> = {
    nm000201: "403",
    nm000202: "500",
    nm000203: "429",
    nm000204: "hold",
    nm000205: "empty",
    nm000206: "404",
    nm000207: "corrupt",
    nm000208: "ok",
    nm000210: "408",
    nm000211: "403-then-503",
  };
  /** Every request the stand-in saw: the dataset id and whether it carried a SigV4 signature. */
  const seen: { id: string; signed: boolean }[] = [];
  const held: (() => void)[] = [];
  let server: Server;

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const id = new URL(req.url).pathname.split("/")[1] ?? "";
        const signed = req.headers.get("authorization")?.startsWith("AWS4-") ?? false;
        seen.push({ id, signed });
        switch (ANSWERS[id]) {
          case "408":
            return new Response("<Error><Code>RequestTimeout</Code></Error>", { status: 408 });
          case "403-then-503":
            // The unsigned read is refused; the signed fallback finds S3 unavailable.
            return signed
              ? new Response("<Error><Code>ServiceUnavailable</Code></Error>", { status: 503 })
              : new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
          case "403":
            return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
          case "500":
            return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
          case "429":
            return new Response("<Error><Code>SlowDown</Code></Error>", { status: 429 });
          case "hold":
            // Answered only when the file ends, long after the probe's injected cap.
            return new Promise((resolve) => held.push(() => resolve(new Response("{}"))));
          case "empty":
            return new Response("{}");
          case "corrupt":
            return new Response("<html>half-written");
          case "ok":
            return new Response(JSON.stringify({ schema_version: "1.1" }));
          default:
            return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
        }
      },
    });
  });

  afterAll(() => {
    for (const release of held) release();
    server.stop(true);
  });

  /** A real D1 holding one public published version per id, and S3 reads aimed at `endpoint`. */
  function envFor(endpoint: string, ids: string[]): Bindings {
    const db = freshDb();
    for (const id of ids) {
      db.run(
        "INSERT INTO datasets (dataset_id, name, owner_user_id, visibility) VALUES (?, ?, 1, 'public')",
        [id, `fixture ${id}`],
      );
      db.run("INSERT INTO dataset_versions (dataset_id, version, doi) VALUES (?, '1.0.0', ?)", [
        id,
        `10.82901/nemar.${id}.v1.0.0`,
      ]);
    }
    return {
      DB: realD1(db),
      S3_BUCKET: "nemar-test",
      AWS_REGION: "us-east-2",
      // Dummy credentials: they only have to sign; the stand-in checks nothing but the header.
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
      AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      // The override is honored only outside production (#1987); unset counts as production.
      ENVIRONMENT: "test",
      S3_ENDPOINT_URL: endpoint,
    } as unknown as Bindings;
  }

  const stateOf = (report: CoverageReport, id: string) =>
    report.versions.find((v) => v.dataset_id === id)?.state;

  function expectKindsSumToError(report: CoverageReport) {
    const t = report.totals;
    expect(
      t.error_permission + t.error_transport + t.error_upstream + t.error_timeout + t.error_invalid,
    ).toBe(t.error);
  }

  test("each S3 answer gets its own kind, and the five kinds sum to error", async () => {
    const ids = [
      "nm000201",
      "nm000202",
      "nm000203",
      "nm000205",
      "nm000206",
      "nm000207",
      "nm000208",
    ];
    const report = await buildCoverageReport(envFor(server.url.origin, ids));

    // 403 on the unsigned read AND on the signed fallback: a permission failure.
    expect(stateOf(report, "nm000201")).toEqual({
      kind: "error",
      error_kind: "permission",
      status: 403,
      message:
        "loadSummary 403 after fallback (credentials/permissions) for dataset=nm000201 version=1.0.0",
    });
    expect(seen.filter((r) => r.id === "nm000201")).toEqual([
      { id: "nm000201", signed: false },
      { id: "nm000201", signed: true },
    ]);
    expect(stateOf(report, "nm000202")).toEqual({
      kind: "error",
      error_kind: "upstream_5xx",
      status: 500,
      message: "Failed to get loadSummary: HTTP 500",
    });
    expect(stateOf(report, "nm000203")).toEqual({
      kind: "error",
      error_kind: "upstream_5xx",
      status: 429,
      message: "Failed to get loadSummary: HTTP 429",
    });
    expect(stateOf(report, "nm000205")).toEqual({
      kind: "error",
      error_kind: "invalid",
      status: 200,
      message: "missing schema_version",
    });
    // The dangerous direction: an absent object is still `missing`, never an error, and an
    // unparseable one is still `corrupt`.
    expect(stateOf(report, "nm000206")).toEqual({ kind: "missing" });
    expect(stateOf(report, "nm000207")?.kind).toBe("corrupt");
    expect(stateOf(report, "nm000208")).toEqual({ kind: "ok", schema_version: "1.1" });

    expect(report.totals).toEqual({
      versions: 7,
      ok: 1,
      stale: 0,
      missing: 1,
      corrupt: 1,
      error: 4,
      error_permission: 1,
      error_transport: 0,
      error_upstream: 2,
      error_timeout: 0,
      error_invalid: 1,
    });
    expectKindsSumToError(report);
  });

  test("a response held past the injected 50 ms cap is a timeout", async () => {
    const report = await buildCoverageReport(
      envFor(server.url.origin, ["nm000204", "nm000208"]),
      undefined,
      { probeTimeoutMs: 50 },
    );
    expect(stateOf(report, "nm000204")).toEqual({
      kind: "error",
      error_kind: "timeout",
      status: 0,
      message: "probe timeout after 50ms",
    });
    expect(stateOf(report, "nm000208")?.kind).toBe("ok");
    expect(report.totals.error_timeout).toBe(1);
    expectKindsSumToError(report);
  });

  test("408 is S3 being slow, not a refusal: upstream_5xx, never permission", async () => {
    const report = await buildCoverageReport(envFor(server.url.origin, ["nm000210"]));
    expect(stateOf(report, "nm000210")).toEqual({
      kind: "error",
      error_kind: "upstream_5xx",
      status: 408,
      message: "Failed to get loadSummary: HTTP 408",
    });
    expect(report.totals.error_permission).toBe(0);
    expectKindsSumToError(report);
  });

  test("an unsigned 403 then a signed 503 is upstream_5xx: the signed answer decides", async () => {
    const report = await buildCoverageReport(envFor(server.url.origin, ["nm000211"]));
    expect(stateOf(report, "nm000211")).toEqual({
      kind: "error",
      error_kind: "upstream_5xx",
      status: 503,
      message: "Failed to get loadSummary: HTTP 503",
    });
    expect(seen.filter((r) => r.id === "nm000211")).toEqual([
      { id: "nm000211", signed: false },
      { id: "nm000211", signed: true },
    ]);
    expectKindsSumToError(report);
  });

  test("a fallback that cannot be signed (no access key bound) is permission", async () => {
    // A Worker whose AWS_ACCESS_KEY_ID secret is missing: aws4fetch refuses to build the
    // client, so the signed fallback never reaches S3.
    const env = envFor(server.url.origin, ["nm000201"]) as unknown as Record<string, unknown>;
    env.AWS_ACCESS_KEY_ID = undefined;
    const before = seen.filter((r) => r.id === "nm000201").length;
    const report = await buildCoverageReport(env as unknown as Bindings);
    expect(stateOf(report, "nm000201")).toEqual({
      kind: "error",
      error_kind: "permission",
      status: 0,
      message:
        "loadSummary signed-fallback failed dataset=nm000201 version=1.0.0: accessKeyId is a required option",
    });
    // Only the unsigned read reached the stand-in.
    expect(seen.filter((r) => r.id === "nm000201").length - before).toBe(1);
    expectKindsSumToError(report);
  });

  test("a closed port is a transport failure", async () => {
    // A port that was just listening and is now closed: the connection is refused at once.
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const closed = probe.url.origin;
    probe.stop(true);

    const report = await buildCoverageReport(envFor(closed, ["nm000201"]));
    const state = stateOf(report, "nm000201");
    expect(state?.kind).toBe("error");
    if (state?.kind === "error") {
      expect(state.error_kind).toBe("transport");
      expect(state.status).toBe(0);
    }
    expect(report.totals.error_transport).toBe(1);
    expectKindsSumToError(report);
  });

  test("the signed fallback's connection dropping is transport, not permission", async () => {
    // A raw TCP stand-in: the unsigned read gets a 403, the signed retry gets its connection
    // closed with no answer. Only the second request's failure decides the kind.
    let signedSeen = 0;
    const front: TCPSocketListener<{ head: string }> = Bun.listen<{ head: string }>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          socket.data = { head: "" };
        },
        data(socket, chunk) {
          socket.data.head += Buffer.from(chunk).toString("latin1");
          if (!socket.data.head.includes("\r\n\r\n")) return;
          if (/\r\nauthorization: AWS4-/i.test(socket.data.head)) {
            signedSeen++;
            socket.end();
            return;
          }
          socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
          socket.end();
        },
      },
    });
    try {
      const report = await buildCoverageReport(
        envFor(`http://127.0.0.1:${front.port}`, ["nm000209"]),
      );
      const state = stateOf(report, "nm000209");
      expect(signedSeen).toBe(1);
      expect(state?.kind).toBe("error");
      if (state?.kind === "error") {
        expect(state.error_kind).toBe("transport");
        expect(state.status).toBe(0);
        expect(state.message).toStartWith(
          "loadSummary signed-fallback failed dataset=nm000209 version=1.0.0: ",
        );
      }
      expectKindsSumToError(report);
    } finally {
      front.stop(true);
    }
  });
});
