/**
 * Unsampled failure records (#2634, part of #2633). ADR 0151 records the decision; this comment is the contract.
 *
 * Production samples Workers Logs at 0.2, and head sampling keeps or drops a whole invocation, so four
 * failures in five leave no log line at all. This module writes one Analytics Engine data point, to the
 * dataset bound as `ANALYTICS_ERRORS` (`nemar_api_errors` in production, `nemar_api_errors_dev` on
 * staging), for each of:
 *
 *  - every response with a status at or above 500, on every host (api, data, zarr and mcp), written by
 *    `recordServerErrors`, the FIRST middleware on the entry point's `app`, so it sees each host fork's
 *    response;
 *  - a request whose handling throws past every error handler: one point with status 500, then the
 *    error is rethrown;
 *  - a throw from the queue, email or scheduled handler, written by `recordHandlerFailures`, which wraps
 *    all three on the entry point's default export: one point with status 500, then the error is rethrown;
 *  - a queue message that the announcement outbox (`email-outbox.ts`, `handleOutboxBatch`) or the
 *    delivery-event consumer (`email-events.ts`, `handleEmailEventBatch`) retries, gives up on, or
 *    acknowledges after an error, written by `recordQueueMessageFailure`: one point per message, status
 *    500, kind `queue`, blob3 the batch's queue name, a `queue-*` reason. It is written after the
 *    message's ack or retry is decided and never changes it;
 *  - a purge of a dataset's cached public gate answer that failed (ADR 0173), written by
 *    `purgePublicGate` (`services/public-gate.ts`): one point, status 500, reason `gate-purge-failed`.
 *
 * POINT LAYOUT. A contract with whoever reads the dataset; change it only together with them.
 *
 *   index1  = the dataset id when there is one, else `<host kind>:<status>` (`api:503`, `queue:500`)
 *   blob1   = host kind: `api`, `data`, `zarr` or `mcp` (`resolveHostRoute` on the request URL's
 *             hostname, never the Host header), or `queue`, `email` or `scheduled` for a handler
 *   blob2   = the request method cut to 16 characters; empty for a handler
 *   blob3   = `redactSecretPaths(c.req.path)` cut to 512 characters, never the query string; for a
 *             handler, the queue name, `email`, or the cron expression. `c.req.path` is the path Hono
 *             routes on (escapes decoded as `decodeURI` decodes them, run by run when the whole path
 *             will not decode), so a route name with an escaped letter (`/webhooks/%74apis/...`) is
 *             redacted as the route it reached; the raw `url.pathname` would keep its token
 *   blob4   = the ray id (the `cf-ray` request header) cut to 64 characters, or empty
 *   blob5   = the colo (`request.cf.colo`), or empty
 *   blob6   = the dataset id, or empty: the first path segment on the data host, or the segment after
 *             `/data/` or `/datasets/` on the api host (with or without `/nemar`), when
 *             `isValidDatasetId` accepts it; zarr, mcp and the handlers carry none
 *   blob7   = the reason, one of the bounded vocabulary below
 *   double1 = the status (500 for a throw)
 *   double2 = how many failures of the same cap kind were suppressed before this point (normally 0)
 *
 * Nothing else is written: no IP address, no query string, no other header, no body.
 *
 * PRIVACY. The dataset holds PRIVATE dataset ids (the index and blob6: a 5xx on a private dataset's
 * route records its id) and paths that can name private files (blob3). nemar-observability, or anything
 * else that reads it, may show only aggregate counts from it on a public page, never a dataset id or a
 * path; the ids and paths are for admin-only views.
 *
 * THE INDEX is the dataset id because Analytics Engine samples writes per index value under load, and a
 * low-cardinality index (one host) would be sampled hardest. Readers therefore always weight by
 * `_sample_interval`.
 *
 * REASONS travel from where the failure is known to this middleware in an internal response header,
 * `x-nemar-error-reason`, which the middleware ALWAYS removes before the response leaves (rebuilding the
 * `Response` when its headers are immutable). A header value outside the vocabulary is recorded as
 * `unclassified`, so the blob stays bounded whatever a response carries.
 *
 *   annex-head-403     the plain annex object's HEAD answered 403 (#2656)
 *   annex-head-status  the plain annex object's HEAD answered a status that is not 200, 403 or 404
 *   annex-get-status   the plain annex object's GET (the streamed path) answered a status other than 200
 *   annex-fetch-error  an S3 request for the object, its chunk listing or its first chunk threw (a listing
 *                      that answers anything but 2xx throws), or the plain object's GET had no body
 *   annex-mismatch     a size disagreed: the manifest against the annex key, or the plain object's
 *                      HEAD or GET against the manifest
 *   annex-chunks       the chunked fallback could not serve: no chunk prefix, an incomplete or oversized
 *                      chunk set or listing, a spent chunk-request budget, or a bad first chunk answer
 *   annex-missing      neither the plain object nor any chunk exists (`delivery.kind === "missing"`)
 *   s3-manifest-unavailable  the data plane could not read a version manifest from S3 (a 5xx, a network
 *                      error, or a signed retry that could not be made or was refused with 403)
 *                      and answered 503 with `Retry-After` (`manifestUnavailable`); on
 *                      `files.json.gz` also a failed HEAD of the stored list (a network error, or a
 *                      status outside 2xx other than 404, including 403) and a build of the list not finished
 *                      30 s after it started; counted under a cap of its own, `manifest`
 *   full-list-store-failed   the data plane built a version's full file list (`files.json.gz`, #1506)
 *                      and S3 could not store it: a 5xx or a network error; answered 503 with
 *                      `Retry-After`; counted under the response cap
 *   full-list-store-refused  S3 refused to store that list with another status (a permission or
 *                      request fault, not a transient one), or its key is not one S3 can be asked for;
 *                      answered 500; counted under the response cap
 *   full-list-refused  that list cannot be built from the version's manifest: its keys do not strictly
 *                      ascend, an entry is unusable, the document is not valid JSON, or it has no usable
 *                      file list; answered 500; counted under the response cap
 *   gate-purge-failed  a write took a dataset away from public and the purge of its cached public gate
 *                      answer (ADR 0173, `services/public-gate.ts`) failed every attempt, or is not
 *                      configured where a Cache API exists; written by `purgePublicGate` itself, not from
 *                      a response: kind `api`, method empty, blob3 `gate-purge:<cause>` (`private`,
 *                      `delete`, `e2e-reset` or `operator`, with `:second` for the delayed second purge), status
 *                      500; and, from a response, the 502 of the operator's
 *                      `POST /admin/datasets/:id/purge-gate`; counted under a cap of its own, `gate`
 *   maintenance        the maintenance mode refused the request (`respond503`)
 *   d1-export          D1 refused a statement while a long-running export held it, and the request's
 *                      failure became a 503 (`lib/d1-guard.ts`, "A transient backend condition answers
 *                      503 with Retry-After")
 *   d1-reset           D1 refused a statement because its database object was reset or its connection
 *                      was lost (the same module lists the texts), and the failure became a 503
 *   d1-overloaded      D1 refused a statement as overloaded, and the failure became a 503
 *   queue-retry        a queue message was handed back with `message.retry(...)` because of a failure:
 *                      an unreadable row, an unavailable check, a failed outcome or give-up record, a
 *                      failed event store; on the last allowed attempt this dead-letters the message
 *   queue-give-up      a queue message was given up on and recorded `failed` (the outbox's final attempt,
 *                      a limit refusal on the final attempt, or a categorized message without an account),
 *                      or a copy lane's message goes to the dead-letter queue (ADR 0195)
 *   queue-acked-after-error  a queue message was acknowledged after an error that is not a give-up: a
 *                      send that threw and was recorded `failed` or `unknown`, a missing broadcast row,
 *                      an outcome record that could not be written
 *   exception:<name>   an exception, with the error's `name` when it matches
 *                      `^[A-Za-z][A-Za-z0-9]{0,39}$`, else `exception:Error` (from `api.onError`, from
 *                      the zarr and mcp sub-apps' own `onError`, from Hono's own error handler on `app`,
 *                      from this middleware's catch, and from the handler wrappers). A queue, email or
 *                      scheduled handler that fails on a transient D1 condition keeps this reason: only
 *                      a request's response carries a `d1-*` reason
 *   unclassified       a 5xx no code labeled
 *
 * THE CAPS. Each isolate writes at most, per clock minute: 120 points for request responses, 5 for
 * `maintenance` refusals, 20 for `d1-*` responses, 10 for `s3-manifest-unavailable` responses, 5 for
 * `gate-purge-failed` (written by `purgePublicGate` or answered by the operator's re-purge, ADR 0173),
 * and 20 each for `queue`, `email` and `scheduled` failures. Each kind has its own cap, so a flood of one (a
 * broken dataset, the maintenance mode, which answers every request with 503, a D1 export, which refuses
 * every statement while it runs, an S3 outage, which makes every manifest read fail) cannot starve the
 * others. Past a cap the failures are counted instead of written, and the next point of
 * the same kind written in a later minute carries that count in `double2`, after which the count starts
 * again. The count of failures is then
 *
 *   SUM(_sample_interval * (1 + double2))
 *
 * which is exact while Analytics Engine keeps every point and approximate when it samples: a kept point's
 * `_sample_interval` says how many written points it stands for, and their carried counts need not equal
 * its own. A count still held when an isolate is evicted is lost.
 *
 * THE FLEET BOUND. The caps are per isolate. One isolate held at every cap writes 220 points a minute,
 * about 9.5M in a 30-day month (computed); at the response cap alone, about 5.2M. The Worker as a whole
 * writes at most that times the number of isolates failing at once, against the 10M points a month the
 * account includes across every dataset. Without a cap, an incident like nm000254's (8k 503s an hour)
 * would alone write about 5.8M points a month.
 *
 * RESIDUALS, stated so nobody assumes more:
 *  - a job a handler hands to `waitUntil` with its own `.catch` is not recorded (most of the scheduled
 *    handler's jobs do so: their failures reach only the sampled logs);
 *  - some queue messages are deliberately not recorded, because nothing failed: an outbox limit refusal
 *    that is retried (pacing, not failure; its final give-up IS recorded as `queue-give-up`), a message
 *    skipped for a stated reason (unsubscribed, address changed and the like), a message that already
 *    has an outcome, a delivered send, a malformed or ignored delivery event acknowledged by design, and
 *    a message `queue-dispatch.ts` does not recognize (acknowledged and logged);
 *  - per-message queue points share the `queue` cap (20 per isolate per minute) with queue handler
 *    throws, so a per-message storm (the events consumer takes batches of 25) can push a handler throw
 *    past the cap: its reason is lost, though not its count, which `double2` carries;
 *  - an invocation killed for exceeding its CPU or memory limit (errors 1101 and 1102) runs no code of
 *    ours afterwards, so only Workers Metrics counts it;
 *  - a stream that fails after its status was sent (a 200 or 206 whose body errors) is not a 5xx here;
 *  - a failure inside this module is swallowed: recording must never change a response or mask an error.
 *
 * Writing never throws: a missing binding writes nothing, and a throw from `writeDataPoint` is ignored
 * (the failure it was writing is counted as suppressed and carried on the next point).
 * nemar-observability does not read this dataset yet.
 */

import type { Context, Next } from "hono";
import { isValidDatasetId } from "../services/datasetId";
import { resolveHostRoute } from "../services/host-routing";
import type { Bindings, Variables } from "../types/bindings";
import { redactSecretPaths } from "./access-log";

/** The internal response header that carries a failure's reason to `recordServerErrors`. */
export const ERROR_REASON_HEADER = "x-nemar-error-reason";

/** Why annex delivery could not serve (`AnnexDelivery`'s `unavailable` returns carry one). */
export type AnnexUnavailableCode =
  | "annex-head-403"
  | "annex-head-status"
  | "annex-get-status"
  | "annex-fetch-error"
  | "annex-mismatch"
  | "annex-chunks";

/** Why a request's failure became a 503 with `Retry-After` (`lib/d1-guard.ts`). */
export type D1UnavailableReason = "d1-export" | "d1-reset" | "d1-overloaded";

/** What became of a queue message after a failure (`recordQueueMessageFailure`). */
export type QueueMessageFailureReason = "queue-retry" | "queue-give-up" | "queue-acked-after-error";

export type ErrorReason =
  | AnnexUnavailableCode
  | "annex-missing"
  | "s3-manifest-unavailable"
  | "full-list-store-failed"
  | "full-list-store-refused"
  | "full-list-refused"
  | "gate-purge-failed"
  | "maintenance"
  | D1UnavailableReason
  | QueueMessageFailureReason
  | `exception:${string}`
  | "unclassified";

/** Where a failure happened: a request host, or one of the three non-fetch handlers. */
export type FailureKind = "api" | "data" | "zarr" | "mcp" | "queue" | "email" | "scheduled";

/** What a cap counts: request responses, maintenance refusals, D1 refusals, unreadable manifests, or one of the three handlers. */
export type CapKind =
  | "response"
  | "maintenance"
  | "d1"
  | "manifest"
  | "gate"
  | "queue"
  | "email"
  | "scheduled";

/** Points written per isolate per clock minute, per cap kind; failures past a cap are counted. */
export const ERROR_POINTS_PER_MINUTE: Readonly<Record<CapKind, number>> = {
  response: 120,
  maintenance: 5,
  d1: 20,
  manifest: 10,
  gate: 5,
  queue: 20,
  email: 20,
  scheduled: 20,
};

/** The longest path written, in UTF-16 code units. */
export const ERROR_PATH_MAX = 512;
/** The longest ray id written. */
export const ERROR_RAY_MAX = 64;
/** The longest method written. */
export const ERROR_METHOD_MAX = 16;

const FIXED_REASONS: ReadonlySet<string> = new Set<ErrorReason>([
  "annex-head-403",
  "annex-head-status",
  "annex-get-status",
  "annex-fetch-error",
  "annex-mismatch",
  "annex-chunks",
  "annex-missing",
  "s3-manifest-unavailable",
  "full-list-store-failed",
  "full-list-store-refused",
  "full-list-refused",
  "gate-purge-failed",
  "maintenance",
  "d1-export",
  "d1-reset",
  "d1-overloaded",
  "queue-retry",
  "queue-give-up",
  "queue-acked-after-error",
  "unclassified",
]);

const EXCEPTION_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const EXCEPTION_REASON_RE = /^exception:[A-Za-z][A-Za-z0-9]{0,39}$/;

/** `exception:<name>` for a thrown value: its `name` when that is a plain identifier, else `Error`. */
export function exceptionReason(err: unknown): ErrorReason {
  let name: unknown;
  try {
    // A thrown value's `name` can be a getter that throws; reading it must never replace the error.
    name = typeof err === "object" && err !== null ? (err as { name?: unknown }).name : undefined;
  } catch {
    return "exception:Error";
  }
  return `exception:${typeof name === "string" && EXCEPTION_NAME_RE.test(name) ? name : "Error"}`;
}

/** `response` with its reason set for `recordServerErrors`, which removes it before it leaves. */
export function withErrorReason(response: Response, reason: ErrorReason): Response {
  response.headers.set(ERROR_REASON_HEADER, reason);
  return response;
}

function isErrorReason(value: string): value is ErrorReason {
  return FIXED_REASONS.has(value) || EXCEPTION_REASON_RE.test(value);
}

/** The dataset id a request path names, by the rule in the module comment, or empty. */
export function datasetIdOfPath(kind: FailureKind, pathname: string): string {
  let candidate: string | undefined;
  if (kind === "data") {
    candidate = pathname.split("/")[1];
  } else if (kind === "api") {
    candidate = /^(?:\/nemar)?\/(?:data|datasets)\/([^/]+)/.exec(pathname)?.[1];
  }
  return candidate !== undefined && isValidDatasetId(candidate) ? candidate : "";
}

export interface FailureRecord {
  kind: FailureKind;
  method: string;
  path: string;
  ray: string;
  colo: string;
  datasetId: string;
  reason: ErrorReason;
  status: number;
}

/** The data point for one failure, in the module comment's layout. Pure. */
export function buildErrorDataPoint(
  record: FailureRecord,
  suppressed: number,
): AnalyticsEngineDataPoint {
  return {
    indexes: [record.datasetId || `${record.kind}:${record.status}`],
    blobs: [
      record.kind,
      record.method.slice(0, ERROR_METHOD_MAX),
      record.path.slice(0, ERROR_PATH_MAX),
      record.ray.slice(0, ERROR_RAY_MAX),
      record.colo,
      record.datasetId,
      record.reason,
    ],
    doubles: [record.status, suppressed],
  };
}

/** The cap a failure counts against. */
export function capKindOf(record: Pick<FailureRecord, "kind" | "reason">): CapKind {
  if (record.kind === "queue" || record.kind === "email" || record.kind === "scheduled") {
    return record.kind;
  }
  if (record.reason === "maintenance") return "maintenance";
  if (
    record.reason === "d1-export" ||
    record.reason === "d1-reset" ||
    record.reason === "d1-overloaded"
  ) {
    return "d1";
  }
  if (record.reason === "s3-manifest-unavailable") return "manifest";
  // Its own cap, so a flood of 5xx responses cannot leave a lost purge unrecorded (ADR 0173).
  if (record.reason === "gate-purge-failed") return "gate";
  return "response";
}

/** One cap's state: the clock minute it counts, points written in it, failures held for the next point. */
interface CapState {
  minute: number;
  written: number;
  suppressed: number;
}

const caps = new Map<CapKind, CapState>();

/** Clears every cap, so each test starts from an empty minute. */
export function __resetServerErrorCapForTests(): void {
  caps.clear();
}

/**
 * Writes one point for `record`, under its kind's cap. Never throws, and does nothing without the
 * binding (nothing is counted either: there is nowhere to report the count).
 */
export function recordFailure(
  env: Pick<Bindings, "ANALYTICS_ERRORS"> | undefined,
  record: FailureRecord,
): void {
  try {
    const dataset = env?.ANALYTICS_ERRORS;
    if (!dataset) return;
    const kind = capKindOf(record);
    const minute = Math.floor(Date.now() / 60_000);
    let cap = caps.get(kind);
    if (!cap) {
      cap = { minute, written: 0, suppressed: 0 };
      caps.set(kind, cap);
    }
    if (minute !== cap.minute) {
      cap.minute = minute;
      cap.written = 0;
    }
    if (cap.written >= ERROR_POINTS_PER_MINUTE[kind]) {
      cap.suppressed += 1;
      return;
    }
    cap.written += 1;
    const carried = cap.suppressed;
    cap.suppressed = 0;
    try {
      dataset.writeDataPoint(buildErrorDataPoint(record, carried));
    } catch {
      // Ignored by design: telemetry must not break a response or a handler. Neither the carried
      // failures nor this one were written, so all of them are carried on the next point.
      cap.suppressed += carried + 1;
    }
  } catch {
    // Recording must never change a response or mask a handler's own error.
  }
}

/**
 * One point for a queue message the handler retried, gave up on, or acknowledged after an error, under
 * the `queue` cap: kind `queue`, the batch's queue name as the path, status 500. Never throws, so the
 * caller calls it after the message's ack or retry and nothing about the message changes.
 */
export function recordQueueMessageFailure(
  env: Pick<Bindings, "ANALYTICS_ERRORS"> | undefined,
  queue: string,
  reason: QueueMessageFailureReason,
): void {
  recordFailure(env, {
    kind: "queue",
    method: "",
    path: queue,
    ray: "",
    colo: "",
    datasetId: "",
    reason,
    status: 500,
  });
}

type ServerErrorContext = Context<{ Bindings: Bindings; Variables: Variables }>;

function recordRequestFailure(c: ServerErrorContext, status: number, reason: ErrorReason): void {
  try {
    const request = c.req.raw;
    const url = new URL(request.url);
    const kind = resolveHostRoute(url.hostname, c.env);
    const colo = (request.cf as { colo?: unknown } | undefined)?.colo;
    recordFailure(c.env, {
      kind,
      method: request.method,
      path: redactSecretPaths(c.req.path),
      ray: request.headers.get("cf-ray") ?? "",
      colo: typeof colo === "string" ? colo : "",
      datasetId: datasetIdOfPath(kind, url.pathname),
      reason,
      status,
    });
  } catch {
    // Recording must never change a response.
  }
}

/** Removes the internal reason header from `c.res`, rebuilding the response if its headers are immutable. */
function stripReasonHeader(c: ServerErrorContext): void {
  try {
    c.res.headers.delete(ERROR_REASON_HEADER);
    return;
  } catch {
    // A fetched or redirect `Response` has immutable headers in workerd: copy it below.
  }
  try {
    const rebuilt = new Response(c.res.body, c.res);
    rebuilt.headers.delete(ERROR_REASON_HEADER);
    // Hono's `res` setter copies the previous response's headers onto the new one, the reason among
    // them, unless the previous response is cleared first.
    c.res = undefined;
    c.res = rebuilt;
  } catch {
    // Not reached in practice (a copied `Response` has mutable headers). If it were, the response leaves
    // unchanged with the internal header, which carries only a reason from the vocabulary above.
  }
}

/**
 * The entry point's first middleware: one point for every response at or above 500 and for every throw
 * that escapes the stack (recorded as a 500, then rethrown), and the reason header removed from every
 * response.
 */
export async function recordServerErrors(c: ServerErrorContext, next: Next): Promise<void> {
  try {
    await next();
  } catch (err) {
    recordRequestFailure(c, 500, exceptionReason(err));
    throw err;
  }
  const header = c.res.headers.get(ERROR_REASON_HEADER);
  if (c.res.status >= 500) {
    let reason: ErrorReason = "unclassified";
    if (header !== null) reason = isErrorReason(header) ? header : "unclassified";
    else if (c.error) reason = exceptionReason(c.error);
    recordRequestFailure(c, c.res.status, reason);
  }
  if (header !== null) stripReasonHeader(c);
}

/** The three non-fetch handlers, in the shape the entry point's default export declares them. */
export interface NonFetchHandlers {
  queue(batch: MessageBatch<unknown>, env: Bindings, ctx: ExecutionContext): Promise<void>;
  email(message: ForwardableEmailMessage, env: Bindings, ctx?: ExecutionContext): Promise<void>;
  scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext): Promise<void>;
}

async function recordThrowOf(
  env: Bindings | undefined,
  kind: "queue" | "email" | "scheduled",
  pathOf: () => string | undefined,
  run: () => Promise<void>,
): Promise<void> {
  try {
    await run();
  } catch (err) {
    // Guarded twice over (recordFailure never throws either): the handler's own error must propagate.
    try {
      recordFailure(env, {
        kind,
        method: "",
        path: pathOf() ?? "",
        ray: "",
        colo: "",
        datasetId: "",
        reason: exceptionReason(err),
        status: 500,
      });
    } catch {
      // Recording must never mask the error.
    }
    throw err;
  }
}

/**
 * `handlers` with its queue, email and scheduled handlers wrapped: each awaits the original inside
 * `try`, and a throw writes one point (status 500, the exception's reason) and is rethrown, so the
 * platform's retry and failure reporting are unchanged. Everything else (`fetch`) is passed through.
 */
export function recordHandlerFailures<T extends NonFetchHandlers>(handlers: T): T {
  return {
    ...handlers,
    queue: (batch: MessageBatch<unknown>, env: Bindings, ctx: ExecutionContext) =>
      recordThrowOf(
        env,
        "queue",
        () => batch?.queue,
        () => handlers.queue(batch, env, ctx),
      ),
    email: (message: ForwardableEmailMessage, env: Bindings, ctx?: ExecutionContext) =>
      recordThrowOf(
        env,
        "email",
        () => "email",
        () => handlers.email(message, env, ctx),
      ),
    scheduled: (event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) =>
      recordThrowOf(
        env,
        "scheduled",
        () => event?.cron,
        () => handlers.scheduled(event, env, ctx),
      ),
  };
}
