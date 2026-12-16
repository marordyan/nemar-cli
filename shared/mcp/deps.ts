/**
 * The seams the recording tools (`list_recordings`, `get_events`,
 * `render_overview`, `read_window`) talk through (ADR 0185 decision 1), so the
 * same tool code runs in the Worker and in the CLI's local MCP server without
 * either host's APIs (D1, the Cache API, `waitUntil`, the MCP hostname) leaking
 * in. The Worker implements these in the Worker's `mcp/` directory; the CLI will in
 * phase 2.
 *
 * `search_datasets` and `describe_dataset` stay in the Worker; when they move,
 * their reads are added to {@link CatalogSource}.
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import type { CacheKey, JsonCache } from "../zarr/interfaces.js";
import type { PublicDatasetRow } from "./catalog-row.js";
import type { IndexReadResult } from "./index-reader.js";
import type {
  BinaryProjectionReadResult,
  ProjectionPayloadSchema,
  ProjectionReadResult,
} from "./projection-cache.js";

/** The public catalog every tool starts from. `null` for an unknown, private,
 *  or sandboxed (non-exemplar) dataset id. */
export interface CatalogSource {
  loadPublicDatasetRow(datasetId: string): Promise<PublicDatasetRow | null>;
}

/** Reads and parses one dataset's `index.json`. Never throws on a malformed or
 *  legacy document: every failure is a typed {@link IndexReadResult} variant.
 *  An implementation enforces `MAX_INDEX_BYTES` (`index-reader.ts`). */
export interface IndexSource {
  read(datasetId: string): Promise<IndexReadResult>;
}

/**
 * The derived-projection cache: compact payloads computed from `index.json`,
 * `events.parquet` and the view pyramid, keyed by WHAT they are (a
 * {@link CacheKey}: dataset, source commit, conversion identity, projection
 * name) and stored wherever the host likes. A read answers `miss` for anything
 * it cannot use (absent, unreadable, or failing the schema); a write is
 * best-effort and never awaited on the response path -- a failed write is the
 * store's to log, never the caller's to handle.
 */
export interface ProjectionStore {
  readJson<T>(key: CacheKey, schema: ProjectionPayloadSchema<T>): Promise<ProjectionReadResult<T>>;
  writeJson(key: CacheKey, value: unknown): void;
  readBinary(key: CacheKey): Promise<BinaryProjectionReadResult>;
  writeBinary(key: CacheKey, bytes: Uint8Array, contentType: string): void;
  /** The same store as the Zarr read core's {@link JsonCache} (level-0 array
   *  metadata and shard footers), unvalidated: the core owns those schemas. */
  jsonCache(): JsonCache;
}

/** One bundle per request (Worker) or per process (CLI), so every tool reads
 *  the same fields the same way. */
export interface RecordingToolDeps {
  catalog: CatalogSource;
  index: IndexSource;
  projections: ProjectionStore;
  /** The upstream fetch used for `events.parquet`, the `events.tsv` fallback
   *  and the `view/*` pyramid chunks -- injectable so tests point it at a local
   *  fixture server. */
  fetch: typeof fetch;
  /** Run `task` without delaying the response (`waitUntil` in the Worker; a
   *  tracked promise in the CLI). The tool never awaits it and a rejection must
   *  not surface to the caller. */
  background(task: Promise<unknown>): void;
  /** Content host of the `get_events` `events.tsv` fallback
   *  (`https://raw.githubusercontent.com` by default). */
  rawGithubBase: string;
  /** GitHub organisation holding the dataset repos (`nemarDatasets`); the
   *  Worker passes its `ORG_NAME` so shared code names no backend constant. */
  datasetOrg: string;
}

/**
 * What a tool callback returns instead of a bare `CallToolResult`, so the host's
 * metrics wrapper (`withToolMetrics`, the Worker's `mcp/server.ts`) can read the
 * optional `metrics` facts without special-casing per tool. The dataset id for
 * the metrics point does NOT travel through this type: the wrapper reads it from
 * the REQUEST ARGS before the tool runs, so a thrown error is still attributed
 * to the right dataset.
 */
export interface ToolOutcome {
  result: CallToolResult;
  /** Optional cache/byte facts for the metrics point; both default to
   *  "none" / 0 in the wrapper when a tool has nothing to report. */
  metrics?: {
    cacheStatus?: "hit" | "miss" | "none";
    upstreamBytes?: number;
  };
}
