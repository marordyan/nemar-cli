/**
 * Processing while a Zarr download runs (ADR 0198 decisions 5 and 6). The use case the manifest
 * exists for: a pipeline starts on the first recordings while the rest is still arriving. A
 * Zarr v3 array reads a missing shard as `fill_value` and not as an error, so the only safe
 * signal is `level0_complete`. A zarr-python process follows the manifest, opens a store only
 * after its flag, and must end with exactly the numbers the finished download gives.
 *
 * Real zarr-python (`uv run --no-project --python 3.12 --with zarr`).
 */

import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Gate } from "./helpers/s3-standin";
import { ID, STORES, createHarness, onlyVersionDir, ready } from "./helpers/zarr-download-harness";

const h = createHarness();
const CONSUMER = join(import.meta.dir, "helpers/zarr_level0_consumer.py");
const python = (...args: string[]) => [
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
  CONSUMER,
  ...args,
];

type Sums = number[];
async function sumsOf(storeDir: string): Promise<Sums> {
  const p = Bun.spawn(python("open", storeDir), { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  expect(await p.exited, err).toBe(0);
  return JSON.parse(out).sums;
}

describe.skipIf(!ready)("processing during a download", () => {
  test("a reader that waits for level0_complete gets the same numbers as the finished download, and starts early", async () => {
    // The download crawls until the consumer (uv, zarr import) is up, then runs at a pace the
    // consumer can follow: it has to start before the download ends.
    h.stand.pace = { chunkBytes: 2048, delayMs: 300 };
    const aux = join(tmpdir(), `zarr-consumer-${process.pid}-${Date.now()}`);
    const stop = `${aux}.stop`;
    const readyFile = `${aux}.ready`;
    const run = h.run({ jobs: 2 });
    let versionDir = "";
    // the version folder is named by the index: wait for the manifest's folder to exist
    while (!versionDir) {
      try {
        versionDir = onlyVersionDir(h.root);
      } catch {
        await Bun.sleep(5);
      }
    }
    const consumer = Bun.spawn(python("wait", versionDir, stop, readyFile), {
      stdout: "pipe",
      stderr: "pipe",
    });
    while (!existsSync(readyFile)) await Bun.sleep(20);
    h.stand.pace = { chunkBytes: 4096, delayMs: 10 };
    const report = await run;
    writeFileSync(stop, "");
    const [out, err] = await Promise.all([
      new Response(consumer.stdout).text(),
      new Response(consumer.stderr).text(),
    ]);
    expect(await consumer.exited, err).toBe(0);
    expect(report.outcome).toBe("complete");

    const seen = JSON.parse(out) as {
      parse_errors: number;
      stores: Record<string, { sums: Sums; state_at_open: string; download_running: boolean }>;
    };
    expect(seen.parse_errors).toBe(0);
    expect(Object.keys(seen.stores).sort()).toEqual(STORES.map((s) => s.zarr).sort());

    // the numbers equal those of a store opened after the whole download
    for (const s of STORES) {
      expect(seen.stores[s.zarr]?.sums, s.zarr).toEqual(
        await sumsOf(join(report.versionDir, s.zarr)),
      );
    }
    // at least one store was processed while the download was running, and while its views
    // were still arriving: level0_complete came before complete
    const early = Object.values(seen.stores).filter((s) => s.download_running);
    expect(early.length).toBeGreaterThan(0);
    expect(Object.values(seen.stores).some((s) => s.state_at_open === "in_progress")).toBe(true);
    // the reader never opened a store before its flag: each recorded `state_at_open` comes
    // from a manifest that had level0_complete (the consumer only opens such stores)
  }, 120_000);

  test("the hazard: a store opened before its flag reads a missing shard as zeros, silently", async () => {
    h.stand.pace = { chunkBytes: 64 * 1024, delayMs: 0 };
    const complete = await h.run();
    const zarr = STORES[0]?.zarr as string;
    const whole = await sumsOf(join(complete.versionDir, zarr));
    expect(whole.some((v) => v !== 0)).toBe(true);

    // a second, fresh data root: hold the first shard of level 0 of the first store
    const key = h.level0Chunk(zarr);
    const gate = new Gate();
    h.stand.fault(`${ID}/zarr/${zarr}/${key}`, { kind: "hold", afterBytes: 0, gate, times: 1 });
    const { mkdtempSync, rmSync } = await import("node:fs");
    const root2 = mkdtempSync(join(tmpdir(), "zarr-hazard-root-"));
    try {
      const pending = h.run({ root: root2, jobs: 1 });
      await gate.reached;
      const dir = onlyVersionDir(root2);
      const manifest = h.manifestOf(dir).stores.find((s) => s.zarr === zarr);
      expect(manifest?.level0_complete).not.toBe(true);
      let partial: Sums | undefined;
      try {
        partial = await sumsOf(join(dir, zarr));
      } catch (e) {
        throw new Error(
          `zarr now raises on a missing shard; the hazard this suite documents changed: ${String(e)}`,
        );
      }
      // fill_value (0) where the data is missing: a wrong answer and no error
      expect(partial).not.toEqual(whole);
      gate.release();
      await pending;
    } finally {
      gate.release();
      rmSync(root2, { recursive: true, force: true });
    }
  }, 120_000);
});
