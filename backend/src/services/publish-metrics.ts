/**
 * Time to publish and fleet availability for OpenNeuro mirrors (epic #2713, issue #2717).
 *
 * The goal these figures measure: every in-scope OpenNeuro dataset is public on NEMAR within 24
 * hours of its OpenNeuro snapshot. One service computes them, and every reader takes them from
 * here: `GET /admin/imports/publish-metrics` (and `nemar admin import metrics`), the public
 * `GET /stats/openneuro-mirror`, and the weekly import summary.
 *
 * ## Time to publish
 *
 * For a mirror's FIRST import: `approved_at` of its first published publication request, minus the
 * moment its snapshot's clock started ({@link clockStartMs}). The clock starts at the snapshot's
 * OpenNeuro `created`, unless the dataset came into scope late: then at the first discovery scan
 * that saw it (`openneuro_snapshot_times`, migration 0183). "Came into scope late" is proven by a
 * recorded scan (`openneuro_discovery_scans`) between `created` and `first_seen_at` that did not
 * return it; without one, the scans in between failed or did not run, and a late `first_seen_at`
 * would only shorten the measured time. The snapshot is the tag the mirror's first version records
 * (`dataset_versions.source_version`).
 *
 * - **Unknown is never zero** (ADR 0054). No snapshot row, no `created`, no tag on the first
 *   version, or a publication before the clock started: each is counted as `unknown`, and never
 *   enters the median or the 90th percentile.
 * - **The backlog is its own bucket.** A snapshot created before the first discovery scan that
 *   recorded snapshot times (the release of this measurement) belongs to the backlog. It is
 *   counted apart and never enters the median or the 90th percentile, because its wait says
 *   nothing about the pipeline as it now is.
 * - **Re-pulls are counted, not timed.** A new version of a mirror files no publication request,
 *   and is out of the 24-hour goal while the re-pull switches are off (ADR 0111).
 *
 * ## Misses
 *
 * A miss is a first import published more than 24 hours after its clock started, or a snapshot
 * NEMAR has seen that is still not public 24 hours after its clock started. An open miss carries a
 * cause ({@link missCause}). Whether a source is still open is decided per dataset row
 * ({@link isOpen}), so a withdrawn old mirror does not hide a re-import that is stuck.
 *
 * ## Availability
 *
 * From `dataset_availability`, which the availability report writes whenever it commits its JSON
 * (and backfills from committed reports). The age of those figures is stated (median and oldest),
 * so a stale figure reads as stale. It does not replace `datasets.data_complete`.
 *
 * ## Older mirrors
 *
 * A mirror imported before discovery recorded snapshot times has no row. {@link backfillSnapshotTimes}
 * reads at most {@link SNAPSHOT_BACKFILL_MAX} of them per run through the snapshot reader
 * (`openneuro-snapshots.ts`), least recently tried first. OpenNeuro's `snapshots` field takes no
 * arguments and is not paginated (introspected 2026-12-03), so a tag missing from a list that was
 * read is final: it is recorded with no `created` and stays unknown. A read that failed records
 * nothing and is asked again later: a failed read is never a verdict (ADR 0053's sweep rule).
 * Discovery itself never imports the snapshot reader: discovery stays id-only (ADR 0111).
 *
 * The shapes are declared in `shared/contract/publish-metrics.ts`; the Markdown section the reports
 * print is `publish-metrics-section.ts`.
 */

import {
  type AvailabilityFigures,
  type Deciles,
  MISS_CAUSES,
  type MissCause,
  type OpenMiss,
  type PublishBuckets,
  type PublishMetrics,
  type SnapshotBackfillResult,
} from "../../../shared/contract/publish-metrics.js";
import { isScreenState, screenGate } from "../../../shared/identifier-screen-report.js";
import { OPENNEURO_MIRROR_LAG_MARKER } from "../../../shared/import-markers.js";
import { SYSTEM_USER_ID } from "../lib/constants";
import type { Bindings } from "../types/bindings.js";
import { parseSqliteUtc } from "./auto-import.js";
import {
  type HeldCause,
  type HeldRow,
  IMPORTER_HELD_IN_ATTEMPT_SQL,
  heldCauseOf,
} from "./import-auto-ack.js";
import { OPENNEURO_UPSTREAM_MARKER } from "./import-recovery.js";
import { readUpstreamSnapshots } from "./openneuro-snapshots.js";

export { MISS_CAUSES, type MissCause, type PublishMetrics, type SnapshotBackfillResult };

/** The goal: public within this many hours of the snapshot. */
export const PUBLISH_TARGET_HOURS = 24;
/** The fast bucket's upper bound. */
export const PUBLISH_FAST_HOURS = 6;
/** The window the buckets, the median and the 90th percentile cover. */
export const PUBLISH_WINDOW_DAYS = 30;
/** Older mirrors whose snapshot is read from OpenNeuro per run, at most. */
export const SNAPSHOT_BACKFILL_MAX = 50;
/** Below this, a dataset is "under 90 percent" available. */
export const AVAILABILITY_LOW_PCT = 0.9;

const HOUR_MS = 3_600_000;

/** Publication request statuses that are neither finished nor refused. */
const OPEN_REQUEST_STATUSES = ["requested", "approving", "blocked"] as const;

/** A managed OpenNeuro mirror: the predicate discovery's dedup uses, minus withdrawn and sandbox rows. */
const MIRROR_WHERE = `d.source = 'openneuro' AND d.source_id IS NOT NULL
     AND d.owner_user_id != ${SYSTEM_USER_ID}
     AND d.withdrawn_at IS NULL
     AND (d.is_sandbox = 0 OR d.is_sandbox IS NULL)`;

/** The id of a dataset's first version: the oldest row, the id breaking a tie. */
const FIRST_VERSION_ID = `(SELECT fv.id FROM dataset_versions fv
       WHERE fv.dataset_id = d.dataset_id
       ORDER BY fv.created_at ASC, fv.id ASC LIMIT 1)`;

/**
 * One row per mirror: its first version's tag, its first publication, and its visibility.
 *
 * `+pr.status`, here and below: the plus keeps SQLite off `idx_pub_req_status`, which it otherwise takes
 * over the dataset's index and then reads every published request for every mirror. D1 bills rows read.
 */
export const PUBLISH_METRICS_MIRRORS_SQL = `SELECT d.dataset_id, d.source_id, d.visibility,
       (SELECT v.source_version FROM dataset_versions v WHERE v.id = ${FIRST_VERSION_ID}) AS first_tag,
       (SELECT MIN(pr.approved_at) FROM publication_requests pr
         WHERE pr.dataset_id = d.dataset_id AND +pr.status = 'published') AS approved_at
  FROM datasets d
 WHERE ${MIRROR_WHERE}`;

export const PUBLISH_METRICS_SNAPSHOTS_SQL =
  "SELECT source_id, tag, created_at, first_seen_at FROM openneuro_snapshot_times";

/**
 * Every OpenNeuro import job, oldest first: a source can hold more than one (one per dataset id),
 * and the reader keeps the newest per source, preferring the job of the mirror's own dataset.
 */
export const PUBLISH_METRICS_JOBS_SQL = `SELECT source_id, dataset_id, status, last_error, updated_at
  FROM import_jobs WHERE source = 'openneuro'
 ORDER BY id ASC`;

/** Every recorded discovery scan, oldest first. */
export const PUBLISH_METRICS_SCANS_SQL =
  "SELECT scanned_at FROM openneuro_discovery_scans ORDER BY scanned_at ASC";

/**
 * Every OpenNeuro dataset row, withdrawn and sandbox rows included, with whether it was published:
 * what {@link isOpen} decides from, one row at a time.
 */
export const PUBLISH_METRICS_SOURCE_ROWS_SQL = `SELECT d.dataset_id, d.source_id, d.visibility, d.withdrawn_at,
       (d.is_sandbox IS NOT NULL AND d.is_sandbox != 0) AS sandbox,
       EXISTS (SELECT 1 FROM publication_requests pr
                WHERE pr.dataset_id = d.dataset_id AND +pr.status = 'published') AS published
  FROM datasets d
 WHERE d.source = 'openneuro' AND d.source_id IS NOT NULL
   AND d.owner_user_id != ${SYSTEM_USER_ID}`;

/**
 * Open publication requests of mirrors, newest first, with the import job the release reads; and a
 * mirror's newest request when the importer held it in the current attempt (a denied request the
 * held list names `scrub-needed`), so its miss carries the same cause the held list gives.
 */
export const PUBLISH_METRICS_OPEN_REQUESTS_SQL = `SELECT pr.dataset_id, pr.status, pr.identifier_screen_status,
       pr.identifier_screen_report, pr.identifier_screen_at, pr.identifier_screen_ack_at,
       pr.block_reason, pr.held_cause, pr.held_detail, pr.held_at,
       j.status AS job_status, j.data_verified_commit, j.attempt_started_at
  FROM publication_requests pr
  JOIN datasets d ON d.dataset_id = pr.dataset_id
  LEFT JOIN import_jobs j ON j.dataset_id = pr.dataset_id
 WHERE ${MIRROR_WHERE}
   AND (pr.status IN (${OPEN_REQUEST_STATUSES.map((s) => `'${s}'`).join(", ")})
        OR (${IMPORTER_HELD_IN_ATTEMPT_SQL}
            AND pr.id = (SELECT MAX(p2.id) FROM publication_requests p2
                          WHERE p2.dataset_id = pr.dataset_id)))
 ORDER BY pr.id DESC`;

/** Versions of mirrors created in the window that are not the mirror's first: the re-pulls. */
export const PUBLISH_METRICS_REPULLS_SQL = `SELECT COUNT(*) AS n
  FROM dataset_versions v
  JOIN datasets d ON d.dataset_id = v.dataset_id
 WHERE ${MIRROR_WHERE}
   AND (?2 = 0 OR d.visibility = 'public')
   AND v.created_at >= ?1
   AND v.id != ${FIRST_VERSION_ID}`;

/** Every mirror with its availability summary, if the report has ever written one. */
export const PUBLISH_METRICS_AVAILABILITY_SQL = `SELECT d.dataset_id, d.visibility,
       a.complete, a.pct_bytes, a.generated_at
  FROM datasets d
  LEFT JOIN dataset_availability a ON a.dataset_id = d.dataset_id
 WHERE ${MIRROR_WHERE}`;

/**
 * Mirrors whose first version names a tag that has no snapshot row yet: never tried first, then
 * the least recently tried, so a block of ids OpenNeuro keeps failing on cannot hold every run.
 */
export const SNAPSHOT_BACKFILL_CANDIDATES_SQL = `SELECT m.source_id, m.tag
  FROM (SELECT d.dataset_id, d.source_id,
               (SELECT v.source_version FROM dataset_versions v WHERE v.id = ${FIRST_VERSION_ID}) AS tag
          FROM datasets d
         WHERE ${MIRROR_WHERE}) m
  LEFT JOIN openneuro_snapshot_backfill_attempts a
         ON a.source_id = m.source_id AND a.tag = m.tag
 WHERE m.tag IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM openneuro_snapshot_times s
                    WHERE s.source_id = m.source_id AND s.tag = m.tag)
 ORDER BY a.attempted_at IS NOT NULL, a.attempted_at ASC, m.dataset_id
 LIMIT ?`;

/** A mirror asked about with no answer: tried last next time. */
export const SNAPSHOT_BACKFILL_ATTEMPT_SQL = `INSERT INTO openneuro_snapshot_backfill_attempts (source_id, tag, attempted_at)
  VALUES (?, ?, ?)
  ON CONFLICT (source_id, tag) DO UPDATE SET attempted_at = excluded.attempted_at`;

/** A backfilled row: no scan saw it, so `first_seen_at` stays NULL. Never overwrites a row. */
export const SNAPSHOT_BACKFILL_INSERT_SQL = `INSERT INTO openneuro_snapshot_times (source_id, tag, created_at, first_seen_at)
  VALUES (?, ?, ?, NULL)
  ON CONFLICT (source_id, tag) DO NOTHING`;

interface SnapshotRow {
  source_id: string;
  tag: string;
  created_at: string | null;
  first_seen_at: string | null;
}

interface MirrorRow {
  dataset_id: string;
  source_id: string;
  visibility: string;
  first_tag: string | null;
  approved_at: string | null;
}

/** Is there a recorded scan at or after `from` and before `to`? `scans` ascending. */
export function scanBetween(scans: readonly number[], from: number, to: number): boolean {
  let lo = 0;
  let hi = scans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((scans[mid] as number) < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < scans.length && (scans[lo] as number) < to;
}

/**
 * When a snapshot's clock started. Null when `created` is unknown.
 *
 * At `first_seen_at` only when the dataset came into scope late: a recorded scan between `created`
 * and `first_seen_at` ran completely and did not return it. With no recorded scan in between, the
 * scans failed or did not run, and `first_seen_at` is late for NEMAR's reasons, so the clock
 * starts at `created`. A backfilled row has no `first_seen_at` and starts at `created`.
 */
export function clockStartMs(
  row: SnapshotRow | undefined,
  scans: readonly number[],
): number | null {
  if (!row) return null;
  const created = parseSqliteUtc(row.created_at);
  if (created === null) return null;
  const seen = parseSqliteUtc(row.first_seen_at);
  if (seen === null || seen <= created) return created;
  return scanBetween(scans, created, seen) ? seen : created;
}

/**
 * Held causes that are not the screen's hold: BIDS validation, a finding no rule covers (the
 * screen state already says so when it is the screen's), a release gate, and nothing yet.
 */
const NOT_SCREEN_HOLDS: ReadonlySet<HeldCause> = new Set<HeldCause>([
  "bids-pending",
  "bids-failed",
  "no-rule",
  "release-gate",
  "pending",
]);

/**
 * Why a snapshot is still not public 24 hours after its clock started. The order is the order a
 * person would look: a request held by the identifier screen first, then what the import's last
 * error says, then whether anything was dispatched at all. The request's own held cause (ADR 0157)
 * is carried on the miss beside this (`held_cause`), and one about the screen's verdict or what it
 * covers is a screen hold here too; the others ({@link NOT_SCREEN_HOLDS}) leave the order above to
 * decide.
 */
export function missCause(args: {
  hasMirror: boolean;
  importStatus: string | null;
  lastError: string | null;
  openRequest: { identifierScreenStatus: string | null; heldCause?: HeldCause | null } | null;
}): MissCause {
  // Held only by a screen state that does not clear the request: a clean, dates-only or
  // no-recordings verdict is not a hold, and a stored value that is not a state is not trusted.
  const screen = args.openRequest?.identifierScreenStatus ?? null;
  if (screen !== null && (!isScreenState(screen) || screenGate(screen) !== "clear")) {
    return "held-for-screen";
  }
  const held = args.openRequest?.heldCause ?? null;
  if (held !== null && !NOT_SCREEN_HOLDS.has(held)) return "held-for-screen";
  if (args.lastError?.includes(OPENNEURO_UPSTREAM_MARKER)) return "upstream-inaccessible";
  if (args.lastError?.includes(OPENNEURO_MIRROR_LAG_MARKER)) return "mirror-lag";
  if (args.importStatus === "quarantined") return "quarantined";
  if (args.importStatus === null && !args.hasMirror) return "not-yet-dispatched";
  return "unknown";
}

/** The q-quantile of ascending `sorted` by linear interpolation; null for an empty list. */
export function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (pos - lo);
}

function round2(n: number | null): number | null {
  return n === null ? null : Math.round(n * 100) / 100;
}

function emptyCauses(): Record<MissCause, number> {
  return Object.fromEntries(MISS_CAUSES.map((c) => [c, 0])) as Record<MissCause, number>;
}

/** A JS instant in SQLite's `datetime()` shape, which `dataset_versions.created_at` is written in. */
function toSqliteUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * The figures. `publicOnly` is the public route's view: only mirrors that are public now, and no
 * open misses (they are about datasets that are not public). Reads D1 only; never asks OpenNeuro.
 */
export async function computePublishMetrics(
  db: D1Database,
  opts: { now?: Date; publicOnly?: boolean } = {},
): Promise<PublishMetrics> {
  const nowMs = (opts.now ?? new Date()).getTime();
  const publicOnly = opts.publicOnly === true;
  const windowStartMs = nowMs - PUBLISH_WINDOW_DAYS * 86_400_000;

  const [mirrorRes, snapRes, scanRes, availRes, repullRow] = await Promise.all([
    db.prepare(PUBLISH_METRICS_MIRRORS_SQL).all<MirrorRow>(),
    db.prepare(PUBLISH_METRICS_SNAPSHOTS_SQL).all<SnapshotRow>(),
    db.prepare(PUBLISH_METRICS_SCANS_SQL).all<{ scanned_at: string }>(),
    db.prepare(PUBLISH_METRICS_AVAILABILITY_SQL).all<{
      dataset_id: string;
      visibility: string;
      complete: number | null;
      pct_bytes: number | null;
      generated_at: string | null;
    }>(),
    db
      .prepare(PUBLISH_METRICS_REPULLS_SQL)
      .bind(toSqliteUtc(windowStartMs), publicOnly ? 1 : 0)
      .first<{ n: number }>(),
  ]);
  // D1 can answer success with null results; reading that as an empty fleet would report zeros.
  if (
    !mirrorRes.results ||
    !snapRes.results ||
    !scanRes.results ||
    !availRes.results ||
    !repullRow
  ) {
    throw new Error("publish metrics: D1 returned no results");
  }
  const scans = scanRes.results
    .map((r) => parseSqliteUtc(r.scanned_at))
    .filter((t): t is number => t !== null)
    .sort((a, b) => a - b);
  const allMirrors = mirrorRes.results;
  const mirrors = publicOnly ? allMirrors.filter((m) => m.visibility === "public") : allMirrors;

  const snapshots = new Map<string, SnapshotRow[]>();
  let epochMs: number | null = null;
  for (const row of snapRes.results) {
    const list = snapshots.get(row.source_id) ?? [];
    list.push(row);
    snapshots.set(row.source_id, list);
    const seen = parseSqliteUtc(row.first_seen_at);
    if (seen !== null && (epochMs === null || seen < epochMs)) epochMs = seen;
  }
  const isBacklog = (row: SnapshotRow): boolean => {
    const created = parseSqliteUtc(row.created_at);
    // Before any scan recorded a time, everything is backlog.
    return epochMs === null || (created !== null && created < epochMs);
  };

  // ---- First imports published in the window. ----
  const buckets: PublishBuckets = { under_6h: 0, "6h_to_24h": 0, over_24h: 0, unknown: 0 };
  const hours: number[] = [];
  let backlogPublished = 0;
  for (const m of mirrors) {
    const approved = parseSqliteUtc(m.approved_at);
    if (approved === null || approved < windowStartMs) continue;
    const row =
      m.first_tag === null
        ? undefined
        : snapshots.get(m.source_id)?.find((s) => s.tag === m.first_tag);
    const start = clockStartMs(row, scans);
    if (row && start !== null && isBacklog(row)) {
      backlogPublished++;
      continue;
    }
    // A publication before its clock started cannot be a time to publish: unknown, not zero.
    if (start === null || approved < start) {
      buckets.unknown++;
      continue;
    }
    const h = (approved - start) / HOUR_MS;
    hours.push(h);
    if (h < PUBLISH_FAST_HOURS) buckets.under_6h++;
    else if (h <= PUBLISH_TARGET_HOURS) buckets["6h_to_24h"]++;
    else buckets.over_24h++;
  }
  hours.sort((a, b) => a - b);

  // ---- Open: seen, and still not public. Admin view only. ----
  let open: PublishMetrics["open"] = null;
  if (!publicOnly) {
    const [jobRes, reqRes, rowRes] = await Promise.all([
      db.prepare(PUBLISH_METRICS_JOBS_SQL).all<JobRow>(),
      db.prepare(PUBLISH_METRICS_OPEN_REQUESTS_SQL).all<HeldRow>(),
      db.prepare(PUBLISH_METRICS_SOURCE_ROWS_SQL).all<SourceRow>(),
    ]);
    if (!jobRes.results || !reqRes.results || !rowRes.results) {
      throw new Error("publish metrics: D1 returned no results");
    }
    // Oldest first, so a later job replaces an earlier one: the newest wins.
    const jobsBySource = new Map<string, JobRow[]>();
    const jobByDataset = new Map<string, JobRow>();
    for (const j of jobRes.results) {
      jobsBySource.set(j.source_id, [...(jobsBySource.get(j.source_id) ?? []), j]);
      jobByDataset.set(j.dataset_id, j);
    }
    const openRequests = new Map<
      string,
      { identifierScreenStatus: string | null; heldCause: HeldCause | null }
    >();
    for (const r of reqRes.results) {
      // Newest first, so the first seen is the one that counts. A request in flight
      // (`approving`) is not held, so it names no cause.
      if (!openRequests.has(r.dataset_id)) {
        openRequests.set(r.dataset_id, {
          identifierScreenStatus: r.identifier_screen_status,
          heldCause: r.status === "approving" ? null : heldCauseOf(r),
        });
      }
    }
    const rowsBySource = new Map<string, SourceRow[]>();
    for (const r of rowRes.results) {
      rowsBySource.set(r.source_id, [...(rowsBySource.get(r.source_id) ?? []), r]);
    }
    const mirrorBySource = new Map(allMirrors.map((m) => [m.source_id, m]));

    const misses: OpenMiss[] = [];
    const byCause = emptyCauses();
    let withinTarget = 0;
    let unknownStart = 0;
    const sources = new Set<string>([...snapshots.keys(), ...allMirrors.map((m) => m.source_id)]);
    for (const sourceId of sources) {
      const jobs = jobsBySource.get(sourceId) ?? [];
      if (!isOpen(rowsBySource.get(sourceId) ?? [], jobs)) continue;
      const mirror = mirrorBySource.get(sourceId) ?? null;
      // The earliest clock among the snapshots NEMAR has seen for this source: it has been
      // waiting since then, whichever tag is eventually imported.
      let earliest: { row: SnapshotRow; start: number } | null = null;
      for (const row of snapshots.get(sourceId) ?? []) {
        const start = clockStartMs(row, scans);
        if (start !== null && (earliest === null || start < earliest.start)) {
          earliest = { row, start };
        }
      }
      if (earliest === null) {
        unknownStart++;
        continue;
      }
      const waited = (nowMs - earliest.start) / HOUR_MS;
      if (waited <= PUBLISH_TARGET_HOURS) {
        withinTarget++;
        continue;
      }
      // The live mirror's own job when it has one, else the newest job of the source.
      const job = (mirror ? jobByDataset.get(mirror.dataset_id) : undefined) ?? jobs.at(-1) ?? null;
      const openRequest = mirror ? (openRequests.get(mirror.dataset_id) ?? null) : null;
      const cause = missCause({
        hasMirror: mirror !== null,
        importStatus: job?.status ?? null,
        lastError: job?.last_error ?? null,
        openRequest,
      });
      byCause[cause]++;
      misses.push({
        source_id: sourceId,
        dataset_id: mirror?.dataset_id ?? job?.dataset_id ?? null,
        tag: earliest.row.tag,
        snapshot_created_at: earliest.row.created_at as string,
        clock_started_at: new Date(earliest.start).toISOString(),
        hours_waiting: round2(waited) as number,
        cause,
        held_cause: openRequest?.heldCause ?? null,
        backlog: isBacklog(earliest.row),
      });
    }
    misses.sort((a, b) => b.hours_waiting - a.hours_waiting);
    open = {
      misses,
      misses_by_cause: byCause,
      within_target: withinTarget,
      unknown_start: unknownStart,
    };
  }

  // ---- Availability. ----
  const availRows = publicOnly
    ? availRes.results.filter((r) => r.visibility === "public")
    : availRes.results;
  const availability: AvailabilityFigures = {
    mirrors: availRows.length,
    complete: 0,
    under_90_pct: 0,
    incomplete_90_pct_or_more: 0,
    unknown: 0,
    pct_bytes_deciles: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] satisfies Deciles,
    generated_at_age_hours: { median: null, oldest: null },
  };
  const ages: number[] = [];
  for (const r of availRows) {
    const generated = parseSqliteUtc(r.generated_at);
    if (generated !== null) ages.push(Math.max(0, (nowMs - generated) / HOUR_MS));
    if (r.pct_bytes !== null) {
      const decile = Math.min(9, Math.max(0, Math.floor(r.pct_bytes * 10)));
      availability.pct_bytes_deciles[decile]++;
    }
    if (r.complete === 1) availability.complete++;
    else if (r.complete === null || r.pct_bytes === null) availability.unknown++;
    else if (r.pct_bytes < AVAILABILITY_LOW_PCT) availability.under_90_pct++;
    else availability.incomplete_90_pct_or_more++;
  }
  ages.sort((a, b) => a - b);
  availability.generated_at_age_hours = {
    median: round2(quantile(ages, 0.5)),
    oldest: round2(ages.length === 0 ? null : (ages[ages.length - 1] as number)),
  };

  return {
    generated_at: new Date(nowMs).toISOString(),
    window_days: PUBLISH_WINDOW_DAYS,
    target_hours: PUBLISH_TARGET_HOURS,
    measured_since: epochMs === null ? null : new Date(epochMs).toISOString(),
    first_imports: {
      buckets,
      median_hours: round2(quantile(hours, 0.5)),
      p90_hours: round2(quantile(hours, 0.9)),
      backlog_published: backlogPublished,
    },
    repull_versions: repullRow.n,
    open,
    availability,
  };
}

interface JobRow {
  source_id: string;
  dataset_id: string;
  status: string;
  last_error: string | null;
  updated_at: string | null;
}

interface SourceRow {
  dataset_id: string;
  source_id: string;
  visibility: string;
  withdrawn_at: string | null;
  sandbox: number;
  published: number;
}

/**
 * Is a source still waiting to be public? Decided one dataset row at a time:
 *
 * - a live row (not withdrawn, not sandbox) that is public or has a published request: done;
 * - any other live row: open;
 * - only withdrawn or sandbox rows: open only if an import job for the source came after them (a
 *   job for another dataset id, or one updated after the row's withdrawal), which is a re-import
 *   that has not finished; otherwise the withdrawal is the decision, and it is not a miss;
 * - no row at all: open (seen upstream, not imported).
 */
export function isOpen(rows: readonly SourceRow[], jobs: readonly JobRow[]): boolean {
  const live = rows.filter((r) => r.withdrawn_at === null && !r.sandbox);
  if (live.some((r) => r.visibility === "public" || r.published)) return false;
  if (live.length > 0) return true;
  if (rows.length === 0) return true;
  return jobs.some((j) => {
    const row = rows.find((r) => r.dataset_id === j.dataset_id);
    if (!row) return true;
    const withdrawn = parseSqliteUtc(row.withdrawn_at);
    const updated = parseSqliteUtc(j.updated_at);
    return withdrawn !== null && updated !== null && updated > withdrawn;
  });
}

/**
 * Backfill the snapshot time of up to `limit` mirrors that predate discovery's recording, through
 * the snapshot reader, least recently tried first. A failed read records no verdict (ADR 0053's
 * sweep rule: an infrastructure error never stamps one), only the attempt, so the mirror goes to
 * the back of the line and is asked again. A write that fails part-way is counted as an error for
 * that mirror, and the mirrors already written stay written and counted.
 */
export async function backfillSnapshotTimes(
  env: Pick<Bindings, "DB" | "ENVIRONMENT" | "OPENNEURO_GRAPHQL_URL">,
  opts: { limit?: number; now?: Date } = {},
): Promise<SnapshotBackfillResult> {
  const limit = Math.min(Math.max(opts.limit ?? SNAPSHOT_BACKFILL_MAX, 1), SNAPSHOT_BACKFILL_MAX);
  const attemptedAt = (opts.now ?? new Date()).toISOString();
  const res = await env.DB.prepare(SNAPSHOT_BACKFILL_CANDIDATES_SQL)
    .bind(limit)
    .all<{ source_id: string; tag: string }>();
  if (!res.results) throw new Error("snapshot backfill: D1 returned no results");
  const candidates = res.results;
  const result: SnapshotBackfillResult = {
    examined: candidates.length,
    recorded: 0,
    unknown: 0,
    errors: 0,
  };
  if (candidates.length === 0) return result;

  const noAnswer = async (sourceId: string, tag: string) => {
    result.errors++;
    try {
      await env.DB.prepare(SNAPSHOT_BACKFILL_ATTEMPT_SQL).bind(sourceId, tag, attemptedAt).run();
    } catch (err) {
      console.error(
        `[publish-metrics] recording the backfill attempt for ${sourceId} failed:`,
        err,
      );
    }
  };

  const { reads } = await readUpstreamSnapshots(
    env,
    candidates.map((c) => c.source_id),
  );
  for (const { source_id, tag } of candidates) {
    const read = reads.get(source_id);
    if (!read || read.kind === "error") {
      await noAnswer(source_id, tag);
      continue;
    }
    // The list is complete (see the module note), so a tag it does not hold is final.
    const created =
      read.kind === "snapshot"
        ? (read.snapshots.find((s) => s.tag === tag)?.created ??
          (read.latest?.tag === tag ? read.latest.created : null))
        : null;
    try {
      await env.DB.prepare(SNAPSHOT_BACKFILL_INSERT_SQL).bind(source_id, tag, created).run();
    } catch (err) {
      console.error(`[publish-metrics] recording the snapshot time of ${source_id} failed:`, err);
      await noAnswer(source_id, tag);
      continue;
    }
    if (created === null) result.unknown++;
    else result.recorded++;
  }
  return result;
}
