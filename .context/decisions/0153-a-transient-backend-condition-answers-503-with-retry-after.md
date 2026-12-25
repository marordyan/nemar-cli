# ADR 0153: A transient backend condition answers 503 with Retry-After

**Status:** accepted
**Date:** 2026-12-03
**Owner:** Seyed Yahya Shirazi

Epic #2757, issue #1508; also #2698, #2475, #2124, #1995.

## Context

D1 refuses statements for reasons that pass on their own:
a long-running export (our nightly backup's included) holds the database while it runs,
the database object is reset or its connection lost,
or it is overloaded.
Production saw `D1_ERROR: Currently processing a long-running export.` on 2026-09-24.
No code recognized any of these texts, about 1,000 call sites use `env.DB` directly,
and many routes catch a D1 error and answer their own 500,
so a client was told the server was broken when it only had to wait,
and a CLI or a browser had nothing to tell it when to try again.
D1 itself retries a read-only query (only `SELECT`, `EXPLAIN`, `WITH`) up to two more times for its retryable errors, and never a write.

## Decision

One guard at the binding, `backend/src/lib/d1-guard.ts`, whose module comment is the contract, retries a transient refusal of a read within a bound, never retries a write, and turns a request that still fails into a 503 with `Retry-After`.

- **What is transient.** On the error's message, case-sensitive:
  `export` for `Currently processing a long-running export`;
  `reset` for `D1 DB reset because its code was updated`, `Internal error while starting up D1 DB storage caused object to be reset`, `Internal error in D1 DB storage caused object to be reset`, `D1 DB storage operation exceeded timeout which caused object to be reset`, `Network connection lost`, `Replica disconnected from primary` and `Cannot resolve D1 DB due to transient issue on remote node`;
  `overloaded` for `D1 DB is overloaded`.
  Anything else (SQL errors, constraints, size limits, CPU or memory resets) is not transient and passes through untouched.
- **Reads are retried within a bound; writes never are.**
  A read is one statement that starts with `SELECT`, `EXPLAIN` or `WITH` and names no write word outside literals, quoted identifiers and comments (D1's own rule, applied conservatively), or a batch of nothing but such statements.
  `export` and `reset` are retried, except the storage-timeout reset (our own slow query) and `overloaded`.
  A request or a service-binding call retries after 250 ms and 1,000 ms within 1,500 ms of sleep; a queue, scheduled or email invocation after 200, 600 and 1,500 ms within 10,000 ms; each sleep gets up to 20% jitter.
  A write is never retried: Cloudflare documents neither the export text nor that a refused write did not run.
  Revisit only with Cloudflare's written confirmation, and then only for `export`.
- **The 503.** When a request ran into a transient refusal that the guard did not absorb, a response of 500 or 401 (cookie and session auth swallow a D1 error and answer 401 or anonymous) is replaced by a fresh 503:
  `Retry-After: 10` for `export` and `reset`, `30` for `overloaded`; `Cache-Control: no-store`; a JSON body `{ "error": "Service Unavailable", "message": ..., "retry_after": <n> }`;
  and only the `Access-Control-*`, `Vary` and `X-Request-Id` headers of the response it replaces.
  When a write failed under `reset`, the message says the change may or may not have been saved and asks the client to check before retrying.
  The body has no `mode` field, so the CLI never reads it as the maintenance mode.
  A 502, 503 or 504 keeps its own answer (a route's deliberate 503 keeps its body and its `Retry-After`) and gains the d1 reason only when it carries none; every other status is left as it is.
  A thrown value that escapes every error handler (Hono rethrows one that is not an `Error`) in such a request becomes the same 503, keeping the allowlisted headers the request had set.
- **The record.** The 503 reaches `nemar_api_errors` with the reason `d1-export`, `d1-reset` or `d1-overloaded`, counted under a cap of its own (the amendment of 2026-12-03 to ADR 0151, "Production logs are sampled at 0.2, and every server failure is recorded unsampled in Analytics Engine").
- **What a client may do.** A client may repeat an idempotent request (a `GET`, a read) after `Retry-After`.
  It must not blindly repeat a write: it checks whether the change happened first.
- **Where it runs.** The middleware `guardD1Requests`, second on the entry point's `app` after `recordServerErrors` and before the host fork, so the api, data, zarr and mcp hosts all get it; `guardD1Handlers` around the queue, email and scheduled handlers (retries only, no conversion); and `guardD1Rpc` in each `NemarApiRpc` method (retries only).
  The guarded `DB` is one object per raw binding per isolate, because three caches are keyed by the identity of `env.DB`.

## Consequences

- A backup export, a code-update reset or a dropped connection no longer reaches a reader as a 500: most reads succeed on a retry, and what still fails says when to try again.
  The CLI half (retrying a `GET` on a 503 with `Retry-After`) is a separate change in the same epic.
- A request may now take up to about 1.5 s longer before it answers, and a handler up to 10 s, spent only while D1 refuses.
- A write refused by an export fails even where a retry would have worked; that is the price of never running a write twice.
- Residuals:
  a D1 failure a middleware swallows (the rate limiter, cookie auth, `/notices`) followed by an unrelated 500 or 401 in the same request is labeled a D1 failure;
  a read D1 executed whose answer was lost is run again (harmless for a read);
  `overloaded` and the storage-timeout reset are not retried;
  an export takes many short locks (one table at a time), so a request may succeed between them;
  a handler's failure keeps its `exception:<name>` reason;
  a promise shared across requests (the in-flight refresh in `routes/compute/read.ts`, for one) runs in the state of the request that created it, so a second request that awaits it gets neither its retries nor the conversion;
  a route that swallows a D1 failure and answers a 404 or an empty 200 gets no 503 and no record.
- **The mcp host.** It gets the guarded D1 and its retries, but a tool call that still fails is not converted: the MCP protocol answers a tool's error as a JSON-RPC result with HTTP status 200, and only a 500 or a 401 is replaced.
- **Proven where.** Under workerd, with the deployed compatibility settings, a test holds the platform fact the guard stands on (an `AsyncLocalStorage` store reaches an awaited nested call and a `ctx.waitUntil` job after a timer), and the bundled Worker loads the module and serves every RPC method through the guard.
  A retried read and a 503 conversion inside workerd are not tested, because its local D1 cannot be made to return a transient text; they are proven under Bun only.

## Alternatives considered

- **Retry writes on `export` too:** the export text suggests the statement was refused before it ran, but Cloudflare documents neither the text nor that guarantee; a write run twice is worse than a write that fails and says so.
- **Fix each route's catch block:** about 1,000 call sites and many route-owned 500 bodies; a guard at the binding covers all of them, and the routes' own logic stays untouched because the guard rethrows the original error.
- **Answer every D1 failure with 503:** a SQL error or a constraint is a bug or a bad request, not a condition to wait out, and a `Retry-After` on it would send clients into a loop.
- **A fresh guarded `DB` per request:** simpler, but it would empty the key set's memo and the two compute caches keyed by the identity of `env.DB` on every request.

## Receipts

- #1508 (the diagnosis), #2698, #2475, #2124, #1995.
- Cloudflare, "Debug D1" (D1's error list and its retry of read-only queries): https://developers.cloudflare.com/d1/observability/debug-d1/ ; "Import and export data" (an export blocks other requests while it runs).
- `backend/test/d1-guard.test.ts` (through `worker.fetch`, with D1's own texts injected ahead of a real migrated D1, and a batch case on Miniflare's D1).

## Amendment 2026-12-07 (#1507, epic #2977): an unreadable version manifest on the data plane

The decision above was written for D1. The data plane had the same fault with S3: when a version manifest could not be read, `manifest.json`, a file, a directory listing and a HEAD answered 404 "Version not published", which a client reads as final.

- **What is transient.** A version manifest read that S3 could not answer: a 5xx (including 503 SlowDown), a network error, or a 403 whose signed retry could not be built or sent (missing or unusable Worker credentials; `signed-fallback-failed` in `backend/src/services/s3.ts`).
- **The 503.** `manifest.json`, a file `GET` or `HEAD`, and a directory listing (HTML or `?format=json`) answer 503 with `Retry-After: 30`, `Cache-Control: no-store`, the JSON body `{ "error": "Service Unavailable", "message": ..., "retry_after": 30 }` and the reason `s3-manifest-unavailable` (`manifestUnavailable` in `backend/src/routes/data.ts`), under a cap of its own (the amendment of the same date to ADR 0151).
  The API host's `GET /datasets/<id>/manifest/<version>` answers the same.
  Thirty seconds, not ten: an S3 or credentials fault does not pass in the time a D1 reset does, and every retry re-reads the manifest.
  Nothing here is retried inside the Worker, and no 503 is written to the Cache API.
- **What stays 404.** A manifest S3 reports missing (404); a 403 that survives the signed retry; and a manifest that is malformed or has no `files`. **The 403 case is superseded by the amendment of 2026-12-07 below: a surviving 403 now answers 503.**
  The one exception is the full file list route, `files.json.gz` (ADR 0172, "A version's full file list is built on first request and stored beside its manifest"): there the same malformed or file-less manifest answers 500 `full-list-refused`, because the list is refused rather than reported as a version that is not published.
  The surviving 403 stays a 404 because the Worker's credentials lack `s3:ListBucket`, so S3 answers a missing key with 403 (ADR 0141, item 3); reading it as transient would make every missing manifest a permanent 503 that clients retry forever, and would stop the manifest sweep, the doctor and the Neurobagel writer from ever finding a missing manifest. **Superseded by the amendment of 2026-12-07 below: a surviving 403 now answers 503.**
  It can be read as transient only once the owner grants a prefix-limited `s3:ListBucket`, which makes a missing key answer 404; that grant is an open owner question.
- **What degrades instead.** `metadata.json` still answers 200 without its BIDS index (ADR 0005), with `Cache-Control: no-store` while the digest is unavailable.
  The tombstone hint on a file 404 and the "removed since" footer of a directory page leave themselves out, as before.
- **Inside the service.** `getManifest` throws and `headManifestObject` answers `unavailable` for the unbuildable signed retry, as they already threw on a 5xx, so no caller reads that case as a missing manifest.

## Amendment 2026-12-07 (#2993): a signed S3 refusal is unavailable

Read-only IAM checks confirmed `s3:ListBucket` on the production and dev Worker buckets, so a signed 404 means the key is absent.
A 403 that survives a signed retry leaves the object unavailable.
The primary manifest, full file list, summary, records, page bundle and archive routes answer the refusal with 503, `Retry-After: 30` and `Cache-Control: no-store`.
Metadata, tombstone hints and removed-file footers use their existing degradation behavior.
The missing-manifest recovery checks leave a refused version alone, the page bundle emits no backfill signal for a refused summary, and the Neurobagel writer retries on a later run without a `manifest_absent` record.


## Amendment 2026-12-09: the data plane's CORS wraps the guard

`guardD1Requests` is now third on the entry point's `app`, after `recordServerErrors` and `dataUnavailableCors`, and still before the host fork.
`dataUnavailableCors` wraps the guard so a data-plane 503, including one the guard converts from a transient D1 failure and one from maintenance mode, carries `Access-Control-Allow-Origin: *`, exposes `Retry-After`, and drops `Access-Control-Allow-Credentials`, so a browser on any origin can read the status and retry.

## Amendment 2026-12-14 (#2950, contributor PR #3106): a short rate-limit refusal is waited out, writes included

NEMAR's rate limiter (`backend/src/middleware/rateLimit.ts`) refuses a request with 429 and a numeric `Retry-After` before the route runs, and a refused request writes nothing.
So the CLI's `request()` sends a request again, a write included, after a 429 whose `Retry-After` is a whole number of seconds from 0 to 30, at most twice.
A longer wait fails at once and prints the wait it was given; a 429 without a numeric `Retry-After` fails at once.
A route that answers 429 for a reason of its own (the resend cooldown of a publication request, the re-pull caps, an ORCID claim lock, the web sign-in limits) sends no `Retry-After`, so the client never repeats it; a route that has written anything before it answers 429 must not send one.
A caller with a retry ladder of its own (upload credential renewal, publication approval, the compute wait loop) opts out with `retryTransient: false`.
The rule for a 503 is unchanged: a write answered 503 is never sent again.
