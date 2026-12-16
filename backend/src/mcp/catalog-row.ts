/**
 * The public catalog row every MCP tool starts from (epic #1065 phase 3,
 * issue #1295).
 *
 * The row's shape and the not-found / not-ready wording live in
 * `shared/mcp/catalog-row.ts` (ADR 0185 phase 1); this file keeps the SQL and
 * the D1 read, and implements `CatalogSource` over them.
 *
 * `describe_dataset` (phase 2) wrote this query first; it is extracted here,
 * UNCHANGED (same public predicate, same column list), so `describe_dataset`
 * and the three recording-level tools (`list_recordings`, `get_events`,
 * `render_overview`) share exactly one D1 read and exactly one not-found
 * wording -- a caller who gets "not found" from one tool and tries another
 * never sees a second, differently-worded guess at the same fact.
 *
 * Every recording tool starts here: an unknown/private/sandboxed id answers
 * {@link datasetNotFoundResult}; a known id whose `zarr_status` is not
 * `"ready"` (or whose `zarr_store_count` is 0) answers
 * {@link zarrNotReadyResult} naming the actual status -- never an empty
 * list, which would read as "this dataset genuinely has no recordings"
 * rather than "conversion has not reached this dataset yet". `zarr_source_commit`
 * on the row is the projection-cache key every recording tool reads next
 * (`projection-cache.ts`): a cache hit costs this one D1 read plus one cache
 * match, and never touches `index.json`.
 */

import type { PublicDatasetRow } from "../../../shared/mcp/catalog-row.js";
import type { CatalogSource } from "../../../shared/mcp/deps.js";
import { CONCEPT_DOI_SQL } from "../services/anonymity";
import { ZARR_VERIFIED_AT_PATH, ZARR_VERIFY_STATUS_PATH } from "../services/sweep-stamps.js";

export const PUBLIC_DATASET_ROW_SQL = `SELECT
    d.dataset_id, d.name, ${CONCEPT_DOI_SQL} AS concept_doi, d.license, d.modalities, d.tasks,
    d.subject_count, d.has_hed, d.hed_version, d.zarr_status, d.zarr_store_count,
    d.zarr_source_commit, d.zarr_converted_at, d.recording_count, d.total_recording_duration,
    d.authors, d.created_at,
    json_extract(d.sweep_stamps, '${ZARR_VERIFY_STATUS_PATH}') AS zarr_verify_status,
    json_extract(d.sweep_stamps, '${ZARR_VERIFIED_AT_PATH}') AS zarr_verified_at,
    (
      SELECT version FROM dataset_versions dv
      WHERE dv.dataset_id = d.dataset_id
      ORDER BY created_at DESC
      LIMIT 1
    ) AS latest_version
  FROM datasets d
  WHERE d.status = 'active' AND d.visibility = 'public'
    AND (d.is_sandbox = 0 OR d.is_sandbox IS NULL OR d.is_exemplar = 1)
    AND d.dataset_id = ?`;

/** The one public-catalog row read every MCP tool starts from. `null` for an
 *  unknown, private, or sandboxed (non-exemplar) dataset id -- the same
 *  predicate `describe_dataset` always used, now shared rather than
 *  re-written per tool. */
export async function loadPublicDatasetRow(
  db: D1Database,
  datasetId: string,
): Promise<PublicDatasetRow | null> {
  return db.prepare(PUBLIC_DATASET_ROW_SQL).bind(datasetId).first<PublicDatasetRow>();
}

/** The Worker's {@link CatalogSource}: the same D1 read, bound to one database. */
export function d1CatalogSource(db: D1Database): CatalogSource {
  return { loadPublicDatasetRow: (datasetId) => loadPublicDatasetRow(db, datasetId) };
}
