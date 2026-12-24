/**
 * What a downloaded version covers (ADR 0196 decision 7), from the manifest's store flags alone:
 * no per-object listing and no records files.
 *
 * A flag says that every object the download SELECTED is in place, so a `complete` store of a
 * `--level0-only` or `--no-data` copy holds no views: views also need a selection that asked for
 * them.
 */

import type { DownloadManifest } from "../../../shared/contract/zarr-download.js";
import { resolveForRead } from "../zarr-download/fs-safe.js";
import { readManifest } from "../zarr-download/versions.js";

/** `level0`: `read_window`; `views`: `render_overview`. */
export type CopyNeed = "level0" | "views";

export function covers(manifest: DownloadManifest, zarr: string, need: CopyNeed): boolean {
  const store = manifest.stores.find((s) => s.zarr === zarr);
  if (!store || store.state === "failed" || store.state === "inconsistent") return false;
  if (need === "level0") return store.level0_complete === true;
  const { level0_only, metadata_only } = manifest.selection;
  return store.state === "complete" && !level0_only && metadata_only !== true;
}

/** Is the dataset's `events.parquet` in this version folder (`get_events`)? */
export function hasEvents(versionDir: string): boolean {
  try {
    return resolveForRead(versionDir, "events.parquet") !== null;
  } catch {
    return false;
  }
}

/**
 * Call after a local read: does the manifest ON DISK still cover it? The downloader clears a
 * flag before it repairs a store, so false means the result must be discarded. A flag cleared
 * AND set again while the read ran passes (ADR 0196 decision 7 documents this limit).
 */
export function recheck(versionDir: string, zarr: string, need: CopyNeed): boolean {
  const read = readManifest(versionDir);
  return read.kind === "ok" && covers(read.manifest, zarr, need);
}
