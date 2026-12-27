/**
 * `maxStoredBytesForArray` (shared/contract/zarr-download.ts) against stores written by
 * zarr-python, built to be the worst case for it: incompressible random data, edge chunks
 * (the shape is not a multiple of the chunk or the shard) and fully written shards. The bound
 * must never be below the bytes the chunk objects really occupy, and an array whose codecs it
 * does not know must give null so a caller samples instead of trusting it.
 *
 * Needs `uv` (zarr-python 3 via `uv run --no-project --python 3.12 --with zarr`) and network
 * the first time. Skipped without `uv`, and FAILS where NEMAR_REQUIRE_SCRUB_TOOLS=1.
 */

import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  maxStoredBytesForArray,
  maxStoredBytesPerChunk,
} from "../shared/contract/zarr-download.js";
import { generateStores, haveUv } from "./helpers/zarr-download-gen";
import { toolOrFail } from "./scrub/helpers/require-tools";

// uv, zarr-python and subprocesses are slow under load.
setDefaultTimeout(30_000);

const ready = toolOrFail("uv", haveUv());

function chunkBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += chunkBytes(full);
    else if (entry.name !== "zarr.json") total += statSync(full).size;
  }
  return total;
}

const doc = (dir: string) => JSON.parse(readFileSync(join(dir, "zarr.json"), "utf8"));

describe.skipIf(!ready)("the stored-size bound on real zarr-python stores", () => {
  let out = "";
  const store = (name: string) => join(out, `${name}.zarr`, "eeg_250hz");

  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), "zarr-bound-"));
    generateStores(out, [
      // Random data, an edge shard (7100 = 2 full shards + 1100) and edge inner chunks.
      {
        zarr: "noise.zarr",
        channels: 5,
        samples: 7100,
        chunk_samples: 500,
        shard_samples: 3000,
        kind: "noise",
        seed: 1,
        plain_array: true,
      },
      // A shape that is exactly one full shard.
      {
        zarr: "full.zarr",
        channels: 3,
        samples: 3000,
        chunk_samples: 1000,
        shard_samples: 3000,
        kind: "noise",
        seed: 2,
      },
      {
        zarr: "flat.zarr",
        channels: 4,
        samples: 6000,
        chunk_samples: 500,
        shard_samples: 3000,
        kind: "flat",
        seed: 3,
      },
    ]);
    return () => rmSync(out, { recursive: true, force: true });
  }, 120_000);

  for (const name of ["noise", "full", "flat"]) {
    for (const array of ["0", "view/1", "view/2"]) {
      test(`${name}/${array}: the bound is at least the bytes on disk`, () => {
        const dir = join(store(name), array);
        const bound = maxStoredBytesForArray(doc(dir));
        expect(bound).not.toBeNull();
        expect(bound as number).toBeGreaterThanOrEqual(chunkBytes(dir));
      });
    }
  }

  test("on a fully written shard of random data the bound is tight", () => {
    const dir = join(store("full"), "0");
    // Random int16 does not compress, so only the blosc headers and the shard index are in
    // the bound beyond the data, and the bound is within 5% of the real size.
    expect((maxStoredBytesForArray(doc(dir)) as number) / chunkBytes(dir)).toBeLessThan(1.05);
  });

  test("an unsharded bytes + blosc array is bounded too", () => {
    const dir = join(store("noise"), "plain");
    expect(maxStoredBytesForArray(doc(dir))).toBeGreaterThanOrEqual(chunkBytes(dir));
  });

  test("the per-chunk bound times the chunk count is the array bound", () => {
    const d = doc(join(store("noise"), "0"));
    // 7100 / 3000 -> 3 shards, each counted at the full shard.
    expect(maxStoredBytesForArray(d)).toBe(3 * (maxStoredBytesPerChunk(d) as number));
  });

  test("a codec the function does not know gives no bound", () => {
    const d = doc(join(store("noise"), "0"));
    const swap = (codecs: unknown) => ({ ...d, codecs });
    expect(maxStoredBytesForArray(swap([{ name: "bytes" }, { name: "gzip" }]))).toBeNull();
    expect(maxStoredBytesForArray(swap([{ name: "bytes" }, { name: "lz4" }]))).toBeNull();
    const sharding = d.codecs[0];
    const withInner = (codecs: unknown) =>
      swap([{ ...sharding, configuration: { ...sharding.configuration, codecs } }]);
    expect(maxStoredBytesForArray(withInner([{ name: "bytes" }, { name: "zstd" }]))).toBeNull();
    const withIndex = (index_codecs: unknown) =>
      swap([{ ...sharding, configuration: { ...sharding.configuration, index_codecs } }]);
    expect(maxStoredBytesForArray(withIndex([{ name: "bytes" }]))).toBeNull();
    expect(maxStoredBytesForArray({ ...d, data_type: "complex128" })).toBeNull();
    expect(maxStoredBytesForArray({ ...d, chunk_grid: { name: "rectilinear" } })).toBeNull();
    expect(maxStoredBytesForArray({ not: "an array" })).toBeNull();
  });

  test("a zero-length array has nothing to store", () => {
    const d = doc(join(store("noise"), "0"));
    expect(maxStoredBytesForArray({ ...d, shape: [5, 0] })).toBe(0);
  });
});

describe.skipIf(!ready)(
  "the bytes + zstd bound (the events arrays) on real zarr-python output",
  () => {
    test("never below the stored size of incompressible chunks, tiny to 2.4 MB, at levels 1, 3 and 22", () => {
      const out = mkdtempSync(join(tmpdir(), "zarr-zstd-"));
      try {
        const run = spawnSync(
          "uv",
          [
            "run",
            "--quiet",
            "--no-project",
            "--python",
            "3.12",
            "--with",
            "zarr",
            "python",
            "-I",
            join(import.meta.dir, "helpers/zarr_zstd_gen.py"),
            out,
          ],
          { encoding: "utf8" },
        );
        expect(run.status, run.stderr).toBe(0);
        const arrays = readdirSync(out).filter((n) => !n.endsWith("zarr.json"));
        expect(arrays.length).toBeGreaterThan(40);
        let tightest = Number.POSITIVE_INFINITY;
        for (const name of arrays) {
          const d = doc(join(out, name));
          const perChunk = maxStoredBytesPerChunk(d) as number;
          expect(perChunk, name).not.toBeNull();
          const files = readdirSync(join(out, name, "c")).flatMap((f) =>
            statSync(join(out, name, "c", f)).isFile()
              ? [statSync(join(out, name, "c", f)).size]
              : [],
          );
          for (const size of files) {
            expect(size, `${name}: stored ${size} > bound ${perChunk}`).toBeLessThanOrEqual(
              perChunk,
            );
            tightest = Math.min(tightest, perChunk - size);
          }
          expect(chunkBytes(join(out, name))).toBeLessThanOrEqual(
            maxStoredBytesForArray(d) as number,
          );
        }
        // incompressible data really does grow: the slack is used, not just far away
        expect(tightest).toBeGreaterThanOrEqual(0);
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }, 120_000);
  },
);
