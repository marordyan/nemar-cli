/**
 * The shared read core over a downloaded copy (epic #20, phase 4.1, gate G4a). The store is the
 * committed nm099500 fixture (level-0 `zarr.json` and both shards, the ground truth of
 * `backend/test/mcp-read-window.test.ts`) inside a store whose other documents, view pyramid and
 * events arrays zarr-python wrote; it is published on the S3 stand-in, downloaded by the real
 * downloader, and read back through the file-backed fetcher with no request to the stand-in.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decompress as zstd } from "fzstd";
import { asyncBufferFromUrl, parquetReadObjects } from "hyparquet";
import type { ZarrIndex } from "../shared/contract/zarr-index";
import { TASTE_SIGNIFICANT_DIGITS, assembleTasteValues } from "../shared/mcp/taste";
import { loadLevel0ArrayMetadata } from "../shared/zarr/array-metadata";
import { decodeBloscZstdInt16 } from "../shared/zarr/codecs/blosc";
import type { CacheKey, JsonCache } from "../shared/zarr/interfaces";
import { readLevel0Window } from "../shared/zarr/read";
import { type UsableCopy, chooseCopy } from "../src/lib/zarr-copy/choose";
import { covers, hasEvents, recheck } from "../src/lib/zarr-copy/coverage";
import { createCopyFetcher } from "../src/lib/zarr-copy/fetcher";
import { runZarrDownload } from "../src/lib/zarr-download/run";
import { type S3Standin, startS3Standin } from "./helpers/s3-standin";
import { publishDataset } from "./helpers/zarr-dataset-standin";
import { generateStores } from "./helpers/zarr-download-gen";
import { SUBPROCESS_TEST_TIMEOUT_MS, ready } from "./helpers/zarr-download-harness";
import { BIDS, ID, ZARR, expected, referenceDigital } from "./helpers/zarr-engine-standin";

const MCP = new URL("../backend/test/fixtures/mcp/", import.meta.url);
const bytes = (name: string) => new Uint8Array(readFileSync(new URL(name, MCP)));
const json = (name: string) => JSON.parse(readFileSync(new URL(name, MCP), "utf8"));
const golden = json("nm099500-read-window-golden.json");
const fixtureIndex = json("nm099500-index-v3.json");
const GROUP = "eeg_250hz";
const VIEWS = [1, 2];
const compressors = { ZSTD: (input: Uint8Array) => zstd(input) };

setDefaultTimeout(SUBPROCESS_TEST_TIMEOUT_MS);

describe.skipIf(!ready)("the read core over a downloaded copy of nm099500", () => {
  let stand: S3Standin;
  let src = "";
  let root = "";
  let index: ZarrIndex;
  let copy: UsableCopy;
  const served = (key: string) => stand.files.get(`${ID}/zarr/${key}`) as Uint8Array;

  beforeAll(async () => {
    src = mkdtempSync(join(tmpdir(), "zarr-copy-src-"));
    root = mkdtempSync(join(tmpdir(), "zarr-copy-root-"));
    generateStores(src, [
      {
        zarr: ZARR,
        channels: 4,
        samples: 6500,
        chunk_samples: 1000,
        shard_samples: 4000,
        views: VIEWS,
      },
    ]);
    stand = await startS3Standin();
    const at = Date.parse("2026-12-10T12:00:00Z");
    publishDataset(stand, { id: ID, dir: src, stores: [{ path: BIDS, zarr: ZARR }], at });
    const put = (key: string, body: Uint8Array) =>
      stand.put(`${ID}/zarr/${key}`, body, { lastModified: at });
    put(`${ZARR}/${GROUP}/0/zarr.json`, bytes("nm099500-level0-zarr.json"));
    put(`${ZARR}/${GROUP}/0/c/0/0`, bytes("nm099500-shard-0.bin"));
    put(`${ZARR}/${GROUP}/0/c/0/1`, bytes("nm099500-shard-1.bin"));
    // zarr-python's view data is noise, which blosc stores uncompressed; a view chunk the
    // converter writes is one compressed blosc frame, such as these committed ones.
    for (const level of VIEWS) {
      put(
        `${ZARR}/${GROUP}/view/${level}/c/0/0/0`,
        bytes(`nm000329-synthetic-multichunk-view1-c-0-0-${level - 1}.bin`),
      );
    }
    put("events.parquet", bytes("nm000329-events.parquet"));
    const dataBase = `${stand.url}/${ID}/zarr/`;
    const doc = {
      ...fixtureIndex,
      contract_base: dataBase,
      data_base: dataBase,
      events_parquet: `${dataBase}events.parquet`,
    };
    stand.put(`${ID}/zarr/index.json`, new TextEncoder().encode(JSON.stringify(doc)), {
      lastModified: at + 1000,
    });
    const report = await runZarrDownload({
      datasetId: ID,
      root,
      selection: { filters: {} },
      level0Only: false,
      metadataOnly: false,
      verify: true,
      zarrBase: stand.url,
      retry: { backoffMs: 2 },
    });
    expect(report).toMatchObject({ outcome: "complete", status: "complete" });
    const choice = chooseCopy({ root, rootSource: "flag", datasetId: ID, live: doc });
    if (choice.kind !== "usable") throw new Error(`not usable: ${choice.kind}`);
    copy = choice;
    index = choice.index;
    stand.requestLog.length = 0;
  }, 180_000);
  afterAll(() => {
    stand?.stop();
    if (src) rmSync(src, { recursive: true, force: true });
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const fetcher = () => createCopyFetcher({ versionDir: copy.versionDir, index });
  const memoryCache = (): JsonCache => {
    const entries = new Map<string, unknown>();
    const name = (k: CacheKey) => JSON.stringify(k);
    return {
      get: async (k) => entries.get(name(k)),
      put: (k, v) => {
        entries.set(name(k), v);
      },
    };
  };

  async function read(startSample: number, endSampleExclusive: number) {
    const cache = memoryCache();
    const group = fixtureIndex.stores[0].groups[0];
    const result = await readLevel0Window({
      fetcher: fetcher(),
      cache,
      key: { datasetId: ID, sourceCommit: index.source_commit, convertedAt: copy.versionId },
      dataBase: index.data_base,
      zarr: ZARR,
      groupName: GROUP,
      shardSamples: group.shard_samples,
      chunkSamples: group.chunk_samples,
      nInner: expected.n_inner_per_shard,
      nChannelsInStore: group.n_channels,
      nSamplesTotal: group.n_samples,
      startSample,
      endSampleExclusive,
    });
    const meta = await loadLevel0ArrayMetadata({
      fetcher: fetcher(),
      cache,
      datasetId: ID,
      sourceCommit: index.source_commit,
      convertedAt: copy.versionId,
      dataBase: index.data_base,
      zarr: ZARR,
      group: GROUP,
    });
    if (!result.ok || !meta.ok) throw new Error(JSON.stringify([result, meta]));
    return { segments: result.segments, scale: meta.metadata.scale, offset: meta.metadata.offset };
  }

  test("the copy covers the store, its views and the events", () => {
    expect(covers(copy.manifest, ZARR, "level0")).toBe(true);
    expect(covers(copy.manifest, ZARR, "views")).toBe(true);
    expect(hasEvents(copy.versionDir)).toBe(true);
  });

  test("readLevel0Window gives the expected values and every zarr-python sample", async () => {
    const { segments, scale, offset } = await read(0, expected.n_samples);
    const assembled = assembleTasteValues({
      channels: [0, 1, 2, 3],
      startSample: 0,
      nSamples: expected.n_samples,
      segments,
      scale,
      offset,
      fillValue: 0,
      significantDigits: TASTE_SIGNIFICANT_DIGITS,
    });
    for (const spot of expected.spot_checks) {
      if (!spot.addressable_via_read_window) continue;
      expect(assembled.values[spot.channel]?.[spot.global_sample]).toBe(spot.physical);
    }
    for (let channel = 0; channel < expected.n_channels; channel++) {
      const row = Array.from({ length: expected.n_samples }, (_, i) => {
        const digital = referenceDigital[channel * expected.n_samples + i] as number;
        return digital * (scale[channel] as number) + (offset[channel] as number);
      });
      expect(assembled.values[channel]).toEqual(row);
    }
    expect(recheck(copy.versionDir, ZARR, "level0")).toBe(true);
    expect(stand.requestLog).toEqual([]);
  });

  test.each(["one-chunk", "absent", "boundary", "tail"])(
    "the read-window golden's %s window reads identically",
    async (name) => {
      const { args, result } = golden[name];
      const want = result.structuredContent;
      const start = args.start_s * want.sample_rate_hz;
      const n = args.duration_s * want.sample_rate_hz;
      const { segments, scale, offset } = await read(start, start + n);
      const assembled = assembleTasteValues({
        channels: args.channels,
        startSample: start,
        nSamples: n,
        segments,
        scale,
        offset,
        fillValue: 0,
        significantDigits: TASTE_SIGNIFICANT_DIGITS,
      });
      expect(assembled.values).toEqual(want.values);
      expect(assembled.filledRanges.map((r) => [r.start, r.end])).toEqual(
        (want.filled_ranges ?? []).map((r: { start_sample: number; end_sample: number }) => [
          r.start_sample,
          r.end_sample,
        ]),
      );
      expect(stand.requestLog).toEqual([]);
    },
  );

  test("every view chunk of the overview reads identically", async () => {
    const local = fetcher();
    for (const level of VIEWS) {
      const key = `${ZARR}/${GROUP}/view/${level}/c/0/0/0`;
      const response = await local(`${index.data_base}${key}`);
      expect(response.status).toBe(200);
      const got = new Uint8Array(await response.arrayBuffer());
      expect(Buffer.from(got).equals(Buffer.from(served(key)))).toBe(true);
      // The committed frames hold 2 rows (min, max) x 4 channels x 50 columns of int16.
      const length = 2 * expected.n_channels * 50 * 2;
      expect(decodeBloscZstdInt16(got, length)).toEqual(decodeBloscZstdInt16(served(key), length));
    }
    expect(stand.requestLog).toEqual([]);
  });

  test("events.parquet reads identically through hyparquet's HEAD and range reads", async () => {
    const seen: string[] = [];
    const local = fetcher();
    const file = await asyncBufferFromUrl({
      url: index.events_parquet as string,
      fetch: Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          seen.push(`${init?.method ?? "GET"} ${new Headers(init?.headers).get("range") ?? ""}`);
          return local(input, init);
        },
        { preconnect: () => {} },
      ),
    });
    const rows = await parquetReadObjects({ file, compressors });
    const source = served("events.parquet");
    const wanted = await parquetReadObjects({
      file: { byteLength: source.length, slice: (a, b) => source.slice(a, b).buffer },
      compressors,
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows).toEqual(wanted);
    expect(file.byteLength).toBe(source.length);
    expect(seen[0]).toBe("HEAD ");
    expect(seen.slice(1).length).toBeGreaterThan(0);
    for (const request of seen.slice(1)) expect(request).toMatch(/^GET bytes=\d+-\d*$/);
    expect(stand.requestLog).toEqual([]);
  });
});
