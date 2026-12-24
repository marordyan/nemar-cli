/**
 * Where a downloaded Zarr copy lives: `<root>/<dataset id>/zarr/<version>/` (ADR 0196
 * decision 4). The downloader, `--update`/`--prune` and the readers (`nemar mcp serve`) all build these
 * paths here and nowhere else, so the layout is one fact in one file. They are paths in the
 * user's data root, not storage keys (`test/storage-key-tripwire.unit.test.ts` allows exactly
 * the two expressions below).
 */

import { join } from "node:path";

/** The folder that holds every version of a dataset's copy. */
export const zarrDirOf = (datasetDir: string): string => join(datasetDir, "zarr");

/** One version folder of a dataset's copy. */
export const versionDirOf = (datasetDir: string, version: string): string =>
  join(datasetDir, "zarr", version);
