/**
 * Where the data plane reads a version manifest from: an edge-cached copy
 * when S3 confirms it is current, otherwise S3 itself (#1502).
 *
 * WHY A CACHE. nm000281's manifest is 42,849,468 bytes, and every file,
 * directory and HEAD request for that dataset needs it. Streaming it
 * (`manifest-scan.ts`) bounds the memory; it does not stop each request
 * pulling 43 MB from S3. So the raw body is kept in the Workers Cache API
 * and each use costs S3 a conditional GET that answers 304 with no body.
 *
 * WHY REVALIDATE, rather than trust a TTL forever. A version's manifest is
 * NOT immutable in practice: the S3 objects for nm000132's three versions
 * were all last written on 2026-05-27, months after those versions were
 * published, and nm000281's on 2026-08-31, because the pipeline regenerates
 * manifests (the missing-manifest heal, the central workflow re-running).
 * A cache that answered from a copy without asking would serve a rewritten
 * manifest stale, and the manifest is the capability list (ADR 0066): which
 * paths are readable at all. So the copy is stored with the S3 ETag it came
 * with, and every use OUTSIDE the trust window below sends `If-None-Match`;
 * only a 304 lets the copy answer. A rewrite gets a 200 with the new body,
 * which replaces the copy. A deleted object gets a 404 and the route answers
 * exactly as it did without a cache. The cache changes where the bytes come
 * from, never what the route decides.
 *
 * THE TRUST WINDOW (#1494 amendment, 2026-09-28 -- ADR 0072). Staging
 * measured this module's OWN conditional GET as most of a cache hit's cost
 * (120-460ms of a 200-600ms response) once the Worker itself was no longer
 * colocated with its backends: every read paid a cross-colo round trip to S3
 * to confirm what the last read already confirmed a moment earlier. An edge
 * copy validated within the last {@link MANIFEST_TRUST_WINDOW_MS} is now used
 * WITHOUT asking S3 again; the validation time is recorded as a header on the
 * stored copy itself (`X-Nemar-Manifest-Validated-At`), not in per-isolate
 * memory, so the window is a property of the CACHE ENTRY and applies across
 * every isolate sharing it in a data center, not just the one that first
 * validated it. Once the window has passed, the next read revalidates against
 * S3 exactly as before; a 304 there both answers the read and restamps the
 * copy's validated-at time (streamed through the same bounded-queue writer a
 * miss uses, never buffered whole), so the window is a rolling one, and a
 * genuine rewrite (a 200 instead of a 304) is still caught the moment the
 * window next expires -- at most {@link MANIFEST_TRUST_WINDOW_MS} after it
 * happens, never later. See `manifest-answer-memo.ts` for the second,
 * independent speedup layered on top: memoizing the ANSWER, so a warm isolate
 * does not even re-scan the (now-trusted) copy for a query it has already run.
 *
 * THE GATE STAYS IN FRONT, for both. Every caller runs `loadPublicGate` (the
 * visibility check) before it reads a manifest, so an entry, including one
 * for a manifest that needed the signed fallback, is only ever read on
 * behalf of a request that already passed the gate for that dataset. The key
 * is dataset- and version-scoped, never content-addressed (ADR 0066's rule
 * for the brokered files, for the same reason: a content-keyed entry would be
 * shared between datasets), and it lives under a path no public route
 * serves, so no request can read an entry directly.
 *
 * MEMORY ON A MISS. The body goes to the scanner and to `cache.put` at the
 * same time without being held whole: chunks for the cache pass through a
 * stream whose queue is capped at {@link CACHE_WRITE_MAX_LAG_BYTES}, and the
 * scan waits for the cache to drain below the cap. A cache write that stops
 * reading (a `put` that settles without consuming the body, or one that
 * stalls for {@link CACHE_STALL_MS}) is abandoned and the scan carries on
 * alone, so the cache can slow a request down but can never make it hold the
 * manifest. An entry is only committed after the scan has accepted the whole
 * document; a body that fails to scan, or that breaks off mid-read, is never
 * stored. In a Worker the tail of the write goes to `waitUntil`, so the cache
 * never delays an answer that is already known.
 *
 * THE PER-PATH ANSWER CACHE (ADR 0150, item 5). The memo above is per
 * isolate; a file requested again in the same data center, from another
 * isolate, still paid a full scan. So a file answer a scan produced is also
 * stored in the Cache API, one entry per path, under
 * {@link pathAnswerCacheKey}: dataset, version tag, the manifest's S3 ETag and
 * the path `ResolvePathQuery` normalized. It is read at exactly the two points
 * the memo is (inside the trust window, or after a 304), so only with an ETag
 * that was just vouched for, and never on a read whose body came from S3. It
 * holds only `{ header, entry }` for a `file` answer, so directories, absent
 * and invalid paths always scan, and anything it cannot read back falls
 * through to the scan, never to a 404. Only manifests whose scan read at
 * least {@link PATH_ANSWER_MIN_MANIFEST_BYTES} get entries; an isolate that
 * scanned a smaller one remembers that in the memo and skips the layer for
 * that ETag without a `match`. A read without a lookup key (the tombstone
 * walk, `metadata.json`, `manifest.json`) never touches this layer.
 */

import { toVersionTag } from "../../../shared/contract/version.js";
import { type StorageRoot, storageRootDatasetId } from "../../../shared/storage-location.js";
import type { ResolvedFile } from "./data-router";
import type { ManifestFile } from "./manifest";
import { ManifestAnswerMemo } from "./manifest-answer-memo";
import {
  type PathIndexOutcome,
  type PathIndexTiming,
  isPlainObject,
  lookupIndexedFile,
  resetManifestPathIndexState,
  startManifestPathIndexBuild,
  writesBackAsItself,
} from "./manifest-path-index";
import { type ManifestQuery, ResolvePathQuery } from "./manifest-queries";
import { type ManifestHeader, type ScanResult, scanManifestStream } from "./manifest-scan";
import {
  type ManifestObjectFetch,
  type ManifestUnavailable,
  type PresignedUrlOptions,
  fetchManifestObject,
} from "./s3";

/** The two Cache API methods this uses; `caches.default` in a Worker. */
export type ManifestCache = Pick<Cache, "match" | "put">;

export interface ManifestSource {
  s3: PresignedUrlOptions;
  /** The edge cache, or null where there is none (`bun test`, a preview). */
  cache: ManifestCache | null;
  /** Origin of the request being served; the cache key is built on it. */
  cacheOrigin: string;
  /** Override of {@link CACHE_STALL_MS}, for the stalled-cache test. */
  cacheStallMs?: number;
  /**
   * `executionCtx.waitUntil` in a Worker. With it, finishing the cache write
   * is handed to the runtime and never delays the answer; without it (the
   * unit suites), the answer waits for the write, at most the stall bound.
   */
  waitUntil?: (work: Promise<unknown>) => void;
  /**
   * The clock the trust window is measured against. Defaults to `Date.now`;
   * tests override it to move a cached copy in and out of the window without
   * a real sleep, the same pattern `test/helpers/cache.ts`'s `getNow` uses.
   */
  now?: () => number;
  /** Disable the ETag-keyed path index (emergency kill switch). */
  disablePathIndex?: boolean;
}

/**
 * How a read's answer was obtained, for `Server-Timing` (#1494 amendment):
 * `"memo"` skipped both S3 and the scan (the per-isolate answer memo already
 * held this exact query); `"fresh"` skipped S3 (the copy was within the trust
 * window) but still scanned; `"revalidated"` asked S3 and got a 304;
 * `"rewrite"` asked S3 (or had no usable copy at all) and got a fresh 200;
 * `"answer"` skipped the scan because the per-path answer cache (ADR 0150,
 * item 5) held this file's entry under the ETag just vouched for (inside the
 * window, or after a 304); `"index"` skipped it because the path index (ADR
 * 0150, #1509) held the entry under that same ETag.
 */
export type ManifestReadSource = "memo" | "index" | "answer" | "fresh" | "revalidated" | "rewrite";

/**
 * `ok` carries the query that ran rather than its answer: the caller calls
 * `finish` itself, outside whatever it wraps this in, so an exception from
 * answering (the `TypeError` a `null` entry has always produced) keeps its
 * old meaning instead of being mistaken for a failed read. This still holds
 * for a `"memo"` source too -- `query` there is a trivial wrapper whose
 * `finish` only returns a value that a real `finish()` call already produced
 * successfully once before, so it cannot newly throw, but the caller's
 * calling convention (finish outside this module's own try/catch) stays the
 * same regardless of which source answered.
 *
 * `etag` is the manifest object's CURRENT S3 ETag -- the one the edge copy
 * either just confirmed with a 304, just stored fresh from a 200, or (on a
 * `"memo"` source) was keyed under when this exact answer was first
 * memoized -- so a caller that wants to key its own cache off "this exact
 * manifest" (#1522's manifest.json response cache) never has to fetch the
 * object a second time to learn it. `null` only when S3 answered without
 * one, which `settle` cannot recover from; a caller that needs the etag
 * treats `null` as "do not cache this answer" rather than a fault.
 *
 * `memoKey` is set on every NON-memo source that has a usable ETag: the
 * caller stores the finished answer under it (`rememberManifestAnswer`),
 * again outside this module, for the same reason `finish()` is called
 * outside it. `null` when the answer already came from the memo (nothing
 * further to store) or no ETag was available to key it safely by.
 *
 * The `ok` variant is a discriminated union on `source` so the two
 * paragraphs above are enforced by the type, not just documented by it:
 * `source: "memo"` forces `etag: string` (non-null) and `memoKey: null`;
 * every other source allows `etag: string | null` and `memoKey: string | null`.
 * A construction site that gets this wrong fails to compile rather than
 * relying on a reader having noticed the comment.
 *
 * A caller that needs the non-null `etag` must narrow on `source === "memo"`
 * specifically: narrowing on `kind === "ok"` alone only picks the `ok`
 * variant as a whole, which is still the union of both branches above, so
 * `etag` stays widened back to `string | null` there.
 *
 * `"answer"` (the per-path answer cache) carries a non-null `etag` too, and a
 * `memoKey`: its answer is memoized like a scan's, so the next request for it
 * on this isolate is a memo hit (ADR 0150, item 3).
 *
 * `pathAnswerKey` is set only on a scan's read (`fresh`, `revalidated`,
 * `rewrite`) that had a lookup key and a usable ETag, and whose scan read at
 * least {@link PATH_ANSWER_MIN_MANIFEST_BYTES}: the caller hands it to
 * {@link rememberPathAnswer} after `finish()`, which stores the answer only if
 * it is a file. Never set on a `memo` or `answer` read, so an entry is only
 * ever written from a scan's own answer.
 */
export type ManifestRead<T> =
  | {
      kind: "ok";
      header: ManifestHeader;
      query: ManifestQuery<T>;
      source: "memo";
      etag: string;
      memoKey: null;
      pathAnswerKey: null;
      indexTiming?: undefined;
      buildScheduled?: undefined;
    }
  | {
      kind: "ok";
      header: ManifestHeader;
      query: ManifestQuery<T>;
      source: "index";
      etag: string;
      memoKey: string | null;
      pathAnswerKey: null;
      indexTiming: PathIndexTiming;
      buildScheduled?: undefined;
    }
  | {
      kind: "ok";
      header: ManifestHeader;
      query: ManifestQuery<T>;
      source: "answer";
      etag: string;
      memoKey: string | null;
      pathAnswerKey: null;
      indexTiming?: PathIndexTiming;
      buildScheduled?: undefined;
    }
  | {
      kind: "ok";
      header: ManifestHeader;
      query: ManifestQuery<T>;
      source: "fresh" | "revalidated" | "rewrite";
      etag: string | null;
      memoKey: string | null;
      pathAnswerKey: string | null;
      indexTiming?: PathIndexTiming;
      buildScheduled?: boolean;
    }
  /** S3 reported the manifest missing (404). */
  | { kind: "absent" }
  | ManifestUnavailable
  | { kind: "malformed"; message: string }
  | { kind: "no_files" };

/**
 * How far the cache write may fall behind the scan before the scan waits for
 * it. This, not the manifest, is the most a miss holds for the cache.
 */
export const CACHE_WRITE_MAX_LAG_BYTES = 4 * 1024 * 1024;

/**
 * How long the scan waits for a cache write that has stopped draining before
 * abandoning it. Far above a healthy write's pace; it exists so a wedged
 * `put` costs one delay and an uncached answer, never a hung request.
 */
export const CACHE_STALL_MS = 5000;

/**
 * Lifetime of an edge copy's stored `Cache-Control: max-age`. Long, because a
 * stale copy can never answer: it is revalidated against S3 outside the
 * {@link MANIFEST_TRUST_WINDOW_MS trust window} below, and even inside that
 * window it was confirmed against S3 within the last 60 seconds. The TTL
 * only bounds how long an unused copy occupies the cache; it is not, on its
 * own, how long a copy answers without S3 being asked.
 */
export const MANIFEST_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * The synthetic key an edge copy lives under. The path is not one the data
 * routes serve (`__nemar-internal` fails the dataset-id check with a 404),
 * and `v1` names the entry format so a change to it can move to new keys.
 */
export function manifestCacheKey(origin: string, datasetId: string, version: string): string {
  const tag = toVersionTag(version);
  return `${origin}/__nemar-internal/manifest-cache/v1/${encodeURIComponent(datasetId)}/${encodeURIComponent(tag)}.json`;
}

/**
 * The key one per-path answer lives under (ADR 0150, item 5, I2, I13, I15):
 * the dataset, the resolved version tag (never `latest`), the manifest's S3
 * ETag with its quotes, and the path `ResolvePathQuery` normalized, each
 * `encodeURIComponent`-escaped, so a path's slashes stay inside its own
 * component and no component can be a dot segment the URL parser would
 * collapse (`normalizeBidsPath` refuses `.` and `..`, and the ETag is quoted).
 * `v1` names the entry format, `{ header, entry }`.
 */
export function pathAnswerCacheKey(
  origin: string,
  datasetId: string,
  version: string,
  etag: string,
  path: string,
): string {
  const parts = [datasetId, toVersionTag(version), etag, path].map(encodeURIComponent);
  return `${origin}/__nemar-internal/manifest-answer/v1/${parts.join("/")}`;
}

/**
 * The floor under which a manifest's file answers get no per-path entries:
 * 256 KiB, counted from the bytes the scan read, because the edge copy is
 * stored with a chunked body and no `Content-Length` (the owner's answer of
 * 2026-12-02; ADR 0150, item 4's floor). Below it a scan costs little more
 * than reading an entry back.
 */
export const PATH_ANSWER_MIN_MANIFEST_BYTES = 256 * 1024;

/**
 * The memo descriptor under which an isolate records that the manifest behind
 * an ETag is under {@link PATH_ANSWER_MIN_MANIFEST_BYTES}. No caller asks it:
 * theirs are `resolve:`, `contains:` and fixed words (`digest`, `count`,
 * `entries:<n>`).
 */
const UNDER_FLOOR_DESCRIPTOR = "path-answer:under-floor";

/**
 * What the per-path answer cache needs from a read that asks for one path
 * (ADR 0150, items 2 and 5): the path the query normalized, the answer a scan
 * builds for a file found there, and the entry of a scan's answer when that
 * answer is a file. Built by {@link resolvePathRead}.
 */
export interface PathAnswerLookup<T> {
  /** The normalized path: never null (invalid) or empty (the root). */
  readonly path: string;
  /** The answer a scan returns for a file at `path` with this entry. */
  answerFor(entry: Record<string, unknown>): T;
  /** The entry of a `file` answer; `undefined` for any other answer. */
  fileEntryOf(answer: T): unknown;
}

/**
 * The query factory and the lookup for a `ResolvePathQuery` read. The lookup
 * key is the path this very query normalized, handed over rather than
 * computed again (ADR 0150, I12); the factory's first query is that one, and
 * a retry from S3 after a damaged copy gets a fresh one. A null path (an
 * invalid one) or an empty one (the root) has no lookup, so the read skips
 * the per-path cache and behaves as it did before it.
 */
export function resolvePathRead(rawPath: string): {
  makeQuery: () => ResolvePathQuery;
  lookup: PathAnswerLookup<ResolvedFile> | undefined;
} {
  let first: ResolvePathQuery | null = new ResolvePathQuery(rawPath);
  const path = first.normalizedPath;
  const makeQuery = (): ResolvePathQuery => {
    const query = first ?? new ResolvePathQuery(rawPath);
    first = null;
    return query;
  };
  if (path === null || path === "") return { makeQuery, lookup: undefined };
  return {
    makeQuery,
    lookup: {
      path,
      // The literal `ResolvePathQuery.finish` returns for a file: same kind,
      // same path, the entry exactly as stored (I10).
      answerFor: (entry) => ({ kind: "file", path, file: entry as unknown as ManifestFile }),
      fileEntryOf: (answer) => (answer.kind === "file" ? answer.file : undefined),
    },
  };
}

/**
 * How long an edge copy is trusted without asking S3 again (#1494 amendment,
 * ADR 0072). 60 seconds: manifests are rewritten in place but rarely (a
 * publish, a heal run, not continuously), and every client-facing response
 * this route already serves is trusted for at least as long without
 * revalidation -- `public, max-age=60` on the JSON directory listing,
 * `manifest.json` and the tombstone 404, `max-age=300` on a brokered
 * git-tracked file. This window is therefore never the largest source of
 * staleness a client already accepts; it only removes a REDUNDANT S3 round
 * trip the client cannot observe either way. A rewrite still takes effect
 * within this many seconds of the window's start, never later (see
 * `manifest-source.test.ts`, "a rewrite is visible within the trust window").
 */
export const MANIFEST_TRUST_WINDOW_MS = 60_000;

/**
 * Marker on a STORED edge copy only, recording when it was last confirmed
 * fresh against S3 (a first store, or a later 304). Never read by anything
 * outside this module: unlike the git-file cache (`git-file-cache.ts`), the
 * manifest's own bytes never reach a client directly, so there is no
 * client-facing header to protect here.
 */
const VALIDATED_AT_HEADER = "X-Nemar-Manifest-Validated-At";

/**
 * The per-isolate memo of a query's finished answer (`manifest-answer-memo.ts`).
 * Module-level so it survives across requests in a warm isolate, the same
 * lifetime `announced` above already has.
 */
const manifestAnswerMemo = new ManifestAnswerMemo();

/**
 * The composite key a memoized answer lives under: the manifest's own content
 * identity (dataset, version, ETag) plus the caller's own description of
 * which question was asked of it, joined by `\u0000`.
 *
 * Each component is `encodeURIComponent`-escaped first (the same defense
 * `manifestCacheKey` already uses for its own synthetic key), so the raw
 * `\u0000` separator can only ever appear as a separator, never inside a
 * component -- `encodeURIComponent` always emits `%00` for a literal NUL,
 * never the byte itself. This is load-bearing, not decorative: `queryDescriptor`
 * is built from a raw, URL-decoded BIDS path (`resolve:${rawPath}`,
 * `contains:${tombstonePath}`), so a request naming a path with an embedded
 * NUL controls part of this key directly. Without escaping, a NUL inside one
 * component can shift where the join "appears" to fall, making two DIFFERENT
 * tuples produce the IDENTICAL key -- for example
 * `("a\0b", "c", "d", "e")` and `("a", "b\0c", "d", "e")` both joined to the
 * literal 9-character string `a\0b\0c\0d\0e` under a plain join. Escaping
 * first makes that impossible by construction rather than relying on an
 * assumption that no component ever contains the separator.
 */
export function manifestAnswerKey(
  datasetId: string,
  version: string,
  etag: string,
  queryDescriptor: string,
): string {
  return [datasetId, version, etag, queryDescriptor].map(encodeURIComponent).join("\u0000");
}

/** What the memo stores per key: the answer, the header it was read with (a
 *  memo hit skips the scan entirely, so there is no fresh header to pair the
 *  answer with otherwise), and the ETag it was keyed under (so a `"memo"`
 *  source can still carry `ManifestRead.ok.etag`, same as every other
 *  source -- #1522's manifest.json response cache needs it regardless of
 *  which tier answered). */
interface MemoizedAnswer<T> {
  header: ManifestHeader;
  etag: string;
  value: T;
}

/**
 * Recall a previously finished answer, if this isolate's memo still has it.
 * `readManifest` calls this internally to decide whether a read can skip the
 * scan entirely; not exported, because a caller only ever needs
 * `rememberManifestAnswer` (the read side is already reflected in
 * `ManifestRead.source === "memo"`).
 */
function recallManifestAnswer<T>(memoKey: string): MemoizedAnswer<T> | undefined {
  return manifestAnswerMemo.get<MemoizedAnswer<T>>(memoKey);
}

/**
 * Remember a finished answer under `memoKey` (from a successful
 * `ManifestRead.ok`). Called by the caller AFTER `query.finish(header)`
 * succeeds, never from inside this module -- the same rule that keeps
 * `finish()` itself outside `readManifest`'s own error handling applies here:
 * a memo write is not this module's business to attempt before the caller has
 * proven the answer is real.
 */
export function rememberManifestAnswer<T>(
  memoKey: string,
  header: ManifestHeader,
  etag: string,
  value: T,
): void {
  manifestAnswerMemo.set(memoKey, { header, etag, value });
}

/** Forget every memoized answer and per-isolate path-index state, for test resets. */
export function resetManifestAnswerMemo(): void {
  manifestAnswerMemo.clear();
  resetManifestPathIndexState();
}

/** Introspection for tests: how many answers are memoized, and how many
 *  bytes they are estimated to cost. */
export function manifestAnswerMemoStats(): { entries: number; bytes: number } {
  return { entries: manifestAnswerMemo.size, bytes: manifestAnswerMemo.byteSize };
}

/** A `ManifestQuery` whose `finish` only returns an already-computed value.
 *  Used for a memo hit, where nothing was scanned and there is no real query
 *  to hand back -- see the `ManifestRead.ok` doc comment for why this keeps
 *  the same "the caller calls finish()" shape as every other source. */
function memoizedQuery<T>(value: T): ManifestQuery<T> {
  return {
    reset() {},
    key() {
      return false;
    },
    value() {},
    finish() {
      return value;
    },
  };
}

/** Where one read's per-path layer lives: present only with a cache and a lookup. */
interface PathLayer<T> {
  cache: ManifestCache;
  origin: string;
  datasetId: string;
  version: string;
  lookup: PathAnswerLookup<T>;
}

/** Bytes a scan read, counted from the chunks fed to `scanManifestStream`. */
interface ByteCounter {
  bytes: number;
}

function underFloorKey<T>(layer: PathLayer<T>, etag: string): string {
  return manifestAnswerKey(layer.datasetId, layer.version, etag, UNDER_FLOOR_DESCRIPTOR);
}

/**
 * The tap a scan is given: `write` (the edge-copy writer, when there is one),
 * plus a byte count when the per-path layer needs one. With no counter it is
 * `write` itself, so a read without a lookup key scans exactly as before.
 */
function countingTap(
  counter: ByteCounter | null,
  write?: (chunk: Uint8Array) => Promise<void>,
): ((chunk: Uint8Array) => void | Promise<void>) | undefined {
  if (counter === null) return write;
  return (chunk) => {
    counter.bytes += chunk.byteLength;
    return write?.(chunk);
  };
}

/**
 * What a scan that returned `ok` means for the per-path layer: the key a
 * `file` answer may be stored under when the scan read at least the floor;
 * otherwise `null`, and this isolate remembers that the manifest under this
 * ETag is below the floor, so its later reads skip the layer without a
 * `match` (ADR 0150, item 4's floor). The same ETag names the same bytes, so
 * one scan's count holds for every later read under it.
 */
function pathAnswerKeyAfterScan<T>(
  layer: PathLayer<T> | null,
  etag: string | null,
  counter: ByteCounter | null,
): string | null {
  // An empty ETag keys nothing, as it keys no memo entry.
  if (layer === null || !etag || counter === null) return null;
  try {
    if (counter.bytes < PATH_ANSWER_MIN_MANIFEST_BYTES) {
      manifestAnswerMemo.set(underFloorKey(layer, etag), true);
      return null;
    }
    return pathAnswerCacheKey(
      layer.origin,
      layer.datasetId,
      layer.version,
      etag,
      layer.lookup.path,
    );
  } catch (err) {
    // A key that cannot be built (`encodeURIComponent` throws on a lone
    // surrogate) only means this answer is not stored: the scan has already
    // answered, and that answer stands.
    console.warn(
      `[manifest-answer] no key for this path; not storing dataset=${layer.datasetId} version=${layer.version}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

async function answerFromPathIndex<T>(
  source: ManifestSource,
  layer: PathLayer<T>,
  etag: string,
  memoKey: string | null,
): Promise<{ hit: ManifestRead<T> | null; timing?: PathIndexTiming }> {
  if (source.disablePathIndex) return { hit: null };
  if (manifestAnswerMemo.get(underFloorKey(layer, etag)) !== undefined) return { hit: null };
  const result = await lookupIndexedFile({
    cache: layer.cache,
    origin: layer.origin,
    datasetId: layer.datasetId,
    version: layer.version,
    etag,
    path: layer.lookup.path,
    memo: manifestAnswerMemo,
  });
  if (result.outcome !== "hit") return { hit: null, timing: result.timing };
  try {
    return {
      hit: {
        kind: "ok",
        header: result.header,
        query: memoizedQuery(layer.lookup.answerFor(result.entry)),
        source: "index",
        etag,
        memoKey,
        pathAnswerKey: null,
        indexTiming: result.timing,
      },
      timing: result.timing,
    };
  } catch (err) {
    console.warn(
      `[manifest-index] failed to build answer; falling back dataset=${layer.datasetId} version=${layer.version}:`,
      err instanceof Error ? err.message : String(err),
    );
    return { hit: null, timing: { ...result.timing, outcome: "broken" } };
  }
}

async function maybeSchedulePathIndexBuild<T>(
  source: ManifestSource,
  layer: PathLayer<T> | null,
  edgeCopyKey: string,
  etag: string,
  counter: ByteCounter | null,
  indexOutcome: PathIndexOutcome | undefined,
  afterEdgeCopyPut?: Promise<void>,
): Promise<boolean> {
  if (source.disablePathIndex || layer === null || counter === null) return false;
  if (counter.bytes < PATH_ANSWER_MIN_MANIFEST_BYTES) return false;
  if (indexOutcome !== "none" && indexOutcome !== "broken") return false;

  const work = startManifestPathIndexBuild({
    cache: layer.cache,
    origin: layer.origin,
    datasetId: layer.datasetId,
    version: layer.version,
    etag,
    readEdgeCopy: async () => {
      const copy = await matchEdgeCopy(layer.cache, edgeCopyKey);
      return copy ? { etag: copy.etag, body: copy.body } : null;
    },
    afterEdgeCopyPut,
    memo: manifestAnswerMemo,
  });
  if (work === null) return false;
  if (source.waitUntil) {
    source.waitUntil(work);
    return true;
  }
  return (await work) !== "skipped";
}

/**
 * Answer from the per-path cache, or `null` to scan. Called only with an ETag
 * `readManifest` has just vouched for, after the memo missed (ADR 0150,
 * items 2 and 3). The answer is the one a scan of the same bytes builds, so
 * it reaches the same delivery code (I9, I10), and it carries `memoKey` so
 * the caller memoizes it like a scan's.
 */
async function answerFromPathCache<T>(
  layer: PathLayer<T>,
  etag: string,
  memoKey: string | null,
  indexTiming?: PathIndexTiming,
): Promise<ManifestRead<T> | null> {
  // Every step is inside the try, so a throw anywhere (a key that cannot be
  // built, an answer that cannot be rebuilt) is a miss by construction: the
  // caller still holds the copy's body, unread, and scans it, which also
  // feeds the edge-copy writer after a 304 (ADR 0150, I5 and I11).
  try {
    if (manifestAnswerMemo.get(underFloorKey(layer, etag)) !== undefined) return null;
    const key = pathAnswerCacheKey(
      layer.origin,
      layer.datasetId,
      layer.version,
      etag,
      layer.lookup.path,
    );
    const stored = await matchPathAnswer(layer.cache, key);
    if (stored === null) return null;
    return {
      kind: "ok",
      header: stored.header,
      query: memoizedQuery(layer.lookup.answerFor(stored.entry)),
      source: "answer",
      etag,
      memoKey,
      pathAnswerKey: null,
      ...(indexTiming ? { indexTiming } : {}),
    };
  } catch (err) {
    console.warn(
      `[manifest-answer] lookup failed; scanning instead dataset=${layer.datasetId} version=${layer.version}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/**
 * A stored per-path answer, or `null` for a miss: no entry, a `match` that
 * threw, a body that does not read or parse, or one without an object
 * `header` and `entry` (ADR 0150, I5, I11). A miss scans; it never answers a
 * 404, and the scan's file answer then replaces the entry.
 */
async function matchPathAnswer(
  cache: ManifestCache,
  key: string,
): Promise<{ header: ManifestHeader; entry: Record<string, unknown> } | null> {
  let hit: Response | undefined;
  try {
    hit = await cache.match(new Request(key, { method: "GET" }));
  } catch (err) {
    console.error(
      `[manifest-answer] match failed key=${key}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
  if (!hit) return null;
  if (!hit.ok) {
    await hit.body?.cancel().catch(() => {});
    return null;
  }
  let stored: unknown;
  try {
    stored = JSON.parse(await hit.text());
  } catch {
    console.warn(`[manifest-answer] stored entry did not parse; scanning instead key=${key}`);
    return null;
  }
  if (
    !isPlainObject(stored) ||
    !Object.hasOwn(stored, "header") ||
    !Object.hasOwn(stored, "entry")
  ) {
    console.warn(
      `[manifest-answer] stored entry lacks header or entry; scanning instead key=${key}`,
    );
    return null;
  }
  const { header, entry } = stored;
  if (!isPlainObject(header) || !isPlainObject(entry)) {
    console.warn(`[manifest-answer] stored entry is not two objects; scanning instead key=${key}`);
    return null;
  }
  return { header: header as unknown as ManifestHeader, entry };
}

/**
 * Store a scan's file answer under `key` (a `pathAnswerKey` from a
 * `ManifestRead.ok`), for every isolate in this data center (ADR 0150,
 * item 5). Called by the caller AFTER `finish()` produced the answer, the
 * same rule as {@link rememberManifestAnswer}. Stores nothing for any answer
 * that is not a file, for an entry or header `JSON.stringify` would not write
 * back as itself, or for an entry that is not an object. Never throws and
 * never changes the answer: with `waitUntil` the put runs after the response;
 * without it the caller waits at most the stall bound.
 */
export async function rememberPathAnswer<T>(
  source: ManifestSource,
  key: string,
  header: ManifestHeader,
  lookup: PathAnswerLookup<T>,
  answer: T,
): Promise<void> {
  const cache = source.cache;
  if (!cache) return;
  let body: string;
  try {
    const entry = lookup.fileEntryOf(answer);
    if (!isPlainObject(entry) || !writesBackAsItself(entry) || !writesBackAsItself(header)) return;
    body = JSON.stringify({ header, entry });
  } catch (err) {
    // Only a pathological entry (nesting deep enough to overflow the stack)
    // gets here; it is simply not stored.
    console.warn(
      `[manifest-answer] entry not stored key=${key}:`,
      err instanceof Error ? err.message : String(err),
    );
    return;
  }
  const put = (async () => {
    try {
      await cache.put(
        new Request(key, { method: "GET" }),
        new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `max-age=${MANIFEST_CACHE_TTL_SECONDS}`,
          },
        }),
      );
    } catch (err) {
      console.error(
        `[manifest-answer] put FAILED: cache fault key=${key}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
  if (source.waitUntil) {
    source.waitUntil(put);
    return;
  }
  // `put` never rejects; a stalled one is left to settle on its own.
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, source.cacheStallMs ?? CACHE_STALL_MS);
    put.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

let warnedIgnoredCondition = false;

/**
 * Which cache outcomes this isolate has already announced. Each is logged the
 * FIRST time it happens in an isolate, which is enough for `wrangler tail` to
 * prove the edge copy works under real workerd (a miss stores, the next use
 * answers on a 304) without a log line on every data-plane request.
 */
const announced = new Set<"stored" | "answered">();

function announceOnce(what: "stored" | "answered", message: string): void {
  if (announced.has(what)) return;
  announced.add(what);
  console.log(message);
}

/** Forget what has been announced, so a test can watch the first time again. */
export function resetEdgeCopyNotices(): void {
  announced.clear();
}

/**
 * Read one manifest and answer one query from it. `makeQuery` is a factory
 * because a scan of a damaged edge copy is retried from S3 with a fresh query.
 * Transport failures (an S3 5xx, a body that breaks off) throw, as
 * `getManifest` did; the caller logs them.
 *
 * `queryDescriptor`, when given, opts this read into the per-isolate answer
 * memo (`manifest-answer-memo.ts`): a short, caller-chosen string identifying
 * WHICH question this is (a path, a fixed word for a whole-manifest digest),
 * combined here with the manifest's own dataset/version/ETag into a key safe
 * to memoize by. Omitted, this read still gets the trust window below, just
 * never the memo (`manifest-source.test.ts`'s existing suite omits it
 * throughout, deliberately unaffected by this parameter's addition).
 *
 * `lookup`, when given (only by the route's `ResolvePathQuery` reads, through
 * {@link resolvePathRead}), opts this read into the per-path answer cache
 * (see the module comment): consulted after the memo and the path index, at the
 * same two points,
 * and written by the caller through {@link rememberPathAnswer}. Omitted, the
 * read neither reads nor counts anything for it.
 */
export async function readManifest<T>(
  source: ManifestSource,
  root: StorageRoot,
  version: string,
  makeQuery: () => ManifestQuery<T>,
  queryDescriptor?: string,
  lookup?: PathAnswerLookup<T>,
): Promise<ManifestRead<T>> {
  const datasetId = storageRootDatasetId(root);
  const key = manifestCacheKey(source.cacheOrigin, datasetId, version);
  const cached = source.cache ? await matchEdgeCopy(source.cache, key) : null;
  const now = source.now ? source.now() : Date.now();
  const pathLayer: PathLayer<T> | null =
    source.cache && lookup
      ? { cache: source.cache, origin: source.cacheOrigin, datasetId, version, lookup }
      : null;

  if (cached !== null) {
    // The memo is checked ONLY once `cached.etag` is known to be current --
    // either because the window below still trusts it, or because a 304
    // just confirmed it. Checking it any earlier would key a lookup on an
    // etag the cache merely REMEMBERS, not one anything has confirmed is
    // still on S3, which would let a stale memo entry outlive the very
    // revalidation meant to catch a rewrite (caught by
    // "a manifest rewrite is not served from the old memo entry").
    const memoKeyFor = (etag: string): string | null =>
      queryDescriptor !== undefined
        ? manifestAnswerKey(datasetId, version, etag, queryDescriptor)
        : null;

    const withinWindow =
      cached.validatedAtMs !== null && now - cached.validatedAtMs < MANIFEST_TRUST_WINDOW_MS;
    if (withinWindow) {
      const memoKey = memoKeyFor(cached.etag);
      const memoized = memoKey ? recallManifestAnswer<T>(memoKey) : undefined;
      if (memoized !== undefined) {
        await cached.body.cancel().catch(() => {});
        return {
          kind: "ok",
          header: memoized.header,
          query: memoizedQuery(memoized.value),
          etag: memoized.etag,
          source: "memo",
          memoKey: null,
          pathAnswerKey: null,
        };
      }

      const indexed = pathLayer
        ? await answerFromPathIndex(source, pathLayer, cached.etag, memoKey)
        : { hit: null };
      if (indexed.hit !== null) {
        await cached.body.cancel().catch(() => {});
        return indexed.hit;
      }

      // The ETag is vouched for by the window, so the per-path cache may
      // answer next (ADR 0150, items 2 and 3); the copy is not needed then.
      const answered = pathLayer
        ? await answerFromPathCache(pathLayer, cached.etag, memoKey, indexed.timing)
        : null;
      if (answered !== null) {
        await cached.body.cancel().catch(() => {});
        return answered;
      }

      const query = makeQuery();
      const counter: ByteCounter | null = pathLayer ? { bytes: 0 } : null;
      const fromCopy = await scanEdgeCopy(
        cached.body,
        query,
        { datasetId, version, key },
        countingTap(counter),
      );
      if (fromCopy !== null) {
        announceOnce(
          "answered",
          `[manifest-cache] edge copy answered within the trust window (first in this isolate) dataset=${datasetId} version=${version}`,
        );
        const pathAnswerKey = pathAnswerKeyAfterScan(pathLayer, cached.etag, counter);
        const buildScheduled = await maybeSchedulePathIndexBuild(
          source,
          pathLayer,
          key,
          cached.etag,
          counter,
          indexed.timing?.outcome,
        );
        return settle(
          fromCopy,
          query,
          cached.etag,
          "fresh",
          memoKey,
          pathAnswerKey,
          indexed.timing,
          buildScheduled,
        );
      }
      // A damaged copy inside the window is treated exactly like one found
      // outside it: read S3 fresh, unconditionally, and let that replace it.
      return fromS3(
        source,
        key,
        await fetchManifestObject(source.s3, root, toVersionTag(version)),
        makeQuery,
        { datasetId, version, queryDescriptor, pathLayer },
        now,
      );
    }

    let fetched: ManifestObjectFetch;
    try {
      fetched = await fetchManifestObject(source.s3, root, toVersionTag(version), {
        ifNoneMatch: cached.etag,
      });
    } catch (err) {
      await cached.body.cancel().catch(() => {});
      throw err;
    }
    if (fetched.kind === "not_modified") {
      // The window just expired: restamp the copy's validated-at time so the
      // NEXT MANIFEST_TRUST_WINDOW_MS worth of reads can skip S3 again,
      // streamed through the same bounded-queue writer a miss uses (the tap
      // on `scanEdgeCopy` below) rather than buffered whole -- this can run
      // against nm000281's 43 MB manifest exactly as a miss already does.
      const sink = source.cache
        ? new EdgeCopyWriter(
            source.cache,
            key,
            cached.etag,
            source.cacheStallMs ?? CACHE_STALL_MS,
            source.waitUntil,
            now,
          )
        : null;

      // A 304 confirms `cached.etag` is still current, exactly like the
      // within-window branch already trusts it -- so the memo is checked
      // here too, before paying for a scan the memo could make unnecessary.
      // The window still needs restamping either way (a memo hit does not
      // mean the copy is still valid for free), so the copy's bytes are
      // still piped to the sink -- just without tokenizing them (review
      // finding: the first version of this always rescanned on a 304, which
      // defeated the memo for exactly the query it should have helped most:
      // one asked again right as its window boundary passed).
      const memoKey = memoKeyFor(cached.etag);
      // A memo or per-path hit still restamps the copy: its bytes are piped
      // to the sink without being tokenized.
      const restampWithoutScan = async (hit: string): Promise<void> => {
        if (sink) {
          const piped = await pipeToSink(cached.body, sink);
          if (piped) await sink.commit();
          else await sink.discard(`the cached body failed mid-read while restamping a ${hit} hit`);
        } else {
          await cached.body.cancel().catch(() => {});
        }
      };
      const memoized = memoKey ? recallManifestAnswer<T>(memoKey) : undefined;
      if (memoized !== undefined) {
        await restampWithoutScan("memo");
        return {
          kind: "ok",
          header: memoized.header,
          query: memoizedQuery(memoized.value),
          etag: memoized.etag,
          source: "memo",
          memoKey: null,
          pathAnswerKey: null,
        };
      }

      const indexed = pathLayer
        ? await answerFromPathIndex(source, pathLayer, cached.etag, memoKey)
        : { hit: null };
      if (indexed.hit !== null) {
        await restampWithoutScan("path index");
        return indexed.hit;
      }

      // The 304 vouched for the ETag, so the per-path cache may answer here
      // as it may inside the window (ADR 0150, item 2).
      const answered = pathLayer
        ? await answerFromPathCache(pathLayer, cached.etag, memoKey, indexed.timing)
        : null;
      if (answered !== null) {
        await restampWithoutScan("per-path answer");
        return answered;
      }

      const query = makeQuery();
      const counter: ByteCounter | null = pathLayer ? { bytes: 0 } : null;
      const fromCopy = await scanEdgeCopy(
        cached.body,
        query,
        { datasetId, version, key },
        countingTap(counter, sink ? (chunk) => sink.write(chunk) : undefined),
      );
      if (fromCopy !== null) {
        await sink?.commit();
        announceOnce(
          "answered",
          `[manifest-cache] edge copy answered after a 304 (first in this isolate) dataset=${datasetId} version=${version}`,
        );
        const pathAnswerKey = pathAnswerKeyAfterScan(pathLayer, cached.etag, counter);
        const buildScheduled = await maybeSchedulePathIndexBuild(
          source,
          pathLayer,
          key,
          cached.etag,
          counter,
          indexed.timing?.outcome,
          sink?.settled,
        );
        return settle(
          fromCopy,
          query,
          cached.etag,
          "revalidated",
          memoKey,
          pathAnswerKey,
          indexed.timing,
          buildScheduled,
        );
      }
      await sink?.discard("the edge copy did not scan cleanly while restamping after a 304");
      // The copy could not be read back whole, so S3 answers instead, exactly
      // as if there had been no copy. It is re-stored from that read.
      return fromS3(
        source,
        key,
        await fetchManifestObject(source.s3, root, toVersionTag(version)),
        makeQuery,
        { datasetId, version, queryDescriptor, pathLayer },
        now,
      );
    }
    await cached.body.cancel().catch(() => {});
    if (
      fetched.kind === "found" &&
      fetched.response.headers.get("ETag") === cached.etag &&
      !warnedIgnoredCondition
    ) {
      // Correct either way (the body is read and re-stored), but it means
      // every use is paying for the full transfer the cache exists to avoid.
      warnedIgnoredCondition = true;
      console.warn(
        `[manifest-cache] S3 answered 200 to If-None-Match for an unchanged ETag; the condition may not be reaching S3 dataset=${datasetId} version=${version}`,
      );
    }
    return fromS3(
      source,
      key,
      fetched,
      makeQuery,
      { datasetId, version, queryDescriptor, pathLayer },
      now,
    );
  }

  return fromS3(
    source,
    key,
    await fetchManifestObject(source.s3, root, toVersionTag(version)),
    makeQuery,
    { datasetId, version, queryDescriptor, pathLayer },
    now,
  );
}

function settle<T>(
  result: ScanResult,
  query: ManifestQuery<T>,
  etag: string | null,
  readSource: Exclude<ManifestReadSource, "memo" | "index" | "answer">,
  memoKey: string | null,
  pathAnswerKey: string | null,
  indexTiming?: PathIndexTiming,
  buildScheduled?: boolean,
): ManifestRead<T> {
  if (result.kind !== "ok") return result;
  return {
    kind: "ok",
    header: result.header,
    query,
    etag,
    source: readSource,
    memoKey,
    pathAnswerKey,
    ...(indexTiming ? { indexTiming } : {}),
    ...(buildScheduled ? { buildScheduled: true } : {}),
  };
}

async function matchEdgeCopy(
  cache: ManifestCache,
  key: string,
): Promise<{
  etag: string;
  body: ReadableStream<Uint8Array>;
  validatedAtMs: number | null;
} | null> {
  let hit: Response | undefined;
  try {
    hit = await cache.match(new Request(key, { method: "GET" }));
  } catch (err) {
    // A cache outage degrades to reading S3, which is what happened before
    // the cache existed.
    console.error(
      `[manifest-cache] match failed key=${key}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
  if (!hit) return null;
  const etag = hit.headers.get("ETag");
  if (!hit.ok || !etag || !hit.body) {
    await hit.body?.cancel().catch(() => {});
    return null;
  }
  // Absent or unparsable means "treat as already outside the trust window":
  // an entry stored before this module knew about the header, or one a test
  // built by hand, revalidates on its very next use rather than being trusted
  // on the strength of a timestamp nobody ever recorded.
  const validatedAtRaw = hit.headers.get(VALIDATED_AT_HEADER);
  const validatedAtMs =
    validatedAtRaw !== null && /^\d+$/.test(validatedAtRaw) ? Number(validatedAtRaw) : null;
  return { etag, body: hit.body, validatedAtMs };
}

/**
 * Feed a body's raw bytes to a sink WITHOUT scanning them (#1494 amendment,
 * review). Used only when a 304 confirms an ETag the per-isolate memo already
 * has an answer for: the copy still needs restamping (its full bytes still
 * have to be re-stored under the new validated-at time), but nothing needs to
 * be tokenized to get there, which is the whole point of a memo hit. Never
 * throws: a read failure here costs the cache write, never the answer, which
 * the caller already has from the memo before this runs.
 */
async function pipeToSink(
  body: ReadableStream<Uint8Array>,
  sink: EdgeCopyWriter,
): Promise<boolean> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      if (value === undefined || value.byteLength === 0) continue;
      await sink.write(value);
    }
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Scan an edge copy. `null` means the copy is unusable and S3 should answer:
 * a read error, or any verdict other than `ok`. The second is not a judgment
 * about the manifest: only a copy whose scan was accepted is ever stored, so a
 * copy that no longer scans is a damaged copy, and the manifest it came from
 * deserves to be read again rather than reported broken on the copy's word.
 *
 * `tap`, when given, sees every raw chunk as it is read -- used only while
 * restamping a copy after a 304 (see `readManifest`), so the whole body is
 * never held to re-store it.
 */
async function scanEdgeCopy<T>(
  body: ReadableStream<Uint8Array>,
  query: ManifestQuery<T>,
  where: { datasetId: string; version: string; key: string },
  tap?: (chunk: Uint8Array) => void | Promise<void>,
): Promise<ScanResult | null> {
  let result: ScanResult;
  try {
    result = await scanManifestStream(body, query, tap);
  } catch (err) {
    console.error(
      `[manifest-cache] edge copy failed mid-read; reading S3 instead dataset=${where.datasetId} version=${where.version}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
  if (result.kind !== "ok") {
    console.error(
      `[manifest-cache] edge copy did not scan (${result.kind}); reading S3 instead dataset=${where.datasetId} version=${where.version}`,
    );
    return null;
  }
  return result;
}

async function fromS3<T>(
  source: ManifestSource,
  key: string,
  fetched: ManifestObjectFetch,
  makeQuery: () => ManifestQuery<T>,
  where: {
    datasetId: string;
    version: string;
    queryDescriptor: string | undefined;
    /** Never read here (a body from S3 is not vouched for by the copy), only fed the byte count. */
    pathLayer: PathLayer<T> | null;
  },
  now: number,
): Promise<ManifestRead<T>> {
  if (fetched.kind === "unavailable") return fetched;
  if (fetched.kind !== "found") return { kind: "absent" };
  const { response } = fetched;
  const body = response.body;
  const query = makeQuery();
  if (!body) {
    // A 200 with no body is an empty document, which `JSON.parse("")`
    // rejects; say so the same way.
    return { kind: "malformed", message: "Unexpected end of JSON input at position 0" };
  }
  const etag = response.headers.get("ETag");
  const sink =
    source.cache && etag
      ? new EdgeCopyWriter(
          source.cache,
          key,
          etag,
          source.cacheStallMs ?? CACHE_STALL_MS,
          source.waitUntil,
          now,
        )
      : null;
  const counter: ByteCounter | null = where.pathLayer ? { bytes: 0 } : null;
  let result: ScanResult;
  try {
    result = await scanManifestStream(
      body,
      query,
      countingTap(counter, sink ? (chunk) => sink.write(chunk) : undefined),
    );
  } catch (err) {
    await sink?.discard(
      `the body failed mid-read: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
  if (result.kind === "ok") await sink?.commit();
  else await sink?.discard(`the document did not scan: ${result.kind}`);
  const memoKey =
    etag && where.queryDescriptor !== undefined
      ? manifestAnswerKey(where.datasetId, where.version, etag, where.queryDescriptor)
      : null;
  const pathAnswerKey =
    result.kind === "ok" ? pathAnswerKeyAfterScan(where.pathLayer, etag, counter) : null;
  return settle(result, query, etag, "rewrite", memoKey, pathAnswerKey);
}

/**
 * One `cache.put` fed chunk by chunk, through a queue this class bounds
 * itself. See the module comment for why it may give up and why giving up is
 * always safe.
 *
 * The body handed to `cache.put` is a pull stream with no queue of its own
 * (`highWaterMark: 0`): it releases a chunk only when the cache asks for one,
 * so every byte not yet taken is in `queue`, where it is counted. A
 * `TransformStream` would do the same on paper, but a runtime is free to drain
 * a Response's stream body into its own buffer ahead of the reader (Bun does,
 * measured while writing this), which hides the lag and the memory it costs.
 */
class EdgeCopyWriter {
  private readonly queue: Uint8Array[] = [];
  private queuedBytes = 0;
  /** `open` takes chunks; `closed` has had its last one; `done` is finished or dropped. */
  private state: "open" | "closed" | "done" = "open";
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  /** Wakes a pull that found the queue empty. */
  private wakePull: (() => void) | null = null;
  /**
   * Wakes a write that is waiting on the cache: the queue drained below the
   * cap, the put settled, or the stall bound passed. ONE resolver, not a
   * `Promise.race` against `putSettled`: racing a promise that stays pending
   * for the whole scan leaves a reaction on it per wait, and each reaction
   * keeps that wait's chunk alive (measured under Bun: 300 waits on 64 KB
   * chunks retained 39 MB). That leak would have been the manifest again.
   */
  private wakeWriter: ((why: "drained" | "settled" | "stalled") => void) | null = null;
  /** Settles (never rejects) when `cache.put` does. */
  private readonly putSettled: Promise<void>;
  private putDone = false;
  /** Why this writer errored its own body, if it did: a put failing after that is expected. */
  private discardedBecause: string | null = null;

  get settled(): Promise<void> {
    return this.putSettled;
  }

  constructor(
    cache: ManifestCache,
    private readonly key: string,
    etag: string,
    private readonly stallMs: number,
    private readonly waitUntil: ((work: Promise<unknown>) => void) | undefined,
    validatedAtMs: number,
  ) {
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.controller = controller;
        },
        pull: (controller) => this.pull(controller),
        cancel: () => {
          // The cache stopped reading for good: nothing will drain the queue.
          this.drop();
        },
      },
      { highWaterMark: 0 },
    );
    const entry = new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `max-age=${MANIFEST_CACHE_TTL_SECONDS}`,
        ETag: etag,
        [VALIDATED_AT_HEADER]: String(validatedAtMs),
      },
    });
    this.putSettled = (async () => {
      try {
        await cache.put(new Request(key, { method: "GET" }), entry);
        // Only a put that read a committed body to its end stored a copy; one
        // that settled early (without reading) stored nothing usable.
        if (this.state === "done" && this.discardedBecause === null) {
          announceOnce(
            "stored",
            `[manifest-cache] stored an edge copy (first in this isolate) key=${this.key}`,
          );
        }
      } catch (err) {
        // Two different events, logged so a rising fault rate stands out from
        // the expected ones. Either way the answer is unaffected; only the
        // next request's cost is.
        const message = err instanceof Error ? err.message : String(err);
        if (this.discardedBecause !== null) {
          // This writer errored the body itself: a scan that did not accept
          // the document, or a cache write it gave up on. Expected.
          console.warn(
            `[manifest-cache] put ended: discarded (${this.discardedBecause}) key=${this.key}`,
          );
        } else {
          console.error(`[manifest-cache] put FAILED: cache fault key=${this.key}: ${message}`);
        }
      }
    })();
    this.putSettled.then(() => {
      this.putDone = true;
      this.wakeWriter?.("settled");
    });
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.state !== "open") return;
    this.queue.push(chunk);
    this.queuedBytes += chunk.byteLength;
    this.wakePull?.();
    if (this.queuedBytes <= CACHE_WRITE_MAX_LAG_BYTES) return;

    // The cache is a full cap behind: wait for it to drain, but never on one
    // that has stopped reading (its put settled, or it cancelled the body)
    // and never past the stall bound.
    const outcome = this.putDone
      ? "settled"
      : await new Promise<"drained" | "settled" | "stalled">((resolve) => {
          const timer = setTimeout(() => wake("stalled"), this.stallMs);
          const wake = (why: "drained" | "settled" | "stalled") => {
            clearTimeout(timer);
            this.wakeWriter = null;
            resolve(why);
          };
          this.wakeWriter = wake;
        });
    if (this.state !== "open") return;
    if (outcome === "drained") return;
    console.warn(
      `[manifest-cache] abandoning the edge-cache write (${outcome}); answering without it key=${this.key}`,
    );
    await this.discard(`abandoned: ${outcome}`);
  }

  /** The scan accepted the document: let the cache read to the end. */
  async commit(): Promise<void> {
    if (this.state === "open") {
      this.state = "closed";
      this.wakePull?.();
    }
    await this.finishPut();
  }

  /**
   * Error the entry's body so the cache never stores a partial copy. `why`
   * is what the put's own failure is then logged as.
   */
  async discard(why: string): Promise<void> {
    if (this.state !== "done") {
      this.discardedBecause = why;
      this.drop();
      try {
        this.controller?.error(new Error(`manifest edge copy discarded: ${why}`));
      } catch {
        // Already closed or errored; nothing left to stop.
      }
    }
    await this.finishPut();
  }

  /**
   * Hand the rest of the put to `waitUntil` where there is one, so the answer
   * is never held back by the cache; otherwise wait, bounded.
   */
  private async finishPut(): Promise<void> {
    if (this.waitUntil) {
      this.waitUntil(this.putSettled);
      return;
    }
    await this.putOrTimeout();
  }

  private pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> | undefined {
    if (this.serve(controller)) return undefined;
    return new Promise<void>((resolve) => {
      this.wakePull = () => {
        if (!this.serve(controller)) return;
        this.wakePull = null;
        resolve();
      };
    });
  }

  /** Give the cache one chunk, or the end. False when there is nothing yet. */
  private serve(controller: ReadableStreamDefaultController<Uint8Array>): boolean {
    const chunk = this.queue.shift();
    if (chunk !== undefined) {
      this.queuedBytes -= chunk.byteLength;
      controller.enqueue(chunk);
      if (this.queuedBytes <= CACHE_WRITE_MAX_LAG_BYTES) this.wakeWriter?.("drained");
      return true;
    }
    if (this.state === "closed") {
      this.state = "done";
      controller.close();
      return true;
    }
    return this.state === "done";
  }

  private drop(): void {
    this.state = "done";
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.wakeWriter?.("drained");
    this.wakePull?.();
  }

  /**
   * Wait for the put to finish, but never longer than the stall bound: the
   * answer is already known, and a wedged cache must not hold it back.
   */
  private async putOrTimeout(): Promise<void> {
    if (this.putDone) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, this.stallMs);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      // One reaction per writer, attached after the scan: nothing to retain.
      this.putSettled.then(done);
    });
  }
}
