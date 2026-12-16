/**
 * The host-independent shapes of the derived-projection cache (moved from
 * the Worker's `mcp/projection-cache.ts` by ADR 0185 phase 1). The key layout,
 * the Cache API and the MCP hostname stay in the Worker, which implements
 * {@link ProjectionStore} (`deps.ts`); a tool only names WHAT it caches (a
 * {@link CacheKey}) and the host decides WHERE.
 */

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
