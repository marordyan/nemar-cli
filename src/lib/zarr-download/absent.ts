/**
 * Chunks the converter may legitimately never have written: COMPATIBILITY HEURISTICS.
 *
 * biosigio writes with zarr's default `write_empty_chunks=False`, so a chunk or shard that is
 * entirely fill value is not stored, and the serving bucket (anonymous `ListBucket` denied)
 * answers 403, not 404, for a key that is absent: absence looks like an access error. Reading
 * such a key as the fill value is what zarr itself does, so a downloader that insists on every
 * derived key would fail legitimate datasets. After the `index.json` re-check finds the index
 * unchanged, a 403 on a chunk key is accepted as "unwritten, reads as fill value" in two cases:
 *
 *  1. a chunk of an `events/*` array (for example an all-zero `duration` array);
 *  2. any chunk (level 0 or view) of a channel group whose level-0 array declares a scale of 0
 *     or 1 for every channel (a constant channel is stored as digital 0 with scale 1, the value
 *     in the offset; scale 0 is another writer's spelling of it) AND whose first level-0 shard
 *     is itself absent (403). Mirrors EEGDash's `_may_be_unwritten`.
 *
 * These are heuristics, NOT a guarantee. Unless the converter guarantees that these conditions
 * identify only intentionally unwritten chunks, a chunk that was lost and happens to match one
 * would be read as fill value: that is the residual risk, and this module does not claim that
 * the downloader can never produce silent zeros.
 *
 * Producer digests take precedence and make the heuristics unnecessary. An array whose
 * `zarr.json` carries `chunk_digests` is treated as exhaustive: the keys they name are required
 * (a 403 on one follows the normal rule), the keys they do not name are never requested, and
 * the heuristics are never consulted for that array (`planStore` sets no `absent` rule on it).
 * nemarOrg/nemar-cli#3020 (chunk digests in each array's `zarr.json`) is the definitive fix of
 * this ambiguity.
 */

import type { PlannedObject } from "./types.js";

/**
 * May the 403 of `obj` be accepted as an unwritten chunk? `firstShardAbsent(key)` answers
 * whether a group's first level-0 shard also answers 403 (the caller probes and caches it).
 * Call only after the index re-check found `index.json` unchanged.
 */
export async function acceptsAbsentFill(
  obj: Pick<PlannedObject, "absent" | "fullKey">,
  firstShardAbsent: (firstShardKey: string) => Promise<boolean>,
): Promise<boolean> {
  const rule = obj.absent;
  if (rule === undefined) return false;
  if (rule.rule === "events") return true;
  if (obj.fullKey === rule.firstShard) return true; // this object IS the first shard, and is 403
  return firstShardAbsent(rule.firstShard);
}
