/**
 * Archive build callback: POST /archive-ready, called by the archive-zip
 * workflow to record build state, with bounded auto-retry dispatch on
 * failure (epic #736). Bearer-token authed.
 *
 * Moved verbatim from routes/webhooks.ts (#905, epic #902); the only
 * intentional changes are import paths and the register-function wrapper.
 */

import { toBareVersionAnyCase } from "../../../../shared/contract/version.js";
import { isBeingMoved, parseStorageLocation } from "../../../../shared/storage-location.js";
import { timingSafeEqual } from "../../lib/constant-time.js";
import { ARCHIVE_SKIP_UPDATE_SQL, shouldSkipArchive } from "../../services/archive-policy.js";
import { MAX_ARCHIVE_RETRIES, decideArchiveRetry } from "../../services/archive-retry.js";
import { isValidDatasetId } from "../../services/datasetId.js";
import { getDatasetsToken } from "../../services/github-auth.js";
import { triggerArchiveGeneration } from "../../services/github.js";
import { resolveArchiveKey, s3OptionsFromEnv } from "../../services/s3.js";
import { type StorageLocationRow, storageRootOf } from "../../services/storage-root.js";
import type { Bindings } from "../../types/bindings.js";
import type { WebhookRouter } from "../webhooks/shared.js";

/**
 * POST /webhooks/archive-ready — callback from nemarDatasets/.github
 * `run-generate-archive.yml` once a dataset's downloadable zip archive has been
 * (re)built and uploaded to `s3://nemar/<id>/archives/<id>_v<version>.zip`
 * (#1491; older uploads used `<id>/archives/v<version>.zip`)
 * (epic #695, dashboard.nemar.org/observability). The workflow also deletes
 * every other object version under `<id>/archives/` after this callback
 * succeeds (#1518), so at most one archive exists per dataset going forward.
 *
 * Mirror of /zarr-ready: same shared `X-Webhook-Token` (NEMAR_WEBHOOK_TOKEN)
 * auth, records the latest-only archive state on the `datasets` row. No cache
 * purge: archives are served via a presigned S3 302 with `no-store` (data.ts),
 * so there is no shared edge object to invalidate.
 *
 * Responses: 200 once state is recorded; 400 for a bad body or a missing/unknown
 * `status` (deliberately STRICTER than /zarr-ready -- a missing status must NOT
 * silently mark an archive 'ready', which would poison the dashboard's
 * "% with archive"); 404 when the dataset isn't in D1 (surfaces a stale callback
 * to operators rather than swallowing it).
 *
 * Idempotent: replaying re-writes the same row state.
 */
interface ArchiveReadyBody {
  dataset_id: string;
  status?: "ready" | "failed" | "skipped";
  /** Bytes of the generated zip; persisted to datasets.archive_size on 'ready'. */
  size?: number;
  /** The published version the archive was built for (logged, not stored). */
  version?: string;
  error?: string;
  /** Why archive generation was skipped (status='skipped', #752). Persisted to
   *  datasets.archive_skip_reason; its presence is what marks a dataset
   *  "archive skipped" (archive_status stays NULL). */
  reason?: string;
  /** Completeness tally from the build (#1041). Sent by
   *  nemarDatasets/.github run-generate-archive.yml on 'ready'. All optional:
   *  archives built before that shipped, and the idempotent skip path where the
   *  stream script never ran, send none of them and leave the columns NULL
   *  ("not assessed"), which must NOT be read as "incomplete". */
  /** True when every declared file made it into the zip. */
  complete?: boolean;
  /** Annexed objects S3 reported missing, or that failed the size check. */
  absent?: number;
  /** Objects that could not be read for any other reason (403/5xx/throttle).
   *  A 'ready' callback should always carry 0 here -- the build fails and the
   *  zip is deleted otherwise -- so a non-zero value is logged as an anomaly. */
  unreadable?: number;
  /** Total files the version manifest declared. */
  declared?: number;
  /** Annexed objects successfully streamed into the zip. Not persisted
   *  (completeness is derived from absent+unreadable) but validated with its
   *  siblings, so a producer that mangles it is flagged, not ignored. */
  annexed?: number;
}

/** Non-negative integer or null; anything else (string, NaN, negative, float)
 *  is rejected so a malformed payload leaves the column NULL rather than
 *  poisoning it with a value the dashboard would render as fact. */
function countOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/** What the 'ready' branch writes to the completeness columns (#1041). */
export interface ArchiveCompleteness {
  /** 1 complete, 0 partial, null not assessed. */
  complete: number | null;
  absent: number | null;
  declared: number | null;
  /** Surfaced so the caller can flag the should-be-impossible ready+unreadable
   *  combination; not persisted (a 'ready' build has none by construction). */
  unreadable: number | null;
  /** Count fields that violate the producer's all-or-nothing contract: a bare
   *  name means the field was SENT but failed validation; "<name> missing"
   *  means it was omitted while sibling counts arrived. Empty when the payload
   *  carried a full tally or none at all. Either violation looks identical in
   *  the columns (null, COALESCE-preserving the prior verdict) but is a
   *  completely different event from the expected no-tally skip path: it means
   *  the producer is broken, and this array is the only signal. */
  malformed: string[];
}

/**
 * Derive the completeness columns from an archive-ready payload.
 *
 * `complete` is derived STRICTLY from the counts. The payload's own `complete`
 * boolean is deliberately not a fallback: `archive_absent_files` and
 * `archive_declared_files` are COALESCE-preserved from the previous build when
 * absent, so honouring a lone flag would write a fresh `archive_complete = 1`
 * next to a stale `archive_absent_files = 5` and produce a row that
 * contradicts itself depending on which column a consumer reads. A verdict is
 * only as trustworthy as the counts standing beside it, so with no counts the
 * honest answer is "not assessed". The producer always emits the counts and the
 * flag together from one stats file, so this costs nothing in practice.
 *
 * Everything null means "not assessed": an archive built before #1041 shipped,
 * or the idempotent skip path where the stream script never ran. Callers must
 * persist that as leave-alone, not as overwrite-with-null.
 */
export function deriveArchiveCompleteness(body: ArchiveReadyBody): ArchiveCompleteness {
  const absent = countOrNull(body.absent);
  const unreadable = countOrNull(body.unreadable);
  const declared = countOrNull(body.declared);
  const malformed: string[] = [];
  // annexed rides along in the same stats file; validated so a producer that
  // mangles it is flagged, but not load-bearing (completeness derives from
  // the three below) and so not part of the all-or-nothing set.
  const counts = [
    ["absent", body.absent],
    ["unreadable", body.unreadable],
    ["declared", body.declared],
  ] as const;
  for (const [name, raw] of [...counts, ["annexed", body.annexed] as const]) {
    if (raw !== undefined && countOrNull(raw) === null) malformed.push(name);
  }
  // The producer writes the three counts from one stats file, so they arrive
  // all together or (on the skip path) not at all. Some-but-not-all means a
  // workflow edit dropped fields; without this check that regression would be
  // indistinguishable from the legitimate no-tally path and go unnoticed
  // forever, since the columns silently stay "not assessed" either way.
  const present = counts.filter(([, raw]) => raw !== undefined).length;
  if (present > 0 && present < counts.length) {
    for (const [name, raw] of counts) {
      if (raw === undefined) malformed.push(`${name} missing`);
    }
  }
  const complete =
    absent !== null && unreadable !== null ? (absent + unreadable === 0 ? 1 : 0) : null;
  return { complete, absent, declared, unreadable, malformed };
}

/**
 * What the 'ready' branch persists. Exported so the completeness tests run
 * the production SQL, not a copy.
 *
 * Clear archive_skip_reason: a real zip now exists, so a stale skip from
 * an earlier (larger) version must not keep the UI on the direct-download
 * recipe (#752).
 *
 * COALESCE on archive_size AND the completeness columns so a callback that
 * carries no size or tally leaves prior values intact instead of blanking
 * them. That is the idempotent skip path (archive already existed, stream
 * script never ran): the existing archive's size and completeness are still
 * true of it, and overwriting with NULL would erase a known value (a real
 * zip whose size is now unknown) or downgrade a known state to "not
 * assessed".
 *
 * Removing the availability_report_at stamp marks the per-file report
 * stale so the availability-report sweep regenerates it: that stamp IS
 * the sweep's candidacy predicate (availabilityReportSweepWhere ->
 * `json_extract(sweep_stamps, '$.availability_report_at') IS NULL`), so
 * json_remove here is the whole enqueue (json_extract reads a removed
 * key as NULL, #1183). The json_set half of the same expression stamps
 * archive_checked_at; COALESCE guards the never-swept NULL column, on
 * which json_set alone would return NULL and drop the write.
 * Deliberately a stamp write and NOT a direct writeAvailabilityReport call:
 * that helper does a GitHub commit (createOrUpdateFile = a GET-sha + PUT
 * pair on raw fetch, with no rate-limit retry), and the sweep caps itself at
 * 30 per invocation (`AVAILABILITY_REPORT_SWEEP_MAX`) precisely because a
 * burst of those trips GitHub's secondary rate limit. Calling it per
 * callback would fan out unbounded writes on the shared GITHUB_ADMIN_PAT and
 * defeat the cap the sweep exists to enforce -- #1040's rebuild of 630
 * archives would do exactly that.
 */
export const ARCHIVE_READY_UPDATE_SQL = `UPDATE datasets
           SET archive_status = 'ready',
               archive_size = COALESCE(?, archive_size),
               archive_retry_count = 0,
               archive_skip_reason = NULL,
               archive_complete = COALESCE(?, archive_complete),
               archive_absent_files = COALESCE(?, archive_absent_files),
               archive_declared_files = COALESCE(?, archive_declared_files),
               sweep_stamps = json_remove(
                 json_set(COALESCE(sweep_stamps, '{}'), '$.archive_checked_at', datetime('now')),
                 '$.availability_report_at'
               )
           WHERE dataset_id = ?`;

/**
 * The dataset's most recently minted version, by the same "latest" rule
 * `PUBLIC_DATASET_VERSIONS_SQL` (data-router.ts) uses: `ORDER BY created_at
 * DESC`. Exported so the 'ready' guard below and its test run the identical
 * query rather than a second copy of the ordering rule.
 */
export const LATEST_DATASET_VERSION_SQL = `SELECT version FROM dataset_versions
    WHERE dataset_id = ?
 ORDER BY created_at DESC
    LIMIT 1`;

/**
 * Whether the archive of `version` is missing where the dataset is read from. Asked only of a dataset that
 * moved between its two places: for any other the archive job wrote where the row says, and nothing is asked
 * of S3.
 */
async function wroteWhereNobodyReads(
  env: Bindings,
  datasetId: string,
  version: string | undefined,
): Promise<boolean> {
  if (!version) return false;
  const row = await env.DB.prepare(
    `SELECT d.dataset_id, d.storage_location
       FROM datasets d
      WHERE d.dataset_id = ?
        AND (EXISTS (SELECT 1 FROM dataset_promotions p WHERE p.dataset_id = d.dataset_id)
             OR EXISTS (SELECT 1 FROM dataset_migrations m WHERE m.dataset_id = d.dataset_id))`,
  )
    .bind(datasetId)
    .first<StorageLocationRow>();
  if (row === null) return false;
  return (await resolveArchiveKey(s3OptionsFromEnv(env), storageRootOf(row), version)) === null;
}

export function registerArchiveReadyRoutes(webhooks: WebhookRouter): void {
  webhooks.post("/archive-ready", async (c) => {
    const token = c.req.header("X-Webhook-Token");
    const expectedToken = c.env.NEMAR_WEBHOOK_TOKEN ?? c.env.GITHUB_WEBHOOK_SECRET;
    if (!expectedToken) {
      console.error(
        "[archive-ready] no webhook secret configured (NEMAR_WEBHOOK_TOKEN/GITHUB_WEBHOOK_SECRET both unset or empty)",
      );
      return c.json({ error: "Invalid webhook token" }, 401);
    }
    if (!token || !timingSafeEqual(token, expectedToken)) {
      return c.json({ error: "Invalid webhook token" }, 401);
    }

    let body: ArchiveReadyBody;
    try {
      body = (await c.req.json()) as ArchiveReadyBody;
    } catch {
      return c.json({ error: "Invalid JSON in request body" }, 400);
    }

    if (typeof body.dataset_id !== "string" || !isValidDatasetId(body.dataset_id)) {
      return c.json({ error: "dataset_id must be a valid dataset id" }, 400);
    }
    // Require an explicit status: a missing/unknown value must not default to
    // 'ready' (that would mark a failed generation as having an archive).
    if (body.status !== "ready" && body.status !== "failed" && body.status !== "skipped") {
      return c.json({ error: "status must be 'ready', 'failed', or 'skipped'" }, 400);
    }
    const status = body.status;
    if (status === "failed" && body.error) {
      console.error(`[archive-ready] workflow failure dataset=${body.dataset_id}: ${body.error}`);
    }

    // Persist latest-only archive state. On failure keep the prior archive_size
    // (a failed rebuild shouldn't erase the last good zip's size) and only flip
    // the status + stamp checked_at. A 'failed' callback also drives the bounded
    // auto-retry (epic #736, Phase 3): re-dispatch generation while under the cap,
    // counting dispatches in archive_retry_count (reset to 0 on 'ready'). The
    // daily archiveRetrySweep is the backstop. See services/archive-retry.ts.
    let changed = 0;
    let retry: ReturnType<typeof decideArchiveRetry> | null = null;
    // The row's declared totals, carried from the 'failed' branch's read to the
    // retry dispatch below (#1514) so the workflow's preflight has a fallback
    // when the version manifest isn't publicly fetchable yet.
    let retryTotalBytes: number | null = null;
    let retryTotalFiles: number | null = null;
    // Set when a 'ready' callback names a version that is NOT the dataset's
    // latest (#1514 review): surfaced in the response body so the caller
    // (and anyone reading the workflow log) can tell a stale callback was
    // acknowledged but deliberately not applied, rather than silently
    // treated the same as a normal write.
    let notLatestVersion = false;
    // Set when a 'ready' callback is about a zip at a dataset's staged storage, which the dataset has left
    // since (ADR 0194): the job began before the promotion and may have run for hours.
    let elsewhere = false;
    try {
      if (status === "ready") {
        // Guard against a callback for an OLDER version clobbering the
        // latest version's numbers: a retry or re-dispatch that finishes
        // AFTER a newer build has already gone 'ready' must not overwrite
        // it with the older zip's size/completeness. Same "latest" rule
        // PUBLIC_DATASET_VERSIONS_SQL uses (ORDER BY created_at DESC). No
        // version on the callback, or no dataset_versions row yet for this
        // dataset, means there is nothing to contradict -> apply as before
        // (ADR 0012's fail-open: unknown means write, not withhold).
        //
        // Normalize both sides with the same `v`/`V`-stripping
        // version-doi.ts applies before storing/comparing a version
        // (#1514 review): a caller that sends "v1.0.0" must compare equal
        // to a stored bare "1.0.0", not be treated as a different, older
        // version.
        let isStaleVersion = false;
        if (body.version) {
          const reportedVersion = toBareVersionAnyCase(body.version);
          const latest = await c.env.DB.prepare(LATEST_DATASET_VERSION_SQL)
            .bind(body.dataset_id)
            .first<{ version: string }>();
          isStaleVersion = !!latest && toBareVersionAnyCase(latest.version) !== reportedVersion;
        }

        if (isStaleVersion) {
          notLatestVersion = true;
          // The UPDATE above is what normally tells us the dataset exists
          // (its affected-row count); skip it here, so check directly --
          // still needed to answer 404 vs. 200-not-applied correctly.
          const exists = await c.env.DB.prepare("SELECT 1 FROM datasets WHERE dataset_id = ?")
            .bind(body.dataset_id)
            .first();
          changed = exists ? 1 : 0;
          console.log(
            `[archive-ready] dataset=${body.dataset_id} 'ready' callback for version=${body.version} not applied: not the dataset's latest version`,
          );
        } else if (await wroteWhereNobodyReads(c.env, body.dataset_id, body.version)) {
          elsewhere = true;
          changed = 1;
          console.log(
            `[archive-ready] dataset=${body.dataset_id} 'ready' callback for version=${body.version} not applied: the dataset was moved since, and the archive is not in its storage`,
          );
        } else {
          const { complete, absent, declared, unreadable, malformed } =
            deriveArchiveCompleteness(body);
          // A real build whose tally arrived unparseable is NOT the same event as
          // the skip path that sends no tally, but the persisted row cannot tell
          // you apart: both leave the completeness columns COALESCE-preserved
          // while archive_checked_at is restamped unconditionally. (archive_size
          // is COALESCEd too: it is replaced only when the callback carries a
          // size, and kept otherwise.) So the row ends up advertising a
          // brand-new "checked just now" timestamp beside a verdict from an
          // older build.
          // Nothing else would ever surface that, so say it here.
          if (malformed.length > 0) {
            console.error(
              `[archive-ready] ANOMALY dataset=${body.dataset_id}: completeness tally violates the all-or-nothing contract (${malformed.join(", ")}); columns keep the PREVIOUS build's verdict while archive_checked_at advances`,
            );
          }
          // A 'ready' callback carrying unreadable>0 should be impossible: the
          // build exits non-zero and the wrapper deletes the zip in that case. If
          // it happens the classification logic has drifted, so say so loudly
          // rather than silently recording the archive as merely partial.
          if (unreadable !== null && unreadable > 0) {
            console.error(
              `[archive-ready] ANOMALY dataset=${body.dataset_id}: status=ready with unreadable=${unreadable}; the build should have failed and deleted the zip`,
            );
          }
          const result = await c.env.DB.prepare(ARCHIVE_READY_UPDATE_SQL)
            .bind(
              typeof body.size === "number" ? body.size : null,
              complete,
              absent,
              declared,
              body.dataset_id,
            )
            .run();
          changed = result.meta.changes ?? 0;
        }
      } else if (status === "skipped") {
        // Over the size/file-count policy (#752): the workflow built no zip and
        // steers users to direct download. Record the reason; leave archive_status
        // NULL (skipped is intentional, NOT a failed generation -> no auto-retry).
        // Reset archive_retry_count too (cross-epic with #736): a skip is a clean
        // state transition, so a prior failed-retry history must not block a future
        // auto-retry if the dataset later shrinks and a `failed` arrives.
        const result = await c.env.DB.prepare(ARCHIVE_SKIP_UPDATE_SQL)
          .bind(body.reason ?? "archive skipped (size policy)", body.dataset_id)
          .run();
        changed = result.meta.changes ?? 0;
      } else {
        // status === "failed". Read the current dispatch count AND the row's
        // declared size (#1514): a dataset that has grown past the archive
        // policy since its last good build must not auto-retry into another
        // doomed, oversized run just because this callback says 'failed' --
        // the dispatcher applies the same policy the workflow's own preflight
        // would, and skips instead.
        const row = await c.env.DB.prepare(
          "SELECT archive_retry_count, file_size, total_files, storage_location FROM datasets WHERE dataset_id = ?",
        )
          .bind(body.dataset_id)
          .first<{
            storage_location: string;
            archive_retry_count: number;
            file_size: number | null;
            total_files: number | null;
          }>();
        const sizePolicy = shouldSkipArchive({
          totalBytes: row?.file_size,
          totalFiles: row?.total_files,
        });
        if (sizePolicy.skip) {
          // Over policy right now: record the skip with the exact statement
          // the 'skipped' branch above runs, and leave `retry` null so the
          // dispatch block below is a no-op. A dataset in this state is
          // never both 'failed' and over-policy at once -- skip supersedes.
          const result = await c.env.DB.prepare(ARCHIVE_SKIP_UPDATE_SQL)
            .bind(sizePolicy.reason, body.dataset_id)
            .run();
          changed = result.meta.changes ?? 0;
          console.log(
            `[archive-ready] dataset=${body.dataset_id} 'failed' callback superseded by size policy: ${sizePolicy.reason}`,
          );
        } else {
          // The count is NOT advanced here -- it is incremented only after a
          // successful dispatch (in the waitUntil below), so a failed dispatch
          // can't consume a retry slot. Matches archiveRetrySweep's
          // dispatch-then-increment order.
          // A job started while the dataset's files are being moved refuses to write, by design (ADR 0194).
          // That is no failure to try again, or to count: the move clears the archive's state at its end.
          if (row === null || !isBeingMoved(parseStorageLocation(row.storage_location))) {
            retry = decideArchiveRetry("failed", row?.archive_retry_count ?? 0, body.version);
          }
          retryTotalBytes = row?.file_size ?? null;
          retryTotalFiles = row?.total_files ?? null;
          const result = await c.env.DB.prepare(
            `UPDATE datasets
             SET archive_status = 'failed',
                 sweep_stamps = json_set(COALESCE(sweep_stamps, '{}'), '$.archive_checked_at', datetime('now'))
             WHERE dataset_id = ?`,
          )
            .bind(body.dataset_id)
            .run();
          changed = result.meta.changes ?? 0;
        }
      }
    } catch (err) {
      console.error(
        `[archive-ready] D1 update failed dataset=${body.dataset_id}:`,
        err instanceof Error ? err.message : String(err),
      );
      return c.json({ error: "Failed to record archive state" }, 500);
    }

    // A callback for a dataset that isn't in D1 (deleted, or never registered)
    // matches zero rows and persists nothing. Surface it as a 404 instead of a
    // silent 200 -- mirrors the zarr-ready / prescreen-result guards.
    if (changed === 0) {
      console.error(
        `[archive-ready] UPDATE matched 0 rows dataset=${body.dataset_id} status=${status} -- not in D1`,
      );
      return c.json({ error: "Dataset not found" }, 404);
    }

    // Bounded auto-retry: re-dispatch a fresh archive build, fire-and-forget via
    // waitUntil (the same pattern as the other callbacks' post-write side
    // effects) so a slow
    // GitHub /dispatches call can't delay or time out the workflow's callback. The
    // retry-count increment happens HERE, only after a successful dispatch
    // (mirrors archiveRetrySweep) -- a failed dispatch (GitHub 422 / rate-limit)
    // must not consume a retry slot, which would otherwise exhaust the cap without
    // ever running an archive. Phase 2 deletes the partial on failure, so no force.
    if (retry?.retry && body.version) {
      const retryDatasetId = body.dataset_id;
      const retryVersion = body.version;
      const retryAttempt = retry.nextCount;
      c.executionCtx.waitUntil(
        (async () => {
          try {
            const pat = await getDatasetsToken(c.env);
            await triggerArchiveGeneration(retryDatasetId, retryDatasetId, retryVersion, pat, {
              s3Bucket: c.env.S3_BUCKET,
              callbackBaseUrl: c.env.API_BASE_URL,
              totalBytes: retryTotalBytes,
              totalFiles: retryTotalFiles,
            });
            await c.env.DB.prepare(
              "UPDATE datasets SET archive_retry_count = ? WHERE dataset_id = ?",
            )
              .bind(retryAttempt, retryDatasetId)
              .run();
            console.log(
              `[archive-ready] auto-retry dispatched dataset=${retryDatasetId} version=${retryVersion} attempt=${retryAttempt}/${MAX_ARCHIVE_RETRIES}`,
            );
          } catch (err) {
            console.error(
              `[archive-ready] auto-retry dispatch failed dataset=${retryDatasetId} (retry slot not consumed):`,
              err instanceof Error ? err.message : String(err),
            );
          }
        })(),
      );
    }

    console.log(
      `[archive-ready] dataset=${body.dataset_id} status=${status} size=${body.size ?? "?"} version=${body.version ?? "?"} complete=${body.complete ?? "?"} absent=${body.absent ?? "?"}${retry ? ` retry=${retry.reason} count=${retry.nextCount}` : ""}${notLatestVersion ? " applied=false (not latest version)" : ""}`,
    );

    return c.json({
      ok: true,
      dataset_id: body.dataset_id,
      status,
      ...(notLatestVersion
        ? { applied: false, reason: "version is not the dataset's latest" }
        : {}),
      ...(elsewhere
        ? { applied: false, reason: "the archive is not in the dataset's storage any more" }
        : {}),
    });
  });
}
