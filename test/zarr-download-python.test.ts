/**
 * Gate G3c, values (epic #20, phase 3.3): what zarr-python reads from a downloaded store equals
 * what the engine's read core reads from the server, with zero difference. The downloaded store
 * is the one `--update` built, so a store taken over by hard link and one fetched fresh are both
 * read; the windows cross a shard boundary (3000) and reach the last sample.
 *
 * Real zarr-python (`uv run --no-project --python 3.12 --with zarr`, as the other Zarr download
 * tests), real files, the real S3 stand-in; skipped without `uv`.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { assembleWindow } from "../shared/zarr/assemble";
import { readLevel0Window } from "../shared/zarr/read";
import { MemoryJsonCache, createPublicFetcher } from "../src/lib/zarr-engine/http";
import { ID, createHarness, ready, spec, store } from "./helpers/zarr-download-harness";
import { inodeOf, reconvert } from "./helpers/zarr-versions";

// Smooth signals: blosc compresses them, which the engine's decoder needs (it does not read a
// frame stored uncompressed, which random noise becomes).
const S1 = store("sub-21");
const S2 = store("sub-22");
const smooth = (zarr: string, seed: number) => spec(zarr, seed, { kind: "smooth" });
const h = createHarness({
  extra: [smooth(S1.zarr, 31), smooth(S2.zarr, 32)],
  published: [S1, S2],
});
const SCRIPT = join(import.meta.dir, "helpers/zarr_window_read.py");
const N = 7000; // samples per store (the harness's spec)

async function zarrPython(storeDir: string, start: number, n: number): Promise<number[][]> {
  const p = Bun.spawn(
    [
      "uv",
      "run",
      "--quiet",
      "--no-project",
      "--python",
      "3.12",
      "--with",
      "zarr",
      "python",
      "-I",
      SCRIPT,
      storeDir,
      String(start),
      String(n),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  expect(await p.exited, err).toBe(0);
  return JSON.parse(out).values;
}

async function engine(zarr: string, start: number, n: number): Promise<number[][]> {
  const read = await readLevel0Window({
    fetcher: createPublicFetcher(),
    cache: new MemoryJsonCache("public"),
    key: { datasetId: ID, sourceCommit: "x".repeat(40), convertedAt: null },
    dataBase: `${h.stand.url}/${ID}/zarr/`,
    zarr,
    groupName: "eeg_250hz",
    shardSamples: 3000,
    chunkSamples: 500,
    nInner: 6,
    nChannelsInStore: 4,
    nSamplesTotal: N,
    startSample: start,
    endSampleExclusive: start + n,
  });
  if (!read.ok) throw new Error(read.detail);
  const { values } = assembleWindow({
    channels: [0, 1, 2, 3],
    startSample: start,
    nSamples: n,
    segments: read.segments,
    scale: [1, 1, 1, 1],
    offset: [0, 0, 0, 0],
    fillValue: 0,
  });
  return values.map((row) => Array.from(row));
}

describe.skipIf(!ready)("values of a downloaded store", () => {
  test("zarr-python on the copy equals the engine on the server: a linked store and a fetched one", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, {
      stores: [S1, S2],
      changed: [S2.zarr],
      specFor: (zarr) => smooth(zarr, 77),
    });
    const w = await h.run({ mode: "update" });
    // S1 was taken over by hard link, S2 fetched fresh: both kinds are read below.
    const level0 = `${S1.zarr}/eeg_250hz/0/c/0/0`;
    expect(inodeOf(join(w.versionDir, level0))).toBe(inodeOf(join(v1.versionDir, level0)));
    const windows: Array<[number, number]> = [
      [0, N], // everything
      [2800, 400], // crosses the shard boundary at 3000
      [6500, 500], // the last chunk, to the last sample
    ];
    for (const store of [S1, S2]) {
      for (const [start, n] of windows) {
        const local = await zarrPython(join(w.versionDir, store.zarr), start, n);
        const remote = await engine(store.zarr, start, n);
        expect(local.length).toBe(4);
        // Not a comparison of zeros with zeros.
        expect(local.flat().some((v) => v !== 0)).toBe(true);
        expect(local, `${store.zarr} ${start}+${n}`).toEqual(remote);
      }
    }
  });
});
