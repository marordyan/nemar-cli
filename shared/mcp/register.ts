/**
 * Registers the four recording tools on an MCP server (ADR 0196 decision 1),
 * with the titles, descriptions and zod v4 schemas both hosts advertise, so the
 * Worker's `tools/list` and the CLI's are the same four entries by construction.
 *
 * `wrap` is the host's per-call hook: the Worker passes its metrics wrapper
 * (`withToolMetrics`), the CLI an identity wrapper ({@link identityWrap}). It
 * receives the tool name, a reader for the dataset id out of the REQUEST args
 * (so a thrown error is still attributed), and the tool body.
 */

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { McpToolName } from "../contract/mcp.js";
import type { RecordingToolDeps, ToolOutcome } from "./deps.js";
import {
  getEventsInputSchema4,
  getEventsOutputSchema4,
  listRecordingsInputSchema4,
  listRecordingsOutputSchema4,
  readWindowInputSchema4,
  readWindowOutputSchema4,
  renderOverviewInputSchema4,
  renderOverviewOutputSchema4,
} from "./schemas.js";
import { getEventsTool } from "./tools/get-events.js";
import { listRecordingsTool } from "./tools/list-recordings.js";
import { readWindowTool } from "./tools/read-window.js";
import { renderOverviewTool } from "./tools/render-overview.js";

/** Turns a tool body into the callback `registerTool` takes. */
export type ToolWrap = <Args>(
  toolName: McpToolName,
  getDatasetId: (args: Args) => string | null | undefined,
  fn: (args: Args) => Promise<ToolOutcome>,
) => (args: Args) => Promise<CallToolResult>;

/** Unwraps the outcome and adds nothing: the CLI host has no metrics sink. */
export const identityWrap: ToolWrap = (_toolName, _getDatasetId, fn) => async (args) =>
  (await fn(args)).result;

export function registerRecordingTools(
  server: McpServer,
  deps: RecordingToolDeps,
  wrap: ToolWrap,
): void {
  server.registerTool(
    "list_recordings",
    {
      title: "List recordings",
      description:
        "List a converted dataset's recordings (Zarr stores) with their channel groups. Parses " +
        "index.json once per (dataset, source_commit) and caches the result -- repeat calls are " +
        "cheap. A count of 0 is not an error -- an unrecognized modality value simply matches " +
        "nothing; the response note lists the dataset's actual modality vocabulary when that " +
        "happens. A dataset that has not finished converting answers a tool error naming its " +
        "actual zarr_status, never an empty list.",
      inputSchema: listRecordingsInputSchema4,
      outputSchema: listRecordingsOutputSchema4,
    },
    wrap(
      "list_recordings",
      (args) => args.dataset_id,
      (args) => listRecordingsTool(deps, args),
    ),
  );

  server.registerTool(
    "get_events",
    {
      title: "Get events",
      description:
        "Get one recording's BIDS events (onset, duration, trial_type, value, HED, sample_index). " +
        "Reads events.parquet when the dataset has one (exact sample_index); otherwise falls back " +
        "to the recording's sibling events.tsv and flags the result estimated. " +
        "columns_summary lists every column, with its values when it has few, so call with limit 1 first, then " +
        "narrow with where (rows to keep) and columns (fields to return) to keep the answer small.",
      inputSchema: getEventsInputSchema4,
      outputSchema: getEventsOutputSchema4,
    },
    wrap(
      "get_events",
      (args) => args.dataset_id,
      (args) => getEventsTool(deps, args),
    ),
  );

  server.registerTool(
    "render_overview",
    {
      title: "Render overview",
      description:
        "Render a quick min-max envelope image of one recording's channel group, from the " +
        "pre-computed view/* pyramid (never level 0). Cheap by construction: kilobytes read, " +
        "one PNG returned, cached per (dataset, source_commit, recording, group, width_px).",
      inputSchema: renderOverviewInputSchema4,
      outputSchema: renderOverviewOutputSchema4,
    },
    wrap(
      "render_overview",
      (args) => args.dataset_id,
      (args) => renderOverviewTool(deps, args),
    ),
  );

  server.registerTool(
    "read_window",
    {
      title: "Read window",
      description:
        "Read a window of one recording's actual signal. By default (taste: false) returns a " +
        "read recipe -- coordinates plus a how-to snippet per lane, and the lanes are not " +
        "interchangeable: python_zarr for desktop and HPC, python_browser for Python in a " +
        "browser, zarrita for TypeScript -- with zero signal bytes touched. Pass taste: true (and channels, required) for a small, capped, inline-decoded " +
        "window of physical values instead: at most 60 s, 64 channels, and 65,536 channel-samples " +
        "(channels x samples) -- ask for fewer channels or a shorter window, or omit taste, past " +
        "that. Needs a v3-format-converted dataset; a dataset still on index format v1 answers a " +
        "typed error (list_recordings and get_events still work on it).",
      inputSchema: readWindowInputSchema4,
      outputSchema: readWindowOutputSchema4,
    },
    wrap(
      "read_window",
      (args) => args.dataset_id,
      (args) => readWindowTool(deps, args),
    ),
  );
}
