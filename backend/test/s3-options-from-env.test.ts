/**
 * One shared `s3OptionsFromEnv` (#633), and the endpoint override it forwards (#1548).
 *
 * The helper used to exist three times (routes/data.ts, services/page-bundle.ts,
 * services/manifest-coverage.ts) and two of the copies dropped `S3_ENDPOINT_URL`; on top of
 * that `loadVersionJson` (behind `loadSummary` and `loadRecordsWithEtag`) ignored `endpointUrl` and built
 * the real bucket host itself, so no stand-in could catch the page bundle's summary read.
 *
 * Pinned here: the helper's shape and that it forwards the override only outside production
 * (`testS3EndpointOverride`, #1987), that the summary and records reads
 * reach a local stand-in through the helper's output, that production (no override) still
 * derives the bucket's own host, and that no second copy of the helper returns.
 *
 * CI TIER: unit-pure. Offline: a local `Bun.serve` stand-in, no real S3.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { publicStorageRoot } from "../../shared/storage-location";
import { loadRecordsWithEtag, loadSummary, s3OptionsFromEnv } from "../src/services/s3";
import type { Bindings } from "../src/types/bindings";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

function env(extra: Record<string, unknown>): Bindings {
  return {
    S3_BUCKET: "bucket-under-test",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATESTONLY",
    AWS_SECRET_ACCESS_KEY: "secret-under-test",
    ...extra,
  } as Bindings;
}

describe("s3OptionsFromEnv", () => {
  test("maps the bindings and forwards the override", () => {
    const opts = s3OptionsFromEnv(
      env({ ENVIRONMENT: "test", S3_ENDPOINT_URL: "http://127.0.0.1:9" }),
    );
    expect(opts).toEqual({
      bucket: "bucket-under-test",
      region: "us-east-2",
      accessKeyId: "AKIATESTONLY",
      secretAccessKey: "secret-under-test",
      endpointUrl: "http://127.0.0.1:9",
    });
  });

  test("drops the override in production and in an unset or unknown environment (#1987)", () => {
    for (const environment of ["production", undefined, "prod", ""]) {
      const opts = s3OptionsFromEnv(
        env({ ENVIRONMENT: environment, S3_ENDPOINT_URL: "http://127.0.0.1:9" }),
      );
      expect(opts.endpointUrl, String(environment)).toBeUndefined();
    }
  });

  test("forwards the override in a recognized non-production environment", () => {
    for (const environment of ["test", "development"]) {
      const opts = s3OptionsFromEnv(
        env({ ENVIRONMENT: environment, S3_ENDPOINT_URL: "http://127.0.0.1:9" }),
      );
      expect(opts.endpointUrl, environment).toBe("http://127.0.0.1:9");
    }
  });

  test("leaves endpointUrl unset when no override is configured", () => {
    expect(s3OptionsFromEnv(env({ ENVIRONMENT: "production" })).endpointUrl).toBeUndefined();
    expect(s3OptionsFromEnv(env({ ENVIRONMENT: "test" })).endpointUrl).toBeUndefined();
  });
});

describe("the summary and records reads honor the override", () => {
  let s3: S3ManifestStandin;
  beforeAll(() => {
    s3 = startS3ManifestStandin();
  });
  afterAll(() => {
    s3.stop();
  });

  test("loadSummary and loadRecordsWithEtag read the stand-in, not the bucket host", async () => {
    s3.put("/nm000901/version/v1.0.0-summary.json", '{"kind":"summary"}');
    s3.put("/nm000901/version/v1.0.0-records.json", '{"kind":"records"}');
    const opts = s3OptionsFromEnv(env({ ENVIRONMENT: "test", S3_ENDPOINT_URL: s3.url }));

    expect(await loadSummary(opts, publicStorageRoot("nm000901"), "1.0.0")).toBe(
      '{"kind":"summary"}',
    );
    const records = await loadRecordsWithEtag(opts, publicStorageRoot("nm000901"), "1.0.0");
    expect(records?.body).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(records?.body as ArrayBuffer)).toBe('{"kind":"records"}');
    // An absent object is a 404 on the stand-in, which is `null`, not a throw.
    expect(await loadSummary(opts, publicStorageRoot("nm000902"), "1.0.0")).toBeNull();
    expect(s3.log.map((r) => r.path)).toEqual([
      "/nm000901/version/v1.0.0-summary.json",
      "/nm000901/version/v1.0.0-records.json",
      "/nm000902/version/v1.0.0-summary.json",
    ]);
  });
});

describe("production derives the bucket's own host", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // An HTTP response fixture: the request is recorded and answered 404, so nothing leaves the
  // process and the URL the production code built is what gets asserted.
  test("with S3_ENDPOINT_URL unset, a summary read goes to <bucket>.s3.<region>.amazonaws.com", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response("", { status: 404 });
    }) as typeof fetch;

    const opts = s3OptionsFromEnv(env({ ENVIRONMENT: "production" }));
    expect(await loadSummary(opts, publicStorageRoot("nm000901"), "1.0.0")).toBeNull();
    expect(urls).toEqual([
      "https://bucket-under-test.s3.us-east-2.amazonaws.com/nm000901/version/v1.0.0-summary.json",
    ]);
  });
});

describe("there is one helper", () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return path.endsWith(".ts") ? [path] : [];
    });
  }

  test("only services/s3.ts defines s3OptionsFromEnv", () => {
    const root = join(import.meta.dir, "../src");
    const definers = sourceFiles(root)
      .filter((f) => /function\s+s3OptionsFromEnv\b/.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(root.length + 1));
    expect(definers).toEqual(["services/s3.ts"]);
  });
});
