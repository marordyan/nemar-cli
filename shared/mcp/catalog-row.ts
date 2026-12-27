/**
 * The pure half of the public catalog row every MCP tool starts from (epic
 * #1065 phase 3, issue #1295; moved to `shared/mcp/` by ADR 0198 decision 1).
 *
 * The row's SQL and the D1 read stay in the Worker (`mcp/
 * catalog-row.ts`, which implements {@link CatalogSource}); what lives here is
 * the row's shape, the not-found / not-ready wording shared by every tool, and
 * the narrowing of `zarr_verify_status`, so the tools read the same fields and
 * speak the same wording wherever they run.
 *
 * Every recording tool starts from the row: an unknown/private/sandboxed id
 * answers {@link datasetNotFoundResult}; a known id whose `zarr_status` is not
 * `"ready"` (or whose `zarr_store_count` is 0) answers {@link zarrNotReadyResult}
 * naming the actual status -- never an empty list, which would read as "this
 * dataset genuinely has no recordings".
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import { ZARR_VERIFY_STATUS_VALUES } from "../contract/mcp.js";

export type ZarrVerifyStatusValue = (typeof ZARR_VERIFY_STATUS_VALUES)[number];

/**
 * The fields the recording tools read from a dataset's catalog row, and no
 * others: the catalog is the host's own (D1 in the Worker, a local copy in the
 * CLI) and its full row stays host-side.
 */
export interface RecordingDatasetRow {
  dataset_id: string;
  concept_doi: string | null;
  license: string | null;
  zarr_status: string | null;
  zarr_store_count: number | null;
  zarr_source_commit: string | null;
  /** A per-CONVERSION identity: it must change whenever the dataset is
   *  re-converted, even at an unchanged `zarr_source_commit`. The projection
   *  cache keys on it, because `zarr_source_commit` is the dataset repo's HEAD
   *  and an engine bump re-converts without changing it (ADR 0033), so a
   *  commit-only key served stale byte offsets and quantization constants. */
  zarr_converted_at: string | null;
  /** Free-form text from the host's sweep stamps, narrowed by
   *  {@link narrowZarrVerifyStatus}. */
  zarr_verify_status: string | null;
}

/** The identical not-found tool error every MCP tool answers for an unknown,
 *  private, or sandboxed dataset id -- one wording, shared, so a caller
 *  never has to learn a second spelling of the same fact from a different
 *  tool. */
export function datasetNotFoundResult(datasetId: string): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Dataset "${datasetId}" was not found in the public catalog (unknown id, private, or sandbox). Try search_datasets with a query to find the dataset you mean.`,
      },
    ],
  };
}

/** `zarr_verify_status` comes from free-form `sweep_stamps` JSON (no DB
 *  enum), narrowed to the closed set the contract declares -- warning (not
 *  throwing) on an out-of-enum value, so a corrupt or forward-versioned
 *  sweep stamp degrades to `null` rather than crashing the caller. Shared
 *  by `describe_dataset` (which already used this narrowing before it was
 *  extracted here) and `envelope.ts` (which used to cast the raw column
 *  unsafely instead of narrowing it at all). `context` names the caller in
 *  the warning, e.g. `"describe_dataset"` or `"envelope"`. */
export function narrowZarrVerifyStatus(
  raw: string | null,
  datasetId: string,
  context: string,
): ZarrVerifyStatusValue | null {
  if (raw === null) return null;
  if ((ZARR_VERIFY_STATUS_VALUES as readonly string[]).includes(raw)) {
    return raw as ZarrVerifyStatusValue;
  }
  console.warn(
    `[${context}] ${datasetId}: unrecognized zarr_verify_status "${raw}" (from sweep_stamps JSON)`,
  );
  return null;
}

/** True when a dataset's catalog row reports a Zarr conversion with at least
 *  one store -- the gate every recording tool (list_recordings,
 *  get_events, render_overview) checks before reading `index.json`. */
export function isZarrReady(row: RecordingDatasetRow): boolean {
  return row.zarr_status === "ready" && (row.zarr_store_count ?? 0) > 0;
}

/** A tool error naming the dataset's actual Zarr conversion status -- never
 *  an empty recordings/events list, which would read as "no data" rather
 *  than "not converted (yet)". Shared verbatim across the four
 *  recording tools so the wording cannot drift between them. */
export function zarrNotReadyResult(datasetId: string, row: RecordingDatasetRow): CallToolResult {
  const status = row.zarr_status ?? "pending";
  const storeNote =
    row.zarr_store_count !== null && row.zarr_store_count !== undefined
      ? `, zarr_store_count: ${row.zarr_store_count}`
      : "";
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          `Dataset "${datasetId}" has no converted recordings to read yet ` +
          `(zarr_status: ${status}${storeNote}). Try describe_dataset for the dataset's current status.`,
      },
    ],
  };
}
