/**
 * Import S3 integrity primitive (epic #967 Phase 2, issue #969).
 *
 * Cheap, Worker-side per-key verification: does every annex-keyed file in a
 * dataset's published version manifest actually exist in S3 at its declared
 * size? This is the general check behind two callers:
 *   - the retry engine's reclassification sweep, which walks `complete`
 *     import_jobs rows looking for the #967 bug (a failed curl fallback left
 *     a 0-byte object behind, so the import silently under-delivered), and
 *   - the retry engine's "verify current state first" step before deciding
 *     whether to blocklist or re-dispatch an incomplete/failed/quarantined row.
 *
 * `annexKeyDeclaredSize`/`isKeyPresentAtDeclaredSize` are re-exported from
 * `shared/annex-key.ts` so existing importers keep their path. That module owns
 * the chunked-key rule: content stored as `-S<size>-C<n>` chunk objects counts as
 * present when a chunking is complete (#1565, ADR 0064 amendment 2026-10-07).
 */

import {
  annexKeyDeclaredSize,
  isKeyPresentAtDeclaredSize,
  parseChunkKey,
} from "../../../shared/annex-key.js";
import {
  type StorageRoot,
  objectsPrefix,
  storageRootDatasetId,
} from "../../../shared/storage-location.js";
import type { Bindings } from "../types/bindings.js";
import { resolveCurrentVersion } from "./archive-retry.js";
import { testS3EndpointOverride } from "./environment.js";
import {
  type PresignedUrlOptions,
  getManifest,
  getManifestCapped,
  listObjectSizeTally,
} from "./s3.js";
import { DatasetRowMissingError, type StorageLocationRow, storageRootOf } from "./storage-root.js";

export { annexKeyDeclaredSize, isKeyPresentAtDeclaredSize };

/** The subset of VersionManifest (services/manifest.ts) this check needs. */
export interface ExpectedManifestFile {
  key: string;
  size: number;
}

export interface ImportIntegrityResult {
  complete: boolean;
  missingKeys: string[];
  zeroByteKeys: string[];
  expectedCount: number;
  presentCount: number;
}

/**
 * Pure comparison: the manifest's expected annex-keyed files vs. the live
 * `<id>/objects/` listing. `expected` is null when there is no published
 * manifest to compare against (the import never reached finalize/publish) --
 * conservatively `complete: false`, since completeness cannot be claimed
 * without an expected key set. `git:`-keyed entries (regular files stored in
 * GitHub, never copied to S3) are excluded from the expected set entirely.
 *
 * `zeroByteKeys` is the subset of `missingKeys` that IS present in `existing`
 * but at 0 bytes with a nonzero declared size -- the specific "corrupt
 * leftover from a failed copy" signature (#967), distinct from a key that
 * never landed at all. A key whose declared size is genuinely 0 (a real empty
 * file) is never flagged as missing or zero-byte.
 */
export function compareManifestToListing(
  expected: Record<string, ExpectedManifestFile> | null,
  existing: Map<string, number>,
): ImportIntegrityResult {
  if (expected === null) {
    return {
      complete: false,
      missingKeys: [],
      zeroByteKeys: [],
      expectedCount: 0,
      presentCount: existing.size,
    };
  }

  const annexEntries = Object.values(expected).filter((f) => !f.key.startsWith("git:"));
  const missingKeys: string[] = [];
  const zeroByteKeys: string[] = [];
  for (const entry of annexEntries) {
    if (isKeyPresentAtDeclaredSize(entry.key, existing)) continue;
    missingKeys.push(entry.key);
    const declared = annexKeyDeclaredSize(entry.key);
    if (existing.get(entry.key) === 0 && declared !== 0) zeroByteKeys.push(entry.key);
  }

  return {
    complete: missingKeys.length === 0,
    missingKeys,
    zeroByteKeys,
    expectedCount: annexEntries.length,
    presentCount: annexEntries.length - missingKeys.length,
  };
}

interface VersionManifestLike {
  files?: Record<string, ExpectedManifestFile>;
}

/**
 * Parse a version manifest JSON string into its files map, or null when the
 * JSON is unparseable OR parses but carries no `files` key. A manifest with
 * no `files` key is malformed, not "zero expected files" -- returning `{}`
 * there would make {@link compareManifestToListing} report complete:true
 * regardless of what's actually in S3, defeating the conservative-by-default
 * invariant this whole check exists to uphold. Pure; exported for testing.
 */
export function parseManifestFiles(
  manifestJson: string,
): Record<string, ExpectedManifestFile> | null {
  try {
    const parsed = JSON.parse(manifestJson) as VersionManifestLike;
    return parsed.files ?? null;
  } catch {
    return null;
  }
}

/**
 * {@link verifyDatasetVersionS3} result: the per-key completeness comparison
 * plus the totals needed to source an honest `file_size`/`total_files`/
 * `bytes_present` (epic #967 Phase 3, #970) without a second S3 round-trip.
 */
export interface DatasetVersionIntegrityResult extends ImportIntegrityResult {
  /** Sum of bytes actually present under `<id>/objects/` (the live S3 listing) --
   *  the same listing used for the completeness check, regardless of whether any
   *  given key matches its declared size. */
  bytesPresent: number;
  /** Sum of `ManifestFile.size` across EVERY parsed manifest entry (annex-keyed
   *  AND `git:`-keyed) -- the honest logical dataset size. 0 when there is no
   *  usable manifest ({@link version} is null in that case). */
  declaredBytes: number;
  /** Count of every parsed manifest entry (annex-keyed AND `git:`-keyed). 0 when
   *  there is no usable manifest. */
  declaredFiles: number;
  /** The version this result actually reflects, or null when no manifest could
   *  be resolved/parsed for it (caller should fall back to the pre-manifest S3
   *  sum and leave completeness unknown, not report a bogus zero). */
  version: string | null;
}

/**
 * Bounded audit summary of a {@link DatasetVersionIntegrityResult} (#1189).
 *
 * Flags, counts, and a pointer -- never the key arrays. Audit rows used to
 * inline `missingKeys`/`zeroByteKeys` in full via JSON.stringify(verified),
 * which scaled row size with the dataset's file count (largest production
 * row: 12,397 keys, 1.15 MB) and made the hourly D1 backup unrestorable
 * (#1188: a row's single-INSERT backup statement exceeded D1's ~100 KB
 * statement limit). The per-file detail lives in the artifact that owns it,
 * `.nemar/availability-report.json` on the dataset repo's `main`
 * (services/availability-report.ts), which is richer than the arrays were:
 * keyed by manifest path rather than annex key (two paths can share one
 * key), with a per-entry reason (`zero_byte` / `absent`), versioned in git.
 *
 * An explicit pick, not a spread, for the same reason the verify route's
 * response is (routes/admin/imports.ts): a field added to the result type
 * later must not silently start being persisted -- least of all a new
 * unbounded one.
 *
 * Migration 0074 rewrites pre-existing array-carrying audit rows into this
 * same shape (plus a `compacted_by` marker); keep the two in sync.
 */
export function integrityAuditSummary(verified: DatasetVersionIntegrityResult): {
  complete: boolean;
  expectedCount: number;
  presentCount: number;
  bytesPresent: number;
  declaredBytes: number;
  declaredFiles: number;
  version: string | null;
  missing_count: number;
  zero_byte_count: number;
  detail_ref: string;
} {
  return {
    complete: verified.complete,
    expectedCount: verified.expectedCount,
    presentCount: verified.presentCount,
    bytesPresent: verified.bytesPresent,
    declaredBytes: verified.declaredBytes,
    declaredFiles: verified.declaredFiles,
    version: verified.version,
    missing_count: verified.missingKeys.length,
    zero_byte_count: verified.zeroByteKeys.length,
    detail_ref: ".nemar/availability-report.json",
  };
}

/** A resolved, parsed manifest -- version and files travel together so
 *  "we have files but no version" (or vice versa) is unrepresentable. */
export interface ResolvedManifest {
  version: string;
  files: Record<string, ExpectedManifestFile>;
}

/**
 * Pure half of {@link verifyDatasetVersionS3}: given the resolved manifest
 * (or null when none could be resolved/parsed) and the live `<id>/objects/`
 * listing, compute the completeness comparison plus the honest-size totals.
 * Split out from the I/O wrapper so the arithmetic -- which the S3-listing
 * seam (`listObjectPages` hardcodes a `*.s3.*.amazonaws.com` host with no
 * local-test override) can't exercise -- is directly unit-testable with
 * synthetic data. `manifest` being a single nullable object (rather than
 * separate `expected`/`resolvedVersion` params) makes the invalid combo --
 * files present but no version, or vice versa -- unrepresentable at the type
 * level; `version` on the result is simply `manifest?.version ?? null`.
 * Exported for testing.
 */
export function computeVersionIntegrity(
  manifest: ResolvedManifest | null,
  existing: Map<string, number>,
  totals?: { count: number; bytes: number },
): DatasetVersionIntegrityResult {
  const comparison = compareManifestToListing(manifest?.files ?? null, existing);
  // `existing` may hold only the objects the comparison looks up (verifyDatasetVersionS3 keeps no
  // others); the totals of the whole listing then come from `totals`.
  if (totals && manifest === null) comparison.presentCount = totals.count;

  let bytesPresent = 0;
  if (totals) bytesPresent = totals.bytes;
  else for (const size of existing.values()) bytesPresent += size;

  let declaredBytes = 0;
  let declaredFiles = 0;
  if (manifest) {
    for (const file of Object.values(manifest.files)) {
      declaredBytes += file.size;
      declaredFiles++;
    }
  }

  return {
    ...comparison,
    bytesPresent,
    declaredBytes,
    declaredFiles,
    version: manifest?.version ?? null,
  };
}

/** The bindings {@link versionReadS3Options} reads. */
type VersionReadS3Env = Pick<
  Bindings,
  | "S3_BUCKET"
  | "AWS_REGION"
  | "AWS_ACCESS_KEY_ID"
  | "AWS_SECRET_ACCESS_KEY"
  | "S3_ENDPOINT_URL"
  | "ENVIRONMENT"
>;

/**
 * The S3 options for every read that decides whether a dataset version is
 * complete: this module's LIST and manifest read, and the availability report's
 * own manifest read. One builder, so they cannot disagree about the origin.
 *
 * A test points those reads at a local server through S3_ENDPOINT_URL, which is
 * honored outside production only ({@link testS3EndpointOverride}): the verdict
 * they produce feeds data_complete and the withdrawal rule (ADR 0064).
 */
export function versionReadS3Options(env: VersionReadS3Env): PresignedUrlOptions {
  return {
    bucket: env.S3_BUCKET,
    region: env.AWS_REGION,
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    endpointUrl: testS3EndpointOverride(env),
  };
}

/**
 * I/O wrapper: resolve a dataset's version manifest (a specific `version`, or
 * the latest published one when omitted) and the live `<id>/objects/`
 * listing, then run the pure comparison plus the honest-size totals (#970).
 * No manifest (import never finalized / dataset predates manifests), an
 * unparseable one, or one missing `files` all fall back to the
 * `expected: null` path in {@link compareManifestToListing} -- and to
 * `version: null` here, signaling callers to keep the S3-sum fallback rather
 * than trust a zero.
 *
 * `limits` caps the manifest and bounds each read in time; every scheduled caller passes
 * {@link SCHEDULED_VERSION_READ} (#3300), and a manifest over its cap throws
 * {@link ManifestTooLargeError}. A dataset with no row throws {@link DatasetRowMissingError}.
 */
export async function verifyDatasetVersionS3(
  env: Pick<Bindings, "DB"> & VersionReadS3Env,
  datasetId: string,
  version?: string,
  limits?: VersionReadLimits,
): Promise<DatasetVersionIntegrityResult> {
  return (await verifyDatasetVersionS3WithManifest(env, datasetId, version, limits)).integrity;
}

/**
 * {@link verifyDatasetVersionS3} for the sweeps that walk `import_jobs`, whose rows outlive their
 * `datasets` row (a rolled-back import keeps its job). Such a job has no version and no recorded
 * location, so it reads as incomplete with nothing present, and no request goes to S3. A throw
 * instead would drop it from the retry lanes, and its import would never be sent again.
 */
export async function verifyImportJobS3(
  env: Pick<Bindings, "DB"> & VersionReadS3Env,
  datasetId: string,
  version?: string,
  limits?: VersionReadLimits,
): Promise<DatasetVersionIntegrityResult> {
  try {
    return await verifyDatasetVersionS3(env, datasetId, version, limits);
  } catch (err) {
    if (err instanceof DatasetRowMissingError) return computeVersionIntegrity(null, new Map());
    throw err;
  }
}

/**
 * The listing names the comparison can look up for `files`: each annex key, and each chunk object
 * whose whole-file key is one of them (`isKeyPresentAtDeclaredSize` reads nothing else). With no
 * manifest it looks nothing up, so nothing is kept.
 */
export function manifestLookupFilter(
  files: Record<string, ExpectedManifestFile> | null,
): (key: string) => boolean {
  if (files === null) return () => false;
  const annexKeys = new Set<string>();
  for (const file of Object.values(files)) {
    if (!file.key.startsWith("git:")) annexKeys.add(file.key);
  }
  return (key) => {
    if (annexKeys.has(key)) return true;
    const chunk = parseChunkKey(key);
    return chunk !== null && annexKeys.has(chunk.baseKey);
  };
}

/**
 * The version manifest is larger than the caller's `manifestMaxBytes`: it was not read or parsed, and
 * nothing was listed (#3300). `bytes` is its `Content-Length`, or null when S3 sent none. A caller
 * reads it as unknown, never as complete or incomplete, and reports it with this message, which
 * starts with `manifest_too_large` and carries the byte size when S3 sent one.
 */
export class ManifestTooLargeError extends Error {
  constructor(
    readonly datasetId: string,
    readonly version: string,
    readonly bytes: number | null,
    readonly maxBytes: number,
  ) {
    super(
      `manifest_too_large: ${datasetId}@${version} manifest is ${bytes === null ? "over" : `${bytes} bytes, over`} the ${maxBytes}-byte cap; not read`,
    );
    this.name = "ManifestTooLargeError";
  }
}

/**
 * The largest version manifest a scheduled job reads, in bytes (#3300). Every manifest read of the
 * daily invocation and of the availability report's own invocation passes it (through
 * {@link SCHEDULED_VERSION_READ}): the import retry engine's three lanes, the import-failure issue
 * sweep, and the availability report. A larger manifest is not read, parsed or listed: the read
 * throws {@link ManifestTooLargeError}, and the caller reads that as unknown.
 *
 * Why 12 MiB: one dataset's read holds the manifest's text and its parsed `files` at once, plus the
 * kept part of the listing, and one invocation has 128 MB. At about 258 bytes of manifest per file
 * that is about 48,700 files; on 2026-12-18 eight production datasets had at least 48,700 files
 * (the largest 110,201), and each is refused here rather than ending the invocation it shares.
 * Measured in workerd under Miniflare with the whole backend bundle loaded, against a local S3
 * stand-in with production-shaped entries, three runs each. The metric is the isolate's committed
 * V8 heap (`totalSize + backingStorageSize` from the inspector's `Runtime.getHeapUsage`), read only
 * at the isolate's yield points, where the inspector is answered: 2 to 14 samples per request, so
 * a peak inside a synchronous stretch can be missed. The bundle alone, after a collection: 45.4 to
 * 46.1 MB committed (37.0 MB used). One dataset of 48,600 files (an 11.97 MiB manifest, just under
 * this cap), every file present, read and report written: 80.5 to 82.4 MB committed. The same
 * manifest with every file missing: 91.2 to 91.7 MB (its 12.1 MB report is over the availability
 * report's bound and is not written). 110,201 files (27.2 MiB): refused unread, no growth. The
 * availability report's write bound (AVAILABILITY_REPORT_MAX_BYTES) holds its worst case, a
 * manifest at this cap with a report at that bound, to 104.4 to 104.9 MB committed. The workerd
 * process's resident memory grew by up to 123.7 MB in that case; it also counts the runtime's own
 * allocations, which the isolate limit does not.
 */
export const SCHEDULED_MANIFEST_MAX_BYTES = 12 * 1024 * 1024;

/**
 * The most one S3 read of a scheduled version check may take, response body included: the
 * manifest GET (with its signed retry) and each page of the `<id>/objects/` listing (#3300). A read
 * that never answers would otherwise hold its job, and the invocation it shares, until the platform
 * ends it. Thirty seconds is far above a normal read: a 12 MiB manifest or a 1,000-key list page
 * answers in about a second.
 */
export const SCHEDULED_VERSION_READ_TIMEOUT_MS = 30_000;

/** The limits a version read takes ({@link verifyDatasetVersionS3WithManifest}). */
export interface VersionReadLimits {
  /** Refuse a manifest over this many bytes with {@link ManifestTooLargeError}, unread. */
  manifestMaxBytes?: number;
  /** Abort each S3 read (manifest and list pages, bodies included) after this many ms. */
  readTimeoutMs?: number;
}

/** The limits every scheduled version read passes: one cap and one timeout (#3300). */
export const SCHEDULED_VERSION_READ: Readonly<Required<VersionReadLimits>> = Object.freeze({
  manifestMaxBytes: SCHEDULED_MANIFEST_MAX_BYTES,
  readTimeoutMs: SCHEDULED_VERSION_READ_TIMEOUT_MS,
});

/** {@link verifyDatasetVersionS3WithManifest}'s answer. */
export interface VersionReadResult {
  integrity: DatasetVersionIntegrityResult;
  /** The manifest's parsed files, or null when there is no usable manifest. */
  files: Record<string, ExpectedManifestFile> | null;
  /** How many listing entries were held in memory: the manifest's annex keys (and their chunks)
   *  that are in S3, never the rest of the listing, and 0 with no manifest (#3300). */
  listingHeld: number;
}

/**
 * The parsed files of `datasetId@version`'s manifest, or null when it is absent or unusable. A
 * function of its own so the manifest's text is unreachable once it returns: the listing that
 * follows never runs beside it (#3300).
 */
async function readManifestFiles(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
  limits: VersionReadLimits | undefined,
): Promise<Record<string, ExpectedManifestFile> | null> {
  const datasetId = storageRootDatasetId(root);
  const maxBytes = limits?.manifestMaxBytes;
  let manifestJson: string | null;
  if (maxBytes === undefined) {
    manifestJson = await getManifest(options, root, version);
  } else {
    const signal =
      limits?.readTimeoutMs === undefined ? undefined : AbortSignal.timeout(limits.readTimeoutMs);
    const read = await getManifestCapped(options, root, version, maxBytes, signal);
    if (read !== null && typeof read === "object") {
      throw new ManifestTooLargeError(datasetId, version, read.bytes, maxBytes);
    }
    manifestJson = read;
  }
  if (!manifestJson) return null;
  const parsedFiles = parseManifestFiles(manifestJson);
  if (!parsedFiles) {
    console.error(
      `[import-integrity] manifest for ${datasetId}@${version} is unparseable or missing "files"`,
    );
  }
  return parsedFiles;
}

/**
 * {@link verifyDatasetVersionS3}, also handing back the manifest's parsed files (null when there
 * is no usable manifest), so a caller that needs them, the availability report, does not read and
 * parse the same manifest a second time (#3300).
 *
 * Memory: the manifest is read once, and of the `<id>/objects/` listing only the objects the
 * comparison looks up are held (`listingHeld`), plus the count and bytes of the rest. A large
 * deposit's listing is never held whole (`listObjectSizeTally`).
 */
export async function verifyDatasetVersionS3WithManifest(
  env: Pick<Bindings, "DB"> & VersionReadS3Env,
  datasetId: string,
  version?: string,
  limits?: VersionReadLimits,
): Promise<VersionReadResult> {
  const options = versionReadS3Options(env);

  // One read for both facts the row holds: where the data is, and the version when none was named.
  const row = await env.DB.prepare(
    `SELECT dataset_id, storage_location, latest_version_doi,
              (SELECT version FROM dataset_versions dv WHERE dv.dataset_id = datasets.dataset_id
               ORDER BY created_at DESC LIMIT 1) AS recorded_version
         FROM datasets WHERE dataset_id = ?`,
  )
    .bind(datasetId)
    .first<
      StorageLocationRow & { latest_version_doi: string | null; recorded_version: string | null }
    >();
  if (!row) throw new DatasetRowMissingError(datasetId);
  const root = storageRootOf(row);

  let resolvedVersion = version ?? null;
  if (!resolvedVersion) {
    // Both columns, one rule (`resolveCurrentVersion`). Reading only
    // `latest_version_doi` resolved nothing for a released ANONYMOUS deposit,
    // which leaves that column NULL on purpose (#1447), so every caller that
    // omits `version` -- the import-retry engine, the availability report, the
    // issue sweep, the admin verify route -- fell to the `expected: null` path
    // and could never reach a `data_complete` verdict for one. The version
    // artifact it goes on to read exists for those deposits: the manifest job
    // that wrote it is the same step that inserted the `dataset_versions` row.
    resolvedVersion = resolveCurrentVersion(row);
  }

  const expected = resolvedVersion
    ? await readManifestFiles(options, root, resolvedVersion, limits)
    : null;

  const manifest =
    expected && resolvedVersion ? { version: resolvedVersion, files: expected } : null;
  const listing = await listObjectSizeTally(
    options,
    objectsPrefix(root),
    manifestLookupFilter(manifest?.files ?? null),
    limits?.readTimeoutMs,
  );
  return {
    integrity: computeVersionIntegrity(manifest, listing.sizes, listing),
    files: manifest?.files ?? null,
    listingHeld: listing.sizes.size,
  };
}
