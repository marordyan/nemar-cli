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
 *
 * Versioning rule: the enums in the manifest are closed and an unknown value is a hard
 * refusal. Therefore adding ANY enum value, or changing what a field means, bumps
 * `format_version`; `parseDownloadManifest` / `parseStoreRecords` check the version before
 * anything else and refuse a newer one with "upgrade nemar" rather than a zod issue list.
 */

import { z } from "zod";
import { SOURCE_COMMIT_RE, zarrArrayMetadataSchema } from "./zarr-index.js";

/** Base of every refusal this module raises, so a caller can catch one class. */
export class ZarrDownloadContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZarrDownloadContractError";
  }
}

/** A key derivation input that is not what the converter publishes. Named so a
 *  caller can refuse the store rather than download a guessed key set. */
export class ZarrKeyDerivationError extends ZarrDownloadContractError {
  constructor(message: string) {
    super(message);
    this.name = "ZarrKeyDerivationError";
  }
}

/** A manifest document written by a newer nemar than this one. */
export class ZarrManifestVersionError extends ZarrDownloadContractError {
  constructor(message: string) {
    super(message);
    this.name = "ZarrManifestVersionError";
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

/** The arrays of a store's `events` group, in this order. */
export const EVENTS_ARRAY_NAMES = ["onset", "duration", "code"] as const;

/**
 * `<zarr>/events/<name>/zarr.json` for the arrays of the store's `events` group, read from its
 * `attributes.n_events`. The store root does not list the group, so it is always derived
 * (`<zarr>/events/zarr.json`, see {@link deriveStoreKeys}); its arrays exist only when there
 * is at least one event: a store with `n_events` 0 has the group and no arrays (observed on
 * live stores, whose arrays answer 403). A missing `n_events`, or one that is not a
 * non-negative integer, is invalid metadata and throws; it is never read as 0.
 */
export function eventsArrayKeys(zarr: string, eventsDoc: unknown): string[] {
  assertSafeStorePath(zarr);
  const n = attributesOf(eventsDoc, `${zarr}/events/zarr.json`).n_events;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
    throw new ZarrKeyDerivationError(
      `${zarr}/events/zarr.json attributes.n_events must be a non-negative integer`,
    );
  }
  return n === 0 ? [] : EVENTS_ARRAY_NAMES.map((name) => `${zarr}/events/${name}/zarr.json`);
}

/** The most chunk keys one array may derive; the largest published array has far fewer. */
export const MAX_CHUNK_KEYS_PER_ARRAY = 1_000_000;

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
  // Compare before allocating: a hostile or corrupt shape must not exhaust memory.
  const total = counts.reduce((a, b) => a * b, 1);
  if (total > MAX_CHUNK_KEYS_PER_ARRAY) {
    throw new ZarrKeyDerivationError(
      `${arrayPath}: ${total} chunks exceeds the limit of ${MAX_CHUNK_KEYS_PER_ARRAY}`,
    );
  }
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
 *  key, or null when the attribute is absent (every store today). A present
 *  attribute that is not a string-to-string record, or an array document that
 *  does not parse, throws {@link ZarrKeyDerivationError}. PROVISIONAL, see
 *  {@link CHUNK_DIGESTS_ATTRIBUTE}. */
export function chunkDigestsFromArray(arrayDoc: unknown): Record<string, string> | null {
  const parsed = zarrArrayMetadataSchema.safeParse(arrayDoc);
  if (!parsed.success)
    throw new ZarrKeyDerivationError("array zarr.json is not Zarr v3 array metadata");
  const value = parsed.data.attributes?.[CHUNK_DIGESTS_ATTRIBUTE];
  if (value === undefined) return null;
  const digests = z.record(z.string(), z.string()).safeParse(value);
  if (!digests.success) {
    throw new ZarrKeyDerivationError(
      `attributes.${CHUNK_DIGESTS_ATTRIBUTE} is present but not a map of chunk key to digest string`,
    );
  }
  return digests.data;
}

/**
 * Every object key of one store (metadata documents and chunks), walking the
 * documents the way a downloader fetches them: root group, channel groups,
 * arrays, chunks, and the `events` group the root does not list. `docs` looks up an already fetched document by its full key
 * (`<zarr>/<g>/0/zarr.json`); a missing one throws, so the caller fetches in
 * rounds or all up front. Keys are returned in derivation order, metadata
 * first.
 */
export function deriveStoreKeys(
  zarr: string,
  docs: (key: string) => unknown,
): { metadata: string[]; chunks: string[] } {
  const need = (key: string): unknown => {
    const doc = docs(key);
    if (doc === undefined) throw new ZarrKeyDerivationError(`document ${key} was not fetched`);
    return doc;
  };
  const metadata = [...storeMetadataKeys(zarr)];
  const arrays: string[] = [];
  for (const groupKey of groupKeysFromStoreRoot(zarr, need(metadata[0] as string))) {
    metadata.push(groupKey);
    const group = groupKey.slice(zarr.length + 1, -"/zarr.json".length);
    for (const key of arrayKeysFromGroup(zarr, group, need(groupKey))) {
      metadata.push(key);
      const path = key.slice(0, -"/zarr.json".length);
      // `<g>/view` is the one group among these; level 0 and every view level are arrays by
      // layout, so a document there that does not say so is refused, never skipped (skipping
      // would silently drop that array's chunks from the download).
      if (path === `${zarr}/${group}/view`) continue;
      if ((need(key) as { node_type?: unknown } | null)?.node_type !== "array") {
        throw new ZarrKeyDerivationError(`${key} should be array metadata (node_type "array")`);
      }
      arrays.push(path);
    }
  }
  const eventsKey = `${zarr}/events/zarr.json`;
  metadata.push(eventsKey);
  for (const key of eventsArrayKeys(zarr, need(eventsKey))) {
    metadata.push(key);
    const path = key.slice(0, -"/zarr.json".length);
    if ((need(key) as { node_type?: unknown } | null)?.node_type !== "array") {
      throw new ZarrKeyDerivationError(`${key} should be array metadata (node_type "array")`);
    }
    arrays.push(path);
  }
  const chunks = arrays.flatMap((path) => chunkKeysForArray(path, need(`${path}/zarr.json`)));
  return { metadata, chunks };
}

// ---------------------------------------------------------------------------
// Stored-size bound
// ---------------------------------------------------------------------------

const DTYPE_BYTES: Record<string, number> = {
  bool: 1,
  int8: 1,
  uint8: 1,
  int16: 2,
  uint16: 2,
  float16: 2,
  int32: 4,
  uint32: 4,
  float32: 4,
  int64: 8,
  uint64: 8,
  float64: 8,
};

/** Header of a blosc buffer: incompressible data is stored as a plain copy behind it. */
const BLOSC_MAX_OVERHEAD = 16;
/** One shard index entry (offset and length, 8 bytes each) per inner chunk. */
const SHARD_INDEX_ENTRY_BYTES = 16;
/** The crc32c word that ends a shard index. */
const SHARD_INDEX_CRC_BYTES = 4;

/** A zstd frame is never larger than its input plus `ceil(n / 255)` plus this (frame and block
 *  headers); the library's own bound is tighter, this one is conservative. */
const ZSTD_FRAME_SLACK = 64;

const codecNames = (codecs: { name: string }[]): string => codecs.map((c) => c.name).join(",");

function chunkShapeOf(config: unknown, rank: number): number[] | null {
  const shape = (config as { chunk_shape?: unknown } | undefined)?.chunk_shape;
  if (
    !Array.isArray(shape) ||
    shape.length !== rank ||
    shape.some((c) => typeof c !== "number" || !Number.isInteger(c) || c < 1)
  ) {
    return null;
  }
  return shape as number[];
}

/**
 * A strict upper bound on the bytes ONE chunk object of this array can occupy, or null when
 * the codec chain is not one this function knows. It covers exactly what the converter writes:
 * `bytes` + `blosc`, optionally inside `sharding_indexed` with a `bytes` + `crc32c` index at
 * the end, and the unsharded `bytes` + `zstd` of the `events` arrays (raw bytes plus
 * `ceil(raw / 255)` plus 64: conservative against the real zstd bound).
 *
 * Every chunk counts at its full `chunk_shape`, because edge chunks are stored padded. A
 * blosc buffer is never larger than its raw bytes plus 16 (incompressible data is stored as
 * a plain copy behind a 16-byte header). A shard adds 16 bytes per inner chunk for its index
 * and 4 for the crc32c. Inner chunks that are entirely fill value are not written, which can
 * only make the real size smaller.
 */
export function maxStoredBytesPerChunk(arrayDoc: unknown): number | null {
  const parsed = zarrArrayMetadataSchema.safeParse(arrayDoc);
  if (!parsed.success) return null;
  const doc = parsed.data;
  const itemBytes = DTYPE_BYTES[doc.data_type];
  if (itemBytes === undefined || doc.chunk_grid.name !== "regular") return null;
  const outer = chunkShapeOf(doc.chunk_grid.configuration, doc.shape.length);
  if (outer === null) return null;
  const elements = (shape: number[]): number => shape.reduce((a, b) => a * b, 1);
  const blosc = (codecs: { name: string }[], inner: number[]): number | null =>
    codecNames(codecs) === "bytes,blosc" ? elements(inner) * itemBytes + BLOSC_MAX_OVERHEAD : null;

  if (codecNames(doc.codecs) === "bytes,blosc") return blosc(doc.codecs, outer);
  if (codecNames(doc.codecs) === "bytes,zstd") {
    const raw = elements(outer) * itemBytes;
    return raw + Math.ceil(raw / 255) + ZSTD_FRAME_SLACK;
  }
  if (doc.codecs.length !== 1 || doc.codecs[0]?.name !== "sharding_indexed") return null;
  const config = doc.codecs[0].configuration as
    | {
        chunk_shape?: unknown;
        codecs?: unknown;
        index_codecs?: unknown;
        index_location?: unknown;
      }
    | undefined;
  const inner = chunkShapeOf(config, doc.shape.length);
  const innerCodecs = z
    .array(z.object({ name: z.string() }).passthrough())
    .safeParse(config?.codecs);
  const indexCodecs = z
    .array(z.object({ name: z.string() }).passthrough())
    .safeParse(config?.index_codecs);
  if (inner === null || !innerCodecs.success || !indexCodecs.success) return null;
  if (codecNames(indexCodecs.data) !== "bytes,crc32c") return null;
  if (config?.index_location !== undefined && config.index_location !== "end") return null;
  if (outer.some((o, i) => o % (inner[i] as number) !== 0)) return null;
  const perInner = blosc(innerCodecs.data, inner);
  if (perInner === null) return null;
  const nInner = elements(outer.map((o, i) => o / (inner[i] as number)));
  return nInner * (perInner + SHARD_INDEX_ENTRY_BYTES) + SHARD_INDEX_CRC_BYTES;
}

/** A strict upper bound on the bytes all chunk objects of this array can occupy (see
 *  {@link maxStoredBytesPerChunk}), or null when no bound is possible. */
export function maxStoredBytesForArray(arrayDoc: unknown): number | null {
  const perChunk = maxStoredBytesPerChunk(arrayDoc);
  if (perChunk === null) return null;
  const doc = zarrArrayMetadataSchema.parse(arrayDoc);
  const outer = chunkShapeOf(doc.chunk_grid.configuration, doc.shape.length) as number[];
  const chunks = doc.shape.reduce((n, size, i) => n * Math.ceil(size / (outer[i] as number)), 1);
  return chunks * perChunk;
}

// ---------------------------------------------------------------------------
// Version identifier
// ---------------------------------------------------------------------------

export const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * The directory-name version of a downloaded copy: the index `updated_utc` with
 * `:` removed (Windows-safe) + `-` + the first 12 hex of `source_commit`, e.g.
 * `2026-11-30T065113Z-fa8340e0760e`. Throws on a malformed input rather than
 * name a directory from it.
 */
export function zarrVersionId(index: { updated_utc: string; source_commit: string }): string {
  if (!ISO_UTC_RE.test(index.updated_utc) || Number.isNaN(Date.parse(index.updated_utc))) {
    throw new ZarrDownloadContractError(
      `index updated_utc is not an ISO-8601 UTC timestamp: ${index.updated_utc}`,
    );
  }
  if (!SOURCE_COMMIT_RE.test(index.source_commit)) {
    throw new ZarrDownloadContractError("index source_commit is not a full 40-hex SHA");
  }
  return `${index.updated_utc.replaceAll(":", "")}-${index.source_commit.slice(0, 12)}`;
}

/** The shape `zarrVersionId` produces. */
export const VERSION_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{6}Z-[0-9a-f]{12}$/;

// ---------------------------------------------------------------------------
// Download manifest (split layout)
//
// `.nemar/manifest.json` holds the summary; `.nemar/stores/<zarr path>.json`
// holds one store's per-object records. One document would be hundreds of MB
// for a dataset with millions of objects (on004395 has ~2.8M).
// ---------------------------------------------------------------------------

export const MANIFEST_FORMAT = "nemar-zarr-download";
export const STORE_RECORDS_FORMAT = "nemar-zarr-download-store";
export const MANIFEST_FORMAT_VERSION = 1;

/**
 * How an object was verified. `absent-fill` is no verification: the key answered 403, a
 * compatibility heuristic accepted it as a chunk the converter never wrote (it reads as the
 * fill value), and the record has size 0 and no file on disk. Added before the first release
 * of the format, so `MANIFEST_FORMAT_VERSION` stays 1.
 */
export const manifestAlgorithmSchema = z.enum([
  "md5-producer",
  "md5-etag",
  "sha256",
  "size",
  "absent-fill",
]);
export type ManifestAlgorithm = z.infer<typeof manifestAlgorithmSchema>;

export const manifestStatusSchema = z.enum(["complete", "partial", "in_progress", "inconsistent"]);
export type ManifestStatus = z.infer<typeof manifestStatusSchema>;

/** A store path from a manifest: safe as a local path and ending in `.zarr`. */
const storePathSchema = z
  .string()
  .regex(/\.zarr$/, "must end in .zarr")
  .superRefine((value, ctx) => {
    try {
      assertSafeStorePath(value);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
    }
  });
const isoUtcSchema = z.string().regex(ISO_UTC_RE, "must be an ISO-8601 UTC timestamp");

const selectionShape = {
  /** Filters the user passed (free-form, recorded for display and resume). */
  filters: z.record(z.string(), z.unknown()),
  /** Store paths (`<...>.zarr`) the selection resolved to. */
  stores: z.array(storePathSchema),
  level0_only: z.boolean(),
  /** The links as the user gave them, kept so `--update` can re-resolve them against a
   *  newer index (a subject-folder link may then cover new stores). */
  links: z.array(z.string()).optional(),
  /** True for a metadata-only run (`--no-data`): no chunk objects are selected. */
  metadata_only: z.boolean().optional(),
};

const storeSummaryShape = {
  zarr: storePathSchema,
  updated_utc: isoUtcSchema.optional(),
  object_count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  state: z.enum(["pending", "in_progress", "complete", "failed", "inconsistent"]),
  /** True once every selected level-0 object of the store is in place and recorded, so a
   *  reader that processes level 0 can start before the views finish. Cleared before any
   *  repair of the store starts. Absent means not known to be complete. */
  level0_complete: z.boolean().optional(),
};

const manifestShape = {
  format: z.literal(MANIFEST_FORMAT),
  format_version: z.literal(MANIFEST_FORMAT_VERSION),
  dataset_id: z.string(),
  version_id: z.string().regex(VERSION_ID_RE, "must be a zarrVersionId"),
  updated_utc: isoUtcSchema,
  source_commit: z.string().regex(SOURCE_COMMIT_RE, "must be a full 40-hex SHA"),
  status: manifestStatusSchema,
  /** Set on a version that can never be completed because the dataset was re-converted:
   *  the id of the newer version. The status stays as it was. */
  superseded_by: z.string().regex(VERSION_ID_RE, "must be a zarrVersionId").optional(),
};

/** Read side: lower bound, a newer writer's extra fields pass through. Prefer
 *  {@link parseDownloadManifest}, which checks the version first. */
export const downloadManifestSchema = z
  .object({
    ...manifestShape,
    selection: z.object(selectionShape).passthrough(),
    stores: z.array(z.object(storeSummaryShape).passthrough()),
  })
  .passthrough();
export type DownloadManifest = z.infer<typeof downloadManifestSchema>;

const objectRecordShape = {
  /** Store-relative object key; every segment must be safe to join under the store. */
  key: z
    .string()
    .min(1)
    .refine((k) => !k.startsWith("/") && k.split("/").every(isSafeSegment), "unsafe object key"),
  size: z.number().int().nonnegative(),
  digest: z.string().min(1),
  algorithm: manifestAlgorithmSchema,
  mtime: z.string(),
  /** The `ETag` S3 sent with the object, as sent (quotes removed). Kept even when the
   *  algorithm is `size`, so `--verify-remote` has something to compare. */
  etag: z.string().optional(),
  /** The `Last-Modified` S3 sent with the object, as sent. */
  last_modified: z.string().optional(),
};

export const storeObjectRecordSchema = z.object(objectRecordShape).passthrough();
export type StoreObjectRecord = z.infer<typeof storeObjectRecordSchema>;

export const storeRecordsSchema = z
  .object({
    format: z.literal(STORE_RECORDS_FORMAT),
    format_version: z.literal(MANIFEST_FORMAT_VERSION),
    zarr: storePathSchema,
    objects: z.array(storeObjectRecordSchema),
  })
  .passthrough();
export type StoreRecords = z.infer<typeof storeRecordsSchema>;

/** Check `format` and `format_version` before zod sees the rest. */
function checkFormat(doc: unknown, format: string, what: string): void {
  const head = (typeof doc === "object" && doc !== null ? doc : {}) as Record<string, unknown>;
  if (head.format !== format) {
    throw new ZarrDownloadContractError(`${what} is not a ${format} document`);
  }
  const version = head.format_version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new ZarrDownloadContractError(`${what} has no valid format_version`);
  }
  if (version > MANIFEST_FORMAT_VERSION) {
    throw new ZarrManifestVersionError(
      `${what} was written by a newer nemar (format_version ${version}); upgrade nemar`,
    );
  }
}

function parseChecked<T>(schema: z.ZodType<T>, doc: unknown, what: string): T {
  const parsed = schema.safeParse(doc);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ZarrDownloadContractError(
      `${what} is not valid: ${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "unknown"}`,
    );
  }
  return parsed.data;
}

/** Parse `.nemar/manifest.json`: version first, then the whole document. */
export function parseDownloadManifest(doc: unknown): DownloadManifest {
  checkFormat(doc, MANIFEST_FORMAT, "manifest");
  return parseChecked(downloadManifestSchema, doc, "manifest");
}

/** Parse one `.nemar/stores/<zarr>.json`: version first, then the whole document. */
export function parseStoreRecords(doc: unknown): StoreRecords {
  checkFormat(doc, STORE_RECORDS_FORMAT, "store records");
  return parseChecked(storeRecordsSchema, doc, "store records");
}

/** Manifest paths relative to the version directory. */
export const MANIFEST_PATH = ".nemar/manifest.json";
export function storeRecordsPath(zarr: string): string {
  assertSafeStorePath(zarr);
  return `.nemar/stores/${zarr}.json`;
}
