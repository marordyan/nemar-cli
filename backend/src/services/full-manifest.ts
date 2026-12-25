/**
 * The full file list of a version, for the versions over `manifest.json`'s entry bound (#1506).
 *
 * `manifest.json` refuses a version with more entries than it can hold in one response (413), and
 * a plain-HTTP client then had no way to learn every file's checksum algorithm without one request
 * per directory, each a scan of the whole manifest. This module builds that list ONCE per version
 * manifest and stores it in S3, gzipped, beside the manifest it was built from:
 *
 *   `<id>/version/<tag>-files.json.gz`
 *
 * The body is a JSON array of exactly the entries `manifest.json` serves (each built by the route's
 * own entry builder, so the #2118 checksum repair and the stable `bytes_url` apply), stored with
 * `Content-Type: application/json` and `Content-Encoding: gzip`. Its metadata names what it was
 * built from: `source-etag` (the version manifest's ETag), `format` ({@link FULL_MANIFEST_FORMAT};
 * bump it whenever the entry shape changes, as `manifest-json-cache.ts` does for its own copies),
 * and `data-origin` (the origin baked into every `bytes_url`). A stored list whose metadata does
 * not match the current manifest, format and origin is rebuilt, so a re-pull, a checksum repair or
 * a scrub that rewrites the manifest needs no code of its own here.
 *
 * WHEN. Lazily, by the route that serves it, never by the manifest sweep or at publication: the
 * first request for a version builds it, and every later request answers from the stored object
 * after one HEAD of that object and one conditional GET of the manifest (304: still current). Concurrent first requests on
 * one isolate share one build ({@link sharedBuild}); across isolates the builds are identical and
 * the last write wins.
 *
 * HOW. One streaming pass over the manifest: each entry is serialized and written into a gzip
 * stream as it arrives, and only the compressed bytes are kept (about a tenth of the JSON). The
 * scan waits for the compressor before it reads the next chunk, so what is held besides the
 * compressed output is one manifest chunk's worth of JSON. A document with a second `files` member
 * restarts the stream (the scanner's `reset`, which is how `JSON.parse` keeps only the last one).
 * Keys must strictly ascend in code point order, as the publication pipeline writes them: that is what proves, in
 * one pass and without a set of every path, that no path is listed twice. A manifest whose keys do
 * not ascend is refused rather than served with a duplicate.
 *
 * Nothing here decides visibility: the route gates the request (published, public, version
 * exists) before it calls this module, and the answer is a short-lived signed redirect.
 */

import {
  type StorageRoot,
  storageRootDatasetId,
  versionKey,
} from "../../../shared/storage-location.js";
import type { PublicManifestEntry } from "./data-router";
import { toVersionTag } from "./data-router";
import type { ManifestFile } from "./manifest";
import { type FilesVisitor, type ScanResult, scanManifestStream } from "./manifest-scan";
import {
  type PresignedUrlOptions,
  assertValidS3Key,
  createS3Client,
  fetchManifestObject,
  fetchS3Object,
} from "./s3";

/** Names the entry shape a stored list holds. Bump it when that shape changes. */
export const FULL_MANIFEST_FORMAT = "v1";

/**
 * How long the signed redirect to a stored list is good for: 300 seconds, the bound ADR "The data
 * plane brokers git-tracked files under manifest capability" sets on how long an answer may
 * outlive a visibility change.
 */
export const FULL_MANIFEST_SIGNED_SECONDS = 300;

/** The S3 key of a version's stored full list. */
export function fullManifestKey(root: StorageRoot, version: string): string {
  return versionKey(root, `${toVersionTag(version)}-files.json.gz`);
}

/** Serialized entries are handed to the compressor in pieces of about this many characters. */
const FLUSH_CHARS = 64 * 1024;

/** Turns one manifest entry into the public entry `manifest.json` would serve for it. */
export type EntryBuilder = (path: string, file: ManifestFile) => PublicManifestEntry;

/** What one build produced: the gzipped list, or the reason the manifest cannot have one. */
export type BuildResult =
  | { kind: "built"; body: Uint8Array; entries: number }
  /** A key that does not strictly ascend from the one before it. */
  | { kind: "unordered"; at: string }
  /** An entry the entry builder could not turn into a public entry (a `null`, say). */
  | { kind: "bad_entry"; at: string; message: string }
  | Exclude<ScanResult, { kind: "ok" }>;

/**
 * A gzip stream that keeps only its output. Writes are queued; `settled` resolves once every
 * write so far has been compressed, which is what the scan waits on between chunks.
 */
class GzipSink {
  private readonly writer: ReturnType<CompressionStream["writable"]["getWriter"]>;
  private readonly collected: Promise<Uint8Array[]>;
  private last: Promise<void> = Promise.resolve();
  private failure: unknown = null;

  constructor() {
    const gzip = new CompressionStream("gzip");
    this.writer = gzip.writable.getWriter();
    this.collected = (async () => {
      const chunks: Uint8Array[] = [];
      const reader = gzip.readable.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return chunks;
        chunks.push(value);
      }
    })();
    // Never left unhandled: an aborted sink's output is never asked for.
    this.collected.catch(() => {});
  }

  write(text: string): void {
    const written = this.writer.write(new TextEncoder().encode(text));
    written.catch((err) => {
      this.failure ??= err;
    });
    this.last = written.catch(() => {});
  }

  async settled(): Promise<void> {
    await this.last;
    if (this.failure !== null) throw this.failure;
  }

  async close(): Promise<Uint8Array> {
    await this.settled();
    await this.writer.close();
    const chunks = await this.collected;
    let length = 0;
    for (const c of chunks) length += c.byteLength;
    const out = new Uint8Array(length);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }

  abort(): void {
    this.writer.abort("full-manifest build restarted").catch(() => {});
  }
}

/**
 * A UTF-16 code unit, moved so that comparing moved units orders strings by code point: a
 * surrogate (U+D800 to U+DFFF, half of a character above U+FFFF) sorts after U+E000 to U+FFFF.
 */
function codePointOrderUnit(unit: number): number {
  if (unit >= 0xd800 && unit <= 0xdfff) return unit + 0x2000;
  if (unit >= 0xe000) return unit - 0x800;
  return unit;
}

/**
 * Is `a` before `b` in code point order, the order a manifest writer that sorts by character
 * (Python's `sorted`, for one) produces? JavaScript's `<` compares UTF-16 code units, which puts a
 * character above U+FFFF before one in U+E000 to U+FFFF.
 */
export function codePointLess(a: string, b: string): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return codePointOrderUnit(x) < codePointOrderUnit(y);
  }
  return a.length < b.length;
}

/**
 * The scan's visitor: every entry, in document order, serialized into the gzip sink. It never
 * holds an entry past `value`, and it holds serialized text only until {@link FLUSH_CHARS}.
 */
export class FullListWriter implements FilesVisitor {
  private sink: GzipSink | null = null;
  private pending = "";
  private previous: string | null = null;
  private count = 0;
  private unorderedAt: string | null = null;
  private badEntry: { at: string; message: string } | null = null;

  constructor(private readonly entryOf: EntryBuilder) {}

  /** A `files` member starts: whatever an earlier one produced is dropped. */
  reset(): void {
    this.sink?.abort();
    this.sink = new GzipSink();
    this.pending = "";
    this.previous = null;
    this.count = 0;
    this.unorderedAt = null;
    this.badEntry = null;
  }

  key(path: string): boolean {
    if (this.stopped()) return false;
    if (this.previous !== null && !codePointLess(this.previous, path)) {
      this.unorderedAt = path;
      this.abandon();
      return false;
    }
    this.previous = path;
    return true;
  }

  value(path: string, value: unknown): void {
    if (this.stopped() || this.sink === null) return;
    let entry: string;
    try {
      entry = JSON.stringify(this.entryOf(path, value as ManifestFile));
    } catch (err) {
      // Kept as a verdict rather than thrown from inside the scan, where it would look like a
      // body that broke off mid-read.
      this.badEntry = { at: path, message: err instanceof Error ? err.message : String(err) };
      this.abandon();
      return;
    }
    this.pending += this.count === 0 ? `[${entry}` : `,${entry}`;
    this.count++;
    if (this.pending.length >= FLUSH_CHARS) this.flush();
  }

  /** Called between manifest chunks: hand what is pending over, and wait for the compressor. */
  async drain(): Promise<void> {
    if (this.sink === null) return;
    this.flush();
    await this.sink.settled();
  }

  /** The finished list, once the scan has accepted the document. */
  async finish(): Promise<BuildResult> {
    if (this.unorderedAt !== null) return { kind: "unordered", at: this.unorderedAt };
    if (this.badEntry !== null) return { kind: "bad_entry", ...this.badEntry };
    // A scan that accepted the document called `reset` at its (last) `files` member.
    const sink = this.sink ?? new GzipSink();
    this.sink = sink;
    this.pending += this.count === 0 ? "[]" : "]";
    this.flush();
    return { kind: "built", body: await sink.close(), entries: this.count };
  }

  /** Release the compressor after a scan that did not finish. */
  abandon(): void {
    this.sink?.abort();
    this.sink = null;
    this.pending = "";
  }

  private stopped(): boolean {
    return this.unorderedAt !== null || this.badEntry !== null;
  }

  private flush(): void {
    if (this.pending === "" || this.sink === null) return;
    this.sink.write(this.pending);
    this.pending = "";
  }
}

/** Build the gzipped list from a manifest body, in one streaming pass. */
export async function buildFullList(
  body: ReadableStream<Uint8Array>,
  entryOf: EntryBuilder,
): Promise<BuildResult> {
  const writer = new FullListWriter(entryOf);
  let scanned: ScanResult;
  try {
    scanned = await scanManifestStream(body, writer, () => writer.drain());
  } catch (err) {
    writer.abandon();
    throw err;
  }
  if (scanned.kind !== "ok") {
    writer.abandon();
    return scanned;
  }
  return writer.finish();
}

/** What a stored list says about itself, from its object metadata. */
export interface StoredListMeta {
  sourceEtag: string | null;
  format: string | null;
  dataOrigin: string | null;
}

/**
 * HEAD the stored list. Returns null on 404 and throws on a refusal or other failure.
 * The route answers a failed HEAD as transient.
 */
export async function headStoredList(
  s3: PresignedUrlOptions,
  key: string,
): Promise<StoredListMeta | null> {
  const res = await fetchS3Object(s3, key, { method: "HEAD" });
  await res.body?.cancel().catch(() => {});
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HEAD of the stored file list answered HTTP ${res.status}`);
  return {
    sourceEtag: res.headers.get("x-amz-meta-source-etag"),
    format: res.headers.get("x-amz-meta-format"),
    dataOrigin: res.headers.get("x-amz-meta-data-origin"),
  };
}

/**
 * Store a built list with the metadata that dates it. Returns the status S3 answered; throws when
 * the request could not be made or sent (a network fault).
 */
export async function putStoredList(
  s3: PresignedUrlOptions,
  key: string,
  body: Uint8Array,
  meta: { sourceEtag: string; dataOrigin: string },
): Promise<number> {
  const origin = (s3.endpointUrl ?? `https://${s3.bucket}.s3.${s3.region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  assertValidS3Key(key);
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  const signed = await createS3Client(s3).sign(`${origin}/${encodedKey}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
      "x-amz-meta-source-etag": meta.sourceEtag,
      "x-amz-meta-format": FULL_MANIFEST_FORMAT,
      "x-amz-meta-data-origin": meta.dataOrigin,
    },
    body,
  });
  const res = await fetch(signed);
  await res.body?.cancel().catch(() => {});
  return res.status;
}

/** What {@link ensureFullList} found. */
export type EnsureOutcome =
  /** The stored list is current, or was just built and stored. */
  | { kind: "ready"; key: string; built: boolean }
  /** No manifest for this version: S3 reports it missing. */
  | { kind: "absent" }
  /** S3 could not say: a HEAD or manifest read that failed or broke off. A transient condition. */
  | { kind: "unavailable"; detail: string }
  /**
   * The list was not stored. `transient` when S3 answered a 5xx or the PUT could not be sent (a
   * network fault); otherwise a refusal a retry will not change: S3 answered another status, or
   * the key is not one S3 can be asked for. `status` is what S3 answered, null when it answered
   * nothing.
   */
  | { kind: "store_failed"; transient: boolean; status: number | null; detail: string }
  /**
   * The manifest cannot be listed: its keys do not strictly ascend (so a path could be listed
   * twice), an entry is not one the entry builder accepts, or the document is not a manifest.
   * Refused, never served partial, and never reported as a version that is not published.
   */
  | { kind: "refused"; reason: string };

/**
 * How long a request waits on a build, and how old a build may be and still be joined: 30 seconds,
 * the default CPU budget of one invocation. A build that has not settled by then has stalled (its
 * manifest stopped arriving, or the request that started it was cancelled), so a request waiting on
 * it answers 503 with `Retry-After` and a later one starts a build of its own.
 */
export const FULL_LIST_BUILD_DEADLINE_MS = 30_000;

let deadlineMs = FULL_LIST_BUILD_DEADLINE_MS;

/** Test seam: a shorter deadline, so a test can reach the deadline path; `null` restores it. */
export function setFullListDeadlineForTests(ms: number | null): void {
  deadlineMs = ms ?? FULL_LIST_BUILD_DEADLINE_MS;
}

/** A build in flight, and when it started. */
interface Flight {
  promise: Promise<EnsureOutcome>;
  startedAt: number;
}

/** One in-flight build per (dataset, version, source ETag, data origin) on this isolate. */
const inFlight = new Map<string, Flight>();

/** Builds currently in flight on this isolate; for tests. */
export function fullListBuildsInFlight(): number {
  return inFlight.size;
}

/**
 * Join the build in flight under `key`, or start one. A build older than the deadline is never
 * joined: it is replaced, and its own completion then leaves the replacement's entry alone. A
 * started build is handed to `defer` (`executionCtx.waitUntil` in a Worker), so it runs to the end
 * even when the request that started it goes away, and the requests that joined it are answered.
 */
function joinOrStart(
  key: string,
  build: () => Promise<EnsureOutcome>,
  defer: ((work: Promise<unknown>) => void) | undefined,
): { flight: Flight; mine: boolean } {
  const now = Date.now();
  const existing = inFlight.get(key);
  if (existing && now - existing.startedAt < deadlineMs) return { flight: existing, mine: false };
  const flight: Flight = { startedAt: now, promise: Promise.resolve({ kind: "absent" }) };
  flight.promise = build().finally(() => {
    if (inFlight.get(key) === flight) inFlight.delete(key);
  });
  inFlight.set(key, flight);
  defer?.(flight.promise.catch(() => {}));
  return { flight, mine: true };
}

/** The build's outcome, or `unavailable` once the build is older than the deadline. */
async function awaitFlight(flight: Flight): Promise<EnsureOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<EnsureOutcome>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          kind: "unavailable",
          detail: `the build did not finish within ${deadlineMs} ms of starting`,
        }),
      Math.max(0, flight.startedAt + deadlineMs - Date.now()),
    );
  });
  try {
    return await Promise.race([flight.promise, expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Make sure `<id>/version/<tag>-files.json.gz` is current for the manifest S3 holds now, building
 * and storing it when it is missing or stale. Freshness costs one HEAD of the stored list and one
 * GET of the manifest made conditional on the ETag the list was built from: a 304 means the list
 * is current and nothing is scanned; a 200 means it is not, and that very body is the one built
 * from.
 */
export async function ensureFullList(args: {
  s3: PresignedUrlOptions;
  root: StorageRoot;
  version: string;
  dataOrigin: string;
  entryOf: EntryBuilder;
  /** `executionCtx.waitUntil` in a Worker: a build outlives the request that started it. */
  defer?: (work: Promise<unknown>) => void;
}): Promise<EnsureOutcome> {
  const { s3, root, version, dataOrigin } = args;
  const datasetId = storageRootDatasetId(root);
  const key = fullManifestKey(root, version);
  // A key S3 cannot be asked for is permanent: checked once, before any request, so it is never
  // mistaken for a transient fault of the HEAD or the PUT that would otherwise throw on it.
  try {
    assertValidS3Key(key);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { kind: "store_failed", transient: false, status: null, detail };
  }

  let stored: StoredListMeta | null;
  try {
    stored = await headStoredList(s3, key);
  } catch (err) {
    return { kind: "unavailable", detail: err instanceof Error ? err.message : String(err) };
  }
  const reusable =
    stored !== null &&
    stored.sourceEtag !== null &&
    stored.sourceEtag !== "" &&
    stored.format === FULL_MANIFEST_FORMAT &&
    stored.dataOrigin === dataOrigin
      ? stored.sourceEtag
      : null;

  let fetched: Awaited<ReturnType<typeof fetchManifestObject>>;
  try {
    fetched = await fetchManifestObject(
      s3,
      root,
      toVersionTag(version),
      reusable !== null ? { ifNoneMatch: reusable } : undefined,
    );
  } catch (err) {
    return { kind: "unavailable", detail: err instanceof Error ? err.message : String(err) };
  }
  if (fetched.kind === "not_modified") return { kind: "ready", key, built: false };
  if (fetched.kind === "absent") return { kind: "absent" };
  if (fetched.kind === "unavailable") {
    return {
      kind: "unavailable",
      detail: fetched.reason === "signed-fallback-refused" ? fetched.cause : fetched.reason,
    };
  }

  const response = fetched.response;
  const sourceEtag = response.headers.get("ETag") ?? "";
  const body = response.body;
  if (body === null) return { kind: "refused", reason: "the manifest answered with no body" };
  const flightKey = `${datasetId}\n${toVersionTag(version)}\n${sourceEtag}\n${dataOrigin}`;
  const { flight, mine } = joinOrStart(
    flightKey,
    async (): Promise<EnsureOutcome> => {
      let result: BuildResult;
      try {
        result = await buildFullList(body, args.entryOf);
      } catch (err) {
        // The manifest broke off mid-read: S3 could not say.
        return { kind: "unavailable", detail: err instanceof Error ? err.message : String(err) };
      }
      if (result.kind === "unordered") {
        return { kind: "refused", reason: `its keys do not strictly ascend at ${result.at}` };
      }
      if (result.kind === "bad_entry") {
        return { kind: "refused", reason: `its entry ${result.at} is unusable: ${result.message}` };
      }
      if (result.kind === "malformed") {
        return { kind: "refused", reason: `the manifest is not valid JSON: ${result.message}` };
      }
      if (result.kind === "no_files") {
        return { kind: "refused", reason: "the manifest has no usable files member" };
      }
      let status: number;
      try {
        status = await putStoredList(s3, key, result.body, { sourceEtag, dataOrigin });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return { kind: "store_failed", transient: true, status: null, detail };
      }
      if (status < 200 || status > 299) {
        return {
          kind: "store_failed",
          transient: status >= 500,
          status,
          detail: `S3 answered the PUT with HTTP ${status}`,
        };
      }
      console.log(
        `[data] files.json.gz built dataset=${datasetId} version=${version} entries=${result.entries} gzip_bytes=${result.body.byteLength}`,
      );
      return { kind: "ready", key, built: true };
    },
    args.defer,
  );
  // A request that joined another's build never reads its own body: it lets it go first.
  if (!mine) await body.cancel().catch(() => {});
  return awaitFlight(flight);
}
