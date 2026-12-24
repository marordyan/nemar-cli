/**
 * The CLI host's `ToolFetch` (ADR 0196 decision 2): the stack `nemar zarr read` builds
 * (`createPublicFetcher` -> `withBodyCaps` -> `withRangeCache` -> `withDiskRangeCache`),
 * behind the tools' `fetch(input, init)` signature.
 *
 * Public data only, no credentials, https (or loopback http) only, every body bounded
 * (`zarr-engine/http.ts`). A `Range` read of a dataset's Zarr objects is cached in memory
 * and on disk under that dataset's conversion identity, so a repeated window sends no
 * request; the identity comes from `identityOf`, which the host feeds from the catalog row
 * it just read (a re-converted dataset gets a new identity, hence new keys). A `HEAD`
 * (hyparquet's size probe) and a request without `Range` pass through uncached.
 */

import type { ToolFetch } from "../../../shared/mcp/deps.js";
import { type DiskCache, diskRangeKey, withDiskRangeCache } from "../zarr-engine/disk-cache.js";
import {
  type BaseFetch,
  DEFAULT_RANGE_CACHE_BYTES,
  RangeCache,
  createPublicFetcher,
  storeIdentity,
  withBodyCaps,
  withRangeCache,
} from "../zarr-engine/http.js";

/** The dataset id a Zarr object URL belongs to (`.../<id>/zarr/...`), or null. */
const DATASET_IN_URL_RE = /\/((?:nm|on|xx)\d{6})\/zarr\//;

/** What the last `index.json` read said about a dataset's Zarr copy: the same three facts
 *  `nemar zarr read` builds its cache scope from, so the two share cached ranges. */
export interface ConversionIdentity {
  sourceCommit: string;
  convertedAt: string | null;
  /** The index's `data_base`, with a trailing slash. */
  dataBase: string;
}

export interface ToolFetchOptions {
  disk?: DiskCache;
  rangeCacheBytes?: number;
  /** The version the last index read of a dataset described, or undefined when none is known. */
  identityOf: (datasetId: string) => ConversionIdentity | undefined;
  baseFetch?: BaseFetch;
}

export interface ToolFetchHandle {
  fetch: ToolFetch;
  /** Drop the cached bodies (memory and disk) of these `Range` reads, after a window could not
   *  decode them; the next read fetches them again. */
  forgetRanges(ranges: ReadonlyArray<{ url: string; range: string }>): void;
}

export function createToolFetch(options: ToolFetchOptions): ToolFetchHandle {
  const publicFetcher = createPublicFetcher(options.baseFetch);
  const capped = withBodyCaps(publicFetcher);
  const rangeCache = new RangeCache("public", options.rangeCacheBytes ?? DEFAULT_RANGE_CACHE_BYTES);
  const disk = options.disk?.enabled ? options.disk : undefined;

  const scopeFor = (id: string, identity: ConversionIdentity): string =>
    storeIdentity("public", {
      dataBase: identity.dataBase,
      datasetId: id,
      sourceCommit: identity.sourceCommit,
      convertedAt: identity.convertedAt,
    });

  const fetchTool: ToolFetch = async (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = request ? request.url : String(input);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    // The cores read `init.headers.Range` by that exact spelling.
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? request?.headers).forEach((value, name) => {
      headers[name.toLowerCase() === "range" ? "Range" : name] = value;
    });
    if (method !== "GET" && method !== "HEAD") {
      throw new Error(`nemar mcp serve fetches with GET and HEAD only, not ${method} (${url})`);
    }
    if (method === "HEAD") {
      // The size probe: its Content-Length is the answer, so it skips the body-capping wrapper.
      return publicFetcher(url, { method, headers } as Parameters<typeof publicFetcher>[1]);
    }
    const id = DATASET_IN_URL_RE.exec(url)?.[1];
    const identity = id ? options.identityOf(id) : undefined;
    if (headers.Range === undefined || id === undefined || identity === undefined) {
      return capped(url, { headers });
    }
    const scope = scopeFor(id, identity);
    const underneath = disk ? withDiskRangeCache(capped, disk, scope) : capped;
    return withRangeCache(underneath, rangeCache, scope)(url, { headers });
  };

  return {
    fetch: fetchTool,
    forgetRanges(ranges) {
      for (const { url, range } of ranges) {
        const id = DATASET_IN_URL_RE.exec(url)?.[1];
        const identity = id ? options.identityOf(id) : undefined;
        if (id === undefined || identity === undefined) continue;
        const scope = scopeFor(id, identity);
        rangeCache.delete(url, range, scope);
        disk?.delete(diskRangeKey(scope, url, range));
      }
    },
  };
}
