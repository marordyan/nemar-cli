/**
 * Where a downloaded Zarr copy lives: `<root>/<dataset id>/zarr/<version>/` (ADR 0198
 * decision 4). The downloader, `--update`/`--prune` and the readers (`nemar mcp serve`,
 * `nemar zarr read`) all build these paths here and nowhere else, so the layout is one fact in
 * one file. They are paths in the user's data root, not storage keys
 * (`test/storage-key-tripwire.unit.test.ts` allows the two `zarr` joins below).
 */

import { join } from "node:path";

/**
 * A dataset's folder inside a data root. With `-o X` the dataset folder is X itself, so a caller
 * holding that folder does not come through here.
 */
export const datasetDirOf = (root: string, datasetId: string): string => join(root, datasetId);

/** The folder that holds every version of a dataset's copy. */
export const zarrDirOf = (datasetDir: string): string => join(datasetDir, "zarr");

/** One version folder of a dataset's copy. */
export const versionDirOf = (datasetDir: string, version: string): string =>
  join(datasetDir, "zarr", version);
