/**
 * The CLI host's {@link IndexSource} (ADR 0198 decision 2): `index.json` from the
 * Zarr serving host. At most one request per dataset is in flight: a call that finds
 * one waits for its answer, and the next call after it settles sends a fresh conditional
 * GET (`If-None-Match`).
 *
 * The parsed document is kept in memory for the life of the process, with the ETag
 * the host sent, and never written to disk (ADR 0120 decision 11): a `304` reuses
 * it, any other `200` replaces it. So a long-running server notices a re-conversion
 * on its next call at the cost of one small request, and never serves an index
 * older than the host's.
 */

import {
  SOURCE_COMMIT_RE,
  zarrIndexLegacySchema,
  zarrIndexSchema,
} from "../../../shared/contract/zarr-index.js";
import type { IndexSource } from "../../../shared/mcp/deps.js";
import { type IndexReadResult, MAX_INDEX_BYTES } from "../../../shared/mcp/index-reader.js";
import { publicUrlOr } from "../public-url.js";
import { type BaseFetch, createPublicFetcher, readBodyCapped } from "../zarr-engine/http.js";

type OkIndex = Extract<IndexReadResult, { status: "ok" }>;

/** What `nemar zarr read` labels a store's cached bytes with (`storeIdentity`'s inputs). */
export interface IndexVersion {
  sourceCommit: string;
  convertedAt: string | null;
  dataBase: string;
}

export interface PublicIndexOptions {
  /** `resolveBases().zarrBase`: where `<id>/zarr/index.json` is read, no trailing slash. */
  zarrBase: string;
  /** Told which version of a dataset's Zarr copy each index answer describes (a 200, or a 304
   *  that reuses the kept copy), so the fetch stack can label cached ranges with it. */
  onIndex?: (datasetId: string, version: IndexVersion) => void;
  /** Give up on an index request after this long (default 30 s). */
  timeoutMs?: number;
  /** The transport, for a test that stands a server in for a built-in host. */
  fetch?: typeof fetch;
}

/** How long an `index.json` request may take before it counts as unanswered. `nemar zarr read`
 *  uses it too when it has a downloaded copy to fall back to. */
export const INDEX_TIMEOUT_MS = 30_000;

/** `transport` under a timeout over the whole exchange, telling a transport failure (no answer
 *  at all) from a refusal or a failure that came after the host had answered. One per request. */
export function watchedTransport(
  transport: BaseFetch,
  timeoutMs: number,
  onUnreachable: () => void,
): BaseFetch {
  let answered = false;
  return async (url, init) => {
    try {
      const response = await transport(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      answered = true;
      return response;
    } catch (err) {
      if (!answered) onUnreachable();
      throw err;
    }
  };
}

/** Datasets whose parsed index is kept in memory at once; the least recently used goes first. */
const MAX_KEPT_INDEXES = 4;

function usableSourceCommit(raw: string): string | null {
  return SOURCE_COMMIT_RE.test(raw) ? raw : null;
}

/** The document's own `format_version` is checked first, so a broken v3 document is
 *  reported against the schema it claims (the Worker reader does the same). */
function parseIndexText(
  raw: string,
  etag: string | null,
  bytes: number,
): OkIndex | { status: "invalid"; detail: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    return {
      status: "invalid",
      detail: `index.json did not parse as JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const claimsV3 =
    typeof doc === "object" &&
    doc !== null &&
    (doc as { format_version?: unknown }).format_version === 3;
  if (claimsV3) {
    const parsed = zarrIndexSchema.safeParse(doc);
    if (!parsed.success) {
      return {
        status: "invalid",
        detail: `index.json claims format_version 3 but failed zarrIndexSchema: ${parsed.error.issues[0]?.message ?? "unknown"}`,
      };
    }
    return {
      status: "ok",
      index: parsed.data,
      formatVersion: 3,
      etag,
      sourceCommit: usableSourceCommit(parsed.data.source_commit),
      bytes,
    };
  }
  const legacy = zarrIndexLegacySchema.safeParse(doc);
  if (!legacy.success) {
    return {
      status: "invalid",
      detail: `index.json matched neither zarrIndexSchema nor zarrIndexLegacySchema: ${legacy.error.issues[0]?.message ?? "unknown"}`,
    };
  }
  return {
    status: "ok",
    index: legacy.data,
    formatVersion: legacy.data.format_version,
    etag,
    sourceCommit: usableSourceCommit(legacy.data.source_commit),
    bytes,
  };
}

export function publicIndexSource(options: PublicIndexOptions): IndexSource {
  const base = options.zarrBase.replace(/\/+$/, "");
  // The same protections as the Zarr reads: https or loopback http only, redirects followed by
  // hand and each re-checked, no credentials; plus a timeout over the whole exchange.
  const timeoutMs = options.timeoutMs ?? INDEX_TIMEOUT_MS;
  const publicFetcher = (onUnreachable: () => void) =>
    createPublicFetcher(
      watchedTransport(
        (url, init) => (options.fetch ?? fetch)(url, init),
        timeoutMs,
        onUnreachable,
      ),
      [{ base, label: "the NEMAR_ZARR_BASE address" }],
    );
  /** The last parsed copy of each dataset's index, with the ETag it came with (LRU). */
  const kept = new Map<string, OkIndex>();
  const keep = (id: string, value: OkIndex): void => {
    const doc = value.index as { source_commit: string; updated_utc?: string; data_base?: string };
    // The engine's own normalisation of the data base (zarr-engine/source.ts), so scopes agree.
    if (typeof doc.data_base === "string") {
      options.onIndex?.(id, {
        sourceCommit: doc.source_commit,
        convertedAt: doc.updated_utc ?? null,
        dataBase: doc.data_base.endsWith("/") ? doc.data_base : `${doc.data_base}/`,
      });
    }
    kept.delete(id);
    kept.set(id, value);
    while (kept.size > MAX_KEPT_INDEXES) {
      const oldest = kept.keys().next();
      if (oldest.done) break;
      kept.delete(oldest.value);
    }
  };

  // One request per dataset at a time: a call that finds one in flight waits for its answer
  // instead of sending its own, so there is one answer to apply to `kept` and `onIndex`, never
  // two that could land out of order. The entry is dropped when the flight settles, so the next
  // call starts a new request (a conditional one) and nothing is cached beyond the flight.
  const flights = new Map<string, Promise<IndexReadResult>>();
  const readOnce = async (datasetId: string): Promise<IndexReadResult> => {
    const url = `${base}/${datasetId}/zarr/index.json`;
    const previous = kept.get(datasetId);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (previous?.etag) headers["If-None-Match"] = previous.etag;
    let response: Response;
    let unreachable = false;
    try {
      response = await publicFetcher(() => {
        unreachable = true;
      })(url, { headers });
    } catch (err) {
      return {
        status: "invalid",
        detail: `index.json fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        ...(unreachable ? { unreachable: true as const } : {}),
      };
    }
    if (response.status === 304 && previous) {
      await response.body?.cancel().catch(() => undefined);
      keep(datasetId, previous);
      return previous;
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      kept.delete(datasetId);
      return { status: "not_found" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: "invalid", detail: `index.json fetch answered HTTP ${response.status}` };
    }
    const tooLarge = (size: number): IndexReadResult => ({
      status: "too_large",
      detail: `dataset "${datasetId}"'s index.json is ${size} bytes, over this server's ${MAX_INDEX_BYTES}-byte inline-parse limit. It is public at ${publicUrlOr(url, base, "the NEMAR_ZARR_BASE address")} -- read it directly.`,
    });
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_INDEX_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      return tooLarge(declared);
    }
    let body: Awaited<ReturnType<typeof readBodyCapped>>;
    try {
      body = await readBodyCapped(response, MAX_INDEX_BYTES);
    } catch (err) {
      return {
        status: "invalid",
        detail: `index.json body could not be read: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (body.exceeded) return tooLarge(MAX_INDEX_BYTES + 1);
    const parsed = parseIndexText(
      new TextDecoder().decode(body.bytes),
      response.headers.get("etag"),
      body.bytes.length,
    );
    if (parsed.status === "ok") keep(datasetId, parsed);
    else kept.delete(datasetId);
    return parsed;
  };

  return {
    read(datasetId) {
      const running = flights.get(datasetId);
      if (running) return running;
      const flight = readOnce(datasetId).finally(() => flights.delete(datasetId));
      flights.set(datasetId, flight);
      return flight;
    },
  };
}
