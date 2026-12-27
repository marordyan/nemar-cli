/**
 * Path-index wiring in `readManifest` (ADR 0150, #1509, Card 2).
 *
 * Drives the real `readManifest`, real loopback S3 stand-in, real nm000132
 * manifest, and `DrainingCache`.
 *
 * CI TIER: unit-pure. Offline: no network, no live hosts.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { publicStorageRoot } from "../../shared/storage-location";
import type { VersionManifest } from "../src/services/manifest";
import {
  INDEX_BUILDING_TTL_SECONDS,
  INDEX_FAILED_TTL_SECONDS,
  isIndexBuildInFlight,
  manifestIndexBuildLeaseKey,
  manifestIndexBuildStateKey,
  manifestIndexHeaderKey,
  manifestIndexPrefix,
  manifestIndexShardKey,
  writeBuildState,
} from "../src/services/manifest-path-index";
import {
  MANIFEST_TRUST_WINDOW_MS,
  type ManifestCache,
  type ManifestSource,
  PATH_ANSWER_MIN_MANIFEST_BYTES,
  manifestCacheKey,
  readManifest,
  rememberManifestAnswer,
  resetManifestAnswerMemo,
  resolvePathRead,
} from "../src/services/manifest-source";
import { DrainingCache, keyFor } from "./helpers/cache";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const FIXTURE_TEXT = readFileSync(
  join(import.meta.dir, "fixtures/manifest-nm000132-v1.1.1.json"),
  "utf8",
);
const FIXTURE: VersionManifest = JSON.parse(FIXTURE_TEXT);
const ID = "nm000132";
const VERSION = "v1.1.1";
const OBJECT = `/${ID}/version/${VERSION}.json`;
const ORIGIN = "https://data.nemar.org";
const INDEX_MARKER = "/__nemar-internal/manifest-index/";

const FILE_A = "participants.tsv";
const FILE_B = "dataset_description.json";
const FILE_C = "README.md";
const FILE_D = "sub-001/eeg/sub-001_coordsystem.json";

let s3: S3ManifestStandin;

beforeAll(() => {
  s3 = startS3ManifestStandin();
});

afterAll(() => {
  s3.stop();
});

beforeEach(() => {
  s3.objects.clear();
  s3.log.length = 0;
  resetManifestAnswerMemo();
});

class ObservingCache extends DrainingCache {
  readonly matchedKeys: string[] = [];
  readonly putKeys: string[] = [];
  readonly events: string[] = [];
  onPutStart?: (key: string) => Promise<void> | void;

  override async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const key = keyFor(request);
    this.matchedKeys.push(key);
    this.events.push(`match:${key}`);
    return super.match(request);
  }

  override async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const key = keyFor(request);
    this.putKeys.push(key);
    this.events.push(`put-start:${key}`);
    await this.onPutStart?.(key);
    await super.put(request, response);
    this.events.push(`put-end:${key}`);
  }

  indexKeysStored(): string[] {
    return [...this.store.keys()].filter((k) => k.includes(INDEX_MARKER));
  }
}

function makeSource(
  cache: ManifestCache | null,
  extra: Partial<ManifestSource> = {},
): ManifestSource {
  return {
    s3: {
      bucket: "nemar",
      region: "us-east-2",
      accessKeyId: "AKIATEST",
      secretAccessKey: "secret",
      endpointUrl: s3.url,
    },
    cache,
    cacheOrigin: ORIGIN,
    ...extra,
  };
}

function etagOf(object = OBJECT): string {
  const stored = s3.objects.get(object);
  if (!stored) throw new Error(`missing S3 object ${object}`);
  return stored.etag;
}

function traffic(): string[] {
  return s3.log.map((r) => `${r.ifNoneMatch ? "INM " : ""}${r.status}`);
}

async function resolveOne(
  src: ManifestSource,
  path: string,
  opts: { datasetId?: string; version?: string; memoize?: boolean } = {},
) {
  const datasetId = opts.datasetId ?? ID;
  const version = opts.version ?? VERSION;
  const { makeQuery, lookup } = resolvePathRead(path);
  const read = await readManifest(
    src,
    publicStorageRoot(datasetId),
    version,
    makeQuery,
    `resolve:${path}`,
    lookup,
  );
  if (read.kind !== "ok") throw new Error(`expected ok, got ${read.kind}`);
  const answer = read.query.finish(read.header);
  if (opts.memoize !== false && read.memoKey !== null && read.etag !== null) {
    rememberManifestAnswer(read.memoKey, read.header, read.etag, answer);
  }
  return { read, answer };
}

function manifestOfExactly(bytes: number, datasetId: string): string {
  const entries = Object.entries(FIXTURE.files);
  const text = (n: number) =>
    JSON.stringify(
      {
        ...FIXTURE,
        dataset_id: datasetId,
        version: "1.0.0",
        files: Object.fromEntries(entries.slice(0, n)),
      },
      null,
      2,
    );
  let lo = 1;
  let hi = entries.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (new TextEncoder().encode(text(mid)).byteLength <= bytes) lo = mid;
    else hi = mid - 1;
  }
  const cut = text(lo);
  const padded = `${cut}\n${" ".repeat(bytes - new TextEncoder().encode(cut).byteLength - 1)}`;
  expect(new TextEncoder().encode(padded).byteLength).toBe(bytes);
  return padded;
}

function deferredGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("admission and 304 lifecycle", () => {
  test("rewrite never reads or builds the path index, and fresh >= 256 KiB builds it", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const src = makeSource(cache, { now: () => now });

    const first = await resolveOne(src, FILE_A);
    expect(first.read.source).toBe("rewrite");
    expect(first.read.buildScheduled).toBeUndefined();
    expect(first.read.indexTiming).toBeUndefined();
    expect(cache.indexKeysStored()).toEqual([]);

    now += 1_000;
    const second = await resolveOne(src, FILE_B);
    expect(second.read.source).toBe("fresh");
    expect(second.read.indexTiming?.outcome).toBe("none");
    expect(second.read.buildScheduled).toBe(true);
    const headerKey = manifestIndexHeaderKey(ORIGIN, ID, VERSION, etagOf());
    expect(cache.store.has(headerKey)).toBe(true);

    // Different isolate (memo cleared), new path -> answered from index.
    resetManifestAnswerMemo();
    now += 1_000;
    const third = await resolveOne(src, FILE_C);
    expect(third.read.source).toBe("index");
    expect(third.read.indexTiming?.outcome).toBe("hit");
    expect(third.answer).toEqual({ kind: "file", path: FILE_C, file: FIXTURE.files[FILE_C] });
  });

  test("manifest one byte under 256 KiB never reads or builds the index", async () => {
    const smallId = "nm000951";
    const smallObj = `/${smallId}/version/v1.0.0.json`;
    s3.put(smallObj, manifestOfExactly(PATH_ANSWER_MIN_MANIFEST_BYTES - 1, smallId));
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const src = makeSource(cache, { now: () => now });

    const cold = await resolveOne(src, FILE_A, { datasetId: smallId, version: "v1.0.0" });
    expect(cold.read.source).toBe("rewrite");

    now += 1_000;
    const fresh = await resolveOne(src, FILE_B, { datasetId: smallId, version: "v1.0.0" });
    expect(fresh.read.source).toBe("fresh");
    expect(fresh.read.indexTiming).toBeUndefined();
    expect(fresh.read.buildScheduled).toBeUndefined();

    now += MANIFEST_TRUST_WINDOW_MS + 1_000;
    const reval = await resolveOne(src, FILE_C, { datasetId: smallId, version: "v1.0.0" });
    expect(reval.read.source).toBe("revalidated");
    expect(reval.read.indexTiming).toBeUndefined();
    expect(reval.read.buildScheduled).toBeUndefined();

    expect(cache.matchedKeys.filter((k) => k.includes(INDEX_MARKER))).toEqual([]);
    expect(cache.putKeys.filter((k) => k.includes(INDEX_MARKER))).toEqual([]);
  });

  test("304 revalidated build awaits EdgeCopyWriter.settled before reading copy or putting shards", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const deferred: Promise<unknown>[] = [];
    const src = makeSource(cache, {
      now: () => now,
      waitUntil: (w) => {
        deferred.push(w);
      },
    });

    await resolveOne(src, FILE_A);
    await Promise.all(deferred);
    deferred.length = 0;

    // Gate the 304 restamp's edge-copy put so it stays in flight when readManifest returns.
    const edgeKey = manifestCacheKey(ORIGIN, ID, VERSION);
    const putGate = deferredGate();
    const putStarted = deferredGate();
    cache.onPutStart = async (key) => {
      if (key === edgeKey) {
        putStarted.release();
        await putGate.promise;
      }
    };
    cache.events.length = 0;

    now += MANIFEST_TRUST_WINDOW_MS + 1_000;
    const res = await resolveOne(src, FILE_B);
    expect(res.read.source).toBe("revalidated");
    expect(res.read.buildScheduled).toBe(true);
    await putStarted.promise;
    await Bun.sleep(10);

    // While the 304 restamp put is still pending, no index put may have started.
    expect(cache.putKeys.filter((k) => k.includes(INDEX_MARKER))).toEqual([]);

    putGate.release();
    await Promise.all(deferred);

    const edgePutEnd = cache.events.indexOf(`put-end:${edgeKey}`);
    const buildLeasePutStart = cache.events.indexOf(
      `put-start:${manifestIndexBuildLeaseKey(ORIGIN, ID, VERSION, etagOf())}`,
    );
    expect(edgePutEnd).toBeGreaterThanOrEqual(0);
    expect(buildLeasePutStart).toBeGreaterThan(edgePutEnd);
    expect(cache.store.has(manifestIndexHeaderKey(ORIGIN, ID, VERSION, etagOf()))).toBe(true);
  });

  test("304 index hit restamps the edge copy without scanning", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const src = makeSource(cache, { now: () => now });

    await resolveOne(src, FILE_A);
    now += 1_000;
    await resolveOne(src, FILE_B);

    // Past the trust window, fresh isolate, new path -> 304 + index hit + restamp.
    now += MANIFEST_TRUST_WINDOW_MS + 1_000;
    resetManifestAnswerMemo();
    s3.log.length = 0;
    const hit = await resolveOne(src, FILE_C);
    expect(hit.read.source).toBe("index");
    expect(traffic()).toEqual(["INM 304"]);

    // Inside the newly restamped window -> 0 S3 traffic.
    now += 1_000;
    resetManifestAnswerMemo();
    s3.log.length = 0;
    const next = await resolveOne(src, FILE_D);
    expect(next.read.source).toBe("index");
    expect(traffic()).toEqual([]);
  });
});

describe("backoff, concurrency, waitUntil, rewrite, kill switch, and slot reset", () => {
  test("inFlightBuilds prevents duplicate concurrent builds in one isolate", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const deferred: Promise<unknown>[] = [];
    const src = makeSource(cache, {
      now: () => now,
      waitUntil: (w) => {
        deferred.push(w);
      },
    });

    await resolveOne(src, FILE_A);
    await Promise.all(deferred);
    deferred.length = 0;

    const shardGate = deferredGate();
    const shardStarted = deferredGate();
    cache.onPutStart = async (key) => {
      if (key.includes("/shard-0.json")) {
        shardStarted.release();
        await shardGate.promise;
      }
    };

    now += 1_000;
    const first = await resolveOne(src, FILE_B);
    expect(first.read.buildScheduled).toBe(true);
    await shardStarted.promise;

    // Second concurrent request in the same isolate sees inFlightBuilds and does not schedule.
    const second = await resolveOne(src, FILE_C);
    expect(second.read.source).toBe("fresh");
    expect(second.read.buildScheduled).toBeUndefined();

    shardGate.release();
    await Promise.all(deferred);
    expect(
      cache.putKeys.filter((k) => k === manifestIndexHeaderKey(ORIGIN, ID, VERSION, etagOf())),
    ).toHaveLength(1);
  });

  test("build-lease.json suppresses builds until its TTL expires", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const src = makeSource(cache, { now: () => now });

    await resolveOne(src, FILE_A);
    const leaseKey = manifestIndexBuildLeaseKey(ORIGIN, ID, VERSION, etagOf());
    await writeBuildState(cache, leaseKey, "building");

    now += 1_000;
    const duringBuilding = await resolveOne(src, FILE_B);
    expect(duringBuilding.read.source).toBe("fresh");
    expect(duringBuilding.read.buildScheduled).toBeUndefined();

    // Past building's 60 s TTL, a new build proceeds.
    now += INDEX_BUILDING_TTL_SECONDS * 1_000 + 1_000;
    const afterBuilding = await resolveOne(src, FILE_C);
    expect(afterBuilding.read.source).toBe("revalidated");
    expect(afterBuilding.read.buildScheduled).toBe(true);
    expect(cache.store.has(manifestIndexHeaderKey(ORIGIN, ID, VERSION, etagOf()))).toBe(true);
  });

  test("evicted shard falls back as broken, respects 600 s backoff, then rebuilds and heals", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const src = makeSource(cache, { now: () => now });

    await resolveOne(src, FILE_A);
    now += 1_000;
    await resolveOne(src, FILE_B);

    // Evict every shard while keeping header.json and build-state.json ("built", 600 s).
    const prefix = manifestIndexPrefix(ORIGIN, ID, VERSION, etagOf());
    for (const k of [...cache.store.keys()]) {
      if (k.startsWith(`${prefix}/shard-`)) cache.store.delete(k);
    }

    resetManifestAnswerMemo();
    now += 1_000;
    const broken = await resolveOne(src, FILE_C);
    expect(broken.read.source).toBe("fresh");
    expect(broken.read.indexTiming?.outcome).toBe("broken");
    expect(broken.read.buildScheduled).toBeUndefined();
    expect(broken.answer).toEqual({ kind: "file", path: FILE_C, file: FIXTURE.files[FILE_C] });

    // Past the 600 s built cooldown: rebuilds and heals.
    resetManifestAnswerMemo();
    now += INDEX_FAILED_TTL_SECONDS * 1_000 + 1_000;
    const rebuilt = await resolveOne(src, FILE_D);
    expect(rebuilt.read.source).toBe("revalidated");
    expect(rebuilt.read.indexTiming?.outcome).toBe("broken");
    expect(rebuilt.read.buildScheduled).toBe(true);

    resetManifestAnswerMemo();
    now += 1_000;
    const healed = await resolveOne(src, FILE_D);
    expect(healed.read.source).toBe("index");
    expect(healed.answer).toEqual({ kind: "file", path: FILE_D, file: FIXTURE.files[FILE_D] });
  });

  test("waitUntil returns immediately while the build finishes asynchronously", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const deferred: Promise<unknown>[] = [];
    const src = makeSource(cache, {
      now: () => now,
      waitUntil: (w) => {
        deferred.push(w);
      },
    });

    await resolveOne(src, FILE_A);
    await Promise.all(deferred);
    deferred.length = 0;

    const shardGate = deferredGate();
    cache.onPutStart = async (key) => {
      if (key.includes("/shard-0.json")) await shardGate.promise;
    };

    now += 1_000;
    const res = await resolveOne(src, FILE_B);
    expect(res.read.source).toBe("fresh");
    expect(res.read.buildScheduled).toBe(true);
    const headerKey = manifestIndexHeaderKey(ORIGIN, ID, VERSION, etagOf());
    expect(cache.store.has(headerKey)).toBe(false);

    shardGate.release();
    await Promise.all(deferred);
    expect(cache.store.has(headerKey)).toBe(true);
  });

  test("S3 manifest rewrite past 60 s ignores the old ETag's index (I3)", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const src = makeSource(cache, { now: () => now });

    await resolveOne(src, FILE_A);
    now += 1_000;
    await resolveOne(src, FILE_B);
    const oldEtag = etagOf();

    const rewritten: VersionManifest = {
      ...FIXTURE,
      files: {
        ...FIXTURE.files,
        [FILE_C]: { ...FIXTURE.files[FILE_C], checksum: "sha256:rewritten-v2" },
      },
    };
    s3.put(OBJECT, JSON.stringify(rewritten, null, 2));
    expect(etagOf()).not.toBe(oldEtag);

    now += MANIFEST_TRUST_WINDOW_MS + 1_000;
    resetManifestAnswerMemo();
    cache.matchedKeys.length = 0;
    const after = await resolveOne(src, FILE_C);
    expect(after.read.source).toBe("rewrite");
    expect(after.answer).toEqual({ kind: "file", path: FILE_C, file: rewritten.files[FILE_C] });
    expect(cache.matchedKeys.filter((k) => k.includes(INDEX_MARKER))).toEqual([]);
  });

  test("disablePathIndex skips lookups and builds", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const src = makeSource(cache, { now: () => now, disablePathIndex: true });

    await resolveOne(src, FILE_A);
    now += 1_000;
    const fresh = await resolveOne(src, FILE_B);
    expect(fresh.read.source).toBe("fresh");
    expect(fresh.read.indexTiming).toBeUndefined();
    expect(fresh.read.buildScheduled).toBeUndefined();
    expect(cache.matchedKeys.filter((k) => k.includes(INDEX_MARKER))).toEqual([]);
    expect(cache.putKeys.filter((k) => k.includes(INDEX_MARKER))).toEqual([]);
  });

  test("resetManifestAnswerMemo clears the per-isolate 1-shard slot", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    cache.getNow = () => now;
    const src = makeSource(cache, { now: () => now });

    await resolveOne(src, FILE_A);
    now += 1_000;
    await resolveOne(src, FILE_B);

    // Populate the 1-shard slot with shard-0 by reading README.md (which is in shard-0).
    resetManifestAnswerMemo();
    const hit = await resolveOne(src, FILE_C);
    expect(hit.read.source).toBe("index");

    // Delete shard-0 from the cache; without a reset, another shard-0 path would hit the slot.
    const shard0 = manifestIndexShardKey(ORIGIN, ID, VERSION, etagOf(), 0);
    expect(cache.store.delete(shard0)).toBe(true);

    // After resetManifestAnswerMemo, the 1-shard slot must be empty so shard-0 misses as broken.
    resetManifestAnswerMemo();
    const afterReset = await resolveOne(src, FILE_B);
    expect(afterReset.read.source).toBe("fresh");
    expect(afterReset.read.indexTiming?.outcome).toBe("broken");
  });

  test("waitUntil reserves in-flight synchronously and never waits on the build-state marker read", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const base = new ObservingCache();
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    base.getNow = () => now;
    const deferred: Promise<unknown>[] = [];

    const markerGate = deferredGate();
    let markerMatches = 0;
    const stateKey = manifestIndexBuildStateKey(ORIGIN, ID, VERSION, etagOf());
    const cache: ManifestCache = {
      async match(req) {
        if (keyFor(req) === stateKey) {
          markerMatches++;
          await markerGate.promise;
        }
        return base.match(req);
      },
      put: (req, res) => base.put(req, res),
    };

    const src = makeSource(cache, {
      now: () => now,
      waitUntil: (w) => {
        deferred.push(w);
      },
    });

    await resolveOne(src, FILE_A);
    await Promise.all(deferred);
    deferred.length = 0;

    // Request 1 returns its scan answer immediately while build-state.json match is still gated.
    now += 1_000;
    const first = await resolveOne(src, FILE_B);
    expect(first.read.source).toBe("fresh");
    expect(first.read.buildScheduled).toBe(true);
    expect(isIndexBuildInFlight(ORIGIN, ID, VERSION, etagOf())).toBe(true);
    expect(deferred).toHaveLength(1);

    // Request 2 arrives while Request 1's marker read is still pending; it sees the synchronous
    // reservation and does not schedule a second build or start a second marker read.
    const second = await resolveOne(src, FILE_C);
    expect(second.read.source).toBe("fresh");
    expect(second.read.buildScheduled).toBeUndefined();
    expect(deferred).toHaveLength(1);
    expect(markerMatches).toBe(1);

    markerGate.release();
    await Promise.all(deferred);
    expect(isIndexBuildInFlight(ORIGIN, ID, VERSION, etagOf())).toBe(false);
    expect(base.store.has(manifestIndexHeaderKey(ORIGIN, ID, VERSION, etagOf()))).toBe(true);
    expect(
      base.putKeys.filter((k) => k === manifestIndexHeaderKey(ORIGIN, ID, VERSION, etagOf())),
    ).toHaveLength(1);
  });
});
