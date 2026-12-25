/**
 * The per-path answer cache's own pieces (ADR 0150, item 5; #2635), below the
 * route that `data-route-path-answer-cache.test.ts` drives: the key's
 * escaping, the put's stall bound when there is no `waitUntil`, and a lookup
 * that cannot build its key falling back to the scan.
 *
 * Real engines, as in `manifest-source.test.ts`: the S3 stand-in serves the
 * real nm000132 manifest, and the caches are the in-memory Cache API doubles
 * of `helpers/cache.ts`.
 *
 * CI TIER: unit-pure. One `Bun.serve` stand-in on loopback inside this
 * process.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { publicStorageRoot } from "../../shared/storage-location";
import type { ResolvedFile } from "../src/services/data-router";
import type { VersionManifest } from "../src/services/manifest";
import {
  MANIFEST_TRUST_WINDOW_MS,
  type ManifestCache,
  type ManifestSource,
  pathAnswerCacheKey,
  readManifest,
  rememberPathAnswer,
  resetManifestAnswerMemo,
  resolvePathRead,
} from "../src/services/manifest-source";
import { DrainingCache, StalledCache } from "./helpers/cache";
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

function source(cache: ManifestCache | null, extra: Partial<ManifestSource> = {}): ManifestSource {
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

const traffic = () => s3.log.map((r) => `${r.ifNoneMatch ? "INM " : ""}${r.status}`);

describe("pathAnswerCacheKey", () => {
  test("names that differ only in escapes, normalization or a trailing slash get distinct keys", () => {
    const etag = '"0123456789abcdef"';
    const paths = [
      "a%b",
      "a%2Fb",
      "a%252Fb",
      "a/b",
      "a/b/",
      "caf\u00e9.tsv", // NFC
      "cafe\u0301.tsv", // NFD
      "a b",
      "a+b",
    ];
    expect("caf\u00e9.tsv".normalize("NFC")).toBe("caf\u00e9.tsv");
    expect("cafe\u0301.tsv".normalize("NFC")).toBe("caf\u00e9.tsv");
    const keys = paths.map((p) => pathAnswerCacheKey(ORIGIN, ID, VERSION, etag, p));
    expect(new Set(keys).size).toBe(paths.length);
    for (const [i, key] of keys.entries()) {
      // The cache keys an entry by its request URL, so the URL parser must
      // leave the key as built: no decoding, no collapsing.
      expect(new Request(key).url).toBe(key);
      // A path's slashes stay inside its one component.
      expect(key.split("/").length).toBe(10);
      expect(decodeURIComponent(key.slice(key.lastIndexOf("/") + 1))).toBe(paths[i]);
    }
  });

  test("the version is the tag, and the ETag keeps its quotes", () => {
    expect(pathAnswerCacheKey(ORIGIN, ID, "1.1.1", '"abc"', "sub-01/a b.tsv")).toBe(
      "https://data.nemar.org/__nemar-internal/manifest-answer/v1/nm000132/v1.1.1/%22abc%22/sub-01%2Fa%20b.tsv",
    );
  });
});

describe("rememberPathAnswer without waitUntil", () => {
  const path = "participants.tsv";
  const lookup = resolvePathRead(path).lookup;
  if (!lookup) throw new Error("participants.tsv has a lookup");
  const answer: ResolvedFile = { kind: "file", path, file: FIXTURE.files[path] };
  const header = {
    dataset_id: ID,
    version: FIXTURE.version,
    doi: null,
    concept_doi: null,
    created: FIXTURE.created,
  };
  const key = pathAnswerCacheKey(ORIGIN, ID, VERSION, '"e"', path);

  test("a put that never settles is waited for at most the stall bound", async () => {
    const cache = new StalledCache();
    const started = performance.now();
    await rememberPathAnswer(source(cache, { cacheStallMs: 50 }), key, header, lookup, answer);
    const elapsed = performance.now() - started;
    expect(cache.puts).toBe(1);
    // It did wait (the put was attempted and given its bound) ...
    expect(elapsed).toBeGreaterThanOrEqual(45);
    // ... and no longer than the bound, with room for a loaded machine.
    expect(elapsed).toBeLessThan(1_000);
  });

  test("a put that completes is waited for, and stores the entry", async () => {
    const cache = new DrainingCache();
    await rememberPathAnswer(source(cache, { cacheStallMs: 50 }), key, header, lookup, answer);
    const stored = cache.store.get(key);
    expect(stored && JSON.parse(new TextDecoder().decode(stored.body))).toEqual({
      header,
      entry: FIXTURE.files[path],
    });
  });
});

describe("a lookup whose key cannot be built falls back to the scan", () => {
  // `encodeURIComponent` throws on a lone surrogate. No request URL can carry
  // one (the URL parser replaces it), so this is the "by construction" case:
  // the per-path layer must turn any throw into a miss, never a failed read.
  const raw = "sub-001/\ud800.json";

  test("cold, inside the window and after a 304: every read answers, and the copy is restamped", async () => {
    s3.put(OBJECT, FIXTURE_TEXT);
    const cache = new DrainingCache();
    const { lookup } = resolvePathRead(raw);
    expect(lookup?.path).toBe(raw);
    let now = MANIFEST_TRUST_WINDOW_MS * 10;
    const src = source(cache, { now: () => now });
    const read = async () => {
      const { makeQuery } = resolvePathRead(raw);
      const result = await readManifest(
        src,
        publicStorageRoot(ID),
        VERSION,
        makeQuery,
        undefined,
        lookup,
      );
      if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
      expect(result.query.finish(result.header)).toEqual({ kind: "not_found" });
      expect(result.pathAnswerKey).toBeNull();
      return result.source;
    };

    expect(await read()).toBe("rewrite");
    now += 1_000;
    expect(await read()).toBe("fresh");
    now += MANIFEST_TRUST_WINDOW_MS + 1_000;
    expect(await read()).toBe("revalidated");
    // The copy's body was scanned into the restamp, not dropped: the next
    // read is inside the new window and asks S3 nothing.
    s3.log.length = 0;
    now += 1_000;
    expect(await read()).toBe("fresh");
    expect(traffic()).toEqual([]);
    expect([...cache.store.keys()].filter((k) => k.includes("manifest-answer"))).toEqual([]);
  });
});
