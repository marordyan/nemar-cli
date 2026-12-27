/**
 * Fetch ONE object of a Zarr serving copy to its final path, or leave nothing behind.
 *
 * The bytes are streamed to `.nemar/tmp/<random>` with their MD5 computed as they arrive and
 * `Content-Length` enforced; only a file that passes is renamed into place (read-only, a new
 * inode), and every temporary file this call made is deleted on ANY failure. Verification, in
 * order: `md5-producer` when the array's `zarr.json` carries a digest for the key; else
 * `md5-etag` when the ETag is a plain 32-hex MD5 (no `-N` multipart suffix); else `size` (the
 * `Content-Length` check alone). `verify: false` (`--no-verify`) skips the MD5 comparison and
 * records `size`.
 *
 * Failures are values, and say nothing of the URL, which is not a secret here but is long:
 *  - `inconsistent`: the dataset was re-converted while this ran (a 403 with a changed
 *    `index.json`, a chunk newer than the index, a producer digest that does not match);
 *  - `failed`: `infrastructure` follows ADR 0005 (only a clean 404 is evidence of absence);
 *    `outOfSpace` is a full disk or quota, which stops the whole run.
 */

import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import type { StoreObjectRecord } from "../../../shared/contract/zarr-download.js";
import { isInfrastructureFailure, isRetryableStatus } from "../file-download.js";
import {
  FsSafeError,
  newTmpPath,
  prepareDestination,
  removeWithRetry,
  renameIntoPlace,
} from "./fs-safe.js";

/** The public fetcher, with the method and abort signal this downloader uses. */
export type DownloadFetcher = (
  url: string,
  init?: { headers?: Record<string, string>; method?: string; signal?: AbortSignal },
) => Promise<Response>;

/** Retries of a 403 while `index.json` is unchanged, before the run fails. */
export const FORBIDDEN_RETRIES = 3;
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 250;
const DEFAULT_CONNECT_MS = 30_000;
const DEFAULT_STALL_MS = 60_000;

const EMPTY_MD5 = "d41d8cd98f00b204e9800998ecf8427e";

export type IndexCheck = "unchanged" | "changed" | "unknown";

export interface FetchObjectArgs {
  fetch: DownloadFetcher;
  url: string;
  versionDir: string;
  /** Final path under the version directory. */
  destKey: string;
  /** The key the record carries: store-relative. */
  recordKey: string;
  /** The array's published digest for this chunk, when it carries one. */
  producerDigest?: string;
  /** `false` for `--no-verify`: the MD5 is not compared, the size still is. */
  verify: boolean;
  /** A `zarr.json` (or other metadata document): exempt from the newer-than-index rule. */
  isMetadata: boolean;
  /** Epoch ms of the `Last-Modified` of the `index.json` that describes this object. */
  indexLastModifiedMs?: number;
  /** A conditional GET of `index.json`: has the dataset been re-converted? */
  recheckIndex: () => Promise<IndexCheck>;
  platform: NodeJS.Platform;
  /** Asked once, after a 403 whose `index.json` re-check says unchanged (never when it changed
   *  or could not be checked): true accepts the key as a chunk the converter never wrote (see
   *  `absent.ts`, a compatibility heuristic), and nothing is retried or written. */
  acceptAbsent?: () => Promise<boolean>;
  /** Called with what arrived, before the rename; `keep` discards it and leaves the final
   *  path as it is (a `zarr.json` identical to the one on disk). */
  beforeInstall?: (info: ArrivedObject) => Promise<"install" | "keep">;
  /** Stops the transfer (the run is over); the result is a failed, retry-free one. */
  signal?: AbortSignal;
  attempts?: number;
  backoffMs?: number;
  connectMs?: number;
  stallMs?: number;
}

export interface ArrivedObject {
  size: number;
  md5: string;
  etag: string | null;
}

export type FetchObjectResult =
  | { status: "ok"; record: StoreObjectRecord; installed: boolean; absentFill?: true }
  | { status: "inconsistent"; reason: string }
  | {
      status: "failed";
      reason: string;
      infrastructure: boolean;
      outOfSpace: boolean;
      httpStatus: number | null;
    };

const SPACE_CODES = new Set(["ENOSPC", "EDQUOT", "EFBIG"]);
const codeOf = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;

/** `ETag` header without quotes or a weak marker, or null. */
export function cleanEtag(header: string | null): string | null {
  if (header === null) return null;
  const value = header
    .trim()
    .replace(/^W\//, "")
    .replace(/^"(.*)"$/, "$1");
  return value === "" ? null : value;
}

/** True for an ETag that is the object's MD5: 32 hex digits, no multipart `-N` suffix. */
export function isPlainMd5Etag(etag: string | null): boolean {
  return etag !== null && /^[0-9a-f]{32}$/i.test(etag);
}

/** A producer digest as a 32-hex MD5 (`md5:<hex>` or bare), or null when it is some other form. */
export function producerMd5(digest: string | undefined): string | null {
  if (digest === undefined) return null;
  const hex = digest.replace(/^md5:/i, "");
  return /^[0-9a-f]{32}$/i.test(hex) ? hex.toLowerCase() : null;
}

export interface HeadResult {
  status: number | null;
  size: number | null;
  etag: string | null;
  lastModified: string | null;
}

/** HEAD one object. Never throws; `status` is null for a transport failure. */
export async function headObject(
  fetch: DownloadFetcher,
  url: string,
  signal?: AbortSignal,
): Promise<HeadResult> {
  try {
    const response = await fetch(url, {
      method: "HEAD",
      headers: { "Accept-Encoding": "identity" },
      ...(signal ? { signal } : {}),
    });
    await response.body?.cancel().catch(() => undefined);
    const length = response.headers.get("content-length");
    return {
      status: response.status,
      size: length !== null && /^\d+$/.test(length) ? Number(length) : null,
      etag: cleanEtag(response.headers.get("etag")),
      lastModified: response.headers.get("last-modified"),
    };
  } catch {
    return { status: null, size: null, etag: null, lastModified: null };
  }
}

const failed = (
  reason: string,
  extra: Partial<Extract<FetchObjectResult, { status: "failed" }>> = {},
): FetchObjectResult => ({
  status: "failed",
  reason,
  infrastructure: true,
  outOfSpace: false,
  httpStatus: null,
  ...extra,
});

/** Fetch one object to `destKey` under `versionDir`. */
export async function fetchObject(args: FetchObjectArgs): Promise<FetchObjectResult> {
  const attempts = Math.max(1, args.attempts ?? DEFAULT_ATTEMPTS);
  const backoff = (n: number): Promise<void> =>
    Bun.sleep((args.backoffMs ?? DEFAULT_BACKOFF_MS) * 2 ** (n - 1));
  let dest: string;
  try {
    dest = prepareDestination(args.versionDir, args.destKey, args.platform);
  } catch (err) {
    // The disk or the name is the problem, not the network or the object: not infrastructure.
    return failed(`${args.recordKey}: ${(err as FsSafeError).message}`, { infrastructure: false });
  }

  let failures = 0;
  let forbidden = 0;
  for (;;) {
    if (args.signal?.aborted) return failed(`${args.recordKey}: stopped`);
    const outcome = await oneAttempt(args, dest);
    if (outcome.kind === "done") return outcome.result;
    if (outcome.kind === "forbidden") {
      // A 403 is not one of the attempts: S3 says it for an absent key and for a forbidden one,
      // so the first question is whether the dataset was re-converted under this run.
      const check = await args.recheckIndex();
      if (check === "changed") {
        return {
          status: "inconsistent",
          reason: `${args.recordKey}: refused (403) and index.json has changed: the dataset was re-converted during the download`,
        };
      }
      if (check === "unknown") {
        return failed(`${args.recordKey}: HTTP 403 and index.json could not be re-checked`, {
          httpStatus: 403,
        });
      }
      if (args.acceptAbsent && (await args.acceptAbsent())) {
        return {
          status: "ok",
          installed: false,
          absentFill: true,
          record: {
            key: args.recordKey,
            size: 0,
            digest: EMPTY_MD5,
            algorithm: "absent-fill",
            mtime: new Date().toISOString(),
          },
        };
      }
      if (forbidden >= FORBIDDEN_RETRIES) {
        return failed(
          `${args.recordKey}: HTTP 403 after ${FORBIDDEN_RETRIES} retries, with index.json unchanged`,
          { httpStatus: 403 },
        );
      }
      forbidden++;
      await backoff(forbidden);
      continue;
    }
    failures++;
    if (!outcome.retry || failures >= attempts) return outcome.result;
    await backoff(failures);
  }
}

type AttemptOutcome =
  | { kind: "done"; result: FetchObjectResult }
  | { kind: "forbidden" }
  | { kind: "failed"; result: FetchObjectResult; retry: boolean };

async function oneAttempt(args: FetchObjectArgs, dest: string): Promise<AttemptOutcome> {
  const name = args.recordKey;
  const controller = new AbortController();
  const onRunStop = () => controller.abort();
  args.signal?.addEventListener("abort", onRunStop);
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => controller.abort(),
    args.connectMs ?? DEFAULT_CONNECT_MS,
  );
  const stall = args.stallMs ?? DEFAULT_STALL_MS;
  const stopped = (): boolean => args.signal?.aborted === true;
  let tmp: string | null = null;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  const retryFailure = (reason: string, retry = true, httpStatus: number | null = null) =>
    ({
      kind: "failed",
      retry,
      result: failed(reason, {
        httpStatus,
        infrastructure: httpStatus === null ? true : isInfrastructureFailure(httpStatus),
      }),
    }) satisfies AttemptOutcome;

  try {
    let response: Response;
    try {
      response = await args.fetch(args.url, {
        headers: { "Accept-Encoding": "identity" },
        signal: controller.signal,
      });
    } catch (err) {
      if (stopped()) return retryFailure(`${name}: stopped`, false);
      if (controller.signal.aborted)
        return retryFailure(`${name}: timed out waiting for a response`);
      // The error text of a failed fetch can carry the address; only the class is kept.
      void err;
      return retryFailure(`${name}: network error`);
    }
    clearTimeout(timer);
    timer = undefined;

    if (response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "forbidden" };
    }
    if (!response.ok || response.body === null) {
      await response.body?.cancel().catch(() => undefined);
      return retryFailure(
        `${name}: HTTP ${response.status}`,
        isRetryableStatus(response.status),
        response.status,
      );
    }
    const encoding = response.headers.get("content-encoding");
    if (encoding !== null && encoding.toLowerCase() !== "identity") {
      await response.body.cancel().catch(() => undefined);
      return retryFailure(`${name}: the server encoded the body (${encoding})`, false);
    }
    const lengthHeader = response.headers.get("content-length");
    if (lengthHeader === null || !/^\d+$/.test(lengthHeader)) {
      await response.body.cancel().catch(() => undefined);
      return retryFailure(`${name}: the response has no Content-Length`, false);
    }
    const declared = Number(lengthHeader);
    const etag = cleanEtag(response.headers.get("etag"));
    const lastModified = response.headers.get("last-modified");
    if (!args.isMetadata && args.indexLastModifiedMs !== undefined && lastModified !== null) {
      const modifiedMs = Date.parse(lastModified);
      if (!Number.isNaN(modifiedMs) && modifiedMs > args.indexLastModifiedMs) {
        await response.body.cancel().catch(() => undefined);
        return {
          kind: "done",
          result: {
            status: "inconsistent",
            reason: `${name}: newer than the index that lists it: the dataset was re-converted during the download`,
          },
        };
      }
    }

    tmp = newTmpPath(args.versionDir);
    handle = await open(tmp, "wx");
    const hash = createHash("md5");
    const reader = response.body.getReader();
    let bytes = 0;
    for (;;) {
      timer = setTimeout(() => controller.abort(), stall);
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch {
        if (stopped()) return retryFailure(`${name}: stopped`, false);
        return retryFailure(
          controller.signal.aborted
            ? `${name}: the transfer stalled`
            : `${name}: the connection ended early`,
        );
      } finally {
        clearTimeout(timer);
        timer = undefined;
      }
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > declared) {
        await reader.cancel().catch(() => undefined);
        return retryFailure(`${name}: more bytes than Content-Length ${declared}`);
      }
      hash.update(chunk.value);
      let at = 0;
      while (at < chunk.value.length) {
        const { bytesWritten } = await handle.write(chunk.value, at, chunk.value.length - at);
        if (bytesWritten === 0) throw Object.assign(new Error("short write"), { code: "ENOSPC" });
        at += bytesWritten;
      }
    }
    await handle.close();
    handle = null;
    if (bytes !== declared) {
      return retryFailure(`${name}: expected ${declared} bytes, received ${bytes}`);
    }
    const md5 = hash.digest("hex");

    let algorithm: StoreObjectRecord["algorithm"] = "size";
    const producer = producerMd5(args.producerDigest);
    if (producer !== null) {
      if (args.verify) {
        if (producer !== md5) {
          // Decision 8: a published digest that does not match is an inconsistent store.
          return {
            kind: "failed",
            retry: true,
            result: {
              status: "inconsistent",
              reason: `${name}: does not match the digest its array publishes`,
            },
          };
        }
        algorithm = "md5-producer";
      }
    } else if (isPlainMd5Etag(etag) && args.verify) {
      if ((etag as string).toLowerCase() !== md5) {
        return retryFailure(`${name}: the bytes received do not match the ETag`);
      }
      algorithm = "md5-etag";
    }

    if (args.beforeInstall) {
      const decision = await args.beforeInstall({ size: bytes, md5, etag });
      if (decision === "keep") {
        await removeWithRetry(tmp, args.platform);
        tmp = null;
        // The file that stays is the one at the final path: its mtime is what resume compares.
        const kept = new Date((await stat(dest)).mtimeMs).toISOString();
        return {
          kind: "done",
          result: {
            status: "ok",
            installed: false,
            record: {
              key: args.recordKey,
              size: bytes,
              digest: md5,
              algorithm,
              mtime: kept,
              ...(etag ? { etag } : {}),
              ...(lastModified ? { last_modified: lastModified } : {}),
            },
          },
        };
      }
    }
    await renameIntoPlace(tmp, dest, args.platform);
    tmp = null;
    const mtime = new Date((await stat(dest)).mtimeMs).toISOString();
    return {
      kind: "done",
      result: {
        status: "ok",
        installed: true,
        record: {
          key: args.recordKey,
          size: bytes,
          digest: md5,
          algorithm,
          mtime,
          ...(etag ? { etag } : {}),
          ...(lastModified ? { last_modified: lastModified } : {}),
        },
      },
    };
  } catch (err) {
    const code = codeOf(err);
    if (code !== undefined && SPACE_CODES.has(code)) {
      return {
        kind: "done",
        result: failed(`${name}: no space left on the disk`, { outOfSpace: true }),
      };
    }
    if (err instanceof FsSafeError) return retryFailure(`${name}: ${err.message}`, false);
    return {
      kind: "done",
      result: failed(`${name}: the file could not be written (${code ?? "unknown error"})`),
    };
  } finally {
    clearTimeout(timer);
    args.signal?.removeEventListener("abort", onRunStop);
    await handle?.close().catch(() => undefined);
    if (tmp !== null) await removeWithRetry(tmp, args.platform).catch(() => undefined);
  }
}
