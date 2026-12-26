/**
 * `nemar mcp serve` (ADR 0196 decision 2): the four recording tools over stdio, answered
 * from the public catalog API, `index.json` and the Zarr serving copy through the CLI's fetch
 * stack and disk cache.
 *
 * Nothing but JSON-RPC may reach stdout, so every log line here goes to stderr. The tools,
 * their schemas and their registration are the Worker's own shared code (`shared/mcp/`).
 */

import { PassThrough } from "node:stream";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import type { RecordingToolDeps } from "../../../shared/mcp/deps.js";
import { MCP_MAX_TOOL_INPUT_ELEMENTS } from "../../../shared/mcp/limits.js";
import { identityWrap, registerRecordingTools } from "../../../shared/mcp/register.js";
import { getApiUrl } from "../api/client.js";
import { getConfigPath, getZarrDataRoot } from "../config.js";
import { markReportedExit } from "../debug-log.js";
import { version } from "../version.js";
import {
  DataRootError,
  NEMAR_ZARR_DATA_ROOT_ENV,
  type ResolvedDataRoot,
  resolveReadableDataRoot,
} from "../zarr-data-root.js";
import { resolveEngineConfig } from "../zarr-engine/engine-config.js";
import { EngineConfigError, checkHost } from "../zarr-engine/http.js";
import { publicCatalogSource } from "./catalog-source.js";
import { dataRootCopySource } from "./copy-source.js";
import { publicIndexSource } from "./index-source.js";
import { PendingRequestsTransport } from "./pending-requests.js";
import { diskProjectionStore } from "./projection-store.js";
import { type ConversionIdentity, createToolFetch } from "./tool-fetch.js";

/** GitHub organisation holding the dataset repositories (`ORG_NAME` in the Worker). */
const DATASET_ORG = "nemarDatasets";
const RAW_GITHUB_BASE = "https://raw.githubusercontent.com";

/** What `read_window` appends to a read recipe (ADR 0196 decision 3). */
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

/** The tool dependencies of this process: public sources, the engine's disk cache, and the
 *  downloaded copy under `dataRoot` when there is one. */
export function buildLocalDeps(
  env: Record<string, string | undefined> = process.env,
  dataRoot: ResolvedDataRoot | null = null,
): {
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
    ...(dataRoot ? { copy: dataRootCopySource(dataRoot) } : {}),
  };
  return { deps };
}

/** The server instance, tools registered. */
export function buildLocalServer(deps: RecordingToolDeps): McpServer {
  const server = new McpServer(
    { name: "nemar", version },
    {
      capabilities: { tools: {} },
      instructions: SERVER_INSTRUCTIONS,
      // The Worker's limit, from the same constant: a call over it is refused before any fetch.
      maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS,
    },
  );
  registerRecordingTools(server, deps, identityWrap);
  return server;
}

/** After stdin ends, how long a call already in flight may take to answer. */
const DRAIN_MS = 30_000;
/** How long `close()` may take before the process exits anyway. */
const FORCE_EXIT_MS = 2_000;

const flushStdout = (): Promise<void> =>
  new Promise((resolve) => {
    try {
      process.stdout.write("", () => resolve());
    } catch {
      resolve();
    }
  });

/**
 * Why the catalog at `apiUrl` can never be read (the public fetcher's host rule), or null when it
 * can. Checked once at startup: left to a call, a refused URL reads as "try again later". An
 * `http` or `https` URL is shown as its origin and path, which leave out the user name and
 * password. Anything else gets a fixed message with nothing from the input, which could carry
 * credentials: a value that does not parse, or another scheme (`user:secret@host` has `user:`).
 */
function catalogUrlProblem(apiUrl: string): string | null {
  const check = checkHost(apiUrl);
  if (check.ok) return null;
  const url = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return "Invalid catalog URL. Please provide a valid HTTPS URL or a permitted HTTP loopback URL";
  }
  const shown = `${url.origin}${url.pathname}`;
  return `The NEMAR catalog URL ${shown} cannot be used: ${check.reason}. Correct TEST_API_URL if it is set, or the API URL saved in ${getConfigPath()}.`;
}

/**
 * Serve until stdin closes or the process is signalled; resolves with the exit code.
 * A tool that throws answers an error result to its caller and never stops the server.
 *
 * End of stdin drains: every request already read is answered (up to {@link DRAIN_MS}) before the
 * transport closes. A SIGINT or SIGTERM, before or during the drain, cuts it short and exits at
 * once. The SIGINT and SIGTERM handlers stay registered for the life of the process, so a second
 * signal does not kill it outright; exit is still bounded by the {@link FORCE_EXIT_MS} force-exit.
 * Exit codes: 0 after a clean drain, a signal, or no pending request. 1 when startup refuses a
 * configuration (a data root set but wrong, a catalog URL the host rule refuses, or an engine
 * setting such as NEMAR_ZARR_BASE or NEMAR_ZARR_DATA_PLANE that cannot be used), marked as
 * reported so no bug-report hint follows the message; and, keeping that hint, when the drain
 * timed out with a request unanswered, `close()` failed, or `close()` hung past
 * {@link FORCE_EXIT_MS}.
 */
export async function serveLocalMcp(options: { dataRoot?: string } = {}): Promise<number> {
  // Checked once, before anything is served: a wrong root must not read as "no copy".
  let dataRoot: ResolvedDataRoot | null;
  try {
    dataRoot = resolveReadableDataRoot({
      flag: options.dataRoot,
      env: process.env[NEMAR_ZARR_DATA_ROOT_ENV],
      config: getZarrDataRoot(),
    });
  } catch (err) {
    if (!(err instanceof DataRootError)) throw err;
    console.error(`[nemar mcp] ${err.message}`);
    markReportedExit();
    return 1;
  }
  const badCatalog = catalogUrlProblem(getApiUrl());
  if (badCatalog !== null) {
    console.error(`[nemar mcp] ${badCatalog}`);
    markReportedExit();
    return 1;
  }
  let deps: RecordingToolDeps;
  try {
    ({ deps } = buildLocalDeps(process.env, dataRoot));
  } catch (err) {
    if (!(err instanceof EngineConfigError)) throw err;
    console.error(`[nemar mcp] ${err.message}`);
    markReportedExit();
    return 1;
  }
  // SDK 2.3 closes its stdio transport itself when stdin ends, aborting requests in flight.
  // This server drains them first, so the transport reads a stream that never ends; the end of
  // `process.stdin` is handled below.
  const input = new PassThrough();
  process.stdin.pipe(input, { end: false });
  const wire = new PendingRequestsTransport(new StdioServerTransport(input, process.stdout));
  const handle = serveStdio(() => buildLocalServer(deps), {
    transport: wire,
    onerror: (err) => console.error(`[nemar mcp] ${err.message}`),
  });
  return await new Promise<number>((resolve) => {
    let closing = false;
    let interrupt: () => void = () => {};
    const interrupted = new Promise<"signal">((r) => {
      interrupt = () => r("signal");
    });
    const stop = async (drain: boolean): Promise<void> => {
      if (closing) {
        // A signal that arrives while the drain waits ends the wait.
        if (!drain) interrupt();
        return;
      }
      closing = true;
      let code = 0;
      if (drain) {
        // Let what stdin delivered last reach the transport, so it counts as pending.
        await new Promise<void>((r) => setImmediate(r));
        const outcome = await Promise.race([wire.idle(DRAIN_MS), interrupted]);
        if (outcome === false) {
          code = 1;
          console.error(
            `[nemar mcp] ${wire.count} request(s) still unanswered after ${DRAIN_MS} ms; exiting`,
          );
        }
        if (outcome === true) await flushStdout();
      }
      const force = setTimeout(() => {
        console.error("[nemar mcp] close did not finish; exiting");
        resolve(1);
      }, FORCE_EXIT_MS);
      // A reader that has gone away makes a late write fail; there is nobody left to tell. Set
      // before `close()`, which is when the transport stops listening for stdout errors.
      process.stdout.on("error", () => {});
      try {
        await handle.close();
        clearTimeout(force);
        await flushStdout();
        resolve(code);
      } catch (err) {
        clearTimeout(force);
        console.error(`[nemar mcp] close failed: ${err instanceof Error ? err.message : err}`);
        resolve(1);
      }
    };
    process.stdin.once("end", () => void stop(true));
    process.stdin.once("close", () => void stop(true));
    // The pipe does not forward a read error, and an unheard one is an uncaught exception.
    process.stdin.on("error", (err) => {
      console.error(`[nemar mcp] stdin: ${err.message}`);
      void stop(true);
    });
    process.on("SIGINT", () => void stop(false));
    process.on("SIGTERM", () => void stop(false));
  });
}
