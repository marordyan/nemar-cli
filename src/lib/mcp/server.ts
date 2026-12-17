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
import {
  type ToolWrap,
  identityWrap,
  registerRecordingTools,
} from "../../../shared/mcp/register.js";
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
  const projections = diskProjectionStore(config.diskCache);
  const toolFetch = createToolFetch({
    disk: config.diskCache,
    rangeCacheBytes: config.rangeCacheBytes,
    identityOf: (id) => identities.get(id),
  });
  const deps: RecordingToolDeps = {
    catalog: publicCatalogSource({
      apiUrl: getApiUrl(),
    }),
    index: publicIndexSource({
      zarrBase: config.bases.zarrBase,
      onIndex: (id, version) => identities.set(id, version),
    }),
    projections,
    fetch: toolFetch.fetch,
    rawGithubBase: RAW_GITHUB_BASE,
    datasetOrg: DATASET_ORG,
    recipeHint: RECIPE_HINT,
    // A window that did not decode drops what it read, as `nemar zarr read` does.
    forget(reads) {
      toolFetch.forgetRanges(reads.ranges);
      projections.forgetJson(reads.json);
    },
  };
  return { deps };
}

/** Tool calls that have started and not yet answered, and who waits for none to be left. */
export interface InFlight {
  count: number;
  /** Resolves when no call is in flight, or after `timeoutMs`. */
  idle(timeoutMs: number): Promise<void>;
}

export function createInFlight(): InFlight & { wrap: ToolWrap } {
  const waiters: Array<() => void> = [];
  const state: InFlight = {
    count: 0,
    idle(timeoutMs) {
      if (state.count === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
  state.count = 0;
  const settle = (): void => {
    state.count--;
    if (state.count === 0) for (const w of waiters.splice(0)) w();
  };
  const wrap: ToolWrap = (_name, _id, fn) => async (args) => {
    state.count++;
    try {
      return (await fn(args)).result;
    } finally {
      settle();
    }
  };
  return Object.assign(state, { wrap });
}

/** The server instance, tools registered. */
export function buildLocalServer(
  deps: RecordingToolDeps,
  wrap: ToolWrap = identityWrap,
): McpServer {
  const server = new McpServer(
    { name: "nemar", version },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  registerRecordingTools(server, deps, wrap);
  return server;
}

/** After stdin ends, how long a call already in flight may take to answer. */
const DRAIN_MS = 30_000;
/** How long `close()` may take before the process exits anyway. */
const FORCE_EXIT_MS = 2_000;
/** Lets a request already read from stdin reach its tool before in-flight calls are counted. */
const SETTLE_MS = 50;

const flushStdout = (): Promise<void> =>
  new Promise((resolve) => {
    try {
      process.stdout.write("", () => resolve());
    } catch {
      resolve();
    }
  });

/**
 * Serve until stdin closes or the process is signalled; resolves with the exit code.
 * A tool that throws answers an error result to its caller and never stops the server.
 * End of stdin drains calls already in flight (up to {@link DRAIN_MS}) so their replies are
 * written; SIGINT and SIGTERM stop at once.
 */
export async function serveLocalMcp(): Promise<number> {
  const { deps } = buildLocalDeps();
  const inFlight = createInFlight();
  const handle = serveStdio(() => buildLocalServer(deps, inFlight.wrap), {
    onerror: (err) => console.error(`[nemar mcp] ${err.message}`),
  });
  return await new Promise<number>((resolve) => {
    let closing = false;
    const stop = async (drain: boolean): Promise<void> => {
      if (closing) return;
      closing = true;
      if (drain) {
        await new Promise((r) => setTimeout(r, SETTLE_MS));
        await inFlight.idle(DRAIN_MS);
        await flushStdout();
      }
      const force = setTimeout(() => {
        console.error("[nemar mcp] close did not finish; exiting");
        resolve(1);
      }, FORCE_EXIT_MS);
      try {
        await handle.close();
        clearTimeout(force);
        await flushStdout();
        resolve(0);
      } catch (err) {
        clearTimeout(force);
        console.error(`[nemar mcp] close failed: ${err instanceof Error ? err.message : err}`);
        resolve(1);
      }
    };
    process.stdin.once("end", () => void stop(true));
    process.stdin.once("close", () => void stop(true));
    process.once("SIGINT", () => void stop(false));
    process.once("SIGTERM", () => void stop(false));
  });
}
