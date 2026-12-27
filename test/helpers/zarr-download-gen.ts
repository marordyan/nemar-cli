/**
 * Writes real Zarr v3 stores with zarr-python (`zarr_download_gen.py`, run through
 * `uv run --no-project --python 3.12 --with zarr`), the way the converter lays them out.
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "zarr_download_gen.py");

export interface GeneratedStore {
  /** Store path under the output folder, ending in `.zarr`. */
  zarr: string;
  channels: number;
  samples: number;
  chunk_samples: number;
  shard_samples: number;
  kind?: "noise" | "smooth" | "flat" | "mixed" | "stretches";
  /** For `stretches`: shards of noise, then shards of flat signal, repeating. */
  noisy_shards?: number;
  flat_shards?: number;
  seed?: number;
  views?: number[];
  /** The channel group's name; default `eeg_250hz`. */
  group?: string;
  plain_array?: boolean;
  /** Events in the `events` group (default 20); 0: the group only; "missing" / "invalid": a bad n_events. */
  n_events?: number | "missing" | "invalid";
  /** `events/duration` is all zeros and, as the converter writes it, not stored. */
  zero_duration?: boolean;
  /** The level-0 array's per-channel scale: "varying" (default), "ones" or "zeros". */
  scale?: "varying" | "ones" | "zeros";
  /** Level 0 and every view all zeros and not stored (a group of constant channels). */
  constant_group?: boolean;
}

export function haveUv(): boolean {
  return spawnSync("uv", ["--version"], { stdio: "ignore" }).status === 0;
}

/** Write `stores` under `out`; throws with the tool's output when it fails. */
export function generateStores(out: string, stores: GeneratedStore[]): void {
  const run = spawnSync(
    "uv",
    [
      "run",
      "--no-project",
      "--python",
      "3.12",
      "--with",
      "zarr",
      "python",
      "-I",
      SCRIPT,
      JSON.stringify({ out, stores }),
    ],
    { encoding: "utf8" },
  );
  if (run.status !== 0) throw new Error(`zarr_download_gen.py failed: ${run.stderr}`);
}
