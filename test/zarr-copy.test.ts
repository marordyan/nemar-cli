/**
 * The downloaded copy as a source (epic #20, phase 4.1, ADR 0196 decision 7): which version is
 * read, what its manifest covers, the re-check after a read, and the file-backed fetcher. Every
 * copy is made by the real downloader from a real S3 stand-in; where a state the downloader
 * cannot be driven into is needed, the manifest it wrote is rewritten.
 */

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type DownloadManifest, zarrVersionId } from "../shared/contract/zarr-download";
import type { ZarrIndex } from "../shared/contract/zarr-index";
import type { CacheKey, Fetcher, JsonCache } from "../shared/zarr/interfaces";
import { readLevel0Window } from "../shared/zarr/read";
import { chooseCopy } from "../src/lib/zarr-copy/choose";
import { covers, hasEvents, recheck } from "../src/lib/zarr-copy/coverage";
import { createCopyFetcher } from "../src/lib/zarr-copy/fetcher";
import { createPublicFetcher } from "../src/lib/zarr-engine/http";
import { Gate } from "./helpers/s3-standin";
import {
  ID,
  STORES,
  createHarness,
  onlyVersionDir,
  ready,
  spec,
  store,
} from "./helpers/zarr-download-harness";
import { V1_UPDATED, V2_UPDATED, reconvert } from "./helpers/zarr-versions";

/** A group of constant channels: the converter stores none of its shards. */
const CONSTANT = store("sub-04");
/** Signal that compresses, as recorded signal does: the harness's noise is stored uncompressed,
 *  which the read core does not decode. */
const SMOOTH = store("sub-05");
const h = createHarness({
  extra: [
    spec(CONSTANT.zarr, 4, { constant_group: true }),
    spec(SMOOTH.zarr, 5, { kind: "smooth" }),
  ],
  published: [...STORES, CONSTANT, SMOOTH],
});

const Z1 = (STORES[0] as (typeof STORES)[number]).zarr;

const liveIndex = (): ZarrIndex =>
  JSON.parse(
    new TextDecoder().decode(h.stand.files.get(`${ID}/zarr/index.json`) as Uint8Array),
  ) as ZarrIndex;
const choose = (live: ZarrIndex | "offline", warn?: (m: string) => void) =>
  chooseCopy({ root: h.root, rootSource: "env", datasetId: ID, live, warn });
const versionDir = (version: string): string => join(h.root, ID, "zarr", version);
const v1 = () => zarrVersionId({ updated_utc: V1_UPDATED, source_commit: liveCommit });
let liveCommit = "";

/** Download what is live now; returns its version id. */
async function download(over: Parameters<typeof h.run>[0] = {}): Promise<string> {
  liveCommit ||= liveIndex().source_commit;
  const report = await h.run(over);
  return report.versionId;
}

/** Rewrite a manifest the downloader wrote (its files are read-only, so by rename). */
function editManifest(
  dir: string,
  edit: (doc: DownloadManifest & { format_version: number }) => void,
): void {
  const path = join(dir, ".nemar/manifest.json");
  const doc = JSON.parse(readFileSync(path, "utf8"));
  edit(doc);
  writeFileSync(`${path}.new`, JSON.stringify(doc));
  renameSync(`${path}.new`, path);
}

/** Write over a read-only downloaded file. */
function overwrite(path: string, bytes: string): void {
  chmodSync(path, 0o644);
  writeFileSync(path, bytes);
}

const usableVersion = (choice: ReturnType<typeof choose>): string => {
  expect(choice.kind).toBe("usable");
  return choice.kind === "usable" ? choice.versionId : "";
};

describe.skipIf(!ready)("chooseCopy", () => {
  test("no dataset folder, or a dataset folder without versions, is none", () => {
    expect(choose(liveIndex())).toEqual({ kind: "none" });
    expect(choose("offline")).toEqual({ kind: "none" });
    mkdirSync(join(h.root, ID, "zarr"), { recursive: true });
    expect(choose(liveIndex())).toEqual({ kind: "none" });
    expect(choose("offline")).toEqual({ kind: "none" });
  });

  test("the folder of the live version is used, with the live index", async () => {
    const version = await download();
    const live = liveIndex();
    const choice = choose(live);
    expect(choice).toMatchObject({
      kind: "usable",
      versionId: version,
      versionDir: versionDir(version),
      root: h.root,
      rootSource: "env",
      offline: false,
    });
    if (choice.kind !== "usable") return;
    expect(choice.index).toBe(live);
    expect(choice.manifest.version_id).toBe(version);
  });

  test("only an older version is stale, naming both, and nothing is read from it", async () => {
    const old = await download();
    reconvert(h.stand, h.src, { changed: [Z1] });
    const live = liveIndex();
    expect(choose(live)).toEqual({
      kind: "stale",
      localVersions: [old],
      liveVersion: zarrVersionId(live),
    });
  });

  test("offline serves the newest usable version with its own index.json", async () => {
    const old = await download();
    reconvert(h.stand, h.src, { changed: [Z1] });
    const fresh = await download({ mode: "update" });
    const choice = choose("offline");
    expect(usableVersion(choice)).toBe(fresh);
    if (choice.kind !== "usable") return;
    expect(choice.offline).toBe(true);
    expect(choice.index.updated_utc).toBe(V2_UPDATED);
    expect(choice.index.data_base).toBe(`${h.stand.url}/${ID}/zarr/`);

    // A newest folder whose own index.json cannot be used is passed over, with a warning.
    const warnings: string[] = [];
    overwrite(join(versionDir(fresh), "index.json"), "{");
    expect(usableVersion(choose("offline", (m) => warnings.push(m)))).toBe(old);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(versionDir(fresh));
  });

  test("a superseded_by folder written by the downloader is skipped", async () => {
    // A version left incomplete by a failing view chunk, then re-converted and updated.
    h.stand.fault(`${ID}/zarr/${Z1}/${h.viewChunk(Z1)}`, { kind: "status", status: 503 });
    const old = await download();
    const oldIndex = liveIndex();
    h.stand.clearFaults();
    reconvert(h.stand, h.src, { changed: [Z1] });
    const fresh = await download({ mode: "update" });
    expect(h.manifestOf(versionDir(old)).superseded_by).toBe(fresh);

    // Even as the "live" version it is not read, and it is not offered as a stale one.
    expect(choose(oldIndex)).toEqual({
      kind: "stale",
      localVersions: [fresh],
      liveVersion: old,
    });
    rmSync(versionDir(fresh), { recursive: true, force: true });
    expect(choose(oldIndex)).toEqual({ kind: "none" });
    expect(choose("offline")).toEqual({ kind: "none" });
  });

  test("offline skips a newest folder marked superseded_by", async () => {
    const old = await download();
    reconvert(h.stand, h.src, { changed: [Z1] });
    const fresh = await download({ mode: "update" });
    editManifest(versionDir(fresh), (m) => {
      m.superseded_by = fresh;
    });
    expect(usableVersion(choose("offline"))).toBe(old);
    expect(choose(liveIndex())).toEqual({
      kind: "stale",
      localVersions: [old],
      liveVersion: fresh,
    });
  });

  test("a manifest of a newer format is skipped with one warning naming the folder", async () => {
    const version = await download();
    expect(version).toBe(v1());
    editManifest(versionDir(version), (m) => {
      m.format_version = 2;
    });
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    expect(choose(liveIndex(), warn)).toEqual({ kind: "none" });
    expect(choose("offline", warn)).toEqual({ kind: "none" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(versionDir(version));
    expect(warnings[0]).toContain("upgrade nemar");
  });

  test("a folder with a missing or unreadable manifest is not usable", async () => {
    const version = await download();
    const path = join(versionDir(version), ".nemar/manifest.json");
    overwrite(path, "not json");
    expect(choose(liveIndex())).toEqual({ kind: "none" });
    rmSync(path, { force: true });
    expect(choose("offline")).toEqual({ kind: "none" });
  });
});

describe.skipIf(!ready)("chooseCopy on a copy it cannot use", () => {
  const locked = process.getuid?.() !== 0;
  const collect = () => {
    const warnings: string[] = [];
    return { warnings, warn: (m: string) => warnings.push(m) };
  };

  test("a zarr that is a file is none, with one warning naming it", () => {
    mkdirSync(join(h.root, ID));
    writeFileSync(join(h.root, ID, "zarr"), "not a folder");
    const { warnings, warn } = collect();
    expect(choose("offline", warn)).toEqual({ kind: "none" });
    expect(choose(liveIndex(), warn)).toEqual({ kind: "none" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(join(h.root, ID, "zarr"));
    expect(warnings[0]).toContain("cannot be listed");
  });

  test.skipIf(!locked)("a zarr that cannot be listed is none, with a warning", async () => {
    await download();
    const zarrDir = join(h.root, ID, "zarr");
    chmodSync(zarrDir, 0o000);
    try {
      const { warnings, warn } = collect();
      expect(choose("offline", warn)).toEqual({ kind: "none" });
      expect(choose(liveIndex(), warn)).toEqual({ kind: "none" });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("EACCES");
    } finally {
      chmodSync(zarrDir, 0o755);
    }
  });

  test("a corrupt manifest is skipped with one warning naming the folder", async () => {
    const version = await download();
    overwrite(join(versionDir(version), ".nemar/manifest.json"), "{");
    const { warnings, warn } = collect();
    expect(choose(liveIndex(), warn)).toEqual({ kind: "none" });
    expect(choose("offline", warn)).toEqual({ kind: "none" });
    expect(warnings).toEqual([
      `Not reading the downloaded copy in ${versionDir(version)}: its manifest cannot be read`,
    ]);
  });

  test("offline refuses a copy index of another dataset or with a refused base", async () => {
    const version = await download();
    const path = join(versionDir(version), "index.json");
    const index = JSON.parse(readFileSync(path, "utf8"));
    for (const over of [
      { dataset_id: "nm000002" },
      { data_base: "http://example.org/nm000001/zarr/" },
      { contract_base: "ftp://127.0.0.1/nm000001/zarr/" },
    ]) {
      overwrite(path, JSON.stringify({ ...index, ...over }));
      expect(
        choose("offline", () => {}),
        JSON.stringify(over),
      ).toEqual({ kind: "none" });
    }
    overwrite(path, JSON.stringify(index));
    expect(usableVersion(choose("offline"))).toBe(version);
  });
});

describe.skipIf(!ready)("covers, hasEvents and recheck", () => {
  const manifestNow = () => h.manifestOf(onlyVersionDir(h.root));

  test("a whole download covers level 0 and views of every store it holds", async () => {
    await download();
    const manifest = manifestNow();
    for (const s of [...STORES, CONSTANT]) {
      expect(covers(manifest, s.zarr, "level0")).toBe(true);
      expect(covers(manifest, s.zarr, "views")).toBe(true);
    }
    expect(covers(manifest, "sub-99/eeg/absent.zarr", "level0")).toBe(false);
    expect(covers(manifest, "sub-99/eeg/absent.zarr", "views")).toBe(false);
    expect(hasEvents(onlyVersionDir(h.root))).toBe(true);
    rmSync(join(onlyVersionDir(h.root), "events.parquet"), { force: true });
    expect(hasEvents(onlyVersionDir(h.root))).toBe(false);
  });

  test("a --level0-only copy covers level 0 and not views, though its stores are complete", async () => {
    await download({ level0Only: true });
    const manifest = manifestNow();
    expect(manifest.stores.find((s) => s.zarr === Z1)?.state).toBe("complete");
    expect(covers(manifest, Z1, "level0")).toBe(true);
    expect(covers(manifest, Z1, "views")).toBe(false);
  });

  test("a --no-data copy covers nothing but still has events", async () => {
    await download({ metadataOnly: true });
    const manifest = manifestNow();
    expect(manifest.stores.find((s) => s.zarr === Z1)?.state).toBe("complete");
    expect(covers(manifest, Z1, "level0")).toBe(false);
    expect(covers(manifest, Z1, "views")).toBe(false);
    expect(hasEvents(onlyVersionDir(h.root))).toBe(true);
  });

  test("during a download, level0_complete without complete covers level 0 and not views", async () => {
    const gate = new Gate();
    h.stand.fault(`${ID}/zarr/${Z1}/${h.viewChunk(Z1)}`, { kind: "hold", afterBytes: 0, gate });
    const running = h.run({ jobs: 1 });
    await gate.reached;
    const manifest = manifestNow();
    expect(manifest.stores.find((s) => s.zarr === Z1)?.state).toBe("in_progress");
    expect(covers(manifest, Z1, "level0")).toBe(true);
    expect(covers(manifest, Z1, "views")).toBe(false);
    gate.release();
    await running;
  });

  test("a failed store covers nothing, though its level 0 is in place", async () => {
    h.stand.fault(`${ID}/zarr/${Z1}/${h.viewChunk(Z1)}`, { kind: "status", status: 503 });
    await download();
    const manifest = manifestNow();
    expect(manifest.stores.find((s) => s.zarr === Z1)).toMatchObject({
      state: "failed",
      level0_complete: true,
    });
    expect(covers(manifest, Z1, "level0")).toBe(false);
    expect(covers(manifest, Z1, "views")).toBe(false);
  });

  test("an inconsistent store covers nothing", async () => {
    await download();
    editManifest(onlyVersionDir(h.root), (m) => {
      for (const s of m.stores) s.state = "inconsistent";
    });
    expect(covers(manifestNow(), Z1, "level0")).toBe(false);
    expect(covers(manifestNow(), Z1, "views")).toBe(false);
  });

  test("a flag cleared between the read and the re-check is reported", async () => {
    const version = await download();
    const dir = versionDir(version);
    const index = liveIndex();
    const zarr = SMOOTH.zarr;
    const read = await readFrom(createCopyFetcher({ versionDir: dir, index }), index, zarr);
    expect(read.ok).toBe(true);
    expect(recheck(dir, zarr, "level0")).toBe(true);
    expect(recheck(dir, zarr, "views")).toBe(true);

    // A repair starts: the downloader clears the flags before it replaces anything.
    editManifest(dir, (m) => {
      for (const s of m.stores) {
        if (s.zarr === zarr) Object.assign(s, { state: "in_progress", level0_complete: false });
      }
    });
    expect(recheck(dir, zarr, "level0")).toBe(false);
    expect(recheck(dir, zarr, "views")).toBe(false);
    rmSync(join(dir, ".nemar/manifest.json"), { force: true });
    expect(recheck(dir, zarr, "level0")).toBe(false);
  });
});

function memoryCache(): JsonCache {
  const entries = new Map<string, unknown>();
  const name = (k: CacheKey) => JSON.stringify(k);
  return {
    get: async (k) => entries.get(name(k)),
    put: (k, v) => {
      entries.set(name(k), v);
    },
  };
}

/** Level 0 of a harness store (4 channels, 7000 samples, chunk 500, shard 3000). */
function readFrom(fetcher: Fetcher, index: ZarrIndex, zarr: string) {
  return readLevel0Window({
    fetcher,
    cache: memoryCache(),
    key: { datasetId: ID, sourceCommit: index.source_commit, convertedAt: null },
    dataBase: index.data_base,
    zarr,
    groupName: "eeg_250hz",
    shardSamples: 3000,
    chunkSamples: 500,
    nInner: 6,
    nChannelsInStore: 4,
    nSamplesTotal: 7000,
    startSample: 0,
    endSampleExclusive: 7000,
  });
}

describe.skipIf(!ready)("the file-backed fetcher", () => {
  const setUp = async () => {
    const version = await download();
    const dir = versionDir(version);
    const index = liveIndex();
    return { dir, index, fetcher: createCopyFetcher({ versionDir: dir, index }) };
  };
  const chunkKey = () => `${Z1}/${h.level0Chunk(Z1)}`;

  test("a whole absent shard fails the same way as through the stand-in", async () => {
    const { dir, index, fetcher } = await setUp();
    expect(h.stand.files.has(`${ID}/zarr/${CONSTANT.zarr}/eeg_250hz/0/c/0/0`)).toBe(false);
    expect(covers(h.manifestOf(dir), CONSTANT.zarr, "level0")).toBe(true);
    const remote = await readFrom(createPublicFetcher(), index, CONSTANT.zarr);
    const local = await readFrom(fetcher, index, CONSTANT.zarr);
    expect(remote).toMatchObject({ ok: false, stage: "footer", cause: "fetch" });
    expect(local).toEqual(remote);
    if (!local.ok) expect(local.detail).toContain("HTTP 403");
  });

  test("full, closed, open and suffix ranges and HEAD answer as S3 does", async () => {
    const { index, fetcher } = await setUp();
    const url = `${index.data_base}${chunkKey()}`;
    const size = (h.stand.files.get(`${ID}/zarr/${chunkKey()}`) as Uint8Array).length;
    const ranges = [
      undefined,
      "bytes=0-0",
      "bytes=10-99",
      `bytes=${size - 5}-${size + 100}`,
      "bytes=100-",
      "bytes=-100",
      `bytes=-${size + 100}`,
      `bytes=${size}-`,
    ];
    for (const range of ranges) {
      const init = range === undefined ? undefined : { headers: { Range: range } };
      const local = await fetcher(url, init);
      const remote = await fetch(url, init);
      const what = range ?? "whole";
      expect(local.status, what).toBe(remote.status);
      expect(local.headers.get("content-range"), what).toBe(remote.headers.get("content-range"));
      const body = Buffer.from(await local.arrayBuffer());
      expect(body.equals(Buffer.from(await remote.arrayBuffer())), what).toBe(true);
      if (local.status !== 416) {
        expect(local.headers.get("content-length"), what).toBe(String(body.length));
      }
    }
    const head = await fetcher(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(size));
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  test("a missing key answers 403, GET, range and HEAD alike", async () => {
    const { dir, index, fetcher } = await setUp();
    const missing = `${index.data_base}${Z1}/eeg_250hz/0/c/0/99`;
    expect((await fetcher(missing)).status).toBe(403);
    expect((await fetcher(missing, { headers: { Range: "bytes=-4" } })).status).toBe(403);
    expect((await fetcher(missing, { method: "HEAD" })).status).toBe(403);
    // A folder is not an object, and neither is a key below a file.
    expect((await fetcher(`${index.data_base}${Z1}`)).status).toBe(403);
    expect((await fetcher(`${index.data_base}${chunkKey()}/x`)).status).toBe(403);
    rmSync(join(dir, "events.parquet"), { force: true });
    expect((await fetcher(index.events_parquet as string)).status).toBe(403);
    const gone = createCopyFetcher({ versionDir: `${dir}-gone`, index });
    expect((await gone(`${index.data_base}${chunkKey()}`)).status).toBe(403);
  });

  test("a key given as a URL or a Request is served as a string is", async () => {
    const { index, fetcher } = await setUp();
    const url = `${index.data_base}${chunkKey()}`;
    const want = Buffer.from(await (await fetcher(url)).arrayBuffer());
    expect(want.length).toBeGreaterThan(0);
    for (const input of [new URL(url), new Request(url)]) {
      const response = await fetcher(input);
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer()).equals(want)).toBe(true);
    }
    const ranged = await fetcher(new Request(url, { headers: { Range: "bytes=-4" } }));
    expect(ranged.status).toBe(206);
    expect(Buffer.from(await ranged.arrayBuffer()).equals(want.subarray(-4))).toBe(true);
  });

  test("a URL outside the version, `..` and other methods are refused", async () => {
    const { index, fetcher } = await setUp();
    h.stand.requestLog.length = 0;
    const outside = [
      `${h.stand.url}/nm000002/zarr/index.json`,
      `${h.stand.url}/${ID}/zarr-other/index.json`,
      "https://example.org/x",
      `${index.events_parquet}?x=1.parquet`.replace(`${ID}/zarr/`, `${ID}/`),
    ];
    for (const url of outside) {
      await expect(fetcher(url)).rejects.toThrow("not part of the downloaded copy");
    }
    for (const key of ["../index.json", `${Z1}/../../index.json`, "/index.json", "a//b"]) {
      await expect(fetcher(`${index.data_base}${key}`)).rejects.toThrow("unsafe");
    }
    // A URL object has had its dot segments removed, which takes it outside the base.
    await expect(fetcher(new URL(`${index.data_base}%2e%2e/secret`))).rejects.toThrow(
      "not part of the downloaded copy",
    );
    await expect(fetcher(`${index.data_base}${chunkKey()}`, { method: "PUT" })).rejects.toThrow(
      "GET and HEAD only",
    );
    expect(h.stand.requestLog).toHaveLength(0);
  });

  test("a symbolic link is never followed", async () => {
    const { dir, index, fetcher } = await setUp();
    const secret = join(h.root, "secret");
    mkdirSync(secret);
    writeFileSync(join(secret, "key"), "outside the version folder");
    // A link to a file outside, a link to a folder outside, and a link that stays inside.
    symlinkSync(join(secret, "key"), join(dir, "file-link"));
    symlinkSync(secret, join(dir, "dir-link"));
    symlinkSync(join(dir, "index.json"), join(dir, "inside-link"));
    for (const key of ["file-link", "dir-link/key", "dir-link/nothing", "inside-link"]) {
      await expect(fetcher(`${index.data_base}${key}`)).rejects.toThrow("symbolic link");
    }
    rmSync(join(dir, "events.parquet"), { force: true });
    symlinkSync(join(secret, "key"), join(dir, "events.parquet"));
    await expect(fetcher(index.events_parquet as string)).rejects.toThrow("symbolic link");
    expect(hasEvents(dir)).toBe(false);
  });
});
