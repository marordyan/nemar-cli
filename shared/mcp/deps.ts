/**
 * The seams the recording tools (`list_recordings`, `get_events`,
 * `render_overview`, `read_window`) talk through (ADR 0198 decision 1), so the
 * same tool code runs in the Worker and in the CLI's local MCP server without
 * either host's APIs (D1, the Cache API, `waitUntil`, the MCP hostname) leaking
 * in. The Worker implements these in the Worker's `mcp/` directory; the CLI implements them in
 * `src/lib/mcp/`.
 *
 * `search_datasets` and `describe_dataset` stay in the Worker; when they move,
 * their reads are added to {@link CatalogSource}.
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import type { CacheKey, JsonCache } from "../zarr/interfaces.js";
import type { RecordingDatasetRow } from "./catalog-row.js";
import type { CopySource } from "./copy.js";
import type { IndexReadResult } from "./index-reader.js";
import type { BinaryProjectionReadResult, RawJsonReadResult } from "./projection-cache.js";

/** The subset of `fetch` the tools use: a URL (or request) and optional init in,
 *  a `Response` out. Narrower than `typeof fetch` on purpose, so a host passes
 *  its own fetch without carrying a runtime's extra properties. */
export type ToolFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** A source could not be reached at all: a transport failure, never an HTTP answer. Only this
 *  lets a downloaded copy answer without the check the source would have made. */
export class NetworkUnreachableError extends Error {}

/** The public catalog every tool starts from. `null` for an unknown, private,
 *  or sandboxed dataset id. Only the {@link RecordingDatasetRow} fields are
 *  read; the host's full row stays host-side.
 *
 *  `zarr_converted_at` must be a per-CONVERSION identity (it changes whenever
 *  the dataset is re-converted): it is part of the projection cache key, so a
 *  value that stays put across a re-conversion serves stale cached payloads.
 *
 *  A host with a {@link CopySource} throws {@link NetworkUnreachableError} when the catalog
 *  cannot be reached. */
export interface CatalogSource {
  loadPublicDatasetRow(datasetId: string): Promise<RecordingDatasetRow | null>;
}

/**
 * Reads and parses one dataset's `index.json`. Never throws on a malformed or
 * legacy document: every failure is a typed {@link IndexReadResult} variant.
 *
 * - `ok`: `etag` is an OPAQUE identity of the index bytes that changes whenever
 *   those bytes change (an HTTP ETag, a content hash, an mtime+size token), or
 *   `null` when the host has none; tools echo it to clients as `indexEtag`.
 *   `bytes` is the size of the document as read (best effort; the figure the
 *   tools report as upstream bytes for a call that had to read the index).
 * - `not_found`: the host has no index for this dataset (unknown, not public,
 *   or a converted dataset whose index is missing).
 * - `invalid`: the document could not be read, did not parse as JSON, or
 *   matched neither index schema. `unreachable` marks the one case where no
 *   answer came at all (a host with a {@link CopySource} sets it).
 * - `too_large`: the document is over `MAX_INDEX_BYTES` (`index-reader.ts`),
 *   which every implementation enforces. The document is presumably fine; the
 *   server declines to parse it inline, and `detail` tells the caller where to
 *   read it directly (a URL or a path).
 */
export interface IndexSource {
  read(datasetId: string): Promise<IndexReadResult>;
}

/**
 * The derived-projection cache: compact payloads computed from `index.json`,
 * `events.parquet` and the view pyramid, keyed by WHAT they are (a
 * {@link CacheKey}: dataset, source commit, conversion identity, projection
 * name) and stored wherever the host likes.
 *
 * Reads answer `miss` for anything the store cannot return (absent or
 * unreadable). JSON reads return the raw parsed value; validating it against a
 * schema, and treating an invalid payload as a miss, is the shared
 * `readValidatedJson` (`projection-cache.ts`), not the store's job.
 *
 * Writes are best-effort and may complete AFTER the tool call returns: a
 * caller never awaits them and a failed write is the store's to log, never the
 * caller's to handle. A host must not lose a pending write silently (the Worker
 * hands it to `waitUntil`); a host whose process exits must either flush
 * pending writes or drop them deliberately.
 */
export interface ProjectionStore {
  readJson(key: CacheKey): Promise<RawJsonReadResult>;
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
  fetch: ToolFetch;
  /** Content host of the `get_events` `events.tsv` fallback
   *  (`https://raw.githubusercontent.com` by default). */
  rawGithubBase: string;
  /** GitHub organisation holding the dataset repos (`nemarDatasets`); the
   *  Worker passes its `ORG_NAME` so shared code names no backend constant. */
  datasetOrg: string;
  /** One line a host appends to every `read_window` RECIPE response (as a
   *  second text block; `structuredContent` is untouched). The CLI points the
   *  agent at `nemar zarr download` for repeated or offline reads (ADR 0198
   *  decision 3); the Worker leaves it unset, so its output is unchanged. */
  recipeHint?: string;
  /** Called by `read_window` when the bytes it read from `fetch` or the projections' JSON cache
   *  did not decode, with every `Range` it asked for and every JSON cache key it read or stored.
   *  A host with caches of its own drops those entries, so the next read fetches them again
   *  instead of failing the same way until the cache is cleared by hand (the CLI mirrors
   *  `nemar zarr read`). The error text is unchanged; the Worker leaves this unset. */
  forget?: (reads: WindowReads) => void;
  /** The downloaded Zarr copy, where the host has a data root (`nemar mcp serve`). The Worker
   *  never sets it, and without it the tools behave as they always did (`copy.ts`). */
  copy?: CopySource;
}

/** What one `read_window` call read through the host's caches. */
export interface WindowReads {
  ranges: Array<{ url: string; range: string }>;
  json: CacheKey[];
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
