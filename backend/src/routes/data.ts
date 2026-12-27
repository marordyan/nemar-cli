/**
 * data.nemar.org route (epic #449).
 *
 * Public, anonymous HTTPS access to every published dataset, BIDS-shaped.
 * The same sub-app is reachable via two paths:
 *
 *   - https://data.nemar.org/<id>/<version>/...        (custom domain, production)
 *   - https://api.nemar.org/data/<id>/<version>/...    (mount, all envs incl. workers.dev dev)
 *
 * Private/unpublished datasets are not exposed here -- those stay on the
 * existing nemar-cli + git-annex flow.
 */

import { type Context, Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import {
  FULL_MANIFEST_FILE,
  PUBLISHED_FILE_MISSING_ERROR,
  fullManifestPath,
} from "../../../shared/contract/data-plane";
import { type StorageRoot, storageRootDatasetId } from "../../../shared/storage-location";
import { checkDataMissBudget } from "../middleware/rateLimit";
import { withErrorReason } from "../middleware/server-errors";
import { recordAccess } from "../services/access-metrics";
import { CONCEPT_DOI_SQL } from "../services/anonymity";
import { shouldSkipArchive } from "../services/archive-policy";
import {
  CHUNK_GETS_USED_HEADER,
  CHUNK_GET_BUDGET_HEADER,
  MAX_SERVABLE_CHUNKS,
  resolveAnnexDelivery,
} from "../services/chunked-delivery";
import { readPipelineExtensions } from "../services/compute-pipeline-progress";
import {
  type CatalogIndexBuildResult,
  type CatalogIndexRow,
  type DatasetRowForMetadata,
  type DatasetVersionRow,
  type ManifestDigest,
  PUBLIC_DATASET_VERSIONS_SQL,
  type PublicManifestEntry,
  type ResolvedVersion,
  type VersionPickerEntry,
  bidsPathAfterMount,
  buildBytesUrl,
  buildCatalogIndexPayload,
  buildContentDisposition,
  buildDatasetMetadataFromDigest,
  buildLandingPayload,
  buildRedirectUrl,
  contentTypeForBidsPath,
  diffRemovedSinceResolved,
  encodeBidsPath,
  findLastSeenVersionBy,
  pickResponseFormat,
  renderCatalogIndexHtml,
  renderDatasetLandingHtml,
  renderIndexHtml,
  renderTombstone404Html,
  resolveQaPath,
  resolveVersion,
  toHttpDate,
  toVersionTag,
  versionExists,
} from "../services/data-router";
import { parseNemarMetadata } from "../services/datacite";
import { isValidDatasetId } from "../services/datasetId";
import { resolveDataBaseOrigin } from "../services/environment";
import {
  type EntryBuilder,
  FULL_MANIFEST_SIGNED_SECONDS,
  ensureFullList,
} from "../services/full-manifest";
import {
  gitFileCacheKey,
  matchGitFileCache,
  scheduleGitFileCacheWrite,
} from "../services/git-file-cache";
import { ORG_NAME } from "../services/github";
import { getDatasetsToken } from "../services/github-auth";
import { fetchGitTrackedFile } from "../services/github/git-file-broker";
import { resolveHostRoute } from "../services/host-routing";
import { type ManifestFile, repairStoredChecksum } from "../services/manifest";
import {
  type ManifestJsonCacheHit,
  manifestJsonCacheKey,
  matchManifestJsonCache,
  scheduleManifestJsonCacheWrite,
} from "../services/manifest-json-cache";
import type { PathIndexTiming } from "../services/manifest-path-index";
import {
  ContainsPathQuery,
  DigestQuery,
  EntriesQuery,
  EntryCountQuery,
  type ManifestQuery,
} from "../services/manifest-queries";
import type { ManifestHeader } from "../services/manifest-scan";
import {
  type ManifestCache,
  type ManifestRead,
  type ManifestReadSource,
  type ManifestSource,
  type PathAnswerLookup,
  readManifest,
  rememberManifestAnswer,
  rememberPathAnswer,
  resolvePathRead,
} from "../services/manifest-source";
import { DatasetNotPublicError, buildPageBundle } from "../services/page-bundle";
import { loadPublicGate, resolveVersionCached } from "../services/public-gate";
import {
  type ManifestUnavailable,
  S3ReadError,
  generatePresignedGetUrl,
  isS3ReadRefusal,
  loadRecordsWithEtag,
  loadSummary,
  resolveArchiveKey,
  s3OptionsFromEnv,
} from "../services/s3";
import type { Bindings, Variables } from "../types/bindings";
import { qualityHandler } from "./quality";

export const dataRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();

/**
 * The dataset root's own gate: the public-readable D1 row with the archive columns its landing
 * payload shows. Never cached (ADR 0173 caches only the gate answer, in `loadPublicGate`), so an
 * archive write needs no purge. Collapses every reject reason into the same `null` return so the
 * route cannot leak whether a private dataset exists. The invocation log records each kept 404
 * (logs are sampled); the reason is deliberately not logged per request (#2634).
 */
async function loadPublishedDatasetWithArchive(env: Bindings, datasetId: string) {
  if (!isValidDatasetId(datasetId)) return null;
  const row = await env.DB.prepare(
    // archive_checked_at (#1514) is when the archive was last confirmed
    // ready/skipped (sweep_stamps.archive_checked_at); buildLandingPayload
    // uses it to tell a latest-version-current 'ready' from one that
    // predates a newer published version.
    `SELECT dataset_id, visibility, archive_status, archive_size, archive_skip_reason,
            json_extract(sweep_stamps, '$.archive_checked_at') AS archive_checked_at
       FROM datasets WHERE dataset_id = ?`,
  )
    .bind(datasetId)
    .first<{
      dataset_id: string;
      visibility: string;
      archive_status: string | null;
      archive_size: number | null;
      archive_skip_reason: string | null;
      archive_checked_at: string | null;
    }>();
  if (!row || row.visibility !== "public") return null;
  return row;
}

/**
 * The Workers Cache API where there is one. `bun test` has none, so the
 * route suites run uncached unless a test installs a cache on
 * `globalThis.caches` (the seam the rate-limiter suites already use).
 */
function edgeCache(): ManifestCache | null {
  const storage = (globalThis as { caches?: { default?: ManifestCache } }).caches;
  return storage?.default ?? null;
}

/** Hands work to `executionCtx.waitUntil`, so it can outlive the response. */
type Defer = (work: Promise<unknown>) => void;

/**
 * The request's `waitUntil`, or undefined where there is no execution context
 * (Hono throws on `c.executionCtx` then, which is what `app.request` without
 * one gives the route suites). The edge-cache write uses it so a slow or
 * wedged `cache.put` never holds a response back.
 */
function deferOf(c: Context<{ Bindings: Bindings; Variables: Variables }>): Defer | undefined {
  try {
    const ctx = c.executionCtx;
    return (work) => ctx.waitUntil(work);
  } catch {
    return undefined;
  }
}

/**
 * Millisecond durations for `Server-Timing` on a data-plane FILE response
 * (#1516): the D1 visibility-and-version gate, the manifest read that
 * resolved the path, the brokered-file edge-cache lookup, and the upstream
 * GitHub fetch when the cache did not answer. Not every stage applies to
 * every response -- an annexed file never touches the git-file cache or
 * GitHub upstream (plain objects return 302; chunked objects read from S3),
 * and a cache hit never touches `upstream` -- so each field is
 * optional and only the stages that actually ran are reported.
 *
 * This exists so production uplift from the cache can be measured from
 * outside (`curl -w`, a browser's network panel) without a deploy that adds
 * logging first, per the issue this closes. It carries only durations: no
 * URL, no dataset id, no header or credential, so it is safe on every
 * response regardless of the dataset's visibility.
 */
interface FileTiming {
  gate?: number;
  manifest?: number;
  /**
   * Which tier answered the manifest read (#1494 amendment): `"memo"` and
   * `"fresh"` never asked S3, `"revalidated"` got a 304, `"rewrite"` got a
   * fresh 200 (or there was no usable copy at all), and `"answer"` is the
   * per-path answer cache (ADR 0150, item 5), which skipped the scan after
   * the window or a 304 vouched for the ETag. Only set alongside
   * `manifest`, and only reported when there is one -- this is what makes the
   * trust window's effect visible from outside without a deploy that adds
   * logging first, the same reason `Server-Timing` exists here at all.
   */
  manifestDesc?: ManifestReadSource;
  index?: number;
  indexDesc?: string;
  buildScheduled?: boolean;
  cache?: number;
  upstream?: number;
}

/** `null` when nothing was timed, so a caller can skip the header entirely. */
function serverTimingHeader(t: FileTiming): string | null {
  const parts: string[] = [];
  for (const key of ["gate", "manifest", "index", "cache", "upstream"] as const) {
    const value = t[key];
    if (value === undefined) continue;
    const desc =
      key === "manifest" && t.manifestDesc
        ? `;desc="${t.manifestDesc}"`
        : key === "index" && t.indexDesc
          ? `;desc="${t.indexDesc}"`
          : "";
    parts.push(`${key};dur=${value.toFixed(1)}${desc}`);
  }
  if (t.buildScheduled) parts.push('build;desc="scheduled"');
  return parts.length > 0 ? parts.join(", ") : null;
}

/** Attach `Server-Timing` to `headers` in place, when there is anything to report. */
function applyServerTiming(headers: Headers, t: FileTiming): void {
  const header = serverTimingHeader(t);
  if (header) headers.set("Server-Timing", header);
}

/**
 * Read a version manifest and answer ONE question about it (#1502).
 *
 * This replaced `loadManifest`, which read the manifest whole and parsed it:
 * nm000281's is 43 MB, and every request for it exceeded the isolate's
 * memory. The manifest is now streamed through a scanner that keeps only what
 * `makeQuery`'s query asks for (`services/manifest-queries.ts`), from an edge
 * copy that S3 revalidates outside its 60-second trust window
 * (`services/manifest-source.ts`); inside that window, and on a per-isolate
 * answer memo hit, the read never asks S3 at all.
 *
 * The answer is three-way ({@link ManifestQueryResult}, #1507): `ok`,
 * `absent` on 404 or for a document with no usable `files`, and
 * `unavailable` on a 5xx, a network error, or a signed retry that fails or is
 * refused. The primary answers (manifest.json,
 * a file, a directory, HEAD) turn `unavailable` into {@link manifestUnavailable}'s
 * 503; the hot secondary call sites (the tombstone walk fans out up to 10
 * reads per 404, the "removed since" footer reads the prior version on every
 * directory render) still degrade to "no hint / no footer" on a transient S3
 * blip, not 503 a response whose own manifest was read.
 *
 * `queryDescriptor` names WHICH question is being asked (a path, a fixed word
 * for the whole-manifest digest), so a warm isolate can skip re-scanning the
 * manifest for a query it has already answered (#1494 amendment; the memo
 * itself lives in `manifest-source.ts`, keyed by dataset, version, the
 * manifest's own ETag and this string). Every call site below passes one;
 * there is no call site in this file that deliberately opts out, so a new one
 * added later should pass one too rather than silently missing the memo.
 *
 * `lookup` opts the read into the per-path answer cache (ADR 0150, item 5).
 * Only `fileOrIndexHandler`'s two `ResolvePathQuery` reads pass one, built by
 * `resolvePathRead` from the path that query normalized; every other call site
 * passes none and reads exactly as before.
 */
async function queryManifest<T>(
  env: Bindings,
  request: Request,
  root: StorageRoot,
  version: string,
  makeQuery: () => ManifestQuery<T>,
  queryDescriptor: string,
  defer: Defer | undefined,
  lookup?: PathAnswerLookup<T>,
): Promise<ManifestQueryResult<T>> {
  const datasetId = storageRootDatasetId(root);
  const source: ManifestSource = {
    s3: s3OptionsFromEnv(env),
    cache: edgeCache(),
    cacheOrigin: new URL(request.url).origin,
    waitUntil: defer,
    disablePathIndex: env.MANIFEST_PATH_INDEX_DISABLED === "1",
  };
  let read: ManifestRead<T>;
  try {
    read = await readManifest(source, root, version, makeQuery, queryDescriptor, lookup);
  } catch (err) {
    // A 5xx or a network error: S3 could not say, which is not absence.
    console.error(
      `[data] manifest unavailable dataset=${datasetId} version=${version} reason=read-failed:`,
      err instanceof Error ? err.message : String(err),
    );
    return { kind: "unavailable", reason: "read-failed" };
  }
  if (read.kind === "unavailable") {
    console.error(
      `[data] manifest unavailable dataset=${datasetId} version=${version} reason=${read.reason}`,
    );
    return read;
  }
  if (read.kind === "absent") return MANIFEST_ABSENT;
  if (read.kind === "malformed") {
    console.error(
      `[data] malformed manifest JSON dataset=${datasetId} version=${version}:`,
      read.message,
    );
    return MANIFEST_ABSENT;
  }
  if (read.kind === "no_files") {
    console.error(`[data] manifest missing 'files' object dataset=${datasetId} version=${version}`);
    return MANIFEST_ABSENT;
  }
  // Outside the try on purpose: an exception from ANSWERING (a manifest entry
  // that is `null`, say) is not a failed read, and it reaches the app's error
  // handler exactly as it did when the answer was computed from a parsed
  // manifest after loadManifest returned.
  const answer = read.query.finish(read.header);
  // Also outside the try, and after `finish()` succeeded: a memo write is
  // never this function's business to attempt on an answer that has not
  // proven itself real (see `rememberManifestAnswer`'s own doc comment).
  // Only possible when `read.etag` is non-null too: a memoized answer must
  // carry a real ETag (`ManifestRead.ok.etag` is only ever null when S3
  // answered without one, which `rememberManifestAnswer` cannot key by).
  if (read.memoKey !== null && read.etag !== null) {
    rememberManifestAnswer(read.memoKey, read.header, read.etag, answer);
  }
  // Likewise after `finish()`: a scan's answer, stored for the data center
  // only if it is a file (ADR 0150, item 5). The put goes to `waitUntil`, or
  // is waited for at most the stall bound, and never changes the answer.
  if (read.pathAnswerKey !== null && lookup) {
    await rememberPathAnswer(source, read.pathAnswerKey, read.header, lookup, answer);
  }
  return {
    kind: "ok",
    header: read.header,
    answer,
    etag: read.etag,
    source: read.source,
    ...(read.indexTiming ? { indexTiming: read.indexTiming } : {}),
    ...(read.buildScheduled ? { buildScheduled: true } : {}),
  };
}

/**
 * What {@link queryManifest} found (#1507), for any data-plane route that
 * reads a version manifest and has to tell its client which of three things
 * happened:
 *
 * - `ok`: the manifest was read and `answer` is the query's answer.
 * - `absent`: S3 said 404, or the document had no usable
 *   `files` (logged). The route's answer is a 404 ("Version not published"
 *   for the primary answers).
 * - `unavailable`: S3 could not say. `reason` is `read-failed` for a 5xx or
 *   a network error (a throw), or names the signed retry's failure or refusal.
 *   The manifest may well exist, so a
 *   primary answer is {@link manifestUnavailable}'s 503, never a 404 a client
 *   would treat as final; a secondary read (a hint, a footer) may treat it
 *   as "no hint" instead.
 */
export type ManifestQueryResult<T> =
  | {
      kind: "ok";
      header: ManifestHeader;
      answer: T;
      etag: string | null;
      source: ManifestReadSource;
      indexTiming?: PathIndexTiming;
      buildScheduled?: boolean;
    }
  | { kind: "absent" }
  | ManifestUnavailable
  | { kind: "unavailable"; reason: "read-failed" };

const MANIFEST_ABSENT = { kind: "absent" } as const;

/** Seconds a client waits before asking again after {@link manifestUnavailable}. */
export const MANIFEST_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

export const S3_UNAVAILABLE_HEADERS = {
  "Cache-Control": "no-store",
  "Retry-After": String(MANIFEST_UNAVAILABLE_RETRY_AFTER_SECONDS),
};

/**
 * The answer for a manifest S3 could not read ({@link ManifestQueryResult}'s
 * `unavailable`, #1507), following "A transient backend condition answers 503
 * with Retry-After": 503, `Retry-After`, `Cache-Control: no-store`, a JSON body
 * of the same shape as the D1 guard's, and the reason
 * `s3-manifest-unavailable` for `recordServerErrors`. Built fresh on every call
 * (a `Response` is single-use) and never written to the Cache API.
 */
export function manifestUnavailable(): Response {
  const retryAfter = MANIFEST_UNAVAILABLE_RETRY_AFTER_SECONDS;
  return withErrorReason(
    new Response(
      JSON.stringify({
        error: "Service Unavailable",
        message: "The version's file list could not be read from storage. Try again shortly.",
        retry_after: retryAfter,
      }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          ...S3_UNAVAILABLE_HEADERS,
        },
      },
    ),
    "s3-manifest-unavailable",
  );
}

/**
 * Everything `metadata.json` needs from the latest manifest, in one streaming
 * pass that never holds the manifest (#1502). When the stream cannot prove the
 * totals (see `DigestQuery`), they come back null and the catalog row answers
 * for them; the BIDS index and sessions are exact either way. Both departures
 * from a clean manifest are logged, because a manifest that triggers them is
 * one the pipeline did not write the usual way.
 *
 * `unavailable` (S3 could not say, #1507) is kept apart from `absent` so
 * metadata.json, which still serves without a digest (ADR 0005), can mark
 * that answer uncacheable.
 */
async function loadManifestDigest(
  env: Bindings,
  request: Request,
  root: StorageRoot,
  version: string,
  defer: Defer | undefined,
): Promise<
  Exclude<ManifestQueryResult<unknown>, { kind: "ok" }> | { kind: "ok"; digest: ManifestDigest }
> {
  const datasetId = storageRootDatasetId(root);
  const read = await queryManifest(
    env,
    request,
    root,
    version,
    () => new DigestQuery(),
    "digest",
    defer,
  );
  if (read.kind !== "ok") return read;
  const { digest, unproven, excludedSizes } = read.answer;
  if (unproven !== null) {
    console.warn(
      `[data] metadata.json: ${unproven}; total_files and size_bytes come from the catalog row dataset=${datasetId} version=${version}`,
    );
  }
  if (excludedSizes > 0) {
    console.warn(
      `[data] metadata.json: ${excludedSizes} manifest entries have a size that is not a non-negative integer; counted in total_files, left out of size_bytes dataset=${datasetId} version=${version}`,
    );
  }
  return { kind: "ok", digest };
}

/**
 * Extra fields attached to a file 404. Always includes `version` and
 * `path` so a JSON consumer can self-describe the response without
 * re-parsing the request URL. When the path was removed in a recent
 * prior version, the `reason` + `last_seen_*` fields point the
 * consumer at the URL that still serves the bytes.
 */
interface FileNotFoundPayload {
  version: string;
  path: string;
  reason?: "removed" | "not_latest_version" | "archive_skipped";
  last_seen_version?: string;
  last_seen_url?: string;
  /** #1518: set alongside reason: "not_latest_version" -- the version whose
   *  archive is actually retained. */
  latest_version?: string;
  /** #1518: where to get this version's files instead of a zip. */
  browse_url?: string;
}

/** The 503 body for a fault while checking whether an archive can be served
 *  (a D1 read or the S3 HEAD): the client should retry, not treat the archive
 *  as absent. */
const ARCHIVE_CHECK_FAILED_MESSAGE = "Unable to check archive availability";

function notFound(message: string, payload?: FileNotFoundPayload, noStore = false) {
  const body = payload ? { error: message, ...payload } : { error: message };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  // The JSON-artifact handlers (summary/records) opt into no-store on their
  // "dataset/version not found" early-exits so those 404s are never CDN-pinned
  // while the version row or artifact is still being written asynchronously
  // after a publish (matching the artifact-not-found path in the same handlers).
  if (noStore) headers["Cache-Control"] = "no-store";
  return new Response(JSON.stringify(body), { status: 404, headers });
}

/** A manifest-named file is not absent when its backing object is missing. */
function manifestObjectMissing(datasetId: string): Response {
  return new Response(
    JSON.stringify({ error: PUBLISHED_FILE_MISSING_ERROR, dataset_id: datasetId }),
    {
      status: 502,
      headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
    },
  );
}

/**
 * 404 for a file path that takes content negotiation into account.
 *
 * - Accept: text/html -> friendly HTML page, with the last-seen URL when known.
 * - everything else -> JSON, with `reason: "removed"` + `last_seen_*` when known.
 *
 * The "what does an absent path mean?" decision is shared between JSON
 * and HTML callers, so the format pick happens once at the route boundary
 * and the rest of the handler is shape-agnostic.
 */
function fileNotFound(args: {
  request: Request;
  datasetId: string;
  version: string;
  path: string;
  lastSeen: { version: string; href: string } | null;
}): Response {
  const { request, datasetId, version, path, lastSeen } = args;
  const accept = request.headers.get("accept");
  const formatParam = new URL(request.url).searchParams.get("format");
  const fmt = pickResponseFormat({ accept, formatParam });

  if (fmt === "html") {
    const html = renderTombstone404Html({ datasetId, version, path, lastSeen });
    return new Response(html, {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  if (lastSeen) {
    return notFound("File not found", {
      version,
      path,
      reason: "removed",
      last_seen_version: lastSeen.version,
      last_seen_url: lastSeen.href,
    });
  }
  return notFound("File not found", { version, path });
}

function parseChecksum(checksum: string): { algorithm: string; value: string } {
  const colon = checksum.indexOf(":");
  if (colon === -1) return { algorithm: "unknown", value: checksum };
  return { algorithm: checksum.slice(0, colon), value: checksum.slice(colon + 1) };
}

function chunkGetBudgetFromRequest(request: Request): number | undefined {
  const raw = request.headers.get(CHUNK_GET_BUDGET_HEADER);
  if (raw === null) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(raw)) return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? Math.min(parsed, MAX_SERVABLE_CHUNKS) : 0;
}

function withChunkGetUsage(request: Request, response: Response, used: number): Response {
  if (!request.headers.has(CHUNK_GET_BUDGET_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.set(CHUNK_GETS_USED_HEADER, String(used));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The public base a dataset's data-plane URLs hang off, for links this route
 * writes into a body. On the data host the worker fork rewrites the path to
 * `/data/<rest>` before this route sees it, so `request.url` carries a mount the
 * public URL does not have: the base is the bare origin. Anywhere else the base
 * keeps the mount the api serves the data routes under (`/data`, or `/nemar/data`
 * through the api's second mount), read from the path's shape rather than by
 * locating the id, which the path may carry percent-encoded.
 */
function publicDataBase(request: Request, env: Bindings): string {
  const url = new URL(request.url);
  if (resolveHostRoute(url.hostname, env) === "data") return url.origin;
  return `${url.origin}${url.pathname.match(/^(\/nemar)?\/data(?=\/)/)?.[0] ?? ""}`;
}

/** Maximum entries held while one manifest response is built and serialized. */
export const MAX_MANIFEST_JSON_ENTRIES = 38_000;

/**
 * The refusal for a manifest over its bound. 413 because the refusal is about
 * size and is permanent for this version; a client should not retry it. It
 * names the two ways to enumerate the files that do scale: the whole list in
 * one gzipped document (`full_manifest_url`, #1506), and the per-directory JSON
 * listing, one directory per request.
 */
function manifestJsonTooLarge(
  request: Request,
  env: Bindings,
  datasetId: string,
  version: string,
  limit: number,
): Response {
  const base = publicDataBase(request, env);
  const listing = `${base}/${datasetId}/${encodeURIComponent(version)}/?format=json`;
  const fullList = `${base}/${fullManifestPath(datasetId, version)}`;
  return new Response(
    JSON.stringify({
      error: `This version has more than ${limit} files, which is more than manifest.json can list in one response. ${fullList} lists every file, with the same fields as manifest.json, as one gzipped JSON array. To browse it one directory at a time instead, ${listing} lists the top level, and each directory's URL with ?format=json lists that directory's own files and subdirectories.`,
      dataset_id: datasetId,
      version,
      limit,
      listing_url: listing,
      full_manifest_url: fullList,
    }),
    {
      status: 413,
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" },
    },
  );
}

/** ADR 0066's maximum downstream authorization-staleness window. */
const MANIFEST_JSON_CACHE_CONTROL = "public, max-age=300";

/** Entries whose stored checksum was re-derived or could not be, for one manifest build. */
interface ChecksumTally {
  repaired: number;
  malformed: number;
  firstMalformed: string | null;
}

/** Shared manifest fields, computed once for both annex and git-tracked files. */
function manifestEntryBase(
  env: Bindings,
  datasetId: string,
  version: string,
  path: string,
  file: ManifestFile,
  tally: ChecksumTally,
): Omit<PublicManifestEntry, "url"> {
  const parsed = parseChecksum(file.checksum);
  const checksum = repairStoredChecksum(parsed.algorithm, parsed.value, file.key);
  if (checksum.status === "repaired") tally.repaired++;
  if (checksum.status === "malformed") {
    tally.malformed++;
    tally.firstMalformed ??= path;
  }
  return {
    path,
    size: file.size,
    checksum_algorithm: parsed.algorithm,
    checksum: checksum.value,
    bytes_url: buildBytesUrl({
      datasetId,
      version,
      bidsPath: path,
      origin: resolveDataBaseOrigin(env),
    }),
  };
}

/**
 * Build the deterministic public manifest. `url` and `bytes_url` are the same
 * stable route for every entry, so the cached document carries no direct S3
 * capability and does not depend on bucket policy or chunk layout.
 */
function buildManifestEntries(
  env: Bindings,
  datasetId: string,
  version: string,
  files: Record<string, ManifestFile>,
): PublicManifestEntry[] {
  const tally: ChecksumTally = { repaired: 0, malformed: 0, firstMalformed: null };
  const entryOf = publicManifestEntryBuilder(env, datasetId, version, tally);
  const entries = Object.entries(files).map(([path, file]) => entryOf(path, file));
  reportChecksumTally(datasetId, version, tally);
  return entries;
}

/**
 * One `manifest.json` entry, built the one way both `manifest.json` and the stored full list
 * (`files.json.gz`, #1506) build it: the shared fields, with `url` equal to `bytes_url`.
 */
function publicManifestEntryBuilder(
  env: Bindings,
  datasetId: string,
  version: string,
  tally: ChecksumTally,
): EntryBuilder {
  return (path, file) => {
    const base = manifestEntryBase(env, datasetId, version, path, file, tally);
    return { ...base, url: base.bytes_url };
  };
}

/**
 * A stored digest with the wrong shape is repaired from its key when the key allows it (#2118);
 * one that cannot be is still served, so the entry stays listed, but it is reported here and not
 * left to a client's verification.
 */
function reportChecksumTally(datasetId: string, version: string, tally: ChecksumTally): void {
  if (tally.repaired > 0 || tally.malformed > 0) {
    console.error(
      `[data] MANIFEST CHECKSUM: dataset=${datasetId} version=${version} repaired=${tally.repaired} malformed=${tally.malformed}${tally.firstMalformed === null ? "" : ` first_malformed=${tally.firstMalformed}`}`,
    );
  }
}

/**
 * GET /<id>/<version>/manifest.json -> public file index.
 *
 * Every entry uses the stable, dataset/version/path route for both `url` and
 * `bytes_url`. The built document is a pure function of the source manifest,
 * so it is cached behind the visibility gate and revalidated against the
 * source manifest's ETag before ever answering from the cache
 * (`manifest-json-cache.ts`). That revalidation rides the entry-count query below
 * rather than a conditional GET of its own: the count query already goes
 * through the manifest trust window (`manifest-source.ts`), so a cache hit
 * confirmed within the window costs no S3 call at all, and a hit confirmed
 * past the window costs exactly the one conditional GET the count query
 * already pays to restamp the window for the read that would otherwise
 * follow it.
 */
async function manifestJsonHandler(
  env: Bindings,
  request: Request,
  datasetId: string,
  versionParam: string,
  defer: Defer | undefined,
): Promise<Response> {
  const dataset = await loadPublicGate(env, datasetId, defer);
  if (!dataset) return notFound("Dataset not found");

  const resolved = await resolveVersion(env.DB, datasetId, versionParam);
  if (!resolved.ok) return notFound("Version not found");

  const clientCacheControl = MANIFEST_JSON_CACHE_CONTROL;
  const cache = edgeCache();
  const cacheKey = manifestJsonCacheKey(new URL(request.url).origin, datasetId, resolved.version);
  const hit = cache ? await matchManifestJsonCache(cache, cacheKey) : null;
  const bound = MAX_MANIFEST_JSON_ENTRIES;

  // Count first, keeping nothing, so the refusal for an oversized manifest
  // costs what any other lookup costs, and so a cache hit's freshness is
  // confirmed by THIS query's own (windowed) ETag rather than a second S3
  // round trip. The second read is the one that answers on a miss, and it
  // enforces the bound itself, so a manifest rewritten between the two, or
  // one whose keys do not ascend (the count cannot rule out a repeated key
  // then), still cannot exceed it.
  const counted = await queryManifest(
    env,
    request,
    dataset.root,
    resolved.version,
    () => new EntryCountQuery(),
    "count",
    defer,
  );
  if (counted.kind === "unavailable") return manifestUnavailable();
  if (counted.kind === "absent") return notFound("Version not published");
  if (counted.answer.kind === "count" && counted.answer.count > bound) {
    return manifestJsonTooLarge(request, env, datasetId, resolved.version, bound);
  }

  if (hit && counted.etag !== null && counted.etag === hit.etag) {
    return new Response(hit.body, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": hit.clientCacheControl ?? clientCacheControl,
      },
    });
  }

  const read = await queryManifest(
    env,
    request,
    dataset.root,
    resolved.version,
    () => new EntriesQuery(bound),
    `entries:${bound}`,
    defer,
  );
  if (read.kind === "unavailable") return manifestUnavailable();
  if (read.kind === "absent") return notFound("Version not published");
  if (read.answer.kind === "over_limit") {
    return manifestJsonTooLarge(request, env, datasetId, resolved.version, bound);
  }

  const entries = buildManifestEntries(env, datasetId, resolved.version, read.answer.files);

  const body = JSON.stringify(entries);

  if (cache && read.etag) {
    await scheduleManifestJsonCacheWrite(
      { cache, key: cacheKey, etag: read.etag, body, clientCacheControl },
      defer,
    );
  }

  return new Response(body, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": clientCacheControl,
    },
  });
}

/**
 * Fetch every published version row for a dataset, newest-first.
 * Returns the same shape used by metadataJsonHandler and the landing
 * page. Empty array means "dataset exists but unpublished" *or* the D1
 * query threw -- callers cannot distinguish, by design.
 *
 * D1 errors are absorbed and returned as an empty array so that
 * directory listings and missing-path answers can still render when
 * their version picker, "removed since" footer, or tombstone hint is
 * unavailable. The landing page renders a "no published versions" notice.
 */
async function loadVersionRows(env: Bindings, datasetId: string): Promise<DatasetVersionRow[]> {
  try {
    const result = await env.DB.prepare(PUBLIC_DATASET_VERSIONS_SQL)
      .bind(datasetId)
      .all<DatasetVersionRow>();
    return result.results ?? [];
  } catch (err) {
    console.error(
      `[data] dataset_versions query failed dataset=${datasetId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}

/**
 * Ceiling on a git-tracked file the Worker will carry. Files above it answer
 * 410. The ceiling is far above any real BIDS sidecar and guards against
 * slips in the policy described in "The annex policy has one source, and
 * data may wear a metadata extension".
 */
const MAX_BROKERED_FILE_BYTES = 32 * 1024 * 1024;

/** Is this manifest entry carried by git rather than git-annex (ADR 0015)? */
export function isGitTrackedFile(file: ManifestFile): boolean {
  return file.key.startsWith("git:");
}

/** The data API page a `too_large_in_git` refusal points the client at. */
const DATA_API_DOCS_URL = "https://docs.nemar.org/platform/data-api/";

/** Is this a git-held entry above the broker ceiling (answered 410)? */
function isTooLargeInGit(file: ManifestFile): boolean {
  return isGitTrackedFile(file) && file.size > MAX_BROKERED_FILE_BYTES;
}

/**
 * The permanent refusal for a git-held file above the broker ceiling: 410,
 * never cached (the visibility gate ran first, and an edge-cached 410 would
 * outlive a private flip). GET and HEAD share status and headers; HEAD has no
 * body.
 */
function tooLargeInGit(
  where: { datasetId: string; version: string; bidsPath: string; size: number },
  head: boolean,
): Response {
  const { datasetId, version, bidsPath, size } = where;
  console.warn(
    `[data] too_large_in_git dataset=${datasetId} version=${version} path=${bidsPath} size=${size}`,
  );
  const body = head
    ? null
    : JSON.stringify({
        error:
          "This version keeps the file in git above the size the data host serves; a later version may annex it (ADR 0031).",
        reason: "too_large_in_git",
        dataset_id: datasetId,
        version,
        path: bidsPath,
        docs: DATA_API_DOCS_URL,
      });
  return new Response(body, {
    status: 410,
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
  });
}

/**
 * Serve a git-tracked file's bytes from the data plane itself.
 *
 * The visibility gate has already run in the caller, and it runs before this
 * function is ever reached: nothing here mints a token or touches GitHub for
 * a dataset the catalog will not serve. The two identifiers this uses are
 * both ours rather than the caller's -- the repo is the catalog row's
 * `dataset_id`, and the path and blob SHA come from the manifest entry the
 * resolver matched. A request cannot name a repo, a ref or a blob.
 *
 * Nothing caches by blob SHA. The edge caches this response under its request
 * URL, which is dataset- and version-scoped; a SHA-keyed entry would be
 * content-addressed and therefore shared between datasets, so an identical
 * `dataset_description.json` in a private dataset and a public one would be
 * one cache entry and the gate would be bypassed for whoever asked second.
 */
async function streamGitTrackedFile(args: {
  env: Bindings;
  datasetId: string;
  version: string;
  bidsPath: string;
  file: ManifestFile;
  createdIso: string;
  /**
   * Offered the verified bytes and the exact headers about to be sent,
   * ONLY on the buffered branch's 200 (#1516). Absent when there is no edge
   * cache to write to (`edgeCache()` returned null, e.g. `bun test` with no
   * `caches.default` installed).
   */
  cacheWrite?: (body: Uint8Array, headers: Headers) => Promise<void>;
}): Promise<Response> {
  const { env, datasetId, version, bidsPath, file, createdIso, cacheWrite } = args;

  // Read anonymously when no credential is CONFIGURED: a public repo serves
  // fine without one, and a local or preview deployment with no GitHub App
  // should not lose every metadata file. What must not happen is the
  // anonymous read then being mistaken for proof of absence -- GitHub answers
  // 404, not 403, for a repo the caller cannot see -- so the broker refuses
  // to report `absent` without a credential, and a mint FAILURE (as opposed
  // to no credentials at all) is reported rather than downgraded: during a
  // key rotation every git file in every dataset would otherwise 404 and log
  // itself as a data-integrity event.
  let token: string | null = null;
  try {
    token = await getDatasetsToken(env);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (env.GITHUB_APP_ID || env.GITHUB_ADMIN_PAT) {
      console.error(
        `[data] git-file broker could not mint a token dataset=${datasetId}: ${message}`,
      );
      return new Response(
        JSON.stringify({ error: "Upstream content host unavailable", dataset_id: datasetId }),
        {
          status: 503,
          headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
        },
      );
    }
    console.warn(`[data] no GitHub credential configured dataset=${datasetId}: ${message}`);
  }

  const outcome = await fetchGitTrackedFile({
    repo: datasetId,
    ref: version,
    path: bidsPath,
    // `key` is what `isGitTrackedFile` matched on; `checksum` carries the
    // same value today, but taking it from the field the branch was
    // decided by is what keeps them from drifting apart.
    blobSha: file.key.replace(/^git:/, ""),
    token,
    // Test seam, and the same shape ORCID_API_BASE uses: unset in production,
    // where the broker's own default (the real raw host) applies.
    rawBase: env.GITHUB_RAW_BASE,
  });

  if (outcome.kind === "absent") {
    // The manifest promised a blob GitHub does not have. That is a
    // data-integrity event, not a path absent from the manifest. Keep it
    // distinct from the 404 that the gather treats as an optional table.
    console.error(
      `[data] MANIFEST DRIFT: git blob absent dataset=${datasetId} version=${version} path=${bidsPath} sha=${file.checksum}`,
    );
    return manifestObjectMissing(datasetId);
  }

  if (outcome.kind === "unavailable") {
    console.error(
      `[data] git-file broker unavailable dataset=${datasetId} version=${version} path=${bidsPath}: ${outcome.message}`,
    );
    const headers = new Headers({
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
    });
    if (outcome.retryAfter) headers.set("Retry-After", outcome.retryAfter);
    return new Response(
      JSON.stringify({ error: "Upstream content host unavailable", dataset_id: datasetId }),
      { status: outcome.status, headers: headers },
    );
  }

  // A size that disagrees with the manifest means the tag moved under us, so
  // these are not the bytes the manifest describes. Refusing is the same rule
  // the CLI applies to a short write (#1402): a wrong-length file that looks
  // healthy is worse than an error.
  //
  // This is the FAST path, not the guarantee: it fires only when upstream
  // declared a length, and it does not on a real raw fetch. The runtime owns
  // `Accept-Encoding`, so the broker's `identity` request never reaches
  // GitHub, the raw host gzips, and workerd strips `Content-Length` when it
  // decodes (ADR 0066, amendment 2026-09-16). Nothing has been observed to
  // make this fire in production; it is kept because it is cheap, because it
  // would catch a mismatch before the body is read at all if a runtime or
  // host change ever restored the declaration, and because the unit suite
  // exercises it. The measurement below is what actually holds.
  const where = { datasetId, version, bidsPath, blobSha: file.key.replace(/^git:/, "") };
  if (outcome.contentLength !== null && outcome.contentLength !== file.size) {
    console.error(
      `[data] SIZE MISMATCH (upstream header) dataset=${datasetId} version=${version} path=${bidsPath} sha=${where.blobSha} source=${outcome.source} manifest=${file.size} upstream=${outcome.contentLength}`,
    );
    // Nothing will read this body. Cancelling releases the upstream
    // connection now rather than leaving it to the runtime.
    await outcome.body.cancel("upstream declared a length the manifest does not").catch(() => {});
    return new Response(JSON.stringify({ error: "Upstream content did not match the manifest" }), {
      status: 502,
      headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
    });
  }

  const outgoing = await sizeCheckedBody(outcome.body, file.size, bufferCeiling(env), where);
  if (outgoing.kind === "mismatch") {
    console.error(
      `[data] SIZE MISMATCH (buffered) dataset=${datasetId} version=${version} path=${bidsPath} sha=${where.blobSha} source=${outcome.source} manifest=${file.size} delivered=${outgoing.atLeast ? ">=" : ""}${outgoing.measured}`,
    );
    return new Response(JSON.stringify({ error: "Upstream content did not match the manifest" }), {
      status: 502,
      headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
    });
  }
  if (outgoing.kind === "content-mismatch") {
    // The right NUMBER of bytes and the wrong bytes: a same-size edit behind
    // a moved tag. Louder than a length mismatch, because a length mismatch
    // is usually an accident and this is a file whose content changed while
    // its identifier did not.
    console.error(
      `[data] CONTENT MISMATCH dataset=${datasetId} version=${version} path=${bidsPath} manifest_sha=${where.blobSha} upstream_sha=${outgoing.sha} source=${outcome.source} size=${file.size}`,
    );
    return new Response(JSON.stringify({ error: "Upstream content did not match the manifest" }), {
      status: 502,
      headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
    });
  }
  if (outgoing.kind === "unreadable") {
    console.error(
      `[data] git-file broker body failed mid-read dataset=${datasetId} version=${version} path=${bidsPath} sha=${where.blobSha} source=${outcome.source}: ${outgoing.message}`,
    );
    return new Response(
      // Its own sentence, not the `unavailable` branch's: "started sending
      // and stopped" is a different thing for a client to retry than "refused
      // us", and a mid-body drop is the most transient failure in this
      // function, so it gets the Retry-After that branch forwards.
      JSON.stringify({
        error: "Upstream content host dropped the transfer",
        dataset_id: datasetId,
      }),
      {
        status: 502,
        headers: {
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
          "Retry-After": "5",
        },
      },
    );
  }
  // Counted before the client finishes reading, so an aborted download still
  // counts as a full delivery. Closer than the redirect it replaces (which
  // could only ever record intent), and worth stating rather than
  // overclaiming.
  //
  // "The response is known to be a delivery" holds only on the BUFFERED
  // branch, where the length and the content have already been checked above.
  // On the streamed branch nothing has been read yet, so a body that later
  // fails `countedStream` has already been recorded here as `file.size`
  // delivered. Accepted because that branch is unreachable for any real
  // dataset (283 KB measured maximum against an 8 MB ceiling); revisit if it
  // stops being.
  recordAccess(env, {
    datasetId,
    source: "file",
    detail: `git-${outcome.source}`,
    bytes: file.size,
  });

  const headers = new Headers(fileResponseHeaders(file, createdIso, false));
  headers.set("Content-Type", contentTypeForBidsPath(bidsPath));
  // NOT immutable, and not a year. The content at this URL is immutable --
  // it is version-pinned and content-addressed -- but the AUTHORIZATION is
  // not: `applyDatasetVisibility` can take a dataset private, and it purges
  // only the dataset's gate key (ADR 0173), never its file URLs (a purge by
  // URL names every URL, up to 100 per request on the Free plan and sent 30
  // at a time by services/cloudflare.ts, and prefix purge is
  // Enterprise-only). A year-long `immutable` would
  // leave every shared cache serving a withdrawn dataset's participants and
  // sidecars to other readers, with no recovery and no revalidation. The
  // redirect this replaces bounded that at 300s; so does this.
  headers.set("Cache-Control", "public, max-age=300");
  // The raw host answered `Access-Control-Allow-Origin: *` on exactly these
  // bytes, and bytes_url invites a consumer to persist the URL. Moving the
  // host must not quietly revoke browser access for a notebook or a viewer
  // that is not on a nemar.org origin: this is anonymous public data and the
  // request carries no credentials.
  headers.set("Access-Control-Allow-Origin", "*");
  // A dataset is user-supplied content served from our own origin now. The
  // type is already an inert one from the allowlist; nosniff stops a browser
  // from deciding otherwise, and the sandbox CSP makes it inert even then.
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  // Declared only on the buffered branch, where the bytes are in hand and
  // have just been checked against the manifest. On the streamed branch it is
  // deliberately absent: a header set on a streamed body does not survive the
  // runtime (workerd sends it chunked and drops the header, measured on the
  // deployed worker), so setting one there would be a claim the response does
  // not carry rather than a fact about it. Pinned by a test asserting the
  // header is null above the ceiling -- without one, restoring the
  // unconditional set that #1420 shipped passes the whole suite.
  if (outgoing.kind === "buffered") {
    headers.set("Content-Length", String(outgoing.body.byteLength));
    // Cache exactly what is about to be sent -- same bytes, same headers --
    // so a hit is indistinguishable from a fresh fetch to the client. Never
    // offered for the streamed branch: above the buffer ceiling there is no
    // declared length either, and nothing here should encourage raising the
    // ceiling to grow the cache.
    if (cacheWrite) await cacheWrite(outgoing.body, headers);
  }
  return new Response(outgoing.body, { status: 200, headers });
}

/**
 * The cache-then-broker front door for a git-tracked file GET (#1516).
 *
 * Runs after the caller's visibility gate and manifest resolution. An entry
 * above the broker ceiling is refused before looking up its cached bytes.
 * A hit never mints a token and never reaches GitHub: the cached bytes
 * already passed the size and blob-SHA check the first time they
 * were fetched, and they are compared, on every use, against the manifest
 * entry (`file`, below) the caller already resolved for THIS request -- which
 * may itself have answered from the trust window or the per-isolate answer
 * memo rather than a fresh S3 read, never a fresh GitHub round trip either
 * way. That comparison is what makes a manifest rewrite (ADR 0072) a miss
 * rather than a stale answer.
 *
 * For entries within the ceiling, `timing` is mutated in place: `cache`
 * gets a value when there is an edge cache to ask (0 when there is none),
 * and `upstream` is set only when this fell through to `streamGitTrackedFile`.
 */
async function serveGitTrackedFile(args: {
  env: Bindings;
  request: Request;
  datasetId: string;
  version: string;
  bidsPath: string;
  file: ManifestFile;
  createdIso: string;
  defer: Defer | undefined;
  timing: FileTiming;
}): Promise<Response> {
  const { env, request, datasetId, version, bidsPath, file, createdIso, defer, timing } = args;
  if (isTooLargeInGit(file)) {
    return tooLargeInGit({ datasetId, version, bidsPath, size: file.size }, false);
  }

  const cache = edgeCache();
  const key = cache
    ? gitFileCacheKey(new URL(request.url).origin, datasetId, version, bidsPath)
    : null;

  if (cache && key) {
    const start = performance.now();
    const hit = await matchGitFileCache(cache, key, file);
    timing.cache = performance.now() - start;
    if (hit) {
      // Same accounting the served-from-GitHub path gets, under its own
      // detail so the observability dashboard can tell a cache hit from an
      // upstream fetch; the bytes delivered are identical either way.
      recordAccess(env, { datasetId, source: "file", detail: "git-cache", bytes: file.size });
      return new Response(hit.body, { status: hit.status, headers: hit.headers });
    }
  } else {
    timing.cache = 0;
  }

  // A MISS, about to go upstream: the expensive path (a token mint plus a
  // real GitHub request), bounded per IP by its own budget (#1516 review) --
  // a hit above must never be throttled by how many OTHER requests missed.
  // Refused here means upstream never ran, so `timing.upstream` stays unset.
  const missBudget = await checkDataMissBudget(env, request, defer);
  if (!missBudget.allowed) return missBudget.response;

  const start = performance.now();
  const response = await streamGitTrackedFile({
    env,
    datasetId,
    version,
    bidsPath,
    file,
    createdIso,
    cacheWrite:
      cache && key
        ? (body, headers) =>
            scheduleGitFileCacheWrite(
              { cache, key, blobSha: file.key.replace(/^git:/, ""), body, headers },
              defer,
            )
        : undefined,
  });
  timing.upstream = performance.now() - start;
  return response;
}

/**
 * Default size at or below which a brokered git file is read into memory
 * before it is answered, so the runtime can declare a `Content-Length`.
 *
 * Far above anything real -- the largest git-tracked file measured across the
 * catalog is 283 KB, against the 32 MB ceiling `MAX_BROKERED_FILE_BYTES`
 * enforces -- so the buffered branch is what every actual dataset takes and
 * the streamed branch is the escape hatch for a file that should have been
 * annexed.
 *
 * What bounds the MEMORY is this ceiling, not that average, and the budget is
 * shared: 128 MB is per ISOLATE across every concurrent request (see
 * `shared/mcp/taste.ts`), and the read below holds the chunks and then the joined
 * copy, so a worst-case brokered file costs about twice the ceiling while it
 * is being assembled. That puts the worst case near six simultaneous
 * ceiling-sized files, not sixteen. Real traffic is three orders of magnitude
 * under either number; the point is that RAISING this constant raises a
 * concurrency limit, not just a file limit.
 */
const DEFAULT_BROKER_BUFFER_MAX_BYTES = 8 * 1024 * 1024;

function bufferCeiling(env: Bindings): number {
  const raw = env.BROKER_BUFFER_MAX_BYTES;
  if (raw === undefined) return DEFAULT_BROKER_BUFFER_MAX_BYTES;
  // A bare integer or nothing. `Number.parseInt` stops at the first non-digit
  // and returns what it got, so "8MB" -- the obvious spelling, and the one
  // this binding's own doc comment writes in prose -- would parse as a
  // ceiling of EIGHT BYTES. Every file would then exceed it, every response
  // would take the streamed branch, and every response would ship without a
  // `Content-Length`: precisely the production state #1419 was filed about,
  // reached silently through a plausible typo. Refuse it and name the value.
  if (!/^\d+$/.test(raw.trim())) {
    console.error(
      `[data] BROKER_BUFFER_MAX_BYTES is not a byte count; using the default: value=${JSON.stringify(raw)} default=${DEFAULT_BROKER_BUFFER_MAX_BYTES}`,
    );
    return DEFAULT_BROKER_BUFFER_MAX_BYTES;
  }
  return Number.parseInt(raw, 10);
}

/**
 * `buffered` and `streamed` are separate variants rather than one `body` that
 * is narrowed with `instanceof` later: which branch ran is known here, and
 * recovering it downstream by testing the runtime type is how a missed check
 * turns into `Content-Length: undefined` on the wire.
 */
type BrokeredBody =
  | { kind: "buffered"; body: Uint8Array }
  | { kind: "streamed"; body: ReadableStream<Uint8Array> }
  /** `atLeast` marks a count cut short by the read bound, not a final total. */
  | { kind: "mismatch"; measured: number; atLeast: boolean }
  | { kind: "content-mismatch"; sha: string }
  | { kind: "unreadable"; message: string };

/**
 * Make the body prove the manifest before it is answered.
 *
 * WHY THIS BUFFERS, when the obvious shape is to stream. Setting
 * `Content-Length` by hand on a streamed `Response` does not survive: workerd
 * sends it chunked and drops the header. Measured against the deployed data
 * plane on 2026-09-16 (`0.10.4-dev17`, the first build that set it): still no
 * `Content-Length` on the response. A body of known byte length is the only
 * shape the runtime will declare a length for, so a length that reaches the
 * client has to be one we already hold.
 *
 * It buys the stronger failure too. A mismatch found in a buffer is a clean
 * 502 before a byte is sent, where a mismatch found mid-stream can only be an
 * aborted transfer. That matters because the check itself is the point: the
 * upstream-header comparison it backstops never once ran in production, so
 * "the tag moved under us and these are not the manifest's bytes" was going
 * unnoticed rather than being caught.
 *
 * THE READ IS BOUNDED BY THE MANIFEST, which is the difference between this
 * and `new Response(body).arrayBuffer()`. Both size gates upstream of here
 * test `file.size`, the number the MANIFEST claims; nothing bounds what
 * GitHub actually sends. Draining first and comparing afterwards would mean a
 * retag that put a recording where a sidecar was gets read into a 128 MB
 * isolate in full -- an isolate kill, which takes every unrelated in-flight
 * request with it and cannot even be caught and logged. The stream this
 * replaced could not do that: it refused at `seen > expected`. So this reads
 * chunk by chunk, stops the moment the count passes what was promised, and
 * cancels upstream.
 *
 * AND THE BYTES ARE IDENTIFIED, not just counted. The raw fetch is by REF,
 * not by blob SHA (`git-file-broker.ts`), so a moved tag serves the new blob
 * at that path and a length comparison only notices when the size changed
 * too. A same-size edit -- one participant ID swapped for another, a version
 * string bumped -- passed every check here and was served as a 200 whose
 * `ETag` named the OLD blob, cached for five minutes. The manifest already
 * carries the git object name and the complete bytes are now in hand, so the
 * real check costs one SHA-1 over a few hundred kilobytes: see `gitBlobSha`.
 *
 * Above the ceiling it degrades to the stream with a counter, which can
 * neither declare a length nor identify the content, but still refuses to let
 * a short or overrun body finish looking complete.
 */
async function sizeCheckedBody(
  body: ReadableStream<Uint8Array>,
  expected: number,
  ceiling: number,
  where: { datasetId: string; version: string; bidsPath: string; blobSha: string },
): Promise<BrokeredBody> {
  if (expected > ceiling) {
    // Not silent: this branch is supposed to be unreachable for every real
    // dataset, so one line per occurrence is the right cost for something
    // that should occur zero times. It is also the line that would catch a
    // misconfigured ceiling on the first request rather than on the next
    // release check.
    console.warn(
      `[data] brokered file above the buffer ceiling, streaming without a declared length dataset=${where.datasetId} version=${where.version} path=${where.bidsPath} size=${expected} ceiling=${ceiling}`,
    );
    return { kind: "streamed", body: countedStream(body, expected, where) };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let seen = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      seen += value.byteLength;
      if (seen > expected) {
        await reader.cancel("body exceeds the size the manifest declared").catch(() => {});
        return { kind: "mismatch", measured: seen, atLeast: true };
      }
      chunks.push(value);
    }
  } catch (err) {
    // A locked or disturbed stream is OUR bug -- something read the body
    // before this did -- and relabeling it as an upstream outage would send
    // an operator to GitHub's status page for a defect in this file. Let it
    // reach the app's error handler with its stack instead.
    if (err instanceof TypeError && /locked|disturbed/i.test(err.message)) throw err;
    return { kind: "unreadable", message: err instanceof Error ? err.message : String(err) };
  }
  if (seen !== expected) return { kind: "mismatch", measured: seen, atLeast: false };

  const bytes = new Uint8Array(seen);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }

  const sha = await gitBlobSha(bytes);
  if (sha !== where.blobSha) return { kind: "content-mismatch", sha };
  return { kind: "buffered", body: bytes };
}

/**
 * The git object name for a blob's contents: SHA-1 over `blob <len>\0<bytes>`,
 * which is what `git hash-object` computes and what the manifest records as a
 * git-tracked entry's `checksum`. Verified against a live manifest entry
 * (`xx099904` `dataset_description.json`, 1414 bytes,
 * `a57e20458be6b7845f583c1e3af58ff261b626e3`).
 *
 * SHA-1 is the weak hash git uses; this is an integrity check against an
 * accidental retag, not a defense against a chosen-prefix attacker, and the
 * manifest's own identifier is the same SHA-1 either way.
 */
async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const framed = new Uint8Array(header.byteLength + bytes.byteLength);
  framed.set(header, 0);
  framed.set(bytes, header.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", framed);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The streamed fallback for a file too large to hold: count the bytes and
 * error the stream if the total disagrees with the manifest.
 *
 * The response carries no `Content-Length` on this path, because one set here
 * would not survive (see `sizeCheckedBody`). What it does carry is a wrong
 * length REFUSED at the source: erroring the stream means the terminating
 * chunk is never written, so a strict client (rclone, a browser) sees an
 * incomplete transfer -- the same signal a short write gives the CLI
 * (`file-download.ts`, #1402). Note what that depends on: a LENIENT client
 * that treats connection-close as end-of-body sees a short file and a 200,
 * with no length to cross-check. So this is weaker than the buffered branch's
 * clean 502, which is a further reason for the ceiling to be generous rather
 * than tight. The CLI is unaffected either way; it checks the manifest's size
 * rather than the header.
 */
function countedStream(
  body: ReadableStream<Uint8Array>,
  expected: number,
  where: { datasetId: string; version: string; bidsPath: string; blobSha: string },
): ReadableStream<Uint8Array> {
  let seen = 0;
  const describe = () =>
    `dataset=${where.datasetId} version=${where.version} path=${where.bidsPath} sha=${where.blobSha} manifest=${expected} delivered=${seen}`;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        // Refuse the overrun rather than passing bytes beyond the manifest's
        // length: past `expected` the response is already not what the
        // manifest describes, and the extra bytes are what a client would
        // have to discard.
        if (seen > expected) {
          console.error(`[data] SIZE MISMATCH (overrun) ${describe()}`);
          controller.error(new Error("Upstream content did not match the manifest"));
          return;
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (seen !== expected) {
          console.error(`[data] SIZE MISMATCH (short) ${describe()}`);
          controller.error(new Error("Upstream content did not match the manifest"));
        }
      },
    }),
  );
}

/**
 * Build the rclone-friendly file metadata headers for a manifest entry.
 *
 * `ETag` is the manifest checksum verbatim (`"sha256:<hex>"` for
 * git-annex files, `"git:<sha>"` for inline git content). Content-
 * addressed and stable across re-publications of identical content.
 * RFC 7232 requires the value be quoted, hence the wrapping.
 *
 * `withContentLength` controls whether `Content-Length` is emitted.
 * Per RFC 9110 §8.6 the field describes the message body, not the
 * resource. For a HEAD 200 with no body, `Content-Length: <size>`
 * advertises what a subsequent GET would return -- standard and what
 * every HTTP client (rclone, browsers, curl) expects on HEAD. One
 * exception since #1419: a git-tracked file ABOVE the broker's buffer
 * ceiling is streamed and its GET carries no `Content-Length` at all,
 * so HEAD promises a length the GET does not repeat. Accepted rather
 * than fixed -- the ceiling is 8 MB against a 283 KB measured maximum,
 * so no real dataset reaches it -- but see `sizeCheckedBody` before
 * assuming the pair always agrees. For a
 * GET 302 with no body, emitting `Content-Length: <size>` is a spec
 * deviation: the message body is empty, the field would describe the
 * redirect target. Some intermediaries can mis-frame a long-`Content-
 * Length` 302 as a hung response, so the GET 302 branch deliberately
 * omits it and relies on the redirect target's S3 GET to advertise
 * size. `Last-Modified` and `ETag` remain on the 302 -- both are
 * valid on redirects per RFC 9110 §8.8.
 */
function fileResponseHeaders(
  file: ManifestFile,
  createdIso: string,
  withContentLength: boolean,
): Record<string, string> {
  const base: Record<string, string> = {
    "Last-Modified": toHttpDate(createdIso),
    ETag: `"${file.checksum}"`,
    "Cache-Control": "public, max-age=300",
  };
  if (withContentLength) base["Content-Length"] = String(file.size);
  return base;
}

/**
 * GET /<id>/<version>/<path> -> 302 to file bytes, or HTML directory listing.
 * HEAD /<id>/<version>/<path> -> 200 with file metadata headers (no body),
 * or 200 with text/html content-type (no body) for directories.
 *
 * HEAD lets the rclone HTTP backend resolve every file's size and mtime
 * without following a redirect (rclone's HTTP backend does NOT follow
 * HEAD redirects by default). The tombstone walk is intentionally
 * skipped on HEAD: rclone fans out HEAD across every file it doesn't
 * have locally, and a 10-version walk per missing-path HEAD would
 * balloon a sync against a divergent local copy.
 */
async function fileOrIndexHandler(
  env: Bindings,
  request: Request,
  datasetId: string,
  versionParam: string,
  rawPath: string,
  defer: Defer | undefined,
): Promise<Response> {
  const isHead = request.method === "HEAD";
  const timing: FileTiming = {};

  // The gate and the version both come from the edge cache when it holds them (ADR 0173): a public
  // answer for up to 7 days, purged when the dataset stops being public, and `latest` for 60 s. A
  // warm file request reads no D1 at all.
  const gateStart = performance.now();
  const dataset = await loadPublicGate(env, datasetId, defer);
  if (!dataset) return notFound("Dataset not found");

  const resolved = await resolveVersionCached(env, datasetId, versionParam, defer);
  timing.gate = performance.now() - gateStart;
  if (!resolved.ok) return notFound("Version not found");

  // One scan answers the file-or-directory question; it keeps the entry, or
  // this directory's immediate children, and nothing else (#1502). Before a
  // scan, under the same manifest ETag, a file is looked for in the isolate's
  // memo, then the path index, then the per-path answer cache (ADR 0150),
  // the last keyed on the path this query normalized.
  const manifestStart = performance.now();
  const resolveRead = resolvePathRead(rawPath);
  const read = await queryManifest(
    env,
    request,
    dataset.root,
    resolved.version,
    resolveRead.makeQuery,
    `resolve:${rawPath}`,
    defer,
    resolveRead.lookup,
  );
  timing.manifest = performance.now() - manifestStart;
  if (read.kind === "unavailable") return manifestUnavailable();
  if (read.kind === "absent") return notFound("Version not published");
  timing.manifestDesc = read.source;
  if (read.indexTiming) {
    timing.index = read.indexTiming.durationMs;
    timing.indexDesc = `${read.indexTiming.outcome} reads=${read.indexTiming.reads}`;
  }
  if (read.buildScheduled) timing.buildScheduled = true;

  const result = read.answer;
  const createdIso = read.header.created;

  // HEAD branch: serve from `result` alone -- no D1 round-trip for
  // picker/footer (HEAD doesn't render HTML chrome), no tombstone walk
  // (rclone just needs the 404). Keeps `rclone sync` cheap per file. It also
  // never touches the git-file cache or GitHub (#1516): HEAD's shape has not
  // changed, only GET's has, and a rewritten Content-Type/HEAD-vs-GET
  // agreement contract is exactly what #1403 was careful about the first
  // time.
  if (isHead) {
    if (result.kind === "file" && isTooLargeInGit(result.file)) {
      // Same answer GET gives (minus the body), so HEAD never promises bytes
      // GET refuses.
      return tooLargeInGit(
        {
          datasetId: dataset.dataset_id,
          version: resolved.version,
          bidsPath: result.path,
          size: result.file.size,
        },
        true,
      );
    }
    if (result.kind === "file") {
      const headers = new Headers(fileResponseHeaders(result.file, createdIso, true));
      // HEAD remains metadata-only; annex availability is checked only by GET.
      // Its file type and range capability still describe the GET response.
      headers.set("Content-Type", contentTypeForBidsPath(result.path));
      if (!isGitTrackedFile(result.file)) headers.set("Accept-Ranges", "bytes");
      applyServerTiming(headers, timing);
      return new Response(null, { status: 200, headers });
    }
    if (result.kind === "directory") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=60",
        },
      });
    }
    // not_found
    return new Response(null, {
      status: 404,
      headers: { "Cache-Control": "public, max-age=60" },
    });
  }

  if (result.kind === "not_found") {
    // Tombstone lookup: walk older versions newest-first looking for the
    // first one that contained this exact path. Cheap when the path
    // never existed (caps out at TOMBSTONE_LOOKBACK fetches) and useful
    // when the path was removed in a recent version.
    const versionTags: string[] = (await loadVersionRows(env, datasetId)).map((r) =>
      toVersionTag(r.version),
    );
    const currentIdx = versionTags.indexOf(resolved.version);
    const olderVersions =
      currentIdx === -1 ? versionTags.slice(1) : versionTags.slice(currentIdx + 1);
    const tombstonePath = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
    const lastSeen = await findLastSeenVersionBy({
      olderVersions,
      containsPath: async (v) => {
        const found = await queryManifest(
          env,
          request,
          dataset.root,
          v,
          () => new ContainsPathQuery(tombstonePath),
          `contains:${tombstonePath}`,
          defer,
        );
        // Silent degrade: an unreadable older manifest only costs the hint.
        return found.kind === "ok" ? found.answer : null;
      },
    });
    const lastSeenHref = lastSeen
      ? `${publicDataBase(request, env)}/${datasetId}/${encodeURIComponent(lastSeen.version)}/${encodeBidsPath(rawPath.replace(/^\/+/, ""))}`
      : null;
    return fileNotFound({
      request,
      datasetId,
      version: resolved.version,
      path: rawPath,
      lastSeen: lastSeen && lastSeenHref ? { version: lastSeen.version, href: lastSeenHref } : null,
    });
  }

  if (result.kind === "file") {
    // git-tracked bytes are served from here rather than redirected to
    // GitHub (#1403): it is the only way a dataset whose repo is private
    // stays readable, and it is the only way we can count what we delivered.
    if (isGitTrackedFile(result.file)) {
      const response = await serveGitTrackedFile({
        env,
        request,
        datasetId: dataset.dataset_id,
        version: resolved.version,
        bidsPath: result.path,
        file: result.file,
        createdIso,
        defer,
        timing,
      });
      applyServerTiming(response.headers, timing);
      return withChunkGetUsage(request, response, 0);
    }
    const etag = `"${result.file.checksum}"`;
    const lastModified = toHttpDate(createdIso);
    const delivery = await resolveAnnexDelivery({
      options: s3OptionsFromEnv(env),
      root: dataset.root,
      file: result.file,
      rangeHeader: request.headers.get("range"),
      ifRange: request.headers.get("if-range"),
      etag,
      lastModified,
      maxChunkGetRequests: chunkGetBudgetFromRequest(request),
    });
    if (delivery.kind === "missing") {
      console.error(
        `[data] ANNEX OBJECT MISSING dataset=${dataset.dataset_id} version=${resolved.version} path=${result.path} key=${result.file.key}`,
      );
      return withErrorReason(manifestObjectMissing(dataset.dataset_id), "annex-missing");
    }
    if (delivery.kind === "unavailable") {
      console.error(
        `[data] annex delivery unavailable dataset=${dataset.dataset_id} version=${resolved.version} path=${result.path}: ${delivery.reason}${delivery.detail ? ` ${delivery.detail}` : ""}`,
      );
      const response = new Response(
        JSON.stringify({
          error:
            delivery.status === 502
              ? "Stored object does not match the published manifest"
              : "Unable to check stored object availability",
          dataset_id: dataset.dataset_id,
        }),
        {
          status: delivery.status,
          headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
        },
      );
      // The entry point's `recordServerErrors` records the code and removes this header.
      return withErrorReason(response, delivery.code);
    }

    if (delivery.kind === "plain") {
      const url = await buildRedirectUrl({
        root: dataset.root,
        version: resolved.version,
        bidsPath: result.path,
        file: result.file,
        s3Options: s3OptionsFromEnv(env),
      });
      // Content-Length is omitted on the 302: it describes the empty message
      // body, not the redirect target. S3 answers with the selected byte count.
      const headers = new Headers(fileResponseHeaders(result.file, createdIso, false));
      headers.set("Location", url);
      headers.set("Accept-Ranges", "bytes");
      headers.set("Access-Control-Allow-Origin", "*");
      applyServerTiming(headers, timing);
      return withChunkGetUsage(request, new Response(null, { status: 302, headers }), 0);
    }

    const headers = new Headers(fileResponseHeaders(result.file, createdIso, false));
    headers.set("Content-Length", String(delivery.contentLength));
    headers.set("Content-Type", contentTypeForBidsPath(result.path));
    headers.set(
      "Content-Disposition",
      buildContentDisposition(result.path.split("/").pop() ?? result.path),
    );
    headers.set("Accept-Ranges", "bytes");
    headers.set("Access-Control-Allow-Origin", "*");
    // `Access-Control-Expose-Headers` is added by `exposeFileHeaders`, after the global cors().
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    if (delivery.contentRange) {
      headers.set("Content-Range", delivery.contentRange);
    }
    if (delivery.status === 416) headers.set("Cache-Control", "no-store");
    applyServerTiming(headers, timing);
    return withChunkGetUsage(
      request,
      new Response(delivery.body, { status: delivery.status, headers }),
      delivery.chunkGetRequests,
    );
  }

  if (result.kind === "directory") {
    // JSON returns before loading the version list or doing the removed-since
    // diff. HEAD on this route stays text/html for rclone-style consumers.
    //
    // Shape note: the QA equivalent carries `truncated` because its
    // resolver is backed by a paged S3 ListObjectsV2. The manifest-
    // backed `resolveFile` here materialises every child up-front, so
    // a `truncated` field would always be false — omitting it
    // deliberately rather than emitting a permanent-`false`.
    //
    // `Vary: "Accept"` is required: HTML and JSON share the same URL,
    // and a shared cache without Vary in its key would mix them. The
    // `?format=` variant sidesteps the issue because the URL differs,
    // but `Accept`-only requests need it.
    //
    // Programmatic consumers (the website's tree UI primarily — see
    // nemarOrg/website#76 for the pivot off summary.json) get the same
    // `result.children` shape the HTML renderer consumes, no parallel
    // serializer to drift out of sync. Issue #636.
    const accept = request.headers.get("accept");
    const formatParam = new URL(request.url).searchParams.get("format");
    const fmt = pickResponseFormat({ accept, formatParam });

    if (fmt === "json") {
      const body = {
        dataset_id: datasetId,
        version: resolved.version,
        path: result.path,
        kind: "directory" as const,
        children: result.children,
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=60",
          Vary: "Accept",
        },
      });
    }

    const versionTags: string[] = (await loadVersionRows(env, datasetId)).map((r) =>
      toVersionTag(r.version),
    );
    const availableVersions: VersionPickerEntry[] = versionTags.map((tag) => ({
      version: tag,
      isCurrent: tag === resolved.version,
    }));

    // Compare this directory's listing against the immediately-prior
    // version. The prior version is the next row in versionTags after
    // the current one (rows are sorted newest-first). Skip the diff
    // when there is no older version, or when the prior manifest
    // isn't available -- the absence of a footer is harmless.
    const currentIdx = versionTags.indexOf(resolved.version);
    let removedSinceNote: { lastSeenVersion: string; names: string[] } | null = null;
    if (currentIdx >= 0 && currentIdx < versionTags.length - 1) {
      const priorVersion = versionTags[currentIdx + 1];
      // This asks for a directory, which the per-path cache never holds, so
      // it misses and scans as before; it passes the lookup anyway so a path
      // that was a file in the prior version is answered like any other.
      const priorRead = resolvePathRead(result.path);
      const prior = await queryManifest(
        env,
        request,
        dataset.root,
        priorVersion,
        priorRead.makeQuery,
        `resolve:${result.path}`,
        defer,
        priorRead.lookup,
      );
      if (prior.kind === "ok") {
        const removed = diffRemovedSinceResolved(result.children, prior.answer);
        if (removed.length > 0) {
          removedSinceNote = { lastSeenVersion: priorVersion, names: removed };
        }
      }
    }

    const html = renderIndexHtml({
      datasetId,
      version: resolved.version,
      path: result.path,
      entries: result.children,
      availableVersions,
      removedSinceNote,
    });
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=60",
        Vary: "Accept",
      },
    });
  }

  // Exhaustive guard: if a future ResolvedFile arm is added without
  // updating this handler, TypeScript fails the build right here.
  const _exhaustive: never = result;
  throw new Error(`unhandled ResolvedFile kind: ${JSON.stringify(_exhaustive)}`);
}

dataRoutes.get("/:datasetId/:version/manifest.json", (c) => {
  const { datasetId, version } = c.req.param();
  return manifestJsonHandler(c.env, c.req.raw, datasetId, version, deferOf(c));
});

/**
 * GET /<id>/<version>/files.json.gz -> every file of the version, the way `manifest.json` lists
 * them, as one gzipped JSON array (#1506). It serves any version, and exists for the ones
 * `manifest.json` refuses with a 413.
 *
 * Behind the same visibility gate as every data-plane route. The list is built from the manifest
 * when its ETag changes and stored beside it in S3 (`services/full-manifest.ts`); the
 * answer is a 302 to a URL signed for {@link FULL_MANIFEST_SIGNED_SECONDS} seconds, so a link
 * handed out before a visibility change cannot outlive the 300-second bound of ADR "The data plane
 * brokers git-tracked files under manifest capability", with
 * `Cache-Control: no-store` so no cache holds the redirect either. A transient S3 fault is the
 * manifest's 503 with `Retry-After` ("A transient backend condition answers 503 with
 * Retry-After"), never a 404 a client would treat as final.
 */
/** A 500 for a full list that cannot be served, with its reason for `recordServerErrors`. */
function fullListError(
  message: string,
  datasetId: string,
  version: string,
  reason: "full-list-refused" | "full-list-store-refused",
): Response {
  return withErrorReason(
    new Response(JSON.stringify({ error: message, dataset_id: datasetId, version }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    }),
    reason,
  );
}

/**
 * The 503 for a full list S3 could not store for now (a 5xx or a network fault), shaped like
 * {@link manifestUnavailable} but with its own sentence and reason, `full-list-store-failed`:
 * the manifest was read, so this is not an unreadable manifest.
 */
function fullListStoreFailed(): Response {
  const retryAfter = MANIFEST_UNAVAILABLE_RETRY_AFTER_SECONDS;
  return withErrorReason(
    new Response(
      JSON.stringify({
        error: "Service Unavailable",
        message: "The version's file list could not be stored. Try again shortly.",
        retry_after: retryAfter,
      }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Retry-After": String(retryAfter),
        },
      },
    ),
    "full-list-store-failed",
  );
}

async function fullManifestHandler(
  env: Bindings,
  datasetId: string,
  versionParam: string,
  defer: Defer | undefined,
): Promise<Response> {
  const dataset = await loadPublicGate(env, datasetId, defer);
  if (!dataset) return notFound("Dataset not found");
  const resolved = await resolveVersion(env.DB, datasetId, versionParam);
  if (!resolved.ok) return notFound("Version not found");

  const s3 = s3OptionsFromEnv(env);
  const tally: ChecksumTally = { repaired: 0, malformed: 0, firstMalformed: null };
  const outcome = await ensureFullList({
    s3,
    root: dataset.root,
    version: resolved.version,
    dataOrigin: resolveDataBaseOrigin(env),
    entryOf: publicManifestEntryBuilder(env, datasetId, resolved.version, tally),
    defer,
  });
  if (outcome.kind === "unavailable") {
    console.error(
      `[data] files.json.gz unavailable dataset=${datasetId} version=${resolved.version}: ${outcome.detail}`,
    );
    return manifestUnavailable();
  }
  if (outcome.kind === "absent") return notFound("Version not published", undefined, true);
  if (outcome.kind === "store_failed") {
    console.error(
      `[data] files.json.gz not stored dataset=${datasetId} version=${resolved.version}: ${outcome.detail}`,
    );
    // A 5xx or a fault on the way is S3 being unable for now; any other answer, or a key S3
    // cannot be asked for, is a refusal that a retry will not change.
    if (outcome.transient) return fullListStoreFailed();
    return fullListError(
      "This version's file list was built but could not be stored.",
      datasetId,
      resolved.version,
      "full-list-store-refused",
    );
  }
  if (outcome.kind === "refused") {
    console.error(
      `[data] files.json.gz refused dataset=${datasetId} version=${resolved.version}: ${outcome.reason}`,
    );
    return fullListError(
      "This version's file list cannot be built from its manifest.",
      datasetId,
      resolved.version,
      "full-list-refused",
    );
  }
  if (outcome.built) reportChecksumTally(datasetId, resolved.version, tally);
  const location = await generatePresignedGetUrl(s3, outcome.key, FULL_MANIFEST_SIGNED_SECONDS);
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store" },
  });
}

dataRoutes.get(`/:datasetId/:version/${FULL_MANIFEST_FILE}`, (c) => {
  const { datasetId, version } = c.req.param();
  return fullManifestHandler(c.env, datasetId, version, deferOf(c));
});

/**
 * GET /<id>/<version>/summary.json -> static-passthrough summary artifact
 * (epic #559, PR-1, issue #558).
 *
 * Sibling to manifest.json. Emitted by the central manifest-generation
 * workflow on `nemarDatasets/.github` (Stream A; relocated #564) at S3 key
 * `<id>/version/v<X.Y.Z>-summary.json`. Stream A's writer owns the shape
 * contract; this handler serves the bytes verbatim with no per-request
 * mutation (no presigned URLs, no field rewriting). That's why it gets a
 * long s-maxage: every byte is deterministic from the published version.
 *
 * Cache policy diverges intentionally from manifest.json:
 *  - manifest.json uses max-age=300 to bound authorization staleness
 *    (ADR 0066). Its stable data-plane URLs do not depend on bucket policy,
 *    but a manifest can be rewritten in place and dataset visibility can
 *    change.
 *  - summary.json is path-only and immutable for the (datasetId, version)
 *    pair, so it gets s-maxage=86400 with stale-while-revalidate.
 */
async function summaryJsonHandler(
  env: Bindings,
  datasetId: string,
  versionParam: string,
): Promise<Response> {
  const dataset = await loadPublicGate(env, datasetId);
  if (!dataset) return notFound("Dataset not found", undefined, true);

  const resolved = await resolveVersion(env.DB, datasetId, versionParam);
  if (!resolved.ok) return notFound("Version not found", undefined, true);

  let raw: string | null;
  try {
    raw = await loadSummary(s3OptionsFromEnv(env), dataset.root, resolved.version);
  } catch (err) {
    console.error(
      `[data] summary fetch failed dataset=${datasetId} version=${resolved.version}:`,
      err instanceof Error ? err.message : String(err),
    );
    if (isS3ReadRefusal(err))
      return Response.json(
        { error: "Failed to retrieve summary" },
        { status: 503, headers: S3_UNAVAILABLE_HEADERS },
      );
    return new Response(JSON.stringify({ error: "Failed to retrieve summary" }), {
      status: 500,
      // Uncached: a transient S3/SigV4/IAM failure must not be CDN-pinned.
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  if (raw === null) {
    // No negative caching: the primary consumer is the post-publish
    // refresh, where a CDN-cached 404 from before Stream A's workflow
    // wrote the summary would confuse publishers. `no-store` ensures a
    // freshly-published summary becomes visible on the next request.
    return new Response(JSON.stringify({ error: "Summary not found for this version" }), {
      status: 404,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  }

  return new Response(raw, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300, s-maxage=86400, stale-while-revalidate=86400",
    },
  });
}

dataRoutes.get("/:datasetId/:version/summary.json", (c) => {
  const { datasetId, version } = c.req.param();
  return summaryJsonHandler(c.env, datasetId, version);
});

export const RECORDS_CACHE_PREFIX = "/__nemar-internal/records/v1/";

/** Build the configured-host cache key for one resolved records artifact. */
export function recordsCacheKey(host: string, datasetId: string, version: string): string {
  return `https://${host}${RECORDS_CACHE_PREFIX}${encodeURIComponent(datasetId)}/${encodeURIComponent(version)}`;
}

/**
 * GET /<id>/<version>/records.json serves <id>/version/v<version>-records.json from S3.
 * The emitter owns the neuroschema record array shape and can regenerate it in place.
 * The versioned edge copy stores a strong ETag ("sha256:<hex>" of the served bytes,
 * computed on the S3 read) and expires after max-age=3600. Clients receive
 * max-age=300, s-maxage=3600, stale-while-revalidate=86400 and X-Nemar-Cache: hit|miss.
 * If-None-Match uses weak comparison and accepts lists or *. A 304 keeps the ETag
 * and Cache-Control. Cloudflare edge compression may deliver W/"sha256:...".
 * Clients comparing hashes strip W/ first. A 404 or error is no-store and never
 * cached. Oversized bodies stream without an ETag or edge caching.
 */
async function recordsJsonHandler(
  env: Bindings,
  request: Request,
  datasetId: string,
  versionParam: string,
  defer: Defer | undefined,
): Promise<Response> {
  // "The data plane's public gate answer is cached, and purged when a dataset stops being public"
  // requires the public gate before any response cache lookup.
  const gate = await loadPublicGate(env, datasetId);
  if (!gate) return notFound("Dataset not found", undefined, true);

  const resolved = await resolveVersion(env.DB, datasetId, versionParam);
  if (!resolved.ok) return notFound("Version not found", undefined, true);

  const host = env.DATA_HOSTNAME?.trim().toLowerCase();
  const cache = host ? edgeCache() : null;
  // This internal path fails the dataset-id check. The configured host isolates environments
  // sharing a cache zone and unifies the data host and the API mount within each environment.
  const key =
    cache && host ? new Request(recordsCacheKey(host, datasetId, resolved.version)) : null;
  let response = key ? await cache?.match(key).catch(() => undefined) : undefined;
  const cacheStatus = response ? "hit" : "miss";
  if (!response) {
    let records: Awaited<ReturnType<typeof loadRecordsWithEtag>>;
    try {
      records = await loadRecordsWithEtag(s3OptionsFromEnv(env), gate.root, resolved.version);
    } catch (err) {
      console.error(
        `[data] records fetch failed dataset=${datasetId} version=${resolved.version}:`,
        err instanceof Error ? err.message : String(err),
      );
      // Bad S3 requests are non-transient; do not tell clients to retry them.
      if (err instanceof S3ReadError && err.status !== 400 && err.status !== 405)
        return Response.json(
          { error: "Failed to retrieve records" },
          { status: 503, headers: S3_UNAVAILABLE_HEADERS },
        );
      return Response.json(
        { error: "Failed to retrieve records" },
        { status: 500, headers: { "Cache-Control": "no-store" } },
      );
    }

    if (!records) {
      // The artifact can arrive after publication. Let the next request retry S3.
      return notFound("Records not found for this version", undefined, true);
    }

    response = new Response(records.body, {
      headers: {
        "Content-Type": "application/json",
        ...(records.etag
          ? { "Cache-Control": "public, max-age=3600", ETag: records.etag }
          : { "Cloudflare-CDN-Cache-Control": "no-store" }),
      },
    });
    if (cache && key && records.etag) {
      const put = cache.put(key, response.clone()).catch(() => {});
      defer?.(put);
    }
  }

  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400");
  headers.set("X-Nemar-Cache", cacheStatus);
  const condition = request.headers.get("If-None-Match") ?? "";
  const etag = headers.get("ETag");
  // Compare weakly for GET. Match complete quoted tags since an opaque tag can contain a comma.
  const matches =
    condition.trim() === "*" ||
    Array.from(condition.matchAll(/(?:^|,)\s*(?:W\/)?"([^"]*)"\s*(?=,|$)/g)).some(
      ([, opaque]) => `"${opaque}"` === etag,
    );
  if (matches) {
    void response.body?.cancel().catch(() => {});
    return new Response(null, { status: 304, headers });
  }
  return new Response(response.body, { headers });
}

dataRoutes.get("/:datasetId/:version/records.json", (c) => {
  const { datasetId, version } = c.req.param();
  return recordsJsonHandler(c.env, c.req.raw, datasetId, version, deferOf(c));
});

/**
 * The edge policy of a whole answer and of a complete page bundle. `pageBundleHandler` and
 * `metadataJsonHandler` both send it, so the two endpoints cannot drift apart. The metadata.json test
 * pins its value as a literal and compares the two live headers.
 */
const EDGE_CACHE_POLICY = "public, max-age=60, s-maxage=300, stale-while-revalidate=86400";

/**
 * GET /<id>/metadata.json -> dataset-level neuroschema v0.6.2 document.
 *
 * Combines the D1 catalog row, the parsed nemar_metadata.json enrichment
 * payload, and (when at least one version exists) a derived BIDS index from
 * the latest version's S3 manifest. Public datasets only; private/unknown
 * collapse to 404 with no existence leak. Partial-enrichment cases never
 * 500: missing inputs degrade to null fields in the response.
 *
 * Cache: a whole answer takes the page bundle's edge policy (`EDGE_CACHE_POLICY`). A degraded one
 * (S3 could not say for the digest, or the pipeline namespaces could not be read) is `no-store`, as
 * the bundle's `complete=false` is. A corrupt `enrichment_json` is deliberately cacheable, because
 * page-bundle's `isBundleComplete` treats it as complete.
 *
 * MUST be registered before `/:datasetId/:version` -- otherwise Hono's
 * param-matching captures `metadata.json` as a version string.
 */
async function metadataJsonHandler(
  env: Bindings,
  request: Request,
  datasetId: string,
  defer: Defer | undefined,
): Promise<Response> {
  const gate = await loadPublicGate(env, datasetId, defer);
  if (!gate) return notFound("Dataset not found");

  const row = await env.DB.prepare(
    `SELECT dataset_id, name, description, github_repo, concept_doi, anonymous,
            modalities, subject_count, age_min, age_max,
            file_size, total_files, tasks, enrichment_json,
            data_complete, bytes_present,
            total_recording_duration, recording_duration_min, recording_duration_max,
            recording_count, recordings_unavailable, recordings_measured,
            channel_count_min, channel_count_max,
            sampling_frequency, power_line_frequency, eeg_reference,
            placement_scheme, electrode_system, data_papers
     FROM datasets
     WHERE dataset_id = ? AND visibility = 'public'`,
  )
    .bind(datasetId)
    .first<DatasetRowForMetadata & { enrichment_json: string | null }>();
  if (!row) {
    // The gate answered public, possibly from its cached answer (ADR 0173), and
    // the row is now private or gone: a flip or a deletion whose purge has not
    // landed yet (or was lost). The row's own text is never served for it.
    console.warn(
      `[data] metadata.json: row not public after a public gate answer dataset=${datasetId}`,
    );
    return notFound("Dataset not found");
  }

  const versionsResult = await env.DB.prepare(PUBLIC_DATASET_VERSIONS_SQL)
    .bind(datasetId)
    .all<DatasetVersionRow>();
  const versions = versionsResult.results ?? [];

  let parsedEnrichment = null;
  if (row.enrichment_json) {
    try {
      parsedEnrichment = parseNemarMetadata(JSON.parse(row.enrichment_json));
    } catch (err) {
      // Persistent data corruption (pipeline wrote invalid JSON), not a
      // transient issue. Surface at error level so it shows up in any future
      // exception-aggregation pipeline.
      console.error(
        `[data] metadata.json: corrupt enrichment_json dataset=${datasetId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  let manifestDigest: ManifestDigest | null = null;
  // ADR 0005 keeps serving without the digest; when S3 could not say (#1507)
  // the degraded document must not be cached as if it were the answer.
  let digestUnavailable = false;
  if (versions.length > 0) {
    const latest = versions[0];
    const versionTag = toVersionTag(latest.version);
    const loaded = await loadManifestDigest(env, request, gate.root, versionTag, defer);
    if (loaded.kind === "ok") manifestDigest = loaded.digest;
    else digestUnavailable = loaded.kind === "unavailable";
    if (!manifestDigest) {
      console.warn(
        `[data] metadata.json: latest manifest unavailable dataset=${datasetId} version=${versionTag}; bids_index will be null`,
      );
    }
  }

  const payload = buildDatasetMetadataFromDigest({
    row: {
      dataset_id: row.dataset_id,
      name: row.name,
      description: row.description,
      github_repo: row.github_repo,
      anonymous: row.anonymous,
      concept_doi: row.concept_doi,
      modalities: row.modalities,
      subject_count: row.subject_count,
      age_min: row.age_min,
      age_max: row.age_max,
      file_size: row.file_size,
      total_files: row.total_files,
      tasks: row.tasks,
      data_complete: row.data_complete,
      bytes_present: row.bytes_present,
      total_recording_duration: row.total_recording_duration,
      recording_duration_min: row.recording_duration_min,
      recording_duration_max: row.recording_duration_max,
      recording_count: row.recording_count,
      recordings_unavailable: row.recordings_unavailable,
      recordings_measured: row.recordings_measured,
      channel_count_min: row.channel_count_min,
      channel_count_max: row.channel_count_max,
      sampling_frequency: row.sampling_frequency,
      power_line_frequency: row.power_line_frequency,
      eeg_reference: row.eeg_reference,
      placement_scheme: row.placement_scheme,
      electrode_system: row.electrode_system,
      data_papers: row.data_papers,
    },
    parsedEnrichment,
    versions,
    manifestDigest,
    githubOrg: ORG_NAME,
  });

  // The dataset-level neuroschema `processing`, `signalJourney` and `dataQuality` entries of NEMAR's
  // pipeline (ADR 0134 decision 9 as amended 2026-11-26, ADR 0137 decision 8, epic #2324), behind the same
  // public gate as the rest of this document; never for a concealed deposit. All three describe each
  // recipe's PROMOTED run (its current public derivative), built on read: a run in progress, a canary run
  // and a failed run show nothing here. A read that fails leaves them out and the document stands, as a
  // degraded answer. The page bundle serves the same read (`readPipelineExtensions`).
  let pipelineDegraded = false;
  if (row.anonymous !== 1) {
    try {
      Object.assign(payload.extensions, await readPipelineExtensions(env.DB, datasetId));
    } catch (err) {
      pipelineDegraded = true;
      console.warn(
        `[data] metadata.json: pipeline documents unavailable dataset=${datasetId} class=${err instanceof Error ? err.name : typeof err}`,
      );
    }
  }

  // ADR 0005 keeps serving without the digest. A degraded answer stays out of the edge cache: S3 could
  // not read the manifest (#1507), or the pipeline namespaces were left out (the bundle's rule).
  return new Response(JSON.stringify(payload), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": digestUnavailable || pipelineDegraded ? "no-store" : EDGE_CACHE_POLICY,
    },
  });
}

dataRoutes.get("/:datasetId/metadata.json", (c) => {
  const { datasetId } = c.req.param();
  return metadataJsonHandler(c.env, c.req.raw, datasetId, deferOf(c));
});

/**
 * GET /<id>/page-bundle.json?v=<version>
 *
 * One-RTT bundle of everything the dataset detail page needs at SSR time:
 * landing (versions, latest), enriched metadata (neuroschema), summary
 * (path-only, with embedded README at schema 1.1), and the catalog row.
 *
 * Designed for `ww2.nemar.org` to collapse its current 4-parallel SSR +
 * 2-deferred-client fetch waterfall to one. The website still renders the
 * BIDS tree progressively from `summary.paths` (nemarOrg/website#64).
 *
 * Cache policy:
 * - `complete=true` -> long s-maxage (the same dataset+version returns the
 *   same payload until a new publish updates either metadata or summary).
 * - `complete=false` (any upstream failed) -> `no-store` so a transient
 *   blip isn't pinned at the edge with stale-while-revalidate.
 * - A signed S3 refusal for the summary answers 503 with Retry-After.
 *
 * MUST be registered before any `/:datasetId/:version/*` route (and before
 * the bare `/:datasetId/:version/*` catch-all near the bottom of this file)
 * so Hono doesn't treat `page-bundle.json` as a `:version` param. Same
 * registration-order rule that `metadata.json` and `qa` follow above.
 *
 * Epic #618 / phase 3 (#621).
 */
async function pageBundleHandler(
  env: Bindings,
  datasetId: string,
  versionParam: string | null,
): Promise<Response> {
  const gate = await loadPublicGate(env, datasetId);
  if (!gate) return notFound("Dataset not found");

  let bundle: Awaited<ReturnType<typeof buildPageBundle>>;
  try {
    bundle = await buildPageBundle(env, datasetId, versionParam);
  } catch (err) {
    // The gate answered public, possibly from its cached answer (ADR 0173), and the row is now
    // private or gone: refused like any dataset that is not public.
    if (err instanceof DatasetNotPublicError) return notFound("Dataset not found");
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[data] page-bundle assembly crashed dataset=${datasetId}:`, msg);
    if (isS3ReadRefusal(err))
      return Response.json(
        { error: "The page bundle could not be built because S3 refused a read." },
        { status: 503, headers: S3_UNAVAILABLE_HEADERS },
      );
    return new Response(JSON.stringify({ error: "Failed to build page bundle" }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  return new Response(JSON.stringify(bundle), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": bundle.complete ? EDGE_CACHE_POLICY : "no-store",
    },
  });
}

dataRoutes.get("/:datasetId/page-bundle.json", (c) => {
  const { datasetId } = c.req.param();
  const version = new URL(c.req.url).searchParams.get("v");
  return pageBundleHandler(c.env, datasetId, version);
});

// ===========================================================================
// QA artifact route: /<id>/qa/*  (see #511)
//
// Serves the QA tree that a retired Hallu cron mirrored into `s3://nemar/<id>/qa/`.
// That sync was retired on 2026-10-13; nothing in this repository writes that tree now.
// The route serves the uploads already there, at `data.nemar.org/<id>/qa/...`:
//
//   GET /<id>/qa/                                 -> directory listing (root)
//   GET /<id>/qa/dataqual.json                    -> 302 to presigned S3 GET
//   GET /<id>/qa/sub-001/                         -> directory listing
//   GET /<id>/qa/sub-001/eeg/foo_icaact.svg       -> 302 to presigned S3 GET
//
// Registered BEFORE `/:datasetId/:version/*` so the Hono router does not
// interpret `qa` as a version param. The QA tree is NOT version-locked --
// it holds whatever the last pipeline run uploaded before the sync was retired; the
// website expects `/<id>/qa/...` not `/<id>/<v>/qa/...`. Phase 3 punts per-version QA.
//
// Visibility: same gate as the rest of this sub-app — public datasets
// only. Private/unknown datasets 404 with no existence leak.
//
// Cache-Control: 300s. QA artifacts no longer change; 5 min is a conservative client cache.
// The sync that last refreshed them was retired on 2026-10-13, so only the uploads
// already in S3 are served.
// ===========================================================================
async function qaHandler(
  env: Bindings,
  request: Request,
  datasetId: string,
  rawPath: string,
): Promise<Response> {
  const dataset = await loadPublicGate(env, datasetId);
  if (!dataset) return notFound("Dataset not found");

  const s3 = s3OptionsFromEnv(env);
  let resolved: Awaited<ReturnType<typeof resolveQaPath>>;
  try {
    resolved = await resolveQaPath({ s3Options: s3, root: dataset.root, rawPath });
  } catch (err) {
    console.error(
      `[data] QA resolve crashed dataset=${datasetId} path=${rawPath}:`,
      err instanceof Error ? err.message : String(err),
    );
    return notFound("QA path not found");
  }

  if (resolved.kind === "not_found") {
    return notFound("QA path not found");
  }

  const isHead = request.method === "HEAD";

  if (resolved.kind === "file") {
    if (isHead) {
      // Mirror the version-route HEAD semantics: 200 with metadata headers,
      // no presign round-trip required so rclone can size+mtime cheaply.
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(resolved.size),
          "Last-Modified": toHttpDate(resolved.lastModified),
          ETag: `"${resolved.size}-${resolved.lastModified}"`,
          "Cache-Control": "public, max-age=300",
        },
      });
    }
    // QA files in S3 already have BIDS-shaped keys (the retired sync mirrored paths
    // directly under `<id>/qa/<bids-path>`), so the presigned URL basename
    // is already the BIDS name. No Content-Disposition override needed
    // here — that fix in #513 only applies to annex-keyed dataset files
    // where the S3 key is content-addressed (`SHA256E-...`).
    let url: string;
    try {
      url = await generatePresignedGetUrl(s3, resolved.key, 3600);
    } catch (err) {
      // A mirrored object whose real key cannot be presigned (a literal `#` or `?`, or a bare `%`,
      // #1530) is unreachable through this route: answer as the resolve branch does, not a 500.
      console.error(
        `[data] QA presign refused dataset=${datasetId} key=${resolved.key}:`,
        err instanceof Error ? err.message : String(err),
      );
      return notFound("QA path not found");
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: url,
        "Cache-Control": "public, max-age=300",
        "Last-Modified": toHttpDate(resolved.lastModified),
        ETag: `"${resolved.size}-${resolved.lastModified}"`,
      },
    });
  }

  // Directory listing.
  const accept = request.headers.get("accept");
  const formatParam = new URL(request.url).searchParams.get("format");
  const fmt = pickResponseFormat({ accept, formatParam });

  if (fmt === "json" || isHead) {
    const body = {
      dataset_id: datasetId,
      path: resolved.path,
      kind: "directory" as const,
      children: resolved.children,
      truncated: resolved.truncated,
    };
    return new Response(isHead ? null : JSON.stringify(body), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=300",
        Vary: "Accept",
      },
    });
  }

  const html = renderIndexHtml({
    datasetId,
    // The QA tree is not version-locked. Reuse the existing index renderer
    // by passing a synthetic "qa" version label so the breadcrumb reads
    // sensibly to humans. There is no version-picker UI to surface here.
    version: "qa",
    path: resolved.path,
    entries: resolved.children,
    availableVersions: [],
    removedSinceNote: null,
  });
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      Vary: "Accept",
    },
  });
}

dataRoutes.get("/:datasetId/qa", async (c) => {
  // Redirect /<id>/qa -> /<id>/qa/ for trailing-slash consistency with the
  // version route. Pre-check visibility so we don't echo a 308 Location for
  // a private or nonexistent dataset (information disclosure parity with the
  // version-route 308 handler).
  const { datasetId } = c.req.param();
  const dataset = await loadPublicGate(c.env, datasetId, deferOf(c));
  if (!dataset) return notFound("Dataset not found");
  const url = new URL(c.req.url);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return new Response(null, {
    status: 308,
    headers: { Location: url.toString(), "Cache-Control": "public, max-age=300" },
  });
});

dataRoutes.get("/:datasetId/qa/", (c) => {
  return qaHandler(c.env, c.req.raw, c.req.param("datasetId"), "");
});

dataRoutes.get("/:datasetId/qa/*", (c) => {
  const datasetId = c.req.param("datasetId");
  const rawPath = bidsPathAfterMount(new URL(c.req.url).pathname, [datasetId, "qa"]);
  if (rawPath === null) return notFound("Not found");
  return qaHandler(c.env, c.req.raw, datasetId, rawPath);
});

// ===========================================================================
// Quality view route: /<id>/quality/v1/...  (ADR 0137 decision 7, epic #2324 B2)
//
// A recording's quality views and the files they declare, from a recipe's
// current public derivative; `routes/quality.ts` holds the order of checks.
// Registered BEFORE `/:datasetId/:version` so `quality` is never read as a
// version, and `/<id>/quality` itself answers the route's own 404.
// ===========================================================================
// The website reads a quality answer from a nemar.org page, so cross-origin, and checks the body against
// its `ETag` (the SHA-256 of the bytes) before it parses it (nemarOrg/website#596). The api's global cors()
// sets `Access-Control-Expose-Headers` before the handler runs and that preset value overwrites any the
// handler sets, so `ETag` is added here, after the handler, on this route only: the shared list (and so
// every other api route, the admin quality views included) stays as it was (#2324).
const QUALITY_EXPOSED = "ETag";
export const exposeQualityEtag: MiddlewareHandler<{
  Bindings: Bindings;
  Variables: Variables;
}> = async (c, next) => {
  await next();
  // A refusal carries no ETag, so it exposes nothing more than the shared list.
  if (!c.res.ok) return;
  const listed = c.res.headers.get("Access-Control-Expose-Headers");
  const names = (listed ?? "").split(",").map((n) => n.trim().toLowerCase());
  if (names.includes(QUALITY_EXPOSED.toLowerCase())) return;
  c.res.headers.set(
    "Access-Control-Expose-Headers",
    listed ? `${listed},${QUALITY_EXPOSED}` : QUALITY_EXPOSED,
  );
};
dataRoutes.use("/:datasetId/quality/*", exposeQualityEtag);

dataRoutes.get("/:datasetId/quality", (c) =>
  qualityHandler(c.env, c.req.raw, c.req.param("datasetId"), [], deferOf(c)),
);

dataRoutes.get("/:datasetId/quality/*", (c) => {
  const datasetId = c.req.param("datasetId");
  const segments = new URL(c.req.url).pathname.split("/");
  const at = segments.findIndex((s, i) => s === datasetId && segments[i + 1] === "quality");
  return qualityHandler(c.env, c.req.raw, datasetId, segments.slice(at + 2), deferOf(c));
});

// Redirect /<id>/<version> -> /<id>/<version>/ so the relative `../` link in
// the rendered index resolves correctly. Only redirect when the dataset is
// actually public so we don't echo private/nonexistent ids back in a 308
// Location header.
dataRoutes.get("/:datasetId/:version", async (c) => {
  const { datasetId, version } = c.req.param();
  const dataset = await loadPublicGate(c.env, datasetId, deferOf(c));
  if (!dataset) return notFound("Dataset not found");

  // Archive zip download: /<id>/<version>.zip -> 302 to the presigned S3
  // archive (stored at <id>/archives/<id>_v<version>.zip since #1491; the
  // pre-#1491 <id>/archives/v<version>.zip is read as a fallback during the
  // rename sweep's transition window, see resolveArchiveKey in services/s3).
  // The website's archiveZipUrl() links here (nemarOrg/website
  // src/lib/data-api.ts) and expects the Worker to resolve+presign. Without
  // this branch the request falls through to the 308 below, then
  // resolveVersion("v1.0.0.zip") fails the version regex and 404s even
  // though the archive exists. (#670)
  if (version.endsWith(".zip")) {
    // `resolveVersion` only checked the STRING SHAPE for a non-"latest"
    // version (review finding): a well-formed but never-published version
    // (e.g. `v99.99.99`) resolves `ok: true` exactly like a real one. Left
    // unchecked, that fell into the `not_latest_version` branch below with a
    // `browse_url` that itself 404s, rather than a plain "not found." Confirm
    // the version actually exists BEFORE asking whether it is the latest one.
    //
    // Both calls can read D1 (`resolveVersion` does for `latest.zip`,
    // `versionExists` always does), so both sit in one try: a D1 fault here
    // is a 503, like the size lookup and the archive HEAD below, never a
    // bare 500.
    let resolved: ResolvedVersion;
    let published = false;
    try {
      resolved = await resolveVersion(c.env.DB, datasetId, version.slice(0, -4));
      if (resolved.ok) published = await versionExists(c.env.DB, datasetId, resolved.version);
    } catch (err) {
      console.error(`[data] archive version lookup failed for ${datasetId}:`, err);
      return c.json({ error: ARCHIVE_CHECK_FAILED_MESSAGE }, 503);
    }
    if (!resolved.ok || !published) return notFound("Version not found");

    // ADR 0012 review, and review-of-the-review: the size policy is checked
    // HERE, before the not-latest check below, deliberately. An over-policy
    // dataset never gets an archive for ANY version, so "not the latest" is
    // misleading for it too -- reproduced: a 130 GiB dataset with published
    // versions v1.0.0 and v1.0.1 (latest) answered `GET /<id>/v1.0.0.zip`
    // with `reason: "not_latest_version"`, which reads as "download v1.0.1
    // instead," but v1.0.1 has no archive either and never will. Checking
    // policy first means EVERY version of an over-policy dataset answers the
    // same honest `archive_skipped`, not just the latest one.
    //
    // An over-policy dataset's zip is never GENERATED, but a zip built before
    // the dataset grew past the policy -- or before the policy applied to it
    // at all -- can still be sitting in S3 (measured in production: nm000323
    // v1.0.4 and nm000348 v1.0.5 were serving 302s to a 120 GiB and a 109 GiB
    // zip that predated the policy). This route used to check only whether
    // the S3 object existed, never the policy, so a stray zip served fine,
    // and once an operator deleted it the request fell through to "not yet
    // available" below, which is false for a dataset that will never get an
    // archive. Decide the policy from the SAME rule the archive-ready
    // dispatcher and the admin sweep already use (`shouldSkipArchive`), never
    // a second copy of the thresholds, and do it BEFORE resolving the S3 key
    // at all so a stray zip is never served. A D1 fault here is a 503, the
    // same as a fault in the archive-key HEAD below -- never a bare 500.
    let sizeRow: { file_size: number | null; total_files: number | null } | null;
    try {
      sizeRow = await c.env.DB.prepare(
        "SELECT file_size, total_files FROM datasets WHERE dataset_id = ?",
      )
        .bind(datasetId)
        .first<{ file_size: number | null; total_files: number | null }>();
    } catch (err) {
      console.error(`[data] archive size-policy lookup failed for ${datasetId}:`, err);
      return c.json({ error: ARCHIVE_CHECK_FAILED_MESSAGE }, 503);
    }
    const sizePolicy = shouldSkipArchive({
      totalBytes: sizeRow?.file_size,
      totalFiles: sizeRow?.total_files,
    });
    if (sizePolicy.skip) {
      return notFound(sizePolicy.reason, {
        version: resolved.version,
        path: `${resolved.version}.zip`,
        reason: "archive_skipped",
        browse_url: `/${datasetId}/${resolved.version}/`,
      });
    }

    // #1518: only the latest version keeps a retained archive -- an
    // older-version zip is deleted once the newer one's upload is confirmed
    // (going forward), and the lead's one-time sweep already removed what
    // existed for older versions before this shipped. Without this check an
    // older version's zip request falls through to the "not yet available"
    // 404 below, which reads as "still building" for a zip that will never
    // exist under any name; say so plainly and point at the browsable files
    // instead of a failed download. Reached only for a WITHIN-policy dataset
    // now: an over-policy one already returned above, for every version.
    let latestResolved: ResolvedVersion;
    try {
      latestResolved = await resolveVersion(c.env.DB, datasetId, "latest");
    } catch (err) {
      console.error(`[data] archive latest-version lookup failed for ${datasetId}:`, err);
      return c.json({ error: ARCHIVE_CHECK_FAILED_MESSAGE }, 503);
    }
    if (latestResolved.ok && resolved.version !== latestResolved.version) {
      return notFound(
        "Only the latest version has a downloadable archive; download files directly.",
        {
          version: resolved.version,
          path: `${resolved.version}.zip`,
          reason: "not_latest_version",
          latest_version: latestResolved.version,
          browse_url: `/${datasetId}/${resolved.version}/`,
        },
      );
    }

    const s3 = s3OptionsFromEnv(c.env);
    // Resolve (HEAD) the archive key ONCE: the archive is generated
    // asynchronously after publish, so a download click in that window
    // would otherwise 302 to a presigned URL that dumps an S3 NoSuchKey XML
    // error; return a clean 404 instead. A credentials/5xx error throws ->
    // 503. (#670, review). PR review: this used to call headArchive() then
    // getArchiveUrl() separately, each independently re-running
    // resolveArchiveKey's new-name/old-name fallback -- up to four
    // sequential HEADs during the #1491 transition window for what is one
    // decision. Resolving once and presigning the resolved key directly
    // halves that to at most two.
    let archiveKeyResolved: string | null;
    try {
      archiveKeyResolved = await resolveArchiveKey(s3, dataset.root, resolved.version);
    } catch (err) {
      console.error(`[data] archive HEAD failed for ${datasetId} ${resolved.version}:`, err);
      return c.json({ error: ARCHIVE_CHECK_FAILED_MESSAGE }, 503, S3_UNAVAILABLE_HEADERS);
    }
    if (!archiveKeyResolved) {
      // Reached only for a WITHIN-policy dataset (the over-policy case
      // returned above, before this HEAD): a missing zip here really is
      // still being built, never a zip that will never exist.
      return notFound(
        "Archive not yet available for this version (generation may still be in progress)",
      );
    }
    const archiveUrl = await generatePresignedGetUrl(s3, archiveKeyResolved);
    // Count the download (not HEAD probes). bytes=0: the Worker 302s to S3 and
    // never streams the archive, so it can't measure transferred bytes.
    if (c.req.method === "GET") {
      recordAccess(c.env, { datasetId, source: "archive", detail: resolved.version });
    }
    // no-store: the Location carries a presigned, time-limited S3 URL; don't
    // let a CDN serve one shared signed URL to many clients.
    return new Response(null, {
      status: 302,
      headers: { Location: archiveUrl, "Cache-Control": "no-store" },
    });
  }

  const url = new URL(c.req.url);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  // Response.redirect emits no Cache-Control. Without one, downstream
  // caches apply heuristic TTLs (often very long for 308) and a
  // client following the redirect repeatedly would still hit the
  // Worker each time only because the URL changes. Pin to 300s for
  // consistency with the rest of the route's caching matrix.
  return new Response(null, {
    status: 308,
    headers: {
      Location: url.toString(),
      "Cache-Control": "public, max-age=300",
    },
  });
});

// A cross-origin reader of a file (a notebook or a viewer on any origin) needs the range headers: the
// api's global cors() sets `Access-Control-Expose-Headers` before the handler runs, and that preset
// value overwrites any list the handler sets (#2401). So the file answers' names are appended here,
// after the handler, to whatever is listed. A file answer is a 200, 206 or 416 with an `ETag`, which
// every file answer carries (`fileResponseHeaders`) and no directory listing or refusal does. The 302
// to S3 is not one: the redirected answer's exposed headers come from the S3 bucket's CORS rule.
// A HEAD of a file sets no `Access-Control-Allow-Origin` of its own and cors() gives none to an origin
// outside cors()'s allowlist (the NEMAR and OSC surfaces), so a HEAD without one gets `*`, as the
// file's GET answers do: this is anonymous public data and the request carries no credentials.
// `Content-Length` is CORS-safelisted and needs no entry. Every header is added to the response on its
// way out, never to a stored copy. That holds because cors() touches `c.res` before `next()`, so Hono
// wraps the handler's Response in a new one, and every file path builds a fresh Response; a handler
// that returned a stored Response object directly would break it.
const FILE_EXPOSED = ["Accept-Ranges", "Content-Range", "ETag"] as const;
const FILE_ANSWER_STATUSES: ReadonlySet<number> = new Set([200, 206, 416]);
export function exposeHeaders(headers: Headers, namesToExpose: readonly string[]): void {
  const listed = headers.get("Access-Control-Expose-Headers");
  const names = new Set((listed ?? "").split(",").map((n) => n.trim().toLowerCase()));
  const missing = namesToExpose.filter((name) => !names.has(name.toLowerCase()));
  if (missing.length > 0) {
    headers.set(
      "Access-Control-Expose-Headers",
      [...(listed ? [listed] : []), ...missing].join(","),
    );
  }
}

export const exposeFileHeaders: MiddlewareHandler<{
  Bindings: Bindings;
  Variables: Variables;
}> = async (c, next) => {
  await next();
  if (!FILE_ANSWER_STATUSES.has(c.res.status) || !c.res.headers.has("ETag")) return;
  exposeHeaders(c.res.headers, FILE_EXPOSED);
  if (c.req.method === "HEAD" && !c.res.headers.has("Access-Control-Allow-Origin")) {
    c.res.headers.set("Access-Control-Allow-Origin", "*");
  }
};
dataRoutes.use("/:datasetId/:version/*", exposeFileHeaders);

// Anonymous browser reads can preflight range and cache validators.
export const dataPreflightCors = cors({
  origin: "*",
  allowMethods: ["GET", "HEAD"],
  allowHeaders: ["Range", "If-Range", "If-None-Match", "If-Modified-Since"],
  maxAge: 86400,
});

// Hono v4 auto-derives HEAD from the registered GET handler -- it
// re-dispatches the original Request (method still "HEAD") through
// this handler and strips the body. The `isHead` branch inside
// `fileOrIndexHandler` reads `request.method` and short-circuits to
// a 200 + metadata headers for files (or 200 + text/html for
// directories) without doing the buildRedirectUrl S3 presign or the
// tombstone walk. So `rclone sync :http:...` can size+mtime+ETag
// every file in one cheap round-trip per file. No explicit HEAD
// route registration is needed.
dataRoutes.get("/:datasetId/:version/*", (c) => {
  const { datasetId, version } = c.req.param();
  // Trailing-slash archive form (/<id>/<version>.zip/) -> redirect to the
  // canonical no-slash URL, which the /:datasetId/:version handler presigns.
  // (#670 -- otherwise resolveVersion("v1.0.0.zip") 404s here.)
  if (version.endsWith(".zip")) {
    return new Response(null, {
      status: 308,
      headers: { Location: `/${datasetId}/${version}`, "Cache-Control": "public, max-age=300" },
    });
  }
  // The pathname as the URL parser left it (escapes intact, dot segments
  // collapsed), decoded once per segment.
  const rawPath = bidsPathAfterMount(new URL(c.req.url).pathname, [datasetId, version]);
  if (rawPath === null) return notFound("Not found");
  return fileOrIndexHandler(c.env, c.req.raw, datasetId, version, rawPath, deferOf(c));
});

/**
 * GET /<id> and /<id>/ -> sitemap-style landing page listing every
 * published version of the dataset.
 *
 * Content negotiation: HTML for browsers (Accept: text/html), JSON
 * for everything else. The JSON shape is `LandingPayload` and is the
 * machine entry point for "what versions does this dataset have?".
 *
 * Unknown / private datasets 404 with no existence leak (the same
 * pattern `loadPublicGate` enforces everywhere else). A dataset
 * that exists but has no published versions returns the landing page
 * with an empty version list and an "unpublished" notice (status 200) --
 * the row is real, just not ready to serve files yet.
 */
async function datasetRootResponse(
  env: Bindings,
  request: Request,
  datasetId: string,
): Promise<Response> {
  const dataset = await loadPublishedDatasetWithArchive(env, datasetId);
  if (!dataset) return notFound("Dataset not found");

  const versionRows = await loadVersionRows(env, datasetId);
  const payload = buildLandingPayload({
    datasetId,
    versionRows,
    archive: {
      status: dataset.archive_status,
      size: dataset.archive_size,
      skip_reason: dataset.archive_skip_reason,
      checked_at: dataset.archive_checked_at,
    },
  });

  const accept = request.headers.get("accept");
  const formatParam = new URL(request.url).searchParams.get("format");
  const fmt = pickResponseFormat({ accept, formatParam });

  // Vary: Accept tells shared caches that the response body depends on
  // the Accept header, so a browser request (HTML) and a machine request
  // (JSON) don't poison each other's cached copy at the same URL.
  if (fmt === "json") {
    return new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=60",
        Vary: "Accept",
      },
    });
  }

  const html = renderDatasetLandingHtml(payload);
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      Vary: "Accept",
    },
  });
}

dataRoutes.get("/:datasetId", (c) =>
  datasetRootResponse(c.env, c.req.raw, c.req.param("datasetId")),
);
dataRoutes.get("/:datasetId/", (c) =>
  datasetRootResponse(c.env, c.req.raw, c.req.param("datasetId")),
);

/**
 * GET / -> catalog index of every publicly-hosted dataset.
 *
 * SQL filter (`visibility='public' AND dataset_id NOT LIKE 'xx%' AND
 * dataset_id <> 'nm099999'`) mirrors the predicate `loadPublicGate`
 * enforces on every per-id route, with `xx*` and the E2E-test id stripped.
 * `buildCatalogIndexPayload` re-asserts the id filter (including a strict
 * `isValidDatasetId` shape check) in pure TS as defense in depth, so a
 * malformed id can never reach the renderer or an `href=` attribute.
 *
 * D1 failure path returns 503 with `Retry-After`, not a 200 with an empty
 * list. The whole response *is* the D1 result here, so silently degrading
 * to "no datasets hosted" would misrepresent system state to humans and
 * starve monitoring of the 5xx signal. The response is not cached, so the
 * next request retries naturally once D1 recovers.
 */
export async function catalogIndexResponse(env: Bindings, request: Request): Promise<Response> {
  const cfRay = request.headers.get("cf-ray") ?? "unknown";
  const accept = request.headers.get("accept");
  const formatParam = new URL(request.url).searchParams.get("format");
  const fmt = pickResponseFormat({ accept, formatParam });

  let rows: CatalogIndexRow[] | null = null;
  try {
    const result = await env.DB.prepare(
      `SELECT
         d.dataset_id,
         d.name,
         ${CONCEPT_DOI_SQL} AS concept_doi,
         d.is_exemplar,
         (SELECT version FROM dataset_versions dv
            WHERE dv.dataset_id = d.dataset_id
            ORDER BY dv.created_at DESC LIMIT 1) AS latest_version,
         (SELECT created_at FROM dataset_versions dv
            WHERE dv.dataset_id = d.dataset_id
            ORDER BY dv.created_at DESC LIMIT 1) AS latest_published_at
       FROM datasets d
       WHERE d.visibility = 'public'
         AND (d.dataset_id NOT LIKE 'xx%' OR d.is_exemplar = 1)
         AND d.dataset_id <> 'nm099999'
       ORDER BY d.dataset_id`,
    ).all<CatalogIndexRow>();
    rows = result.results ?? [];
  } catch (err) {
    console.error(
      `[data] catalog index D1 query failed cf-ray=${cfRay}:`,
      err instanceof Error ? (err.stack ?? err.message) : String(err),
    );
  }

  if (rows === null) {
    return catalogUnavailableResponse(fmt);
  }

  const built: CatalogIndexBuildResult = buildCatalogIndexPayload({ rows });
  if (built.droppedIds.length > 0) {
    // SQL and TS filters disagree -> schema drift, not a routine case.
    console.warn(
      `[data] catalog index dropped ${built.droppedIds.length} ids that SQL accepted: ${built.droppedIds.join(",")}`,
    );
  }

  if (fmt === "json") {
    return new Response(JSON.stringify(built.payload), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=60",
        Vary: "Accept",
      },
    });
  }

  return new Response(renderCatalogIndexHtml(built.payload), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      Vary: "Accept",
    },
  });
}

function catalogUnavailableResponse(fmt: "html" | "json"): Response {
  const baseHeaders = {
    "Retry-After": "30",
    Vary: "Accept",
  };
  if (fmt === "json") {
    return new Response(JSON.stringify({ error: "catalog_unavailable" }), {
      status: 503,
      headers: { ...baseHeaders, "Content-Type": "application/json" },
    });
  }
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>data.nemar.org</title>
<style>body{font-family:ui-monospace,Menlo,Consolas,monospace;margin:1.5em;max-width:60em}h1{font-size:1.1em}.foot{color:#888;font-size:.9em;margin-top:2em}</style>
</head><body>
<h1>Catalog temporarily unavailable</h1>
<p>The dataset catalog could not be loaded right now. Please try again in a few seconds.</p>
<div class="foot">data.nemar.org</div>
</body></html>
`;
  return new Response(html, {
    status: 503,
    headers: { ...baseHeaders, "Content-Type": "text/html; charset=utf-8" },
  });
}

dataRoutes.get("/", (c) => catalogIndexResponse(c.env, c.req.raw));
