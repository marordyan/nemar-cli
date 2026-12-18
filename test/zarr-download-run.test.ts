/**
 * Gate G3a, in-process part (epic #20, phase 3.1): `runZarrDownload` against the real S3
 * stand-in serving stores written by zarr-python. Kill tests, the lock with real processes and
 * processing during a download live in sibling files.
 *
 * Needs `uv` (zarr-python 3 via `uv run --no-project --python 3.12 --with zarr`) and network the
 * first time. Skipped without `uv`, and FAILS where NEMAR_REQUIRE_SCRUB_TOOLS=1.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHUNK_DIGESTS_ATTRIBUTE,
  parseDownloadManifest,
  parseStoreRecords,
  storeRecordsPath,
} from "../shared/contract/zarr-download";
import { ZarrLockError } from "../src/lib/zarr-download/lock";
import { runZarrDownload } from "../src/lib/zarr-download/run";
import type { ZarrDownloadOptions } from "../src/lib/zarr-download/run";
import { Gate, type S3Standin, startS3Standin } from "./helpers/s3-standin";
import { type DatasetStore, md5, objectsOf, publishDataset } from "./helpers/zarr-dataset-standin";
import { type GeneratedStore, generateStores, haveUv } from "./helpers/zarr-download-gen";
import { toolOrFail } from "./scrub/helpers/require-tools";

const ready = toolOrFail("uv", haveUv());
const ID = "nm000001";

const spec = (zarr: string, seed: number, over: Partial<GeneratedStore> = {}): GeneratedStore => ({
  zarr,
  channels: 4,
  samples: 7000,
  chunk_samples: 500,
  shard_samples: 3000,
  kind: "noise",
  seed,
  ...over,
});
const store = (sub: string, task = "a"): DatasetStore => ({
  path: `${sub}/eeg/${sub}_task-${task}_eeg.edf`,
  zarr: `${sub}/eeg/${sub}_task-${task}_eeg.zarr`,
});
const STORES = [store("sub-01"), store("sub-02"), store("sub-03")];

let stand: S3Standin;
let src = "";
let root = "";

beforeAll(async () => {
  if (!ready) return;
  src = mkdtempSync(join(tmpdir(), "zarr-run-src-"));
  generateStores(src, [
    ...STORES.map((s, i) => spec(s.zarr, i + 1)),
    // Names that collide on a case-insensitive disk, and a path too long for Windows.
    spec("SUB-01/eeg/SUB-01_task-a_eeg.zarr", 9),
    spec(`${"d".repeat(70)}/${"e".repeat(70)}/${"f".repeat(70)}/long.zarr`, 10),
    spec("sub-01/eeg/sub-01_task-view0_eeg.zarr", 11, { views: [] }),
  ]);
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
  stand.pace = { chunkBytes: 8192, delayMs: 0 };
  stand.files.clear();
  stand.meta.clear();
  publishDataset(stand, { id: ID, dir: src, stores: STORES, events: true });
  root = mkdtempSync(join(tmpdir(), "zarr-run-root-"));
});
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function run(over: Partial<ZarrDownloadOptions> = {}) {
  return runZarrDownload({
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
  });
}

const versionDirOf = () => join(root, ID, "zarr", readdirSync(join(root, ID, "zarr"))[0] as string);
const manifestOf = (dir: string) =>
  parseDownloadManifest(JSON.parse(readFileSync(join(dir, ".nemar/manifest.json"), "utf8")));
const recordsOf = (dir: string, zarr: string) =>
  parseStoreRecords(JSON.parse(readFileSync(join(dir, storeRecordsPath(zarr)), "utf8")));
const filesBelow = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
const dataFiles = (dir: string) => filesBelow(dir).filter((f) => !f.startsWith(".nemar/"));

/** Every file a run wrote outside `.nemar/` is byte-identical to the server's object. */
function expectIdenticalToServer(dir: string, id = ID, except: string[] = []): void {
  for (const file of dataFiles(dir)) {
    if (except.includes(file)) continue;
    const served = stand.files.get(`${id}/zarr/${file}`);
    expect(served, `${file} is on the server`).toBeDefined();
    expect(readFileSync(join(dir, file)).equals(Buffer.from(served as Uint8Array)), file).toBe(
      true,
    );
  }
}

const chunkKeys = (zarr: string) =>
  [...objectsOf(stand, ID, zarr).keys()].filter((k) => k.includes("/c/")).sort();
const level0Chunk = (zarr: string) =>
  chunkKeys(zarr).find((k) => k.startsWith("eeg_250hz/0/c/")) as string;
const viewChunk = (zarr: string) =>
  chunkKeys(zarr).find((k) => k.startsWith("eeg_250hz/view/")) as string;
const tmpLeft = (dir: string) =>
  existsSync(join(dir, ".nemar/tmp")) ? readdirSync(join(dir, ".nemar/tmp")) : [];

describe.skipIf(!ready)("a whole dataset", () => {
  test("is downloaded byte-identical, read-only, recorded and marked complete", async () => {
    const report = await run();
    expect(report).toMatchObject({
      outcome: "complete",
      status: "complete",
      hadInfrastructureFailure: false,
      errors: [],
    });
    const dir = report.versionDir;
    expectIdenticalToServer(dir);
    // Every object of every store, plus index.json and events.parquet.
    const expected = STORES.flatMap((s) =>
      [...objectsOf(stand, ID, s.zarr).keys()].map((k) => `${s.zarr}/${k}`),
    );
    expect(dataFiles(dir)).toEqual([...expected, "events.parquet", "index.json"].sort());
    for (const file of dataFiles(dir)) {
      expect(statSync(join(dir, file)).mode & 0o777, file).toBe(0o444);
    }
    expect(tmpLeft(dir)).toEqual([]);
    const manifest = manifestOf(dir);
    expect(manifest).toMatchObject({
      dataset_id: ID,
      status: "complete",
      selection: { level0_only: false, stores: STORES.map((s) => s.zarr) },
    });
    expect(manifest.stores.map((s) => [s.state, s.level0_complete])).toEqual([
      ["complete", true],
      ["complete", true],
      ["complete", true],
    ]);
    const records = recordsOf(dir, STORES[0]?.zarr as string);
    expect(records.objects.map((o) => o.key).sort()).toEqual(
      [...objectsOf(stand, ID, STORES[0]?.zarr as string).keys()].sort(),
    );
    for (const o of records.objects) {
      const bytes = stand.files.get(`${ID}/zarr/${STORES[0]?.zarr}/${o.key}`) as Uint8Array;
      expect(o).toMatchObject({
        size: bytes.length,
        digest: md5(bytes),
        algorithm: "md5-etag",
        etag: md5(bytes),
      });
      expect(o.last_modified).toMatch(/GMT$/);
    }
    expect(report.filesFetched).toBe(expected.length - 3 * 6); // chunks only; zarr.json is not counted
  });

  test("the size report is bound only when the bound settles it", async () => {
    const report = await run();
    expect(report.size).toMatchObject({
      sampled: false,
      fetchBytesEstimate: null,
      headRequests: 0,
    });
    // The maximum is never below what was fetched, plus the metadata.
    expect(report.size?.fetchBytesMax).toBeGreaterThanOrEqual(report.bytesFetched);
    // Exactly one extra request beyond the metadata fetches: the HEAD of events.parquet.
    expect(stand.requests("", "HEAD").map((r) => r.key)).toEqual([`${ID}/zarr/events.parquet`]);
  });

  test("a second run fetches no chunk and trusts what is on disk", async () => {
    await run();
    stand.requestLog.length = 0;
    const again = await run();
    expect(again).toMatchObject({ outcome: "complete", filesFetched: 0, filesSkipped: 15 });
    expect(stand.requests("", "GET").filter((r) => r.key.includes("/c/"))).toEqual([]);
    // zarr.json objects are fetched again, and kept when they are identical.
    expect(stand.requests("", "GET").filter((r) => r.key.endsWith("zarr.json")).length).toBe(18);
    expect(manifestOf(again.versionDir).status).toBe("complete");
  });

  test("filters select recordings; --level0-only drops view/*; --no-data fetches metadata only", async () => {
    const one = await run({ selection: { filters: { subjects: "sub-02" } }, level0Only: true });
    expect(one.outcome).toBe("complete");
    const files = dataFiles(one.versionDir);
    expect(files.filter((f) => f.includes("sub-02")).length).toBeGreaterThan(0);
    expect(files.some((f) => f.includes("sub-01") || f.includes("sub-03"))).toBe(false);
    expect(files.some((f) => f.includes("/view/"))).toBe(false);
    expect(manifestOf(one.versionDir)).toMatchObject({
      status: "complete",
      selection: { filters: { subjects: "sub-02" }, level0_only: true, stores: [STORES[1]?.zarr] },
    });
  });

  test("--no-data fetches index.json, every zarr.json and events.parquet, and is complete", async () => {
    const r = await run({ metadataOnly: true });
    expect(r).toMatchObject({ outcome: "complete", filesFetched: 0 });
    const files = dataFiles(r.versionDir);
    expect(files.some((f) => f.includes("/c/"))).toBe(false);
    expect(files).toContain("events.parquet");
    expect(files.filter((f) => f.endsWith("zarr.json")).length).toBe(18);
    const m = manifestOf(r.versionDir);
    expect(m.status).toBe("complete");
    expect(m.selection.metadata_only).toBe(true);
    expect(m.stores.every((s) => s.state === "complete" && s.level0_complete === undefined)).toBe(
      true,
    );
  });

  test("a store with no view levels downloads", async () => {
    const bare = {
      path: "sub-01/eeg/sub-01_task-view0_eeg.edf",
      zarr: "sub-01/eeg/sub-01_task-view0_eeg.zarr",
    };
    publishDataset(stand, { id: ID, dir: src, stores: [...STORES, bare], events: true });
    const r = await run({ selection: { filters: { tasks: "view0" } } });
    expect(r.outcome).toBe("complete");
    expectIdenticalToServer(r.versionDir);
  });

  test("a selection that matches nothing is refused before anything is written", async () => {
    await expect(run({ selection: { filters: { subjects: "sub-99" } } })).rejects.toThrow(
      /matches the selection/,
    );
    expect(existsSync(join(root, ID))).toBe(false);
  });
});

describe.skipIf(!ready)("a bad transfer never reaches a final path", () => {
  const z = STORES[0]?.zarr as string;
  const key = () => `${ID}/zarr/${z}/${level0Chunk(z)}`;

  for (const [name, fault] of [
    ["a truncated response", { kind: "truncate", afterBytes: 3000 }],
    ["a response shorter than its ETag says", { kind: "short", keepBytes: 3000 }],
    ["a corrupted response", { kind: "corrupt" }],
  ] as const) {
    test(`${name}: the file is not renamed in, the store is failed, the run fails, and a rerun finishes`, async () => {
      stand.fault(key(), fault);
      const r = await run();
      expect(r.outcome).toBe("failed");
      expect(r.hadInfrastructureFailure).toBe(true);
      expect(r.errors.join("\n")).toContain(level0Chunk(z));
      const dir = r.versionDir;
      expect(existsSync(join(dir, z, level0Chunk(z)))).toBe(false);
      expectIdenticalToServer(dir);
      expect(tmpLeft(dir)).toEqual([]);
      const m = manifestOf(dir);
      expect(m.stores.find((s) => s.zarr === z)).toMatchObject({ state: "failed" });
      expect(m.stores.find((s) => s.zarr === z)?.level0_complete).not.toBe(true);
      expect(m.status).toBe("in_progress");
      // The other stores finished.
      expect(m.stores.filter((s) => s.state === "complete")).toHaveLength(2);
      stand.clearFaults();
      const again = await run();
      expect(again.outcome).toBe("complete");
      expectIdenticalToServer(again.versionDir);
    });
  }

  test("5xx are retried and the run still completes", async () => {
    stand.fault(key(), { kind: "status", status: 503, times: 2 });
    expect((await run()).outcome).toBe("complete");
  });
});

describe.skipIf(!ready)("a size change on disk is caught on resume", () => {
  const z = STORES[0]?.zarr as string;

  test("a truncated chunk is fetched again, the flags are cleared first, and the result is identical", async () => {
    const first = await run();
    const path = join(first.versionDir, z, level0Chunk(z));
    chmodSync(path, 0o644);
    truncateSync(path, 100);
    const r = await run();
    expect(r).toMatchObject({ outcome: "complete", filesFetched: 1 });
    expect(
      readFileSync(path).equals(
        Buffer.from(stand.files.get(`${ID}/zarr/${z}/${level0Chunk(z)}`) as Uint8Array),
      ),
    ).toBe(true);
    expect(manifestOf(r.versionDir).stores.map((s) => s.state)).toEqual([
      "complete",
      "complete",
      "complete",
    ]);
  });

  test("a file in the way of an object is reported, not overwritten in place", async () => {
    const first = await run();
    const path = join(first.versionDir, z, level0Chunk(z));
    rmSync(path);
    mkdirSync(path);
    const r = await run();
    expect(r.outcome).toBe("failed");
    expect(r.errors.join(" ")).toContain("in the way");
  });
});

describe.skipIf(!ready)("403 on an expected key", () => {
  const z = STORES[0]?.zarr as string;
  // The key of the chunk, taken before a test removes it from the server.
  let chunkName = "";
  beforeEach(() => {
    chunkName = level0Chunk(z);
  });
  const chunk = () => chunkName;

  test("with index.json unchanged the run fails after the retries, with no file for the key", async () => {
    const served = stand.files.get(`${ID}/zarr/${z}/${chunk()}`) as Uint8Array;
    stand.remove(`${ID}/zarr/${z}/${chunk()}`);
    const r = await run();
    expect(r.outcome).toBe("failed");
    expect(r.errors.join(" ")).toMatch(/HTTP 403 after 3 retries/);
    // 1 try + 3 retries.
    expect(stand.requests(`${ID}/zarr/${z}/${chunk()}`, "GET")).toHaveLength(4);
    expect(existsSync(join(r.versionDir, z, chunk()))).toBe(false);
    stand.put(`${ID}/zarr/${z}/${chunk()}`, served, {
      lastModified: Date.parse("2026-12-10T12:00:00Z"),
    });
  });

  test("with index.json changed meanwhile the store is inconsistent and the run says to run again", async () => {
    // One worker, so the order is fixed: the first chunk of the store is held while the dataset
    // is re-converted (a later chunk's key goes away, a new index is published), then released.
    const [first, second] = chunkKeys(z).filter((k) => k.startsWith("eeg_250hz/0/c/")) as [
      string,
      string,
    ];
    const gate = new Gate();
    stand.fault(`${ID}/zarr/${z}/${first}`, { kind: "hold", afterBytes: 0, gate, times: 1 });
    const pending = run({ jobs: 1 });
    await gate.reached;
    stand.remove(`${ID}/zarr/${z}/${second}`);
    const index = JSON.parse(new TextDecoder().decode(stand.files.get(`${ID}/zarr/index.json`)));
    stand.put(
      `${ID}/zarr/index.json`,
      new TextEncoder().encode(JSON.stringify({ ...index, updated_utc: "2026-12-11T11:00:00Z" })),
      { lastModified: Date.parse("2026-12-11T12:00:00Z") },
    );
    gate.release();
    const r = await pending;
    expect(r.outcome).toBe("partial");
    expect(r.inconsistentStores).toEqual([z]);
    expect(r.notes.join(" ")).toMatch(/run the download again/);
    const m = manifestOf(r.versionDir);
    expect(m.status).toBe("inconsistent");
    expect(m.stores.find((s) => s.zarr === z)).toMatchObject({
      state: "inconsistent",
      level0_complete: false,
    });
    // The other stores were not affected, and nothing partial is on disk.
    expect(m.stores.filter((s) => s.state === "complete")).toHaveLength(2);
    expect(existsSync(join(r.versionDir, z, second))).toBe(false);
    // index.json on disk is the one this run read, not the newer one on the server.
    expectIdenticalToServer(r.versionDir, ID, ["index.json"]);
  });

  test("a chunk modified after its index makes its store inconsistent", async () => {
    const path = `${ID}/zarr/${z}/${chunk()}`;
    stand.put(path, stand.files.get(path) as Uint8Array, {
      lastModified: Date.parse("2026-12-10T12:00:09Z"),
    });
    const r = await run();
    expect(r.outcome).toBe("partial");
    expect(r.inconsistentStores).toEqual([z]);
    expect(existsSync(join(r.versionDir, z, chunk()))).toBe(false);
    expect(manifestOf(r.versionDir).status).toBe("inconsistent");
    // Its zarr.json objects are exempt: they were fetched.
    expect(existsSync(join(r.versionDir, z, "zarr.json"))).toBe(true);
  });
});

describe.skipIf(!ready)("what the index says is missing", () => {
  test("a recording under failures gives partial with exit 0 semantics, and the rest is complete", async () => {
    publishDataset(stand, {
      id: ID,
      dir: src,
      stores: STORES,
      events: true,
      failures: [
        {
          path: "sub-09/eeg/sub-09_task-a_eeg.edf",
          code: "unreadable",
          reason: "unsupported format",
        },
      ],
      pending: [
        {
          path: "sub-08/eeg/sub-08_task-a_eeg.edf",
          zarr: "sub-08/eeg/sub-08_task-a_eeg.zarr",
          reason: "not_attempted",
          attempts: 0,
        },
      ],
    });
    const r = await run();
    expect(r.outcome).toBe("partial");
    expect(r.missingRecordings.map((m) => m.source).sort()).toEqual(["failures", "pending"]);
    expect(r.hadInfrastructureFailure).toBe(false);
    expect(manifestOf(r.versionDir).status).toBe("partial");
    expectIdenticalToServer(r.versionDir);
  });

  test("a failure outside the selection does not make the run partial", async () => {
    publishDataset(stand, {
      id: ID,
      dir: src,
      stores: STORES,
      events: true,
      failures: [{ path: "sub-09/eeg/sub-09_task-a_eeg.edf", code: "unreadable", reason: "x" }],
    });
    const r = await run({ selection: { filters: { subjects: "sub-01" } } });
    expect(r.outcome).toBe("complete");
  });
});

/** Republish the dataset with `chunk_digests` in every sharded array's zarr.json. */
function publishWithDigests(
  wrong?: { zarr: string; key: string },
  omit?: { zarr: string; key: string },
) {
  for (const s of STORES) {
    for (const [rel, bytes] of objectsOf(stand, ID, s.zarr)) {
      if (!rel.endsWith("zarr.json")) continue;
      const doc = JSON.parse(new TextDecoder().decode(bytes));
      if (doc.node_type !== "array") continue;
      const arrayDir = rel.slice(0, -"zarr.json".length);
      const digests: Record<string, string> = {};
      for (const [k, b] of objectsOf(stand, ID, s.zarr)) {
        if (!k.startsWith(`${arrayDir}c/`)) continue;
        const relKey = k.slice(arrayDir.length);
        if (omit && omit.zarr === s.zarr && omit.key === k) continue;
        digests[relKey] =
          wrong && wrong.zarr === s.zarr && wrong.key === k ? "0".repeat(32) : md5(b);
      }
      doc.attributes = { ...doc.attributes, [CHUNK_DIGESTS_ATTRIBUTE]: digests };
      stand.put(`${ID}/zarr/${s.zarr}/${rel}`, new TextEncoder().encode(JSON.stringify(doc)), {
        lastModified: Date.parse("2026-12-10T12:00:00Z"),
      });
    }
  }
}

describe.skipIf(!ready)("producer digests", () => {
  test("an array that carries them is checked with md5-producer, and no HEAD is sent for a chunk", async () => {
    publishWithDigests();
    const r = await run();
    expect(r.outcome).toBe("complete");
    const records = recordsOf(r.versionDir, STORES[0]?.zarr as string).objects.filter((o) =>
      o.key.includes("/c/"),
    );
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((o) => o.algorithm === "md5-producer")).toBe(true);
    expect(stand.requests("", "HEAD").filter((h) => h.key.includes("/c/"))).toEqual([]);
  });

  test("a wrong digest is rejected: the store is inconsistent and the chunk is not kept", async () => {
    const z = STORES[0]?.zarr as string;
    publishWithDigests({ zarr: z, key: level0Chunk(z) });
    const r = await run();
    expect(r.outcome).toBe("partial");
    expect(r.inconsistentStores).toEqual([z]);
    expect(existsSync(join(r.versionDir, z, level0Chunk(z)))).toBe(false);
    expectIdenticalToServer(r.versionDir);
  });

  test("a key the array's digests do not name is never requested", async () => {
    const z = STORES[0]?.zarr as string;
    const skipped = chunkKeys(z).find((k) => k.startsWith("eeg_250hz/0/c/0/1")) as string;
    publishWithDigests(undefined, { zarr: z, key: skipped });
    const r = await run();
    expect(r.outcome).toBe("complete");
    expect(stand.requests(`${ID}/zarr/${z}/${skipped}`)).toEqual([]);
    expect(existsSync(join(r.versionDir, z, skipped))).toBe(false);
  });
});

describe.skipIf(!ready)("the ETag", () => {
  test("a multipart-style ETag falls back to the size check and records size", async () => {
    const z = STORES[0]?.zarr as string;
    const path = `${ID}/zarr/${z}/${level0Chunk(z)}`;
    const bytes = stand.files.get(path) as Uint8Array;
    stand.put(path, bytes, {
      etag: `"${md5(bytes)}-4"`,
      lastModified: Date.parse("2026-12-10T12:00:00Z"),
    });
    const r = await run();
    expect(r.outcome).toBe("complete");
    const rec = recordsOf(r.versionDir, z).objects.find((o) => o.key === level0Chunk(z));
    expect(rec).toMatchObject({ algorithm: "size", etag: `${md5(bytes)}-4`, digest: md5(bytes) });
  });

  test("--no-verify records size for every object", async () => {
    const r = await run({ verify: false });
    expect(r.outcome).toBe("complete");
    const algorithms = new Set(
      recordsOf(r.versionDir, STORES[0]?.zarr as string).objects.map((o) => o.algorithm),
    );
    expect([...algorithms]).toEqual(["size"]);
  });
});

describe.skipIf(!ready)("names a disk may not accept", () => {
  test("a case-colliding store and, on Windows, a path over 259 characters are refused; the rest downloads", async () => {
    const colliding = {
      path: "SUB-01/eeg/SUB-01_task-a_eeg.edf",
      zarr: "SUB-01/eeg/SUB-01_task-a_eeg.zarr",
    };
    const long = {
      path: "x/y/z/long.edf",
      zarr: `${"d".repeat(70)}/${"e".repeat(70)}/${"f".repeat(70)}/long.zarr`,
    };
    publishDataset(stand, { id: ID, dir: src, stores: [...STORES, colliding, long], events: true });
    const r = await run({ platform: "win32" });
    expect(r.outcome).toBe("partial");
    expect(r.errors.some((e) => e.includes("differs only in case"))).toBe(true);
    expect(r.errors.some((e) => e.includes("longer than 259"))).toBe(true);
    expect(existsSync(join(r.versionDir, colliding.zarr))).toBe(false);
    expect(existsSync(join(r.versionDir, long.zarr))).toBe(false);
    expect(manifestOf(r.versionDir).stores.filter((s) => s.state === "complete")).toHaveLength(3);
    expectIdenticalToServer(r.versionDir);
  });

  test("with win32 injected the whole run, including replacement of read-only files, succeeds", async () => {
    const first = await run({ platform: "win32" });
    expect(first.outcome).toBe("complete");
    const z = STORES[0]?.zarr as string;
    const path = join(first.versionDir, z, level0Chunk(z));
    chmodSync(path, 0o644);
    truncateSync(path, 10);
    chmodSync(path, 0o444);
    const again = await run({ platform: "win32" });
    expect(again).toMatchObject({ outcome: "complete", filesFetched: 1 });
    expectIdenticalToServer(again.versionDir);
  });
});

describe.skipIf(!ready)("files are immutable once verified", () => {
  const z = STORES[0]?.zarr as string;

  test("every final file is read-only, and opening one for writing fails", async () => {
    const r = await run();
    for (const file of dataFiles(r.versionDir)) {
      await expect(open(join(r.versionDir, file), "w"), file).rejects.toMatchObject({
        code: "EACCES",
      });
    }
    for (const file of filesBelow(join(r.versionDir, ".nemar")).filter(
      (f) => !f.startsWith("tmp/"),
    )) {
      expect(statSync(join(r.versionDir, ".nemar", file)).mode & 0o222, file).toBe(0);
    }
  });

  test("a replacement is a new inode: a second hard link keeps the old bytes", async () => {
    const first = await run();
    const path = join(first.versionDir, z, level0Chunk(z));
    const sibling = join(root, "other-version-of-the-chunk");
    linkSync(path, sibling);
    const oldInode = statSync(path).ino;
    // A tool misbehaves: it makes the shared file writable and damages it in place.
    chmodSync(path, 0o644);
    writeFileSync(path, "damaged in place");
    const damaged = readFileSync(sibling);
    const r = await run();
    expect(r).toMatchObject({ outcome: "complete", filesFetched: 1 });
    expect(statSync(path).ino).not.toBe(oldInode);
    expect(statSync(path).mode & 0o777).toBe(0o444);
    expectIdenticalToServer(r.versionDir);
    // The other name for the old inode was not touched by the repair.
    expect(statSync(sibling).ino).toBe(oldInode);
    expect(readFileSync(sibling).equals(damaged)).toBe(true);
  });
});

describe.skipIf(!ready)("one downloader per dataset per data root", () => {
  test("a second download of the same dataset into the same root is refused at once", async () => {
    const gate = new Gate();
    const z = STORES[1]?.zarr as string;
    stand.fault(`${ID}/zarr/${z}/${level0Chunk(z)}`, {
      kind: "hold",
      afterBytes: 0,
      gate,
      times: 1,
    });
    const first = run();
    await gate.reached;
    const started = Date.now();
    const second = await run().catch((e) => e);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(second).toBeInstanceOf(ZarrLockError);
    expect((second as ZarrLockError).kind).toBe("held");
    expect((second as Error).message).toContain(`pid ${process.pid}`);
    gate.release();
    expect((await first).outcome).toBe("complete");
    // Released: a third run takes the lock.
    expect((await run()).outcome).toBe("complete");
  });

  test("a different dataset in the same root, and the same dataset in another root, run in parallel", async () => {
    publishDataset(stand, { id: "nm000002", dir: src, stores: STORES, events: true });
    const other = mkdtempSync(join(tmpdir(), "zarr-run-root2-"));
    try {
      const gate = new Gate();
      const z = STORES[1]?.zarr as string;
      stand.fault(`${ID}/zarr/${z}/${level0Chunk(z)}`, {
        kind: "hold",
        afterBytes: 0,
        gate,
        times: 1,
      });
      const first = run();
      await gate.reached;
      const [b, c] = await Promise.all([run({ datasetId: "nm000002" }), run({ root: other })]);
      expect([b.outcome, c.outcome]).toEqual(["complete", "complete"]);
      gate.release();
      expect((await first).outcome).toBe("complete");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!ready)("a size decision before anything is fetched", () => {
  test("declining leaves a valid metadata-only download and no chunk", async () => {
    let seen: unknown = null;
    const r = await run({
      beforeDownload: (report) => {
        seen = report;
        return false;
      },
    });
    expect(r.outcome).toBe("declined");
    expect(seen).toMatchObject({ fetchBytesMax: expect.any(Number) });
    const files = dataFiles(r.versionDir);
    expect(files.some((f) => f.includes("/c/"))).toBe(false);
    expect(files.filter((f) => f.endsWith("zarr.json")).length).toBe(18);
    expect(manifestOf(r.versionDir).status).toBe("in_progress");
    // The same run, accepted, finishes from there.
    const go = await run();
    expect(go.outcome).toBe("complete");
    expectIdenticalToServer(go.versionDir);
  });
});
