/**
 * Registration mirrors of the phase 2 tool schemas (epic #1065 phase 2,
 * issue #1294; `.context/mcp-server-design.md` section 12's "tool
 * registration under the two-copy zod split").
 *
 * `registerTool` in `@modelcontextprotocol/server` takes a Standard Schema
 * that also emits JSON Schema (`~standard.jsonSchema`), which zod 4
 * implements. These mirrors were written when the repository's own zod was
 * 3.25.76, which does not, and were built against a separate `zod4` npm
 * alias. Since issue #1316 the whole repository is on zod 4 and they import
 * the one `zod`; they stay as mirrors all the same: the schemas in
 * `shared/contract/mcp.ts` are the WIRE CONTRACT and the test oracle --
 * everything outside this SDK boundary (route logic, tool implementations,
 * output validation) parses against them, unchanged -- and these carry the
 * same field names, defaults, caps and regexes in the shape `registerTool`
 * advertises. `backend/test/mcp-schema-parity.test.ts` is the drift test: it
 * runs the same input table through both copies and asserts identical
 * accept/reject verdicts and identical parsed values, done by behavior
 * rather than by comparing two JSON Schema documents.
 *
 * Only `search_datasets` and `describe_dataset` live here: the four recording
 * tools' schemas moved to `shared/mcp/schemas.ts` (ADR 0196 decision 1).
 *
 * Every field carries `.describe()` so the JSON Schema `tools/list` and
 * `server/discover` publish teaches the calling agent what the field means,
 * not just its type.
 */

import * as z from "zod";
import {
  NEXT_CHEAPEST_TOOL_VALUES,
  SEARCH_DATASETS_DEFAULT_LIMIT,
  SEARCH_DATASETS_MAX_LIMIT,
  ZARR_STATUS_VALUES,
  ZARR_VERIFY_STATUS_VALUES,
} from "../../../shared/contract/mcp.js";
import { DATASET_ID_RE } from "../../../shared/contract/zarr-index.js";
import { FACETS, describeFacet } from "../../../shared/facets.js";
import { DATASET_ID_DESCRIPTION } from "../../../shared/mcp/schemas.js";
import { MODALITY_FILTER_DESCRIPTION } from "../../../shared/modality-filter.js";

// ---------------------------------------------------------------------------
// search_datasets
// ---------------------------------------------------------------------------
// SEARCH_DATASETS_DEFAULT_LIMIT / SEARCH_DATASETS_MAX_LIMIT are imported from
// the wire contract above, not redefined here -- a mirror must never
// own a number the contract already owns (the parity test would still catch
// a silent drift, but there is no reason to give it something to catch).

/**
 * The declared facets, as described string parameters keyed by wire name.
 *
 * Generated from `shared/facets.ts`, exactly like the wire contract's
 * `facetInputShape`, because THIS is the schema the model reads: `registerTool`
 * advertises it, so a facet missing here is a filter the assistant does not know
 * exists. Hand-maintaining the list is what let the NEMAR prompt drift onto
 * `modality_filter`, a parameter nothing declared, which `.passthrough()` then
 * accepted and dropped.
 *
 * The description is built from the facet's own `label`, `unit` and
 * `enumValues`, so the wording a caller sees comes from the same declaration as
 * the filter itself (ADR 0032).
 */
const facetInputShape4 = Object.fromEntries(
  FACETS.map((facet) => [facet.queryParam, z.string().optional().describe(describeFacet(facet))]),
);

export const searchDatasetsInputSchema4 = z
  .object({
    query: z
      .string()
      .optional()
      .describe(
        "Free-text search over dataset name, description, authors, tasks and modalities. " +
          'Describe what you want in a few words ("sleep stage classification"); a phrase returns only datasets judged to answer it. ' +
          "Omit to browse the public catalog instead (a plain, filtered list).",
      ),
    modality: z.string().optional().describe(MODALITY_FILTER_DESCRIPTION),
    task: z.string().optional().describe("Filter to datasets whose tasks include this substring."),
    has_hed: z
      .boolean()
      .optional()
      .describe("Filter to datasets with HED (Hierarchical Event Descriptors) annotations."),
    has_zarr: z
      .boolean()
      .optional()
      .describe(
        "Filter to datasets with a converted Zarr serving copy (has_zarr means converted, " +
          "never fidelity-verified -- see describe_dataset's zarr_verify_status for that).",
      ),
    author: z
      .string()
      .optional()
      .describe("Filter to datasets one of whose authors matches this name."),
    has_doi: z
      .boolean()
      .optional()
      .describe("Filter to datasets that carry a DOI, i.e. the citable ones."),
    has_zarr_verified: z
      .boolean()
      .optional()
      .describe(
        "Filter to datasets whose Zarr copy PASSED the standing fidelity sweep. A strict " +
          "narrowing of has_zarr: a fresh conversion is has_zarr until the sweep reaches it.",
      ),
    data_complete: z
      .boolean()
      .optional()
      .describe(
        "Filter to datasets verified to hold all of their declared content, each file stored " +
          "whole or as a complete chunk set.",
      ),
    recent: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Filter to datasets published within this many days."),
    license: z
      .string()
      .optional()
      .describe(
        "Comma-separated license tiers: public, attribution, sharealike, noncommercial, " +
          "noderiv, unknown. Unrecognized tokens are dropped.",
      ),
    include_unknown: z
      .boolean()
      .optional()
      .describe(
        "Widen every ACTIVE facet filter to also admit datasets whose value is unknown. " +
          "Several facet columns are only partly populated, so a filter's recall can be low " +
          "because the data is missing rather than because it did not match.",
      ),
    ...facetInputShape4,
    limit: z
      .number()
      .int()
      .positive()
      .max(SEARCH_DATASETS_MAX_LIMIT)
      .default(SEARCH_DATASETS_DEFAULT_LIMIT)
      .describe(
        `Maximum number of results to return (default ${SEARCH_DATASETS_DEFAULT_LIMIT}, capped at ${SEARCH_DATASETS_MAX_LIMIT}).`,
      ),
  })
  .passthrough();

const searchDatasetsHitSchema4 = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE).describe(DATASET_ID_DESCRIPTION),
    name: z.string().describe("Dataset title."),
    doi: z
      .string()
      .nullable()
      .optional()
      .describe("Concept DOI, or null when none has been minted."),
    license: z
      .string()
      .nullable()
      .optional()
      .describe("SPDX-ish license identifier, or null when unset."),
    modalities: z.array(z.string()).optional().describe("Recorded modalities (e.g. ['eeg'])."),
    tasks: z.array(z.string()).optional().describe("Task names present in the dataset."),
    subject_count: z
      .number()
      .int()
      .nullable()
      .optional()
      .describe("Number of subjects, when known."),
    has_hed: z
      .boolean()
      .nullable()
      .optional()
      .describe("Whether the dataset carries HED annotations; null when not yet classified."),
    has_zarr: z
      .boolean()
      .describe(
        "Whether this dataset has a converted Zarr serving copy (converted, not necessarily verified).",
      ),
  })
  .passthrough();

export const searchDatasetsOutputSchema4 = z
  .object({
    results: z.array(searchDatasetsHitSchema4).describe("The page of matching dataset rows."),
    count: z
      .number()
      .int()
      .nonnegative()
      .describe("Total number of matching datasets (not just this page)."),
    limit: z.number().int().describe("The limit this response was paged against."),
    note: z
      .string()
      .nullable()
      .optional()
      .describe("A caveat to surface verbatim, e.g. a degraded search index or an unresolved hit."),
    truncated: z
      .boolean()
      .optional()
      .describe("True when more rows matched than this response's candidate window could return."),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// describe_dataset
// ---------------------------------------------------------------------------

export const describeDatasetInputSchema4 = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE).describe(DATASET_ID_DESCRIPTION),
  })
  .passthrough();

const describeDatasetCostHintSchema4 = z
  .object({
    next_cheapest_tool: z
      .enum(NEXT_CHEAPEST_TOOL_VALUES)
      .describe("The cheapest tool to call next for more detail on this dataset."),
    reason: z
      .string()
      .describe("Why that tool is the suggested next step (states the Zarr status)."),
  })
  .passthrough();

export const describeDatasetOutputSchema4 = z
  .object({
    dataset_id: z.string().regex(DATASET_ID_RE).describe(DATASET_ID_DESCRIPTION),
    name: z.string().describe("Dataset title."),
    doi: z.string().nullable().describe("Concept DOI, or null when none has been minted."),
    license: z.string().nullable().describe("SPDX-ish license identifier, or null when unset."),
    citation: z
      .string()
      .nullable()
      .describe("A ready-to-paste citation string, or null when the row lacks a name."),
    modalities: z.array(z.string()).optional().describe("Recorded modalities (e.g. ['eeg'])."),
    tasks: z.array(z.string()).optional().describe("Task names present in the dataset."),
    subject_count: z
      .number()
      .int()
      .nullable()
      .optional()
      .describe("Number of subjects, when known."),
    has_hed: z
      .boolean()
      .nullable()
      .optional()
      .describe("Whether the dataset carries HED annotations; null when not yet classified."),
    hed_version: z.string().nullable().optional().describe("HED schema version, when known."),
    recording_count: z
      .number()
      .int()
      .nullable()
      .optional()
      .describe("Number of recordings in the dataset."),
    total_recording_duration_s: z
      .number()
      .nullable()
      .optional()
      .describe("Total recording duration across the dataset, in seconds."),
    zarr_status: z
      .enum(ZARR_STATUS_VALUES)
      .nullable()
      .optional()
      .describe("Zarr conversion status: pending (not yet converted), ready, or failed."),
    zarr_verify_status: z
      .enum(ZARR_VERIFY_STATUS_VALUES)
      .nullable()
      .optional()
      .describe(
        "The standing fidelity sweep's verdict for this dataset's Zarr copy. Null until the " +
          "daily sweep reaches a freshly-converted dataset; never a filter default.",
      ),
    zarr_source_commit: z
      .string()
      .nullable()
      .optional()
      .describe("The commit the zarr_status/zarr_verify_status verdict was reached against."),
    zarr_store_count: z
      .number()
      .int()
      .nullable()
      .optional()
      .describe("Number of converted Zarr stores backing zarr_status."),
    cost_hint: describeDatasetCostHintSchema4.describe("What to call next, and why."),
  })
  .passthrough();
