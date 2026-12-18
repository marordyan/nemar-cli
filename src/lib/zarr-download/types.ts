/** Shared shapes of the Zarr downloader's plan. */

/**
 * What an object is, which decides what a failure of it takes away from a reader:
 *  - `meta0`: the store root, a channel group or a level-0 array `zarr.json` (on the path to level 0);
 *  - `metaView`: the `view` group or a view-level `zarr.json`;
 *  - `level0` and `view`: chunk objects.
 */
export type ObjectKind = "meta0" | "metaView" | "level0" | "view";

/** The part of a store a check can find damaged. A bad level-0 object (or a `zarr.json` on the
 *  path to it) takes away `level0_complete` and `complete`; a bad view object only `complete`. */
export type DamageScope = "level0" | "views";

export const scopeOf = (kind: ObjectKind): DamageScope =>
  kind === "level0" || kind === "meta0" ? "level0" : "views";

export interface PlannedObject {
  /** Store-relative key (`eeg_250hz/0/c/0/1`, `zarr.json`). */
  key: string;
  /** Path under the version directory and key in the bucket below `data_base`. */
  fullKey: string;
  kind: ObjectKind;
  /** The group sampled together for a size estimate: `level0` or `view:<L>`. */
  stratum: string;
  /** A strict upper bound of the stored bytes, or null when the codecs are not known. */
  bound: number | null;
  /** The digest its array publishes for this chunk, when it carries them. */
  producerDigest?: string;
  /** Where along its array's chunk list this one is, in [0, 1). */
  position: number;
}

export interface StorePlan {
  zarr: string;
  /** The recording's BIDS path in `index.json`. */
  path: string;
  updated_utc?: string;
  /** The `zarr.json` objects (fetched while planning). */
  meta: PlannedObject[];
  /** The chunk objects, level 0 before views. */
  chunks: PlannedObject[];
  /** Arrays whose codecs have no known bound. */
  unboundedArrays: string[];
}
