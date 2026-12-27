/**
 * S3 service using aws4fetch
 *
 * Handles presigned URL generation (upload/download), version manifests,
 * S3 Object Lock, bucket policy management, object deletion, and archive
 * download URLs. Uses aws4fetch for Cloudflare Workers compatibility.
 */

import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { DERIVATIVE_FOLDER_RE } from "../../../shared/contract/derivatives.js";
import { type VersionTag, toVersionTag } from "../../../shared/contract/version.js";
import {
  DERIVATIVES_SEGMENT,
  type StorageRoot,
  allStorageRoots,
  archiveObjectKey,
  archivesPrefix,
  derivativesPrefix,
  hasDotSegment,
  isPrepublishRoot,
  legacyArchiveObjectKey,
  objectKey,
  objectsPrefix,
  objectsWirePrefix,
  publicStorageRoot,
  storageRootDatasetId,
  versionKey,
  versionPrefix,
  zarrKey,
} from "../../../shared/storage-location.js";
import { readCappedText } from "../lib/capped-read.js";
import { escapeXml, unescapeXml } from "../lib/escape.js";
import type { Bindings } from "../types/bindings.js";
import {
  type BucketPolicy,
  BucketPolicyFullError,
  DERIVATIVE_CARVE_OUT_TIERS,
  MAX_BUCKET_POLICY_BYTES,
  POLICY_DERIVATIVES_CLOSED_TAG,
  POLICY_NEAR_CAP_TAG,
  type PolicyWriteContext,
  type PolicyWriteSource,
  type PublicPolicyPreflight,
  addPrivateDataset,
  areDerivativesClosed,
  derivativeStateKey,
  excludesPrepublish,
  isDatasetPrivate,
  isDerivativesPrivate,
  isPolicyNearCap,
  listDerivativeCarveOuts,
  listPrivateDatasets,
  planEntryDrop,
  planPublicationUndo,
  planVisibilityTransition,
  policyByteSize,
  preflightPublicPolicySize,
  withDerivativeCarveOuts,
  withExactDerivativeCarveOuts,
} from "./bucket-policy.js";
import { type FloorStoreSize, floorStoreSizes } from "./compute-floor-memory.js";
import { isValidDatasetId } from "./datasetId.js";
import { testS3EndpointOverride } from "./environment.js";
import {
  APPROVAL_TAKES_ENTRY_SQL,
  ENTRY_MUST_STAY_SQL,
  EntryMustStayError,
  NEEDS_OWN_ENTRY_SQL,
  entriesThatMustStay,
} from "./public-root-entry.js";

export interface PresignedUrlOptions {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Belongs to temporary keys (a role's): S3 answers those 403 InvalidAccessKeyId without it. The Worker's keys have none. */
  sessionToken?: string;
  /**
   * TEST-ONLY origin override, the same idiom `ZarrFidelityS3Options` and
   * `ZarrCatalogS3Options` already use: a test points a read at a local
   * `Bun.serve()` receiver instead of mocking `fetch`. Unset in every
   * deployment, where the bucket's real endpoint is derived below.
   */
  endpointUrl?: string;
}

/**
 * The one place a Worker's bindings become S3 read options (#633). `S3_ENDPOINT_URL` is the same
 * test-only origin override `PresignedUrlOptions.endpointUrl` documents, and it passes through
 * `testS3EndpointOverride`: honored only in a recognized non-production environment, dropped
 * otherwise (an unset or unknown `ENVIRONMENT` counts as production), so a stray value on a
 * deployed Worker cannot redirect data-plane, page-bundle, manifest-coverage or neurobagel reads
 * (#1987). A production-shaped test therefore reaches its stand-in where the network begins
 * (the bucket's own host rerouted), never through this override.
 */
export function s3OptionsFromEnv(env: Bindings): PresignedUrlOptions {
  return {
    bucket: env.S3_BUCKET,
    region: env.AWS_REGION,
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    endpointUrl: testS3EndpointOverride(env),
  };
}

interface GenerateUrlsParams {
  prefix: string;
  files: string[];
  expiresIn?: number; // seconds, default 3600 (1 hour)
}

// Bucket-policy shape and pure transforms live in ./bucket-policy.ts. The
// public-access model is documented there: a single public-by-default Allow
// with a NotResource carve-out for private (and staging) prefixes.

/**
 * Create an AWS client for S3 operations
 */
export function createS3Client(options: PresignedUrlOptions): AwsClient {
  return new AwsClient({
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    sessionToken: options.sessionToken,
    region: options.region,
    service: "s3",
  });
}

/** Whether a key holds a control character or half of a surrogate pair, which no address carries faithfully. */
function hasUnaddressable(key: string): boolean {
  for (const char of key) {
    const code = char.codePointAt(0) as number;
    if (code < 0x20 || code === 0x7f || (code >= 0xd800 && code <= 0xdfff)) return true;
  }
  return false;
}

/**
 * Reject a traversal, a `.` segment, an absolute path, a backslash, a control
 * character, half of a surrogate pair, `#` or `?` in an S3 key. Each is checked
 * on the raw string and on its URL-decoded form, decoded once (so `%2e%2e` and
 * `%23` are caught). A twice-encoded `%252e` or `%2523` is accepted: `new URL`
 * does not decode it either, so it stays one
 * literal path segment. A malformed escape (a bare `%`, as in `100%.txt`)
 * cannot be decoded and is rejected with the same error.
 *
 * `#` and `?` are the WHATWG `URL` parser's fragment and query delimiters.
 * {@link generatePresignedGetUrl}, {@link generatePresignedPutUrls} and
 * {@link buildPublicObjectUrl} concatenate the key into a string before
 * parsing it, so a key carrying either one would be truncated (or would
 * corrupt the signed query string) instead of naming the object it claims to
 * (#1530). {@link fetchS3Object} encodes each segment, so it is not exposed to
 * that; it calls this anyway so all four refuse the same input.
 *
 * `label` only names the thing in the error message: `generatePresignedPutUrls`
 * passes `"file path"` because the upload routes map that wording to a 400.
 */
export function assertValidS3Key(key: string, label = "S3 key"): void {
  let decoded: string;
  try {
    decoded = decodeURIComponent(key);
  } catch {
    throw new Error(`Invalid ${label}: ${key}`);
  }
  if (
    hasDotSegment(key) ||
    hasDotSegment(decoded) ||
    decoded.includes("..") ||
    decoded.startsWith("/") ||
    decoded.includes("\\") ||
    hasUnaddressable(decoded) ||
    hasUnaddressable(key) ||
    decoded.includes("#") ||
    decoded.includes("?") ||
    key.includes("..") ||
    key.startsWith("/") ||
    key.includes("\\") ||
    key.includes("#") ||
    key.includes("?")
  ) {
    throw new Error(`Invalid ${label}: ${key}`);
  }
}

/**
 * Generate presigned PUT URLs for uploading files
 */
export async function generatePresignedPutUrls(
  options: PresignedUrlOptions,
  params: GenerateUrlsParams,
): Promise<Record<string, string>> {
  const { bucket, region } = options;
  const { prefix, files, expiresIn = 3600 } = params;

  const aws = createS3Client(options);
  const urls: Record<string, string> = {};
  const origin = `https://${bucket}.s3.${region}.amazonaws.com`;
  const under = new URL(`${origin}/${prefix}/`).pathname;

  for (const file of files) {
    assertValidS3Key(file, "file path");
    const key = `${prefix}/${file}`;
    // Every address signed here is one under the prefix.
    if (!new URL(`${origin}/${key}`).pathname.startsWith(under)) {
      throw new Error(`Invalid file path: ${file}`);
    }
    // Include X-Amz-Expires in URL BEFORE signing so it's part of the signature
    const url = `https://${bucket}.s3.${region}.amazonaws.com/${key}?X-Amz-Expires=${expiresIn}`;

    // Create presigned PUT URL with expiration included in signature
    const signedRequest = await aws.sign(url, {
      method: "PUT",
      aws: { signQuery: true },
    });

    urls[file] = signedRequest.url;
  }

  return urls;
}

/**
 * Generate presigned GET URL for downloading a file.
 *
 * `responseContentDisposition`, when set, becomes a `response-content-disposition`
 * query parameter that S3 echoes back as the `Content-Disposition` response
 * header. The value is URL-encoded and included in the SigV4 signature, so it
 * cannot be tampered with after presigning. Used by the data.nemar.org route to
 * force BIDS-shaped filenames despite content-addressed object names.
 */
export async function generatePresignedGetUrl(
  options: PresignedUrlOptions,
  key: string,
  expiresIn = 3600,
  responseContentDisposition?: string,
): Promise<string> {
  assertValidS3Key(key);
  const { bucket, region } = options;
  const aws = createS3Client(options);

  // Include X-Amz-Expires (and optional response-content-disposition) in the URL
  // BEFORE signing so aws4fetch canonicalises them into the signature.
  //
  // The disposition value MUST be URL-encoded here even though aws4fetch
  // re-canonicalises searchParams later: the raw value contains `;`, `=`,
  // `"`, and (for some filenames) `&`, all of which would derail URL/query
  // parsing before aws4fetch ever sees them. The `new URL(url)` call inside
  // aws4fetch decodes one layer back to the original string, which is then
  // re-encoded for the SigV4 canonical form, so the on-wire URL and the
  // canonical-string-to-sign agree.
  const queryParts = [`X-Amz-Expires=${expiresIn}`];
  if (responseContentDisposition) {
    queryParts.push(
      `response-content-disposition=${encodeURIComponent(responseContentDisposition)}`,
    );
  }
  const url = `https://${bucket}.s3.${region}.amazonaws.com/${key}?${queryParts.join("&")}`;

  const signedRequest = await aws.sign(url, {
    method: "GET",
    aws: { signQuery: true },
  });

  return signedRequest.url;
}

/**
 * Build the plain, query-string-free public URL for an S3 object (#1522).
 *
 * This is a low-level URL helper; `manifest.json` now emits stable data-plane
 * routes for every dataset (ADR 0095). Direct S3 URLs remain useful to
 * operational code and regression checks that specifically need to verify
 * S3 path encoding or public-object behavior.
 *
 * SAME ENCODING AS THE PRESIGNER, ON PURPOSE. `generatePresignedGetUrl`
 * builds its pre-signature URL the same way: a bare string-concatenated key,
 * no manual percent-encoding, fed to `new URL(...)` (inside aws4fetch's
 * signer, which parses the URL before it ever adds a query parameter). This
 * function does the identical concatenation and `new URL(...)` parse, with no
 * signing step after it, so a key that produces one path here produces the
 * SAME path there -- verified for real, not just by inspection, in
 * `s3-public-url.test.ts`'s comparison against a signed URL for the same key.
 *
 * `endpointUrl` is honored (unlike `generatePresignedGetUrl`, which hardcodes
 * the production host) because this function's whole compatibility claim --
 * "the URL this emits actually serves the object, GET and Range" -- has to be
 * checked against a real HTTP server in a test, not just read off the string.
 * Unset in every deployment, exactly as every other `endpointUrl` use in this
 * file already documents.
 */
export function buildPublicObjectUrl(options: PresignedUrlOptions, key: string): string {
  assertValidS3Key(key);
  const { bucket, region, endpointUrl } = options;
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  return new URL(`${origin}/${key}`).toString();
}

/**
 * Generate presigned URLs for staging area (PR uploads)
 */
export async function generateStagingUrls(
  options: PresignedUrlOptions,
  prNumber: number,
  datasetId: string,
  files: string[],
): Promise<{
  uploadUrls: Record<string, string>;
  stagingPrefix: string;
}> {
  const stagingPrefix = `staging/pr-${prNumber}/${datasetId}/objects`;

  const uploadUrls = await generatePresignedPutUrls(options, {
    prefix: stagingPrefix,
    files,
    expiresIn: 3600, // 1 hour for staging uploads
  });

  return { uploadUrls, stagingPrefix };
}

/**
 * Generate presigned URLs for final dataset upload
 */
export async function generateDatasetUploadUrls(
  options: PresignedUrlOptions,
  root: StorageRoot,
  files: string[],
): Promise<Record<string, string>> {
  return generatePresignedPutUrls(options, {
    prefix: objectsWirePrefix(root),
    files,
    expiresIn: 3600,
  });
}

// ---------------------------------------------------------------------------
// S3 ListObjectsV2 pagination helper
// ---------------------------------------------------------------------------

async function* listObjectPages(
  options: PresignedUrlOptions,
  prefix: string,
  /** When set, each page's request and body read is aborted after this many ms (#3300). */
  pageTimeoutMs?: number,
): AsyncGenerator<string> {
  const { bucket, region, endpointUrl } = options;
  const aws = createS3Client(options);
  let continuationToken: string | undefined;

  do {
    const params = new URLSearchParams({
      "list-type": "2",
      prefix,
      ...(continuationToken ? { "continuation-token": continuationToken } : {}),
    });

    // endpointUrl (#1514): same test-only override every other function in
    // this file honors (see PresignedUrlOptions); this generator was the one
    // holdout that built its URL from the literal AWS host unconditionally,
    // which left getArchiveSize/getDatasetS3Stats/listObjectKeys with no way
    // to be driven by a local Bun.serve stand-in at their real entry point.
    const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
      /\/+$/,
      "",
    );
    const url = `${origin}/?${params.toString()}`;
    const response = await aws.sign(url, { method: "GET" });
    // One signal per page, for the request and its body read.
    const res = await fetch(
      response,
      pageTimeoutMs === undefined ? undefined : { signal: AbortSignal.timeout(pageTimeoutMs) },
    );

    if (!res.ok) {
      throw new Error(`Failed to list objects: HTTP ${res.status}`);
    }

    const xml = await res.text();

    if (!xml.includes("<ListBucketResult")) {
      throw new Error(`Unexpected S3 response (not ListBucketResult): ${xml.slice(0, 200)}`);
    }

    yield xml;

    const truncated = xml.includes("<IsTruncated>true</IsTruncated>");
    if (truncated) {
      const tokenMatch = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
      if (!tokenMatch?.[1]) {
        throw new Error("S3 response is truncated but no NextContinuationToken found");
      }
      continuationToken = tokenMatch[1];
    } else {
      continuationToken = undefined;
    }
  } while (continuationToken);
}

/**
 * Get total size and object count for a dataset's S3 objects.
 * Uses S3 ListObjectsV2 for real file sizes (git tree shows symlink sizes for annexed files).
 *
 * @param maxPages - If provided, stop counting after this many LIST pages and
 *   return `objectCount: undefined` to signal that the total is unknown. This
 *   caps the Cloudflare Workers subrequest cost when called from within the
 *   publish orchestrator (each LIST page = 1 subrequest). Callers that need
 *   the authoritative total should pass `undefined` (default = unlimited).
 *
 * @warning When `maxPages` is exceeded, `totalSize` reflects only the pages
 *   scanned — it is a partial sum, not the dataset's true total. Callers
 *   MUST check whether `objectCount === undefined` before relying on
 *   `totalSize` for anything that requires an accurate byte count (e.g. DOI
 *   metadata, download size display). Discard or label it clearly if capped.
 */
export async function getDatasetS3Stats(
  options: PresignedUrlOptions,
  root: StorageRoot,
  maxPages?: number,
): Promise<{ totalSize: number; objectCount: number | undefined }> {
  let totalSize = 0;
  let objectCount = 0;
  let pageCount = 0;

  for await (const xml of listObjectPages(options, objectsPrefix(root))) {
    pageCount++;
    if (maxPages !== undefined && pageCount > maxPages) {
      // Cap exceeded: return undefined so the caller knows the count is
      // incomplete rather than silently returning a low number.
      return { totalSize, objectCount: undefined };
    }
    const contentMatches = xml.matchAll(
      /<Contents>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g,
    );
    for (const match of contentMatches) {
      totalSize += Number.parseInt(match[1], 10);
      objectCount++;
    }
  }

  return { totalSize, objectCount };
}

/**
 * List all object keys under a given prefix.
 */
export async function listObjectKeys(
  options: PresignedUrlOptions,
  prefix: string,
): Promise<string[]> {
  const keys: string[] = [];

  for await (const xml of listObjectPages(options, prefix)) {
    for (const match of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
      keys.push(match[1]);
    }
  }

  return keys;
}

export interface S3ListEntry {
  key: string;
  size: number;
  lastModified: string;
}

export interface S3ListResult {
  contents: S3ListEntry[];
  commonPrefixes: string[];
  truncated: boolean;
}

/**
 * One-level S3 listing with `delimiter=/`. Returns immediate-child objects in
 * `contents` and immediate-child sub-directories in `commonPrefixes` (each
 * already ends in `/`). Truncation is reported back so callers can decide
 * whether to ignore, follow continuation, or render a "listing truncated"
 * affordance.
 *
 * Unlike `listObjectPages`, this does a SINGLE round-trip — it is meant for
 * interactive directory rendering (the data.nemar.org `/qa/*` route), not
 * bulk enumeration. The route caller pages by setting `prefix` deeper.
 */
export async function listObjectsWithDelimiter(
  options: PresignedUrlOptions,
  prefix: string,
  maxKeys = 1000,
): Promise<S3ListResult> {
  const { bucket, region, endpointUrl } = options;
  const aws = createS3Client(options);

  const params = new URLSearchParams({
    "list-type": "2",
    prefix,
    delimiter: "/",
    "max-keys": String(maxKeys),
  });
  // `endpointUrl` is unset in every deployment; it lets a test list against a local server.
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const url = `${origin}/?${params.toString()}`;
  const signed = await aws.sign(url, { method: "GET" });
  const res = await fetch(signed);
  if (!res.ok) {
    throw new Error(`Failed to list objects (prefix=${prefix}): HTTP ${res.status}`);
  }
  const xml = await res.text();
  if (!xml.includes("<ListBucketResult")) {
    throw new Error(`Unexpected S3 response (not ListBucketResult): ${xml.slice(0, 200)}`);
  }

  const contents: S3ListEntry[] = [];
  const contentMatches = xml.matchAll(
    /<Contents>[\s\S]*?<Key>([^<]+)<\/Key>[\s\S]*?<LastModified>([^<]+)<\/LastModified>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g,
  );
  for (const match of contentMatches) {
    contents.push({
      key: match[1],
      lastModified: match[2],
      size: Number.parseInt(match[3], 10),
    });
  }

  const commonPrefixes: string[] = [];
  const prefixMatches = xml.matchAll(
    /<CommonPrefixes>\s*<Prefix>([^<]+)<\/Prefix>\s*<\/CommonPrefixes>/g,
  );
  for (const match of prefixMatches) {
    commonPrefixes.push(match[1]);
  }

  const truncated = xml.includes("<IsTruncated>true</IsTruncated>");
  return { contents, commonPrefixes, truncated };
}

/**
 * Parse one ListBucketResult XML page's `<Contents>` entries into `sizes`
 * (mutated in place): S3 key with `prefix` stripped -> size. Extracted from
 * listObjectSizes so multi-page merging is testable purely, with no I/O at
 * all: feed it two synthetic pages and assert both merge into one Map.
 * `listObjectPages` gained an `endpointUrl` override seam of its own (#1514,
 * `PresignedUrlOptions`), so a live-page test is also possible now (see the
 * admin archive-sweep route test), but this pure parser test stays -- it is
 * cheaper and does not depend on a server being reachable. Exported for
 * testing.
 */
export function mergeObjectSizesPage(
  xml: string,
  prefix: string,
  sizes: Map<string, number>,
): void {
  const contentMatches = xml.matchAll(
    /<Contents>[\s\S]*?<Key>([^<]+)<\/Key>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g,
  );
  for (const match of contentMatches) {
    const key = match[1];
    if (!key.startsWith(prefix)) continue;
    const stripped = key.slice(prefix.length);
    if (stripped.length === 0) continue; // the prefix "directory" placeholder
    sizes.set(stripped, Number.parseInt(match[2], 10));
  }
}

/**
 * Full paginated listing of every object under `prefix` as a key -> size map
 * (S3 key with the prefix stripped, mirroring the CLI's listExistingObjects
 * in src/lib/s3-server-copy.ts). Unlike listObjectsWithDelimiter (one page,
 * directory-style), this drains every page via listObjectPages -- the
 * retry-engine's per-key integrity check (verifyDatasetVersionS3,
 * import-integrity.ts, #969) needs the COMPLETE destination listing to
 * detect missing/zero-byte objects, not just the first 1000.
 */
export async function listObjectSizes(
  options: PresignedUrlOptions,
  prefix: string,
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for await (const xml of listObjectPages(options, prefix)) {
    mergeObjectSizesPage(xml, prefix, sizes);
  }
  return sizes;
}

/** {@link listObjectSizeTally}'s answer: the kept entries, and the count and bytes of every object. */
export interface ObjectSizeTally {
  /** The objects `keep` accepted, prefix stripped, with their S3-reported sizes. */
  sizes: Map<string, number>;
  /** Every object listed under the prefix, kept or not (the prefix placeholder excluded). */
  count: number;
  /** The summed size of every object listed under the prefix, kept or not. */
  bytes: number;
}

/**
 * The full paginated listing of `prefix`, like {@link listObjectSizes}, but holding in memory only
 * the objects `keep` accepts (called with the prefix-stripped key) and a running count and byte total
 * of all of them. A caller that looks up only known keys holds those keys, not the whole listing
 * (#3300: a whole `<id>/objects/` listing of a large deposit, held as one Map, is tens of megabytes
 * of a Worker invocation's 128 MB, and the daily tick shares that one invocation's memory).
 */
export async function listObjectSizeTally(
  options: PresignedUrlOptions,
  prefix: string,
  keep: (key: string) => boolean,
  /** When set, each page's request and body read is aborted after this many ms. */
  pageTimeoutMs?: number,
): Promise<ObjectSizeTally> {
  const tally: ObjectSizeTally = { sizes: new Map(), count: 0, bytes: 0 };
  for await (const xml of listObjectPages(options, prefix, pageTimeoutMs)) {
    const page = new Map<string, number>();
    mergeObjectSizesPage(xml, prefix, page);
    for (const [key, size] of page) {
      tally.count++;
      tally.bytes += size;
      if (keep(key)) tally.sizes.set(key, size);
    }
  }
  return tally;
}

export interface BoundedS3ObjectList {
  /** Full object keys, with their exact S3-reported sizes. */
  sizes: Map<string, number>;
  /** False when the page or object budget prevented a complete listing. */
  complete: boolean;
}

const BOUNDED_LIST_PAGE_SIZE = 256;
export const BOUNDED_LIST_MAX_PAGES = 2;
const BOUNDED_LIST_MAX_OBJECTS = BOUNDED_LIST_PAGE_SIZE * BOUNDED_LIST_MAX_PAGES;

/**
 * List a bounded prefix without ever treating a capped or malformed result as
 * complete. Used by the file data plane to discover annex chunks: a normal
 * complete 95-chunk upload fits comfortably in this two-page budget, while an
 * unusually large or noisy prefix fails closed instead of consuming unbounded
 * Worker subrequests or memory.
 */
export async function listObjectSizesBounded(
  options: PresignedUrlOptions,
  prefix: string,
): Promise<BoundedS3ObjectList> {
  const { bucket, region, endpointUrl } = options;
  const aws = createS3Client(options);
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const sizes = new Map<string, number>();
  let continuationToken: string | undefined;

  for (let page = 0; page < BOUNDED_LIST_MAX_PAGES; page++) {
    const params = new URLSearchParams({
      "list-type": "2",
      "encoding-type": "url",
      "max-keys": String(BOUNDED_LIST_PAGE_SIZE),
      prefix,
      ...(continuationToken ? { "continuation-token": continuationToken } : {}),
    });
    const signed = await aws.sign(`${origin}/?${params.toString()}`, { method: "GET" });
    const response = await fetch(signed);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Failed to list chunk objects: HTTP ${response.status}`);
    }

    const xml = await response.text();
    if (!xml.includes("<ListBucketResult")) {
      throw new Error("Unexpected S3 chunk-list response");
    }
    for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const keyMatch = match[1]?.match(/<Key>([\s\S]*?)<\/Key>/);
      const sizeMatch = match[1]?.match(/<Size>(\d+)<\/Size>/);
      if (!keyMatch?.[1] || !sizeMatch?.[1]) {
        throw new Error("Malformed S3 chunk-list entry");
      }
      let key: string;
      try {
        key = decodeURIComponent(unescapeXml(keyMatch[1]));
      } catch {
        throw new Error("Malformed encoded key in S3 chunk-list entry");
      }
      const size = Number(sizeMatch[1]);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error("Malformed size in S3 chunk-list entry");
      }
      if (!key.startsWith(prefix)) continue;
      if (sizes.has(key)) throw new Error("Duplicate key in S3 chunk-list response");
      sizes.set(key, size);
      if (sizes.size > BOUNDED_LIST_MAX_OBJECTS) return { sizes, complete: false };
    }

    const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
    if (!truncated) return { sizes, complete: true };
    const token = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1];
    if (!token) throw new Error("Truncated S3 chunk listing has no continuation token");
    continuationToken = unescapeXml(token);
  }

  return { sizes, complete: false };
}

/**
 * Send a request aws4fetch signed with `cache: "no-store"`, so it bypasses
 * Cloudflare's cache (#2656). Without it, a Worker's request for an extension
 * Cloudflare caches by default (`.gz`, `.jpg`, `.zip`) goes through that
 * cache, and a cacheable HEAD that misses may reach S3 as a GET, which a SigV4
 * signature made for HEAD does not cover: S3 answers 403 (the suspected cause
 * of #2656, not yet confirmed). A cached answer is also wrong for a caller
 * that reads a per-request header, such as the `x-amz-version-id`
 * {@link lockObjectKeys} locks.
 *
 * The option is applied after signing and changes nothing that is signed
 * (method, URL, signed headers). Cloudflare's documentation says the runtime
 * then sets `Pragma: no-cache` and `Cache-Control: no-cache` on the request;
 * both are outside `SignedHeaders`, which S3 allows. So only GET and HEAD are
 * accepted, and any other method is refused before anything is sent: a PUT
 * that stores an object would have S3 keep that `Cache-Control` as the
 * object's metadata.
 *
 * Workers accept the option from compatibility date 2024-11-11
 * (`cache_option_enabled`) and throw below it; `wrangler-sccn.toml` is on
 * 2024-12-01, and `test/s3-fetch-no-cache.test.ts` pins that.
 *
 * Exported for that test only.
 */
export async function fetchSignedNoStore(signed: Request, signal?: AbortSignal): Promise<Response> {
  if (signed.method !== "GET" && signed.method !== "HEAD") {
    throw new Error(
      `fetchSignedNoStore sends only GET and HEAD, not ${signed.method}: the Cache-Control header no-store adds would be stored with an object`,
    );
  }
  // The workers-types entrypoint this backend compiles against predates the
  // `cache` field, so the init declares it.
  const noStore: RequestInit & { cache: "no-store" } = {
    cache: "no-store",
    ...(signal === undefined ? {} : { signal }),
  };
  return fetch(new Request(signed, noStore));
}

/**
 * Authenticated object request used by the data plane after its visibility,
 * version and manifest-path gates. `Range` is sent to S3 for chunk slices;
 * callers construct it only from parsed, bounded byte offsets.
 *
 * Sent past Cloudflare's cache through {@link fetchSignedNoStore} (#2656): a
 * signed HEAD for an extension Cloudflare caches by default could otherwise
 * reach S3 as a GET its signature does not cover, which the data plane
 * answers with a 503.
 */
export async function fetchS3Object(
  options: PresignedUrlOptions,
  key: string,
  request: { method: "GET" | "HEAD"; range?: string; signal?: AbortSignal },
): Promise<Response> {
  assertValidS3Key(key);
  const { bucket, region, endpointUrl } = options;
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const encodedKey = encodeKeyPath(key);
  const headers = request.range ? { Range: request.range } : undefined;
  const signed = await createS3Client(options).sign(`${origin}/${encodedKey}`, {
    method: request.method,
    headers,
  });
  return fetchSignedNoStore(signed, request.signal);
}

// ---------------------------------------------------------------------------
// Shared utilities
// ---------------------------------------------------------------------------

export function extractExtensions(paths: string[]): string[] {
  const exts = new Set<string>();
  for (const p of paths) {
    const lastDot = p.lastIndexOf(".");
    if (lastDot > 0) exts.add(p.slice(lastDot));
  }
  return [...exts].sort();
}

/**
 * Upload a JSON manifest to S3 at the dataset's version path.
 * Stored at: <datasetId>/version/v<version>.json
 */
export async function uploadManifest(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: VersionTag,
  manifestJson: string,
): Promise<void> {
  const { bucket, region } = options;
  const aws = createS3Client(options);
  const key = versionArtifactKey(root, version, "");
  const encodedKey = encodeKeyPath(key);
  const url = `https://${bucket}.s3.${region}.amazonaws.com/${encodedKey}`;

  const signed = await aws.sign(url, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
    },
    body: manifestJson,
  });

  const response = await fetch(signed);
  if (!response.ok) {
    throw new Error(`Failed to upload manifest: HTTP ${response.status}`);
  }
}

/**
 * Get a manifest from S3. Returns null when it reads as absent (see
 * {@link fetchManifestObject}: a 404); throws when S3 could not say: a 5xx, a
 * network error, or a signed retry that failed or was refused. A caller that treats null as
 * "missing" therefore never heals, regenerates or reports over a manifest it
 * merely could not read because of an outage.
 *
 * Manifest objects are uploaded with public-read by the publication
 * pipeline (data.nemar.org loads them on every dataset page hit).
 * Fetch unsigned so a Worker-side AWS credentials outage does not also
 * take down dataset browsing. Falls back to a signed GET if unsigned
 * is rejected (private / pre-publish datasets).
 *
 * This reads the whole object into one string. The data plane no longer
 * does (#1502): a large manifest is tens of megabytes, and it reads the body
 * as a stream through {@link fetchManifestObject} instead.
 */
export async function getManifest(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
): Promise<string | null> {
  const fetched = await fetchManifestOrThrow(options, root, version);
  return fetched.kind === "found" ? fetched.response.text() : null;
}

/** {@link fetchManifestObject}, with `unavailable` thrown as {@link getManifest} throws it. */
async function fetchManifestOrThrow(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
  signal?: AbortSignal,
): Promise<Exclude<ManifestObjectFetch, ManifestUnavailable>> {
  const fetched = await fetchManifestObject(
    options,
    root,
    toVersionTag(version),
    undefined,
    signal,
  );
  if (fetched.kind === "unavailable") {
    if (fetched.reason === "signed-fallback-refused") {
      throw new S3ReadError(
        `Failed to get manifest after signed retry: ${fetched.cause}`,
        "permission",
        403,
      );
    }
    throw new Error(`Failed to get manifest: ${fetched.reason}`);
  }
  return fetched;
}

/** {@link getManifestCapped}'s answer when the manifest is larger than the cap: it was not read. */
export interface ManifestTooLarge {
  tooLarge: true;
  /** The manifest's size from `Content-Length`, or null when S3 sent none (the cap was hit reading). */
  bytes: number | null;
}

/**
 * The body length a response's headers state for the bytes `text()` will decode, or null when they
 * state none that can be trusted: no `Content-Length`, one that is not all digits (an empty header
 * included), or a `Content-Encoding` other than `identity`, whose `Content-Length` counts the
 * encoded bytes, not the decoded body (#3300).
 */
export function declaredBodyLength(headers: Headers): number | null {
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding && encoding !== "identity") return null;
  const length = headers.get("content-length")?.trim();
  if (length === undefined || !/^\d+$/.test(length)) return null;
  return Number(length);
}

/**
 * {@link getManifest} with a byte ceiling (#3300): a manifest over `maxBytes` is never held whole.
 * A trusted `Content-Length` ({@link declaredBodyLength}) over the cap refuses it before any of the
 * body is read (S3 always sends one); otherwise the read stops at the cap ({@link readCappedText}).
 * `signal` bounds the request and the body read. Same `null` for absence and the same throws as
 * {@link getManifest}.
 */
export async function getManifestCapped(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | ManifestTooLarge | null> {
  const fetched = await fetchManifestOrThrow(options, root, version, signal);
  if (fetched.kind !== "found") return null;
  const declared = declaredBodyLength(fetched.response.headers);
  if (declared !== null) {
    if (declared > maxBytes) {
      await fetched.response.body?.cancel().catch(() => {});
      return { tooLarge: true, bytes: declared };
    }
    // Within the cap by its declared length: read it as one string. readCappedText holds the
    // chunks, a joined copy and the decoded string at once, which measured about 17 MB more at
    // the cap in workerd than this.
    return fetched.response.text();
  }
  const text = await readCappedText(fetched.response, maxBytes);
  return text === null ? { tooLarge: true, bytes: null } : text;
}

/**
 * The manifest could not be read. The signed retry failed to reach S3 or S3 refused it.
 * The Worker holds `s3:ListBucket`, so a missing key answers a signed request with 404.
 */
export type ManifestUnavailable =
  | { kind: "unavailable"; reason: "signed-fallback-failed" }
  | { kind: "unavailable"; reason: "signed-fallback-refused"; cause: "HTTP 403" };

/**
 * What {@link fetchManifestObject} found. `not_modified` is only ever
 * returned for a conditional request. `absent` is a 404.
 * A signed retry that fails or is refused leaves the object `unavailable`;
 * a reader answers it as a transient
 * failure ("A transient backend condition answers 503 with Retry-After"),
 * never as "not published". A 5xx or a network error on the request itself
 * is not an outcome here: it throws, and a reader that wants one answer for
 * every transient failure treats that throw as `unavailable` too (the data
 * plane's `queryManifest` does).
 */
export type ManifestObjectFetch =
  | { kind: "found"; response: Response }
  | { kind: "not_modified" }
  | { kind: "absent" }
  | ManifestUnavailable;

/**
 * GET a version manifest and hand back the response unread, so the caller
 * decides whether the body is streamed or buffered. {@link getManifest} is
 * built on it. Unsigned first, then a signed retry on 403; the outcomes are
 * those of {@link ManifestObjectFetch}, and any other failure throws.
 *
 * `ifNoneMatch` makes the request conditional on the object having changed
 * since the ETag the caller already holds; S3 answers 304 with no body when
 * it has not, which is what lets the data plane's edge copy be revalidated on
 * every use without moving the manifest's bytes again.
 */
export async function fetchManifestObject(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: VersionTag,
  conditional?: { ifNoneMatch: string },
  /** Bounds both requests and the caller's body read (#3300). */
  signal?: AbortSignal,
): Promise<ManifestObjectFetch> {
  const datasetId = storageRootDatasetId(root);
  const { bucket, region, endpointUrl } = options;
  const versionTag = toVersionTag(version);
  const key = versionArtifactKey(root, versionTag, "");
  const encodedKey = encodeKeyPath(key);
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const url = `${origin}/${encodedKey}`;
  const headers: Record<string, string> | undefined = conditional
    ? { "If-None-Match": conditional.ifNoneMatch }
    : undefined;

  let response = await fetch(url, headers || signal ? { headers, signal } : undefined);
  if (response.status === 403) {
    // An unsigned request cannot establish whether the key exists.
    // Retry as the Worker, which can read private and pre-publish manifests.
    // The refusal's body is never read, so release it rather than leave the
    // connection to the collector.
    await response.body?.cancel().catch(() => {});
    try {
      const aws = createS3Client(options);
      const signed = await aws.sign(url, { method: "GET", headers });
      response = await fetch(signed, signal ? { signal } : undefined);
    } catch (err) {
      // The retry could not be made at all: nothing was learned about the
      // object, so this is not absence (#1507).
      console.error(
        `[s3] getManifest signed-fallback failed dataset=${datasetId} version=${version}:`,
        err instanceof Error ? err.message : String(err),
      );
      return { kind: "unavailable", reason: "signed-fallback-failed" };
    }
  }

  if (response.status === 304 && conditional) return { kind: "not_modified" };
  if (response.status === 404) return { kind: "absent" };
  if (response.status === 403) {
    await response.body?.cancel().catch(() => {});
    console.error(
      `[s3] getManifest signed retry refused (HTTP 403) dataset=${datasetId} version=${version}`,
    );
    return { kind: "unavailable", reason: "signed-fallback-refused", cause: "HTTP 403" };
  }
  if (!response.ok) {
    throw new Error(`Failed to get manifest: HTTP ${response.status}`);
  }

  return { kind: "found", response };
}

/**
 * What {@link headManifestObject} found: the same `absent` and `unavailable`
 * outcomes as {@link ManifestObjectFetch}, for the same reasons. `etag` is
 * null only when S3 answered without one, which a caller that needs a
 * fingerprint must treat as unknown.
 */
export type ManifestHead =
  | { kind: "found"; etag: string | null }
  | { kind: "absent" }
  | ManifestUnavailable;

/**
 * HEAD a version manifest for its ETag, moving none of its bytes (epic #1586,
 * phase 4: the Neurobagel writer fingerprints a dataset by it). Same access
 * strategy and outcomes as {@link fetchManifestObject}: unsigned first, a
 * signed retry on 403, `absent` for a 404, `unavailable` when the signed
 * retry cannot be made or is refused, and a throw for any other failure.
 * `endpointUrl` is the same test-only origin override every function here honors.
 */
export async function headManifestObject(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
): Promise<ManifestHead> {
  const datasetId = storageRootDatasetId(root);
  const { bucket, region, endpointUrl } = options;
  const key = versionArtifactKey(root, toVersionTag(version), "");
  const encodedKey = encodeKeyPath(key);
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const url = `${origin}/${encodedKey}`;

  let response = await fetch(url, { method: "HEAD" });
  if (response.status === 403) {
    try {
      const aws = createS3Client(options);
      response = await fetch(await aws.sign(url, { method: "HEAD" }));
    } catch (err) {
      console.error(
        `[s3] headManifestObject signed-fallback failed dataset=${datasetId} version=${version}:`,
        err instanceof Error ? err.message : String(err),
      );
      return { kind: "unavailable", reason: "signed-fallback-failed" };
    }
  }
  if (response.status === 404) return { kind: "absent" };
  if (response.status === 403)
    return { kind: "unavailable", reason: "signed-fallback-refused", cause: "HTTP 403" };
  if (!response.ok) throw new Error(`Failed to HEAD manifest: HTTP ${response.status}`);
  return { kind: "found", etag: response.headers.get("ETag") };
}

/**
 * Build the S3 object key for a per-version JSON artifact. The suffix
 * selects the sibling: "" = the canonical manifest (`version/v<X>.json`),
 * "-summary" = the summary sibling (#559), "-records" = the records sibling
 * (#615). Pure + exported so the key contract is unit-testable without S3.
 */
export function versionArtifactKey(
  root: StorageRoot,
  version: VersionTag,
  suffix: "" | "-summary" | "-records",
): string {
  const versionTag = toVersionTag(version);
  return versionKey(root, `${versionTag}${suffix}.json`);
}

/**
 * What failed when a per-version JSON artifact could not be read (#632). The coverage report
 * needs the kind, because an IAM or credentials problem needs a different operator action than
 * an S3 outage or a network blip: a permission failure across most versions is the one that
 * pages. The message is exactly the text `loadVersionJson` always threw, so the data routes'
 * logs do not change.
 *
 * - `permission`: the signed request could not be built, or S3 answered 403 after the signed
 *   fallback, or any other 4xx except 404, 408 and 429.
 * - `upstream_5xx`: S3 answered 408 (request timeout), 429 (slow down) or a 5xx: S3 is busy or
 *   failing, not refusing (anything not ok that is not one of the permission 4xx counts here).
 * - `transport`: the signed fetch itself threw (DNS, connection refused, reset).
 *
 * `status` is the HTTP status S3 answered, 0 when there is none.
 */
export class S3ReadError extends Error {
  readonly kind: "permission" | "upstream_5xx" | "transport";
  readonly status: number;

  constructor(message: string, kind: S3ReadError["kind"], status: number) {
    super(message);
    this.name = "S3ReadError";
    this.kind = kind;
    this.status = status;
  }
}

/** The signed S3 request reached the bucket and S3 refused it. */
export function isS3ReadRefusal(err: unknown): err is S3ReadError {
  return err instanceof S3ReadError && err.status === 403;
}

/**
 * Shared loader for a per-version JSON sibling artifact (summary/records).
 * Same public-read strategy as getManifest(): unsigned-fetch-first so the
 * route survives a Worker-credentials outage; signed 403 fallback for
 * private / pre-publish artifacts. 404 -> null. A 403 that survives the
 * fallback throws a permission error. The standalone routes answer that
 * refusal with an uncached 503 and Retry-After.
 */
async function fetchVersionJson(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
  suffix: "-summary" | "-records",
  label: string,
): Promise<Response | null> {
  const datasetId = storageRootDatasetId(root);
  const { bucket, region, endpointUrl } = options;
  const key = versionArtifactKey(root, toVersionTag(version), suffix);
  const encodedKey = encodeKeyPath(key);
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const url = `${origin}/${encodedKey}`;

  // A throw from this first, unsigned fetch propagates unchanged (a plain Error, not an
  // S3ReadError), as it always has.
  let response = await fetch(url);
  if (response.status === 403) {
    await response.body?.cancel().catch(() => {});
    const fallbackFailed = (err: unknown, kind: S3ReadError["kind"]) =>
      new S3ReadError(
        `${label} signed-fallback failed dataset=${datasetId} version=${version}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        kind,
        0,
      );
    // Signing and sending are separate steps so the error says which failed: a request that
    // cannot be signed is a credentials problem, a signed request that cannot be sent is not.
    let signed: Request;
    try {
      const aws = createS3Client(options);
      signed = await aws.sign(url, { method: "GET" });
    } catch (err) {
      throw fallbackFailed(err, "permission");
    }
    try {
      response = await fetch(signed);
    } catch (err) {
      throw fallbackFailed(err, "transport");
    }
  }

  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (response.status === 403) {
    await response.body?.cancel().catch(() => {});
    throw new S3ReadError(
      `${label} 403 after fallback (credentials/permissions) for dataset=${datasetId} version=${version}`,
      "permission",
      403,
    );
  }
  if (!response.ok) {
    const status = response.status;
    // 408 and 429 are S3 being slow or throttling, not refusing: they must never page as IAM.
    const refused = status >= 400 && status < 500 && status !== 408 && status !== 429;
    const kind = refused ? "permission" : "upstream_5xx";
    throw new S3ReadError(`Failed to get ${label}: HTTP ${status}`, kind, status);
  }

  return response;
}

/** The text of fetchVersionJson, or null on 404. */
async function loadVersionJson(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
  suffix: "-summary" | "-records",
  label: string,
): Promise<string | null> {
  const response = await fetchVersionJson(options, root, version, suffix, label);
  return response ? response.text() : null;
}

/**
 * Get a summary.json sibling artifact from S3. Returns null if not found.
 * Stored at `<datasetId>/version/v<version>-summary.json`; written by the
 * central manifest-generation workflow (epic #559) alongside manifest.json.
 * Static-passthrough: the route serves the bytes verbatim (the writer owns
 * the shape contract).
 */
export async function loadSummary(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
): Promise<string | null> {
  return loadVersionJson(options, root, version, "-summary", "loadSummary");
}

/** Buffer at most this much declared data for hashing and caching to limit Worker memory use. */
const MAX_BUFFERED_RECORDS_BYTES = 32 * 1024 * 1024;

/** Hash the exact records bytes, or stream a known oversized artifact without a validator. */
export async function loadRecordsWithEtag(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
): Promise<
  | { body: ArrayBuffer; etag: string }
  | { body: ReadableStream<Uint8Array> | null; etag: null }
  | null
> {
  const readFailure = (err: unknown) => {
    if (err instanceof S3ReadError) throw err;
    throw new S3ReadError(
      `loadRecordsWithEtag transport failed: ${err instanceof Error ? err.message : String(err)}`,
      "transport",
      0,
    );
  };
  const response = await fetchVersionJson(
    options,
    root,
    version,
    "-records",
    "loadRecordsWithEtag",
  ).catch(readFailure);
  if (!response) return null;
  if (Number(response.headers.get("Content-Length")) > MAX_BUFFERED_RECORDS_BYTES) {
    return { body: response.body, etag: null };
  }
  const bytes = await response.arrayBuffer().catch(readFailure);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  return { body: bytes, etag: `"sha256:${hex}"` };
}

/**
 * HEAD-check whether an S3 version artifact exists. Used by the
 * /webhooks/manifest-ready callback to confirm the central workflow
 * actually uploaded both manifest.json and summary.json before we
 * commit the dataset_versions row. Suffix examples: "" (manifest),
 * "-summary" (summary sibling), or "-records" (records sibling, #615).
 * Returns true on 200, false on 404, and throws on any other status (so a
 * 5xx doesn't silently masquerade as "missing"). #557 Stream B.
 */
export async function headVersionArtifact(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
  suffix: "" | "-summary" | "-records" = "",
): Promise<boolean> {
  const { bucket, region } = options;
  const aws = createS3Client(options);
  const key = versionArtifactKey(root, toVersionTag(version), suffix);
  const encodedKey = encodeKeyPath(key);
  const url = `https://${bucket}.s3.${region}.amazonaws.com/${encodedKey}`;

  const signed = await aws.sign(url, { method: "HEAD" });
  const response = await fetch(signed);

  if (response.status === 200) return true;
  if (response.status === 404) return false;
  if (response.status === 403) {
    throw new Error(
      `headVersionArtifact 403: likely IAM credentials/permissions error for ${key}. Check AWS_ACCESS_KEY_ID on the Worker.`,
    );
  }
  throw new Error(`Failed to HEAD ${key}: HTTP ${response.status}`);
}

/**
 * List available manifest versions for a dataset.
 * Reads from the version/ prefix under the dataset's S3 directory.
 */
export async function listManifests(
  options: PresignedUrlOptions,
  root: StorageRoot,
): Promise<string[]> {
  const keys = await listObjectKeys(options, versionPrefix(root));
  return keys
    .filter((k) => k.endsWith(".json"))
    .map((k) => {
      const filename = k.split("/").pop() ?? "";
      return filename.replace(".json", "");
    })
    .sort();
}

/**
 * Get the latest zip archive size for a dataset from S3.
 * Scans archives/ prefix and returns the largest (latest version) zip file size in bytes.
 *
 * Matches any key ending `.zip` regardless of the #1491 naming change (old
 * `v<version>.zip` or new `<id>_v<version>.zip`), so this needed no change
 * for that rename. Since #1518 retains at most one archive per dataset, the
 * "largest" heuristic only actually disambiguates during the narrow window
 * between a rebuild's upload and its post-callback cleanup, when the new
 * and outgoing zips can briefly coexist.
 */
export async function getArchiveSize(
  options: PresignedUrlOptions,
  root: StorageRoot,
): Promise<number> {
  let maxSize = 0;
  for await (const xml of listObjectPages(options, archivesPrefix(root))) {
    const matches = xml.matchAll(
      /<Contents>[\s\S]*?<Key>([^<]+)<\/Key>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g,
    );
    for (const match of matches) {
      if (match[1].endsWith(".zip")) {
        const size = Number.parseInt(match[2], 10);
        if (size > maxSize) maxSize = size;
      }
    }
  }
  return maxSize;
}

/**
 * Shape of a single channel-group entry within a zarr index store, as written
 * by generate_zarr.py. Loosely typed (external JSON off S3, not a
 * compile-time-guaranteed shape) -- aggregateRecordingStats validates every
 * field defensively before using it.
 *
 * `rate` is deliberately NOT modeled here. generate_zarr.py caps it per
 * modality at conversion time (`MODALITY_RATES` -- EEG/MEG 250 Hz, IEEG/EMG
 * 1000 Hz), so the stored value describes the Zarr viewer's serving copy, not
 * the recording's true acquisition rate. Surfacing it as
 * `data_summary.sampling_frequency_range` would put NEMAR's own viewer
 * setting into a FAIR metadata field and mislabel every dataset acquired
 * above the cap (most modern EEG). The real rate lives in the BIDS sidecar
 * (`SamplingFrequency` in `*_eeg.json`), populated by a different pipeline
 * (the enrichment/reindex walk) -- out of scope for this phase.
 * `data_summary.sampling_frequency_range` stays unpopulated because of this;
 * do not "fix" that by reading `rate` off this shape.
 */
export interface ZarrIndexGroupJson {
  n_channels?: unknown;
  duration_s?: unknown;
}

/** Shape of a single converted recording entry in index.json's `stores` array. */
export interface ZarrIndexStoreJson {
  groups?: unknown;
}

/**
 * Shape of the parsed `<id>/zarr/index.json` document (subset this module reads).
 *
 * Spans format v1 and v3 (issue #1059). v3 is additive for everything read here:
 * `pending_count`/`pending` and `discovered_count` are new, nothing was removed,
 * and the one v3 REMOVAL (per-store `source_key`, moved to a sibling manifest,
 * #1178 item 5) was never read by this module or by the website. So both
 * versions parse through the same optional fields rather than a discriminated
 * union -- there is no branch to take, and a `format_version` switch here would
 * be a second thing to update for every future additive field.
 *
 * TRUST BOUNDARY: every field is `unknown` because this document is fetched from
 * the serving bucket, not constructed here -- the writer is a cron on another
 * host. The coverage equation `discovered == store + failure + pending` is
 * enforced by that producer (`check_index_invariant` in
 * `scripts/zarr/generate_zarr.py`) before publish; this type asserts nothing
 * about it, and `aggregateRecordingStats` re-derives the sum rather than
 * trusting `discovered_count`, precisely because a type cannot carry a
 * producer's invariant across the wire.
 */
export interface ZarrIndexJson {
  store_count?: unknown;
  stores?: unknown;
  failure_count?: unknown;
  failures?: unknown;
  /** v3: recordings with no store yet that are still expected to convert. */
  pending_count?: unknown;
  pending?: unknown;
  /** v3: raw recordings the walker found, the coverage denominator. */
  discovered_count?: unknown;
}

/**
 * Dataset-level recording statistics aggregated from a zarr index (epic
 * #1144 Phase 2, issue #1146). Column names mirror neuroschema's
 * dataSummary vocabulary (v0.4.0) 1:1 -- see migration 0070 for what NULL
 * means on each field.
 */
export interface RecordingStats {
  totalRecordingDuration: number | null;
  recordingDurationMin: number | null;
  recordingDurationMax: number | null;
  recordingCount: number;
  recordingsUnavailable: number;
  recordingsMeasured: number;
  channelCountMin: number | null;
  channelCountMax: number | null;
}

/**
 * Parse a JSON value as a non-negative finite number, REJECTING (not
 * clamping) anything else: NaN, +/-Infinity, non-numbers, and negatives all
 * become null. Every field this reads (n_channels, duration_s, store_count,
 * failure_count) is `minimum: 0` in the vendored neuroschema bundle, so a
 * negative input is malformed data, not a valid-but-inconvenient value.
 * Rejecting rather than clamping to 0 matters: a clamped negative duration
 * would be indistinguishable from a genuinely measured zero-length
 * recording, which is exactly the ambiguity `measuredCount` below exists to
 * avoid for the "nothing measured" case.
 */
function toFiniteNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Aggregate dataset-level recording statistics from a parsed zarr
 * `index.json` (epic #1144 Phase 2, issue #1146). Pure -- no I/O -- so it is
 * unit-testable against fixtures without a network call. `getZarrIndex`
 * below is the only caller that fetches, and it already has the whole
 * parsed body in hand: this is zero extra network for the feature.
 *
 * Two rules this function must get right, because real data cannot
 * currently falsify either one on its own:
 *
 * 1. MAX within a store, SUM across stores. Channel groups within one store
 *    are concurrent streams of a single recording (biosigIO names them
 *    `{modality}_{rate}hz`, so a file mixing sampling rates yields several
 *    groups); a store's duration is the longest of its groups, never their
 *    sum. Every store sampled across the whole catalog to date has exactly
 *    one group, so max and sum agree everywhere real data can check --
 *    the synthetic multi-group fixture in the test suite is the only thing
 *    that exercises the transposed-rule failure mode.
 *
 * 2. `index.stores` lists only recordings that CONVERTED. ADR 0027 made zarr
 *    discovery raw-only, so `stores` + `failures` + `pending` is the complete
 *    raw set for a dataset converted since that landed. This does NOT describe
 *    every dataset in the bucket today: ADR 0027 is explicit
 *    that stores published under `derivatives/`/`sourcedata/`/`code/` before
 *    the raw-only cutover are a separate, still-in-progress purge, and some
 *    are still served -- an unpurged legacy dataset's `stores` can include a
 *    non-raw entry. Recordings that failed conversion live in a sibling
 *    `failures` array and appear in neither -- so `recordingCount` is a SUM,
 *    never `stores.length` alone, or a corrupt/truncated upstream file
 *    silently vanishes from the count instead of showing up as "unavailable"
 *    (true regardless of the legacy caveat above). `store_count` (the
 *    converter's own authoritative field) is preferred over `stores.length`;
 *    the two should always agree, but the field is the source of truth,
 *    matching `storeCount` below.
 *
 *    Index v3 adds the third bucket, `pending`: recordings with no store that
 *    are still expected to convert (issue #1197). Before it they were in no
 *    list at all -- on008083 had 43 raw recordings, 2 stores, 36 failures, and
 *    five that appeared NOWHERE, so this function computed 38 of 43 and every
 *    number derived from it was quietly short. Pending recordings therefore
 *    count toward `recordingCount` and toward `recordingsUnavailable`: from a
 *    reader's position "no viewer, come back later" and "no viewer, ever" are
 *    both unavailable, and conflating them with "does not exist" is the bug.
 *    `discovered_count` is preferred when present because it is the producer's
 *    own denominator and the invariant it enforces
 *    (`discovered == store + failure + pending`) makes it identical to the sum;
 *    a v1 index has neither field, so the sum reduces to the old behaviour.
 *
 * A store whose groups all lack `duration_s` (or that has no groups at all)
 * is UNMEASURED: it contributes nothing to the duration sum/range and is
 * excluded from `recordingsMeasured`, but a group's `n_channels` still
 * counts toward the channel-count range even when that same group has no
 * duration (a channel count can be known before a full read is measured).
 * The inverse also holds -- a group with `duration_s` but no `n_channels`
 * (an old/degraded converter run) contributes to the duration sum and
 * `recordingsMeasured` while leaving the channel range untouched, so
 * `channelCountMin`/`Max` can be NULL independently of whether anything was
 * measured. When nothing measured, `totalRecordingDuration`/min/max are
 * NULL, not 0 -- a zero would read as "zero-length dataset" instead of "not
 * measured yet" (ADR 0005: availability is reported, never faked).
 */
export function aggregateRecordingStats(index: ZarrIndexJson): RecordingStats {
  const stores: ZarrIndexStoreJson[] = Array.isArray(index.stores) ? index.stores : [];
  const failures: unknown[] = Array.isArray(index.failures) ? index.failures : [];
  const pending: unknown[] = Array.isArray(index.pending) ? index.pending : [];
  const failureCount = toFiniteNonNegativeNumber(index.failure_count) ?? failures.length;
  const storeCount = toFiniteNonNegativeNumber(index.store_count) ?? stores.length;
  // Both absent on a v1 index, where the sum below reduces to store + failure.
  const pendingCount = toFiniteNonNegativeNumber(index.pending_count) ?? pending.length;
  const declaredDiscovered = toFiniteNonNegativeNumber(index.discovered_count);
  const summed = storeCount + failureCount + pendingCount;
  // The producer enforces `discovered == store + failure + pending` before it
  // publishes, so these agree -- and that is exactly why a disagreement must not
  // be believed silently. It means one of the two is wrong, and the sum is the
  // one derived from data this function can see: `discovered_count` is a single
  // integer that could be stale (a partially rewritten index) while the arrays
  // and their counts are internally consistent. Prefer the declared value when
  // it checks out, fall back to the sum with a warning when it does not.
  let discoveredCount = declaredDiscovered;
  if (declaredDiscovered !== null && declaredDiscovered !== summed) {
    console.warn(
      `aggregateRecordingStats: index coverage disagrees -- discovered_count=${declaredDiscovered} but store(${storeCount})+failure(${failureCount})+pending(${pendingCount})=${summed}; using the sum`,
    );
    discoveredCount = null;
  }

  let measuredCount = 0;
  let totalDuration = 0;
  let durationMin: number | null = null;
  let durationMax: number | null = null;
  let channelMin: number | null = null;
  let channelMax: number | null = null;

  for (const store of stores) {
    const groups: unknown[] = Array.isArray(store?.groups) ? store.groups : [];
    // MAX across this store's groups -- never sum. See rule 1 above.
    let storeDuration: number | null = null;
    for (const rawGroup of groups) {
      if (!rawGroup || typeof rawGroup !== "object") continue;
      const group = rawGroup as ZarrIndexGroupJson;

      const nChannels = toFiniteNonNegativeNumber(group.n_channels);
      if (nChannels !== null) {
        channelMin = channelMin === null ? nChannels : Math.min(channelMin, nChannels);
        channelMax = channelMax === null ? nChannels : Math.max(channelMax, nChannels);
      }

      const duration = toFiniteNonNegativeNumber(group.duration_s);
      if (duration !== null) {
        storeDuration = storeDuration === null ? duration : Math.max(storeDuration, duration);
      }
    }
    if (storeDuration !== null) {
      measuredCount++;
      totalDuration += storeDuration;
      durationMin = durationMin === null ? storeDuration : Math.min(durationMin, storeDuration);
      durationMax = durationMax === null ? storeDuration : Math.max(durationMax, storeDuration);
    }
  }

  return {
    totalRecordingDuration: measuredCount > 0 ? totalDuration : null,
    recordingDurationMin: measuredCount > 0 ? durationMin : null,
    recordingDurationMax: measuredCount > 0 ? durationMax : null,
    // The producer's own denominator when it published one AND it checks out;
    // otherwise the sum. Never `stores.length`.
    recordingCount: discoveredCount ?? summed,
    recordingsUnavailable: failureCount + pendingCount,
    recordingsMeasured: measuredCount,
    channelCountMin: channelMin,
    channelCountMax: channelMax,
  };
}

/** Latest-only zarr conversion facts read from `<id>/zarr/index.json`. */
export interface ZarrIndexInfo {
  /**
   * Number of `.zarr` stores the converter wrote (its authoritative count).
   * null when index.json exists but lacks a numeric `store_count` (e.g. an older
   * converter); the row is still recorded 'ready' with a NULL count.
   */
  storeCount: number | null;
  /** Source dataset commit the conversion was built from. */
  sourceCommit: string | null;
  /**
   * The discovery/dispatch generation that produced this index
   * (`zarr_queue.ZARR_ENGINE_VERSION`, index v3+). null on a v1 index, which
   * predates the field.
   *
   * Read because a producer-side change reaches the back catalogue only through
   * this stamp (ADR 0033): during a re-conversion wave the catalog holds a mix
   * of engines, and a sweep or a dashboard that cannot tell them apart cannot
   * say whether a dataset's facts are the new ones yet.
   */
  engineVersion: string | null;
  /** ETag of index.json, mirrors what /webhooks/zarr-ready stores. */
  etag: string | null;
  /**
   * Dataset-level recording duration/count/channel-range facts, aggregated
   * from the same parsed body (epic #1144 Phase 2). Zero extra network --
   * getZarrIndex already fetched and parsed the whole index for storeCount.
   */
  recordingStats: RecordingStats;
  /**
   * The stores a `nemar-floor` run of the Zarr input would run, each by its one EEG group's size (null when the
   * index does not state one), or null when the index has no list of stores (`floorStoreSizes`, ADR 0163).
   */
  eegStoreSizes: FloorStoreSize[] | null;
}

/**
 * Read a dataset's zarr catalog at `s3://<bucket>/<id>/zarr/index.json`, the
 * signal of "is this dataset converted?". The converter (generate_zarr.py)
 * writes index.json only when stores exist, with a top-level integer
 * `store_count` + `source_commit`, so a 200 means converted and the count is
 * authoritative (no need to LIST `.zarr` prefixes). Used by the admin
 * zarr-sweep backfill to reconcile the stale zarr_status column from S3.
 *
 * Returns the parsed facts on 200 and null on 404. This is a signed read,
 * so a 403 is a refusal and leaves the candidate eligible for a later sweep.
 *
 * Also runs `aggregateRecordingStats` over the same parsed body (epic #1144
 * Phase 2) -- zero extra network, since the whole index is already fetched
 * and parsed here for `storeCount`/`sourceCommit`.
 */
export async function getZarrIndex(
  options: PresignedUrlOptions,
  root: StorageRoot,
): Promise<ZarrIndexInfo | null> {
  const key = zarrKey(root, "index.json");
  const response = await getZarrIndexResponse(options, root);
  if (response === null) return null;

  const etag = response.headers.get("etag");
  let parsed: ZarrIndexJson & { source_commit?: unknown; engine_version?: unknown };
  try {
    parsed = (await response.json()) as ZarrIndexJson & {
      source_commit?: unknown;
      engine_version?: unknown;
    };
  } catch (err) {
    throw new Error(
      `getZarrIndex: ${key} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    storeCount: typeof parsed.store_count === "number" ? parsed.store_count : null,
    sourceCommit: typeof parsed.source_commit === "string" ? parsed.source_commit : null,
    engineVersion: typeof parsed.engine_version === "string" ? parsed.engine_version : null,
    etag,
    recordingStats: aggregateRecordingStats(parsed),
    eegStoreSizes: floorStoreSizes(parsed),
  };
}

/**
 * The response of a signed GET of `<id>/zarr/index.json`, unread, for a caller that needs the exact
 * bytes ("The dispatcher stages the serving index, and the launch specification is version 2").
 * Returns null on 404, the unread response on success, and throws on refusal or other failure.
 */
export async function getZarrIndexResponse(
  options: PresignedUrlOptions,
  root: StorageRoot,
  signal?: AbortSignal,
): Promise<Response | null> {
  const { bucket, region, endpointUrl } = options;
  const key = zarrKey(root, "index.json");
  const encodedKey = encodeKeyPath(key);
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const url = `${origin}/${encodedKey}`;
  const aws = createS3Client(options);
  const signed = await aws.sign(url, { method: "GET" });
  const response = await fetch(signed, signal === undefined ? undefined : { signal });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) return null;
    if (response.status === 403) {
      throw new S3ReadError(`Signed GET of ${key} refused: HTTP 403`, "permission", 403);
    }
    throw new Error(`Signed GET of ${key} failed: HTTP ${response.status}`);
  }
  return response;
}

/**
 * Apply S3 Object Lock (Governance mode) to all objects under a dataset's
 * objects/ prefix. Uses a 100-year retention period to effectively make
 * data blobs immutable. Manifests (version/) and archives (archives/) are
 * excluded so they can be updated or regenerated if needed.
 *
 * Streams via S3 ListObjectsV2 continuation tokens: each invocation issues
 * exactly **one** LIST page (capped to `batchSize` keys via `max-keys`)
 * plus up to `batchSize` PutObjectRetention calls. Per-invocation
 * subrequest cost is bounded at ~`batchSize + 1` regardless of dataset
 * size — this is the load-bearing property that keeps us under
 * Cloudflare Workers' per-invocation subrequest cap on every plan tier.
 *
 * The previous offset-based approach paginated the *entire* dataset on
 * every call (full LIST plus a 40-PUT slice), which compounded across
 * batches and tripped the cap on the SCCN deployment for datasets with
 * even a few hundred objects. See #385 for the regression analysis.
 *
 * Idempotent on retry: an object whose lock is already in place counts as
 * locked, so re-invoking with the same continuation token after a transient
 * failure is safe. A 403 on PutObjectRetention is NOT taken for "already
 * locked" on its word: S3 answers 403 for a credential that lacks the
 * permission too, so the object's retention is read back
 * ({@link lockOneObject}) and only a lock this route would set counts.
 */
export interface ObjectLockFailure {
  key: string;
  error: string;
}

/**
 * Objects one `applyObjectLockBatch` call locks by default. Sized for Cloudflare Workers Paid plan,
 * against a figure a tenth of the real allowance, 10,000 subrequests (SUBREQUESTS_PER_INVOCATION in
 * lib/invocation-budget.ts), so the size is now conservative. Per-invocation cost: ~7 D1 + 1 LIST +
 * 100 PUTs + ~15 hidden runtime overhead = ~123 subrequests, far below the allowance. Halves CLI
 * round-trips from the previous 25-batch value (e.g. nm000103: 36 batches instead of 141) and lets most
 * approvals complete in a single invocation without using the retry loop. Note: this requires the
 * deployed worker to be on Workers Paid (Free plan caps at 50 subrequests, which doesn't fit 100
 * PUTs). The CLI quotes it as `OBJECTS_PER_LOCK_CALL` (`src/lib/publication-review-next.ts`),
 * which does not import the backend, and `test/object-lock-batch-size.unit.test.ts` holds the two
 * together.
 */
export const OBJECT_LOCK_BATCH_SIZE = 100;

/**
 * A retention read back on an object counts as this module's lock only when it is at least this
 * many years ahead: the lock sets 100, and a short retention (one a test or a mistake set) is not
 * the archival lock a release relies on.
 */
export const CONFIRMED_RETENTION_YEARS = 50;

/** The 100-year GOVERNANCE retention every lock here asks for, and its Content-MD5. */
async function retentionRequest(): Promise<{ xml: string; md5: string }> {
  const retainUntil = new Date();
  retainUntil.setFullYear(retainUntil.getFullYear() + 100);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Retention xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Mode>GOVERNANCE</Mode>
  <RetainUntilDate>${retainUntil.toISOString()}</RetainUntilDate>
</Retention>`;
  // Content-MD5 is required by S3 PutObjectRetention.
  return { xml, md5: await computeMd5Base64(new TextEncoder().encode(xml)) };
}

/** Whether a retention mode and date, as S3 states them, are a lock this module sets. */
export function isArchivalLock(
  mode: string | null | undefined,
  retainUntil: string | null | undefined,
): boolean {
  const until = Date.parse(retainUntil ?? "");
  const floor = new Date();
  floor.setFullYear(floor.getFullYear() + CONFIRMED_RETENTION_YEARS);
  return (
    (mode === "GOVERNANCE" || mode === "COMPLIANCE") &&
    Number.isFinite(until) &&
    until >= floor.getTime()
  );
}

/** How long one request that sets or reads a retention is waited for: S3 answers either at once. */
const RETENTION_TIMEOUT_MS = 60_000;

/**
 * Whether the object (or the named version of it) holds a GOVERNANCE or COMPLIANCE retention at
 * least {@link CONFIRMED_RETENTION_YEARS} years ahead, read with GetObjectRetention. Any other
 * answer, an error included, is false: unknown is never "locked".
 */
async function retentionConfirmed(
  aws: ReturnType<typeof createS3Client>,
  url: string,
): Promise<boolean> {
  try {
    const signed = await aws.sign(url, { method: "GET" });
    const res = await fetch(signed, { signal: AbortSignal.timeout(RETENTION_TIMEOUT_MS) });
    if (!res.ok) return false;
    const xml = await res.text();
    return isArchivalLock(
      /<Mode>([A-Z]+)<\/Mode>/.exec(xml)?.[1],
      /<RetainUntilDate>([^<]+)<\/RetainUntilDate>/.exec(xml)?.[1],
    );
  } catch {
    return false;
  }
}

/**
 * Lock one object (or one version of it): PutObjectRetention, and on a 403 a read-back of the
 * retention, which must be one this module sets. `encodedKey` is the full key, each segment
 * encoded; `versionId`, when given, names the version.
 */
async function lockOneObject(
  aws: ReturnType<typeof createS3Client>,
  origin: string,
  encodedKey: string,
  versionId: string | null,
  request: { xml: string; md5: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const version = versionId ? `&versionId=${encodeURIComponent(versionId)}` : "";
  const url = `${origin}/${encodedKey}?retention${version}`;
  try {
    const signed = await aws.sign(url, {
      method: "PUT",
      headers: { "Content-Type": "application/xml", "Content-MD5": request.md5 },
      body: request.xml,
    });
    const res = await fetch(signed, { signal: AbortSignal.timeout(RETENTION_TIMEOUT_MS) });
    if (res.ok) return { ok: true };
    const errorText = await res.text().catch(() => "");
    if (res.status === 403) {
      // An object already under a lock this route would set stays locked; a 403 that is a
      // credential without the permission does not, and the read-back tells them apart.
      if (await retentionConfirmed(aws, url)) return { ok: true };
      return {
        ok: false,
        error: "HTTP 403, and the object's retention read back is not a lock this route sets",
      };
    }
    return { ok: false, error: `HTTP ${res.status}: ${errorText}`.trim() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The bucket's origin: the test-only endpoint override when set, else the real host. */
export function bucketOrigin(options: PresignedUrlOptions): string {
  const { bucket, region, endpointUrl } = options;
  // endpointUrl: the same test-only origin override every other function in this file honors (see
  // PresignedUrlOptions), unset in every deployment, so a test drives the lock through its real
  // route against a local stand-in.
  return (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(/\/+$/, "");
}

/** A key that no request can name in its path. The message leaves the key out: some are printed in public. */
export class UnaddressableKeyError extends Error {
  constructor() {
    super("an object's name cannot be written as a path that names it and nothing else");
    this.name = "UnaddressableKeyError";
  }
}

/**
 * A key as it goes into a request's path, or into the header that names a copy's source: each segment
 * percent-encoded once, the slashes kept. The one encoder of this module and of `s3-object-copy.ts`.
 *
 * `encodeURIComponent` leaves `.` and `..` alone, and `new URL()`, which the signer and `fetch` both use,
 * resolves them, so such a key would name another object. It throws an {@link UnaddressableKeyError} for one,
 * and for any other key whose path does not come out of the parser as it went in.
 */
export function encodeKeyPath(key: string): string {
  const path = key.split("/").map(encodeURIComponent).join("/");
  if (hasDotSegment(key) || new URL(`https://s3.invalid/${path}`).pathname !== `/${path}`) {
    throw new UnaddressableKeyError();
  }
  return path;
}

/**
 * Nothing under `prepublish/` is ever locked (ADR "Unpublished data lives under one `prepublish/`
 * prefix and is promoted at publication"): a staged object has to be deletable after its promotion.
 * A dataset is locked at its public root, so a staged one is refused before any request.
 */
function refuseStagedLock(root: StorageRoot): void {
  if (isPrepublishRoot(root)) {
    throw new Error(
      `${storageRootDatasetId(root)} is stored under ${root}, where nothing is ever locked; it has to be promoted first`,
    );
  }
}

/**
 * Lock one object of a public root at `key` (the full key), the named version when `versionId` is given:
 * the lock {@link applyObjectLockBatch} sets, for a promotion, which locks each copy it verified.
 */
export async function lockObjectVersion(
  options: PresignedUrlOptions,
  root: StorageRoot,
  key: string,
  versionId: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  refuseStagedLock(root);
  if (!key.startsWith(objectsPrefix(root))) {
    throw new Error(`only an object under ${objectsPrefix(root)} is locked here`);
  }
  return lockOneObject(
    createS3Client(options),
    bucketOrigin(options),
    encodeKeyPath(key),
    versionId,
    await retentionRequest(),
  );
}

export async function applyObjectLockBatch(
  options: PresignedUrlOptions,
  root: StorageRoot,
  continuationToken?: string,
  batchSize = OBJECT_LOCK_BATCH_SIZE,
): Promise<{
  locked: number;
  failed: ObjectLockFailure[];
  hasMore: boolean;
  nextContinuationToken?: string;
}> {
  refuseStagedLock(root);
  const aws = createS3Client(options);
  const origin = bucketOrigin(options);

  // Single-page list with max-keys=batchSize. This is the only LIST call
  // per invocation — no full pagination here.
  const params = new URLSearchParams({
    "list-type": "2",
    prefix: objectsPrefix(root),
    "max-keys": String(batchSize),
    ...(continuationToken ? { "continuation-token": continuationToken } : {}),
  });
  const listUrl = `${origin}/?${params.toString()}`;
  const signedList = await aws.sign(listUrl, { method: "GET" });
  const listRes = await fetch(signedList);
  if (!listRes.ok) {
    throw new Error(`Failed to list objects for lock: HTTP ${listRes.status}`);
  }
  const xml = await listRes.text();
  if (!xml.includes("<ListBucketResult")) {
    throw new Error(`Unexpected S3 response (not ListBucketResult): ${xml.slice(0, 200)}`);
  }

  const keys: string[] = [];
  for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]);

  const truncated = xml.includes("<IsTruncated>true</IsTruncated>");
  const tokenMatch = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);

  // S3 contract violation guard: IsTruncated=true MUST come with a
  // NextContinuationToken. If we silently treated this as "stream done",
  // we'd mark s3_lock complete with the dataset only partially locked —
  // exactly the failure mode S3 Object Lock exists to prevent. Throw so
  // the orchestrator surfaces a 500 and the CLI retries.
  if (truncated && !tokenMatch?.[1]) {
    throw new Error(
      "S3 LIST response was truncated but NextContinuationToken is missing; aborting to avoid partial object lock",
    );
  }
  // Only honor the token when the page is genuinely truncated. AWS does
  // not emit NextContinuationToken on a non-truncated page; this guard
  // is just defensive against malformed proxies.
  const nextContinuationToken = truncated ? tokenMatch?.[1] : undefined;

  const failed: ObjectLockFailure[] = [];
  let locked = 0;

  // Empty page is allowed by the S3 contract (e.g. all matching keys on
  // this page were deleted between request and response). Preserve the
  // continuation token so the caller can advance through subsequent
  // pages instead of stopping the stream short of the dataset's tail.
  if (keys.length === 0) {
    return {
      locked: 0,
      failed,
      hasMore: !!nextContinuationToken,
      nextContinuationToken,
    };
  }

  const request = await retentionRequest();
  // Parallelize the PUTs. Subrequest count is identical to a sequential
  // loop (each fetch counts once regardless of order), but wall time
  // drops from ~50ms × N to roughly the slowest individual PUT. A 403 adds
  // one read-back GET, so a page costs at most 2 × batchSize subrequests.
  // Failure ordering becomes nondeterministic; for a partial-fail
  // batch the CLI replays via the same continuation token, so order
  // doesn't affect correctness.
  const lockResults = await Promise.all(
    keys.map(async (key) => {
      let path: string;
      try {
        path = encodeKeyPath(key);
      } catch (err) {
        // A failure of this key alone: the others are locked, no request is made for it, and the caller hears
        // of it with the rest, on every try, until a person has dealt with it.
        const error = err instanceof Error ? err.message : String(err);
        return { key, result: { ok: false as const, error } };
      }
      return { key, result: await lockOneObject(aws, origin, path, null, request) };
    }),
  );

  for (const { key, result } of lockResults) {
    if (result.ok) locked++;
    else failed.push({ key, error: result.error });
  }

  return {
    locked,
    failed,
    hasMore: !!nextContinuationToken,
    nextContinuationToken,
  };
}

/**
 * The shape of a key `lockObjectKeys` takes: one annex key (`SHA256E-s123--<hex>.edf`), a single
 * path segment of the characters git-annex writes, never a path.
 */
export const LOCKABLE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._+=,~@-]{0,254}$/;

/**
 * Lock exactly the named objects of a dataset, `<datasetId>/objects/<key>` each, at the version
 * that is current now, and say which version was locked: an upstream re-pull's release locks the
 * objects its copy and its uploads wrote (ADR 0111, decision 8), and nothing else under the
 * prefix. At most {@link OBJECT_LOCK_BATCH_SIZE} keys per call, each a single segment
 * ({@link LOCKABLE_KEY_RE}). Per key: one HEAD for the current version, then the lock of that
 * version (with its read-back on a 403), so a call costs at most 3 × the batch in subrequests. An
 * absent object is a failure, never skipped.
 */
export async function lockObjectKeys(
  options: PresignedUrlOptions,
  root: StorageRoot,
  keys: readonly string[],
): Promise<{
  locked: number;
  failed: ObjectLockFailure[];
  objects: Array<{ key: string; version_id: string | null }>;
}> {
  if (keys.length > OBJECT_LOCK_BATCH_SIZE) {
    throw new Error(`at most ${OBJECT_LOCK_BATCH_SIZE} objects are locked per call`);
  }
  for (const key of keys) {
    if (!LOCKABLE_KEY_RE.test(key) || key.includes("..")) {
      throw new Error("an object to lock is named by one annex key, never a path");
    }
  }
  refuseStagedLock(root);
  const aws = createS3Client(options);
  const origin = bucketOrigin(options);
  const request = await retentionRequest();
  const results = await Promise.all(
    keys.map(async (key) => {
      const encodedKey = encodeKeyPath(objectKey(root, key));
      try {
        // Past Cloudflare's cache: the version id read below must be the current one (#2656).
        const signed = await aws.sign(`${origin}/${encodedKey}`, { method: "HEAD" });
        const head = await fetchSignedNoStore(signed);
        if (!head.ok) {
          return {
            key,
            versionId: null,
            result: {
              ok: false as const,
              error:
                head.status === 404 ? "the object is absent" : `HEAD answered HTTP ${head.status}`,
            },
          };
        }
        const versionId = head.headers.get("x-amz-version-id");
        const usable = versionId && versionId !== "null" ? versionId : null;
        return {
          key,
          versionId: usable,
          result: await lockOneObject(aws, origin, encodedKey, usable, request),
        };
      } catch (err) {
        return {
          key,
          versionId: null,
          result: { ok: false as const, error: err instanceof Error ? err.message : String(err) },
        };
      }
    }),
  );
  const failed: ObjectLockFailure[] = [];
  const objects: Array<{ key: string; version_id: string | null }> = [];
  for (const r of results) {
    if (r.result.ok) objects.push({ key: r.key, version_id: r.versionId });
    else failed.push({ key: r.key, error: r.result.error });
  }
  return { locked: objects.length, failed, objects };
}

/**
 * Get the current S3 bucket policy
 * Returns null if no policy is set
 */
export async function getBucketPolicy(
  options: PresignedUrlOptions,
  signal?: AbortSignal,
): Promise<BucketPolicy | null> {
  const { bucket, region, endpointUrl } = options;
  const aws = createS3Client(options);
  // Honors the test-only endpoint override (#1522), the same idiom
  // `fetchManifestObject` already uses: unset in every deployment, so
  // production always signs against the real bucket host.
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const url = `${origin}/?policy`;

  const signed = await aws.sign(url, { method: "GET" });
  const response = await fetch(signed, signal === undefined ? undefined : { signal });

  if (response.status === 404) {
    return null; // No policy set
  }

  if (!response.ok) {
    throw new Error(`Failed to get bucket policy: HTTP ${response.status}`);
  }

  const policyText = await response.text();
  try {
    return JSON.parse(policyText);
  } catch (parseErr) {
    const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
    throw new Error(
      `Failed to parse bucket policy for "${bucket}": ${msg} (body: ${policyText.slice(0, 200)})`,
    );
  }
}

/**
 * A visibility transition refused because the policy it would write is over
 * AWS's cap (ADR "The public-by-default bucket policy compacts its private carve-outs").
 * Making one id of a wildcard-covered decade, hundred, or 10,000-id block public
 * expands the wildcard (up to 17 net new entries for a hundred, 116 for a 10,000-id block),
 * so a removal can grow the policy too. Callers with an env pass it to
 * `alertIfPolicyFull` (storage-policy-alert.ts). Declared in bucket-policy.ts,
 * so the alert module needs no import of this one.
 */
export { BucketPolicyFullError, type PolicyWriteContext, type PublicPolicyPreflight };

/** Overwrite the bucket policy; returns the written document's size in bytes. */
async function putBucketPolicy(
  options: PresignedUrlOptions,
  policy: BucketPolicy,
): Promise<number> {
  const size = policyByteSize(policy);
  if (size > MAX_BUCKET_POLICY_BYTES) {
    // Reached in production on 2026-11-27 (#2497): the private set grew to
    // 628 entries. The policy is now compacted (bucket-policy.ts), and the
    // create route checks headroom before claiming an id; this guard still
    // fails loudly rather than letting AWS reject the PUT with an opaque
    // MalformedPolicy error.
    throw new Error(
      `Bucket policy would be ${size} bytes, exceeding the ${MAX_BUCKET_POLICY_BYTES}-byte limit`,
    );
  }

  const { bucket, region, endpointUrl } = options;
  const aws = createS3Client(options);
  // Same test-only origin override `getBucketPolicy` honors; callers pass it
  // only through `testS3EndpointOverride`, so production always writes to the
  // real bucket host.
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const url = `${origin}/?policy`;

  const signed = await aws.sign(url, {
    method: "PUT",
    body: JSON.stringify(policy),
    headers: { "Content-Type": "application/json" },
  });

  const response = await fetch(signed);
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to update bucket policy: HTTP ${response.status} - ${errorText}`);
  }
  if (isPolicyNearCap(size)) {
    console.error(
      `${POLICY_NEAR_CAP_TAG} bucket ${bucket} policy is ${size} of ${MAX_BUCKET_POLICY_BYTES} bytes ` +
        `(${Math.round((size / MAX_BUCKET_POLICY_BYTES) * 100)}%); new private datasets will be refused at the cap (#2497)`,
    );
  }
  return size;
}

/**
 * The ids of every dataset whose license tier keeps its derivative folder
 * private (`noderiv`, `unknown`), read from D1 at every policy write (ADR
 * 0145, amendment of 2026-12-10). The policy builder drops the private ones
 * (their whole prefix is carved out), so this is not filtered by visibility:
 * the policy, not D1, is what says a dataset is public at the moment of the
 * write, and a publication writes the policy before it flips the D1 row.
 *
 * A dataset at `prepublish` is left out: it has nothing under `<id>/`, and an entry for it would
 * bring back the growth per private dataset that prefix ends (ADR 0194). A new deposit's tier is
 * `unknown`, so without this every one of them would add an entry at the next write. `publishing`
 * names one that is about to be promoted, whose entry has to be priced before its row says so.
 * One that moved there and still has old files at `<id>/` needs none here either: the entry of its whole
 * root is kept until they are gone (`public-root-entry.ts`), and covers its derivatives.
 */
export async function listDerivativeCarveOutCandidates(
  db: D1Database,
  publishing: string | null = null,
): Promise<string[]> {
  const placeholders = DERIVATIVE_CARVE_OUT_TIERS.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT dataset_id FROM datasets
        WHERE license_tier IN (${placeholders})
          AND (storage_location <> 'prepublish' OR dataset_id = ?)`,
    )
    .bind(...DERIVATIVE_CARVE_OUT_TIERS, publishing)
    .all<{ dataset_id: string }>();
  return results.map((r) => r.dataset_id).filter(isValidDatasetId);
}

/**
 * After a write of `written` bytes whose policy carries the closed derivative
 * entry: log it with {@link POLICY_DERIVATIVES_CLOSED_TAG} every time, and tell
 * the context's sink (`policyWriteContext` mails the admins at most once a
 * day, `derivatives_closed` under `storage_alerts`). Never throws.
 */
async function reportDerivativesClosed(
  ctx: PolicyWriteContext,
  bucket: string,
  written: number,
  exactBytes: number,
): Promise<void> {
  console.error(
    `${POLICY_DERIVATIVES_CLOSED_TAG} bucket ${bucket}: the exact derivative carve-outs would make the policy ` +
      `${exactBytes} of ${MAX_BUCKET_POLICY_BYTES} bytes, so every derivative folder is kept private by one ` +
      `closed entry (${written} bytes written) until a write fits (ADR 0145)`,
  );
  try {
    await ctx.onDerivativesClosed({ bytes: written, exactBytes });
  } catch (err) {
    console.error(
      `${POLICY_DERIVATIVES_CLOSED_TAG} could not tell the admins:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** The size `policy` would have with every exact derivative entry in place of the closed one. */
function exactBytesOf(
  policy: BucketPolicy,
  bucket: string,
  derivativeIds: readonly string[],
): number {
  return policyByteSize(withExactDerivativeCarveOuts(policy, bucket, derivativeIds));
}

/**
 * Apply a private/public transition to the bucket policy, then verify the
 * change persisted (read-after-write) and retry on a lost update.
 *
 * The bucket policy is a single shared document mutated read-modify-write, so
 * two concurrent transitions can clobber each other. The private direction is
 * leak-sensitive (a dropped carve-out makes objects publicly readable), so we
 * re-read and retry until the policy reflects the intended state.
 *
 * The derivative entries are rebuilt from D1 in the same write
 * (`listDerivativeCarveOutCandidates`), so a dataset made public whose tier
 * is `noderiv` or `unknown` keeps its derivative folder private from the first
 * moment it is public, and the write is checked for that too. When the exact
 * entries do not fit, the closed entry is written in their place and the
 * admins are told through the context (ADR 0145, amendment of 2026-12-10). The
 * context is required, so no caller can skip the D1 rebuild.
 */
async function transitionDatasetVisibility(
  options: PresignedUrlOptions,
  datasetId: string,
  makePrivate: boolean,
  ctx: PolicyWriteContext,
  source: PolicyWriteSource = "dataset",
): Promise<number | null> {
  if (!isValidDatasetId(datasetId)) {
    throw new Error(`Invalid dataset ID for bucket policy: "${datasetId}"`);
  }
  const { bucket } = options;
  // Whoever asks: while a move of its files is not over, private ones can be at `<id>/` (#3323).
  if (!makePrivate && (await entriesThatMustStay(ctx.env.DB, [datasetId])).length > 0) {
    throw new EntryMustStayError([datasetId]);
  }
  const derivativeIds = await listDerivativeCarveOutCandidates(ctx.env.DB);
  const keepsDerivativesPrivate = derivativeIds.includes(datasetId);

  const MAX_ATTEMPTS = 3;
  let lastSeen: boolean | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const current = await getBucketPolicy(options);
    const plan = planVisibilityTransition(current, bucket, datasetId, makePrivate, derivativeIds);

    // Fast path: already in the desired state, derivative entries included.
    // Avoids a needless policy rewrite (and the concurrent-write race it would
    // invite) on idempotent calls, e.g. deleting an already-public dataset.
    if (plan.noWriteNeeded) {
      return null;
    }

    // Price the write before making it: a removal from a covered decade, hundred, or
    // 10,000-id block expands the wildcard (up to 17 net new entries for a hundred,
    // 116 for a 10,000-id block) and can push the policy over the cap.
    // If the exact derivative entries did not fit, the plan uses the closed entry.
    if (plan.bytes > MAX_BUCKET_POLICY_BYTES) {
      const cause = plan.expandedWildcard
        ? " (its wildcard carve-out expands into the ids it still covers)"
        : "";
      throw new BucketPolicyFullError(
        `Bucket policy full: making ${datasetId} ${makePrivate ? "private" : "public"} would write ${plan.bytes} of ${MAX_BUCKET_POLICY_BYTES} bytes${cause}; free space in the bucket policy first (#2497, ADR 0145)`,
        plan.bytes,
        source,
      );
    }
    let written: number;
    try {
      written = await putBucketPolicy(options, plan.next);
    } catch (putErr) {
      const msg = putErr instanceof Error ? putErr.message : String(putErr);
      throw new Error(
        `Bucket-policy ${makePrivate ? "private" : "public"} write for ${datasetId} failed ` +
          `(attempt ${attempt}/${MAX_ATTEMPTS}): ${msg}`,
      );
    }
    if (plan.derivativesClosed) {
      await reportDerivativesClosed(
        ctx,
        bucket,
        written,
        exactBytesOf(plan.next, bucket, derivativeIds),
      );
    }

    // Read-after-write: confirm the carve-out reflects the intended state, and
    // that a dataset made public keeps its derivative folder private when its
    // tier says so. No test drives the `derivativesHeld` arm: it needs a
    // second writer to drop this dataset's derivative entry between our PUT
    // and this GET, and the S3 stand-in serializes requests, so the race
    // cannot be staged without replacing the policy store with a test double.
    // The arm only adds a retry, the same one a lost visibility change gets.
    const verifyPolicy = await getBucketPolicy(options);
    lastSeen = isDatasetPrivate(verifyPolicy, bucket, datasetId);
    const derivativesHeld =
      !keepsDerivativesPrivate || isDerivativesPrivate(verifyPolicy, bucket, datasetId);
    if (lastSeen === makePrivate && derivativesHeld) {
      return written;
    }
    console.warn(
      `[s3] Bucket-policy ${makePrivate ? "private" : "public"} transition for ${datasetId} ` +
        `did not persist (attempt ${attempt}/${MAX_ATTEMPTS}); likely a concurrent update, retrying`,
    );
  }

  throw new Error(
    `Failed to mark ${datasetId} ${makePrivate ? "private" : "public"} after ${MAX_ATTEMPTS} attempts ` +
      `(last observed private=${lastSeen}); concurrent bucket-policy update suspected`,
  );
}

/**
 * Carve a dataset out of public access (make its objects non-public).
 *
 * Used at dataset creation and when reverting a dataset to private. Adds the
 * dataset's prefix to the public-read statement's NotResource list; private
 * objects then remain readable only via the existing IAM identity policies.
 * The context (`policyWriteContext(env)`) is required, so the derivative
 * entries are always rebuilt from D1 in the same write (ADR 0145, amendment of 2026-12-10).
 */
export async function markDatasetPrivate(
  options: PresignedUrlOptions,
  datasetId: string,
  ctx: PolicyWriteContext,
): Promise<number | null> {
  // The written policy's size, or null when no write was needed; callers pass
  // it to `notifyIfPolicyNearCap` (storage-policy-alert.ts, #2497).
  return await transitionDatasetVisibility(options, datasetId, true, ctx);
}

/**
 * Grant a dataset public read access (remove its private carve-out).
 *
 * Used when publishing / making a repo public. Removes the dataset's prefix
 * from the public-read statement's NotResource list so anonymous GetObject is
 * allowed. Idempotent. Also used by deletion cleanup to drop a stale carve-out.
 * The context is required: a dataset made public whose tier is `noderiv` or
 * `unknown` gets its derivative entry in the same write.
 */
export async function markDatasetPublic(
  options: PresignedUrlOptions,
  datasetId: string,
  ctx: PolicyWriteContext,
  source: PolicyWriteSource = "dataset",
): Promise<void> {
  await transitionDatasetVisibility(options, datasetId, false, ctx, source);
}

/**
 * Read-only preflight checking whether making `datasetId` public fits within
 * AWS's 20,480-byte bucket-policy limit. Reads the live bucket policy and D1
 * derivative carve-out candidates, then prices the exact candidate document
 * `markDatasetPublic` would write.
 */
export async function preflightDatasetPublicPolicy(
  options: PresignedUrlOptions,
  datasetId: string,
  db: D1Database,
): Promise<PublicPolicyPreflight> {
  if (!isValidDatasetId(datasetId)) {
    throw new Error(`Invalid dataset ID for bucket policy: "${datasetId}"`);
  }
  const [current, derivativeIds] = await Promise.all([
    getBucketPolicy(options),
    listDerivativeCarveOutCandidates(db, datasetId),
  ]);
  return preflightPublicPolicySize(current, options.bucket, datasetId, derivativeIds);
}

/**
 * Throw a {@link BucketPolicyFullError} unless making `datasetId` public fits and could be taken back: the
 * policy after the publication has to fit, and so has that one with the dataset private again. Reads only. For the paths that write
 * the policy before the database and put it back when the database fails; asked before anything is changed,
 * so a refusal leaves everything as it was. A policy that cannot be read throws too.
 */
export async function assertPublicationCanBeUndone(
  options: PresignedUrlOptions,
  datasetId: string,
  db: D1Database,
): Promise<void> {
  if (!isValidDatasetId(datasetId)) {
    throw new Error(`Invalid dataset ID for bucket policy: "${datasetId}"`);
  }
  const [current, derivativeIds] = await Promise.all([
    getBucketPolicy(options),
    listDerivativeCarveOutCandidates(db),
  ]);
  const undo = planPublicationUndo(current, options.bucket, datasetId, derivativeIds);
  if (undo.ok) return;
  throw new BucketPolicyFullError(
    `Bucket policy full: making ${datasetId} public, or making it private again if a later step failed, would write ${undo.bytes} of ${MAX_BUCKET_POLICY_BYTES} bytes; free space in the bucket policy first (#3318, ADR 0145)`,
    undo.bytes,
    "direct_publication",
  );
}

/**
 * A rewrite of the derivative carve-outs found no bucket policy. It writes
 * nothing: creating the public-read statement would make a bucket public that
 * was not, which is never a derivative rewrite's call.
 */
export class NoBucketPolicyError extends Error {
  constructor(readonly bucket: string) {
    super(
      `Bucket ${bucket} has no bucket policy, so its derivative carve-outs were not rewritten (a rewrite never creates a policy)`,
    );
    this.name = "NoBucketPolicyError";
  }
}

/**
 * Private datasets at `<id>/` that `policy`, just written, leaves public by mistake: those of `dropped`
 * (entries the write held and the read-back does not), those created in the last 15 minutes, and those whose
 * files are being moved to `prepublish/` or back, whatever their row says by now (#3323). S3
 * cannot refuse a policy write made from a stale read, so a rewrite can put back a policy without the
 * entry a create wrote a moment before, and nothing in S3 shows it. The row does: it is claimed well
 * before its entry is written. A dataset being published is left out, because its entry is taken out
 * before its row changes, or it was promoted and never had one (ADR 0194). `s3_promote` among a
 * request's steps without `s3_public_read` always means a promotion: a dataset that was at its public
 * root all along records the two together (`stepS3PublicRead`). None of that applies to one whose entry
 * must stay ({@link ENTRY_MUST_STAY_SQL}): it cannot be published before its move is over.
 */
async function privateDatasetsLeftPublic(
  db: D1Database,
  policy: BucketPolicy | null,
  bucket: string,
  dropped: readonly string[],
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT d.dataset_id FROM datasets d
        WHERE ${NEEDS_OWN_ENTRY_SQL}
          AND (${ENTRY_MUST_STAY_SQL}
               OR (d.status = 'active'
                   AND (d.created_at > datetime('now', '-15 minutes')
                        OR d.dataset_id IN (SELECT value FROM json_each(?)))
                   AND NOT ${APPROVAL_TAKES_ENTRY_SQL}))`,
    )
    .bind(JSON.stringify(dropped))
    .all<{ dataset_id: string }>();
  return results
    .map((r) => r.dataset_id)
    .filter((id) => isValidDatasetId(id) && !isDatasetPrivate(policy, bucket, id));
}

/**
 * Take out the entry of each `restored` dataset whose row says public by now, or whose move to `prepublish/`
 * ended meanwhile. A publication without an open request (an administrator's direct publish, a withdrawn
 * dataset put back) takes its entry out a moment before its row changes, and the end of a move a moment before
 * it is recorded, which looks like an entry that was lost, so it was put back.
 * Returns the size of the last policy written, or null when none was.
 */
async function releasePublishedMeanwhile(
  options: PresignedUrlOptions,
  ctx: PolicyWriteContext,
  restored: ReadonlySet<string>,
): Promise<number | null> {
  if (restored.size === 0) return null;
  const { results } = await ctx.env.DB.prepare(
    `SELECT d.dataset_id FROM datasets d
      WHERE d.status = 'active' AND NOT ${NEEDS_OWN_ENTRY_SQL}
        AND ((d.visibility = 'public' AND d.storage_location = 'public')
             OR d.storage_location = 'prepublish')
        AND d.dataset_id IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify([...restored]))
    .all<{ dataset_id: string }>();
  let written: number | null = null;
  for (const { dataset_id } of results) {
    written = (await transitionDatasetVisibility(options, dataset_id, false, ctx)) ?? written;
  }
  return written;
}

/**
 * A policy write stopped after it had left other private datasets without their entries, or before anybody could
 * see whether it had. `cause` is why it stopped.
 */
export class EntriesAtRiskError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "EntriesAtRiskError";
  }
}

/** What a policy write, tried a few times, knows of the private datasets it has nothing to do with. */
class OthersEntries {
  /** The last read-back lacked the entries of these. */
  lost: string[] = [];
  /**
   * The private datasets of a policy that was sent, until it was read back and the database was asked. A write
   * without an answer is among them: S3 may have made it all the same.
   */
  unverified: string[] | null = null;
  /** Their entries were in a policy that was sent because an attempt before had lost them. */
  readonly restored = new Set<string>();
}

/**
 * Before a policy write ends with `why`: see which private datasets lack their entry, put each back, tell the
 * administrators, and return the error to end with, which names them. Nothing else would: the next call begins
 * without that knowledge. Returns `why` itself when none lacks it. Entries of `dropping` go on purpose, and are put
 * back only when the database says that they must stay.
 *
 * When the policy or the database gives no answer here either, only the ones that were seen to be lost are tried,
 * and the administrators are told that nobody knows of the others.
 */
async function withEntriesPutBack(
  options: PresignedUrlOptions,
  ctx: PolicyWriteContext,
  others: OthersEntries,
  why: unknown,
  dropping: readonly string[] = [],
): Promise<unknown> {
  if (others.lost.length === 0 && others.unverified === null) return why;
  let lost = others.lost;
  let unverified = false;
  try {
    const live = await getBucketPolicy(options);
    // Without a policy nothing is public, and an entry would be written into a new one that makes the bucket so.
    if (live === null) return why;
    const asked = [...others.lost, ...(others.unverified ?? [])];
    const now = await privateDatasetsLeftPublic(ctx.env.DB, live, options.bucket, asked);
    const stay = dropping.length === 0 ? [] : await entriesThatMustStay(ctx.env.DB, dropping);
    lost = now.filter((id) => !dropping.includes(id) || stay.includes(id));
  } catch (err) {
    unverified = others.unverified !== null;
    console.error("[s3] Could not see which bucket-policy entries are missing:", err);
  }
  if (lost.length === 0 && !unverified) return why;
  const restored: string[] = [];
  const open: string[] = [];
  for (const id of lost) {
    try {
      await transitionDatasetVisibility(options, id, true, ctx);
      restored.push(id);
    } catch (err) {
      open.push(id);
      console.error(`[s3] Could not put back the bucket-policy entry of ${id}:`, err);
    }
  }
  const said = [
    ...(open.length === 0
      ? []
      : [`PRIVATE DATASETS WITHOUT THEIR ENTRY, which could not be put back: ${open.join(", ")}`]),
    ...(restored.length === 0
      ? []
      : [`entries of other private datasets were lost and put back: ${restored.join(", ")}`]),
    ...(unverified
      ? [
          "the bucket policy could not be read back after a write, so it is NOT KNOWN whether every private dataset has its entry",
        ]
      : []),
  ].join("; ");
  console.error(`[s3] ${said}`);
  try {
    await releasePublishedMeanwhile(options, ctx, new Set([...others.restored, ...restored]));
  } catch (err) {
    console.error("[s3] Could not see whether one of them was published meanwhile:", err);
  }
  try {
    await ctx.onEntriesLost({ restored, open, unverified });
  } catch (err) {
    console.error("[s3] Could not tell the admins:", err);
  }
  const message = `${said}. ${why instanceof Error ? why.message : String(why)}`;
  // A full policy is answered in its own way by every caller, so it stays that error.
  return why instanceof BucketPolicyFullError
    ? new BucketPolicyFullError(message, why.bytes, why.source)
    : new EntriesAtRiskError(message, why);
}

/** What {@link dropMovedEntries} did, or would do. */
export interface MovedEntriesDrop {
  /** `grows`: nothing was written, because the policy would be larger without them and that was not allowed. */
  outcome: "dropped" | "absent" | "grows" | "planned";
  bytesBefore: number;
  bytesAfter: number;
}

/**
 * Take the entries of private datasets that moved to `prepublish/` out of the policy, in ONE write, and read it
 * back (#3323). It refuses while the database says that one of them must stay ({@link EntryMustStayError}), asks
 * `beforeWrite` right before each write, which throws unless each old place is still empty, and throws
 * {@link BucketPolicyFullError} when the result passes the cap. `mayGrow` is for a whole decade: see
 * {@link planEntryDrop}. The read-back must leave no other private dataset public, and is retried like a rewrite's;
 * when it ends otherwise, however that is, entries it lost are put back first ({@link withEntriesPutBack}).
 */
export async function dropMovedEntries(
  options: PresignedUrlOptions,
  ctx: PolicyWriteContext,
  datasetIds: readonly string[],
  opts: MovedEntriesOptions,
): Promise<MovedEntriesDrop> {
  const others = new OthersEntries();
  let result: MovedEntriesDrop;
  try {
    result = await tryToDropEntries(options, ctx, datasetIds, opts, others);
  } catch (err) {
    throw await withEntriesPutBack(options, ctx, others, err, datasetIds);
  }
  if (result.outcome === "grows" && others.lost.length > 0) {
    const why = new Error(
      "The policy would be larger without the others, so nothing more was written",
    );
    const ended = await withEntriesPutBack(options, ctx, others, why, datasetIds);
    if (ended !== why) throw ended;
  }
  return result;
}

interface MovedEntriesOptions {
  mayGrow: boolean;
  dryRun: boolean;
  beforeWrite: () => Promise<void>;
}

async function tryToDropEntries(
  options: PresignedUrlOptions,
  ctx: PolicyWriteContext,
  datasetIds: readonly string[],
  opts: MovedEntriesOptions,
  others: OthersEntries,
): Promise<MovedEntriesDrop> {
  const { bucket } = options;
  const MAX_ATTEMPTS = 3;
  let written: number | null = null;
  let bytesBefore = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const stay = await entriesThatMustStay(ctx.env.DB, datasetIds);
    if (stay.length > 0) throw new EntryMustStayError(stay);
    const derivativeIds = await listDerivativeCarveOutCandidates(ctx.env.DB);
    const live = await getBucketPolicy(options);
    // Without a policy nothing is public, and writing one would make the bucket so.
    if (live === null) throw new NoBucketPolicyError(bucket);
    const toRestore = others.lost.filter((id) => !isDatasetPrivate(live, bucket, id));
    const current = toRestore.reduce<BucketPolicy>(
      (policy, id) => addPrivateDataset(policy, bucket, id),
      live,
    );
    const plan = planEntryDrop(current, bucket, datasetIds, derivativeIds);
    if (attempt === 1) bytesBefore = policyByteSize(live);
    if (plan.dropped.length === 0 && toRestore.length === 0) {
      const outcome = written === null ? "absent" : "dropped";
      const released = await releasePublishedMeanwhile(options, ctx, others.restored);
      return { outcome, bytesBefore, bytesAfter: released ?? policyByteSize(live) };
    }
    if (plan.bytes > plan.bytesWithThem && !opts.mayGrow) {
      return { outcome: "grows", bytesBefore, bytesAfter: plan.bytes };
    }
    if (plan.bytes > MAX_BUCKET_POLICY_BYTES) {
      throw new BucketPolicyFullError(
        `Bucket policy full: without the entries of ${plan.dropped.join(", ")} it would be ${plan.bytes} of ${MAX_BUCKET_POLICY_BYTES} bytes, because the wildcard they are part of is spelled out; free space in the bucket policy first (ADR 0145)`,
        plan.bytes,
      );
    }
    if (opts.dryRun) return { outcome: "planned", bytesBefore, bytesAfter: plan.bytes };
    await opts.beforeWrite();
    others.unverified = listPrivateDatasets(plan.next, bucket);
    for (const id of toRestore) others.restored.add(id);
    written = await putBucketPolicy(options, plan.next);
    if (areDerivativesClosed(plan.next, bucket)) {
      const exact = exactBytesOf(plan.next, bucket, derivativeIds);
      await reportDerivativesClosed(ctx, bucket, written, exact);
    }

    const verify = await getBucketPolicy(options);
    const gone = plan.dropped.every((id) => !isDatasetPrivate(verify, bucket, id));
    const held = new Set(listPrivateDatasets(verify, bucket));
    const lost = listPrivateDatasets(plan.next, bucket).filter((id) => !held.has(id));
    // The ones that go are not among them: until the end is recorded, the database asks for their entries.
    others.lost = (await privateDatasetsLeftPublic(ctx.env.DB, verify, bucket, lost)).filter(
      (id) => !datasetIds.includes(id),
    );
    others.unverified = null;
    if (gone && others.lost.length === 0) {
      const released = await releasePublishedMeanwhile(options, ctx, others.restored);
      return { outcome: "dropped", bytesBefore, bytesAfter: released ?? written };
    }
    console.warn(
      `[s3] Bucket-policy write without the entries of moved datasets did not persist (attempt ${attempt}/${MAX_ATTEMPTS}); likely a concurrent update, retrying`,
    );
  }
  throw new Error(
    `The bucket policy could not be read back as it was written after ${MAX_ATTEMPTS} attempts; concurrent bucket-policy update suspected`,
  );
}

/** What a rewrite of the derivative entries would change, or changed. */
export interface DerivativeCarveOutRewrite {
  /** Ids whose exact derivative entry the rewrite adds, sorted. */
  added: string[];
  /** Ids whose exact derivative entry the rewrite removes, sorted. */
  removed: string[];
  /** Exact derivative entries the policy holds after the rewrite (0 when closed). */
  entries: number;
  /** Whether the policy after the rewrite carries the closed entry instead of exact ones. */
  closed: boolean;
  /** The live policy's size. */
  bytesBefore: number;
  /** The size of the policy the rewrite writes (or would write). */
  bytesAfter: number;
  /** Whether the rewritten policy is within `MAX_BUCKET_POLICY_BYTES`. */
  fits: boolean;
  /** Whether the rewrite adds the static `prepublish/*` entry the live policy lacks (ADR 0194). */
  addsPrepublish: boolean;
  /** Whether a policy was written (never on a dry run or when nothing changes). */
  written: boolean;
}

/**
 * Rebuild the derivative entries of the bucket policy from D1, keeping the
 * private set as it is (ADR 0145, amendment of 2026-12-10). Called when a
 * dataset's license tier crosses into or out of `noderiv`/`unknown`, and by
 * the administrator's `POST /admin/storage/policy/rewrite`.
 *
 * When the exact entries do not fit beside the dataset carve-outs, the closed
 * entry is written in their place (logged, and the admins told). Throws
 * `BucketPolicyFullError` (nothing written) only when even that does not fit,
 * and `NoBucketPolicyError` (nothing written, dry run or not) when the bucket
 * has no policy.
 * Writes nothing when the entries are already current, or on a dry run. A
 * policy without the static `prepublish/*` entry is not current: this is how the
 * entry gets into the live policy before the first deposit is stored there (ADR 0194). A
 * write is read back and retried on a lost update, like the transitions; the read-back also has to
 * hold exactly the private datasets the policy held just before the write, and no private dataset may
 * be left public ({@link privateDatasetsLeftPublic}); the next attempt puts such an entry back, and
 * takes it out again if the dataset was published meanwhile ({@link releasePublishedMeanwhile}). When it ends
 * otherwise, entries it lost are put back first ({@link withEntriesPutBack}).
 */
export async function rewriteDerivativeCarveOuts(
  options: PresignedUrlOptions,
  ctx: PolicyWriteContext,
  opts: { dryRun?: boolean } = {},
): Promise<DerivativeCarveOutRewrite> {
  const others = new OthersEntries();
  try {
    return await tryToRewriteCarveOuts(options, ctx, opts, others);
  } catch (err) {
    throw await withEntriesPutBack(options, ctx, others, err);
  }
}

async function tryToRewriteCarveOuts(
  options: PresignedUrlOptions,
  ctx: PolicyWriteContext,
  opts: { dryRun?: boolean },
  others: OthersEntries,
): Promise<DerivativeCarveOutRewrite> {
  const { bucket } = options;
  const derivativeIds = await listDerivativeCarveOutCandidates(ctx.env.DB);
  const MAX_ATTEMPTS = 3;
  let first: DerivativeCarveOutRewrite | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const current = await getBucketPolicy(options);
    // Never create a bucket policy from nothing: with no policy the bucket is
    // not public at all, and a written statement would make it public.
    if (current === null) throw new NoBucketPolicyError(bucket);
    const toRestore = others.lost.filter((id) => !isDatasetPrivate(current, bucket, id));
    const next = withDerivativeCarveOuts(
      toRestore.reduce<BucketPolicy>((p, id) => addPrivateDataset(p, bucket, id), current),
      bucket,
      derivativeIds,
    );
    const before = listDerivativeCarveOuts(current, bucket);
    const after = listDerivativeCarveOuts(next, bucket);
    const beforeSet = new Set(before);
    const afterSet = new Set(after);
    const bytesAfter = policyByteSize(next);
    const plan: DerivativeCarveOutRewrite = {
      added: after.filter((id) => !beforeSet.has(id)),
      removed: before.filter((id) => !afterSet.has(id)),
      entries: after.length,
      closed: areDerivativesClosed(next, bucket),
      bytesBefore: policyByteSize(current),
      bytesAfter,
      fits: bytesAfter <= MAX_BUCKET_POLICY_BYTES,
      addsPrepublish: !excludesPrepublish(current, bucket),
      written: false,
    };
    const isCurrent =
      toRestore.length === 0 &&
      !plan.addsPrepublish &&
      derivativeStateKey(current, bucket) === derivativeStateKey(next, bucket);
    if (opts.dryRun || isCurrent) {
      // On a later attempt another writer left the policy as it should be; this rewrite did write.
      if (!first) return plan;
      const released = await releasePublishedMeanwhile(options, ctx, others.restored);
      return { ...first, bytesAfter: released ?? plan.bytesBefore };
    }
    if (!plan.fits) {
      throw new BucketPolicyFullError(
        `Bucket policy full: the dataset carve-outs with the closed derivative entry would write ${bytesAfter} of ${MAX_BUCKET_POLICY_BYTES} bytes; free space in the bucket policy first (ADR 0145)`,
        bytesAfter,
        "derivatives",
      );
    }
    const wrote = listPrivateDatasets(next, bucket);
    others.unverified = wrote;
    for (const id of toRestore) others.restored.add(id);
    const written = await putBucketPolicy(options, next);
    first ??= { ...plan, bytesAfter: written, written: true };
    if (plan.closed) {
      await reportDerivativesClosed(
        ctx,
        bucket,
        written,
        exactBytesOf(next, bucket, derivativeIds),
      );
    }

    // Read-after-write: the derivative state the live policy holds must be the
    // one its own private set calls for (a concurrent transition may have
    // changed that set in between, which the next attempt takes in).
    const verify = await getBucketPolicy(options);
    const wanted = derivativeStateKey(
      withDerivativeCarveOuts(verify, bucket, derivativeIds),
      bucket,
    );
    const holds = listPrivateDatasets(verify, bucket);
    const held = new Set(holds);
    const dropped = wrote.filter((id) => !held.has(id));
    others.lost = await privateDatasetsLeftPublic(ctx.env.DB, verify, bucket, dropped);
    others.unverified = null;
    if (
      derivativeStateKey(verify, bucket) === wanted &&
      excludesPrepublish(verify, bucket) &&
      dropped.length === 0 &&
      holds.length === wrote.length &&
      others.lost.length === 0
    ) {
      const released = await releasePublishedMeanwhile(options, ctx, others.restored);
      return { ...first, bytesAfter: released ?? written };
    }
    console.warn(
      `[s3] Bucket-policy derivative rewrite did not persist (attempt ${attempt}/${MAX_ATTEMPTS}); likely a concurrent update, retrying`,
    );
  }
  throw new Error(
    `Failed to rewrite the bucket policy's derivative carve-outs after ${MAX_ATTEMPTS} attempts; concurrent bucket-policy update suspected`,
  );
}

/**
 * Check whether a dataset's public root `<id>/` currently has public read access (no private
 * carve-out in the bucket policy). Not a question to ask of a dataset at `prepublish`, which has
 * no carve-out of its own and is private.
 *
 * Note the public-by-default semantics: a dataset is "public" whenever it is
 * not carved out, so a missing/empty policy reports `true` (the inverse of the
 * old allow-list model, where no policy meant not-public).
 */
export async function hasPublicRead(
  options: PresignedUrlOptions,
  datasetId: string,
): Promise<boolean> {
  const policy = await getBucketPolicy(options);
  return !isDatasetPrivate(policy, options.bucket, datasetId);
}

/**
 * Canonical (post-#1491) archive S3 key. The file name in a presigned S3
 * URL's path is the browser's default Save-As name, so embedding the
 * dataset id here is what makes a download named `on002718_v1.0.0.zip`
 * instead of the pre-#1491 bare `v1.0.0.zip` -- no
 * `response-content-disposition` header involved, by owner decision (#1491).
 */
export function archiveKey(root: StorageRoot, version: VersionTag): string {
  return archiveObjectKey(root, toVersionTag(version));
}

/**
 * #1491 TRANSITION FALLBACK. The pre-#1491 archive key
 * (`<id>/archives/v<version>.zip`, no dataset id in the file name).
 * `resolveArchiveKey` is the ONLY caller: every reader tries {@link
 * archiveKey} first and falls back to this one so a download keeps working
 * for a dataset the lead's one-time rename sweep
 * (`scripts/rename-archives.ts`) has not reached yet. DELETE this function
 * and its one call site in `resolveArchiveKey` once the sweep has run
 * against every pre-#1491 archive -- that is the whole removal.
 */
export function legacyArchiveKey(root: StorageRoot, version: VersionTag): string {
  return legacyArchiveObjectKey(root, toVersionTag(version));
}

/**
 * HEAD one archive key. true = present, false = 404. Throws on 403
 * (credentials) or other non-404 errors so the caller can 503 rather than
 * 302 to a presigned URL that would dump an S3 NoSuchKey XML error (#670).
 *
 * `endpointUrl` is the same TEST-ONLY origin override `fetchManifestObject`
 * honors; unset in every deployment.
 */
export async function headArchiveKey(options: PresignedUrlOptions, key: string): Promise<boolean> {
  const { bucket, region, endpointUrl } = options;
  const aws = createS3Client(options);
  const encodedKey = encodeKeyPath(key);
  const origin = (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(
    /\/+$/,
    "",
  );
  const url = `${origin}/${encodedKey}`;

  // The first HEAD from a cold Worker isolate intermittently fails with a
  // transient network error or 5xx; retry so a download click doesn't fail on
  // the first try. 200 => present, 404 => absent.
  const MAX_ATTEMPTS = 4;
  let lastStatus = 0;
  let lastError = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let status: number;
    try {
      // Past Cloudflare's cache, which holds `.zip` by default (#2656).
      const signed = await aws.sign(url, { method: "HEAD" });
      status = (await fetchSignedNoStore(signed)).status;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      continue; // network error: retry
    }
    if (status === 200) return true;
    if (status === 404) return false;
    lastStatus = status;
    lastError = `HTTP ${status}`;
    // Retry transient 5xx and a 403 (a cold S3 edge can 403 transiently; the
    // Worker holds s3:ListBucket, so a missing object answers 404 and the 403
    // retry now covers refusals only). Break immediately on any other 4xx (a
    // real client bug).
    if (status !== 403 && status < 500) break;
  }

  if (lastStatus === 403) {
    throw new S3ReadError(
      `Signed HEAD of archive ${key} refused after ${MAX_ATTEMPTS} attempts: HTTP 403`,
      "permission",
      403,
    );
  }
  throw new Error(`Failed to HEAD ${key} after ${MAX_ATTEMPTS} attempts: ${lastError}`);
}

/**
 * Resolve which archive key actually exists in S3 for (datasetId, version):
 * the #1491 name first, falling back to the pre-#1491 name during the
 * transition window (see {@link legacyArchiveKey}). Returns null when
 * neither HEADs present (e.g. generation still in flight after a fresh
 * publish). This is the ONE place the #1491 fallback lives, so retiring the
 * fallback after the lead's rename sweep is a one-line change here.
 *
 * The route (`routes/data.ts`) calls this directly and presigns the result
 * itself in one pass. Earlier versions of this module exposed `headArchive`
 * and `getArchiveUrl` convenience wrappers that each called this a second
 * time; they were removed (PR review, #1491) once nothing else imported
 * them, since keeping unused wrappers around this exact function would
 * invite a future caller back into the double-resolve they were removed to
 * avoid.
 */
export async function resolveArchiveKey(
  options: PresignedUrlOptions,
  root: StorageRoot,
  version: string,
): Promise<string | null> {
  const newKey = archiveKey(root, toVersionTag(version));
  if (await headArchiveKey(options, newKey)) return newKey;
  // #1491 TRANSITION FALLBACK: remove this branch (and legacyArchiveKey)
  // once the lead confirms the rename sweep has reached every archive.
  const oldKey = legacyArchiveKey(root, toVersionTag(version));
  if (await headArchiveKey(options, oldKey)) return oldKey;
  return null;
}

// ---------------------------------------------------------------------------
// Public-access propagation gate (epic #736, Phase 4 / #741)
// ---------------------------------------------------------------------------

/**
 * Extract the first object `<Key>` from an S3 ListBucketResult XML page. Pure;
 * returns null when the page has no `<Contents>` (empty prefix). Reuses the
 * `<Contents>…<Key>` shape already parsed in `getArchiveSize`.
 */
export function firstObjectKeyFromListXml(xml: string): string | null {
  const m = xml.match(/<Contents>[\s\S]*?<Key>([^<]+)<\/Key>/);
  return m ? m[1] : null;
}

/** Outcome of a public-access propagation probe. */
export interface PublicPropagationResult {
  /** false when the dataset has no annexed objects to probe. */
  checked: boolean;
  /** true once an anonymous HEAD of a real blob returned 200. */
  propagated: boolean;
  /** Number of anonymous HEAD attempts made. */
  attempts: number;
  /** The probed object key (null when nothing was found to probe). */
  key: string | null;
}

/**
 * After `markDatasetPublic`, confirm a real blob is actually anonymously
 * readable. The deny-list removal is a bucket-policy change with AWS
 * eventual-consistency lag; this bounded poll surfaces a slow/stuck propagation
 * instead of the publish silently advancing while blobs still 403 to the public
 * (the nm000111 failure mode).
 *
 * Best-effort and NON-fatal -- the caller logs the result and proceeds: by the
 * time the tag push fires generate-archive (several steps later) propagation has
 * completed in practice, and Phase 1's signed reads removed the hard dependency
 * regardless. Probes with an UNSIGNED HEAD; a signed request would always 200
 * and would not test *public* access.
 */
export async function waitForPublicPropagation(
  options: PresignedUrlOptions,
  root: StorageRoot,
  opts?: { maxAttempts?: number; delayMs?: number },
): Promise<PublicPropagationResult> {
  const maxAttempts = opts?.maxAttempts ?? 6;
  const delayMs = opts?.delayMs ?? 2000;

  // Grab any one blob under objects/ to probe (the first page is enough).
  let key: string | null = null;
  try {
    for await (const xml of listObjectPages(options, objectsPrefix(root))) {
      key = firstObjectKeyFromListXml(xml);
      break;
    }
  } catch (err) {
    console.warn(
      `[public-propagation] could not list objects for ${storageRootDatasetId(root)}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return { checked: false, propagated: false, attempts: 0, key: null };
  }

  if (!key) {
    // No annexed objects (everything is in git) -> nothing to propagate.
    return { checked: false, propagated: false, attempts: 0, key: null };
  }

  let url: string;
  try {
    url = `${bucketOrigin(options)}/${encodeKeyPath(key)}`;
  } catch {
    console.warn(
      `[public-propagation] the first object of ${storageRootDatasetId(root)} has a name no request can carry`,
    );
    return { checked: false, propagated: false, attempts: 0, key };
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let status = 0;
    try {
      status = (await fetch(url, { method: "HEAD" })).status;
    } catch {
      // Transient network error from a cold isolate: fall through to retry.
    }
    if (status === 200) {
      return { checked: true, propagated: true, attempts: attempt, key };
    }
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return { checked: true, propagated: false, attempts: maxAttempts, key };
}

// ---------------------------------------------------------------------------
// Object deletion
// ---------------------------------------------------------------------------

export interface DeleteResult {
  deleted: number;
  failed: Array<{ key: string; error: string }>;
}

/**
 * Compute base64-encoded MD5 digest (required by S3 Multi-Object Delete).
 * Uses `node:crypto` (the Worker runs with `nodejs_compat`), which Bun provides too, so a delete can be
 * driven against a stand-in in a test (the Web Crypto `MD5` is workerd's alone).
 */
async function computeMd5Base64(data: Uint8Array): Promise<string> {
  return createHash("md5").update(data).digest("base64");
}

/**
 * Parse one batch's `<DeleteResult>` XML response from the S3 Multi-Object
 * Delete API into a deletion count and structured failures. Extracted as a
 * pure function -- mirroring `mergeObjectSizesPage` and
 * `firstObjectKeyFromListXml` above -- so it is testable directly against
 * synthetic XML without a live bucket (`deleteObjects` honors the test-only
 * `endpointUrl`, so a stand-in can also be driven end to end).
 *
 * `deleteObjects` escapes every key with `escapeXml` before sending the
 * request, so S3 echoes escaped bytes back in `<Key>` (and `<Message>`, when
 * it quotes the key). Those are decoded with `unescapeXml` here so a caller
 * inspecting `failed[].key` sees the real key, not `me&amp;you.txt` for a
 * key that is actually `me&you.txt` -- the value an operator would act on.
 * `<Code>` is left alone: S3 error codes are alphanumeric
 * (e.g. `AccessDenied`), so no code ever contains an XML entity in
 * practice, and decoding it would be a no-op either way.
 */
export function parseDeleteObjectsResponse(
  xml: string,
  batch: string[],
  batchStartIndex: number,
): Pick<DeleteResult, "deleted" | "failed"> {
  const failed: DeleteResult["failed"] = [];

  // Verify this is a valid DeleteResult response
  if (!xml.includes("<DeleteResult")) {
    for (const key of batch) {
      failed.push({ key, error: "Unexpected S3 response: missing DeleteResult" });
    }
    return { deleted: 0, failed };
  }

  // Count successful deletions
  let deleted = 0;
  const deletedMatches = xml.matchAll(/<Deleted>\s*<Key>([^<]+)<\/Key>/g);
  for (const _ of deletedMatches) {
    deleted++;
  }

  // Collect failures (handle any element order within <Error>)
  let batchFailed = 0;
  const errorBlocks = xml.matchAll(/<Error>([\s\S]*?)<\/Error>/g);
  for (const block of errorBlocks) {
    const inner = block[1];
    const keyMatch = inner.match(/<Key>([^<]+)<\/Key>/);
    const codeMatch = inner.match(/<Code>([^<]+)<\/Code>/);
    const msgMatch = inner.match(/<Message>([^<]*)<\/Message>/);
    const key = keyMatch ? unescapeXml(keyMatch[1]) : "unknown";
    const message = msgMatch ? unescapeXml(msgMatch[1]) : "";
    failed.push({
      key,
      error: `${codeMatch?.[1] ?? "UnknownError"}: ${message}`,
    });
    batchFailed++;
  }

  // Validate that parsed results account for all keys in batch
  const accounted = deleted + batchFailed;
  if (accounted < batch.length) {
    const missing = batch.length - accounted;
    failed.push({
      key: `(${missing} unaccounted keys in batch starting at index ${batchStartIndex})`,
      error: "XML parsing gap: S3 response did not account for all keys",
    });
  }

  return { deleted, failed };
}

/**
 * Delete multiple S3 objects in a single request using the Multi-Object
 * Delete API (POST /?delete). Accepts up to 1000 keys per call.
 *
 * When `bypassGovernance` is true, sends the
 * `x-amz-bypass-governance-retention` header so that objects under
 * GOVERNANCE-mode Object Lock can be deleted.
 */
export async function deleteObjects(
  options: PresignedUrlOptions,
  keys: string[],
  bypassGovernance = false,
): Promise<DeleteResult> {
  if (keys.length === 0) {
    return { deleted: 0, failed: [] };
  }

  const aws = createS3Client(options);
  const result: DeleteResult = { deleted: 0, failed: [] };

  // S3 Multi-Object Delete accepts at most 1000 keys per request
  const BATCH_SIZE = 1000;

  for (let i = 0; i < keys.length; i += BATCH_SIZE) {
    const batch = keys.slice(i, i + BATCH_SIZE);

    // Build XML request body
    const objectElements = batch.map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`).join("");
    const deleteXml = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>false</Quiet>${objectElements}</Delete>`;

    const bodyBytes = new TextEncoder().encode(deleteXml);
    const contentMd5 = await computeMd5Base64(bodyBytes);

    // The test-only `endpointUrl` is honored, as every other request of this file does (unset in every
    // deployment, where `s3OptionsFromEnv` drops it), so a dataset's deletion can be driven against a stand-in.
    const url = `${derivativeOrigin(options)}/?delete`;
    const headers: Record<string, string> = {
      "Content-Type": "application/xml",
      "Content-MD5": contentMd5,
    };
    if (bypassGovernance) {
      headers["x-amz-bypass-governance-retention"] = "true";
    }

    try {
      const signed = await aws.sign(url, {
        method: "POST",
        headers,
        body: deleteXml,
      });

      const res = await fetch(signed);
      if (!res.ok) {
        const errorText = await res.text().catch(() => "");
        for (const key of batch) {
          result.failed.push({ key, error: `HTTP ${res.status}: ${errorText}`.trim() });
        }
        continue;
      }

      const xml = await res.text();
      const parsed = parseDeleteObjectsResponse(xml, batch, i);
      result.deleted += parsed.deleted;
      result.failed.push(...parsed.failed);
    } catch (err) {
      for (const key of batch) {
        result.failed.push({ key, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  return result;
}

/**
 * Delete all S3 objects belonging to a dataset.
 *
 * Scans the dataset's entire roots rather than enumerating known
 * sub-paths, ensuring nothing is missed if the prefix structure evolves.
 * Always both, `prepublish/{datasetId}/` and `{datasetId}/`, whatever the row
 * records: a promoted dataset is `public` and its staged copy is still there
 * (`allStorageRoots`). One root failing does not stop the other: a root that
 * could not be listed is a `failed` entry with the key `{root}*`.
 *
 * THE ONE EXCEPTION (ADR 0175 decision 8; card D2 decision 10): `keep` names
 * the derivative folders of the dataset's `published` derivatives
 * (`{id}/nemar-derivatives/{folder}/`, `publishedDerivativeFolders` in
 * deletion.ts), which code never deletes; every key under one of them is
 * left, and so is the same folder under the other root. It is required, so no caller deletes a published folder by
 * default. A `keep` entry that is not one of this dataset's derivative folders is refused, so it can never spare
 * anything else.
 *
 * A delete here is plain, so in the versioned `nemar` bucket it leaves each object's versions behind a delete marker.
 * Under `{id}/nemar-derivatives/` that is deliberate: the delete makes the current objects unreadable at once, before
 * a deletion drops the dataset's carve-out, and the purge a deletion records (`purgeDeletedDatasets` in
 * compute-derivatives.ts, card D8) then deletes every version and delete marker there by version id, of every key in
 * a folder or not, sparing only the `keep` folders. The rest of `{id}/` keeps its noncurrent versions.
 *
 * Validates the dataset ID before proceeding to prevent accidental deletion
 * of unrelated S3 paths.
 */
export async function deleteDatasetObjects(
  options: PresignedUrlOptions,
  datasetId: string,
  bypassGovernance: boolean,
  keep: readonly string[],
): Promise<DeleteResult> {
  if (!isValidDatasetId(datasetId)) {
    throw new Error(`Invalid dataset ID for deletion: "${datasetId}"`);
  }
  for (const prefix of keep) {
    if (!isDerivativePrefix(prefix) || !prefix.startsWith(publicStorageRoot(datasetId))) {
      throw new Error("a kept prefix is not one of the dataset's derivative folders");
    }
  }

  const keptFolders = keep.map((prefix) => prefix.slice(publicStorageRoot(datasetId).length));
  const result: DeleteResult = { deleted: 0, failed: [] };
  for (const root of allStorageRoots(datasetId)) {
    try {
      const keys = (await listObjectKeys(options, root)).filter(
        (key) => !keptFolders.some((folder) => key.startsWith(`${root}${folder}`)),
      );
      const { deleted, failed } = await deleteObjects(options, keys, bypassGovernance);
      result.deleted += deleted;
      // Not a spread: a refused delete of a large dataset is more entries than a call takes arguments.
      for (const failure of failed) result.failed.push(failure);
    } catch (err) {
      result.failed.push({
        key: `${root}*`,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}

/**
 * Delete all S3 objects in a PR staging area for a dataset.
 * Stored at: staging/pr-{prNumber}/{datasetId}/
 */
export async function deleteStagingObjects(
  options: PresignedUrlOptions,
  prNumber: number,
  datasetId: string,
): Promise<DeleteResult> {
  if (!isValidDatasetId(datasetId)) {
    throw new Error(`Invalid dataset ID for staging cleanup: "${datasetId}"`);
  }
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new Error(`Invalid PR number for staging cleanup: ${prNumber}`);
  }

  const prefix = `staging/pr-${prNumber}/${datasetId}/`;
  const keys = await listObjectKeys(options, prefix);

  if (keys.length === 0) {
    return { deleted: 0, failed: [] };
  }

  return deleteObjects(options, keys);
}

// ---------------------------------------------------------------------------
// The derivative store's prefix (plan derivative-store-direct, card D2; ADR 0175)
// ---------------------------------------------------------------------------

/**
 * A direct derivative's public files live at `{dataset}/nemar-derivatives/{folder}/{path}` (ADR 0175 decision
 * 2), beside the dataset's `zarr/`, `objects/`, `qa/` and `version/` prefixes. Every function below accepts a
 * key or a prefix under exactly that shape, a valid dataset id and a folder `DERIVATIVE_FOLDER_RE` matches, and
 * refuses anything else before anything is signed or sent: no address and no delete of this section can reach
 * a dataset's own objects, its Zarr copy or another dataset.
 *
 * Always the PUBLIC root: only a dataset that is public runs a pipeline (`compute-pipeline-eligibility.ts`), so
 * a derivative is never stored for a dataset under `prepublish/`, and a key there is refused here.
 *
 * The bucket keeps object versions (ADR 0012), so a delete here is by version id: `listDerivativeVersions`
 * names every version and delete marker under a folder and `deleteDerivativeVersions` removes each one, so a
 * deleted derivative leaves no noncurrent copy behind (ADR 0175 decision 6).
 *
 * Each request honors the test-only `endpointUrl` (see {@link PresignedUrlOptions}), which
 * `s3OptionsFromEnv` drops in production.
 */

/** The longest key S3 takes, in bytes of UTF-8. */
export const S3_KEY_MAX_BYTES = 1024;

/** `{dataset}/nemar-derivatives/{folder}/` and the rest of a key, or null when the key is not one. */
function derivativeKeyParts(
  key: string,
): { dataset: string; folder: string; prefix: string; rest: string } | null {
  if (typeof key !== "string") return null;
  const m = /^([^/]+)\/([^/]+)\/([^/]+)\/([\s\S]*)$/.exec(key);
  if (!m) return null;
  const [, dataset, segment, folder, rest] = m as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (!isValidDatasetId(dataset) || segment !== DERIVATIVES_SEGMENT) return null;
  if (!DERIVATIVE_FOLDER_RE.test(folder)) return null;
  return {
    dataset,
    folder,
    prefix: `${derivativesPrefix(publicStorageRoot(dataset))}${folder}/`,
    rest,
  };
}

/**
 * Why `key` may not be a derivative file's key, or null when it may: the shape above with a non-empty path,
 * `assertValidS3Key`, and at most `S3_KEY_MAX_BYTES` bytes of UTF-8.
 */
export function derivativeKeyProblem(key: string): string | null {
  const parts = derivativeKeyParts(key);
  if (parts === null || parts.rest === "") return "not_a_derivative_key";
  try {
    assertValidS3Key(key);
  } catch {
    return "unsafe";
  }
  if (new TextEncoder().encode(key).length > S3_KEY_MAX_BYTES) return "too_long";
  return null;
}

/** Whether `prefix` is exactly one derivative folder's prefix, `{dataset}/nemar-derivatives/{folder}/`. */
export function isDerivativePrefix(prefix: string): boolean {
  const parts = derivativeKeyParts(prefix);
  return parts !== null && parts.rest === "";
}

function assertDerivativePrefix(prefix: string): void {
  if (!isDerivativePrefix(prefix)) throw new Error("not a derivative folder's prefix");
}

/** The bucket's origin: the real host, or the test-only override. */
function derivativeOrigin(options: PresignedUrlOptions): string {
  const { bucket, region, endpointUrl } = options;
  return (endpointUrl ?? `https://${bucket}.s3.${region}.amazonaws.com`).replace(/\/+$/, "");
}

/** `YYYYMMDDTHHMMSSZ`, the form aws4fetch takes for a date it did not choose itself. */
const amzDateOf = (when: Date): string => when.toISOString().replace(/[:-]|\.\d{3}/g, "");

function hexDigestToBase64(hex: string): string {
  let binary = "";
  for (let i = 0; i < hex.length; i += 2) {
    binary += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  return btoa(binary);
}

export interface DerivativePutOptions {
  /** Whole seconds, 1 to 604,800. */
  expiresIn: number;
  /** The declared SHA-256 (64 lowercase hex digits): signed as `x-amz-checksum-sha256` when given. */
  sha256Hex?: string;
  /** The moment to sign as of, whole seconds (the caller dates the stamp from the same moment). */
  now?: Date;
  /**
   * The declared length in bytes, SIGNED as `content-length` (not returned in `headers`: the client sends it
   * itself), so S3 refuses a body of another length.
   */
  contentLength?: number;
}

export interface DerivativePut {
  url: string;
  /** The headers the address signs, which the PUT must send exactly. */
  headers: Record<string, string>;
  expires_at: string;
}

/**
 * A presigned PUT of one derivative file into the public bucket (ADR 0175 decision 3): only a key
 * `{dataset}/nemar-derivatives/{folder}/{path}` (`derivativeKeyProblem`), never a `zarr/`, `objects/` or any
 * other key. With `sha256Hex` the address signs `x-amz-checksum-sha256`, so S3 refuses a body of another digest.
 */
export async function presignDerivativePut(
  options: PresignedUrlOptions,
  key: string,
  put: DerivativePutOptions,
): Promise<DerivativePut> {
  if (derivativeKeyProblem(key) !== null) {
    throw new Error("the key is not a derivative file's key");
  }
  if (!Number.isInteger(put.expiresIn) || put.expiresIn < 1 || put.expiresIn > 604_800) {
    throw new Error("an expiry is a whole number of seconds from 1 to 604800");
  }
  const headers: Record<string, string> = {};
  if (put.sha256Hex !== undefined) {
    if (!/^[0-9a-f]{64}$/.test(put.sha256Hex))
      throw new Error("a digest is 64 lowercase hex digits");
    headers["x-amz-checksum-sha256"] = hexDigestToBase64(put.sha256Hex);
  }
  const signedOnly: Record<string, string> = {};
  if (put.contentLength !== undefined) {
    if (!Number.isSafeInteger(put.contentLength) || put.contentLength < 0) {
      throw new Error("a length is a whole number of bytes");
    }
    signedOnly["content-length"] = String(put.contentLength);
  }
  const url = `${derivativeOrigin(options)}/${encodeKeyPath(key)}?X-Amz-Expires=${put.expiresIn}`;
  const signed = await createS3Client(options).sign(url, {
    method: "PUT",
    headers: { ...headers, ...signedOnly },
    aws: {
      signQuery: true,
      // aws4fetch leaves `content-length` out of the signature unless every header is signed.
      ...(put.contentLength !== undefined ? { allHeaders: true } : {}),
      ...(put.now ? { datetime: amzDateOf(put.now) } : {}),
    },
  });
  const date = new URL(signed.url).searchParams.get("X-Amz-Date") ?? "";
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date);
  if (!m) throw new Error("a signed address carries no date");
  const at = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return {
    url: signed.url,
    headers,
    expires_at: new Date(at + put.expiresIn * 1000).toISOString(),
  };
}

/**
 * The most one request into a derivative folder may take (a HEAD, a listing, a delete or a PUT), in milliseconds:
 * it is abandoned after this, so a call that checked its lease before it sent the request cannot have the request
 * land long after (derivative-store-direct card D3, advisor ruling; a relocation's lease leaves 90 seconds of
 * headroom at every check). A test may shorten it with the global `NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS` (a deployed
 * Worker cannot set a global).
 */
export const DERIVATIVE_REQUEST_TIMEOUT_MS = 60_000;

/** {@link DERIVATIVE_REQUEST_TIMEOUT_MS}, or a test's shorter limit. */
export function derivativeRequestLimitMs(): number {
  const shorter = (globalThis as { NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS?: unknown })
    .NEMAR_DERIVATIVE_REQUEST_TIMEOUT_MS;
  return typeof shorter === "number" && shorter > 0 && shorter < DERIVATIVE_REQUEST_TIMEOUT_MS
    ? shorter
    : DERIVATIVE_REQUEST_TIMEOUT_MS;
}

/** A fresh abort signal for one derivative-folder request. */
export function derivativeRequestSignal(): AbortSignal {
  return AbortSignal.timeout(derivativeRequestLimitMs());
}

/**
 * Whether an object is served under a content encoding: a `Content-Encoding` other than none or `identity`. The
 * address an upload is signed for does not cover that header, so an uploader may have set one, and a client then
 * reads other bytes than the ones stored: this runtime decodes some encodings and hands over others as they are.
 */
export function isContentEncoded(headers: Headers): boolean {
  const encoding = headers.get("Content-Encoding");
  return encoding !== null && encoding.trim().toLowerCase() !== "identity";
}

/** What a checksum-mode HEAD says of a derivative file; `encoded` as {@link isContentEncoded} says. */
export type DerivativeHead =
  | { kind: "ok"; size: number; sha256: string | null; encoded: boolean }
  | { kind: "absent" };

/** S3 refused a HEAD of a derivative file with something other than its absence. */
export class DerivativeHeadError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`a derivative HEAD answered HTTP ${status}`);
    this.name = "DerivativeHeadError";
    this.status = status;
  }
}

const base64ToHex = (b64: string): string | null => {
  try {
    const bin = atob(b64);
    if (bin.length !== 32) return null;
    let out = "";
    for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, "0");
    return out;
  } catch {
    return null;
  }
};

/**
 * A signed HEAD of one derivative file in checksum mode (`x-amz-checksum-mode: ENABLED`): its size, and the
 * SHA-256 S3 verified when the object was uploaded with a checksum (lowercase hex), else null. A refusal
 * other than 404 throws.
 */
export async function headDerivativeChecksum(
  options: PresignedUrlOptions,
  key: string,
): Promise<DerivativeHead> {
  if (derivativeKeyProblem(key) !== null) throw new Error("the key is not a derivative file's key");
  const signed = await createS3Client(options).sign(
    `${derivativeOrigin(options)}/${encodeKeyPath(key)}`,
    { method: "HEAD", headers: { "x-amz-checksum-mode": "ENABLED" } },
  );
  const response = await fetchSignedNoStore(signed, derivativeRequestSignal());
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 404) return { kind: "absent" };
  if (!response.ok) throw new DerivativeHeadError(response.status);
  const length = response.headers.get("Content-Length");
  if (length === null || !/^[0-9]+$/.test(length)) {
    throw new Error("a derivative HEAD answered no length");
  }
  const checksum = response.headers.get("x-amz-checksum-sha256");
  return {
    kind: "ok",
    size: Number(length),
    sha256: checksum === null ? null : base64ToHex(checksum),
    encoded: isContentEncoded(response.headers),
  };
}

/** A tag's text, unescaped, or null when the block has none. */
const tagOf = (block: string, tag: string): string | null => {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(block);
  return m ? unescapeXml(m[1] as string) : null;
};

/** Every object under one derivative folder (signed `ListObjectsV2`, paged): its full key and size. */
export async function listDerivativeObjects(
  options: PresignedUrlOptions,
  prefix: string,
): Promise<Array<{ key: string; size: number }>> {
  assertDerivativePrefix(prefix);
  const aws = createS3Client(options);
  const found: Array<{ key: string; size: number }> = [];
  let token: string | undefined;
  do {
    const params = new URLSearchParams({
      "list-type": "2",
      prefix,
      ...(token ? { "continuation-token": token } : {}),
    });
    const signed = await aws.sign(`${derivativeOrigin(options)}/?${params.toString()}`, {
      method: "GET",
    });
    const res = await fetchSignedNoStore(signed, derivativeRequestSignal());
    const xml = await res.text();
    if (!res.ok || !xml.includes("<ListBucketResult")) {
      throw new Error(`a derivative listing answered HTTP ${res.status}`);
    }
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = tagOf(m[1] as string, "Key");
      const size = tagOf(m[1] as string, "Size");
      if (key === null || size === null || !/^[0-9]+$/.test(size)) {
        throw new Error("a derivative listing named an object without a key or a size");
      }
      if (key.startsWith(prefix)) found.push({ key, size: Number(size) });
    }
    token = xml.includes("<IsTruncated>true</IsTruncated>")
      ? (tagOf(xml, "NextContinuationToken") ?? undefined)
      : undefined;
    if (xml.includes("<IsTruncated>true</IsTruncated>") && token === undefined) {
      throw new Error("a truncated derivative listing gave no continuation token");
    }
  } while (token !== undefined);
  return found;
}

/** One version or delete marker of a derivative object. */
export interface DerivativeVersion {
  key: string;
  versionId: string;
  deleteMarker: boolean;
}

/**
 * The versions and delete markers under one derivative folder (`ListObjectVersions`), at most `maxKeys` (1 to
 * 1,000), from the first: a caller that deletes what it lists asks again for the next batch.
 */
export async function listDerivativeVersions(
  options: PresignedUrlOptions,
  prefix: string,
  maxKeys: number,
): Promise<{ versions: DerivativeVersion[]; truncated: boolean }> {
  assertDerivativePrefix(prefix);
  const limit = Math.max(1, Math.min(1000, Math.floor(maxKeys)));
  const params = new URLSearchParams({ versions: "", prefix, "max-keys": String(limit) });
  const signed = await createS3Client(options).sign(
    `${derivativeOrigin(options)}/?${params.toString()}`,
    { method: "GET" },
  );
  const res = await fetchSignedNoStore(signed, derivativeRequestSignal());
  const xml = await res.text();
  if (!res.ok || !xml.includes("<ListVersionsResult")) {
    throw new Error(`a derivative version listing answered HTTP ${res.status}`);
  }
  const versions: DerivativeVersion[] = [];
  for (const m of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
    const key = tagOf(m[2] as string, "Key");
    const versionId = tagOf(m[2] as string, "VersionId");
    if (key === null || versionId === null) {
      throw new Error("a derivative version listing named an entry without a key or a version");
    }
    if (key.startsWith(prefix)) {
      versions.push({ key, versionId, deleteMarker: m[1] === "DeleteMarker" });
    }
  }
  return { versions, truncated: xml.includes("<IsTruncated>true</IsTruncated>") };
}

/** The most entries one page of a dataset's derivative prefix holds (S3's own cap). */
export const DERIVATIVE_PAGE_MAX_KEYS = 1000;

/**
 * The entries a page of a dataset's derivative prefix asks for: `DERIVATIVE_PAGE_MAX_KEYS`, or fewer when a test sets
 * the global `NEMAR_DERIVATIVE_PAGE_KEYS` (a deployed Worker cannot set a global), so a test reaches a second page
 * without writing a thousand folders.
 */
export function derivativePageKeys(): number {
  const fewer = (globalThis as { NEMAR_DERIVATIVE_PAGE_KEYS?: unknown }).NEMAR_DERIVATIVE_PAGE_KEYS;
  return typeof fewer === "number" &&
    Number.isInteger(fewer) &&
    fewer >= 1 &&
    fewer < DERIVATIVE_PAGE_MAX_KEYS
    ? fewer
    : DERIVATIVE_PAGE_MAX_KEYS;
}

/** One page of a dataset's derivative prefix (`listDerivativeFolders`). */
export interface DerivativeFolderPage {
  /**
   * Every folder of the page (`{dataset}/nemar-derivatives/{name}/`): a derivative folder `isDerivativePrefix`
   * accepts, or a folder of any other name, which no derivative ever wrote and the purge deletes as well.
   */
  folders: string[];
  /** The versions and delete markers of keys straight under the prefix, which are in no folder. */
  versions: DerivativeVersion[];
  truncated: boolean;
  /** Where the next page starts (`key-marker`), when the page is truncated. */
  nextKeyMarker: string | null;
}

/** `{dataset}/nemar-derivatives/`, for a valid dataset id; anything else throws. */
function datasetDerivativeRoot(datasetId: string): string {
  if (!isValidDatasetId(datasetId)) throw new Error("not a dataset id");
  return derivativesPrefix(publicStorageRoot(datasetId));
}

/** The versions and delete markers an S3 version listing names, each with its key and version id. */
function versionsIn(xml: string, under: string): DerivativeVersion[] {
  const versions: DerivativeVersion[] = [];
  for (const m of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
    const key = tagOf(m[2] as string, "Key");
    const versionId = tagOf(m[2] as string, "VersionId");
    if (key === null || versionId === null) {
      throw new Error("a derivative version listing named an entry without a key or a version");
    }
    if (key.startsWith(under))
      versions.push({ key, versionId, deleteMarker: m[1] === "DeleteMarker" });
  }
  return versions;
}

/**
 * One page of everything under `{dataset}/nemar-derivatives/` that holds any version or delete marker
 * (`ListObjectVersions` with the delimiter `/`, so a folder whose objects are all noncurrent or deleted is named too):
 * its folders, and the versions of the keys straight under the prefix. At most `derivativePageKeys()` entries, from
 * `keyMarker` (null: the first page). A folder the marker names is not named again, so a store that repeats a
 * rolled-up folder on the next page cannot make one page read as another. A refusal throws.
 */
export async function listDerivativeFolders(
  options: PresignedUrlOptions,
  datasetId: string,
  keyMarker: string | null,
): Promise<DerivativeFolderPage> {
  const prefix = datasetDerivativeRoot(datasetId);
  const params = new URLSearchParams({
    versions: "",
    prefix,
    delimiter: "/",
    "max-keys": String(derivativePageKeys()),
  });
  if (keyMarker !== null) params.set("key-marker", keyMarker);
  const signed = await createS3Client(options).sign(
    `${derivativeOrigin(options)}/?${params.toString()}`,
    { method: "GET" },
  );
  const res = await fetchSignedNoStore(signed, derivativeRequestSignal());
  const xml = await res.text();
  if (!res.ok || !xml.includes("<ListVersionsResult")) {
    throw new Error(`a derivative folder listing answered HTTP ${res.status}`);
  }
  const folders: string[] = [];
  for (const m of xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)) {
    const folder = tagOf(m[1] as string, "Prefix");
    if (folder === null || folder === keyMarker || !folder.startsWith(prefix)) continue;
    const name = folder.slice(prefix.length);
    // Any name, the empty one too (`{id}/nemar-derivatives//`): a folder left out here would never be purged.
    if (name.length >= 1 && name.indexOf("/") === name.length - 1) folders.push(folder);
  }
  const versions = versionsIn(xml, prefix).filter((v) => !v.key.slice(prefix.length).includes("/"));
  const truncated = xml.includes("<IsTruncated>true</IsTruncated>");
  const nextKeyMarker = truncated ? tagOf(xml, "NextKeyMarker") : null;
  if (truncated && nextKeyMarker === null) {
    throw new Error("a truncated derivative folder listing gave no key marker");
  }
  return { folders, versions, truncated, nextKeyMarker };
}

/**
 * The versions and delete markers under `prefix`, any folder of `{dataset}/nemar-derivatives/` (a derivative folder or
 * one of another name), at most `maxKeys` (1 to 1,000), from the first: the purge of a deleted dataset (card D8),
 * which deletes what it lists and asks again. A prefix outside the dataset's derivative prefix throws.
 */
export async function listDatasetDerivativeVersions(
  options: PresignedUrlOptions,
  datasetId: string,
  prefix: string,
  maxKeys: number,
): Promise<{ versions: DerivativeVersion[]; truncated: boolean }> {
  const root = datasetDerivativeRoot(datasetId);
  if (!prefix.startsWith(root) || prefix.length <= root.length || !prefix.endsWith("/")) {
    throw new Error("not a folder of the dataset's derivative prefix");
  }
  const limit = Math.max(1, Math.min(1000, Math.floor(maxKeys)));
  const params = new URLSearchParams({ versions: "", prefix, "max-keys": String(limit) });
  const signed = await createS3Client(options).sign(
    `${derivativeOrigin(options)}/?${params.toString()}`,
    { method: "GET" },
  );
  const res = await fetchSignedNoStore(signed, derivativeRequestSignal());
  const xml = await res.text();
  if (!res.ok || !xml.includes("<ListVersionsResult")) {
    throw new Error(`a derivative version listing answered HTTP ${res.status}`);
  }
  return {
    versions: versionsIn(xml, prefix),
    truncated: xml.includes("<IsTruncated>true</IsTruncated>"),
  };
}

/**
 * Delete versions under `{dataset}/nemar-derivatives/` by version id (`DeleteObjects`, at most 1,000 a call), delete
 * markers included, whatever folder they are in: the purge of a deleted dataset (card D8), which decides what it
 * spares before it calls this. A key outside the dataset's derivative prefix is refused before anything is sent.
 */
export async function deleteDatasetDerivativeVersions(
  options: PresignedUrlOptions,
  datasetId: string,
  versions: readonly DerivativeVersion[],
): Promise<DeleteResult> {
  const root = datasetDerivativeRoot(datasetId);
  if (versions.length === 0) return { deleted: 0, failed: [] };
  if (versions.length > 1000) throw new Error("at most 1,000 versions a call");
  for (const v of versions) {
    if (!v.key.startsWith(root) || v.key.length <= root.length) {
      throw new Error("not a key of the dataset's derivative prefix");
    }
  }
  return deleteVersionsById(options, versions);
}

/** `DeleteObjects` by version id, for keys a caller has already checked. */
async function deleteVersionsById(
  options: PresignedUrlOptions,
  versions: readonly DerivativeVersion[],
): Promise<DeleteResult> {
  const objects = versions
    .map(
      (v) =>
        `<Object><Key>${escapeXml(v.key)}</Key><VersionId>${escapeXml(v.versionId)}</VersionId></Object>`,
    )
    .join("");
  const body = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>false</Quiet>${objects}</Delete>`;
  const bytes = new TextEncoder().encode(body);
  const signed = await createS3Client(options).sign(`${derivativeOrigin(options)}/?delete`, {
    method: "POST",
    headers: { "Content-Type": "application/xml", "Content-MD5": await computeMd5Base64(bytes) },
    body,
  });
  const res = await fetch(new Request(signed, { signal: derivativeRequestSignal() }));
  const xml = await res.text();
  if (!res.ok) {
    return {
      deleted: 0,
      failed: versions.map((v) => ({ key: v.key, error: `HTTP ${res.status}` })),
    };
  }
  return parseDeleteObjectsResponse(
    xml,
    versions.map((v) => v.key),
    0,
  );
}

/**
 * Delete derivative object versions by version id (`DeleteObjects`, at most 1,000 a call), delete markers
 * included. Every key must be under one derivative folder; anything else is refused before anything is sent.
 */
export async function deleteDerivativeVersions(
  options: PresignedUrlOptions,
  versions: readonly DerivativeVersion[],
): Promise<DeleteResult> {
  if (versions.length === 0) return { deleted: 0, failed: [] };
  if (versions.length > 1000) throw new Error("at most 1,000 versions a call");
  for (const v of versions) {
    if (derivativeKeyProblem(v.key) !== null) throw new Error("not a derivative file's key");
  }
  return deleteVersionsById(options, versions);
}

/**
 * Write one object of a derivative folder with the Worker's own signed request (not an address): the store's
 * public `derivative.json` (card D2 decision 7). Only a key `derivativeKeyProblem` accepts; a refusal throws.
 */
export async function putDerivativeObject(
  options: PresignedUrlOptions,
  key: string,
  body: Uint8Array,
  contentType: string,
): Promise<void> {
  if (derivativeKeyProblem(key) !== null) throw new Error("the key is not a derivative file's key");
  const signed = await createS3Client(options).sign(
    `${derivativeOrigin(options)}/${encodeKeyPath(key)}`,
    { method: "PUT", headers: { "Content-Type": contentType }, body },
  );
  const res = await fetch(new Request(signed, { signal: derivativeRequestSignal() }));
  await res.body?.cancel().catch(() => undefined);
  if (!res.ok) throw new Error(`a derivative PUT answered HTTP ${res.status}`);
}
