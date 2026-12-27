/**
 * The location module (derivative-store-direct, card D1; `src/services/compute-product-location.ts`): where a job's
 * output and a derivative's file are, and the one read that reaches each of the four stores.
 *
 * Real stores, no mocks: the three R2 stores are Miniflare buckets, and the public bucket is the S3 stand-in
 * (`helpers/compute-s3-standin.ts`) over a fourth Miniflare bucket, reached by a request signed with
 * `s3OptionsFromEnv` through the test-only endpoint override, as the data plane's S3 tests reach theirs.
 *
 * What is pinned: a results job's output is today's `jobs/{id}/outputs/{path}` in `results`; a direct job's
 * `product/{p}` is `public` under its folder's public prefix, or `records` under the records prefix when the
 * predicate says so; a copied row is `legacy` at `d/{key}/{path}` and a row stored direct gives its derived refs;
 * `readStoreObject` and `headStoreObject` read an R2 object through its binding and a public object through the
 * stand-in, bound the bytes they read, and answer `later` when the binding or the S3 configuration is absent.
 * `checkPublicText` answers a runner-fact verdict only for the expected bytes, and throws for a body that is cut or
 * hangs (from a real socket, since the stand-in always answers whole).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { Miniflare } from "miniflare";
import { resultsOutputKey } from "../../shared/contract/compute-launch.js";
import {
  type DerivativeLocationFields,
  derivativePublicPrefix,
  derivativeRecordsPrefix,
} from "../../shared/contract/derivatives.js";
import { RUNNER_FACT_WHOLE_MAX_BYTES } from "../src/lib/runner-fact-scan";
import {
  type LocatedDerivative,
  NO_PRIVATE_FULL,
  type StoreEnv,
  StoreReadError,
  checkPublicText,
  computeBucketOf,
  derivativeFileRef,
  effectiveDerivativeLocation,
  hashStoreObject,
  headStoreObject,
  jobOutputRef,
  legacyDerivativeLocation,
  legacyDerivativeLocationSql,
  readStoreObject,
  resultsKeyOf,
  resultsLauncherPrefix,
  resultsOutputsPrefix,
  storeBucket,
} from "../src/services/compute-product-location";
import { type ComputeS3Standin, startComputeS3Standin } from "./helpers/compute-s3-standin";
import { keepMiniflareForFile, startMiniflare } from "./helpers/miniflare-lifecycle";
import { retryInfrastructure } from "./helpers/neurobagel-harness";
import { rejection } from "./helpers/rejection";

const PUBLIC_BUCKET = "nemar-dev";
const JOB = "job_543ac4c8887db96b46e0f5e2";
const KEY = "ab".repeat(32);

const product: DerivativeLocationFields = {
  dataset: "nm000999",
  recipe: "nemar-floor",
  recipe_version: "1.0.0-b5",
  version: "1.0.3",
  input: "zarr",
  job_id: JOB,
};
const FOLDER = "nemar-floor_1.0.0-b5_v1.0.3_zarr_job_543ac4c8887db96b46e0f5e2";

const row = (location: string | null): LocatedDerivative => ({
  dataset_id: product.dataset,
  version: product.version,
  recipe: product.recipe,
  recipe_version: product.recipe_version,
  input: product.input,
  job_id: JOB,
  location,
});

/** The private full files, as a caller's predicate would name them: the record of the run's hardware. */
const privateRecord = (path: string): boolean => path.endsWith("_runner.json");

const host = keepMiniflareForFile({
  start: () =>
    retryInfrastructure("miniflare", () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response('ok') } }",
            compatibilityDate: "2024-12-01",
            r2Buckets: ["COMPUTE_RESULTS", "COMPUTE_RECORDS", "COMPUTE_DERIVATIVES", "PUBLIC"],
          }),
        async (mf) => {
          const bucket = async (name: string) =>
            (await mf.getR2Bucket(name)) as unknown as R2Bucket;
          const buckets = {
            results: await bucket("COMPUTE_RESULTS"),
            records: await bucket("COMPUTE_RECORDS"),
            legacy: await bucket("COMPUTE_DERIVATIVES"),
            public: await bucket("PUBLIC"),
          };
          await buckets.results.list({ limit: 1 });
          return buckets;
        },
      ),
    ),
  probe: ({ results }) => results.list({ limit: 1 }),
});

/** The public bucket the stand-in serves, refreshed when the instance is replaced. */
const served: Record<string, R2Bucket> = {};
let standin: ComputeS3Standin;

beforeAll(() => {
  standin = startComputeS3Standin({ buckets: served });
});

beforeEach(async () => {
  served[PUBLIC_BUCKET] = host.current.public;
  standin.log.length = 0;
  standin.clearFailures();
  const { results, records, legacy, public: pub } = host.current;
  for (const bucket of [results, records, legacy, pub]) {
    const listed = await bucket.list();
    if (listed.objects.length > 0) await bucket.delete(listed.objects.map((o) => o.key));
  }
});

afterAll(() => {
  standin?.stop();
});

/** Every store bound and the public bucket configured, as a deployed Worker is. */
const envOf = (over: Partial<StoreEnv> = {}): StoreEnv => ({
  COMPUTE_RESULTS: host.current.results,
  COMPUTE_RECORDS: host.current.records,
  COMPUTE_DERIVATIVES: host.current.legacy,
  S3_BUCKET: PUBLIC_BUCKET,
  AWS_REGION: "auto",
  AWS_ACCESS_KEY_ID: standin.accessKeyId,
  AWS_SECRET_ACCESS_KEY: standin.secretAccessKey,
  S3_ENDPOINT_URL: `${standin.url}/${PUBLIC_BUCKET}`,
  ENVIRONMENT: "development",
  ...over,
});

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("jobOutputRef", () => {
  test("a results job's output is today's jobs/{id}/outputs/{path} in results (MUTATION: another key)", () => {
    const ref = jobOutputRef(
      { id: JOB },
      null,
      "product/desc-floor_recordings.tsv",
      NO_PRIVATE_FULL,
    );
    expect(ref).toEqual({
      store: "results",
      key: `jobs/${JOB}/outputs/product/desc-floor_recordings.tsv`,
    });
    expect(ref.key).toBe(resultsOutputKey(JOB, "product/desc-floor_recordings.tsv"));
    // The predicate is never asked for a job that uploaded to the results bucket.
    expect(jobOutputRef({ id: JOB }, null, "product/x_runner.json", privateRecord).store).toBe(
      "results",
    );
  });

  test("a direct job's product/{p} is public under its folder, or records when the predicate says so", () => {
    expect(jobOutputRef({ id: JOB }, product, "product/sub-01/a.json", privateRecord)).toEqual({
      store: "public",
      key: `nm000999/nemar-derivatives/${FOLDER}/sub-01/a.json`,
    });
    expect(
      jobOutputRef({ id: JOB }, product, "product/sub-01/a_runner.json", privateRecord),
    ).toEqual({
      store: "records",
      key: `derivative-records/nm000999/${FOLDER}/sub-01/a_runner.json`,
    });
    expect(derivativePublicPrefix(product)).toBe(`nm000999/nemar-derivatives/${FOLDER}/`);
    expect(derivativeRecordsPrefix(product)).toBe(`derivative-records/nm000999/${FOLDER}/`);
  });

  test("a direct job's output outside product/ stays in results", () => {
    expect(jobOutputRef({ id: JOB }, product, "logs/run.txt", privateRecord)).toEqual({
      store: "results",
      key: `jobs/${JOB}/outputs/logs/run.txt`,
    });
  });

  test("another job's product location, an unsafe path, or a field outside its rule throws", () => {
    const other = "job_000000000000000000000001";
    expect(() => jobOutputRef({ id: other }, product, "product/a.json", NO_PRIVATE_FULL)).toThrow(
      RangeError,
    );
    expect(() => jobOutputRef({ id: JOB }, null, "../a.json", NO_PRIVATE_FULL)).toThrow(RangeError);
    expect(() =>
      jobOutputRef({ id: JOB }, { ...product, input: "edf" }, "product/a.json", NO_PRIVATE_FULL),
    ).toThrow("input is outside its rule");
  });
});

describe("derivativeFileRef", () => {
  test("a copied row is legacy at d/{key}/{path}; the empty path is its prefix (MUTATION: drop the location)", () => {
    const copied = row(legacyDerivativeLocation(KEY));
    expect(legacyDerivativeLocation(KEY)).toBe(`d/${KEY}/`);
    expect(derivativeFileRef(copied, "desc-floor_recordings.tsv", privateRecord)).toEqual({
      store: "legacy",
      key: `d/${KEY}/desc-floor_recordings.tsv`,
    });
    // A copied row's files are all in the derivatives bucket, whatever the predicate says.
    expect(derivativeFileRef(copied, "a_runner.json", privateRecord).store).toBe("legacy");
    expect(derivativeFileRef(copied, "", NO_PRIVATE_FULL)).toEqual({
      store: "legacy",
      key: `d/${KEY}/`,
    });
    expect(effectiveDerivativeLocation(copied)).toBe(`d/${KEY}/`);
  });

  test("a row stored direct gives the refs its own columns derive", () => {
    const direct = row(null);
    expect(derivativeFileRef(direct, "sub-01/a.json", privateRecord)).toEqual(
      jobOutputRef({ id: JOB }, product, "product/sub-01/a.json", privateRecord),
    );
    expect(derivativeFileRef(direct, "sub-01/a_runner.json", privateRecord)).toEqual(
      jobOutputRef({ id: JOB }, product, "product/sub-01/a_runner.json", privateRecord),
    );
    expect(effectiveDerivativeLocation(direct)).toBe(`nm000999/nemar-derivatives/${FOLDER}/`);
  });

  test("the SQL of a copied row's location is the same text as the function's", () => {
    expect(legacyDerivativeLocationSql("?1")).toBe("'d/' || ?1 || '/'");
  });
});

describe("the results prefixes", () => {
  test("a job's outputs and launcher files are listed under jobs/{id}/outputs/ and jobs/{id}/launcher/", () => {
    expect(resultsOutputsPrefix(JOB)).toBe(`jobs/${JOB}/outputs/`);
    expect(resultsLauncherPrefix(JOB)).toBe(`jobs/${JOB}/launcher/`);
    expect(() => resultsOutputsPrefix("job_x")).toThrow(RangeError);
    expect(() => resultsLauncherPrefix("job_x")).toThrow(RangeError);
  });
});

describe("no reader builds a location by hand", () => {
  /**
   * The card's gate, widened to the job prefixes built in a template: only the location module and the constants
   * it reads may name a results output key, a d/ prefix or a job's outputs or launcher prefix.
   */
  const GATE =
    /resultsOutputKey\(|DERIVATIVE_OBJECT_PREFIX\}|[`'"]d\/|jobs\/\$\{[^}]*\}\/(outputs|launcher)\//;
  const src = join(import.meta.dir, "..", "src");

  test("the gate's pattern catches each way a location was built (MUTATION: narrow it)", () => {
    for (const line of [
      "resultsOutputKey(job.id, path)",
      "`${DERIVATIVE_OBJECT_PREFIX}${key}/`",
      "`d/${key}/`",
      "listObjects(results, `jobs/${job.id}/outputs/`)",
      "listObjects(results, `jobs/${declared.job_id}/launcher/`)",
    ]) {
      expect([line, GATE.test(line)]).toEqual([line, true]);
    }
    expect(GATE.test('router.post("/jobs/:id/outputs/complete")')).toBe(false);
  });

  test("only the location module and its constants match it (MUTATION: build a prefix in a reader)", () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts") && GATE.test(readFileSync(path, "utf8"))) {
          found.push(relative(src, path));
        }
      }
    };
    walk(src);
    expect(found.sort()).toEqual([
      "services/compute-derivative-constants.ts",
      "services/compute-product-location.ts",
    ]);
  });
});

describe("which binding and which name a store has", () => {
  test("the three R2 stores have their bindings and interface names; the public bucket has neither", () => {
    const env = envOf();
    expect(storeBucket(env, "results")).toBe(host.current.results);
    expect(storeBucket(env, "records")).toBe(host.current.records);
    expect(storeBucket(env, "legacy")).toBe(host.current.legacy);
    expect(storeBucket(env, "public")).toBeNull();
    expect(storeBucket({}, "results")).toBeNull();
    expect(computeBucketOf("results")).toBe("results");
    expect(computeBucketOf("records")).toBe("records");
    expect(computeBucketOf("legacy")).toBe("derivatives");
    expect(computeBucketOf("public")).toBeNull();
  });

  test("an address is signed only for a results ref", () => {
    expect(resultsKeyOf({ store: "results", key: "jobs/x" })).toBe("jobs/x");
    for (const store of ["records", "legacy", "public"] as const) {
      expect(() => resultsKeyOf({ store, key: "k" })).toThrow(RangeError);
    }
  });
});

describe("readStoreObject and headStoreObject", () => {
  test("an R2 object is read through its store's own binding, bounded (MUTATION: read another binding)", async () => {
    const env = envOf();
    const ref = jobOutputRef({ id: JOB }, null, "product/a.json", NO_PRIVATE_FULL);
    // The same key in another R2 store is not this object.
    await host.current.records.put(ref.key, "the records bucket's");
    await host.current.results.put(ref.key, '{"a":1}');
    const read = await readStoreObject(env, ref, 1024);
    expect(read.kind).toBe("ok");
    if (read.kind !== "ok") return;
    expect(text(read.bytes)).toBe('{"a":1}');
    expect(read.size).toBe(7);
    const head = await headStoreObject(env, ref);
    expect(head).toEqual({ kind: "ok", size: 7, etag: read.etag });

    expect(await readStoreObject(env, ref, 6)).toEqual({ kind: "too_large", size: 7 });
    const legacy = derivativeFileRef(row(legacyDerivativeLocation(KEY)), "t.tsv", NO_PRIVATE_FULL);
    expect(await readStoreObject(env, legacy, 1024)).toEqual({ kind: "absent" });
    expect(await headStoreObject(env, legacy)).toEqual({ kind: "absent" });
    await host.current.legacy.put(legacy.key, "path\tstatus\n");
    const there = await readStoreObject(env, legacy, 1024);
    expect(there.kind === "ok" && text(there.bytes)).toBe("path\tstatus\n");
  });

  test("a range of an R2 object reads only those bytes, bounded by the range and not the object", async () => {
    const env = envOf();
    const ref = { store: "legacy" as const, key: `d/${KEY}/t.tsv` };
    await host.current.legacy.put(ref.key, "0123456789");
    const part = await readStoreObject(env, ref, 4, { offset: 3, length: 4 });
    expect(part.kind === "ok" && [text(part.bytes), part.size]).toEqual(["3456", 10]);
  });

  test("a range longer than the bound is too_large before anything is read (MUTATION: read it first)", async () => {
    const env = envOf();
    const pub = jobOutputRef({ id: JOB }, product, "product/t.tsv", NO_PRIVATE_FULL);
    const legacy = { store: "legacy" as const, key: `d/${KEY}/t.tsv` };
    // Neither object exists: an answer of too_large, not absent, says nothing was asked of the store.
    expect(await readStoreObject(env, pub, 3, { offset: 0, length: 4 })).toEqual({
      kind: "too_large",
      size: 4,
    });
    expect(await readStoreObject(env, legacy, 3, { offset: 0, length: 4 })).toEqual({
      kind: "too_large",
      size: 4,
    });
    expect(standin.log).toEqual([]);
  });

  test("a public object is read with a signed GET and a signed HEAD through the stand-in", async () => {
    const env = envOf();
    const ref = jobOutputRef({ id: JOB }, product, "product/sub-01/a.json", NO_PRIVATE_FULL);
    expect(ref.store).toBe("public");
    await host.current.public.put(ref.key, "public bytes");
    // The same key in an R2 binding is never read for a public ref.
    await host.current.results.put(ref.key, "not these");
    const read = await readStoreObject(env, ref, 1024);
    expect(read.kind === "ok" && [text(read.bytes), read.size]).toEqual(["public bytes", 12]);
    const head = await headStoreObject(env, ref);
    expect(head.kind === "ok" && head.size).toBe(12);
    expect(head.kind === "ok" && read.kind === "ok" && head.etag === read.etag).toBe(true);
    expect(standin.log.map((r) => [r.op, r.bucket, r.key, r.status, r.presigned])).toEqual([
      ["GetObject", PUBLIC_BUCKET, ref.key, 200, false],
      ["HeadObject", PUBLIC_BUCKET, ref.key, 200, false],
    ]);
  });

  test("a public object over the bound is too_large, an absent one absent, and an error throws", async () => {
    const env = envOf();
    const ref = jobOutputRef({ id: JOB }, product, "product/big.bin", NO_PRIVATE_FULL);
    expect(await readStoreObject(env, ref, 1024)).toEqual({ kind: "absent" });
    expect(await headStoreObject(env, ref)).toEqual({ kind: "absent" });
    await host.current.public.put(ref.key, "x".repeat(2048));
    expect(await readStoreObject(env, ref, 1024)).toEqual({ kind: "too_large", size: 2048 });
    standin.failWith({ op: "GetObject", status: 500, code: "InternalError" });
    const err = await readStoreObject(env, ref, 4096).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreReadError);
    expect((err as StoreReadError).status).toBe(500);
  });

  test("an absent binding or an incomplete S3 configuration reads as later, never absent (MUTATION: answer absent)", async () => {
    const results = jobOutputRef({ id: JOB }, null, "product/a.json", NO_PRIVATE_FULL);
    const records = jobOutputRef({ id: JOB }, product, "product/a_runner.json", privateRecord);
    const legacy = derivativeFileRef(row(legacyDerivativeLocation(KEY)), "a.json", NO_PRIVATE_FULL);
    const pub = jobOutputRef({ id: JOB }, product, "product/a.json", NO_PRIVATE_FULL);
    await host.current.results.put(results.key, "x");
    const unbound = envOf({
      COMPUTE_RESULTS: undefined,
      COMPUTE_RECORDS: undefined,
      COMPUTE_DERIVATIVES: undefined,
    });
    for (const ref of [results, records, legacy]) {
      expect(await readStoreObject(unbound, ref, 1024)).toEqual({ kind: "later" });
      expect(await headStoreObject(unbound, ref)).toEqual({ kind: "later" });
    }
    for (const missing of [
      "S3_BUCKET",
      "AWS_REGION",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ] as const) {
      const env = envOf({ [missing]: "" });
      expect([missing, await readStoreObject(env, pub, 1024)]).toEqual([
        missing,
        { kind: "later" },
      ]);
      expect([missing, await headStoreObject(env, pub)]).toEqual([missing, { kind: "later" }]);
    }
    expect(standin.log).toEqual([]);
  });
});

describe("checkPublicText", () => {
  const refOf = (name: string) =>
    jobOutputRef({ id: JOB }, product, `product/${name}`, NO_PRIVATE_FULL);
  const expectedOf = (body: string) => ({
    size: Buffer.byteLength(body),
    sha256: createHash("sha256").update(body).digest("hex"),
  });
  /** A document with `member` at its end, over the size the contract's check is given whole. */
  const large = (member: string) =>
    `{"rows":[${Array.from({ length: 40_000 }, (_, i) => `{"n":${i},"s":"abc"}`).join()}],"${member}":1}`;
  const seams = globalThis as { NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS?: unknown };

  interface Answer {
    status?: string;
    headers: string[];
    body: string | Uint8Array;
    /** Close the connection after the body; otherwise it stays open until the client closes it. */
    close: boolean;
  }

  /**
   * An S3 answer as its bytes on the wire, from a real socket. The stand-in cannot cut or hold back a body. `run`
   * also gets the requests that arrived and a wait for the client to close the connection. Every response is held
   * until `run` ends: one that nothing holds is collected after about a second, which closes its connection too and
   * would hide a body the reader never let go of.
   */
  async function answering<T>(
    answer: Answer,
    run: (env: StoreEnv, server: { requests: string[]; closed: Promise<void> }) => Promise<T>,
  ): Promise<T> {
    const requests: string[] = [];
    const closed = Promise.withResolvers<void>();
    const held: Response[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (...request: Parameters<typeof fetch>) => {
      const response = await originalFetch(...request);
      held.push(response);
      return response;
    }) as typeof fetch;
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, request) {
          requests.push(request.toString().split(" HTTP/")[0] as string);
          const head = [`HTTP/1.1 ${answer.status ?? "200 OK"}`, ...answer.headers, "", ""];
          socket.write(head.join("\r\n"));
          socket.write(answer.body);
          socket.flush();
          if (answer.close) socket.end();
        },
        close: () => closed.resolve(),
      },
    });
    try {
      const env = envOf({ S3_ENDPOINT_URL: `http://127.0.0.1:${server.port}/${PUBLIC_BUCKET}` });
      return await run(env, { requests, closed: closed.promise });
    } finally {
      globalThis.fetch = originalFetch;
      held.length = 0;
      server.stop(true);
    }
  }

  test("a small file and a large one answer the contract's verdict from one signed GET (MUTATION: push nothing to the check)", async () => {
    const env = envOf();
    expect(Buffer.byteLength(large("a"))).toBeGreaterThan(RUNNER_FACT_WHOLE_MAX_BYTES);
    const cases: [string, string, unknown][] = [
      ["small.json", '{"a":1}', { kind: "clean" }],
      ["small-fact.json", '{"a":{"threads":1}}', { kind: "fact", count: 1 }],
      ["large.json", large("a"), { kind: "clean" }],
      ["large-fact.json", large("gpu_name"), { kind: "fact", count: 1 }],
      ["large-cut.json", large("a").slice(0, -1), { kind: "unreadable", reason: "not JSON" }],
      ["table.tsv", 'path\t"device"\n', { kind: "unreadable", reason: "quoted header" }],
    ];
    for (const [name, body, verdict] of cases) {
      const ref = refOf(name);
      await host.current.public.put(ref.key, body);
      standin.log.length = 0;
      expect([name, await checkPublicText(env, ref, expectedOf(body))]).toEqual([
        name,
        { kind: "checked", verdict },
      ]);
      expect(standin.log.map((r) => [r.op, r.status])).toEqual([["GetObject", 200]]);
    }
  });

  test("bytes that are not the expected ones are a mismatch, never a verdict (MUTATION: drop the digest, or the size)", async () => {
    const env = envOf();
    const ref = refOf("a.json");
    await host.current.public.put(ref.key, '{"a":1}');
    for (const other of ['{"a":2}', '{"a":1} ', '{"a":1']) {
      expect(await checkPublicText(env, ref, expectedOf(other))).toEqual({ kind: "mismatch" });
    }
    const right = expectedOf('{"a":1}');
    expect(await checkPublicText(env, ref, { ...right, size: 6 })).toEqual({ kind: "mismatch" });
    expect(await checkPublicText(env, ref, { ...right, size: 8 })).toEqual({ kind: "mismatch" });
  });

  test("an absence, an incomplete configuration, a refusal, and a file it is not for", async () => {
    const env = envOf();
    const ref = refOf("a.json");
    const expected = expectedOf("{}");
    expect(await checkPublicText(env, ref, expected)).toEqual({ kind: "absent" });
    expect(await checkPublicText(envOf({ AWS_REGION: "" }), ref, expected)).toEqual({
      kind: "later",
    });
    await host.current.public.put(ref.key, "{}");
    standin.failWith({ op: "GetObject", status: 503, code: "SlowDown" });
    const refused = await rejection(checkPublicText(env, ref, expected));
    expect((refused as StoreReadError).status).toBe(503);
    // The contract says nothing of any other file, and the records bucket's is private.
    const files = [refOf("a.bzx"), refOf("a.json.bak"), { ...ref, store: "records" as const }];
    for (const other of files) {
      expect(await rejection(checkPublicText(env, other, expected))).toBeInstanceOf(RangeError);
    }
  });

  test("a body cut short of its stated length throws the connection's error, though the part left is a whole table", async () => {
    const whole = "path\tdevice\na\tcpu\nb\tcpu\n";
    const ref = refOf("t.tsv");
    const answer = {
      headers: [`Content-Length: ${whole.length}`],
      body: whole.slice(0, 19),
      close: true,
    };
    await answering(answer, async (env, { requests }) => {
      const err = await rejection(checkPublicText(env, ref, expectedOf(whole)));
      expect(requests).toEqual([`GET /${PUBLIC_BUCKET}/${ref.key}`]);
      expect((err as { code?: string }).code).toBe("ECONNRESET");
    });
  });

  test("a body of no stated length is held to the expected size and digest (MUTATION: drop either)", async () => {
    const whole = "path\tdevice\na\tcpu\nb\tcpu\n";
    const check = (body: string, close: boolean, expected = expectedOf(whole)) =>
      answering({ headers: ["Connection: close"], body, close }, (env) =>
        checkPublicText(env, refOf("t.tsv"), expected),
      );
    const mismatch = { kind: "mismatch" } as const;
    expect(await check(whole, true)).toEqual({ kind: "checked", verdict: { kind: "clean" } });
    expect(await check(whole.slice(0, 19), true)).toEqual(mismatch);
    const longer = { ...expectedOf(whole), size: whole.length + 1 };
    expect(await check(whole, true, longer)).toEqual(mismatch);
  });

  test("an object served under any content encoding is a mismatch, whatever its bytes (MUTATION: drop the check)", async () => {
    const fact = '{"threads":1}';
    const check = (encoding: string, body: string | Uint8Array, expected = expectedOf(fact)) =>
      answering(
        {
          headers: [`Content-Length: ${body.length}`, `Content-Encoding: ${encoding}`],
          body,
          close: true,
        },
        (env) => checkPublicText(env, refOf("a.json"), expected),
      );
    const zipped = Bun.gzipSync(fact);
    const mismatch = { kind: "mismatch" } as const;
    // truly gzip: the expected size is the one S3 states, so only the encoding is wrong
    const stored = createHash("sha256").update(zipped).digest("hex");
    expect(await check("gzip", zipped, { size: zipped.length, sha256: stored })).toEqual(mismatch);
    // plain bytes under a label: a client that believes the label reads something else, or nothing
    for (const label of ["gzip", "GZIP", "deflate", "br", "zstd", "gzip, identity", "x-other"]) {
      expect([label, await check(label, fact)]).toEqual([label, mismatch]);
    }
    for (const label of ["identity", "Identity"]) {
      expect([label, await check(label, fact)]).toEqual([
        label,
        { kind: "checked", verdict: { kind: "fact", count: 1 } },
      ]);
    }
  });

  // Each body stays open, so the connection closes only when the reader lets go of it: a read that did not would
  // hold one of the six connections a Worker may have waiting.
  const plain = "{}";
  const open = { body: plain, close: false };
  const unread: [string, Answer, unknown][] = [
    [
      "an absence",
      { ...open, status: "404 Not Found", headers: ["Content-Length: 100"] },
      { kind: "absent" },
    ],
    [
      "a refusal",
      { ...open, status: "503 Slow Down", headers: ["Content-Length: 100"] },
      new StoreReadError(503),
    ],
    [
      "an encoding",
      { ...open, headers: ["Content-Length: 100", "Content-Encoding: x-other"] },
      { kind: "mismatch" },
    ],
    ["another stated size", { ...open, headers: ["Content-Length: 100"] }, { kind: "mismatch" }],
    [
      "a longer body",
      { ...open, body: `${plain} `, headers: ["Connection: close"] },
      { kind: "mismatch" },
    ],
  ];
  for (const [what, answer, outcome] of unread) {
    test(`${what} ends the read at once and closes the connection (MUTATION: keep the body)`, async () => {
      await answering(answer, async (env, { requests, closed }) => {
        const read = await checkPublicText(env, refOf("a.json"), expectedOf(plain)).catch(
          (err: unknown) => err,
        );
        expect(read).toEqual(outcome);
        await closed;
        expect(requests).toHaveLength(1);
      });
    }, 3_000);
  }

  test("a body that hangs is abandoned at the request's time limit (MUTATION: send no signal)", async () => {
    seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = 250;
    try {
      const answer = { headers: ["Content-Length: 100"], body: '{"a":1}', close: false };
      const expected = { size: 100, sha256: "0".repeat(64) };
      await answering(answer, async (env, { closed }) => {
        const err = await rejection(checkPublicText(env, refOf("a.json"), expected));
        expect((err as Error).name).toBe("TimeoutError");
        await closed;
      });
    } finally {
      seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
    }
  }, 10_000);
});

describe("a long read of a public object", () => {
  const seams = globalThis as { NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS?: unknown };
  const refOf = (name: string) =>
    jobOutputRef({ id: JOB }, product, `product/${name}`, NO_PRIVATE_FULL);
  const expectedOf = (parts: string[]) => ({
    size: parts.length,
    sha256: createHash("sha256").update(parts.join("")).digest("hex"),
  });

  /** Read a body that sends `parts` 100 ms apart and then ends, or never does; the request limit is 300 ms. */
  async function dripped<T>(
    parts: string[],
    ends: boolean,
    read: (env: StoreEnv) => Promise<T>,
  ): Promise<T | string> {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              for (const part of parts) {
                controller.enqueue(new TextEncoder().encode(part));
                await Bun.sleep(100);
              }
              if (ends) controller.close();
            },
          }),
        ),
    });
    seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = 300;
    try {
      const env = envOf({ S3_ENDPOINT_URL: `http://127.0.0.1:${server.port}/${PUBLIC_BUCKET}` });
      return await read(env).catch((err: Error) => err.name);
    } finally {
      seams.NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS = undefined;
      server.stop(true);
    }
  }

  test("hashStoreObject: a slow body is read to its end, however long, and one that stops is given up (MUTATION: limit the whole read; no limit)", async () => {
    const read = (env: StoreEnv) => hashStoreObject(env, refOf("big.bin"));
    // 1.8 s, six times the limit: a hash has no limit in all
    const parts = Array.from({ length: 18 }, () => "a");
    expect(await dripped(parts, true, read)).toEqual({ kind: "ok", ...expectedOf(parts) });
    expect(await dripped(["a"], false, read)).toBe("TimeoutError");
    expect(await dripped([], false, read)).toBe("TimeoutError");
  }, 10_000);

  test("checkPublicText: a slow body passes, one that stops is given up, and so is one that never ends (MUTATION: limit the whole read as one request; no limit in all)", async () => {
    const parts = ["[", ...Array.from({ length: 7 }, () => " "), "]"];
    const check = (env: StoreEnv) => checkPublicText(env, refOf("a.json"), expectedOf(parts));
    expect(await dripped(parts, true, check)).toEqual({
      kind: "checked",
      verdict: { kind: "clean" },
    });
    expect(await dripped(["["], false, check)).toBe("TimeoutError");
    // steady, but over five request limits
    const endless = Array.from({ length: 30 }, () => " ");
    const long = (env: StoreEnv) => checkPublicText(env, refOf("a.json"), expectedOf(endless));
    expect(await dripped(endless, true, long)).toBe("TimeoutError");
  }, 15_000);
});
