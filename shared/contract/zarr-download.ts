/**
 * Whole-dataset Zarr download contract (epic #20, phase 0): the pure key
 * derivation, the version identifier, and the on-disk download manifest.
 *
 * Anonymous `ListBucket` is denied on the serving bucket, so a downloader
 * cannot list a store; it derives every object key from the `zarr.json`
 * documents instead. Everything here is pure (no I/O): the caller fetches the
 * documents and hands the parsed JSON in.
 *
 * Convention (see `shared/contract/dataset.ts`): schemas are `.passthrough()`, and no
 * schema here is strict (an old CLI must read a newer writer's manifest). The writer
 * builds its documents from the inferred types, so a misspelled field is a compile error.
 */

import { z } from "zod";
import { SOURCE_COMMIT_RE, zarrArrayMetadataSchema } from "./zarr-index.js";

/** A key derivation input that is not what the converter publishes. Named so a
 *  caller can refuse the store rather than download a guessed key set. */
export class ZarrKeyDerivationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZarrKeyDerivationError";
  }
}

const groupDocSchema = z
  .object({ attributes: z.record(z.string(), z.unknown()).optional() })
  .passthrough();

function attributesOf(doc: unknown, what: string): Record<string, unknown> {
  const parsed = groupDocSchema.safeParse(doc);
  if (!parsed.success) throw new ZarrKeyDerivationError(`${what} is not a zarr.json object`);
  return parsed.data.attributes ?? {};
}

/** One path segment the downloader may turn into a directory or file name: not empty,
 *  not `.` or `..`, no `/`, `\\` or NUL. */
function isSafeSegment(seg: string): boolean {
  return seg !== "" && seg !== "." && seg !== ".." && !/[/\\\0]/.test(seg);
}

/**
 * Refuse a store path from `index.json` that could escape the version directory once it
 * becomes a local path: absolute, empty segments, `.`/`..`, backslashes or NUL. Every
 * function here that builds a key from a store path calls this first.
 */
export function assertSafeStorePath(zarr: string): void {
  if (zarr.startsWith("/") || !zarr.split("/").every(isSafeSegment)) {
    throw new ZarrKeyDerivationError(`unsafe store path in index.json: ${JSON.stringify(zarr)}`);
  }
}

/** The store root's own metadata key: `<zarr>/zarr.json`. */
export function storeMetadataKeys(zarr: string): string[] {
  assertSafeStorePath(zarr);
  return [`${zarr}/zarr.json`];
}

/** `<zarr>/<g>/zarr.json` for each `attributes.channel_groups` of the store root group. */
export function groupKeysFromStoreRoot(zarr: string, rootDoc: unknown): string[] {
  assertSafeStorePath(zarr);
  const groups = attributesOf(rootDoc, `${zarr}/zarr.json`).channel_groups;
  if (!Array.isArray(groups) || groups.some((g) => typeof g !== "string" || !isSafeSegment(g))) {
    throw new ZarrKeyDerivationError(
      `${zarr}/zarr.json attributes.channel_groups must be a list of plain names (no "/", ".", "..")`,
    );
  }
  return (groups as string[]).map((g) => `${zarr}/${g}/zarr.json`);
}

/** The array metadata keys of one channel group: level 0, the `view` group, and
 *  one per `attributes.view_levels`. */
export function arrayKeysFromGroup(zarr: string, group: string, groupDoc: unknown): string[] {
  assertSafeStorePath(zarr);
  if (!isSafeSegment(group)) {
    throw new ZarrKeyDerivationError(`unsafe channel group name: ${JSON.stringify(group)}`);
  }
  const levels = attributesOf(groupDoc, `${zarr}/${group}/zarr.json`).view_levels;
  if (
    !Array.isArray(levels) ||
    levels.some((l) => typeof l !== "number" || !Number.isInteger(l) || l < 1)
  ) {
    throw new ZarrKeyDerivationError(
      `${zarr}/${group}/zarr.json attributes.view_levels must be a list of positive integers`,
    );
  }
  return [
    `${zarr}/${group}/0/zarr.json`,
    `${zarr}/${group}/view/zarr.json`,
    ...(levels as number[]).map((l) => `${zarr}/${group}/view/${l}/zarr.json`),
  ];
}

/**
 * Every chunk object key of one array, by the generic Zarr v3 rule:
 * `ceil(shape / chunk_shape)` chunks per dimension under the `default` key
 * encoding with separator `/`, i.e. `<array>/c/<i>/<j>[/<k>]`. For a sharded
 * array the outer `chunk_shape` is the shard, which is the stored object.
 * Any other chunk grid or key encoding throws: a guessed key set is worse than
 * a refused store. A zero-sized dimension produces no keys.
 */
export function chunkKeysForArray(arrayPath: string, arrayDoc: unknown): string[] {
  const parsed = zarrArrayMetadataSchema.safeParse(arrayDoc);
  if (!parsed.success) {
    throw new ZarrKeyDerivationError(`${arrayPath}/zarr.json is not Zarr v3 array metadata`);
  }
  const doc = parsed.data;
  if (doc.chunk_grid.name !== "regular") {
    throw new ZarrKeyDerivationError(
      `${arrayPath}: unsupported chunk_grid "${doc.chunk_grid.name}" (only "regular")`,
    );
  }
  const chunkShape = doc.chunk_grid.configuration?.chunk_shape;
  if (
    !Array.isArray(chunkShape) ||
    chunkShape.length !== doc.shape.length ||
    chunkShape.some((c) => typeof c !== "number" || !Number.isInteger(c) || c < 1)
  ) {
    throw new ZarrKeyDerivationError(`${arrayPath}: chunk_grid chunk_shape does not match shape`);
  }
  const encoding = (doc as { chunk_key_encoding?: unknown }).chunk_key_encoding as
    | { name?: unknown; configuration?: { separator?: unknown } }
    | undefined;
  const separator = encoding?.configuration?.separator ?? "/";
  if (!encoding || encoding.name !== "default" || separator !== "/") {
    throw new ZarrKeyDerivationError(
      `${arrayPath}: unsupported chunk_key_encoding (only "default" with separator "/")`,
    );
  }
  const counts = doc.shape.map((n, i) => Math.ceil(n / (chunkShape[i] as number)));
  if (counts.some((n) => n === 0)) return [];
  if (doc.shape.length === 0) return [`${arrayPath}/c`];
  let indices: string[] = [""];
  for (const n of counts) {
    const next: string[] = [];
    for (const prefix of indices) {
      for (let i = 0; i < n; i++) next.push(prefix === "" ? `${i}` : `${prefix}/${i}`);
    }
    indices = next;
  }
  return indices.map((idx) => `${arrayPath}/c/${idx}`);
}

/**
 * PROVISIONAL (#3020): the attribute under which the converter will publish
 * per-chunk digests on an array's `attributes`. The name is not fixed yet; this
 * constant is the single place to change when it is.
 */
export const CHUNK_DIGESTS_ATTRIBUTE = "chunk_digests";

/** The per-chunk digests the converter published on this array, keyed by chunk
 *  key, or null when absent (every store today). PROVISIONAL, see
 *  {@link CHUNK_DIGESTS_ATTRIBUTE}. */
export function chunkDigestsFromArray(arrayDoc: unknown): Record<string, string> | null {
  const parsed = zarrArrayMetadataSchema.safeParse(arrayDoc);
  if (!parsed.success) return null;
  const digests = z
    .record(z.string(), z.string())
    .safeParse(parsed.data.attributes?.[CHUNK_DIGESTS_ATTRIBUTE]);
  return digests.success ? digests.data : null;
}

// ---------------------------------------------------------------------------
// Version identifier
// ---------------------------------------------------------------------------

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * The directory-name version of a downloaded copy: the index `updated_utc` with
 * `:` removed (Windows-safe) + `-` + the first 12 hex of `source_commit`, e.g.
 * `2026-11-30T065113Z-fa8340e0760e`. Throws on a malformed input rather than
 * name a directory from it.
 */
export function zarrVersionId(index: { updated_utc: string; source_commit: string }): string {
  if (!ISO_UTC_RE.test(index.updated_utc) || Number.isNaN(Date.parse(index.updated_utc))) {
    throw new Error(`index updated_utc is not an ISO-8601 UTC timestamp: ${index.updated_utc}`);
  }
  if (!SOURCE_COMMIT_RE.test(index.source_commit)) {
    throw new Error("index source_commit is not a full 40-hex SHA");
  }
  return `${index.updated_utc.replaceAll(":", "")}-${index.source_commit.slice(0, 12)}`;
}

// ---------------------------------------------------------------------------
// Download manifest (split layout)
//
// `.nemar/manifest.json` holds the summary; `.nemar/stores/<zarr path>.json`
// holds one store's per-object records. One document would be hundreds of MB
// for a dataset with millions of objects (on004395 has ~2.8M).
// ---------------------------------------------------------------------------

export const MANIFEST_FORMAT = "nemar-zarr-download";
export const MANIFEST_FORMAT_VERSION = 1;

export const manifestAlgorithmSchema = z.enum(["md5-producer", "md5-etag", "sha256", "size"]);
export type ManifestAlgorithm = z.infer<typeof manifestAlgorithmSchema>;

export const manifestStatusSchema = z.enum(["complete", "partial", "in_progress", "inconsistent"]);
export type ManifestStatus = z.infer<typeof manifestStatusSchema>;

const selectionShape = {
  /** Filters the user passed (free-form, recorded for display and resume). */
  filters: z.record(z.string(), z.unknown()),
  /** Store paths (`<...>.zarr`) the selection resolved to. */
  stores: z.array(z.string()),
  level0_only: z.boolean(),
  links: z.boolean(),
};

const storeSummaryShape = {
  zarr: z.string().regex(/\.zarr$/, "must end in .zarr"),
  updated_utc: z.string().optional(),
  object_count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  state: z.enum(["pending", "in_progress", "complete", "failed"]),
};

const manifestShape = {
  format: z.literal(MANIFEST_FORMAT),
  format_version: z.literal(MANIFEST_FORMAT_VERSION),
  dataset_id: z.string(),
  version_id: z.string(),
  updated_utc: z.string(),
  source_commit: z.string().regex(SOURCE_COMMIT_RE, "must be a full 40-hex SHA"),
  status: manifestStatusSchema,
};

/** Read side: lower bound, a newer writer's extra fields pass through. */
export const downloadManifestSchema = z
  .object({
    ...manifestShape,
    selection: z.object(selectionShape).passthrough(),
    stores: z.array(z.object(storeSummaryShape).passthrough()),
  })
  .passthrough();
export type DownloadManifest = z.infer<typeof downloadManifestSchema>;

const objectRecordShape = {
  key: z.string().min(1),
  size: z.number().int().nonnegative(),
  digest: z.string().min(1),
  algorithm: manifestAlgorithmSchema,
  mtime: z.string(),
};

export const storeObjectRecordSchema = z.object(objectRecordShape).passthrough();
export type StoreObjectRecord = z.infer<typeof storeObjectRecordSchema>;

export const storeRecordsSchema = z
  .object({ zarr: z.string(), objects: z.array(storeObjectRecordSchema) })
  .passthrough();
export type StoreRecords = z.infer<typeof storeRecordsSchema>;

/** Manifest paths relative to the version directory. */
export const MANIFEST_PATH = ".nemar/manifest.json";
export function storeRecordsPath(zarr: string): string {
  assertSafeStorePath(zarr);
  return `.nemar/stores/${zarr}.json`;
}
