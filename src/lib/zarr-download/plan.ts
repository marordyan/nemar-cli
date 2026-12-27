/**
 * What a run will fetch: the stores the selection picks out of `index.json`, and for each store
 * the object list derived from its `zarr.json` documents (anonymous listing is denied, so keys
 * are derived, never listed).
 *
 * The documents are fetched in rounds (root, channel groups, arrays) by the caller's `getDoc`,
 * which writes each into the version folder by the normal temporary-file-and-rename path, so a
 * run that is declined at the size prompt still leaves a valid metadata-only download. With
 * `level0Only` the `view/*` objects, `zarr.json` included, are left out.
 */

import {
  ZarrKeyDerivationError,
  arrayKeysFromGroup,
  chunkDigestsFromArray,
  chunkKeysForArray,
  eventsArrayKeys,
  groupKeysFromStoreRoot,
  maxStoredBytesPerChunk,
} from "../../../shared/contract/zarr-download.js";
import type { ZarrIndex, ZarrStore } from "../../../shared/contract/zarr-index.js";
import { prefixSelects } from "../../../shared/contract/zarr-links.js";
import { type BidsFilterOptions, buildBidsFilterArgs, matchesBidsFilter } from "../bids-filter.js";
import type { AbsentRule, ObjectKind, PlannedObject, StorePlan } from "./types.js";

export class ZarrSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZarrSelectionError";
  }
}

export interface RunSelection {
  /** The recording filters, as `nemar dataset download` takes them. */
  filters: Pick<BidsFilterOptions, "subjects" | "sessions" | "tasks" | "runs" | "datatypes">;
  /** Store paths (`<...>.zarr`) named directly, which a link parser supplies. */
  stores?: string[];
  /** Path prefixes (from links or BIDS paths, `shared/contract/zarr-links.ts`): each selects
   *  every recording it equals, contains or points inside. Resolved here against the index. */
  prefixes?: string[];
  /** The links as the user gave them, recorded so a later `--update` can re-resolve them. */
  links?: string[];
}

export interface MissingRecording {
  path: string;
  zarr?: string;
  source: "failures" | "pending";
  reason: string;
}

export interface ResolvedSelection {
  stores: ZarrStore[];
  /** Recordings the selection covers that the index lists under `failures` or `pending`:
   *  positive evidence that they are not served, which makes a finished run `partial`. */
  missing: MissingRecording[];
}

/** Names the downloader keeps for itself inside a version folder. */
const RESERVED_FIRST_SEGMENTS = new Set([".nemar", "index.json", "events.parquet"]);

export function isReservedStorePath(zarr: string): boolean {
  return RESERVED_FIRST_SEGMENTS.has(zarr.split("/")[0] as string);
}

/** Pick the selected stores out of the index. Throws {@link ZarrSelectionError} for a named
 *  store the index does not list, a reserved name, or a filter that matches nothing. */
export function resolveSelection(index: ZarrIndex, selection: RunSelection): ResolvedSelection {
  const hasStores = selection.stores !== undefined && selection.stores.length > 0;
  const prefixes = selection.prefixes ?? [];
  const explicit = hasStores || prefixes.length > 0;
  const filter = buildBidsFilterArgs(selection.filters);
  const wanted = new Set(selection.stores ?? []);
  const inSelection = (item: { path: string; zarr?: string }): boolean =>
    explicit
      ? (item.zarr !== undefined && wanted.has(item.zarr)) ||
        prefixes.some((p) => prefixSelects(p, item))
      : matchesBidsFilter(item.path, filter);

  if (hasStores) {
    const known = new Set([
      ...index.stores.map((s) => s.zarr),
      ...index.failures.flatMap((f) => (f.zarr ? [f.zarr] : [])),
      ...index.pending.map((p) => p.zarr),
    ]);
    const unknown = [...wanted].filter((z) => !known.has(z));
    if (unknown.length > 0) {
      throw new ZarrSelectionError(
        `${index.dataset_id}'s index does not list ${unknown.slice(0, 3).join(", ")}${unknown.length > 3 ? ` and ${unknown.length - 3} more` : ""}`,
      );
    }
  }

  const stores = index.stores.filter(inSelection);
  for (const s of stores) {
    if (isReservedStorePath(s.zarr)) {
      throw new ZarrSelectionError(`the index names a store with a reserved name: ${s.zarr}`);
    }
  }
  const missing: MissingRecording[] = [
    ...index.failures.filter(inSelection).map((f) => ({
      path: f.path,
      ...(f.zarr ? { zarr: f.zarr } : {}),
      source: "failures" as const,
      reason: f.reason,
    })),
    ...index.pending.filter(inSelection).map((p) => ({
      path: p.path,
      zarr: p.zarr,
      source: "pending" as const,
      reason: p.reason,
    })),
  ];
  if (
    stores.length === 0 &&
    missing.length === 0 &&
    (explicit || buildBidsFilterArgs(selection.filters).active)
  ) {
    throw new ZarrSelectionError(`no recording of ${index.dataset_id} matches the selection`);
  }
  return { stores, missing };
}

/** The last path segment pair `view/<L>` of an array path, as its stratum. */
function viewLevelOf(arrayPath: string): string {
  const m = /\/view\/(\d+)$/.exec(arrayPath);
  return m ? `view:${m[1]}` : "view";
}

export interface PlanStoreOptions {
  level0Only: boolean;
  metadataOnly: boolean;
}

/**
 * Plan one store. `getDoc(fullKey, kind)` fetches a `zarr.json` into the version folder and
 * returns it parsed; it throws to stop the plan of this store (the caller records why).
 */
export async function planStore(
  store: Pick<ZarrStore, "zarr" | "path" | "updated_utc">,
  getDoc: (fullKey: string, kind: ObjectKind) => Promise<unknown>,
  options: PlanStoreOptions,
): Promise<StorePlan> {
  const { zarr } = store;
  const rel = (fullKey: string): string => fullKey.slice(zarr.length + 1);
  const meta: PlannedObject[] = [];
  const level0: PlannedObject[] = [];
  const views: PlannedObject[] = [];
  const unbounded: string[] = [];
  const metaObject = (fullKey: string, kind: ObjectKind): PlannedObject => ({
    key: rel(fullKey),
    fullKey,
    kind,
    stratum: "meta",
    bound: null,
    position: 0,
  });
  const fetchMeta = async (fullKey: string, kind: ObjectKind): Promise<unknown> => {
    const doc = await getDoc(fullKey, kind);
    meta.push(metaObject(fullKey, kind));
    return doc;
  };

  /**
   * Plan the chunks of one array. `absentFor(array has no digests)` is the heuristic that may
   * accept a 403 on a chunk of it; an array that carries `chunk_digests` gets none, and is
   * asked only for the keys the digests name.
   */
  function addChunks(
    arrayKey: string,
    doc: unknown,
    kind: "level0" | "view",
    stratum: string,
    into: PlannedObject[],
    absent: AbsentRule | undefined,
  ): void {
    const arrayPath = arrayKey.slice(0, -"/zarr.json".length);
    const derived = chunkKeysForArray(arrayPath, doc);
    const perChunk = maxStoredBytesPerChunk(doc);
    if (perChunk === null && derived.length > 0) unbounded.push(arrayPath);
    const digests = chunkDigestsFromArray(doc);
    const named = new Map<string, string>();
    if (digests !== null) {
      const derivedSet = new Set(derived);
      for (const [key, digest] of Object.entries(digests)) {
        const full = `${arrayPath}/${key}`;
        if (!derivedSet.has(full)) {
          throw new ZarrKeyDerivationError(
            `${arrayPath}/zarr.json names a chunk the layout does not derive: ${key}`,
          );
        }
        named.set(full, digest);
      }
    }
    // Once an array carries its digests, a key it does not name is never requested.
    const keys = digests === null ? derived : derived.filter((k) => named.has(k));
    keys.forEach((fullKey, i) => {
      const producerDigest = named.get(fullKey);
      into.push({
        key: rel(fullKey),
        fullKey,
        kind,
        stratum,
        bound: perChunk,
        ...(producerDigest !== undefined ? { producerDigest } : {}),
        position: i / keys.length,
        ...(digests === null && absent !== undefined ? { absent } : {}),
      });
    });
  }

  const rootKey = `${zarr}/zarr.json`;
  const rootDoc = await fetchMeta(rootKey, "meta0");

  for (const groupKey of groupKeysFromStoreRoot(zarr, rootDoc)) {
    const group = groupKey.slice(zarr.length + 1, -"/zarr.json".length);
    const groupDoc = await fetchMeta(groupKey, "meta0");

    const [levelZeroKey, viewGroupKey, ...viewLevelKeys] = arrayKeysFromGroup(
      zarr,
      group,
      groupDoc,
    ) as [string, string, ...string[]];
    const levelZeroDoc = await fetchMeta(levelZeroKey, "meta0");
    const levelZeroDigests = chunkDigestsFromArray(levelZeroDoc);
    // The constant-group heuristic needs the level-0 array's own say (its per-channel scales)
    // and, to be consulted at all, no digests on it.
    const firstShard = chunkKeysForArray(
      levelZeroKey.slice(0, -"/zarr.json".length),
      levelZeroDoc,
    )[0];
    const constantGroup: AbsentRule | undefined =
      levelZeroDigests === null && firstShard !== undefined && hasConstantScales(levelZeroDoc)
        ? { rule: "constant-group", firstShard }
        : undefined;
    if (!options.metadataOnly) {
      addChunks(levelZeroKey, levelZeroDoc, "level0", "level0", level0, constantGroup);
    }
    if (options.level0Only) continue;
    await fetchMeta(viewGroupKey, "metaView");
    for (const key of viewLevelKeys) {
      const doc = await fetchMeta(key, "metaView");
      if (!options.metadataOnly) {
        addChunks(
          key,
          doc,
          "view",
          viewLevelOf(key.slice(0, -"/zarr.json".length)),
          views,
          constantGroup,
        );
      }
    }
  }

  // The store root does not list its `events` group; its arrays exist only when it has events.
  const eventsKey = `${zarr}/events/zarr.json`;
  const eventsDoc = await fetchMeta(eventsKey, "meta0");
  const eventChunks: PlannedObject[] = [];
  for (const key of eventsArrayKeys(zarr, eventsDoc)) {
    const doc = await fetchMeta(key, "meta0");
    if (!options.metadataOnly) {
      addChunks(key, doc, "level0", "events", eventChunks, { rule: "events" });
    }
  }

  return {
    zarr,
    path: store.path,
    ...(store.updated_utc ? { updated_utc: store.updated_utc } : {}),
    meta,
    chunks: [...level0, ...eventChunks, ...views],
    unboundedArrays: unbounded,
  };
}

/** Does the level-0 array declare a scale of 0 or 1 for every channel? (`attributes.scale`, one
 *  number per channel.) Part of a compatibility heuristic, see `acceptsAbsentFill`. */
export function hasConstantScales(levelZeroDoc: unknown): boolean {
  const scale = (levelZeroDoc as { attributes?: { scale?: unknown } } | null)?.attributes?.scale;
  return Array.isArray(scale) && scale.length > 0 && scale.every((x) => x === 0 || x === 1);
}
