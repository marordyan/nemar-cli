/**
 * The host-independent shapes of the derived-projection cache (moved from
 * the Worker's `mcp/projection-cache.ts` by ADR 0198 decision 1). The key layout,
 * the Cache API and the MCP hostname stay in the Worker, which implements
 * {@link ProjectionStore} (`deps.ts`); a tool only names WHAT it caches (a
 * {@link CacheKey}) and the host decides WHERE.
 */

import type { CacheKey } from "../zarr/interfaces.js";
import type { ProjectionStore } from "./deps.js";

/** Bumped when a cached projection's shape changes, so every host's older
 *  entries stop matching. The Worker keys its edge cache on it and the CLI
 *  namespaces its disk keys with it. */
export const PROJECTION_SCHEMA_VERSION = 2;

/** A JSON projection as the store holds it: the raw parsed value, not yet
 *  checked against a schema. */
export type RawJsonReadResult = { status: "hit"; value: unknown } | { status: "miss" };

export type ProjectionReadResult<T> = { status: "hit"; value: T } | { status: "miss" };

export type BinaryProjectionReadResult =
  | { status: "hit"; bytes: Uint8Array; contentType: string | null }
  | { status: "miss" };

/** The minimal Standard-Schema-shaped validator every payload schema a store
 *  accepts must implement -- zod's own `.safeParse` already is one, so callers
 *  pass a real zod schema (`recordingsProjectionSchema`,
 *  `eventRowsProjectionSchema`) with no adapter. */
export interface ProjectionPayloadSchema<T> {
  safeParse: (input: unknown) => { success: boolean; data?: T };
}

/** Apply `schema` to a raw JSON read. A payload that fails it answers `miss`
 *  -- a stale-shaped entry is exactly as actionable as no entry at all: a
 *  fresh write on this call, at the CURRENT key -- and is logged once with
 *  `console.warn` (not `console.error`: an expected, recoverable event across
 *  a deploy that changed a shape without bumping the schema version).
 *  `where` is whatever identifies the entry in the log (the key, or a URL). */
export function validateProjectionHit<T>(
  raw: RawJsonReadResult,
  schema: ProjectionPayloadSchema<T>,
  where: unknown,
): ProjectionReadResult<T> {
  if (raw.status === "miss") return { status: "miss" };
  const parsed = schema.safeParse(raw.value);
  if (!parsed.success) {
    console.warn("[mcp] projection cache hit failed schema validation, treated as a miss", where);
    return { status: "miss" };
  }
  return { status: "hit", value: parsed.data as T };
}

/** Read a JSON projection from `store`, validated against `schema`: every
 *  cached payload has a declared shape, checked on every hit, not just trusted
 *  because it round-tripped through `JSON.parse`. */
export async function readValidatedJson<T>(
  store: ProjectionStore,
  key: CacheKey,
  schema: ProjectionPayloadSchema<T>,
): Promise<ProjectionReadResult<T>> {
  return validateProjectionHit(await store.readJson(key), schema, { key });
}
