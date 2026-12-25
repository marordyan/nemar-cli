/**
 * A floor runner job's memory is sized from its own dataset (ADR 0163, amended 2026-12-15).
 *
 * The floor runs several recordings at once, each in a worker process, and decides how many INSIDE the job from
 * the memory it was granted (nemarOrg/nemar-process `recipes/nemar_process/nemar_floor/parallel.py`, the width
 * rule, and `docs/recipes.md`, "Recordings at once on the CPU"). Its width W is the smallest of:
 *  - `MAX_WIDTH` (8), the job's read budget;
 *  - `floor(C / F)`: C the job's whole cores, F the share of a core one recording keeps busy on the Zarr input
 *    (0.31), computed as `C * 100 // 31`, at least one;
 *  - the number of recordings the run will run (at least one);
 *  - the memory fit, the largest w with `PARENT_MIB + w * R <= M`, where M is the job's memory limit in MiB
 *    and R one worker's estimated peak for a recording:
 *    `R = ceil(MARGIN * (BASE_MIB + BYTES_PER_CHANNEL_SAMPLE * channels * samples / 2^20))`.
 *
 * The grant budgets for `W_target = min(8, floor(C / 0.31), recordings)` up to {@link FLOOR_MEMORY_MAX_MB},
 * then lifts that budget to `PARENT_MIB + R` if one recording needs more. It rounds up in steps of
 * {@link FLOOR_MEMORY_STEP_MB}, with a minimum of {@link FLOOR_MEMORY_MIN_MB} and the largest live CPU runner
 * as the limit. If even the rounded width-one requirement exceeds that limit, the job needs a larger runner.
 *
 * Every serving-index store with an EEG group (the Zarr input's `eeg_stores`) counts toward width. The largest
 * sets R from the channel and sample counts of its one EEG group (`width.store_dimensions`). A missing or
 * unstated size (for example, multiple EEG groups or a non-whole count) gives the registry's grant
 * ({@link floorMemoryMb}'s `fallbackMb`).
 *
 * THE CONSTANTS ARE COPIES of nemar-process's, compared with a checkout by
 * `test/compute-recipes-process-drift.unit.test.ts`: the two repositories change together.
 *
 * Units: a job's `memory_mb` reaches the container runtime as `--memory <N>m`, which is mebibytes, and the job
 * reads it back from its control group in mebibytes; so every figure here is MiB.
 */

/** nemar-process `parallel.MAX_WIDTH` (`zarr_input.MAX_CONCURRENT_READS`): the most recordings at once. */
export const FLOOR_MAX_WIDTH = 8;
/** nemar-process `parallel.CPU_PERCENT["zarr"]`: hundredths of a core one recording keeps busy on the Zarr input. */
export const FLOOR_ZARR_CPU_PERCENT = 31;
/** nemar-process `parallel.BASE_MIB`: one worker's interpreter and libraries. */
export const FLOOR_BASE_MIB = 256;
/** nemar-process `parallel.BYTES_PER_CHANNEL_SAMPLE`: a worker's peak per channel-sample of its recording. */
export const FLOOR_BYTES_PER_CHANNEL_SAMPLE = 88;
/** nemar-process `parallel.MARGIN`. */
export const FLOOR_MARGIN = 1.25;
/** nemar-process `parallel.PARENT_MIB` (`BASE_MIB`): the command's own process while the workers run. */
export const FLOOR_PARENT_MIB = FLOOR_BASE_MIB;

/** The grant is rounded up to a multiple of this. */
export const FLOOR_MEMORY_STEP_MB = 512;
/**
 * The least a job is granted: an empty recording needs 576 MiB by the rule (828 for 32 channels by 75,000
 * samples), and a production job of
 * 72 recordings peaked at 354 MB one at a time; 2048 MiB keeps headroom for what the rule does not model (the
 * index the parent holds, read buffers) at an eighth of the registry's figure.
 */
export const FLOOR_MEMORY_MIN_MB = 2048;
/** The ceiling for width above one, also used when there is no live CPU registration. */
export const FLOOR_MEMORY_MAX_MB = 16384;

const MIB = 1024 * 1024;

/** One store the Zarr input would run: its EEG group's size, or null when the index does not state one. */
export type FloorStoreSize = { channels: number; samples: number } | null;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isWhole = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const isEegGroup = (group: unknown): boolean =>
  isRecord(group) && typeof group.modality === "string" && group.modality.toUpperCase() === "EEG";

/**
 * The stores of a parsed serving index that the floor's Zarr input runs (those with an EEG group), each sized by
 * its one EEG group, or null when the index has no list of stores. A store with more than one EEG group, or whose
 * EEG group states no whole `n_channels` and `n_samples`, is null: its size is not known.
 */
export function floorStoreSizes(index: unknown): FloorStoreSize[] | null {
  if (!isRecord(index) || !Array.isArray(index.stores)) return null;
  const out: FloorStoreSize[] = [];
  for (const store of index.stores) {
    const groups = isRecord(store) && Array.isArray(store.groups) ? store.groups : [];
    const eeg = groups.filter(isEegGroup) as Record<string, unknown>[];
    if (eeg.length === 0) continue;
    const only = eeg.length === 1 ? eeg[0] : undefined;
    out.push(
      only !== undefined && isWhole(only.n_channels) && isWhole(only.n_samples)
        ? { channels: only.n_channels, samples: only.n_samples }
        : null,
    );
  }
  return out;
}

/** One worker's peak in whole MiB (rounded up) for a recording of `channelSamples` (nemar-process `worker_mib`). */
export function floorWorkerMib(channelSamples: number): number {
  return Math.ceil(
    FLOOR_MARGIN * (FLOOR_BASE_MIB + (FLOOR_BYTES_PER_CHANNEL_SAMPLE * channelSamples) / MIB),
  );
}

export type FloorMemory =
  | {
      basis: "sized" | "needs_runner";
      memoryMb: number;
      /** The target width before the memory limit: min(8, floor(cores / 0.31), recordings). */
      width: number;
      /** One worker's estimated peak for the largest store, in MiB. */
      workerMib: number;
    }
  | {
      /** The index lists no store to size, or a store whose size it does not state: the registry's figure. */
      basis: "registry";
      memoryMb: number;
    };

/**
 * The memory to grant a floor job on the Zarr input with `cores` whole cores over the stores `sizes` lists
 * ({@link floorStoreSizes}), or the registry's `fallbackMb` when there is nothing to size by (`sizes` null or
 * empty, or any store whose size is unknown). A rounded width-one need above `runnerMaxMb` is reported
 * as `needs_runner` with the required MiB.
 */
export function floorMemoryMb(
  sizes: readonly FloorStoreSize[] | null,
  cores: number,
  fallbackMb: number,
  runnerMaxMb: number,
): FloorMemory {
  if (sizes === null || sizes.length === 0) return { basis: "registry", memoryMb: fallbackMb };
  let largest = 0;
  for (const size of sizes) {
    if (size === null) return { basis: "registry", memoryMb: fallbackMb };
    largest = Math.max(largest, size.channels * size.samples);
  }
  const width = Math.min(
    FLOOR_MAX_WIDTH,
    Math.max(1, Math.floor((cores * 100) / FLOOR_ZARR_CPU_PERCENT)),
    sizes.length,
  );
  const workerMib = floorWorkerMib(largest);
  const need1 = FLOOR_PARENT_MIB + workerMib;
  const required = roundFloorMemoryMb(need1);
  if (required > runnerMaxMb)
    return { basis: "needs_runner", memoryMb: required, width, workerMib };
  const parallelBudget = Math.min(FLOOR_PARENT_MIB + width * workerMib, FLOOR_MEMORY_MAX_MB);
  const memoryMb = Math.min(runnerMaxMb, roundFloorMemoryMb(Math.max(parallelBudget, need1)));
  return { basis: "sized", memoryMb, width, workerMib };
}

function roundFloorMemoryMb(need: number): number {
  return Math.max(
    FLOOR_MEMORY_MIN_MB,
    Math.ceil(need / FLOOR_MEMORY_STEP_MB) * FLOOR_MEMORY_STEP_MB,
  );
}

/** Whether a recipe's memory grant is sized from the serving index. */
export function sizesRecipeMemory(recipe: { name: string }, input: string): boolean {
  return recipe.name === "nemar-floor" && input === "zarr";
}

type RecipeMemory =
  | { basis: "sized" | "registry"; memoryMb: number | undefined }
  | { basis: "needs_runner"; memoryMb: number };

/**
 * The memory a recipe's job over one input is granted: for `nemar-floor` on the Zarr input, {@link floorMemoryMb}
 * over the serving index's stores; for every other recipe and input, the registry's figure (`basis` `registry`,
 * `memoryMb` the recipe's `memoryMb`, which may be absent).
 */
export function recipeMemory(
  recipe: { name: string; cores: number; memoryMb?: number },
  input: string,
  sizes: readonly FloorStoreSize[] | null | undefined,
  runnerMaxMb = FLOOR_MEMORY_MAX_MB,
): RecipeMemory {
  if (!sizesRecipeMemory(recipe, input) || recipe.memoryMb === undefined) {
    return { basis: "registry", memoryMb: recipe.memoryMb };
  }
  const sized = floorMemoryMb(sizes ?? null, recipe.cores, recipe.memoryMb, runnerMaxMb);
  return { basis: sized.basis, memoryMb: sized.memoryMb };
}
