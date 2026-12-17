/**
 * `nemar mcp serve` (ADR 0185 decision 2): the four recording tools over stdio, answered
 * from the public catalog API, `index.json` and the Zarr serving copy through the CLI's fetch
 * stack and disk cache.
 *
 * Nothing but JSON-RPC may reach stdout, so every log line here goes to stderr. The tools,
 * their schemas and their registration are the Worker's own shared code (`shared/mcp/`).
 */

import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { RecordingToolDeps } from "../../../shared/mcp/deps.js";
import { identityWrap, registerRecordingTools } from "../../../shared/mcp/register.js";
import { getApiUrl } from "../api/client.js";
import { version } from "../version.js";
import { resolveEngineConfig } from "../zarr-engine/engine-config.js";
import { publicCatalogSource } from "./catalog-source.js";
import { publicIndexSource } from "./index-source.js";
import { diskProjectionStore } from "./projection-store.js";
import { type ConversionIdentity, createToolFetch } from "./tool-fetch.js";

/** GitHub organisation holding the dataset repositories (`ORG_NAME` in the Worker). */
const DATASET_ORG = "nemarDatasets";
const RAW_GITHUB_BASE = "https://raw.githubusercontent.com";

/** What `read_window` appends to a read recipe (ADR 0185 decision 3). */
export const RECIPE_HINT =
  "Reading the same recordings repeatedly, or without a network? `nemar zarr download <dataset_id>` copies the Zarr serving copy to this machine.";

export const SERVER_INSTRUCTIONS = [
  "NEMAR (Neuroelectromagnetic Data Archive and Tools Resource) archives, describes, and serves",
  "EEG, MEG, iEEG, and related electrophysiology datasets in BIDS format.",
  "This is the local NEMAR server started by `nemar mcp serve`. list_recordings, get_events,",
  "and render_overview describe a converted dataset's recordings, events, and a quick visual",
  "overview. read_window reads the actual signal: by default it returns a read recipe (zarr/S3",
  "coordinates, zero bytes touched); pass taste: true for a small, capped, inline-decoded window",
  "of physical values instead. To find a dataset by keyword or facet, or to read its metadata,",
  "use search_datasets and describe_dataset on the hosted server at mcp.nemar.org.",
].join(" ");

/** The tool dependencies of this process: public sources, the engine's disk cache. */
export function buildLocalDeps(env: Record<string, string | undefined> = process.env): {
  deps: RecordingToolDeps;
} {
  const config = resolveEngineConfig(env);
  const identities = new Map<string, ConversionIdentity>();
  const deps: RecordingToolDeps = {
    catalog: publicCatalogSource({
      apiUrl: getApiUrl(),
      onRow: (row) =>
        identities.set(row.datasetId, {
          sourceCommit: row.sourceCommit,
          convertedAt: row.convertedAt,
        }),
    }),
    index: publicIndexSource({ zarrBase: config.bases.zarrBase }),
    projections: diskProjectionStore(config.diskCache),
    fetch: createToolFetch({
      disk: config.diskCache,
      rangeCacheBytes: config.rangeCacheBytes,
      identityOf: (id) => identities.get(id),
    }),
    rawGithubBase: RAW_GITHUB_BASE,
    datasetOrg: DATASET_ORG,
    recipeHint: RECIPE_HINT,
  };
  return { deps };
}

/** The server instance, tools registered. */
export function buildLocalServer(deps: RecordingToolDeps): McpServer {
  const server = new McpServer(
    { name: "nemar", version },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  registerRecordingTools(server, deps, identityWrap);
  return server;
}

/**
 * Serve until stdin closes or the process is signalled; resolves with the exit code.
 * A tool that throws answers an error result to its caller and never stops the server.
 */
export async function serveLocalMcp(): Promise<number> {
  const { deps } = buildLocalDeps();
  const handle = serveStdio(() => buildLocalServer(deps), {
    onerror: (err) => console.error(`[nemar mcp] ${err.message}`),
  });
  return await new Promise<number>((resolve) => {
    let closing = false;
    const stop = (): void => {
      if (closing) return;
      closing = true;
      handle.close().then(
        () => resolve(0),
        (err) => {
          console.error(`[nemar mcp] close failed: ${err instanceof Error ? err.message : err}`);
          resolve(1);
        },
      );
    };
    process.stdin.once("end", stop);
    process.stdin.once("close", stop);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
