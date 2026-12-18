/**
 * Gate G3a, size (epic #20, phase 3.1): what a run reports before it fetches. The bound comes from
 * the codec chain and needs no request beyond the metadata fetches and one HEAD; a sampled estimate
 * is made only when the bound cannot settle the prompt or the space check, from at most 256 HEAD
 * requests whatever the store count, stratified by kind of object and spread across each
 * recording's timeline.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headObject } from "../src/lib/zarr-download/fetch-object";
import {
  CONFIRM_FETCH_BYTES,
  HEAD_BUDGET,
  type SizeReport,
  allocateSamples,
  boundSettles,
  estimateSize,
  formatBytes,
  formatSizeReport,
  pickSpread,
  probeHardLinks,
  sizeBound,
} from "../src/lib/zarr-download/size";
import type { PlannedObject } from "../src/lib/zarr-download/types";
import { createPublicFetcher } from "../src/lib/zarr-engine/http";
import { type S3Standin, startS3Standin } from "./helpers/s3-standin";
import { objectsOf, publishDataset } from "./helpers/zarr-dataset-standin";
import { ID, STORES, createHarness, ready, spec } from "./helpers/zarr-download-harness";

const LONG = {
  path: "sub-07/eeg/sub-07_task-long_eeg.edf",
  zarr: "sub-07/eeg/sub-07_task-long_eeg.zarr",
};
const h = createHarness({
  published: [...STORES, LONG],
  extra: [
    // A long recording, 2400 shards of 1000 samples: 100 noisy shards, then 150 flat ones, repeating.
    spec(LONG.zarr, 21, {
      channels: 4,
      samples: 2_400_000,
      chunk_samples: 500,
      shard_samples: 1000,
      kind: "stretches",
      noisy_shards: 100,
      flat_shards: 150,
    }),
  ],
});

/** Run with a decline, to read the report the size step made. */
async function reportOf(over: Parameters<typeof h.run>[0] = {}): Promise<SizeReport> {
  let captured: SizeReport | null = null;
  await h.run({
    beforeDownload: (r) => {
      captured = r;
      return false;
    },
    ...over,
  });
  return captured as unknown as SizeReport;
}

const bytesOf = (zarr: string, only: (key: string) => boolean = () => true) =>
  [...objectsOf(h.stand, ID, zarr)].filter(([k]) => only(k)).reduce((n, [, b]) => n + b.length, 0);

describe.skipIf(!ready)("the bound, with no sampling", () => {
  test("is never below the real size, needs no request but the metadata and one HEAD, and leaves the estimate out", async () => {
    const report = await reportOf({ selection: { filters: { subjects: "sub-01,sub-02,sub-03" } } });
    const actual =
      STORES.reduce((n, s) => n + bytesOf(s.zarr), 0) +
      (h.stand.files.get(`${ID}/zarr/index.json`) as Uint8Array).length +
      (h.stand.files.get(`${ID}/zarr/events.parquet`) as Uint8Array).length;
    expect(report.fetchBytesMax).toBeGreaterThanOrEqual(actual);
    // Within 25% for incompressible data: the bound is not vacuous.
    expect((report.fetchBytesMax as number) / actual).toBeLessThan(1.25);
    expect(report).toMatchObject({ sampled: false, fetchBytesEstimate: null, headRequests: 0 });
    expect(h.stand.requests("", "HEAD").map((r) => r.key)).toEqual([`${ID}/zarr/events.parquet`]);
    const lines = formatSizeReport(report);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Maximum based on codec bounds: /);
    expect(lines[1]).toMatch(/^Available disk space: /);
  });

  test("an array with an unrecognised codec gives no bound and forces sampling", async () => {
    const z = STORES[0]?.zarr as string;
    const path = `${ID}/zarr/${z}/eeg_250hz/0/zarr.json`;
    const doc = JSON.parse(new TextDecoder().decode(h.stand.files.get(path)));
    doc.codecs = [{ name: "bytes" }, { name: "gzip" }];
    h.stand.put(path, new TextEncoder().encode(JSON.stringify(doc)), {
      lastModified: Date.parse("2026-12-10T12:00:00Z"),
    });
    const report = await reportOf({ selection: { filters: { subjects: "sub-01" } } });
    expect(report.fetchBytesMax).toBeNull();
    expect(report.diskBytesMax).toBeNull();
    expect(report.sampled).toBe(true);
    expect(report.headRequests).toBeGreaterThan(0);
    expect(report.fetchBytesEstimate).toBeGreaterThan(0);
    expect(report.unboundedArrays).toEqual([`${z}/eeg_250hz/0`]);
    expect(formatSizeReport(report)[1]).toBe(
      `Maximum based on codec bounds: unknown (unrecognised codec in ${z}/eeg_250hz/0)`,
    );
  });
});

describe.skipIf(!ready)("the estimate, only when the bound cannot settle it", () => {
  test("a bound that does not fit the free space is refined by sampling, and the report shows all three lines", async () => {
    const report = await reportOf({ freeBytes: () => 120_000 });
    expect(report.sampled).toBe(true);
    expect(report.availableBytes).toBe(120_000);
    expect(report.fetchBytesEstimate).not.toBeNull();
    expect(report.fetchBytesEstimate as number).toBeLessThanOrEqual(report.fetchBytesMax as number);
    const lines = formatSizeReport(report);
    expect(lines.map((l) => l.split(":")[0])).toEqual([
      "Estimated download",
      "Maximum based on codec bounds",
      "Available disk space",
    ]);
  });

  test("level 0 and each view level are sampled as separate strata, at least 8 (or all) of each", async () => {
    const report = await reportOf({
      freeBytes: () => 120_000,
      selection: { filters: { subjects: "sub-01,sub-02,sub-03" } },
    });
    expect(report.strata.map((s) => s.stratum)).toEqual(["events", "level0", "view:1", "view:2"]);
    for (const s of report.strata) expect(s.sampled).toBeGreaterThanOrEqual(Math.min(s.objects, 8));
    // Each stratum is estimated on its own, never above its own bound.
    for (const s of report.strata) {
      expect(s.estimateBytes).not.toBeNull();
      expect(s.estimateBytes as number).toBeLessThanOrEqual(s.boundBytes as number);
    }
  });

  test("on a long recording with flat and noisy stretches the estimate is within 10% of the truth, from at most 256 HEADs", async () => {
    const report = await reportOf({
      freeBytes: () => 1_000_000,
      selection: { filters: { subjects: "sub-07" } },
    });
    const truth =
      bytesOf(LONG.zarr) +
      (h.stand.files.get(`${ID}/zarr/index.json`) as Uint8Array).length +
      (h.stand.files.get(`${ID}/zarr/events.parquet`) as Uint8Array).length;
    expect(report.sampled).toBe(true);
    expect(report.headRequests).toBeLessThanOrEqual(HEAD_BUDGET);
    // The maximum cannot tell flat from noisy; the estimate can.
    expect((report.fetchBytesMax as number) / truth).toBeGreaterThan(1.5);
    const estimate = report.fetchBytesEstimate as number;
    expect(Math.abs(estimate - truth) / truth).toBeLessThan(0.1);
    expect(h.stand.requests("", "HEAD").length).toBeLessThanOrEqual(HEAD_BUDGET + 1);
  }, 120_000);
});

describe("estimateSize on many stores, over real HTTP", () => {
  let stand: S3Standin;
  beforeAll(async () => {
    stand = await startS3Standin();
  });
  afterAll(() => stand.stop());

  test("makes at most 256 HEAD requests whatever the number of stores", async () => {
    const fetcher = createPublicFetcher();
    const objects: PlannedObject[] = [];
    for (let store = 0; store < 1500; store++) {
      for (const [stratum, n] of [
        ["level0", 3],
        ["view:1", 1],
        ["view:2", 1],
      ] as const) {
        for (let i = 0; i < n; i++) {
          const key = `s${store}/${stratum}/c/${i}`;
          stand.put(key, new Uint8Array(randomBytes(200 + (store % 7))));
          objects.push({
            key,
            fullKey: key,
            kind: stratum === "level0" ? "level0" : "view",
            stratum,
            bound: 300,
            position: i / n,
          });
        }
      }
    }
    const inputs = { todo: objects, metadataBytes: 0, jobs: 8, availableBytes: 1 };
    const bound = sizeBound(inputs);
    stand.requestLog.length = 0;
    const report = await estimateSize(inputs, bound, {
      concurrency: 8,
      headSize: async (o) => (await headObject(fetcher, `${stand.url}/${o.fullKey}`)).size,
    });
    expect(report.headRequests).toBeLessThanOrEqual(HEAD_BUDGET);
    expect(stand.requests("", "HEAD").length).toBe(report.headRequests);
    expect(report.strata.map((s) => s.stratum)).toEqual(["level0", "view:1", "view:2"]);
    for (const s of report.strata) expect(s.sampled).toBeGreaterThanOrEqual(8);
    // Samples are in proportion to each stratum's bound bytes.
    const [l0, v1] = report.strata as [(typeof report.strata)[0], (typeof report.strata)[0]];
    expect(l0.sampled).toBeGreaterThan(v1.sampled);
  });

  test("with no bound the stratum's estimate is the mean sampled size scaled by the object count", async () => {
    const fetcher = createPublicFetcher();
    const objects: PlannedObject[] = [];
    for (let i = 0; i < 100; i++) {
      stand.put(`u/${i}`, new Uint8Array(randomBytes(1000)));
      objects.push({
        key: `u/${i}`,
        fullKey: `u/${i}`,
        kind: "level0",
        stratum: "level0",
        bound: null,
        position: i / 100,
      });
    }
    const inputs = { todo: objects, metadataBytes: 500, jobs: 4, availableBytes: null };
    const report = await estimateSize(inputs, sizeBound(inputs), {
      concurrency: 4,
      headSize: async (o) => (await headObject(fetcher, `${stand.url}/${o.fullKey}`)).size,
    });
    expect(report.fetchBytesMax).toBeNull();
    expect(report.fetchBytesEstimate).toBe(500 + 100 * 1000);
  });
});

describe("the sampling plan", () => {
  test("allocateSamples never exceeds the budget and gives each stratum its minimum", () => {
    const take = allocateSamples([
      { count: 100000, weight: 9e9 },
      { count: 50, weight: 1e6 },
      { count: 3, weight: 10 },
    ]);
    expect(take.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(HEAD_BUDGET);
    expect(take[2]).toBe(3); // all of a stratum smaller than the minimum
    expect(take[1]).toBeGreaterThanOrEqual(8);
    expect(take[0]).toBeGreaterThan(take[1] as number);
  });

  test("pickSpread spreads over timeline positions and across stores, not from the start", () => {
    const objects = Array.from({ length: 100 }, (_, i) => ({
      position: (i % 10) / 10,
      store: Math.floor(i / 10),
    }));
    const picked = pickSpread(objects, 20);
    expect(new Set(picked.map((o) => o.position)).size).toBe(10);
    expect(new Set(picked.map((o) => o.store)).size).toBeGreaterThanOrEqual(8);
  });

  test("formatBytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(340_000_000)).toBe("340 MB");
    expect(formatBytes(1_234_000_000)).toBe("1.23 GB");
    expect(formatBytes(120 * 1000 ** 3)).toBe("120 GB");
  });

  test("the bound settles a run only under 50 GB and when it fits the free space", () => {
    const base = sizeBound({ todo: [], metadataBytes: 1000, jobs: 4, availableBytes: 1_000_000 });
    expect(boundSettles(base)).toBe(true);
    expect(boundSettles({ ...base, availableBytes: 10 })).toBe(false);
    expect(boundSettles({ ...base, fetchBytesMax: CONFIRM_FETCH_BYTES })).toBe(false);
    expect(boundSettles({ ...base, fetchBytesMax: null })).toBe(false);
  });
});

describe("reused files that must be copied when hard links do not work", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "zarr-links-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("the probe links a scratch file between the real folders, and removes both", () => {
    const from = join(dir, "v1");
    const to = join(dir, "v2");
    expect(probeHardLinks(from, to)).toEqual({ works: true });
    for (const v of [from, to]) expect(readdirSync(join(v, ".nemar/tmp"))).toEqual([]);
  });

  test("a link that fails is reported with its error, and nothing is left behind", () => {
    const from = join(dir, "w1");
    const to = join(dir, "w2");
    const refuse = () => {
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    };
    expect(probeHardLinks(from, to, refuse)).toEqual({ works: false, error: "EXDEV" });
    for (const v of [from, to]) expect(readdirSync(join(v, ".nemar/tmp"))).toEqual([]);
    expect(existsSync(join(to, ".nemar/tmp"))).toBe(true);
  });

  test("with the probe failing, disk bytes include the copies from the start, and the report says so", () => {
    const todo: PlannedObject[] = [
      { key: "a", fullKey: "a", kind: "level0", stratum: "level0", bound: 1000, position: 0 },
    ];
    const linked = sizeBound({
      todo,
      metadataBytes: 10,
      jobs: 2,
      availableBytes: 5_000_000,
      reused: { bytes: 40_000_000_000, linksWork: true },
    });
    const copied = sizeBound({
      todo,
      metadataBytes: 10,
      jobs: 2,
      availableBytes: 5_000_000,
      reused: { bytes: 40_000_000_000, linksWork: false },
    });
    expect(linked.copiedBytes).toBe(0);
    expect(copied.copiedBytes).toBe(40_000_000_000);
    expect((copied.diskBytesMax as number) - (linked.diskBytesMax as number)).toBe(40_000_000_000);
    // Fetch bytes are the same: copies are not downloads.
    expect(copied.fetchBytesMax).toBe(linked.fetchBytesMax);
    expect(formatSizeReport(copied).at(-1)).toBe("Copied from the previous version: 40 GB");
    expect(formatSizeReport(linked).some((l) => l.startsWith("Copied"))).toBe(false);
    expect(boundSettles(copied)).toBe(false);
  });
});
