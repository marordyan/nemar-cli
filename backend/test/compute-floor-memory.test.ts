/**
 * The memory a `nemar-floor` job on the Zarr input is granted, sized from its dataset's serving index (ADR 0163):
 * the rule at its boundaries, pure arithmetic over real index shapes. The dispatch, the claim and the dry run
 * that carry the figure are `compute-runner-queue.test.ts`'s and `test/admin-compute-pipeline-cli.test.ts`'s.
 *
 * The expected figures are worked by hand from nemar-process's rule (`nemar_floor/parallel.py`):
 * `R = ceil(1.25 * (256 + 88 * channels * samples / 2^20))`, `M = 256 + W * R`, `W = min(8, cores * 100 // 31,
 * recordings)`. The estimate for parallel work stops at 16384. One recording can lift the budget, which is
 * rounded up to 512, at least 2048, and limited by the biggest live CPU registration.
 *
 * CI TIER: unit-pure.
 */

import { describe, expect, test } from "bun:test";
import { findRecipe } from "../../shared/compute-recipes";
import {
  FLOOR_MEMORY_MAX_MB,
  FLOOR_MEMORY_MIN_MB,
  FLOOR_PARENT_MIB,
  type FloorStoreSize,
  floorMemoryMb,
  floorStoreSizes,
  floorWorkerMib,
  recipeMemory,
} from "../src/services/compute-floor-memory";

const REGISTRY = 16384;
const LIVE_MAX = 98304;
const sizes = (n: number, channels: number, samples: number): FloorStoreSize[] =>
  Array.from({ length: n }, () => ({ channels, samples }));

/** An hour of 64 channels at 250 Hz. */
const HOUR_64 = { channels: 64, samples: 900_000 };
/** A recording whose width-one estimate exceeds 16 GiB. */
const HUGE = { channels: 200, samples: 1_000_000 };

describe("one worker's peak, as nemar-process computes it", () => {
  test("the figures nemar-process's docs state: 6,363 MiB for an hour of 64 channels at 250 Hz, 320 for nothing", () => {
    expect(floorWorkerMib(HOUR_64.channels * HOUR_64.samples)).toBe(6363);
    expect(floorWorkerMib(0)).toBe(320);
    // 64 by 75,000: 1.25 * (256 + 88 * 4,800,000 / 2^20) = 823.5, rounded up.
    expect(floorWorkerMib(64 * 75_000)).toBe(824);
  });

  test("the documented maximum recording for a 16 GiB grant fits one worker", () => {
    const largestReadable = 150_689_903;
    const one = FLOOR_PARENT_MIB + floorWorkerMib(largestReadable);
    expect(one).toBe(FLOOR_MEMORY_MAX_MB);
    expect(
      floorMemoryMb([{ channels: 1, samples: largestReadable }], 4, REGISTRY, LIVE_MAX),
    ).toEqual({
      basis: "sized",
      memoryMb: 16384,
      width: 1,
      workerMib: 16128,
    });
  });
});

describe("the grant at its boundaries (MUTATION: each named line of floorMemoryMb)", () => {
  test("a small dataset gets the floor: one recording of 32 channels by 75,000 samples needs 828 MiB by the rule, granted 2048 (MUTATION: drop the floor)", () => {
    expect(floorMemoryMb(sizes(1, 32, 75_000), 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: FLOOR_MEMORY_MIN_MB,
      width: 1,
      workerMib: 572,
    });
    expect(FLOOR_MEMORY_MIN_MB).toBe(2048);
  });

  test("the width is the recording count when that is the least bound: three recordings at 824 MiB are 2728, rounded up to 3072 (MUTATION: drop the count from the width)", () => {
    expect(floorMemoryMb(sizes(3, 64, 75_000), 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: 3072,
      width: 3,
      workerMib: 824,
    });
  });

  test("the width is at most 8, the job's read budget: twenty recordings at 824 MiB are 256 + 8 * 824 = 6848, rounded up to 7168 (MUTATION: drop the 8)", () => {
    expect(floorMemoryMb(sizes(20, 64, 75_000), 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: 7168,
      width: 8,
      workerMib: 824,
    });
  });

  test("the width is what the cores keep busy, cores * 100 // 31: 1 core is 3 wide, 2 cores 6 (MUTATION: drop the cores bound)", () => {
    expect(floorMemoryMb(sizes(20, 64, 75_000), 1, REGISTRY, LIVE_MAX)).toMatchObject({
      width: 3,
      memoryMb: 3072,
    });
    expect(floorMemoryMb(sizes(20, 64, 75_000), 2, REGISTRY, LIVE_MAX)).toMatchObject({
      width: 6,
      // 256 + 6 * 824 = 5200, rounded up to 5632
      memoryMb: 5632,
    });
  });

  test("the largest recording sizes the worker, whatever the order (MUTATION: size by the first store)", () => {
    const mixed: FloorStoreSize[] = [
      { channels: 32, samples: 75_000 },
      HOUR_64,
      { channels: 8, samples: 1000 },
    ];
    // 256 + 3 * 6363 = 19345: over the ceiling.
    expect(floorMemoryMb(mixed, 4, REGISTRY, LIVE_MAX)).toMatchObject({
      workerMib: 6363,
      width: 3,
    });
    expect(floorMemoryMb([...mixed].reverse(), 4, REGISTRY, LIVE_MAX)).toMatchObject({
      workerMib: 6363,
    });
  });

  test("long recordings are held at the ceiling, and the job fits its own width under it: twenty hours of 64 channels need 51,160 MiB, granted 16384 (MUTATION: drop the ceiling)", () => {
    expect(
      floorMemoryMb(sizes(20, HOUR_64.channels, HOUR_64.samples), 4, REGISTRY, LIVE_MAX),
    ).toEqual({
      basis: "sized",
      memoryMb: FLOOR_MEMORY_MAX_MB,
      width: 8,
      workerMib: 6363,
    });
    // nemar-process then runs (16384 - 256) // 6363 = 2 at once, as the docs' example says.
    expect(Math.floor((FLOOR_MEMORY_MAX_MB - FLOOR_PARENT_MIB) / 6363)).toBe(2);
  });

  test("one large store raises the grant above the parallel budget (MUTATION: drop oversized stores)", () => {
    expect(floorMemoryMb([HUGE], 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: 22016,
      width: 1,
      workerMib: 21301,
    });
  });

  test("a large store among small ones raises the grant only to its width-one need (MUTATION: drop oversized stores)", () => {
    const small = { channels: 64, samples: 75_000 };
    expect(floorMemoryMb([small, HUGE, small], 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: 22016,
      width: 3,
      workerMib: 21301,
    });
  });
});

describe("the fallback to the registry's figure (MUTATION: size from the stores that are known)", () => {
  test("a store whose size the index does not state gives the registry's figure, as does no list of stores or an empty one", () => {
    expect(floorMemoryMb([...sizes(3, 64, 75_000), null], 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "registry",
      memoryMb: REGISTRY,
    });
    expect(floorMemoryMb(null, 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "registry",
      memoryMb: REGISTRY,
    });
    expect(floorMemoryMb([], 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "registry",
      memoryMb: REGISTRY,
    });
  });
});

describe("the rounded width-one need and the live runner limit", () => {
  test("one 514,438,750 channel-sample store is granted 54,784 MiB (MUTATION: cap the grant at 16 GiB)", () => {
    expect(floorMemoryMb(sizes(1, 49, 10_498_750), 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: 54784,
      width: 1,
      workerMib: 54287,
    });
  });

  test("parallelism still stops at 16 GiB even when the largest runner has more memory", () => {
    expect(floorMemoryMb(sizes(1, 128, 779_250), 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: 11264,
      width: 1,
      workerMib: 10784,
    });
    expect(floorMemoryMb(sizes(3, 128, 779_250), 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: 16384,
      width: 3,
      workerMib: 10784,
    });
    expect(floorMemoryMb(sizes(8, 60, 1_000_000), 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: 16384,
      width: 8,
      workerMib: 6615,
    });
    expect(floorMemoryMb(sizes(8, 64, 100_000), 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "sized",
      memoryMb: 8192,
      width: 8,
      workerMib: 992,
    });
  });

  test("parallel work fits a smaller runner if it can hold the rounded width-one need", () => {
    expect(floorMemoryMb(sizes(8, 60, 1_000_000), 4, REGISTRY, 12_000)).toEqual({
      basis: "sized",
      memoryMb: 12_000,
      width: 8,
      workerMib: 6615,
    });
  });

  test("a recording that exceeds the live limit reports the rounded width-one need (MUTATION: drop the refusal)", () => {
    expect(floorMemoryMb(sizes(1, 46, 21_595_500), 4, REGISTRY, LIVE_MAX)).toEqual({
      basis: "needs_runner",
      memoryMb: 104960,
      width: 1,
      workerMib: 104532,
    });
    expect(floorMemoryMb(sizes(1, 49, 10_498_750), 4, REGISTRY, 16384)).toEqual({
      basis: "needs_runner",
      memoryMb: 54784,
      width: 1,
      workerMib: 54287,
    });
  });
});

describe("the stores read from a serving index, as the job's Zarr input reads them", () => {
  const group = (over: Record<string, unknown> = {}) => ({
    name: "eeg_250hz",
    modality: "EEG",
    rate: 250,
    n_channels: 64,
    n_samples: 75_000,
    ...over,
  });
  const store = (groups: unknown[]) => ({ path: "a.set", zarr: "a.zarr", groups });

  test("every store with an EEG group, by its one EEG group; a store with none is not a recording; the modality's case is ignored (MUTATION: count every store)", () => {
    const index = {
      stores: [
        store([group()]),
        store([group({ modality: "MEG", n_channels: 300 })]),
        store([
          group({ modality: "eeg", n_channels: 32 }),
          group({ modality: "ECG", n_channels: 1 }),
        ]),
      ],
    };
    expect(floorStoreSizes(index)).toEqual([
      { channels: 64, samples: 75_000 },
      { channels: 32, samples: 75_000 },
    ]);
  });

  test("two EEG groups, or a count that is absent, null, negative or not whole, is a store whose size is not known", () => {
    expect(floorStoreSizes({ stores: [store([group(), group({ name: "eeg_500hz" })])] })).toEqual([
      null,
    ]);
    for (const bad of [undefined, null, -1, 1.5, "64"]) {
      expect(floorStoreSizes({ stores: [store([group({ n_samples: bad })])] })).toEqual([null]);
      expect(floorStoreSizes({ stores: [store([group({ n_channels: bad })])] })).toEqual([null]);
    }
  });

  test("an index with no list of stores is null; one whose stores list no groups has no recordings", () => {
    expect(floorStoreSizes({ source_commit: "x", store_count: 3 })).toBeNull();
    expect(floorStoreSizes(null)).toBeNull();
    expect(floorStoreSizes({ stores: {} })).toBeNull();
    expect(floorStoreSizes({ stores: [{ path: "a.set" }, 7] })).toEqual([]);
  });
});

describe("which recipes are sized (MUTATION: size every recipe, or every input)", () => {
  const floor = findRecipe("nemar-floor");
  const ica = findRecipe("nemar-ica");
  if (floor === null || ica === null) throw new Error("the registry lost a recipe");
  const stores = sizes(3, 64, 75_000);

  test("nemar-floor on the Zarr input is sized from its stores, with the registry's cores and its memory as the fallback", () => {
    expect(floor.cores).toBe(4);
    expect(floor.memoryMb).toBe(REGISTRY);
    expect(recipeMemory(floor, "zarr", stores)).toEqual({ basis: "sized", memoryMb: 3072 });
    expect(recipeMemory(floor, "zarr", null)).toEqual({ basis: "registry", memoryMb: REGISTRY });
    expect(recipeMemory(floor, "zarr", undefined)).toEqual({
      basis: "registry",
      memoryMb: REGISTRY,
    });
  });

  test("nemar-floor on the archive input and nemar-ica on either keep the registry's figure", () => {
    expect(recipeMemory(floor, "bids", stores)).toEqual({ basis: "registry", memoryMb: REGISTRY });
    expect(recipeMemory(ica, "zarr", stores)).toEqual({
      basis: "registry",
      memoryMb: ica.memoryMb,
    });
    expect(recipeMemory(ica, "bids", stores)).toEqual({
      basis: "registry",
      memoryMb: ica.memoryMb,
    });
  });
});
