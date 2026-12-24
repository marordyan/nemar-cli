/**
 * Signed S3 requests go past Cloudflare's cache (#2656): `fetchS3Object`,
 * the HEAD `lockObjectKeys` reads a version id from, and the archive HEAD
 * behind `resolveArchiveKey` all send `cache: "no-store"`.
 *
 * Suspected cause of #2656: a signed HEAD for an extension Cloudflare caches
 * by default (`.gz`, `.jpg`, `.zip`) goes through that cache, a miss may reach
 * S3 as a GET, and the SigV4 signature made for HEAD no longer matches. The
 * fix sends the signed request with `cache: "no-store"`, which bypasses the
 * cache for an origin outside Cloudflare, and must not change what was signed.
 *
 * Each test drives the real function against the local S3 stand-in
 * (`helpers/s3-manifest-standin.ts`), with the objects stored private so the
 * stand-in refuses an unsigned request. A pass-through recorder on `fetch`
 * keeps a copy of each `Request` the code hands to the runtime and forwards
 * the call unchanged to the real `fetch`, so the assertions read what was
 * sent:
 *
 *  - its `cache` is `no-store` (Bun exposes `Request.cache`, so this is a pin
 *    on the object sent, not on the source text);
 *  - its method, URL and headers, `Authorization` included, are exactly the
 *    ones aws4fetch produces for the same method, URL, `Range` and
 *    `X-Amz-Date`, so the signature is the one made before the option was
 *    applied;
 *  - the stand-in received it signed, with the same method, and answered it.
 *
 * The stand-in does not log header values, so the signature is compared on
 * the `Request` handed to `fetch`, which Bun sends as is.
 *
 * Bun is not workerd. Bun accepts `cache` on any `Request`; workerd accepts it
 * only from compatibility date 2024-11-11 or with `cache_option_enabled`, and
 * below that throws "The 'cache' field on 'RequestInitializerDict' is not
 * implemented", which `chunked-delivery.ts` turns into a 503 for every
 * annexed file. The last block pins the deployed settings for that reason.
 * The `Pragma` and `Cache-Control: no-cache` headers workerd adds to a
 * no-store request are not observable here either; see the note in the first
 * test.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AwsClient } from "aws4fetch";
import { publicStorageRoot } from "../../shared/storage-location";
import { withWorkerdMd5 } from "../../test/helpers/workerd-md5";
import {
  type PresignedUrlOptions,
  archiveKey,
  fetchS3Object,
  fetchSignedNoStore,
  lockObjectKeys,
  resolveArchiveKey,
} from "../src/services/s3";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";
import { wranglerCompatibility } from "./helpers/worker-bundle";

let s3: S3ManifestStandin;

function options(): PresignedUrlOptions {
  return {
    bucket: "nemar",
    region: "us-east-2",
    accessKeyId: "AKIATEST",
    secretAccessKey: "secret",
    endpointUrl: s3.url,
  };
}

/** A git-annex SHA256E key for `body`, the shape the data plane fetches. */
function annexKey(body: Uint8Array, extension: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(body);
  return `SHA256E-s${body.length}--${hasher.digest("hex")}${extension}`;
}

const GZ_BODY = new TextEncoder().encode("onset\tduration\n0.0\t1.5\n1.5\t2.0\n");
const JPG_BODY = new TextEncoder().encode("jpeg bytes stand here for a photo of the cap\n");
const ZIP_BODY = new TextEncoder().encode("PK archive bytes stand here\n");
const GZ_ANNEX_KEY = annexKey(GZ_BODY, ".tsv.gz");
const GZ_KEY = `nm000254/objects/${GZ_ANNEX_KEY}`;
const JPG_KEY = `on003825/objects/${annexKey(JPG_BODY, ".jpg")}`;
const ZIP_KEY = archiveKey(publicStorageRoot("nm000132"), "1.1.1");

beforeAll(() => {
  s3 = startS3ManifestStandin();
  s3.put(`/${GZ_KEY}`, GZ_BODY, { private: true });
  s3.put(`/${JPG_KEY}`, JPG_BODY, { private: true });
  s3.put(`/${ZIP_KEY}`, ZIP_BODY, { private: true });
});

afterAll(() => {
  s3.stop();
});

const realFetch = globalThis.fetch;
const sent: Request[] = [];

afterEach(() => {
  globalThis.fetch = realFetch;
  sent.length = 0;
  s3.log.length = 0;
});

/**
 * Record a copy of each request sent and forward the call to the real `fetch`
 * as it was made, so either call form (`fetch(request)` or
 * `fetch(request, init)`) passes through. The copy is built from a clone, so
 * a request body (the retention PUT after a lock's HEAD) is still unread when
 * the real `fetch` sends it.
 */
function recordSent(): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new Request(input instanceof Request ? input.clone() : input, init));
    return realFetch(input, init);
  }) as typeof fetch;
}

/** The headers aws4fetch signs for an S3 GET or HEAD with no body. */
const SIGNED_HEADERS = "SignedHeaders=host;x-amz-content-sha256;x-amz-date,";

function headerEntries(request: Request): [string, string][] {
  return [...request.headers.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * The request sent is the one aws4fetch signs for this method, key and
 * `Range` at the request's own `X-Amz-Date`: same `Authorization`, same
 * headers, and the same signed-header list.
 */
async function expectSignedAsBefore(
  request: Request,
  method: "GET" | "HEAD",
  key: string,
  range?: string,
): Promise<void> {
  expect(request.method).toBe(method);
  expect(request.url).toBe(`${s3.url}/${key}`);
  const amzDate = request.headers.get("x-amz-date");
  expect(amzDate).toMatch(/^\d{8}T\d{6}Z$/);
  const o = options();
  const expected = await new AwsClient({
    accessKeyId: o.accessKeyId,
    secretAccessKey: o.secretAccessKey,
    region: o.region,
    service: "s3",
  }).sign(`${s3.url}/${key}`, {
    method,
    headers: range ? { Range: range } : undefined,
    aws: { datetime: amzDate as string },
  });
  expect(request.headers.get("authorization")).toBe(expected.headers.get("authorization"));
  expect(headerEntries(request)).toEqual(headerEntries(expected));
  expect(request.headers.get("authorization")).toContain(SIGNED_HEADERS);
}

describe("fetchS3Object sends the signed request with cache no-store", () => {
  test("a signed HEAD for a .gz object: no-store, still HEAD, same signature", async () => {
    recordSent();
    const response = await fetchS3Object(options(), GZ_KEY, { method: "HEAD" });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(GZ_BODY.length));

    expect(sent).toHaveLength(1);
    const request = sent[0] as Request;
    expect(request.cache).toBe("no-store");
    // Workerd also sets unsigned `Pragma: no-cache` and `Cache-Control: no-cache` on a
    // no-store request. Bun does not, so they are not observable here; that they leave the
    // signature valid rests on Cloudflare's documentation and on S3 checking only the headers
    // named in `SignedHeaders`, and is confirmed only by S9's production log line.
    await expectSignedAsBefore(request, "HEAD", GZ_KEY);

    expect(s3.log).toEqual([
      {
        method: "HEAD",
        path: `/${GZ_KEY}`,
        ifNoneMatch: null,
        signed: true,
        status: 200,
        bytesSent: 0,
      },
    ]);
  });

  test("a signed ranged GET for a .jpg object: no-store, same Range, same signature", async () => {
    recordSent();
    const range = "bytes=5-14";
    const response = await fetchS3Object(options(), JPG_KEY, { method: "GET", range });

    expect(response.status).toBe(206);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(JPG_BODY.slice(5, 15));

    expect(sent).toHaveLength(1);
    const request = sent[0] as Request;
    expect(request.cache).toBe("no-store");
    expect(request.headers.get("range")).toBe(range);
    // aws4fetch never signs `Range`; the signed-header list is the same as for the HEAD.
    await expectSignedAsBefore(request, "GET", JPG_KEY, range);

    expect(s3.log).toEqual([
      {
        method: "GET",
        path: `/${JPG_KEY}`,
        ifNoneMatch: null,
        signed: true,
        status: 206,
        bytesSent: 10,
      },
    ]);
  });
});

describe("fetchSignedNoStore sends only GET and HEAD", () => {
  test("a signed PUT is refused before anything is sent", async () => {
    recordSent();
    const o = options();
    const put = await new AwsClient({
      accessKeyId: o.accessKeyId,
      secretAccessKey: o.secretAccessKey,
      region: o.region,
      service: "s3",
    }).sign(`${s3.url}/${GZ_KEY}`, { method: "PUT", body: "replacement bytes\n" });

    await expect(fetchSignedNoStore(put)).rejects.toThrow(
      "fetchSignedNoStore sends only GET and HEAD, not PUT",
    );
    expect(sent).toEqual([]);
    expect(s3.log).toEqual([]);
  });
});

describe("the other signed HEADs on default-cached extensions send no-store too", () => {
  test("lockObjectKeys: the HEAD it reads the version id from is no-store, same signature", async () => {
    recordSent();
    await withWorkerdMd5(() =>
      lockObjectKeys(options(), publicStorageRoot("nm000254"), [GZ_ANNEX_KEY]),
    );

    // Only the HEAD is asserted: the stand-in does not implement object retention, so what
    // it answers the retention PUT that follows says nothing about S3.
    const heads = sent.filter((request) => request.method === "HEAD");
    expect(heads).toHaveLength(1);
    const head = heads[0] as Request;
    expect(head.cache).toBe("no-store");
    await expectSignedAsBefore(head, "HEAD", GZ_KEY);

    expect(s3.log.filter((entry) => entry.method === "HEAD")).toEqual([
      {
        method: "HEAD",
        path: `/${GZ_KEY}`,
        ifNoneMatch: null,
        signed: true,
        status: 200,
        bytesSent: 0,
      },
    ]);
  });

  test("resolveArchiveKey: the .zip HEAD (headArchiveKey) is no-store, same signature", async () => {
    recordSent();
    expect(await resolveArchiveKey(options(), publicStorageRoot("nm000132"), "1.1.1")).toBe(
      ZIP_KEY,
    );

    expect(sent).toHaveLength(1);
    const head = sent[0] as Request;
    expect(head.cache).toBe("no-store");
    await expectSignedAsBefore(head, "HEAD", ZIP_KEY);

    expect(s3.log).toEqual([
      {
        method: "HEAD",
        path: `/${ZIP_KEY}`,
        ifNoneMatch: null,
        signed: true,
        status: 200,
        bytesSent: 0,
      },
    ]);
  });
});

/**
 * Cloudflare's compatibility-flags page, "Enable `cache: no-store` HTTP standard API": flag
 * `cache_option_enabled`, default as of 2024-11-11, disabled by `cache_option_disabled`.
 */
const CACHE_OPTION_DEFAULT_DATE = "2024-11-11";

interface Compatibility {
  date: string;
  flags: readonly string[];
}

function acceptsNoStore({ date, flags }: Compatibility): boolean {
  if (flags.includes("cache_option_disabled")) return false;
  return date >= CACHE_OPTION_DEFAULT_DATE || flags.includes("cache_option_enabled");
}

describe("the deployed Worker's compatibility settings accept cache: no-store", () => {
  const config = Bun.TOML.parse(
    readFileSync(join(import.meta.dir, "../wrangler-sccn.toml"), "utf8"),
  ) as {
    compatibility_date?: string;
    compatibility_flags?: string[];
    env?: Record<string, { compatibility_date?: string; compatibility_flags?: string[] }>;
  };

  test("the rule: from 2024-11-11, or by flag, and never with cache_option_disabled", () => {
    expect(acceptsNoStore({ date: "2024-11-11", flags: [] })).toBe(true);
    expect(acceptsNoStore({ date: "2024-11-10", flags: [] })).toBe(false);
    expect(acceptsNoStore({ date: "2024-10-01", flags: ["cache_option_enabled"] })).toBe(true);
    expect(acceptsNoStore({ date: "2024-12-01", flags: ["cache_option_disabled"] })).toBe(false);
  });

  test("production: the settings wranglerCompatibility() reads", () => {
    const production = wranglerCompatibility();
    expect(production.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(acceptsNoStore(production), JSON.stringify(production)).toBe(true);
    // The TOML parse below reads the same top level.
    expect({
      date: config.compatibility_date,
      flags: config.compatibility_flags ?? [],
    }).toEqual(production);
  });

  test("env.dev and every other environment: its own settings, or the ones it inherits", () => {
    const envs = Object.entries(config.env ?? {});
    expect(envs.map(([name]) => name)).toContain("dev");
    for (const [name, env] of envs) {
      const settings: Compatibility = {
        date: env.compatibility_date ?? (config.compatibility_date as string),
        flags: env.compatibility_flags ?? config.compatibility_flags ?? [],
      };
      expect(settings.date, name).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(acceptsNoStore(settings), `${name}: ${JSON.stringify(settings)}`).toBe(true);
    }
  });
});
