/**
 * Where the engine's data comes from, and how a dataset becomes a bound recording.
 *
 * {@link DataSource} is the seam: it resolves a dataset to its Zarr index, a fetcher for the
 * bytes, a cache for the read core's JSON, and the dataset's records. There is one
 * implementation, {@link publicSource}, which serves public Zarr from `NEMAR_ZARR_BASE`
 * and never sends a credential. It may also be given the downloaded copy
 * (`local-copy.ts`, ADR 0198 decision 7), which {@link openRecording} then reads instead where
 * it covers the recording. `server.ts` and `window.ts` see only the interface, so a
 * private source can be added without rewriting them. The rule for credentials when one is
 * added is in ADR 0120: per request, only to an origin `src/lib/data-hosts.ts` admits, never
 * because "this dataset is private", never across a redirect, and never from the index's
 * `data_base`, which is a published document.
 *
 * {@link openRecording} turns a dataset id and a recording into a {@link Binding}: the
 * `opened` fields (the BIDS path, the neuroschema `record`, the representations) and what
 * the window reader needs (the index, store, group and geometry). Failures are
 * {@link SourceFailure}s that carry the protocol error code (ADR 0120 decisions 4 and 5):
 *
 *   index 404, unknown recording or representation, no zarr group  -> not_found
 *   a legacy index (format_version other than 3)                   -> not_ready
 *   index 5xx, network failure, unparseable index, a group the
 *   index does not describe well enough, bad array metadata        -> upstream_error
 *
 * With a copy, a recording's bytes come wholly from the copy or wholly from the host: from the
 * copy's version of the live version when its store is covered, and, when `index.json` cannot be
 * reached at all, from the newest usable version and its own index (never an older one that
 * happens to hold the recording).
 *
 * The record is best effort (ADR 0005, ADR 0077): a missing, unreadable or malformed
 * `records.json` gives `record: null` and one warning line, never a failed open.
 */

import { z } from "zod";
import { dataPlaneVersionListingSchema } from "../../../shared/contract/data-plane.js";
import type { ProvenanceSource } from "../../../shared/contract/mcp.js";
import type {
  BoundZarrRepresentation,
  EngineErrorCode,
  ZarrRepresentation,
} from "../../../shared/contract/zarr-engine-protocol.js";
import {
  DATASET_ID_RE,
  type ZarrArrayMetadata,
  type ZarrGroup,
  type ZarrStore,
  zarrIndexLegacySchema,
  zarrIndexSchema,
} from "../../../shared/contract/zarr-index.js";
import {
  differentVersionNote,
  notDownloadedOfflineMessage,
  notDownloadedYetNote,
  offlineNote,
  readFromCopyNote,
  sourceOf,
} from "../../../shared/mcp/copy.js";
import { loadLevel0ArrayMetadata } from "../../../shared/zarr/array-metadata.js";
import type { CacheKey, Fetcher, JsonCache } from "../../../shared/zarr/interfaces.js";
import { nInnerForShard } from "../../../shared/zarr/sharding.js";
import { INDEX_TIMEOUT_MS, watchedTransport } from "../mcp/index-source.js";
import { publicUrlOr } from "../public-url.js";
import {
  type DiskCache,
  TieredJsonCache,
  diskJsonKey,
  diskRangeKey,
  withDiskRangeCache,
} from "./disk-cache.js";
import {
  type BaseFetch,
  DATA_PLANE_SETTING,
  DEFAULT_RANGE_CACHE_BYTES,
  type EngineBases,
  MemoryJsonCache,
  RangeCache,
  type SourceKind,
  ZARR_BASE_ENV,
  checkHost,
  createPublicFetcher,
  fetchJsonDocument,
  isPlainHttpBase,
  resolveBases,
  storeIdentity,
  withBodyCaps,
  withRangeCache,
} from "./http.js";
import type { EngineCopy, HeldCopy } from "./local-copy.js";

/** The most `index.json` the engine parses: the MCP's bound (`MAX_INDEX_BYTES`). The recorded
 *  index sizes it is judged against are `INDEX_SIZE_SURVEY` in `backend/src/mcp/index-reader.ts`. */
export const MAX_INDEX_BYTES = 24 * 1024 * 1024;
const MAX_LISTING_BYTES = 1024 * 1024;
const MAX_RECORDS_BYTES = 64 * 1024 * 1024;
/** The most serialized JSON (UTF-8 bytes) the matched `record` may take in an `opened` reply.
 *  A larger one is dropped like a missing record (ADR 0005, ADR 0077), so a hostile or broken
 *  `records.json` cannot make the reply too big to frame. */
export const RECORD_MAX_BYTES = 256 * 1024;

/** How many datasets' parsed indexes, and how many datasets' records, the process keeps: the
 *  most recently used ones. An index can be megabytes and a long-lived engine may visit any
 *  number of datasets, so the maps are bounded; an evicted dataset is fetched again. */
export const MAX_CACHED_DATASETS = 4;

/** A small least-recently-used map: a `get` refreshes, a `set` past `max` drops the oldest. */
class LruCache<V> {
  private readonly entries = new Map<string, V>();
  constructor(private readonly max: number) {}

  get(key: string): V | undefined {
    const hit = this.entries.get(key);
    if (hit === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

/**
 * The v3 index schema with the two base URLs relaxed from "https" to "any string". The shared
 * schema is the producer's contract and stays untouched; the engine applies its own host rule
 * (`checkHost`: https, or http to a loopback address) to both bases instead, so a test can
 * stand an origin up on 127.0.0.1 and nothing else changes.
 */
const engineIndexSchema = zarrIndexSchema.extend({
  contract_base: z.string(),
  data_base: z.string(),
});
export type EngineIndex = z.infer<typeof engineIndexSchema>;

export interface SourceFailure {
  ok: false;
  code: EngineErrorCode;
  message: string;
}
export type SourceResult<T> = { ok: true; value: T } | SourceFailure;

function fail(code: EngineErrorCode, message: string): SourceFailure {
  return { ok: false, code, message };
}

export type IndexOutcome =
  | { status: "ok"; index: EngineIndex }
  | { status: "legacy"; formatVersion: number }
  | { status: "not_found" }
  /** `unreachable`: a transport failure, no answer at all. Only said of a dataset the copy
   *  holds. */
  | { status: "error"; detail: string; unreachable?: true };

export type RecordsOutcome =
  | { status: "ok"; records: unknown[] }
  | { status: "unavailable"; detail: string };

/** What identifies one converted store for caching: the fields of `Binding.cacheKey` and the
 *  data base. */
export interface StoreRef {
  dataBase: string;
  datasetId: string;
  sourceCommit: string;
  convertedAt: string | null;
}

/** What one window read through a store's caches: every `Range` it asked for and every JSON
 *  cache entry that answered it or that it stored. */
export interface WindowReads {
  ranges: Array<{ url: string; range: string }>;
  json: CacheKey[];
}

/** Everything the engine needs from a place that holds datasets. */
export interface DataSource {
  readonly kind: SourceKind;
  /** The downloaded copy, when the host has a data root. */
  readonly copy?: EngineCopy;
  /** Test hook: runs after a window was read from a copy and before the copy is checked again. */
  afterLocalRead?(): void | Promise<void>;
  /** Fetches the data bytes and `zarr.json` for one store. Range caching is keyed by the
   *  store's identity (see `storeIdentity`), so a re-converted store never reads old bytes. */
  fetcherFor(store: StoreRef): Fetcher;
  /** The in-memory tier of the read core's footer and array-metadata cache. */
  readonly jsonCache: JsonCache;
  /** The footer and array-metadata cache for one store (memory, then disk when there is one),
   *  keyed by the store's identity. */
  jsonCacheFor(store: StoreRef): JsonCache;
  /** Drop every cached entry (memory and disk) a window read or stored, after the window could not decode
   *  what it read: a corrupt entry on disk would otherwise fail every later read until the cache
   *  was cleared by hand. The next read fetches those bytes again. Optional: a source without
   *  caches of its own has nothing to drop. */
  forget?(store: StoreRef, reads: WindowReads): void;
  /** The dataset's Zarr index, parsed; the {@link MAX_CACHED_DATASETS} most recent are kept. */
  readIndex(datasetId: string): Promise<IndexOutcome>;
  /** The dataset's latest published `records.json`. */
  readRecords(datasetId: string): Promise<RecordsOutcome>;
}

/** Parse an index document: v3 against the engine schema, any other format_version as legacy.
 *  The index is a published document, so its bases are only as trusted as the host that served
 *  it: they must be `https`, and plain `http` to loopback only when `allowLoopbackHttp` (the
 *  engine's own zarr base is itself plain http to loopback, as in a test). */
export function parseIndexDocument(
  doc: unknown,
  datasetId: string,
  allowLoopbackHttp: boolean,
): IndexOutcome {
  const claimsV3 =
    typeof doc === "object" &&
    doc !== null &&
    (doc as { format_version?: unknown }).format_version === 3;
  if (claimsV3) {
    const parsed = engineIndexSchema.safeParse(doc);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        status: "error",
        detail: `index.json for ${datasetId} is not a valid v3 index: ${issue?.path.join(".")} ${issue?.message}`,
      };
    }
    if (parsed.data.dataset_id !== datasetId) {
      return {
        status: "error",
        detail: `index.json for ${datasetId} names dataset ${parsed.data.dataset_id}`,
      };
    }
    for (const field of ["data_base", "contract_base"] as const) {
      const check = checkHost(parsed.data[field]);
      if (!check.ok) {
        return { status: "error", detail: `index.json ${field} is not allowed: ${check.reason}` };
      }
      if (check.url.protocol === "http:" && !allowLoopbackHttp) {
        return {
          status: "error",
          detail: `index.json ${field} is not allowed: plain http, but this engine's zarr base is https`,
        };
      }
    }
    return { status: "ok", index: parsed.data };
  }
  const legacy = zarrIndexLegacySchema.safeParse(doc);
  if (legacy.success) return { status: "legacy", formatVersion: legacy.data.format_version };
  return { status: "error", detail: `index.json for ${datasetId} is not a Zarr index` };
}

export interface PublicSourceOptions {
  bases?: EngineBases;
  /** Bound on cached `206` bodies, in bytes. */
  rangeCacheBytes?: number;
  /** The disk cache behind the in-memory ones; none unless given (the engine passes one). Only
   *  this source writes it, and `index.json` never goes into it. */
  diskCache?: DiskCache;
  /** The transport under the public fetcher; `fetch` unless a test needs another one. */
  baseFetch?: BaseFetch;
  /** The downloaded copy to read where it covers a recording; none unless given. */
  copy?: EngineCopy;
  /** See {@link DataSource.afterLocalRead}. */
  afterLocalRead?: () => void | Promise<void>;
  /** With a copy of the dataset, give up on `index.json` after this long (default {@link INDEX_TIMEOUT_MS}). */
  indexTimeoutMs?: number;
}

/** The public source: Zarr from `NEMAR_ZARR_BASE`, records from the data plane, no credentials. */
export function publicSource(options: PublicSourceOptions = {}): DataSource {
  const bases = options.bases ?? resolveBases();
  const rangeCache = new RangeCache("public", options.rangeCacheBytes ?? DEFAULT_RANGE_CACHE_BYTES);
  // JSON documents read their own bodies with their own caps; the read core's fetcher
  // gets every body bounded here, under the range cache.
  const zarrSetting = { base: bases.zarrBase, label: ZARR_BASE_ENV };
  const planeSetting = { base: bases.dataPlaneBase, label: DATA_PLANE_SETTING };
  const publicFetcher = createPublicFetcher(options.baseFetch, [zarrSetting, planeSetting]);
  const allowLoopbackHttp = isPlainHttpBase(bases.zarrBase);
  const capped = withBodyCaps(publicFetcher);
  const disk = options.diskCache?.enabled ? options.diskCache : undefined;
  const jsonCache = new MemoryJsonCache("public");
  const indexes = new LruCache<EngineIndex>(MAX_CACHED_DATASETS);
  const records = new LruCache<unknown[]>(MAX_CACHED_DATASETS);
  // Datasets whose index could not be reached: their records requests get the same timeout, so
  // that an offline read of a copy cannot hang on them.
  const unreachableDatasets = new Set<string>();
  const timedFetcher = (onUnreachable: () => void = () => {}) =>
    createPublicFetcher(
      watchedTransport(
        options.baseFetch ?? ((url, init) => fetch(url, init)),
        options.indexTimeoutMs ?? INDEX_TIMEOUT_MS,
        onUnreachable,
      ),
      [zarrSetting, planeSetting],
    );

  return {
    kind: "public",
    ...(options.copy ? { copy: options.copy } : {}),
    ...(options.afterLocalRead ? { afterLocalRead: options.afterLocalRead } : {}),
    fetcherFor(store) {
      const scope = storeIdentity("public", store);
      const underneath = disk ? withDiskRangeCache(capped, disk, scope) : capped;
      return withRangeCache(underneath, rangeCache, scope);
    },
    jsonCache,
    jsonCacheFor(store) {
      return disk
        ? new TieredJsonCache(jsonCache, disk, storeIdentity("public", store))
        : jsonCache;
    },

    forget(store, reads) {
      const scope = storeIdentity("public", store);
      for (const { url, range } of reads.ranges) {
        rangeCache.delete(url, range, scope);
        disk?.delete(diskRangeKey(scope, url, range));
      }
      for (const key of reads.json) {
        jsonCache.delete(key);
        disk?.delete(diskJsonKey(scope, key));
      }
    },

    async readIndex(datasetId) {
      const cached = indexes.get(datasetId);
      if (cached) return { status: "ok", index: cached };
      const url = `${bases.zarrBase}/${datasetId}/zarr/index.json`;
      // With a copy of this dataset to fall back to, "no answer" must be told apart and must come in time.
      let unreachable = false;
      const indexFetcher = options.copy?.holds(datasetId)
        ? timedFetcher(() => {
            unreachable = true;
          })
        : publicFetcher;
      const fetched = await fetchJsonDocument(indexFetcher, url, MAX_INDEX_BYTES, zarrSetting);
      if (fetched.status === "not_found") return { status: "not_found" };
      if (fetched.status === "error") {
        if (!unreachable) return { status: "error", detail: fetched.detail };
        unreachableDatasets.add(datasetId);
        return { status: "error", detail: fetched.detail, unreachable: true };
      }
      const outcome = parseIndexDocument(fetched.doc, datasetId, allowLoopbackHttp);
      if (outcome.status === "ok") indexes.set(datasetId, outcome.index);
      return outcome;
    },

    async readRecords(datasetId) {
      const cached = records.get(datasetId);
      if (cached) return { status: "ok", records: cached };
      const listingUrl = `${bases.dataPlaneBase}/${datasetId}`;
      const fetcher = unreachableDatasets.has(datasetId) ? timedFetcher() : publicFetcher;
      const listing = await fetchJsonDocument(fetcher, listingUrl, MAX_LISTING_BYTES, planeSetting);
      const shown = (at: string) => publicUrlOr(at, planeSetting.base, planeSetting.label);
      const shownListing = shown(listingUrl);
      if (listing.status !== "ok") {
        return {
          status: "unavailable",
          detail: listing.status === "error" ? listing.detail : `${shownListing} not found`,
        };
      }
      const parsed = dataPlaneVersionListingSchema.safeParse(listing.doc);
      if (!parsed.success) {
        return { status: "unavailable", detail: `${shownListing} is not a version listing` };
      }
      const latest = parsed.data.latest || parsed.data.versions[0]?.version;
      if (!latest) return { status: "unavailable", detail: `${shownListing} lists no version` };
      const url = `${listingUrl}/${encodeURIComponent(latest)}/records.json`;
      const doc = await fetchJsonDocument(fetcher, url, MAX_RECORDS_BYTES, planeSetting);
      if (doc.status !== "ok") {
        return {
          status: "unavailable",
          detail: doc.status === "error" ? doc.detail : `${shown(url)} not found`,
        };
      }
      if (!Array.isArray(doc.doc)) {
        return { status: "unavailable", detail: `${shown(url)} is not an array of records` };
      }
      records.set(datasetId, doc.doc);
      return { status: "ok", records: doc.doc };
    },
  };
}

/** The read geometry of a bound group, checked once at open. */
export interface GroupGeometry {
  rate: number;
  nChannels: number;
  nSamples: number;
  chunkSamples: number;
  shardSamples: number;
  nInner: number;
}

/** What an `open` produced: the `opened` fields and what the window reader reads from. */
export interface Binding {
  datasetId: string;
  /** The BIDS path, even when `open` named the store's zarr path. */
  recording: string;
  representationId: string;
  record: Record<string, unknown> | null;
  representations: ZarrRepresentation[];
  bound: BoundZarrRepresentation;
  index: EngineIndex;
  store: ZarrStore;
  group: ZarrGroup;
  geometry: GroupGeometry;
  /** What the recipe reports about the array: its Zarr data type and codecs. */
  arrayMetadata: { data_type: string; codecs: ZarrArrayMetadata["codecs"] };
  /** `index.data_base` with a trailing slash, as the read core joins it. */
  dataBase: string;
  /** Dataset identity for the read core's cache entries. */
  cacheKey: Omit<CacheKey, "projection">;
  /** Fetches this store's bytes; its range cache is keyed by the store's identity. */
  fetcher: Fetcher;
  /** This store's footer and array-metadata cache. */
  jsonCache: JsonCache;
  /** Where the bytes come from and what to say about it; absent when no copy was involved. */
  provenance?: Provenance;
  /** Set exactly when `fetcher` reads the downloaded copy. */
  local?: {
    /** Does the manifest on disk still cover the store? */
    stillCovers(): boolean;
    /** The same recording read from the host instead; null offline. */
    remote: (() => Promise<SourceResult<Binding>>) | null;
  };
}

/** The `source` and `notes` of a `window` reply. */
export interface Provenance {
  source: ProvenanceSource;
  notes: string[];
}

const positive = (n: number | null | undefined): number | null =>
  typeof n === "number" && n > 0 ? n : null;
const atLeastOne = (n: number | null | undefined): number | null =>
  typeof n === "number" && n >= 1 ? n : null;

/** One `zarr` representation per group, with null where the index has no usable value.
 *  `scale` and `offset` are null here; only the bound representation gets them. */
export function representationsFor(store: ZarrStore): ZarrRepresentation[] {
  return (store.groups ?? []).map((g) => ({
    kind: "zarr" as const,
    id: g.name,
    store: store.zarr,
    modality: g.modality ?? null,
    sampling_frequency: positive(g.rate),
    source_sampling_frequency: positive(g.source_rate_hz),
    nchans: atLeastOne(g.n_channels),
    ntimes: atLeastOne(g.n_samples),
    recording_duration: g.duration_s ?? null,
    scale: null,
    offset: null,
  }));
}

/** The record whose `bids_relpath` is the recording, passed through as published. */
function pickRecord(records: unknown[], bidsPath: string): Record<string, unknown> | null {
  for (const r of records) {
    if (
      typeof r === "object" &&
      r !== null &&
      !Array.isArray(r) &&
      (r as { bids_relpath?: unknown }).bids_relpath === bidsPath
    ) {
      return r as Record<string, unknown>;
    }
  }
  return null;
}

/** Why `value` may not be joined onto the data base as path segments, or null: a `..` segment,
 *  a leading `/`, a `?`, `#`, `%` or `\`, or a control character. `%` is refused outright
 *  because the URL parser decodes `%2e%2e` to a `..` segment, and no real name contains it. */
export function unsafePathReason(value: string): string | null {
  if (value.startsWith("/")) return "it starts with /";
  if (value.split("/").includes("..")) return "it has a .. segment";
  if (/[?#%\\]/.test(value)) return "it contains ?, #, % or a backslash";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the check
  if (/[\u0000-\u001f\u007f]/.test(value)) return "it contains a control character";
  return null;
}

export async function openRecording(
  source: DataSource,
  request: { datasetId: string; recording: string; representation?: string },
  warn: (line: string) => void = (line) => console.error(line),
  /** `remoteOnly`: never read the copy. */
  opts: { remoteOnly?: boolean } = {},
): Promise<SourceResult<Binding>> {
  const { datasetId, recording } = request;
  if (!DATASET_ID_RE.test(datasetId)) return fail("not_found", `no dataset ${datasetId}`);

  const copy = opts.remoteOnly ? undefined : source.copy;
  const outcome = await source.readIndex(datasetId);
  // Offline, the newest usable version, whatever it holds: its coverage is checked below.
  let offline: HeldCopy | null = null;
  if (outcome.status === "error" && outcome.unreachable) {
    const choice = copy?.choose(datasetId, "offline");
    if (choice?.kind === "usable") offline = choice.held;
  }
  if (outcome.status === "not_found") {
    return fail(
      "not_found",
      `dataset ${datasetId} has no Zarr index (unknown, private or unpublished)`,
    );
  }
  if (outcome.status === "error" && !offline) return fail("upstream_error", outcome.detail);
  if (outcome.status === "legacy") {
    return fail(
      "not_ready",
      `dataset ${datasetId} still publishes index format ${outcome.formatVersion}; it is waiting for re-conversion`,
    );
  }
  const index = offline ? offline.index : (outcome as { index: EngineIndex }).index;

  const store = index.stores.find((s) => s.path === recording || s.zarr === recording);
  if (!store) {
    return fail(
      "not_found",
      offline
        ? notDownloadedOfflineMessage(`Recording "${recording}"`, datasetId, offline.versionId)
        : `recording ${recording} is not in dataset ${datasetId}`,
    );
  }

  const representations = representationsFor(store);
  if (representations.length === 0) {
    return fail("not_found", `recording ${store.path} has no zarr representation`);
  }
  const wanted = request.representation;
  const chosen =
    wanted === undefined ? representations[0] : representations.find((r) => r.id === wanted);
  if (!chosen) {
    const ids = representations.map((r) => r.id).join(", ");
    return fail(
      "not_found",
      `recording ${store.path} has no representation ${wanted} (has: ${ids})`,
    );
  }
  const group = (store.groups ?? []).find((g) => g.name === chosen.id);
  if (!group) return fail("not_found", `recording ${store.path} has no group ${chosen.id}`);
  // The two names become URL path segments; the index is a published document.
  for (const [what, value] of [
    ["zarr path", store.zarr],
    ["group name", group.name],
  ] as const) {
    const bad = unsafePathReason(value);
    if (bad) {
      return fail(
        "upstream_error",
        `the index's ${what} ${JSON.stringify(value)} for ${datasetId} is refused: ${bad}`,
      );
    }
  }

  // A group the index does not describe well enough to read is a host problem (decision 5).
  const { sampling_frequency: rate, nchans, ntimes } = chosen;
  if (rate === null || nchans === null || ntimes === null) {
    return fail(
      "upstream_error",
      `group ${group.name} of ${store.path} lacks a usable sampling rate, channel count or sample count`,
    );
  }
  if (!group.chunk_samples || !group.shard_samples) {
    return fail(
      "upstream_error",
      `group ${group.name} of ${store.path} carries no chunk_samples/shard_samples`,
    );
  }
  let nInner: number;
  try {
    nInner = nInnerForShard({
      shardSamples: group.shard_samples,
      chunkSamples: group.chunk_samples,
    });
  } catch (err) {
    return fail("upstream_error", err instanceof Error ? err.message : String(err));
  }

  // Where the bytes come from: wholly the copy or wholly the host, decided here.
  let held: HeldCopy | null = null;
  let provenance: Provenance | undefined;
  const fromRemote = (note: string): void => {
    provenance = { source: { kind: "remote" }, notes: [note] };
  };
  if (offline) {
    if (!offline.covers(store.zarr)) {
      return fail(
        "not_found",
        notDownloadedOfflineMessage(`Recording "${store.path}"`, datasetId, offline.versionId),
      );
    }
    held = offline;
    provenance = { source: sourceOf(held, true), notes: [offlineNote(held, "catalog")] };
  } else {
    const choice = copy?.choose(datasetId, index);
    if (choice?.kind === "stale") fromRemote(differentVersionNote(datasetId, choice));
    if (choice?.kind === "usable") {
      if (choice.held.covers(store.zarr)) {
        held = choice.held;
        provenance = { source: sourceOf(held, false), notes: [readFromCopyNote(held)] };
      } else {
        fromRemote(notDownloadedYetNote(`Store ${store.zarr} isn't`, choice.held));
      }
    }
  }

  const dataBase = index.data_base.endsWith("/") ? index.data_base : `${index.data_base}/`;
  const cacheKey = {
    datasetId,
    sourceCommit: index.source_commit,
    // The index's own timestamp changes with a re-conversion; it stands in for the Worker's D1
    // `zarr_converted_at`, which keeps cached byte offsets from outliving the object they index.
    convertedAt: index.updated_utc,
  };
  // A copy read has its own fetcher and cache: nothing of it enters the caches of remote reads.
  const fetcher = held ? held.fetcher : source.fetcherFor({ ...cacheKey, dataBase });
  const jsonCache = held ? held.jsonCache : source.jsonCacheFor({ ...cacheKey, dataBase });
  const meta = await loadLevel0ArrayMetadata({
    fetcher,
    cache: jsonCache,
    ...cacheKey,
    dataBase,
    zarr: store.zarr,
    group: group.name,
  });
  if (!meta.ok) return fail("upstream_error", meta.detail);
  const { scale, offset, dataType } = meta.metadata;
  if (dataType !== "int16") {
    return fail(
      "upstream_error",
      `group ${group.name} of ${store.path} stores ${dataType}, not int16`,
    );
  }
  if (scale.length !== nchans || offset.length !== nchans) {
    return fail(
      "upstream_error",
      `group ${group.name} of ${store.path} has ${nchans} channels but ${scale.length} scale and ${offset.length} offset entries`,
    );
  }

  const bound: BoundZarrRepresentation = {
    ...chosen,
    sampling_frequency: rate,
    nchans,
    ntimes,
    scale,
    offset,
  };
  const listed = representations.map((r) => (r.id === bound.id ? bound : r));

  const recordsOutcome = await source.readRecords(datasetId);
  let record: Record<string, unknown> | null = null;
  if (recordsOutcome.status === "ok") {
    record = pickRecord(recordsOutcome.records, store.path);
    if (!record)
      warn(
        `[zarr-engine] no record for ${JSON.stringify(store.path)} in ${datasetId} records.json`,
      );
    else if (new TextEncoder().encode(JSON.stringify(record)).length > RECORD_MAX_BYTES) {
      warn(
        `[zarr-engine] the record for ${JSON.stringify(store.path)} in ${datasetId} is over ${RECORD_MAX_BYTES} bytes; sending null`,
      );
      record = null;
    }
  } else {
    warn(
      `[zarr-engine] records for ${datasetId} unavailable: ${JSON.stringify(recordsOutcome.detail)}`,
    );
  }

  return {
    ok: true,
    value: {
      datasetId,
      recording: store.path,
      representationId: bound.id,
      record,
      representations: listed,
      bound,
      index,
      store,
      group,
      geometry: {
        rate,
        nChannels: nchans,
        nSamples: ntimes,
        chunkSamples: group.chunk_samples,
        shardSamples: group.shard_samples,
        nInner,
      },
      arrayMetadata: { data_type: dataType, codecs: meta.metadata.codecs },
      dataBase,
      cacheKey,
      fetcher,
      jsonCache,
      ...(provenance ? { provenance } : {}),
      ...(held
        ? {
            local: {
              stillCovers: () => held.stillCovers(store.zarr),
              remote: offline
                ? null
                : () => openRecording(source, request, warn, { remoteOnly: true }),
            },
          }
        : {}),
    },
  };
}
