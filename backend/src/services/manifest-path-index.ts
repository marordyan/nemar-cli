/**
 * ETag-keyed contiguous-shard path index for version manifests (ADR 0150, #1509).
 * Shards hold <= 512 entries or 256 KiB UTF-8 JSON in document order; the header
 * is published LAST so partial builds stay invisible (I4). Keys are scoped by
 * dataset, resolved version tag, and vouched S3 ETag (I2, I13, I15).
 */

import { toVersionTag } from "../../../shared/contract/version.js";
import type { ManifestAnswerMemo } from "./manifest-answer-memo";
import {
  type FilesContainerKind,
  type FilesVisitor,
  type ManifestHeader,
  type ScanResult,
  scanManifestStream,
} from "./manifest-scan";

export const INDEX_FORMAT = "v1" as const;
export const INDEX_SHARD_MAX_ENTRIES = 512;
export const INDEX_SHARD_MAX_BYTES = 256 * 1024;
export const INDEX_HEADER_MAX_BYTES = 256 * 1024;
export const INDEX_MAX_SHARDS = 600;
export const INDEX_BUILD_DEADLINE_MS = 20_000;
/** How long a file request waits on each index read before it goes on without the index. */
export const INDEX_READ_STALL_MS = 1000;
export const INDEX_BUILDING_TTL_SECONDS = 60;
export const INDEX_FAILED_TTL_SECONDS = 600;
export const INDEX_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;

const INDEX_PUT_CONCURRENCY = 2;
const INDEX_HEADER_MEMO_DESCRIPTOR = "path-index:header";
const INDEX_SCAN_SLICE_BYTES = 64 * 1024;
const LOCAL_FAILURE_COOLDOWN_MAX_ENTRIES = 256;

export type PathIndexCache = Pick<Cache, "match" | "put">;
export type PathIndexOutcome = "hit" | "absent" | "none" | "refused" | "broken";
export type BuildStateStatus = "building" | "failed" | "built";
type BuildIndexOutcome = "built" | "refused" | "failed" | "skipped";
type ShardPair = readonly [string, Record<string, unknown>];

export interface StoredIndexHeaderOk {
  format: typeof INDEX_FORMAT;
  etag: string;
  entries: number;
  header: ManifestHeader;
  firsts: string[];
}

export type StoredIndexHeader =
  | StoredIndexHeaderOk
  | { format: typeof INDEX_FORMAT; etag: string; refused: true; reason: string };

export interface PathIndexTiming {
  durationMs: number;
  outcome: PathIndexOutcome;
  reads: number;
}

export type PathIndexLookupResult =
  | {
      outcome: "hit";
      header: ManifestHeader;
      entry: Record<string, unknown>;
      timing: PathIndexTiming;
    }
  | { outcome: "absent" | "none" | "refused" | "broken"; timing: PathIndexTiming };

interface IndexTarget {
  cache: PathIndexCache;
  origin: string;
  datasetId: string;
  version: string;
  etag: string;
  memo?: ManifestAnswerMemo;
}

export interface BuildIndexOptions extends IndexTarget {
  readEdgeCopy: () => Promise<{ etag: string; body: ReadableStream<Uint8Array> } | null>;
  afterEdgeCopyPut?: Promise<void>;
  deadlineMs?: number;
  maxEntriesPerShard?: number;
  maxShardBytes?: number;
  maxShards?: number;
}

const TEXT_ENCODER = new TextEncoder();
const NON_ASCII = /[\u0080-\uffff]/;
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const utf8ByteLength = (text: string): number =>
  NON_ASCII.test(text) ? TEXT_ENCODER.encode(text).byteLength : text.length;

function cancelQuietly(target: { cancel(): Promise<void> } | null | undefined): void {
  try {
    void target?.cancel().catch(() => {});
  } catch {}
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Detach sliced strings from 64 KiB decoded chunks so firsts never pin dead manifest buffers (I8).
const detachString = (s: string): string => JSON.parse(JSON.stringify(s)) as string;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// True iff JSON.parse(JSON.stringify(v)) equals v: rejects infinities (1e999 -> null) and -0 (I10).
export function writesBackAsItself(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value === "string" || typeof value === "boolean" || value === null) return true;
  if (Array.isArray(value)) return value.every(writesBackAsItself);
  if (typeof value === "object") {
    return Object.values(value).every((v) => v === undefined || writesBackAsItself(v));
  }
  return false;
}

// Keys are scoped by dataset, resolved version tag, and vouched S3 ETag (I2, I13, I15).
export const manifestIndexPrefix = (o: string, d: string, v: string, e: string): string =>
  `${o}/__nemar-internal/manifest-index/${INDEX_FORMAT}/${[d, toVersionTag(v), e].map(encodeURIComponent).join("/")}`;
export const manifestIndexHeaderKey = (o: string, d: string, v: string, e: string): string =>
  `${manifestIndexPrefix(o, d, v, e)}/header.json`;
export const manifestIndexShardKey = (o: string, d: string, v: string, e: string, n: number) =>
  `${manifestIndexPrefix(o, d, v, e)}/shard-${n}.json`;
export const manifestIndexBuildStateKey = (o: string, d: string, v: string, e: string): string =>
  `${manifestIndexPrefix(o, d, v, e)}/build-state.json`;
export const manifestIndexBuildLeaseKey = (o: string, d: string, v: string, e: string): string =>
  `${manifestIndexPrefix(o, d, v, e)}/build-lease.json`;
const indexHeaderMemoKey = (d: string, v: string, e: string): string =>
  [d, toVersionTag(v), e, INDEX_HEADER_MEMO_DESCRIPTOR].map(encodeURIComponent).join("\u0000");

export class ManifestIndexBuilder implements FilesVisitor {
  readonly firsts: string[] = [];
  refused: string | null = null;
  entries = 0;
  shards = 0;
  largestShardBytes = 0;

  private parts: string[] = [];
  private bytes = 2;
  private firstsBytes = 2;
  private previous: string | null = null;
  private resets = 0;

  constructor(
    private readonly opts: {
      maxEntriesPerShard?: number;
      maxShardBytes?: number;
      maxShards?: number;
      onShard?: (shardIndex: number, json: string) => void;
    } = {},
  ) {}

  reset(kind?: FilesContainerKind): void {
    this.resets++;
    if (this.resets > 1) this.refuse("a second files member");
    else if (kind !== "object") {
      this.refuse(kind === "array" ? "files is an array" : "files is not an object");
    }
  }

  key(path: string): boolean {
    if (this.refused !== null) return false;
    // Strict JS UTF-16 `<` order keeps binary search and shard boundaries aligned (I6).
    if (this.previous !== null && !(this.previous < path)) {
      this.refuse(this.previous === path ? "duplicate key" : "keys not strictly ascending");
      return false;
    }
    this.previous = path;
    return true;
  }

  value(path: string, value: unknown): void {
    if (this.refused !== null) return;
    const reason = this.addEntry(path, value);
    if (reason !== null) this.refuse(reason);
  }

  finish(): void {
    if (this.refused === null && this.parts.length > 0) this.cut();
  }

  private addEntry(path: string, value: unknown): string | null {
    if (!isPlainObject(value)) return "an entry that is not an object";
    if (!writesBackAsItself(value)) {
      return "a number JSON cannot write back (an infinity or negative zero)";
    }
    let pair: string;
    try {
      pair = JSON.stringify([path, value]);
    } catch {
      return "an entry that could not be serialized";
    }
    const maxBytes = this.opts.maxShardBytes ?? INDEX_SHARD_MAX_BYTES;
    const maxEntries = this.opts.maxEntriesPerShard ?? INDEX_SHARD_MAX_ENTRIES;
    const maxShards = this.opts.maxShards ?? INDEX_MAX_SHARDS;
    const pairBytes = utf8ByteLength(pair);
    // NEMAR's own generator writes manifests (entries are a few hundred bytes), so entry capture is not capped in manifest-scan.ts.
    if (pairBytes + 2 > maxBytes) return "an entry larger than a shard";
    if (
      this.parts.length > 0 &&
      (this.parts.length >= maxEntries || this.bytes + 1 + pairBytes > maxBytes)
    ) {
      this.cut();
    }
    if (this.parts.length === 0) {
      if (this.firsts.length >= maxShards) return `more than ${maxShards} shards`;
      const nextFirstsBytes =
        this.firstsBytes + (this.firsts.length > 0 ? 1 : 0) + utf8ByteLength(JSON.stringify(path));
      if (nextFirstsBytes > INDEX_HEADER_MAX_BYTES) return "header first paths larger than limit";
      this.firsts.push(detachString(path));
      this.firstsBytes = nextFirstsBytes;
      this.bytes = 2 + pairBytes;
    } else {
      this.bytes += 1 + pairBytes;
    }
    this.parts.push(pair);
    this.entries++;
    return null;
  }

  private refuse(reason: string): void {
    if (this.refused !== null) return;
    this.refused = reason;
    this.firsts.length = 0;
    this.firstsBytes = 2;
    this.parts = [];
    this.bytes = 2;
  }

  private cut(): void {
    const shardIndex = this.shards++;
    const json = `[${this.parts.join(",")}]`;
    if (this.bytes > this.largestShardBytes) this.largestShardBytes = this.bytes;
    this.parts = [];
    this.bytes = 2;
    this.opts.onShard?.(shardIndex, json);
  }
}

export function shardFor(firsts: readonly string[], path: string): number {
  let lo = 0;
  let hi = firsts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (firsts[mid] <= path) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

// Compares strings on a pair array without property lookup (I7).
export function lookupInPairs(
  pairs: readonly ShardPair[],
  path: string,
): Record<string, unknown> | undefined {
  let lo = 0;
  let hi = pairs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const key = pairs[mid][0];
    if (key === path) return pairs[mid][1];
    if (key < path) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

export function parseStoredIndexHeader(
  text: string,
  expectedEtag?: string,
): StoredIndexHeader | null {
  const parsed = parseJson(text);
  if (!isPlainObject(parsed) || parsed.format !== INDEX_FORMAT) return null;
  if (typeof parsed.etag !== "string" || !parsed.etag) return null;
  if (expectedEtag !== undefined && parsed.etag !== expectedEtag) return null;
  if (parsed.refused === true) {
    return typeof parsed.reason === "string"
      ? { format: INDEX_FORMAT, etag: parsed.etag, refused: true, reason: parsed.reason }
      : null;
  }
  if (parsed.refused !== undefined) return null;
  const { entries, header, firsts } = parsed;
  if (
    typeof entries !== "number" ||
    !Number.isInteger(entries) ||
    entries < 0 ||
    !isPlainObject(header) ||
    !Array.isArray(firsts) ||
    firsts.length > INDEX_MAX_SHARDS ||
    (entries === 0) !== (firsts.length === 0)
  ) {
    return null;
  }
  for (let i = 0; i < firsts.length; i++) {
    if (typeof firsts[i] !== "string" || (i > 0 && !(firsts[i - 1] < firsts[i]))) return null;
  }
  return {
    format: INDEX_FORMAT,
    etag: parsed.etag,
    entries,
    header: header as unknown as ManifestHeader,
    firsts: firsts as string[],
  };
}

export function parseStoredShard(text: string): ShardPair[] | null {
  const parsed = parseJson(text);
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!Array.isArray(item) || item.length !== 2) return null;
    if (typeof item[0] !== "string" || !isPlainObject(item[1])) return null;
    if (i > 0 && !(parsed[i - 1][0] < item[0])) return null;
  }
  return parsed as ShardPair[];
}

// Single-shard per-isolate slot kept outside ManifestAnswerMemo (I8).
let lastShard: { key: string; pairs: ShardPair[] } | null = null;
const inFlightBuilds = new Set<string>();
const localFailureCooldownUntil = new Map<string, number>();

function isInLocalFailureCooldown(prefix: string, nowMs: number): boolean {
  const until = localFailureCooldownUntil.get(prefix);
  if (until === undefined) return false;
  if (nowMs < until) return true;
  localFailureCooldownUntil.delete(prefix);
  return false;
}

function recordLocalFailureCooldown(prefix: string, nowMs: number): void {
  localFailureCooldownUntil.delete(prefix);
  if (localFailureCooldownUntil.size >= LOCAL_FAILURE_COOLDOWN_MAX_ENTRIES) {
    for (const [k, until] of localFailureCooldownUntil) {
      if (nowMs >= until) localFailureCooldownUntil.delete(k);
    }
    const oldest = localFailureCooldownUntil.keys().next().value;
    if (localFailureCooldownUntil.size >= LOCAL_FAILURE_COOLDOWN_MAX_ENTRIES && oldest) {
      localFailureCooldownUntil.delete(oldest);
    }
  }
  localFailureCooldownUntil.set(prefix, nowMs + INDEX_FAILED_TTL_SECONDS * 1_000);
}

export function resetManifestPathIndexState(): void {
  lastShard = null;
  inFlightBuilds.clear();
  localFailureCooldownUntil.clear();
}

export function isIndexBuildInFlight(o: string, d: string, v: string, e: string): boolean {
  try {
    return inFlightBuilds.has(manifestIndexPrefix(o, d, v, e));
  } catch {
    return false;
  }
}

type TimedResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "error"; error: unknown }
  | { kind: "timeout" };

function awaitWithin<T>(
  work: Promise<T>,
  ms?: number,
  onLate?: (v: T) => void,
): Promise<TimedResult<T>> {
  const settled = work.then(
    (value): TimedResult<T> => ({ kind: "ok", value }),
    (error): TimedResult<T> => ({ kind: "error", error }),
  );
  if (ms === undefined) return settled;
  return new Promise((resolve) => {
    let done = false;
    const finish = (res: TimedResult<T>): boolean => {
      if (done) return false;
      done = true;
      clearTimeout(timer);
      resolve(res);
      return true;
    };
    const timer = setTimeout(() => finish({ kind: "timeout" }), Math.max(0, ms));
    if (ms <= 0) finish({ kind: "timeout" });
    void settled.then((r) => {
      if (!finish(r) && r.kind === "ok") onLate?.(r.value);
    });
  });
}

async function matchCachedText(
  cache: PathIndexCache,
  key: string,
  label: string,
  ms?: number,
): Promise<{ kind: "hit"; text: string } | { kind: "miss" | "error" | "timeout" }> {
  let hit: Response | undefined;
  let reader: { cancel(): Promise<void> } | undefined;
  let timedOut = false;
  const work = (async () => {
    hit = await cache.match(new Request(key));
    if (timedOut || !hit || !hit.ok) {
      cancelQuietly(hit?.body);
      return { kind: !timedOut && hit ? ("error" as const) : ("miss" as const) };
    }
    if (ms === undefined || !hit.body) return { kind: "hit" as const, text: await hit.text() };
    const r = hit.body.getReader();
    reader = r;
    const decoder = new TextDecoder();
    let text = "";
    try {
      for (;;) {
        const { done, value } = await r.read();
        if (done || timedOut) break;
        if (value) text += decoder.decode(value, { stream: true });
      }
      return { kind: "hit" as const, text: timedOut ? "" : text + decoder.decode() };
    } finally {
      try {
        r.releaseLock();
      } catch {}
    }
  })();
  const res = await awaitWithin(work, ms);
  if (res.kind === "timeout") {
    timedOut = true;
    cancelQuietly(reader ?? hit?.body);
    return { kind: "timeout" };
  }
  if (res.kind === "error") {
    console.error(`[manifest-index] ${label} match failed key=${key}:`, errMsg(res.error));
    return { kind: "error" };
  }
  return res.value;
}

// Never throws; missing, corrupt or stalled entries return "broken" so callers fall back (I5, I11).
export async function lookupIndexedFile(
  options: IndexTarget & { path: string },
): Promise<PathIndexLookupResult> {
  const started = performance.now();
  let reads = 0;
  const finish = (outcome: Exclude<PathIndexOutcome, "hit">): PathIndexLookupResult => ({
    outcome,
    timing: { durationMs: performance.now() - started, outcome, reads },
  });

  try {
    const { cache, origin, datasetId, version, etag, path, memo } = options;
    const prefix = manifestIndexPrefix(origin, datasetId, version, etag);
    const headerMemo = indexHeaderMemoKey(datasetId, version, etag);
    let storedHeader = memo?.get<StoredIndexHeader>(headerMemo);
    if (storedHeader === undefined) {
      reads++;
      const headerKey = `${prefix}/header.json`;
      const raw = await matchCachedText(cache, headerKey, "header", INDEX_READ_STALL_MS);
      if (raw.kind === "timeout") {
        console.warn(
          `[manifest-index] header read stalled for ${INDEX_READ_STALL_MS} ms; falling back key=${headerKey}`,
        );
      }
      if (raw.kind === "miss") return finish("none");
      if (raw.kind !== "hit") return finish("broken");
      const parsed = parseStoredIndexHeader(raw.text, etag);
      if (parsed === null) {
        console.warn(`[manifest-index] stored header invalid; falling back key=${headerKey}`);
        return finish("broken");
      }
      memo?.set(headerMemo, parsed);
      storedHeader = parsed;
    }

    if ("refused" in storedHeader) return finish("refused");
    const shardIndex = shardFor(storedHeader.firsts, path);
    if (shardIndex < 0) return finish("absent");

    const shardKey = `${prefix}/shard-${shardIndex}.json`;
    let pairs = lastShard !== null && lastShard.key === shardKey ? lastShard.pairs : null;
    if (pairs === null) {
      reads++;
      const raw = await matchCachedText(cache, shardKey, "shard", INDEX_READ_STALL_MS);
      if (raw.kind === "timeout") {
        console.warn(
          `[manifest-index] shard read stalled for ${INDEX_READ_STALL_MS} ms; falling back key=${shardKey}`,
        );
      }
      if (raw.kind !== "hit") return finish("broken");
      const parsed = parseStoredShard(raw.text);
      if (parsed === null) {
        console.warn(`[manifest-index] stored shard invalid; falling back key=${shardKey}`);
        return finish("broken");
      }
      lastShard = { key: shardKey, pairs: parsed };
      pairs = parsed;
    }

    const entry = lookupInPairs(pairs, path);
    return entry === undefined
      ? finish("absent")
      : {
          outcome: "hit",
          header: storedHeader.header,
          entry,
          timing: { durationMs: performance.now() - started, outcome: "hit", reads },
        };
  } catch (err) {
    console.warn(
      `[manifest-index] lookup failed; falling back dataset=${options.datasetId} version=${options.version}:`,
      errMsg(err),
    );
    return finish("broken");
  }
}

async function checkMarker(
  cache: PathIndexCache,
  key: string,
  label: string,
  accept: (status: unknown) => boolean,
  ms?: number,
): Promise<"active" | "inactive" | "timeout"> {
  const res = await matchCachedText(cache, key, label, ms);
  if (res.kind === "timeout") return "timeout";
  if (res.kind === "error") return "active";
  if (res.kind !== "hit") return "inactive";
  const parsed = parseJson(res.text);
  return isPlainObject(parsed) && accept(parsed.status) ? "active" : "inactive";
}

const isAnyBuildState = (s: unknown) => s === "building" || s === "failed" || s === "built";

export const hasActiveBuildState = async (cache: PathIndexCache, key: string): Promise<boolean> =>
  (await checkMarker(cache, key, "build-state", isAnyBuildState)) === "active";

async function putJson(
  cache: PathIndexCache,
  key: string,
  body: string,
  ttl: number,
): Promise<void> {
  const headers = { "Content-Type": "application/json", "Cache-Control": `max-age=${ttl}` };
  await cache.put(new Request(key), new Response(body, { status: 200, headers }));
}

export async function writeBuildState(
  cache: PathIndexCache,
  key: string,
  status: BuildStateStatus,
  reason?: string,
): Promise<void> {
  const ttl = status === "building" ? INDEX_BUILDING_TTL_SECONDS : INDEX_FAILED_TTL_SECONDS;
  const body = JSON.stringify(reason !== undefined ? { status, reason } : { status });
  await putJson(cache, key, body, ttl).catch((err) => {
    console.error(`[manifest-index] build-state put failed key=${key}:`, errMsg(err));
  });
}

// Synchronously reserve the in-flight key, then run marker read + build inside one deferred task.
export function startManifestPathIndexBuild(
  options: BuildIndexOptions,
): Promise<BuildIndexOutcome> | null {
  const { origin, datasetId, version, etag } = options;
  const versionTag = toVersionTag(version);
  let prefix: string;
  let headerMemo: string;
  try {
    prefix = manifestIndexPrefix(origin, datasetId, version, etag);
    headerMemo = indexHeaderMemoKey(datasetId, version, etag);
  } catch (err) {
    console.warn(
      `[manifest-index] build failed dataset=${datasetId} version=${versionTag} etag=${etag} reason=invalid key: ${errMsg(err)}`,
    );
    return null;
  }
  if (inFlightBuilds.has(prefix) || isInLocalFailureCooldown(prefix, Date.now())) return null;
  inFlightBuilds.add(prefix);
  return runReservedBuild(prefix, headerMemo, versionTag, options);
}

export const buildManifestPathIndex = async (
  options: BuildIndexOptions,
): Promise<BuildIndexOutcome> => (await startManifestPathIndexBuild(options)) ?? "skipped";

async function runReservedBuild(
  prefix: string,
  headerMemo: string,
  versionTag: string,
  options: BuildIndexOptions,
): Promise<BuildIndexOutcome> {
  const { cache, datasetId, etag } = options;
  const headerKey = `${prefix}/header.json`;
  const buildStateKey = `${prefix}/build-state.json`;
  const buildLeaseKey = `${prefix}/build-lease.json`;
  const deadlineMs = options.deadlineMs ?? INDEX_BUILD_DEADLINE_MS;
  const deadlineAt = Date.now() + deadlineMs;
  const remainingMs = () => Math.max(0, deadlineAt - Date.now());
  const pastDeadline = () => Date.now() >= deadlineAt;
  const failStateCapMs = Math.min(1_000, Math.max(20, deadlineMs));

  const fail = async (reason: string): Promise<"failed"> => {
    console.warn(
      `[manifest-index] build failed dataset=${datasetId} version=${versionTag} etag=${etag} reason=${reason}`,
    );
    recordLocalFailureCooldown(prefix, Date.now());
    await awaitWithin(writeBuildState(cache, buildStateKey, "failed", reason), failStateCapMs);
    return "failed";
  };

  const commitHeader = async (
    header: StoredIndexHeader,
    outcome: "built" | "refused",
    reason?: string,
  ): Promise<"built" | "refused" | "failed"> => {
    const json = JSON.stringify(header);
    const res = await awaitWithin(
      putJson(cache, headerKey, json, INDEX_CACHE_TTL_SECONDS),
      remainingMs(),
    );
    if (res.kind !== "ok") {
      const detail = res.kind === "error" ? `failed: ${errMsg(res.error)}` : res.kind;
      return await fail(`${outcome === "refused" ? "refusal " : ""}header put ${detail}`);
    }
    options.memo?.set(headerMemo, JSON.parse(json) as StoredIndexHeader);
    await awaitWithin(writeBuildState(cache, buildStateKey, "built", reason), failStateCapMs);
    return outcome;
  };

  try {
    if (options.afterEdgeCopyPut) {
      const settled = await awaitWithin(options.afterEdgeCopyPut, remainingMs());
      if (settled.kind === "timeout") return await fail("deadline waiting for edge copy put");
    }

    // Admission reads terminal state first so a late building lease never shadows failed/built.
    for (const [key, label, accept] of [
      [buildStateKey, "build-state", (s: unknown) => s === "failed" || s === "built"],
      [buildLeaseKey, "build-lease", (s: unknown) => s === "building"],
    ] as const) {
      const marker = await checkMarker(cache, key, label, accept, remainingMs());
      if (marker === "active") return "skipped";
      if (marker === "timeout" || pastDeadline()) return await fail("deadline reading build state");
    }

    const leasePut = await awaitWithin(
      writeBuildState(cache, buildLeaseKey, "building"),
      remainingMs(),
    );
    if (leasePut.kind === "timeout" || pastDeadline()) {
      return await fail("deadline writing building state");
    }

    const copyRes = await awaitWithin(options.readEdgeCopy(), remainingMs(), (late) => {
      cancelQuietly(late?.body);
    });
    if (copyRes.kind !== "ok") {
      return await fail(
        copyRes.kind === "timeout"
          ? "deadline reading edge copy"
          : `edge copy read failed: ${errMsg(copyRes.error)}`,
      );
    }
    const copy = copyRes.value;
    if (!copy) return await fail("edge copy missing");
    if (copy.etag !== etag || pastDeadline()) {
      cancelQuietly(copy.body);
      return await fail(copy.etag !== etag ? "edge copy etag changed" : "build deadline exceeded");
    }

    const pending: Array<[number, string]> = [];
    const inFlight = new Set<Promise<void>>();
    const abort = new Error("build aborted");
    let putError: string | null = null;
    let timedOut = false;

    const kick = () => {
      while (
        pending.length > 0 &&
        inFlight.size < INDEX_PUT_CONCURRENCY &&
        !putError &&
        !timedOut
      ) {
        const next = pending.shift();
        if (!next) break;
        const key = `${prefix}/shard-${next[0]}.json`;
        const p = putJson(cache, key, next[1], INDEX_CACHE_TTL_SECONDS)
          .catch((err) => {
            putError ??= errMsg(err);
          })
          .finally(() => inFlight.delete(p));
        inFlight.add(p);
      }
    };
    const drainPending = async () => {
      while (pending.length > 0 && !putError && !timedOut) {
        kick();
        if (pending.length === 0) break;
        const step = await awaitWithin(Promise.race(inFlight), remainingMs());
        if (pastDeadline() || step.kind === "timeout") timedOut = true;
      }
      if (timedOut) pending.length = 0;
    };
    const settleInFlight = async (capMs = remainingMs()): Promise<boolean> => {
      pending.length = 0;
      if (inFlight.size === 0) return !timedOut;
      if ((await awaitWithin(Promise.all(inFlight), capMs)).kind === "timeout") timedOut = true;
      return !timedOut;
    };
    const checkAbort = () => {
      if (pastDeadline()) timedOut = true;
      if (timedOut || putError !== null) throw abort;
    };

    const builder = new ManifestIndexBuilder({
      maxEntriesPerShard: options.maxEntriesPerShard,
      maxShardBytes: options.maxShardBytes,
      maxShards: options.maxShards,
      onShard: (idx, json) => {
        if (putError !== null || timedOut) return;
        pending.push([idx, json]);
        kick();
      },
    });

    let scanResult: ScanResult;
    try {
      scanResult = await scanManifestStream(copy.body, builder, undefined, {
        deadlineAtMs: deadlineAt,
        onDeadline: () => {
          timedOut = true;
          return abort;
        },
        sliceBytes: INDEX_SCAN_SLICE_BYTES,
        afterSlice: async () => {
          checkAbort();
          await drainPending();
          checkAbort();
        },
      });
    } catch (err) {
      await settleInFlight(failStateCapMs);
      if (err === abort) {
        return await fail(
          timedOut ? "build deadline exceeded" : `shard put failed: ${putError ?? "unknown"}`,
        );
      }
      return await fail(`edge copy stream failed: ${errMsg(err)}`);
    }

    if (scanResult.kind !== "ok") {
      await settleInFlight();
      return await fail(`edge copy scan returned ${scanResult.kind}`);
    }

    const refusalReason =
      builder.refused ??
      (!writesBackAsItself(scanResult.header)
        ? "manifest header contains a number JSON cannot write back"
        : null);
    if (refusalReason !== null) {
      if (!(await settleInFlight()) || pastDeadline()) return await fail("build deadline exceeded");
      return await commitHeader(
        { format: INDEX_FORMAT, etag, refused: true, reason: refusalReason },
        "refused",
        refusalReason,
      );
    }

    // Flush the final shard and wait for all shard puts before publishing header.json LAST (I4).
    builder.finish();
    await drainPending();
    if (!(await settleInFlight()) || pastDeadline()) return await fail("build deadline exceeded");
    if (putError !== null) return await fail(`shard put failed: ${putError}`);

    return await commitHeader(
      {
        format: INDEX_FORMAT,
        etag,
        entries: builder.entries,
        header: scanResult.header,
        firsts: builder.firsts,
      },
      "built",
    );
  } finally {
    inFlightBuilds.delete(prefix);
  }
}
