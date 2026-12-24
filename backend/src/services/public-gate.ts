/**
 * The data plane's visibility gate, cached for a public answer only, and purged when a dataset
 * stops being public (ADR 0173, #2975).
 *
 * Every data-plane request asks D1 whether its dataset is public. Parallel downloaders turned that one
 * statement per file into D1 overload (#2975), so a PUBLIC answer is kept in the Workers Cache API of
 * each data center, under one synthetic key per dataset on the data host, for
 * {@link PUBLIC_GATE_TTL_SECONDS}. Nothing else is cached: a private, missing or invalid answer reads
 * D1 on every request, exactly as before.
 *
 * The cached entry holds only what the gate answers: the dataset id, the word `public`, and where the
 * dataset is stored, which every object read needs. An entry without a location this code knows, such
 * as one written before the location was recorded, is a miss. A write that changes the location of a
 * public dataset has to purge the gate too; none exists yet. The
 * archive columns the dataset root shows are not in it: that route keeps its own uncached read, so an
 * archive write never needs a purge.
 *
 * Every write that takes a dataset away from public calls {@link purgePublicGate} after its D1 write.
 * The purge goes through Cloudflare's purge-by-URL API (global within seconds), is retried
 * {@link GATE_PURGE_ATTEMPTS} times, and a purge that still fails is returned as `failed`, logged with a
 * fixed word and written to the unsampled error record (`nemar_api_errors`, reason
 * `gate-purge-failed`), so it is never reported as success. The TTL is only the backstop for a purge
 * that was lost. `backend/test/public-gate-write-paths.test.ts` pins the list of those writes.
 *
 * `latest` is resolved through a second, short-lived entry ({@link LATEST_ALIAS_TTL_SECONDS}) on the
 * file path only, so a new publication is visible there within a minute; a pinned version reads no D1
 * at all and needs no entry.
 */

import {
  type StorageRoot,
  isStorageLocation,
  parseStorageLocation,
  storageRoot,
} from "../../../shared/storage-location.js";
import { recordFailure } from "../middleware/server-errors.js";
import type { Bindings } from "../types/bindings.js";
import { purgeCacheUrls } from "./cloudflare.js";
import { type ResolvedVersion, VERSION_TAG_RE, resolveVersion } from "./data-router.js";
import { isValidDatasetId } from "./datasetId.js";

/** How long a public gate answer is kept: 7 days (owner, 2026-12-10). Only the backstop for a lost purge. */
export const PUBLIC_GATE_TTL_SECONDS = 7 * 24 * 60 * 60;

/** How long a dataset's `latest` alias is kept on the file path: a new publication shows within a minute. */
export const LATEST_ALIAS_TTL_SECONDS = 60;

/** How many times one gate purge is tried before it is reported as failed. */
export const GATE_PURGE_ATTEMPTS = 3;

/** The wait before the second attempt; it doubles before each later one. */
export const GATE_PURGE_BACKOFF_MS = 250;

/** The one statement the gate runs on a miss. */
export const PUBLIC_GATE_SQL =
  "SELECT visibility, storage_location FROM datasets WHERE dataset_id = ?";

type GateCache = Pick<Cache, "match" | "put"> & Partial<Pick<Cache, "delete">>;

/**
 * The Workers Cache API where there is one. `bun test` has none unless a test installs one on
 * `globalThis.caches`, the seam the data-route and rate-limiter suites use.
 */
function gateCache(): GateCache | null {
  const storage = (globalThis as { caches?: { default?: GateCache } }).caches;
  return storage?.default ?? null;
}

/**
 * The data host's origin. Fixed from `DATA_HOSTNAME`, never from the request, so a request to
 * data.nemar.org and one to the api host's `/data` mount share one entry, and one URL purges it.
 * Null when `DATA_HOSTNAME` is unset: such a Worker caches nothing and reads D1 on every request,
 * rather than writing under, or purging, another environment's host.
 */
function gateOrigin(env: Pick<Bindings, "DATA_HOSTNAME">): string | null {
  const host = env.DATA_HOSTNAME?.trim().toLowerCase();
  return host ? `https://${host}` : null;
}

/**
 * The dataset's gate key, or null without `DATA_HOSTNAME`. `__nemar-internal` fails the data routes'
 * dataset-id check with a 404, so no request can be answered with the cached body; it is read only
 * through `cache.match`.
 */
export function publicGateKey(
  env: Pick<Bindings, "DATA_HOSTNAME">,
  datasetId: string,
): string | null {
  const origin = gateOrigin(env);
  return origin && `${origin}/__nemar-internal/public-gate/v1/${encodeURIComponent(datasetId)}`;
}

/** The dataset's `latest` alias key, on the same unserved path, or null without `DATA_HOSTNAME`. */
export function latestAliasKey(
  env: Pick<Bindings, "DATA_HOSTNAME">,
  datasetId: string,
): string | null {
  const origin = gateOrigin(env);
  return origin && `${origin}/__nemar-internal/latest-alias/v1/${encodeURIComponent(datasetId)}`;
}

/** What the gate answers for a public dataset: its id, and the root its storage keys are built on. */
export interface PublicGate {
  dataset_id: string;
  root: StorageRoot;
}

/** Hands work to `executionCtx.waitUntil`, so it can outlive the response. */
export type GateDefer = (work: Promise<unknown>) => void;

/**
 * How long the gate waits on the cache before it reads D1 instead (a `match`), or answers without
 * waiting for the write to finish (a `put` with no execution context to hand it to).
 */
export const GATE_CACHE_STALL_MS = 1000;

/** `work`, or `fallback` once {@link GATE_CACHE_STALL_MS} has passed; never rejects. */
function bounded<T>(work: Promise<T>, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), GATE_CACHE_STALL_MS);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

async function matchJson(cache: GateCache, key: string): Promise<Record<string, unknown> | null> {
  // An unreadable, failing or stalled entry is a miss: the gate falls through to D1, never toward
  // serving.
  return bounded(
    (async () => {
      const hit = await cache.match(new Request(key, { method: "GET" }));
      if (!hit) return null;
      const body: unknown = await hit.json();
      return body !== null && typeof body === "object" ? (body as Record<string, unknown>) : null;
    })(),
    null,
  );
}

/**
 * Started before the response is sent: a request that read `public` just before a flip issues its
 * write at once, well before the flip's purge, which follows the D1 write by at least the purge API's
 * round trip. The write is handed to `defer` when there is one, as the data plane's other cache writes
 * are, and otherwise waited for, within {@link GATE_CACHE_STALL_MS}. A failed write only costs the next
 * request a D1 read.
 */
async function putJson(
  cache: GateCache,
  key: string,
  body: unknown,
  ttlSeconds: number,
  defer: GateDefer | undefined,
): Promise<void> {
  let put: Promise<void>;
  try {
    put = cache
      .put(
        new Request(key, { method: "GET" }),
        new Response(JSON.stringify(body), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${ttlSeconds}`,
          },
        }),
      )
      .catch(() => {});
  } catch {
    return;
  }
  if (defer) {
    defer(put);
    return;
  }
  await bounded(put, undefined);
}

/**
 * The data plane's visibility gate: the dataset when it is public, else null. Every reject reason
 * collapses to the same null, so the route cannot leak whether a private dataset exists.
 */
export async function loadPublicGate(
  env: Pick<Bindings, "DB" | "DATA_HOSTNAME">,
  datasetId: string,
  defer?: GateDefer,
): Promise<PublicGate | null> {
  if (!isValidDatasetId(datasetId)) return null;
  const key = publicGateKey(env, datasetId);
  const cache = key === null ? null : gateCache();
  if (cache && key) {
    const hit = await matchJson(cache, key);
    if (
      hit &&
      hit.dataset_id === datasetId &&
      hit.visibility === "public" &&
      isStorageLocation(hit.storage_location)
    ) {
      return { dataset_id: datasetId, root: storageRoot(datasetId, hit.storage_location) };
    }
  }
  const row = await env.DB.prepare(PUBLIC_GATE_SQL)
    .bind(datasetId)
    .first<{ visibility: string; storage_location: string }>();
  if (!row || row.visibility !== "public") return null;
  const location = parseStorageLocation(row.storage_location);
  if (cache && key) {
    await putJson(
      cache,
      key,
      { dataset_id: datasetId, visibility: "public", storage_location: location },
      PUBLIC_GATE_TTL_SECONDS,
      defer,
    );
  }
  return { dataset_id: datasetId, root: storageRoot(datasetId, location) };
}

/**
 * `resolveVersion` for the file path, with `latest` kept for {@link LATEST_ALIAS_TTL_SECONDS}. A pinned
 * version is a shape check that reads no D1, so it goes straight through. Only a resolved alias is
 * kept: a dataset with no published version asks D1 again on its next request.
 */
export async function resolveVersionCached(
  env: Pick<Bindings, "DB" | "DATA_HOSTNAME">,
  datasetId: string,
  versionParam: string,
  defer?: GateDefer,
): Promise<ResolvedVersion> {
  if (versionParam !== "latest") return resolveVersion(env.DB, datasetId, versionParam);
  const key = latestAliasKey(env, datasetId);
  const cache = key === null ? null : gateCache();
  if (cache && key) {
    const hit = await matchJson(cache, key);
    if (hit && typeof hit.version === "string" && VERSION_TAG_RE.test(hit.version)) {
      return { ok: true, version: hit.version };
    }
  }
  const resolved = await resolveVersion(env.DB, datasetId, "latest");
  if (resolved.ok && cache && key) {
    await putJson(cache, key, { version: resolved.version }, LATEST_ALIAS_TTL_SECONDS, defer);
  }
  return resolved;
}

/** Which write asked for the purge; a fixed word, written to the log line and the error record. */
export type GatePurgeCause = "private" | "delete" | "e2e-reset" | "operator";

export type GatePurgeOutcome =
  /** Cloudflare accepted the purge of the dataset's gate key. */
  | { status: "purged"; attempts: number }
  /**
   * Nothing could hold the key: this Worker has no Cache API (`bun test`, a workers.dev preview) or no
   * `DATA_HOSTNAME`, so it caches nothing, or the dataset was not public before the write, so no public
   * answer was ever stored for it.
   */
  | { status: "skipped"; reason: "no-edge-cache" | "not-public" }
  /** Every attempt failed, or the purge is not configured where a cache exists. Recorded and logged. */
  | { status: "failed"; attempts: number; error: string; key: string; datasetId: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long after a successful purge the same key is purged once more. A request that read `public`
 * from D1 just before the flip can still write its entry after the first purge landed; a second
 * purge this much later removes that entry too (review of #3035, ADR 0173).
 *
 * Bounded by {@link WAIT_UNTIL_CEILING_MS}: the delay, the local delete's stall
 * ({@link GATE_CACHE_STALL_MS}), every attempt's timeout and the backoff
 * (10 s + 1 s + 3 x 5 s + 0.75 s = 26.75 s) must finish inside it, or a hung purge API would have
 * the deferred work cancelled before its failure is logged or recorded.
 *
 * That bound holds only for a purge made before the response. The import-state callback
 * (`routes/callbacks/import-state.ts`) runs `runImportRecovery` inside a `waitUntil` it already
 * opened, so a rollback's purge there starts after the response and can be cut off at the ceiling
 * (ADR 0173 names this exception).
 */
export const GATE_REPURGE_DELAY_MS = 10_000;

/**
 * How long Cloudflare keeps a request's `waitUntil` work alive after the response, about 30 s. The
 * second purge, all its attempts included, must end inside it (`public-gate-purge-paths.test.ts`).
 */
export const WAIT_UNTIL_CEILING_MS = 30_000;

const defaultRepurgeWait = () => sleep(GATE_REPURGE_DELAY_MS);
let repurgeWait: () => Promise<unknown> = defaultRepurgeWait;

/**
 * Replaces the second purge's wait (a test's, so none waits 10 s): a number of milliseconds, or a
 * promise the second purge waits for, so a test fixes what happens before it. No argument restores it.
 */
export function __setGateRepurgeDelayForTests(wait?: number | Promise<unknown>): void {
  if (wait === undefined) repurgeWait = defaultRepurgeWait;
  else if (typeof wait === "number") repurgeWait = () => sleep(wait);
  else repurgeWait = () => wait;
}

/**
 * The request's `waitUntil` from a Hono context, or undefined where there is no execution context
 * (Hono throws on `c.executionCtx` then, which is what `app.request` without one gives a test).
 */
export function deferFromContext(c: { readonly executionCtx: ExecutionContext }):
  | GateDefer
  | undefined {
  try {
    const ctx = c.executionCtx;
    return (work) => ctx.waitUntil(work);
  } catch {
    return undefined;
  }
}

/** Up to {@link GATE_PURGE_ATTEMPTS} purges of `key`, with the doubling backoff between them. */
async function attemptPurge(
  env: Bindings,
  datasetId: string,
  key: string,
): Promise<GatePurgeOutcome> {
  let error = "no attempt made";
  let outcome: GatePurgeOutcome = { status: "failed", attempts: 0, error, key, datasetId };
  for (let attempt = 1; attempt <= GATE_PURGE_ATTEMPTS; attempt++) {
    try {
      const result = await purgeCacheUrls(env, [key]);
      if (result.ok && result.submitted === 1) return { status: "purged", attempts: attempt };
      error = result.detail ?? `purge accepted ${result.submitted} of 1 URL`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    outcome = { status: "failed", attempts: attempt, error, key, datasetId };
    if (attempt < GATE_PURGE_ATTEMPTS) await sleep(GATE_PURGE_BACKOFF_MS * 2 ** (attempt - 1));
  }
  return outcome;
}

/**
 * Delete the gate key from this data center's cache as well: a belt for the purge by URL, whose reach
 * to a `cache.put` entry has not yet been seen on staging (ADR 0173). Never fatal, and never what
 * decides the outcome: only Cloudflare's purge reports `purged`, because this reaches one data
 * center. A delete that throws, rejects or stalls is logged with a fixed word.
 */
async function deleteHere(key: string, datasetId: string, cause: GatePurgeCause): Promise<void> {
  const cache = gateCache();
  if (typeof cache?.delete !== "function") return;
  let removal: Promise<boolean>;
  try {
    removal = cache.delete(new Request(key, { method: "GET" })).then(() => true);
  } catch {
    removal = Promise.resolve(false);
  }
  if (!(await bounded(removal, false))) {
    console.error(`[gate] local_delete_failed dataset=${datasetId} cause=${cause}`);
  }
}

/** The fixed log line and, unless the caller records it itself, the one error point of a failure. */
function reportFailure(
  env: Bindings,
  outcome: Extract<GatePurgeOutcome, { status: "failed" }>,
  cause: GatePurgeCause,
  which: "first" | "second",
  record: boolean,
): void {
  const word = which === "first" ? "purge_failed" : "second_purge_failed";
  console.error(
    `[gate] ${word} dataset=${outcome.datasetId} cause=${cause} attempts=${outcome.attempts}: ${outcome.error}`,
  );
  if (!record) return;
  recordFailure(env, {
    kind: "api",
    method: "",
    path: which === "first" ? `gate-purge:${cause}` : `gate-purge:${cause}:second`,
    ray: "",
    colo: "",
    datasetId: outcome.datasetId,
    reason: "gate-purge-failed",
    status: 500,
  });
}

/**
 * Purge the dataset's public gate key, after the D1 write that took it away from public. Never throws.
 *
 * Unconfigured (`CLOUDFLARE_CACHE_PURGE_TOKEN` or `CLOUDFLARE_ZONE_ID` unset) is a failure wherever
 * this Worker has a Cache API, because the gate may then be cached with nothing to remove it but the
 * TTL; it is a skip only where there is no cache at all.
 *
 * A failure is written to the error record here, unless `opts.record` is false: the operator's
 * re-purge route answers a failure with a 502 that the entry point records itself, once.
 *
 * The key is also deleted from this data center's own cache first (`deleteHere`), a belt that is
 * logged on failure and never counted as a purge.
 *
 * After a successful purge, the same key is purged again {@link GATE_REPURGE_DELAY_MS} later, handed
 * to `opts.defer` (the request's `waitUntil`); a failure of that second purge is logged and always
 * recorded. Without `opts.defer` there is no execution context to outlive the response, and the
 * second purge is skipped with a log line rather than holding the caller for 10 seconds.
 */
export async function purgePublicGate(
  env: Bindings,
  datasetId: string,
  cause: GatePurgeCause,
  opts: { record?: boolean; defer?: GateDefer } = {},
): Promise<GatePurgeOutcome> {
  const key = publicGateKey(env, datasetId);
  // Without `DATA_HOSTNAME` this Worker never stored a gate answer, and has no host of its own to purge.
  if (key === null) return { status: "skipped", reason: "no-edge-cache" };
  await deleteHere(key, datasetId, cause);
  let outcome: GatePurgeOutcome;
  if (!env.CLOUDFLARE_CACHE_PURGE_TOKEN || !env.CLOUDFLARE_ZONE_ID) {
    outcome = gateCache()
      ? {
          status: "failed",
          attempts: 0,
          error:
            "cloudflare purge not configured: CLOUDFLARE_CACHE_PURGE_TOKEN/CLOUDFLARE_ZONE_ID unset",
          key,
          datasetId,
        }
      : { status: "skipped", reason: "no-edge-cache" };
  } else {
    outcome = await attemptPurge(env, datasetId, key);
  }
  if (outcome.status === "failed")
    reportFailure(env, outcome, cause, "first", opts.record !== false);
  if (outcome.status === "purged") {
    if (opts.defer) {
      opts.defer(
        (async () => {
          await repurgeWait();
          await deleteHere(key, datasetId, cause);
          const second = await attemptPurge(env, datasetId, key);
          if (second.status === "failed") reportFailure(env, second, cause, "second", true);
        })(),
      );
    } else {
      console.warn(
        `[gate] second_purge_skipped dataset=${datasetId} cause=${cause}: no execution context`,
      );
    }
  }
  return outcome;
}

/** The operator's command that retries one dataset's gate purge (`POST /admin/datasets/:id/purge-gate`). */
export function purgeGateCommand(datasetId: string): string {
  return `nemar admin dataset doctor purge-gate ${datasetId}`;
}

/**
 * The sentence an operation reports when its purge failed, or undefined when it did not. Says what is
 * at stake and the way out, so the caller never presents the operation as a clean success.
 */
export function gatePurgeError(outcome: GatePurgeOutcome | undefined): string | undefined {
  if (outcome?.status !== "failed") return undefined;
  const days = PUBLIC_GATE_TTL_SECONDS / 86_400;
  return `The data plane's cached public answer was not purged (${outcome.error}); data.nemar.org can keep serving this dataset's files for up to ${days} days. The change itself stands. Retry the purge with \`${purgeGateCommand(outcome.datasetId)}\` (it purges ${outcome.key}).`;
}
