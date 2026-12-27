/**
 * What an `index.json` read answers, and the size bound every reader enforces
 * (moved from the Worker's `mcp/index-reader.ts` to `shared/mcp/` by ADR 0198
 * decision 1). The reading itself stays host-side behind {@link IndexSource}
 * (`deps.ts`): the Worker reads through the zarr sub-app, the CLI engine will
 * read from disk or S3.
 */

import type { ZarrIndex, ZarrIndexLegacy } from "../contract/zarr-index.js";

export type ZarrIndexDocument = ZarrIndex | ZarrIndexLegacy;

export type IndexReadResult =
  | {
      status: "ok";
      index: ZarrIndexDocument;
      formatVersion: number;
      /** An opaque identity of the index bytes that changes whenever they
       *  change (an HTTP ETag, a content hash, a file mtime+size token), or
       *  `null` when the host has none. Tools echo it as `indexEtag`. */
      etag: string | null;
      sourceCommit: string | null;
      /** Size in bytes of the document as read, best-effort -- the
       *  `upstream_bytes` metrics fact for a tool call that had to read
       *  `index.json` (never reported on a projection-cache hit, which skips
       *  this read entirely). */
      bytes: number;
    }
  /** The host has no `index.json` for this dataset: an unknown or non-public
   *  id, or a dataset whose catalog row says `zarr_status: 'ready'` but whose
   *  index is missing (an inconsistency the caller should surface, not
   *  silently swallow). */
  | { status: "not_found" }
  /** index.json could not be read, did not parse as JSON, or parsed but matched
   *  neither `zarrIndexSchema` nor `zarrIndexLegacySchema`. */
  | { status: "invalid"; detail: string; unreachable?: true }
  /** The document is larger than {@link MAX_INDEX_BYTES}. Distinct from
   *  `invalid`: the document is presumably fine, this server just declines to
   *  parse it inline. `detail` carries the figures and where to read the document
   *  directly (a URL or a path) so the refusal is actionable. */
  | { status: "too_large"; detail: string };

/**
 * Upper bound on an `index.json` this server will parse inline.
 *
 * The document's size is not bounded by anything this code controls: it grows
 * with a dataset's store count and with the length of its keys (the recorded
 * figures are `INDEX_SIZE_SURVEY` (the Worker's `mcp/index-reader.ts`)). Parsing costs a `JSON.parse` plus a
 * full zod validation, and up to four copies are alive at peak (raw text,
 * parsed document, validated clone, and the projection about to be
 * serialized). The warm path is not free either: the cached projection is
 * re-parsed and re-validated on every later call, so the cache removes the S3
 * fetch but not the parse.
 *
 * The survey's largest index under the cap still fits, and its largest index
 * overall is refused even after the #1660 re-key. That refusal is accepted
 * rather than fixed by raising the cap: the parse cost grows with the cap, and
 * the `too_large` answer names the public URL the caller can read directly.
 * `describe_dataset` never reads index.json at all for the same reason.
 */
export const MAX_INDEX_BYTES = 24 * 1024 * 1024;

/** The index.json limit as `describe_dataset`'s tool description states it to
 *  MCP clients, built from {@link MAX_INDEX_BYTES} so the advertised limit and
 *  the enforced one cannot drift apart. It matches what the Worker reader (`readZarrIndex`)
 *  answers: status `too_large` with the public URL to read directly. */
export function indexReadLimitNote(): string {
  const mib = MAX_INDEX_BYTES / (1024 * 1024);
  return `tools that read index.json refuse one over ${mib} MiB with status too_large and return its public URL to read directly`;
}
