/**
 * Owner decision (2026-12-14): fail a conversion after 24 hours of silence.
 * Its start lives in sweep_stamps under the ADR "`datasets` stays one table,
 * under an enforced column budget". A missing terminal callback can leave
 * Hallu's row done, so zarr_requeue_at asks Hallu to convert it again once.
 * The sweep makes at most three such requests in a row. A late terminal
 * callback still decides the row and withdraws a requeue owned by the sweep.
 */

import { zarrFailureColumns } from "../routes/callbacks/zarr-ready.js";
import type { Bindings } from "../types/bindings.js";
import { isNonProductionEnv } from "./environment.js";
import {
  ZARR_CONVERTING_AT_PATH,
  ZARR_REQUEUE_AT_PATH,
  ZARR_SILENT_AT_PATH,
  ZARR_SILENT_COUNT_PATH,
} from "./sweep-stamps.js";

export const ZARR_SILENT_BOUND_HOURS = 24;
export const ZARR_SILENT_REQUEUE_MAX = 3;
export const ZARR_SILENT_ERROR = "conversion_silent";

/** Clear silence bookkeeping and withdraw the request only if the sweep still owns it. */
export function terminalStampClearSql(base: string): string {
  return `CASE
    WHEN json_extract(sweep_stamps, '${ZARR_SILENT_AT_PATH}') IS NOT NULL
      AND json_extract(sweep_stamps, '${ZARR_REQUEUE_AT_PATH}') = json_extract(sweep_stamps, '${ZARR_SILENT_AT_PATH}')
    THEN json_remove(${base}, '${ZARR_REQUEUE_AT_PATH}', '${ZARR_SILENT_AT_PATH}', '${ZARR_SILENT_COUNT_PATH}')
    ELSE json_remove(${base}, '${ZARR_SILENT_AT_PATH}', '${ZARR_SILENT_COUNT_PATH}')
  END`;
}

export const SEEN_SQL = `UPDATE datasets
  SET sweep_stamps = json_set(COALESCE(sweep_stamps, '{}'), '${ZARR_CONVERTING_AT_PATH}', ?1)
  WHERE zarr_status = 'pending' AND json_extract(sweep_stamps, '${ZARR_CONVERTING_AT_PATH}') IS NULL`;

const SILENT_COUNT_SQL = `COALESCE(json_extract(sweep_stamps, '${ZARR_SILENT_COUNT_PATH}'), 0)`;
const FAIL_COLUMNS_SQL = `zarr_status = 'failed',
    zarr_errors = 0,
    zarr_failure_count = 0,
    zarr_deterministic = 0,
    zarr_data_failures = ?1,
    zarr_failed_at = ?2`;
const STALE_PENDING_SQL = `zarr_status = 'pending' AND json_extract(sweep_stamps, '${ZARR_CONVERTING_AT_PATH}') < ?3`;

export const FAIL_AND_REQUEUE_SQL = `UPDATE datasets
  SET ${FAIL_COLUMNS_SQL},
      sweep_stamps = json_set(COALESCE(sweep_stamps, '{}'),
        '${ZARR_REQUEUE_AT_PATH}', ?2,
        '${ZARR_SILENT_AT_PATH}', ?2,
        '${ZARR_SILENT_COUNT_PATH}', ${SILENT_COUNT_SQL} + 1)
  WHERE ${STALE_PENDING_SQL} AND ${SILENT_COUNT_SQL} < ${ZARR_SILENT_REQUEUE_MAX}`;

export const FAIL_ONLY_SQL = `UPDATE datasets
  SET ${FAIL_COLUMNS_SQL},
      sweep_stamps = json_set(COALESCE(sweep_stamps, '{}'),
        '${ZARR_SILENT_AT_PATH}', ?2,
        '${ZARR_SILENT_COUNT_PATH}', ${SILENT_COUNT_SQL} + 1)
  WHERE ${STALE_PENDING_SQL} AND ${SILENT_COUNT_SQL} >= ${ZARR_SILENT_REQUEUE_MAX}`;

function sqliteUtc(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

export async function runZarrStaleConversionSweep(
  env: Pick<Bindings, "DB" | "ENVIRONMENT">,
  options?: { now?: Date },
): Promise<{ seen: number; failed: number; requeued: number } | null> {
  if (isNonProductionEnv(env)) return null;

  const now = options?.now ?? new Date();
  const stamp = sqliteUtc(now);
  const cutoff = sqliteUtc(new Date(now.getTime() - ZARR_SILENT_BOUND_HOURS * 60 * 60 * 1000));
  const { dataFailuresJson } = zarrFailureColumns({ status: "failed", error: ZARR_SILENT_ERROR });

  // Check pending and the cutoff in each UPDATE so a callback always wins over stale state.
  const [firstSeen, requested, capped] = await env.DB.batch([
    env.DB.prepare(SEEN_SQL).bind(stamp),
    env.DB.prepare(FAIL_AND_REQUEUE_SQL).bind(dataFailuresJson, stamp, cutoff),
    env.DB.prepare(FAIL_ONLY_SQL).bind(dataFailuresJson, stamp, cutoff),
  ]);
  const requeued = requested.meta.changes ?? 0;
  return {
    seen: firstSeen.meta.changes ?? 0,
    failed: requeued + (capped.meta.changes ?? 0),
    requeued,
  };
}
