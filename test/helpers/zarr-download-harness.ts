/**
 * Shared setup of the Zarr downloader's end-to-end tests: real zarr-python stores published on
 * the S3 stand-in under `nm000001`, a fresh data root per test, and the helpers that read what a
 * run left on disk. `createHarness()` registers its hooks in the calling test file.
 *
 * Needs `uv` (zarr-python 3 via `uv run --no-project --python 3.12 --with zarr`) and network the
 * first time. A suite built on it is skipped without `uv`, and FAILS where
 * NEMAR_REQUIRE_SCRUB_TOOLS=1.
 */

import { afterAll, afterEach, beforeAll, beforeEach, setDefaultTimeout } from "bun:test";
import { expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseDownloadManifest,
  parseStoreRecords,
  storeRecordsPath,
} from "../../shared/contract/zarr-download";
import { type ZarrDownloadOptions, runZarrDownload } from "../../src/lib/zarr-download/run";
import { toolOrFail } from "../scrub/helpers/require-tools";
import { type S3Standin, startS3Standin } from "./s3-standin";
import { type DatasetStore, md5, objectsOf, publishDataset } from "./zarr-dataset-standin";
import { type GeneratedStore, generateStores, haveUv } from "./zarr-download-gen";

export const ready = toolOrFail("uv", haveUv());
export const ID = "nm000001";

export const spec = (
  zarr: string,
  seed: number,
  over: Partial<GeneratedStore> = {},
): GeneratedStore => ({
  zarr,
  channels: 4,
  samples: 7000,
  chunk_samples: 500,
  shard_samples: 3000,
  kind: "noise",
  seed,
  ...over,
});
export const store = (sub: string, task = "a"): DatasetStore => ({
  path: `${sub}/eeg/${sub}_task-${task}_eeg.edf`,
  zarr: `${sub}/eeg/${sub}_task-${task}_eeg.zarr`,
});
export const STORES = [store("sub-01"), store("sub-02"), store("sub-03")];

export interface HarnessOptions {
  /** Stores written besides the three of `STORES`. */
  extra?: GeneratedStore[];
  /** The stores published before each test; default `STORES`. */
  published?: DatasetStore[];
}

/** Per-test timeout of the suites that run uv, zarr-python or subprocesses: slow under load. */
export const SUBPROCESS_TEST_TIMEOUT_MS = 30_000;

export function createHarness(options: HarnessOptions = {}) {
  setDefaultTimeout(SUBPROCESS_TEST_TIMEOUT_MS);
  let stand: S3Standin;
  let src = "";
  let root = "";
  const published = options.published ?? STORES;

  beforeAll(async () => {
    if (!ready) return;
    src = mkdtempSync(join(tmpdir(), "zarr-run-src-"));
    generateStores(src, [...STORES.map((s, i) => spec(s.zarr, i + 1)), ...(options.extra ?? [])]);
    stand = await startS3Standin();
  }, 180_000);
  afterAll(() => {
    stand?.stop();
    if (src) rmSync(src, { recursive: true, force: true });
  });
  beforeEach(() => {
    if (!ready) return;
    stand.clearFaults();
    stand.requestLog.length = 0;
    stand.bytesSent = 0;
    stand.pace = { chunkBytes: 8192, delayMs: 0 };
    stand.files.clear();
    stand.meta.clear();
    publishDataset(stand, { id: ID, dir: src, stores: published, events: true });
    root = mkdtempSync(join(tmpdir(), "zarr-run-root-"));
  });
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const h = {
    get stand() {
      return stand;
    },
    get src() {
      return src;
    },
    get root() {
      return root;
    },
    /** The options a run takes, aimed at the stand-in; a test overrides what it needs. */
    options(over: Partial<ZarrDownloadOptions> = {}): ZarrDownloadOptions {
      return {
        datasetId: ID,
        root,
        selection: { filters: {} },
        level0Only: false,
        metadataOnly: false,
        verify: true,
        zarrBase: stand.url,
        retry: { backoffMs: 2 },
        recordFlushMs: 20,
        ...over,
      };
    },
    run(over: Partial<ZarrDownloadOptions> = {}) {
      return runZarrDownload(h.options(over));
    },
    manifestOf: (dir: string) =>
      parseDownloadManifest(JSON.parse(readFileSync(join(dir, ".nemar/manifest.json"), "utf8"))),
    recordsOf: (dir: string, zarr: string) =>
      parseStoreRecords(JSON.parse(readFileSync(join(dir, storeRecordsPath(zarr)), "utf8"))),
    filesBelow,
    dataFiles,
    chunkKeys: (zarr: string) =>
      [...objectsOf(stand, ID, zarr).keys()].filter((k) => k.includes("/c/")).sort(),
    level0Chunk: (zarr: string) =>
      h.chunkKeys(zarr).find((k) => k.startsWith("eeg_250hz/0/c/")) as string,
    viewChunk: (zarr: string) =>
      h.chunkKeys(zarr).find((k) => k.startsWith("eeg_250hz/view/")) as string,
    /** Every file a run wrote outside `.nemar/` is byte-identical to the server's object. */
    expectIdenticalToServer(dir: string, id = ID, except: string[] = []): void {
      for (const file of dataFiles(dir)) {
        if (except.includes(file)) continue;
        const served = stand.files.get(`${id}/zarr/${file}`);
        expect(served, `${file} is on the server`).toBeDefined();
        expect(readFileSync(join(dir, file)).equals(Buffer.from(served as Uint8Array)), file).toBe(
          true,
        );
      }
    },
    tmpLeft: (dir: string) =>
      existsSync(join(dir, ".nemar/tmp")) ? readdirSync(join(dir, ".nemar/tmp")) : [],
    md5,
  };
  return h;
}

export function filesBelow(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
}
export const dataFiles = (dir: string): string[] =>
  filesBelow(dir).filter((f) => !f.startsWith(".nemar/"));

/** The version folder of the only version in `<root>/<id>/zarr/`. */
export const onlyVersionDir = (root: string): string =>
  join(root, ID, "zarr", readdirSync(join(root, ID, "zarr"))[0] as string);
