/**
 * A real local HTTP server speaking the path-style S3 subset the compute gateway's signer uses
 * (epic #2005 phase A3, #2008; ADR 0118 decision 7), over the SAME Miniflare R2 buckets the Worker's
 * bindings read and write, so a presigned PUT and a binding read share one store.
 *
 * It stands in for Cloudflare R2's S3 interface, which no test can reach: the account endpoint is a
 * secret and the R2 API token is the owner's. Nothing here stands in for NEMAR logic. The code under
 * test signs with aws4fetch against `globalThis.NEMAR_COMPUTE_S3_URL`, and this server answers.
 *
 * WHAT IT SPEAKS: PutObject (a presigned URL or a signed request), GetObject, HeadObject,
 * DeleteObject, CopyObject (`x-amz-copy-source`) and ListObjectsV2, addressed `/<bucket>/<key>` with
 * the key percent-encoded once.
 *
 * WHAT IT CHECKS, so that a signing bug fails here and not in production:
 *  - the SigV4 signature, recomputed with the same library over the request exactly as it arrived,
 *    for a presigned URL (query authentication) and for a header-authenticated request alike. The
 *    key, the secret, the bucket, the path, the method, the signed headers and the date all have to
 *    agree, so a URL whose path was encoded differently from the one that was signed is refused;
 *  - `X-Amz-Expires` is at most 604800 (seven days, the limit of S3 and of R2) and at least 1, and a
 *    presigned URL past its expiry is refused with 403, by the stand-in's own clock (`clock.now`);
 *  - `x-amz-checksum-sha256`, when present on a PUT, must be the base64 of the body's SHA-256, else
 *    400 `BadDigest`. WHETHER R2 ENFORCES THIS HEADER ON A PRESIGNED PUT IS NOT VERIFIED: this server
 *    enforces what S3 documents, and the finding on the real service is the owner's to check;
 *  - `If-None-Match: *` on a PUT: 412 when the key exists.
 *
 * WHAT IT ALSO SPEAKS FOR THE PUBLIC BUCKET (plan derivative-store-direct, card D2 decision 22), as S3 behaves:
 *  - HeadObject in checksum mode (`x-amz-checksum-mode: ENABLED`) answers `x-amz-checksum-sha256`, the digest S3
 *    verified when the current version was uploaded with that header, and nothing when it was uploaded without;
 *  - a bucket named in `versioned` keeps object versions: a PUT over an object keeps the old body as a noncurrent
 *    version, a plain DELETE writes a delete marker, `ListObjectVersions` (`GET /?versions`) names every version
 *    and delete marker under a prefix (newest first per key; with `delimiter`, the folders below the prefix as
 *    `CommonPrefixes`, each counted once; from `key-marker`, with `NextKeyMarker` on a truncated page, as S3 pages it;
 *    card D8), and `DeleteObjects` (`POST /?delete`) by version id
 *    removes exactly that version or marker, the newest that remains becoming current. An object written straight
 *    into the Miniflare bucket, never through this server, is version `null`, as an object from before S3
 *    versioning is. The versions live in this server's memory beside the bucket, which holds the current bodies;
 *  - `DeleteObjects` without version ids on a bucket that is not versioned deletes the keys;
 *  - `GET /?policy` answers the document `setBucketPolicy` set (404 `NoSuchBucketPolicy` while none is set).
 *
 * WHAT IT DOES NOT DO: Miniflare does not enforce bucket lock, so an overwrite of a locked object
 * succeeds here and is refused by the real bucket. Lock and lifecycle rules are bucket
 * configuration, never code, and are not tested.
 *
 * Every request is logged, with its operation, bucket, key, status and whether it was presigned, so a
 * test asserts on what was actually sent (one CopyObject, no second). `failWith` makes the next
 * matching request answer an error without touching a bucket.
 *
 * WHAT IT DOES WHEN ITS OWN BUCKET DROPS A REQUEST (#2797; #2892 shows the same single 500, its cause
 * not confirmed). Under bun a bucket is Miniflare's
 * platform proxy, and a read of an object's bytes is a synchronous round trip to workerd over a
 * loopback socket. On a loaded machine that request has been seen reset (`ECONNRESET: The socket
 * connection was closed unexpectedly`), which this server used to answer as a 500 `InternalError`: the
 * code under test then read a copy the S3 interface refused, where nothing of S3 had refused anything.
 * So the READ of an object (`readObject`, for a copy's source and for a GET) is tried again when the
 * failure is the test infrastructure's (`isInfrastructureError`), and only then, a bounded number of
 * times with a pause before each new try, as `retryInfrastructure` pauses, so that one reset under
 * load is not met by every try at once; a read is idempotent. A write is not tried again: a test's bucket may count or alter one.
 * Whatever is still answered as a 500 is logged with the error that caused it, so a refusal that no
 * test injected names its cause in the run's output.
 */

import { createHash } from "node:crypto";
import { AwsV4Signer } from "aws4fetch";
import { isInfrastructureError } from "./neurobagel-harness";

export const STANDIN_REGION = "auto";
export const STANDIN_MAX_EXPIRES = 604_800;
/** How many times an object's read is tried when the test infrastructure drops it (the first included). */
export const STANDIN_READ_ATTEMPTS = 3;
/** The pause before an object's read is tried again, times the number of the try that failed. */
export const STANDIN_READ_PAUSE_MS = 40;

/** An error as one log line: its name and its message, never a stack. */
const errorLine = (err: unknown): string =>
  err instanceof Error ? `${err.name}: ${err.message}` : String(err);

/**
 * An object's bytes, and its ETag when asked for (`withEtag`: one more round trip to workerd, which a copy
 * has no use for), or null when the bucket has no such key. A read the test infrastructure dropped is made
 * again after a pause, up to `STANDIN_READ_ATTEMPTS` in all; any other error, and the last infrastructure one, is thrown.
 */
async function readObject(
  bucket: R2Bucket,
  key: string,
  withEtag = false,
): Promise<{ bytes: Uint8Array; etag: string | null } | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const object = await bucket.get(key);
      if (!object) return null;
      const bytes = new Uint8Array(await object.arrayBuffer());
      return { bytes, etag: withEtag ? object.etag : null };
    } catch (err) {
      if (attempt >= STANDIN_READ_ATTEMPTS || !isInfrastructureError(err)) throw err;
      console.warn(`[compute-s3-standin] read_retried attempt=${attempt} error=${errorLine(err)}`);
      await Bun.sleep(STANDIN_READ_PAUSE_MS * attempt);
    }
  }
}

export type StandinOp =
  | "PutObject"
  | "GetObject"
  | "HeadObject"
  | "DeleteObject"
  | "CopyObject"
  | "ListObjectsV2"
  | "ListObjectVersions"
  | "DeleteObjects"
  | "GetBucketPolicy"
  | "Unknown";

export interface StandinRequest {
  op: StandinOp;
  method: string;
  bucket: string | null;
  /** The decoded key, as the bucket stores it. */
  key: string | null;
  presigned: boolean;
  /** `X-Amz-Expires` of a presigned URL, else null. */
  expires: number | null;
  /** The headers the signature covered, `host` included. */
  signedHeaders: string[];
  status: number;
  /** The S3 error code the stand-in answered with, when it refused. */
  code: string | null;
  /** `x-amz-copy-source` of a CopyObject, decoded. */
  copySource: string | null;
}

export interface StandinFailure {
  op?: StandinOp;
  bucket?: string;
  /** Matches when the decoded key contains this text. */
  keyIncludes?: string;
  status: number;
  code?: string;
  /** How many matching requests answer the error before it clears. Default 1. */
  times?: number;
  /**
   * Runs when the failure fires, before the error is answered: what a CONCURRENT writer did while this
   * request was in flight (for example, the object it refuses to overwrite was written by the other).
   */
  beforeAnswer?: () => void | Promise<void>;
}

export interface ComputeS3Standin {
  url: string;
  accessKeyId: string;
  secretAccessKey: string;
  log: StandinRequest[];
  /** The stand-in's clock, for the expiry of a presigned URL. A test moves it, not the system's. */
  clock: { now: () => number };
  /** Make the next `times` matching requests answer an error. */
  failWith(failure: StandinFailure): void;
  clearFailures(): void;
  /** Every version and delete marker the server holds for a versioned bucket under `prefix`, newest first per key. */
  versionsOf(bucket: string, prefix: string): StandinVersion[];
  /** Forget the versions and checksums of every bucket (a test's buckets are emptied between cases). */
  resetVersions(): void;
  /** The bucket policy `GET /?policy` answers (null: none set). */
  setBucketPolicy(bucket: string, policy: unknown): void;
  stop(): void;
}

/** One version of a key of a versioned bucket, as `ListObjectVersions` names it. */
export interface StandinVersion {
  key: string;
  versionId: string;
  deleteMarker: boolean;
  isLatest: boolean;
  size: number;
}

export interface StandinOptions {
  /** Bucket name to the real (Miniflare) R2 bucket it serves. */
  buckets: Record<string, R2Bucket>;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** The port to listen on (default 0, an ephemeral one). The server always listens on loopback only. */
  port?: number;
  /** The buckets that keep object versions, as the public bucket `nemar` does (ADR 0012). */
  versioned?: string[];
  /**
   * Answer 421 `host_not_allowed` to any request whose `Host` is not `127.0.0.1:<port>` or
   * `localhost:<port>` (a browser rebound to this address by DNS sends its own name). Off by default:
   * the signature already covers the host of a presigned URL, and the suites address `127.0.0.1`.
   */
  hostGuard?: boolean;
}

/**
 * Whether a `Host` header names this loopback server: exactly `127.0.0.1:<port>` or `localhost:<port>`
 * (case-insensitive name, no other name, no IP literal but the loopback one, no other port, no missing
 * header). A client on another machine reaching the port through `ssh -R` sends the name and port it
 * dialed; the stack's tunnel uses the same port number on both ends, so that is one of these two.
 */
export function loopbackHostAllowed(host: string | null, port: number): boolean {
  if (host === null) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

export const HOST_REFUSAL_STATUS = 421;
export const HOST_REFUSAL_BODY = '{"error":"host_not_allowed"}';

const xml = (body: string, status: number, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "Content-Type": "application/xml", ...extra } });

const errorXml = (code: string, message: string, status: number) =>
  xml(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`,
    status,
  );

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function sha256Base64(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64");
}

/** `20261104T080000Z` as a time. */
function parseAmzDate(date: string | null): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date ?? "");
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

interface Authentication {
  ok: boolean;
  presigned: boolean;
  expires: number | null;
  signedHeaders: string[];
  status?: number;
  code?: string;
  message?: string;
}

export function startComputeS3Standin(options: StandinOptions): ComputeS3Standin {
  const accessKeyId = options.accessKeyId ?? "STANDINKEYID";
  const secretAccessKey = options.secretAccessKey ?? "standin-secret-access-key";
  const log: StandinRequest[] = [];
  const clock = { now: () => Date.now() };
  const versioned = new Set(options.versioned ?? []);
  /** A key's versions, newest first; the bytes of a noncurrent version are kept here, the current one in the bucket. */
  interface Held {
    versionId: string;
    deleteMarker: boolean;
    bytes: Uint8Array | null;
    checksum: string | null;
  }
  const history = new Map<string, Held[]>();
  /** The checksum the current object of a key was uploaded with, for a bucket that is not versioned. */
  const checksums = new Map<string, string | null>();
  const policies = new Map<string, string>();
  let nextVersion = 0;
  const slot = (bucket: string, key: string) => `${bucket}\u0000${key}`;
  const newVersionId = () => `v${String(++nextVersion).padStart(8, "0")}`;

  /** The versions of a key, the bucket's current object as version `null` when no PUT came through here. */
  async function heldOf(bucketName: string, bucket: R2Bucket, key: string): Promise<Held[]> {
    const known = history.get(slot(bucketName, key));
    if (known !== undefined) return known;
    const head = await bucket.head(key);
    const held: Held[] =
      head === null
        ? []
        : [{ versionId: "null", deleteMarker: false, bytes: null, checksum: null }];
    history.set(slot(bucketName, key), held);
    return held;
  }

  /** Make the bucket hold the newest version of a key: its body, or nothing when it is a marker or there is none. */
  async function syncCurrent(bucket: R2Bucket, key: string, held: Held[]): Promise<void> {
    const top = held[0];
    if (top === undefined || top.deleteMarker) {
      await bucket.delete(key);
      return;
    }
    if (top.bytes !== null) {
      await bucket.put(key, top.bytes);
      top.bytes = null;
    }
  }

  /** Keep the current body of a key as a noncurrent version before it is replaced. */
  async function keepCurrent(bucket: R2Bucket, key: string, held: Held[]): Promise<void> {
    const top = held[0];
    if (top === undefined || top.deleteMarker || top.bytes !== null) return;
    const object = await readObject(bucket, key);
    top.bytes = object === null ? new Uint8Array(0) : object.bytes;
  }

  function checksumOf(bucketName: string, key: string): string | null {
    if (versioned.has(bucketName)) {
      const top = history.get(slot(bucketName, key))?.[0];
      return top !== undefined && !top.deleteMarker ? top.checksum : null;
    }
    return checksums.get(slot(bucketName, key)) ?? null;
  }

  async function listVersions(
    bucketName: string,
    bucket: R2Bucket,
    prefix: string,
  ): Promise<StandinVersion[]> {
    const keys = new Set<string>();
    let cursor: string | undefined;
    do {
      const listed = await bucket.list({ prefix, cursor });
      for (const o of listed.objects) keys.add(o.key);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    for (const k of history.keys()) {
      const [b, key] = k.split("\u0000") as [string, string];
      if (b === bucketName && key.startsWith(prefix)) keys.add(key);
    }
    const out: StandinVersion[] = [];
    for (const key of [...keys].sort()) {
      const held = await heldOf(bucketName, bucket, key);
      for (const [i, v] of held.entries()) {
        let size = 0;
        if (!v.deleteMarker) {
          size = v.bytes !== null ? v.bytes.length : ((await bucket.head(key))?.size ?? 0);
        }
        out.push({
          key,
          versionId: v.versionId,
          deleteMarker: v.deleteMarker,
          isLatest: i === 0,
          size,
        });
      }
    }
    return out;
  }
  let failures: Array<StandinFailure & { left: number }> = [];

  async function authenticate(req: Request): Promise<Authentication> {
    const url = new URL(req.url);
    const presigned = url.searchParams.has("X-Amz-Signature");
    const base = { presigned, expires: null as number | null, signedHeaders: [] as string[] };
    const denied = (code: string, message: string, status = 403): Authentication => ({
      ...base,
      ok: false,
      status,
      code,
      message,
    });

    if (presigned) {
      const q = url.searchParams;
      const expires = Number(q.get("X-Amz-Expires"));
      base.expires = Number.isFinite(expires) ? expires : null;
      if (q.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256") {
        return denied("AuthorizationQueryParametersError", "unsupported algorithm", 400);
      }
      if (!Number.isInteger(expires) || expires < 1 || expires > STANDIN_MAX_EXPIRES) {
        return denied(
          "AuthorizationQueryParametersError",
          "X-Amz-Expires must be between 1 and 604800 seconds",
          400,
        );
      }
      const credential = q.get("X-Amz-Credential") ?? "";
      const [key, date, region, service, terminator] = credential.split("/");
      if (
        key !== accessKeyId ||
        region !== STANDIN_REGION ||
        service !== "s3" ||
        terminator !== "aws4_request"
      ) {
        return denied("InvalidAccessKeyId", "the credential is not one this server knows");
      }
      const signedAt = parseAmzDate(q.get("X-Amz-Date"));
      if (signedAt === null || (q.get("X-Amz-Date") ?? "").slice(0, 8) !== date) {
        return denied("AuthorizationQueryParametersError", "bad X-Amz-Date", 400);
      }
      if (clock.now() > signedAt + expires * 1000)
        return denied("AccessDenied", "Request has expired");
      if (clock.now() < signedAt - 15 * 60 * 1000) {
        return denied("RequestTimeTooSkewed", "the request is dated in the future");
      }
      const signature = q.get("X-Amz-Signature");
      const names = (q.get("X-Amz-SignedHeaders") ?? "").split(";").filter(Boolean);
      base.signedHeaders = names;
      const headers = new Headers();
      for (const name of names) if (name !== "host") headers.set(name, req.headers.get(name) ?? "");
      const unsigned = new URL(req.url);
      unsigned.searchParams.delete("X-Amz-Signature");
      const signer = new AwsV4Signer({
        method: req.method,
        url: unsigned.toString(),
        headers,
        accessKeyId,
        secretAccessKey,
        service: "s3",
        region: STANDIN_REGION,
        signQuery: true,
        // `content-length` is signed only when the signer is told to sign every header (phase D3, #2024:
        // a presigned PUT binds the archive's declared length); the request's own value is what is judged.
        allHeaders: names.includes("content-length"),
        datetime: q.get("X-Amz-Date") as string,
      });
      const signed = await signer.sign();
      if ((signed.url as URL).searchParams.get("X-Amz-Signature") !== signature) {
        return denied("SignatureDoesNotMatch", "the signature does not match");
      }
      return { ...base, ok: true };
    }

    const authorization = req.headers.get("authorization");
    if (!authorization) return denied("AccessDenied", "the request is not signed");
    const m =
      /^AWS4-HMAC-SHA256 Credential=([^,\s]+), SignedHeaders=([^,\s]+), Signature=([0-9a-f]{64})$/.exec(
        authorization,
      );
    if (!m) return denied("AuthorizationHeaderMalformed", "malformed Authorization header", 400);
    const [, credential, signedHeaders, signature] = m;
    const [key, , region, service, terminator] = (credential as string).split("/");
    if (
      key !== accessKeyId ||
      region !== STANDIN_REGION ||
      service !== "s3" ||
      terminator !== "aws4_request"
    ) {
      return denied("InvalidAccessKeyId", "the credential is not one this server knows");
    }
    const names = (signedHeaders as string).split(";").filter(Boolean);
    base.signedHeaders = names;
    const headers = new Headers();
    for (const name of names) if (name !== "host") headers.set(name, req.headers.get(name) ?? "");
    const signer = new AwsV4Signer({
      method: req.method,
      url: req.url,
      headers,
      accessKeyId,
      secretAccessKey,
      service: "s3",
      region: STANDIN_REGION,
      allHeaders: names.includes("content-length"),
      datetime: req.headers.get("x-amz-date") as string,
    });
    const header = (await signer.authHeader()) as string;
    if (!header.endsWith(`Signature=${signature}`)) {
      return denied("SignatureDoesNotMatch", "the signature does not match");
    }
    return { ...base, ok: true };
  }

  function takeFailure(
    op: StandinOp,
    bucket: string | null,
    key: string | null,
  ): StandinFailure | null {
    for (const f of failures) {
      if (f.left <= 0) continue;
      if (f.op !== undefined && f.op !== op) continue;
      if (f.bucket !== undefined && f.bucket !== bucket) continue;
      if (f.keyIncludes !== undefined && !(key ?? "").includes(f.keyIncludes)) continue;
      f.left -= 1;
      return f;
    }
    return null;
  }

  async function handle(req: Request, entry: StandinRequest): Promise<Response> {
    const url = new URL(req.url);
    const [, bucketName = "", ...rest] = url.pathname.split("/");
    let key: string | null = null;
    try {
      // `/<bucket>/` (a bucket-level request with a trailing slash) names no key, as on S3.
      if (rest.length > 0 && rest.join("/") !== "") key = decodeURIComponent(rest.join("/"));
    } catch {
      return errorXml("InvalidURI", "the key is not valid percent-encoding", 400);
    }
    entry.bucket = bucketName || null;
    entry.key = key === "" ? null : key;

    const isList =
      req.method === "GET" && key === null && url.searchParams.get("list-type") === "2";
    const isVersionList = req.method === "GET" && key === null && url.searchParams.has("versions");
    const isMultiDelete = req.method === "POST" && key === null && url.searchParams.has("delete");
    const isPolicy = req.method === "GET" && key === null && url.searchParams.has("policy");
    const copySourceHeader = req.headers.get("x-amz-copy-source");
    entry.op = isList
      ? "ListObjectsV2"
      : isVersionList
        ? "ListObjectVersions"
        : isMultiDelete
          ? "DeleteObjects"
          : isPolicy
            ? "GetBucketPolicy"
            : req.method === "PUT" && copySourceHeader !== null
              ? "CopyObject"
              : req.method === "PUT"
                ? "PutObject"
                : req.method === "GET"
                  ? "GetObject"
                  : req.method === "HEAD"
                    ? "HeadObject"
                    : req.method === "DELETE"
                      ? "DeleteObject"
                      : "Unknown";
    if (copySourceHeader !== null) {
      try {
        entry.copySource = decodeURIComponent(copySourceHeader);
      } catch {
        entry.copySource = copySourceHeader;
      }
    }

    const injected = takeFailure(entry.op, entry.bucket, entry.key);
    if (injected) {
      await injected.beforeAnswer?.();
      entry.code = injected.code ?? "InternalError";
      return errorXml(entry.code, "an injected failure", injected.status);
    }

    const auth = await authenticate(req);
    entry.presigned = auth.presigned;
    entry.expires = auth.expires;
    entry.signedHeaders = auth.signedHeaders;
    if (!auth.ok) {
      entry.code = auth.code ?? "AccessDenied";
      return errorXml(entry.code, auth.message ?? "denied", auth.status ?? 403);
    }

    const bucket = options.buckets[bucketName];
    if (!bucket) {
      entry.code = "NoSuchBucket";
      return errorXml("NoSuchBucket", "no such bucket", 404);
    }

    if (isList) {
      const prefix = url.searchParams.get("prefix") ?? "";
      const max = Math.min(Number(url.searchParams.get("max-keys") ?? 1000) || 1000, 1000);
      const token = url.searchParams.get("continuation-token") ?? undefined;
      const listed = await bucket.list({ prefix, limit: max, cursor: token });
      const contents = listed.objects
        .map(
          (o) =>
            `<Contents><Key>${escapeXml(o.key)}</Key><Size>${o.size}</Size><ETag>"${o.etag}"</ETag></Contents>`,
        )
        .join("");
      return xml(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(bucketName)}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${listed.objects.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${listed.truncated}</IsTruncated>${
          listed.truncated
            ? `<NextContinuationToken>${escapeXml(listed.cursor)}</NextContinuationToken>`
            : ""
        }${contents}</ListBucketResult>`,
        200,
      );
    }
    if (isPolicy) {
      const policy = policies.get(bucketName);
      if (policy === undefined) {
        entry.code = "NoSuchBucketPolicy";
        return errorXml("NoSuchBucketPolicy", "the bucket has no policy", 404);
      }
      return new Response(policy, { status: 200, headers: { "Content-Type": "application/json" } });
    }

    if (isVersionList) {
      const prefix = url.searchParams.get("prefix") ?? "";
      const max = Math.min(Number(url.searchParams.get("max-keys") ?? 1000) || 1000, 1000);
      const delimiter = url.searchParams.get("delimiter") ?? "";
      const marker = url.searchParams.get("key-marker") ?? "";
      // In key order, as S3 lists: a version or marker, or, with a delimiter, the folder that rolls up every key
      // with the delimiter after the prefix (counted once toward `max-keys`). A key marker skips every key up to it,
      // and every key of the folder it names.
      type Entry = { folder: string } | { version: StandinVersion };
      const entries: Entry[] = [];
      for (const v of await listVersions(bucketName, bucket, prefix)) {
        if (
          marker !== "" &&
          (v.key <= marker ||
            (delimiter !== "" && marker.endsWith(delimiter) && v.key.startsWith(marker)))
        )
          continue;
        const at = delimiter === "" ? -1 : v.key.indexOf(delimiter, prefix.length);
        if (at < 0) {
          entries.push({ version: v });
          continue;
        }
        const folder = v.key.slice(0, at + delimiter.length);
        const last = entries[entries.length - 1];
        if (last === undefined || !("folder" in last) || last.folder !== folder)
          entries.push({ folder });
      }
      const page = entries.slice(0, max);
      const truncated = entries.length > max;
      const tail = page[page.length - 1];
      const nextKeyMarker =
        !truncated || tail === undefined ? "" : "folder" in tail ? tail.folder : tail.version.key;
      const body = page
        .filter((e): e is { version: StandinVersion } => "version" in e)
        .map(({ version: v }) =>
          v.deleteMarker
            ? `<DeleteMarker><Key>${escapeXml(v.key)}</Key><VersionId>${v.versionId}</VersionId><IsLatest>${v.isLatest}</IsLatest></DeleteMarker>`
            : `<Version><Key>${escapeXml(v.key)}</Key><VersionId>${v.versionId}</VersionId><IsLatest>${v.isLatest}</IsLatest><Size>${v.size}</Size></Version>`,
        )
        .join("");
      const folders = page
        .filter((e): e is { folder: string } => "folder" in e)
        .map((e) => `<CommonPrefixes><Prefix>${escapeXml(e.folder)}</Prefix></CommonPrefixes>`)
        .join("");
      return xml(
        `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><Name>${escapeXml(bucketName)}</Name><Prefix>${escapeXml(prefix)}</Prefix><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${
          nextKeyMarker === "" ? "" : `<NextKeyMarker>${escapeXml(nextKeyMarker)}</NextKeyMarker>`
        }${body}${folders}</ListVersionsResult>`,
        200,
      );
    }

    if (isMultiDelete) {
      const text = await req.text();
      const xmlText = (v: string) =>
        v
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, "&");
      const results: string[] = [];
      for (const m of text.matchAll(/<Object>([\s\S]*?)<\/Object>/g)) {
        const objectKey = xmlText(/<Key>([^<]*)<\/Key>/.exec(m[1] as string)?.[1] ?? "");
        const versionId = /<VersionId>([^<]*)<\/VersionId>/.exec(m[1] as string)?.[1];
        if (versionId !== undefined && versioned.has(bucketName)) {
          const held = await heldOf(bucketName, bucket, objectKey);
          const at = held.findIndex((v) => v.versionId === versionId);
          if (at === 0) await keepCurrent(bucket, objectKey, held);
          if (at >= 0) held.splice(at, 1);
          await syncCurrent(bucket, objectKey, held);
          results.push(
            `<Deleted><Key>${escapeXml(objectKey)}</Key><VersionId>${versionId}</VersionId></Deleted>`,
          );
        } else if (versioned.has(bucketName)) {
          const held = await heldOf(bucketName, bucket, objectKey);
          await keepCurrent(bucket, objectKey, held);
          held.unshift({
            versionId: newVersionId(),
            deleteMarker: true,
            bytes: null,
            checksum: null,
          });
          await syncCurrent(bucket, objectKey, held);
          results.push(`<Deleted><Key>${escapeXml(objectKey)}</Key></Deleted>`);
        } else {
          await bucket.delete(objectKey);
          checksums.delete(slot(bucketName, objectKey));
          results.push(`<Deleted><Key>${escapeXml(objectKey)}</Key></Deleted>`);
        }
      }
      return xml(
        `<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${results.join("")}</DeleteResult>`,
        200,
      );
    }

    if (key === null) {
      entry.code = "InvalidRequest";
      return errorXml("InvalidRequest", "this server serves objects and listings", 400);
    }

    if (entry.op === "CopyObject") {
      const source = /^\/?([^/]+)\/(.+)$/.exec(entry.copySource ?? "");
      const from = source ? options.buckets[source[1] as string] : undefined;
      const object = from && source ? await readObject(from, source[2] as string) : null;
      if (!object) {
        entry.code = "NoSuchKey";
        return errorXml("NoSuchKey", "the copy source does not exist", 404);
      }
      const bytes = object.bytes;
      // The Workers overload inferred under Bun includes null even for this unconditional put.
      const put = (await bucket.put(key, bytes)) as R2Object;
      return xml(
        `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><LastModified>${new Date(clock.now()).toISOString()}</LastModified><ETag>"${put.etag}"</ETag></CopyObjectResult>`,
        200,
      );
    }

    if (entry.op === "PutObject") {
      const body = new Uint8Array(await req.arrayBuffer());
      const checksum = req.headers.get("x-amz-checksum-sha256");
      if (checksum !== null && checksum !== sha256Base64(body)) {
        entry.code = "BadDigest";
        return errorXml("BadDigest", "the x-amz-checksum-sha256 does not match the body", 400);
      }
      if (req.headers.get("if-none-match") === "*" && (await bucket.head(key)) !== null) {
        entry.code = "PreconditionFailed";
        return errorXml("PreconditionFailed", "the key exists", 412);
      }
      if (versioned.has(bucketName)) {
        const held = await heldOf(bucketName, bucket, key);
        await keepCurrent(bucket, key, held);
        held.unshift({ versionId: newVersionId(), deleteMarker: false, bytes: null, checksum });
      } else {
        checksums.set(slot(bucketName, key), checksum);
      }
      // Kept and served as S3 does, signed or not.
      const contentEncoding = req.headers.get("content-encoding") ?? undefined;
      // The Workers overload inferred under Bun includes null even for this unconditional put.
      const put = (await bucket.put(key, body, {
        httpMetadata: { contentEncoding },
      })) as R2Object;
      return new Response(null, { status: 200, headers: { ETag: `"${put.etag}"` } });
    }

    if (entry.op === "HeadObject") {
      const head = await bucket.head(key);
      if (!head) {
        entry.code = "NoSuchKey";
        return new Response(null, { status: 404 });
      }
      const headers: Record<string, string> = {
        "Content-Length": String(head.size),
        ETag: `"${head.etag}"`,
      };
      const encoding = head.httpMetadata?.contentEncoding;
      if (encoding !== undefined) headers["Content-Encoding"] = encoding;
      // Checksum mode: the digest S3 verified at upload, only when the object was uploaded with one.
      const checksum = checksumOf(bucketName, key);
      if (req.headers.get("x-amz-checksum-mode") === "ENABLED" && checksum !== null) {
        headers["x-amz-checksum-sha256"] = checksum;
      }
      return new Response(null, { status: 200, headers });
    }

    if (entry.op === "GetObject") {
      const object = await readObject(bucket, key, true);
      if (!object) {
        entry.code = "NoSuchKey";
        return errorXml("NoSuchKey", "no such key", 404);
      }
      const bytes = object.bytes;
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Length": String(bytes.length),
          ETag: `"${object.etag}"`,
          "Content-Type": "application/octet-stream",
        },
      });
    }

    if (entry.op === "DeleteObject") {
      if (versioned.has(bucketName)) {
        const held = await heldOf(bucketName, bucket, key);
        await keepCurrent(bucket, key, held);
        held.unshift({
          versionId: newVersionId(),
          deleteMarker: true,
          bytes: null,
          checksum: null,
        });
        await syncCurrent(bucket, key, held);
        return new Response(null, { status: 204 });
      }
      await bucket.delete(key);
      checksums.delete(slot(bucketName, key));
      return new Response(null, { status: 204 });
    }

    entry.code = "MethodNotAllowed";
    return errorXml("MethodNotAllowed", "not served", 405);
  }

  const server = Bun.serve({
    port: options.port ?? 0,
    // Loopback only: without it Bun listens on every interface, and the long-running local stack's ssh
    // tunnel (card DM-08) would expose a bucket to the whole network.
    hostname: "127.0.0.1",
    async fetch(req) {
      if (
        options.hostGuard === true &&
        !loopbackHostAllowed(req.headers.get("host"), server.port as number)
      ) {
        return new Response(HOST_REFUSAL_BODY, {
          status: HOST_REFUSAL_STATUS,
          headers: { "Content-Type": "application/json" },
        });
      }
      const entry: StandinRequest = {
        op: "Unknown",
        method: req.method,
        bucket: null,
        key: null,
        presigned: false,
        expires: null,
        signedHeaders: [],
        status: 0,
        code: null,
        copySource: null,
      };
      log.push(entry);
      try {
        const response = await handle(req, entry);
        entry.status = response.status;
        return response;
      } catch (err) {
        // Not a refusal a test asked for (`failWith` answers above): say what it was.
        console.error(
          `[compute-s3-standin] internal_error op=${entry.op} bucket=${entry.bucket ?? "none"} error=${errorLine(err)}`,
        );
        entry.status = 500;
        entry.code = "InternalError";
        return errorXml("InternalError", err instanceof Error ? err.message : "error", 500);
      }
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    accessKeyId,
    secretAccessKey,
    log,
    clock,
    failWith(failure) {
      failures.push({ ...failure, left: failure.times ?? 1 });
    },
    clearFailures() {
      failures = [];
    },
    versionsOf(bucket, prefix) {
      const out: StandinVersion[] = [];
      for (const [k, held] of [...history.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const [b, key] = k.split("\u0000") as [string, string];
        if (b !== bucket || !key.startsWith(prefix)) continue;
        held.forEach((v, i) =>
          out.push({
            key,
            versionId: v.versionId,
            deleteMarker: v.deleteMarker,
            isLatest: i === 0,
            size: v.bytes?.length ?? 0,
          }),
        );
      }
      return out;
    },
    resetVersions() {
      history.clear();
      checksums.clear();
      policies.clear();
    },
    setBucketPolicy(bucket, policy) {
      if (policy === null) policies.delete(bucket);
      else policies.set(bucket, JSON.stringify(policy));
    },
    stop() {
      server.stop(true);
    },
  };
}
