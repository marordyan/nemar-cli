// CI TIER: unit-pure. Migrated in-memory SQLite, loopback S3, and an in-process Cache API seam.
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { countD1, guardD1Env } from "../src/lib/d1-guard";
import { RECORDS_CACHE_PREFIX, dataRoutes, recordsCacheKey } from "../src/routes/data";
import { publicGateKey } from "../src/services/public-gate";
import type { Bindings } from "../src/types/bindings";
import { DrainingCache } from "./helpers/cache";
import { freshDb, realD1 } from "./helpers/d1";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const ID = "nm000132";
const VERSION = "v1.1.1";
const OBJECT = `/${ID}/version/${VERSION}-records.json`;
const BODY = '[\n  {"name":"électroencéphalographie"}\n]\n';
const CLIENT_CACHE_CONTROL = "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400";
const ETAG = `"sha256:${createHash("sha256").update(BODY).digest("hex")}"`;

const cacheStorage = globalThis as { caches?: unknown };
let originalCaches: unknown;
let db: Database;
let env: Bindings;
let cache: DrainingCache;
let s3: S3ManifestStandin;

function recordsKey(): string {
  return `https://${env.DATA_HOSTNAME}/__nemar-internal/records/v1/${ID}/${VERSION}`;
}

function seedVersion(version: string, createdAt: string): void {
  db.prepare(
    `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
     VALUES (?, ?, '10.5072/test', 'ezid', ?)`,
  ).run(ID, version, createdAt);
}

beforeEach(() => {
  db = freshDb();
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
     VALUES (?, 'Records route fixture', -1, 'active', 'public', 0)`,
  ).run(ID);
  seedVersion("1.1.1", "2026-04-04 06:05:15");
  s3 = startS3ManifestStandin();
  s3.put(OBJECT, BODY);
  originalCaches = cacheStorage.caches;
  cache = new DrainingCache();
  cacheStorage.caches = { default: cache };
  env = guardD1Env({
    DB: realD1(db),
    ENVIRONMENT: "test",
    DATA_HOSTNAME: "data.localhost",
    S3_ENDPOINT_URL: s3.url,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATESTONLY",
    AWS_SECRET_ACCESS_KEY: "secret-under-test",
  } as Bindings);
});

afterEach(() => {
  cacheStorage.caches = originalCaches;
  s3.stop();
  db.close();
});

async function get(version = VERSION, condition?: string): Promise<Response> {
  const work: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      work.push(promise);
    },
    passThroughOnException() {},
  } as ExecutionContext;
  const headers = condition === undefined ? undefined : { "If-None-Match": condition };
  const response = await dataRoutes.request(
    `http://data.localhost/${ID}/${version}/records.json`,
    { headers },
    env,
    ctx,
  );
  await Promise.all(work);
  return response;
}

test("hashes the bytes served and answers a cache hit without a second S3 read", async () => {
  const first = await get();
  expect(first.status).toBe(200);
  expect(first.headers.get("ETag")).toBe(ETAG);
  expect(first.headers.get("X-Nemar-Cache")).toBe("miss");
  expect(first.headers.get("Cache-Control")).toBe(CLIENT_CACHE_CONTROL);
  expect(await first.text()).toBe(BODY);
  expect(cache.store.get(recordsKey())?.status).toBe(200);
  expect(cache.store.get(recordsKey())?.headers.get("Cache-Control")).toBe("public, max-age=3600");
  expect(s3.log.map(({ path }) => path)).toEqual([OBJECT]);

  const { value: second, statements } = await countD1(() => get());
  expect(statements).toBe(0); // A warm gate and a pinned version need no D1 reads.
  expect(second.status).toBe(200);
  expect(second.headers.get("ETag")).toBe(ETAG);
  expect(second.headers.get("X-Nemar-Cache")).toBe("hit");
  expect(second.headers.get("Cache-Control")).toBe(CLIENT_CACHE_CONTROL);
  expect(await second.text()).toBe(BODY);
  expect(s3.log.map(({ path }) => path)).toEqual([OBJECT]);
});

test("answers matching strong, weak, list and wildcard conditions with 304", async () => {
  for (const condition of [ETAG, `W/${ETAG}`, `"other,tag", W/${ETAG}, "third"`, "*"]) {
    const response = await get(VERSION, condition);
    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe("");
    expect(response.headers.get("ETag")).toBe(ETAG);
    expect(response.headers.get("Cache-Control")).toBe(CLIENT_CACHE_CONTROL);
  }
  // Even a cold conditional request filled the cache with a full 200 copy.
  const different = await get(VERSION, 'W/"different"');
  expect(different.status).toBe(200);
  expect(different.headers.get("X-Nemar-Cache")).toBe("hit");
  expect(await different.text()).toBe(BODY);
  expect(s3.log).toHaveLength(1);
});

test("encodes dataset ids when building records cache keys", () => {
  expect(recordsCacheKey("data.localhost", "nm/000132", VERSION)).toBe(
    `https://data.localhost${RECORDS_CACHE_PREFIX}nm%2F000132/${VERSION}`,
  );
});

test("a private dataset is refused without consulting the warm records cache", async () => {
  expect((await get()).status).toBe(200);
  expect(cache.store.has(recordsKey())).toBe(true);

  db.prepare("UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?").run(ID);
  // The public gate's edge entry is the one removed on a visibility change.
  const gateKey = publicGateKey(env, ID);
  if (!gateKey) throw new Error("Missing fixture public gate key");
  expect(await cache.delete(gateKey)).toBe(true);
  const matchesBefore = cache.matches;
  const response = await get(VERSION, ETAG);
  expect(response.status).toBe(404);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(cache.matches - matchesBefore).toBe(1);
  expect(cache.store.has(recordsKey())).toBe(true);
  expect(s3.log).toHaveLength(1);
});

function expectUncachedError(response: Response, status: number): void {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Retry-After")).toBe(status === 503 ? "30" : null);
  expect(cache.puts).toBe(1); // Only the public gate.
  expect([...cache.store.keys()]).toEqual([publicGateKey(env, ID)]);
}

test.each([
  [404, 404],
  [400, 500],
  [403, 503],
  [405, 500],
  [408, 503],
  [429, 503],
  [500, 503],
  [502, 503],
  [503, 503],
  [504, 503],
])("S3 %i answers %i with no-store and no records cache put", async (upstream, expected) => {
  s3.setFixedStatus(OBJECT, upstream);
  expectUncachedError(await get(VERSION, "*"), expected);
  expect(s3.log.map(({ status, signed }) => [status, signed])).toEqual(
    upstream === 403
      ? [
          [403, false],
          [403, true],
        ]
      : [[upstream, false]],
  );
});

test("an unsigned S3 fetch failure answers retryable 503 and skips the records cache", async () => {
  s3.stop();
  expectUncachedError(await get(), 503);
});

test("a signed S3 fetch failure answers retryable 503 and skips the records cache", async () => {
  const offlineUrl = s3.url;
  let signedRequests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (!request.headers.has("Authorization")) return new Response(null, { status: 403 });
      signedRequests++;
      return Response.redirect(offlineUrl, 307);
    },
  });
  s3.stop();
  env.S3_ENDPOINT_URL = server.url.origin;
  try {
    expectUncachedError(await get(), 503);
    expect(signedRequests).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("hashes and caches a chunked records response without Content-Length", async () => {
  let hasDeclaredContentLength = false;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    hasDeclaredContentLength = response.hasHeader("Content-Length");
    response.flushHeaders();
    response.write("[");
    response.end("]");
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    env.S3_ENDPOINT_URL = `http://127.0.0.1:${address.port}`;

    const response = await get();
    const expectedEtag = `"sha256:${createHash("sha256").update("[]").digest("hex")}"`;
    expect(hasDeclaredContentLength).toBe(false);
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBe(expectedEtag);
    expect(response.headers.get("X-Nemar-Cache")).toBe("miss");
    expect(await response.text()).toBe("[]");
    expect(cache.store.get(recordsKey())?.headers.get("ETag")).toBe(expectedEtag);
    expect(cache.puts).toBe(2); // The public gate and records response.
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("records cache entries are isolated by the configured data hostname", async () => {
  expect((await get()).headers.get("X-Nemar-Cache")).toBe("miss");
  const firstKey = recordsKey();
  env.DATA_HOSTNAME = "data-other.localhost";
  s3.put(OBJECT, "[]");

  const response = await get();
  expect(response.headers.get("X-Nemar-Cache")).toBe("miss");
  expect(await response.text()).toBe("[]");
  expect(cache.store.has(firstKey)).toBe(true);
  expect(cache.store.has(recordsKey())).toBe(true);
  expect(s3.log).toHaveLength(2);
});

test("an unset data hostname skips both records cache reads and writes", async () => {
  expect((await get()).headers.get("X-Nemar-Cache")).toBe("miss");
  const { matches, puts } = cache;
  delete env.DATA_HOSTNAME;

  const response = await get();
  expect(response.headers.get("X-Nemar-Cache")).toBe("miss");
  expect(await response.text()).toBe(BODY);
  expect(cache.matches).toBe(matches);
  expect(cache.puts).toBe(puts);
  expect(s3.log).toHaveLength(2);
});

test("a declared body over 32 MiB streams without an ETag or edge caching", async () => {
  const largeBody = new Uint8Array(32 * 1024 * 1024 + 1).fill(32);
  largeBody.set(new TextEncoder().encode("[]"));
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  // Flush headers while withholding the tail so a buffered implementation cannot answer yet.
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Length": largeBody.byteLength });
    response.flushHeaders();
    response.write(largeBody.subarray(0, 2));
    void released.then(() => response.end(largeBody.subarray(2)));
  }).listen(0, "127.0.0.1");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    env.S3_ENDPOINT_URL = `http://127.0.0.1:${address.port}`;
    const fetchResult = get();
    const beforeRelease = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Records response waited for the full body")),
        2000,
      );
    });
    let response: Response;
    try {
      response = await Promise.race([fetchResult, beforeRelease]);
    } finally {
      release();
      await fetchResult;
    }

    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBeNull();
    expect(response.headers.get("X-Nemar-Cache")).toBe("miss");
    expect(response.headers.get("Cache-Control")).toBe(CLIENT_CACHE_CONTROL);
    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
    expect(cache.puts).toBe(1); // Only the public gate.
    expect(cache.store.has(recordsKey())).toBe(false);
    const bytes = await response.arrayBuffer();
    expect(bytes.byteLength).toBe(largeBody.byteLength);
    expect(createHash("sha256").update(new Uint8Array(bytes)).digest("hex")).toBe(
      createHash("sha256").update(largeBody).digest("hex"),
    );
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
  }
});

test("latest resolves the newest version and shares its version-tagged key", async () => {
  seedVersion("1.0.0", "2026-03-14 12:20:43");
  s3.put(`/${ID}/version/v1.0.0-records.json`, "[]");
  const latest = await get("latest");
  const { value: latestHit, statements } = await countD1(() => get("latest"));
  expect(statements).toBe(1); // Only the version resolve reads D1.
  expect(latestHit.headers.get("X-Nemar-Cache")).toBe("hit");
  expect(latest.status).toBe(200);
  expect(await latest.text()).toBe(BODY);
  expect(
    [...cache.store.keys()].filter((key) => new URL(key).pathname.startsWith(RECORDS_CACHE_PREFIX)),
  ).toEqual([recordsKey()]);
  expect((await get()).headers.get("X-Nemar-Cache")).toBe("hit");
  expect(s3.log.map(({ path }) => path)).toEqual([OBJECT]);
});

test("regenerated records replace the cached bytes after an hour", async () => {
  let now = Date.now();
  cache.getNow = () => now;
  expect((await get()).headers.get("ETag")).toBe(ETAG);
  s3.put(OBJECT, "[]");

  now += 3_599_000;
  expect((await get(VERSION, ETAG)).status).toBe(304);
  now += 1_000;
  const regenerated = await get(VERSION, ETAG);
  expect(regenerated.status).toBe(200);
  expect(regenerated.headers.get("X-Nemar-Cache")).toBe("miss");
  expect(regenerated.headers.get("ETag")).not.toBe(ETAG);
  expect(await regenerated.text()).toBe("[]");
  expect(s3.log.map(({ path }) => path)).toEqual([OBJECT, OBJECT]);
});
