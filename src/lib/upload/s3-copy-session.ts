/**
 * Bounded-batch planning and STS lease metadata for uploads.
 *
 * The orchestration and retry decisions live in `copyAnnexedToRemote`, where
 * every retry can be checked against git-annex's actual location log. Keeping
 * that check at the caller prevents JSON record counts from being mistaken for
 * durable upload progress.
 */

import type { UploadCredentialsResponse } from "../api/data.js";
import { ApiError } from "../api/errors.js";
import { type S3Credentials, toS3Credentials } from "../git-annex/s3-remote.js";

/** Credentials plus the wall-clock instant (ms) they stop working. */
export interface CredentialLease {
  credentials: S3Credentials;
  expiresAtMs: number;
  /**
   * False when the response carried no readable expiration, so `expiresAtMs` is the fallback
   * and says nothing about the lease the Worker issued. Absent means stated.
   */
  stated?: boolean;
}

/** Refresh before the remaining lease cannot cover this margin and one batch. */
export const DEFAULT_REFRESH_MARGIN_MS = 20 * 60 * 1000;
/** Batch bounds keep a long upload resumable without changing git-annex's own job count. */
export const DEFAULT_BATCH_MAX_FILES = 200;
export const DEFAULT_BATCH_MAX_BYTES = 50 * 1024 ** 3;
/** Upper bound on credential renewals in one upload (~2 h each). */
export const DEFAULT_MAX_REFRESHES = 48;
/**
 * Tries of ONE credential renewal before the upload gives up. Renewal starts
 * `DEFAULT_REFRESH_MARGIN_MS` (20 min) plus the longest batch before expiry, so
 * the waits between tries (5, 10, 20, 40, then 60 s: about 4 min in all) fit
 * inside the lease that is still valid.
 */
export const RENEW_ATTEMPTS = 8;
/** First wait between renewal tries; it doubles each try, up to `RENEW_RETRY_MAX_DELAY_MS`. */
export const RENEW_RETRY_DELAY_MS = 5_000;
export const RENEW_RETRY_MAX_DELAY_MS = 60_000;

/**
 * Whether a failed renewal is worth trying again: no answer (statusCode 0), a
 * timeout (408), rate limiting (429) or a server error (5xx). One HTTP 500 from
 * `POST /datasets/:id/upload-credentials` used to end an upload of many hours.
 * Anything else (401, 403, 404, ...) is the server's real answer and is final.
 */
export function isTransientRenewError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const status = error.statusCode;
  return status === 0 || status === 408 || status === 429 || (status >= 500 && status < 600);
}

/**
 * The wait after renewal try `attempt` (1-based). `NEMAR_RENEW_RETRY_DELAY_MS`, a
 * whole number of milliseconds, can only SHORTEN the first wait (tests use 0); any
 * other value leaves the default.
 */
export function renewRetryDelayMs(attempt: number): number {
  const raw = process.env.NEMAR_RENEW_RETRY_DELAY_MS;
  let base = RENEW_RETRY_DELAY_MS;
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const ms = Number(raw);
    if (Number.isSafeInteger(ms) && ms <= RENEW_RETRY_DELAY_MS) base = ms;
  }
  return Math.min(base * 2 ** (attempt - 1), RENEW_RETRY_MAX_DELAY_MS);
}

/** Called before each wait between renewal tries: `attempt` is the try that just failed (1-based). */
export type RenewRetryHandler = (attempt: number, delayMs: number, error: unknown) => void;

/**
 * The one line a person sees while a renewal is being tried again, for example
 * "Credential renewal failed (HTTP 500); retry 2/7 in 10 s". `attempt` is the try that just
 * failed, so the retry it leads to is number `attempt` of the `RENEW_ATTEMPTS - 1` there are.
 */
export function renewRetryLine(attempt: number, delayMs: number, error: unknown): string {
  const status = error instanceof ApiError ? error.statusCode : undefined;
  const why = status === undefined ? "error" : status === 0 ? "no answer" : `HTTP ${status}`;
  const seconds = Math.round(delayMs / 1000);
  return `Credential renewal failed (${why}); retry ${attempt}/${RENEW_ATTEMPTS - 1} in ${seconds} s`;
}

/** Where a run copies to, as its first credentials named it. */
export interface CopyPlace {
  bucket: string;
  region: string;
  prefix: string;
}

/**
 * The server stores the dataset somewhere else than when this run began. Final for this run: a renewal
 * is told the same. The next run of any copying command takes the new place first, `upload` from the
 * server and `push` and `update` from origin's git-annex branch (`placeProblemAfterFetch`).
 */
export class StorageMovedError extends Error {
  constructor(from: CopyPlace, to: CopyPlace) {
    super(
      `the dataset's storage moved from s3://${from.bucket}/${from.prefix}/ to s3://${to.bucket}/${to.prefix}/ while this run was copying, so it stopped. Run the same command again: it takes the new place from NEMAR and copies there what is missing`,
    );
    this.name = "StorageMovedError";
  }
}

/**
 * A renewed lease for a copy to `place`, or a {@link StorageMovedError} when the new credentials are for
 * another one. The remote and the size check of a running copy point at `place`, so credentials for
 * somewhere else would fail every file, or send it where the server no longer looks.
 */
export function renewedLeaseFor(
  place: CopyPlace,
  fresh: UploadCredentialsResponse,
): CredentialLease {
  const { bucket, region, prefix } = fresh.s3;
  if (bucket !== place.bucket || region !== place.region || prefix !== place.prefix) {
    throw new StorageMovedError(place, fresh.s3);
  }
  return leaseFromResponse(toS3Credentials(fresh.credentials), fresh.credentials.expiration);
}

/** Stop after repeated expired-credential retries without a smaller pending set. */
export const MAX_FRUITLESS_REFRESHES = 2;
/** Conservative lease when the server omits an expiration timestamp. */
const FALLBACK_LEASE_MS = 55 * 60 * 1000;

/**
 * Lease from an upload-credentials response. A missing or unparseable
 * expiration falls back to 55 minutes, rather than trusting the 2 h maximum.
 */
export function leaseFromResponse(
  credentials: S3Credentials,
  expiration: string | undefined,
  nowMs = Date.now(),
): CredentialLease {
  const parsed = expiration ? Date.parse(expiration) : Number.NaN;
  const stated = Number.isFinite(parsed);
  return { credentials, expiresAtMs: stated ? parsed : nowMs + FALLBACK_LEASE_MS, stated };
}

/**
 * A length of time in hours and minutes, to the nearest minute ("2 h", "15 min", "1 h 30 min");
 * under a minute, in seconds ("45 s", "under 1 s"). Spoken from the lease itself, so a Worker that issues
 * another length is reported as it is.
 */
export function describeLeaseLength(ms: number): string {
  if (ms > 0 && ms < 1_000) return "under 1 s";
  if (ms < 59_500) return `${Math.max(0, Math.round(ms / 1000))} s`;
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** What a lease that had expired before it arrived means: the two clocks disagree. */
export const EXPIRED_ON_ARRIVAL =
  "by this computer's clock they had already expired when they arrived; check the system time";

/**
 * The line printed when upload or download credentials arrive, with the lease the response
 * carries ("Upload credentials received (expires in 2 h)"). A response with no readable expiration
 * says so rather than print the fallback lease as if the Worker had issued it, and one that has
 * already expired by this computer's clock says to check the clock rather than print "0 min".
 */
export function credentialsReceivedLine(
  noun: "Upload" | "Download",
  expiration: string | undefined,
  nowMs = Date.now(),
): string {
  const expiresAtMs = expiration ? Date.parse(expiration) : Number.NaN;
  if (!Number.isFinite(expiresAtMs)) return `${noun} credentials received (expiry not stated)`;
  if (expiresAtMs <= nowMs) return `${noun} credentials received, but ${EXPIRED_ON_ARRIVAL}`;
  return `${noun} credentials received (expires in ${describeLeaseLength(expiresAtMs - nowMs)})`;
}

/** Split paths in order, bounded by count and known total bytes. */
export function planCopyBatches(
  paths: string[],
  sizes: Map<string, number>,
  bounds: { maxFiles?: number; maxBytes?: number } = {},
): string[][] {
  const maxFiles = bounds.maxFiles ?? DEFAULT_BATCH_MAX_FILES;
  const maxBytes = bounds.maxBytes ?? DEFAULT_BATCH_MAX_BYTES;
  const batches: string[][] = [];
  let current: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const size = sizes.get(path);
    if (size === undefined) {
      // A legacy annexed path can be absent from today's data-file inventory.
      // Unknown is not zero: isolate it so it cannot share a lease batch with
      // another file whose transfer size is also unknown.
      if (current.length > 0) {
        batches.push(current);
        current = [];
        bytes = 0;
      }
      batches.push([path]);
      continue;
    }
    if (current.length > 0 && (current.length >= maxFiles || bytes + size > maxBytes)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(path);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** git-annex / S3 wording for credentials that stopped working mid-copy. */
export function isExpiredCredentialError(message: string | undefined): boolean {
  if (!message) return false;
  return /ExpiredToken|RequestExpired|token (has|is) expired|security token included in the request is (expired|invalid)|InvalidToken|InvalidAccessKeyId/i.test(
    message,
  );
}
