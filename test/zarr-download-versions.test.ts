/**
 * Gate G3c, versions (epic #20, phase 3.3): `runZarrDownload` with a newer `index.json` on the
 * real S3 stand-in: stores reused by hard link after a check, `--update` and the selection it
 * keeps, the cases where resuming is impossible, and a version that can never be completed.
 * The stand-in is re-converted the way the converter does it (`reconvert` in the helpers).
 *
 * Needs `uv` (zarr-python 3); skipped without it, and FAILS where NEMAR_REQUIRE_SCRUB_TOOLS=1.
 */

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHUNK_DIGESTS_ATTRIBUTE } from "../shared/contract/zarr-download";
import { ZarrSelectionError } from "../src/lib/zarr-download/plan";
import { ZarrDownloadError } from "../src/lib/zarr-download/run";
import { Gate } from "./helpers/s3-standin";
import { md5, objectsOf, publishDataset } from "./helpers/zarr-dataset-standin";
import { ID, STORES, createHarness, ready } from "./helpers/zarr-download-harness";
import { inodeOf, reconvert, snapshot } from "./helpers/zarr-versions";

const h = createHarness();
const [S1, S2, S3] = STORES as [(typeof STORES)[0], (typeof STORES)[0], (typeof STORES)[0]];
const chunkFiles = (dir: string, zarr: string) =>
  readdirSync(join(dir, zarr), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && `${e.parentPath}/${e.name}`.includes("/c/"))
    .map((e) => join(e.parentPath, e.name));
const chunkGets = (zarr: string) =>
  h.stand.requests(`${ID}/zarr/${zarr}/`, "GET").filter((r) => r.key.includes("/c/"));
const chunkHeads = () => h.stand.requests("", "HEAD").filter((r) => r.key.includes("/c/"));

/** A version V on disk that is not complete: the chunks of sub-03 are refused by the server. */
async function partialV1() {
  for (const k of h.chunkKeys(S3.zarr)) {
    h.stand.fault(`${ID}/zarr/${S3.zarr}/${k}`, { kind: "status", status: 503 });
  }
  const v1 = await h.run();
  h.stand.clearFaults();
  expect(h.manifestOf(v1.versionDir).status).toBe("in_progress");
  return v1;
}

/** Put chunk digests into every array's `zarr.json` of `zarrs`, from what the server holds now. */
function addDigests(zarrs: string[]) {
  for (const z of zarrs) {
    for (const [rel, bytes] of objectsOf(h.stand, ID, z)) {
      if (!rel.endsWith("zarr.json")) continue;
      const doc = JSON.parse(new TextDecoder().decode(bytes));
      if (doc.node_type !== "array") continue;
      const arrayDir = rel.slice(0, -"zarr.json".length);
      const digests: Record<string, string> = {};
      for (const [k, b] of objectsOf(h.stand, ID, z)) {
        if (k.startsWith(`${arrayDir}c/`)) digests[k.slice(arrayDir.length)] = md5(b);
      }
      doc.attributes = { ...doc.attributes, [CHUNK_DIGESTS_ATTRIBUTE]: digests };
      h.stand.put(`${ID}/zarr/${z}/${rel}`, new TextEncoder().encode(JSON.stringify(doc)), {
        lastModified: Date.parse("2026-12-10T12:00:00Z"),
      });
    }
  }
}

describe.skipIf(!ready)("a new version", () => {
  test("hard-links unchanged stores (same inode), fetches changed ones, and fetches zarr.json again", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    h.stand.requestLog.length = 0;
    const w = await h.run({ mode: "update" });
    expect(w).toMatchObject({ outcome: "complete", status: "complete", mode: "update" });
    expect(w.versionId).not.toBe(v1.versionId);
    expect(w.previousVersion).toBe(v1.versionId);
    h.expectIdenticalToServer(w.versionDir);
    for (const z of [S1.zarr, S3.zarr]) {
      const files = chunkFiles(w.versionDir, z);
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) {
        expect(inodeOf(f), f).toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
        expect(statSync(f).nlink).toBeGreaterThan(1);
      }
      expect(chunkGets(z)).toEqual([]);
    }
    for (const f of chunkFiles(w.versionDir, S2.zarr)) {
      expect(inodeOf(f)).not.toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
    }
    expect(chunkGets(S2.zarr).length).toBeGreaterThan(0);
    // Every zarr.json is fetched again, even for the reused stores.
    for (const s of STORES) {
      expect(
        h.stand.requests(`${ID}/zarr/${s.zarr}/`, "GET").filter((r) => r.key.endsWith("zarr.json"))
          .length,
        s.zarr,
      ).toBe(10);
    }
    expect(w.reuse).toMatchObject({
      fromVersion: v1.versionId,
      storesChecked: 2,
      storesReused: 2,
      storesRejected: [],
      copiesRejected: 0,
      linkFailure: null,
    });
    expect(w.reuse.filesLinked).toBe(chunkFiles(w.versionDir, S1.zarr).length * 2);
    expect(w.reuse.filesCopied).toBe(0);
    // Without digests, 3 chunks per STORE are HEADed (ADR 0185 decision 6), nothing more.
    expect(chunkHeads().length).toBe(2 * 3);
    expect(w.reuse.headRequests).toBe(2 * 3);
    for (const z of [S1.zarr, S3.zarr]) {
      expect(chunkHeads().filter((r) => r.key.includes(`/${z}/`)).length, z).toBe(3);
    }
    // The old version is kept and untouched; it was complete, so it is not superseded.
    expect(existsSync(join(v1.versionDir, S1.zarr))).toBe(true);
    expect(h.manifestOf(v1.versionDir).superseded_by).toBeUndefined();
    expect(w.supersededVersion).toBeNull();
  });

  test("one changed sampled ETag fetches that store again, whole", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, {});
    // The first chunk of the level-0 array is in the sample; its bytes (so its ETag) change.
    const key = `${ID}/zarr/${S1.zarr}/${h.level0Chunk(S1.zarr)}`;
    const bytes = new Uint8Array(h.stand.files.get(key) as Uint8Array);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 0xff;
    h.stand.put(key, bytes, { lastModified: Date.parse("2026-12-11T12:00:00Z") });
    const w = await h.run({ mode: "update" });
    expect(w.outcome).toBe("complete");
    expect(w.reuse.storesRejected).toEqual([S1.zarr]);
    expect(w.reuse.storesReused).toBe(2);
    for (const f of chunkFiles(w.versionDir, S1.zarr)) {
      expect(inodeOf(f)).not.toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
    }
    for (const f of chunkFiles(w.versionDir, S2.zarr)) {
      expect(inodeOf(f)).toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
    }
    h.expectIdenticalToServer(w.versionDir);
  });

  test("with producer digests every chunk is compared with its record, no HEAD; one changed digest fetches the store again", async () => {
    addDigests(STORES.map((s) => s.zarr));
    const v1 = await h.run();
    reconvert(h.stand, h.src, {});
    // Any chunk (not just a sampled one) changes: with digests it is still found.
    const key = `${ID}/zarr/${S1.zarr}/${h.chunkKeys(S1.zarr).at(-1)}`;
    const bytes = new Uint8Array(h.stand.files.get(key) as Uint8Array);
    bytes[0] = (bytes[0] as number) ^ 0xff;
    h.stand.put(key, bytes, { lastModified: Date.parse("2026-12-11T12:00:00Z") });
    addDigests(STORES.map((s) => s.zarr));
    h.stand.requestLog.length = 0;
    const w = await h.run({ mode: "update" });
    expect(w.outcome).toBe("complete");
    expect(w.reuse.storesRejected).toEqual([S1.zarr]);
    expect(w.reuse.headRequests).toBe(0);
    expect(chunkHeads()).toEqual([]);
    for (const f of chunkFiles(w.versionDir, S2.zarr)) {
      expect(inodeOf(f)).toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
    }
    h.expectIdenticalToServer(w.versionDir);
  });

  test("an unchanged-looking store with an updated_utc that moved is fetched fresh", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, { changed: [S1.zarr, S2.zarr, S3.zarr] });
    const w = await h.run({ mode: "update" });
    expect(w.reuse).toMatchObject({ storesChecked: 0, filesLinked: 0 });
    for (const f of chunkFiles(w.versionDir, S1.zarr)) {
      expect(inodeOf(f)).not.toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
    }
    h.expectIdenticalToServer(w.versionDir);
  });

  test("--update from a partial version reuses what it has, fetches the rest, and marks it superseded", async () => {
    const v1 = await partialV1();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    h.stand.requestLog.length = 0;
    const w = await h.run({ mode: "update" });
    expect(w).toMatchObject({ outcome: "complete", supersededVersion: v1.versionId });
    h.expectIdenticalToServer(w.versionDir);
    // sub-01 came from V (same inode); sub-02 changed; sub-03 V never had, so it is fetched live.
    for (const f of chunkFiles(w.versionDir, S1.zarr)) {
      expect(inodeOf(f)).toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
    }
    for (const z of [S2.zarr, S3.zarr]) {
      for (const f of chunkFiles(w.versionDir, z)) {
        const was = f.replace(w.versionDir, v1.versionDir);
        if (existsSync(was)) expect(inodeOf(f)).not.toBe(inodeOf(was));
      }
    }
    expect(chunkGets(S1.zarr)).toEqual([]);
    expect(chunkGets(S3.zarr).length).toBeGreaterThan(0);
    // V is kept, with its status as it was and a pointer to W.
    const old = h.manifestOf(v1.versionDir);
    expect(old.superseded_by).toBe(w.versionId);
    expect(old.status).toBe("in_progress");
    expect(existsSync(join(v1.versionDir, S1.zarr))).toBe(true);
  });

  test("a superseded version is never resumed, and the message names the newer one", async () => {
    const v1 = await partialV1();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const w = await h.run({ mode: "update" });
    // The server goes back to V's index (the case the rule exists for): V is not resumed.
    publishDataset(h.stand, { id: ID, dir: h.src, stores: STORES, events: true });
    const before = snapshot(h.root);
    for (const mode of ["run", "resume"] as const) {
      const err = await h.run({ mode }).catch((e) => e);
      expect(err, mode).toBeInstanceOf(ZarrDownloadError);
      expect(err.kind).toBe("superseded");
      expect(err.message).toContain(w.versionId);
    }
    expect(snapshot(h.root)).toEqual(before);
  });
});

describe.skipIf(!ready)("a plain re-run and --resume", () => {
  test("with the version unchanged both continue it: nothing is fetched again", async () => {
    await h.run();
    for (const mode of ["run", "resume"] as const) {
      h.stand.requestLog.length = 0;
      const r = await h.run({ mode });
      expect(r).toMatchObject({ outcome: "complete", filesFetched: 0, mode });
      expect(chunkGets(S1.zarr)).toEqual([]);
    }
  });

  test("a plain re-run and --resume both refuse a version that was re-converted mid-download, and write nothing", async () => {
    const v1 = await partialV1();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const before = snapshot(h.root);
    h.stand.requestLog.length = 0;
    for (const mode of ["run", "resume"] as const) {
      const err = await h.run({ mode }).catch((e) => e);
      expect(err, mode).toBeInstanceOf(ZarrDownloadError);
      expect(err.kind).toBe("reconverted");
      expect(err.message).toContain("re-converted since this download started");
      expect(err.message).toContain(v1.versionId);
      expect(err.message).toContain("--update");
      // The command to run is shell-quoted, so a root with a space stays one argument.
      expect(err.message).toContain(`--data-root ${h.root}`);
    }
    expect(snapshot(h.root)).toEqual(before);
    // Only the index was asked for; no object was fetched.
    expect(h.stand.requestLog.filter((r) => !r.key.endsWith("index.json"))).toEqual([]);
  });

  test("a plain re-run of a complete version tells the user to pass --update, and downloads nothing", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const before = snapshot(h.root);
    const err = await h.run().catch((e) => e);
    expect(err).toBeInstanceOf(ZarrDownloadError);
    expect(err.kind).toBe("newer-available");
    expect(err.message).toContain("--update");
    expect(err.message).toContain(v1.versionId);
    expect(snapshot(h.root)).toEqual(before);
    expect(readdirSync(join(h.root, ID, "zarr"))).toEqual([v1.versionId]);
  });

  test("an index that answers 404 refuses, and leaves the folder as it is", async () => {
    await h.run();
    h.stand.fault(`${ID}/zarr/index.json`, { kind: "status", status: 404 });
    const before = snapshot(h.root);
    const err = await h.run({ mode: "resume" }).catch((e) => e);
    expect(err.kind).toBe("index-not-found");
    expect(err.message).toContain("was left as it is");
    expect(snapshot(h.root)).toEqual(before);
  });

  test("an index that cannot be fetched fails as a transport fault and writes nothing", async () => {
    await h.run();
    const before = snapshot(h.root);
    const err = await h
      .run({ mode: "resume", zarrBase: "http://127.0.0.1:1", retry: { attempts: 1, backoffMs: 1 } })
      .catch((e) => e);
    expect(err.kind).toBe("index-unavailable");
    expect(err.message).toContain("cannot be known");
    expect(snapshot(h.root)).toEqual(before);
  });

  test("a manifest from a newer nemar refuses with 'upgrade nemar', writing nothing", async () => {
    const v1 = await h.run();
    const path = join(v1.versionDir, ".nemar/manifest.json");
    const doc = JSON.parse(readFileSync(path, "utf8"));
    chmodSync(path, 0o644);
    writeFileSync(path, JSON.stringify({ ...doc, format_version: 99 }));
    const before = snapshot(h.root);
    for (const mode of ["run", "resume", "update"] as const) {
      const err = await h.run({ mode }).catch((e) => e);
      expect(err.kind, mode).toBe("manifest-newer");
      expect(err.message).toContain("upgrade nemar");
    }
    expect(snapshot(h.root)).toEqual(before);
  });

  test("--resume with filters that differ from the recorded selection is refused; the same ones, or none, continue it", async () => {
    await h.run({ selection: { filters: { subjects: "sub-01" } } });
    const before = snapshot(h.root);
    const err = await h
      .run({ mode: "resume", selection: { filters: { subjects: "sub-02" } } })
      .catch((e) => e);
    expect(err.kind).toBe("selection-differs");
    expect(err.message).toContain("To add recordings, leave out --resume, or use --update");
    expect(err.message).not.toContain("replace");
    expect(snapshot(h.root)).toEqual(before);
    const level = await h.run({ mode: "resume", level0Only: true }).catch((e) => e);
    expect(level.kind).toBe("selection-differs");
    const same = await h.run({
      mode: "resume",
      selection: { filters: { subjects: "sub-01" } },
    });
    expect(same.stores.map((s) => s.zarr)).toEqual([S1.zarr]);
    // No selection at all: the recorded one, not the whole dataset.
    const none = await h.run({ mode: "resume" });
    expect(none.stores.map((s) => s.zarr)).toEqual([S1.zarr]);
    expect(none.filesFetched).toBe(0);
  });

  test("--resume with nothing to resume refuses", async () => {
    const err = await h.run({ mode: "resume" }).catch((e) => e);
    expect(err.kind).toBe("nothing-to-resume");
    expect(existsSync(join(h.root, ID))).toBe(false);
  });

  test("with the manifest deleted a resume re-hashes what is on disk and finishes byte-identical", async () => {
    const first = await h.run();
    // Half of the download: remove a store's chunks and the whole manifest.
    for (const f of chunkFiles(first.versionDir, S2.zarr)) rmSync(f);
    chmodSync(join(first.versionDir, ".nemar/manifest.json"), 0o644);
    rmSync(join(first.versionDir, ".nemar/manifest.json"));
    const r = await h.run({ mode: "resume" });
    expect(r).toMatchObject({ outcome: "complete", versionId: first.versionId });
    h.expectIdenticalToServer(r.versionDir);
    expect(h.manifestOf(r.versionDir).status).toBe("complete");
    // The records still matched what was on disk, so only sub-02's chunks came again.
    expect(r.filesFetched).toBe(chunkFiles(r.versionDir, S2.zarr).length);
  });
});

describe.skipIf(!ready)("a plain re-run adds its selection to the recorded one", () => {
  const stores = (r: { stores: { zarr: string }[] }) => r.stores.map((s) => s.zarr).sort();

  test("sub-01, then --subjects sub-02, covers both; the manifest records the union", async () => {
    const first = await h.run({ selection: { filters: { subjects: "sub-01" } } });
    const second = await h.run({ selection: { filters: { subjects: "sub-02" } } });
    expect(second.versionId).toBe(first.versionId);
    expect(stores(second)).toEqual([S1.zarr, S2.zarr]);
    // Only what is new is fetched; sub-01 stays as it was.
    expect(second.filesFetched).toBe(chunkFiles(second.versionDir, S2.zarr).length);
    expect(chunkFiles(second.versionDir, S1.zarr).length).toBeGreaterThan(0);
    const m = h.manifestOf(second.versionDir);
    expect(m.status).toBe("complete");
    expect(m.selection.parts).toEqual([
      expect.objectContaining({ filters: { subjects: "sub-01" } }),
      expect.objectContaining({ filters: { subjects: "sub-02" } }),
    ]);
    // Status is measured against the union: deleting a sub-02 file makes it incomplete.
    // --update with no filters re-applies the union.
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const u = await h.run({ mode: "update" });
    expect(stores(u)).toEqual([S1.zarr, S2.zarr]);
    // A resume with either part is accepted, with a different one it is refused.
    const err = await h
      .run({ mode: "resume", selection: { filters: { subjects: "sub-03" } } })
      .catch((e) => e);
    expect(err.kind).toBe("selection-differs");
  });

  test("a subset, then a plain re-run with no filters, gives the whole dataset", async () => {
    const first = await h.run({ selection: { filters: { subjects: "sub-01" } } });
    const second = await h.run();
    expect(second.versionId).toBe(first.versionId);
    expect(stores(second)).toEqual([S1.zarr, S2.zarr, S3.zarr]);
    h.expectIdenticalToServer(second.versionDir);
    const sel = h.manifestOf(second.versionDir).selection;
    expect(sel.parts ?? [sel]).toEqual([expect.objectContaining({ filters: {} })]);
    // And an update keeps the whole dataset.
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const u = await h.run({ mode: "update" });
    expect(stores(u)).toEqual([S1.zarr, S2.zarr, S3.zarr]);
  });

  test("a typo on a plain re-run fails even when the kept selection is the whole dataset", async () => {
    const typo = { filters: { subjects: "sub-99" } };
    const fresh = mkdtempSync(join(tmpdir(), "zarr-run-typo-"));
    const firstRunErr = await h.run({ root: fresh, selection: typo }).catch((e) => e);
    rmSync(fresh, { recursive: true, force: true });
    expect(firstRunErr).toBeInstanceOf(ZarrSelectionError);

    const first = await h.run();
    const manifestPath = join(first.versionDir, ".nemar/manifest.json");
    const manifestBefore = readFileSync(manifestPath, "utf8");
    const before = snapshot(h.root);
    const err = await h.run({ selection: typo }).catch((e) => e);
    expect(err).toBeInstanceOf(ZarrSelectionError);
    expect(err.message).toBe(firstRunErr.message);
    expect(snapshot(h.root)).toEqual(before);
    expect(readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
  });

  test("a plain re-run with a valid subject over a whole-dataset kept selection succeeds and keeps it whole", async () => {
    const first = await h.run();
    const second = await h.run({ selection: { filters: { subjects: "sub-01" } } });
    expect(second.versionId).toBe(first.versionId);
    expect(second.outcome).toBe("complete");
    expect(stores(second)).toEqual([S1.zarr, S2.zarr, S3.zarr]);
    const sel = h.manifestOf(second.versionDir).selection;
    expect(sel.parts).toEqual([expect.objectContaining({ filters: {} })]);
    expect(sel.stores).toEqual([S1.zarr, S2.zarr, S3.zarr]);
  });

  test("--level0-only, then a plain full re-run, gives full", async () => {
    const first = await h.run({ level0Only: true });
    expect(existsSync(join(first.versionDir, S1.zarr, h.viewChunk(S1.zarr)))).toBe(false);
    const second = await h.run();
    expect(second.versionId).toBe(first.versionId);
    expect(h.manifestOf(second.versionDir).selection.level0_only).toBe(false);
    expect(existsSync(join(second.versionDir, S1.zarr, h.viewChunk(S1.zarr)))).toBe(true);
    h.expectIdenticalToServer(second.versionDir);
  });

  test("a selection that matches nothing on this command line fails the run, as a typo must", async () => {
    await h.run({ selection: { filters: { subjects: "sub-01" } } });
    const before = snapshot(h.root);
    const err = await h.run({ selection: { filters: { subjects: "sub-99" } } }).catch((e) => e);
    expect(err).toBeInstanceOf(ZarrSelectionError);
    expect(snapshot(h.root)).toEqual(before);
  });

  test("--update skips a recorded part that no longer resolves, says so, and keeps it", async () => {
    await h.run({ selection: { filters: { subjects: "sub-01" } } });
    const first = await h.run({ selection: { filters: { subjects: "sub-02" } } });
    expect(h.manifestOf(first.versionDir).selection.parts).toHaveLength(2);
    reconvert(h.stand, h.src, { removed: [S2.zarr] });
    const w = await h.run({ mode: "update" });
    expect(w.outcome).toBe("complete");
    expect(stores(w)).toEqual([S1.zarr]);
    expect(w.skippedSelections).toEqual([
      { selection: "subjects=sub-02", reason: expect.any(String) },
    ]);
    expect(w.skippedSelections[0]?.reason.length).toBeGreaterThan(0);
    // Reported once, in skippedSelections (the summary prints it from there), not also as a note.
    expect(w.notes.filter((n) => n.includes("subjects=sub-02"))).toEqual([]);
    // The part stays in the kept selection; it matches nothing, so status and outcome ignore it.
    const sel = h.manifestOf(w.versionDir).selection;
    expect(sel.parts).toEqual([
      expect.objectContaining({ filters: { subjects: "sub-01" } }),
      expect.objectContaining({ filters: { subjects: "sub-02" } }),
    ]);
    expect(sel.stores).toEqual([S1.zarr]);
    expect(w.status).toBe("complete");
    // It is reported again by the next run.
    const again = await h.run({ mode: "update" });
    expect(again.skippedSelections).toEqual([
      { selection: "subjects=sub-02", reason: expect.any(String) },
    ]);
    // The producer restores the recording: the next update brings it back, and nothing is skipped.
    reconvert(h.stand, h.src, {
      changed: [S2.zarr],
      updated_utc: "2026-12-12T11:00:00Z",
      source_commit: "c".repeat(40),
    });
    const back = await h.run({ mode: "update" });
    expect(stores(back)).toEqual([S1.zarr, S2.zarr]);
    expect(back.skippedSelections).toEqual([]);
    expect(back.status).toBe("complete");
  });

  test("a level choice widens and never narrows: full, then --level0-only, stays full", async () => {
    await h.run();
    const second = await h.run({ level0Only: true });
    expect(h.manifestOf(second.versionDir).selection.level0_only).toBe(false);
    expect(second.filesFetched).toBe(0);
  });
});

describe.skipIf(!ready)("--update and its selection", () => {
  test("with no filters it re-applies the recorded selection to the new index; filters are added to it", async () => {
    const v1 = await h.run({ selection: { filters: { subjects: "sub-01,sub-02" } } });
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const w = await h.run({ mode: "update" });
    expect(w.stores.map((s) => s.zarr).sort()).toEqual([S1.zarr, S2.zarr]);
    expect(h.manifestOf(w.versionDir).selection).toMatchObject({
      filters: { subjects: "sub-01,sub-02" },
      level0_only: false,
    });
    expect(inodeOf(join(w.versionDir, S1.zarr, h.level0Chunk(S1.zarr)))).toBe(
      inodeOf(join(v1.versionDir, S1.zarr, h.level0Chunk(S1.zarr))),
    );
    // Another update with filters: they are added to the kept selection (it never narrows), and
    // only they are processed in this run.
    reconvert(h.stand, h.src, {
      changed: [S3.zarr],
      updated_utc: "2026-12-12T11:00:00Z",
      source_commit: "c".repeat(40),
    });
    const x = await h.run({ mode: "update", selection: { filters: { subjects: "sub-03" } } });
    expect(x.stores.map((s) => s.zarr)).toEqual([S3.zarr]);
    const m = h.manifestOf(x.versionDir);
    expect(m.selection.stores).toEqual([S1.zarr, S2.zarr, S3.zarr]);
    expect(m.selection.parts).toEqual([
      expect.objectContaining({ filters: { subjects: "sub-01,sub-02" } }),
      expect.objectContaining({ filters: { subjects: "sub-03" } }),
    ]);
    // The run did all of its work, but the version does not hold the whole kept selection yet.
    expect(x).toMatchObject({ outcome: "complete", status: "in_progress", notInThisRun: 2 });
    expect(existsSync(join(x.versionDir, S1.zarr))).toBe(false);
  });

  test("--update with only a level flag keeps the recorded recordings and level, and works at the flag's level", async () => {
    await h.run({ selection: { filters: { subjects: "sub-01,sub-02" } } });
    reconvert(h.stand, h.src, {});
    const w = await h.run({ mode: "update", level0Only: true });
    expect(w.stores.map((s) => s.zarr).sort()).toEqual([S1.zarr, S2.zarr]);
    const sel = h.manifestOf(w.versionDir).selection;
    // The kept level stays full: only this run works at level 0.
    expect(sel.level0_only).toBe(false);
    expect(sel.filters).toEqual({ subjects: "sub-01,sub-02" });
    expect(w.status).toBe("in_progress");
    expect(w.outcome).toBe("complete");
    expect(existsSync(join(w.versionDir, S1.zarr, h.viewChunk(S1.zarr)))).toBe(false);
    expect(existsSync(join(w.versionDir, S3.zarr))).toBe(false);
  });

  test("--update with stores named directly processes them and keeps the recorded selection too", async () => {
    await h.run({ selection: { filters: { subjects: "sub-01,sub-02" } } });
    reconvert(h.stand, h.src, {});
    const w = await h.run({ mode: "update", selection: { filters: {}, stores: [S3.zarr] } });
    expect(w.stores.map((s) => s.zarr)).toEqual([S3.zarr]);
    expect(h.manifestOf(w.versionDir).selection.stores).toEqual([S1.zarr, S2.zarr, S3.zarr]);
    expect(w.notInThisRun).toBe(2);
  });

  test("a selection of named stores survives --resume and --update", async () => {
    const first = await h.run({ selection: { filters: {}, stores: [S3.zarr] } });
    expect(h.manifestOf(first.versionDir).selection.parts).toEqual([
      expect.objectContaining({ stores: [S3.zarr] }),
    ]);
    // The same stores again, and none at all: both continue it, with no "selection differs".
    const same = await h.run({ mode: "resume", selection: { filters: {}, stores: [S3.zarr] } });
    expect(same.stores.map((s) => s.zarr)).toEqual([S3.zarr]);
    const none = await h.run({ mode: "resume" });
    expect(none.stores.map((s) => s.zarr)).toEqual([S3.zarr]);
    reconvert(h.stand, h.src, { changed: [S3.zarr] });
    const w = await h.run({ mode: "update" });
    expect(w.stores.map((s) => s.zarr)).toEqual([S3.zarr]);
    expect(h.manifestOf(w.versionDir).selection.stores).toEqual([S3.zarr]);
  });

  test("a BIDS path or link selection is recorded and re-resolved by --update", async () => {
    await h.run({ selection: { filters: {}, prefixes: ["sub-03/eeg"] } });
    reconvert(h.stand, h.src, { changed: [S3.zarr] });
    const w = await h.run({ mode: "update" });
    expect(w.stores.map((s) => s.zarr)).toEqual([S3.zarr]);
    expect(h.manifestOf(w.versionDir).selection).toMatchObject({ prefixes: ["sub-03/eeg"] });
  });

  test("a level-0-only selection is kept by --update", async () => {
    await h.run({ level0Only: true });
    reconvert(h.stand, h.src, {});
    const w = await h.run({ mode: "update" });
    expect(h.manifestOf(w.versionDir).selection.level0_only).toBe(true);
    expect(w.filesFetched + w.reuse.filesLinked).toBeGreaterThan(0);
    expect(h.chunkKeys(S1.zarr).some((k) => k.includes("/view/"))).toBe(true);
    expect(existsSync(join(w.versionDir, S1.zarr, h.viewChunk(S1.zarr)))).toBe(false);
  });

  test("a filtered --update that names a subject outside the kept selection adds it", async () => {
    await h.run({ selection: { filters: { subjects: "sub-01" } } });
    reconvert(h.stand, h.src, { changed: [S1.zarr] });
    const w = await h.run({ mode: "update", selection: { filters: { subjects: "sub-03" } } });
    expect(w.stores.map((s) => s.zarr)).toEqual([S3.zarr]);
    const m = h.manifestOf(w.versionDir);
    expect(m.selection.stores).toEqual([S1.zarr, S3.zarr]);
    expect(m.selection.parts).toEqual([
      expect.objectContaining({ filters: { subjects: "sub-01" } }),
      expect.objectContaining({ filters: { subjects: "sub-03" } }),
    ]);
  });

  test("a filtered --update of the version already on disk does not narrow it", async () => {
    const v1 = await h.run({ selection: { filters: { subjects: "sub-01,sub-02" } } });
    const w = await h.run({ mode: "update", selection: { filters: { subjects: "sub-01" } } });
    expect(w.versionId).toBe(v1.versionId);
    expect(w.stores.map((s) => s.zarr)).toEqual([S1.zarr]);
    const m = h.manifestOf(w.versionDir);
    expect(m.selection.stores).toEqual([S1.zarr, S2.zarr]);
    expect(m.selection.level0_only).toBe(false);
    expect(m.status).toBe("complete");
    // A later update with no filters still brings both.
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const u = await h.run({ mode: "update" });
    expect(u.stores.map((s) => s.zarr).sort()).toEqual([S1.zarr, S2.zarr]);
  });

  test("--update --level0-only keeps the full level in the kept selection and fills in later", async () => {
    await h.run();
    reconvert(h.stand, h.src, { changed: [S1.zarr] });
    const w = await h.run({ mode: "update", level0Only: true });
    expect(h.manifestOf(w.versionDir).selection.level0_only).toBe(false);
    expect(w).toMatchObject({ outcome: "complete", status: "in_progress" });
    expect(existsSync(join(w.versionDir, S1.zarr, h.viewChunk(S1.zarr)))).toBe(false);
    const u = await h.run({ mode: "update" });
    expect(u.status).toBe("complete");
    expect(existsSync(join(u.versionDir, S1.zarr, h.viewChunk(S1.zarr)))).toBe(true);
    h.expectIdenticalToServer(u.versionDir);
  });

  test("with no earlier download there is nothing to update", async () => {
    const err = await h.run({ mode: "update" }).catch((e) => e);
    expect(err.kind).toBe("nothing-to-update");
  });

  test("an update of the current version is the same as a resume", async () => {
    const v1 = await h.run();
    const w = await h.run({ mode: "update" });
    expect(w).toMatchObject({ versionId: v1.versionId, outcome: "complete", filesFetched: 0 });
    expect(w.previousVersion).toBeNull();
  });
});

describe.skipIf(!ready)(
  "a filtered --update leaves the rest of the kept selection to a later run",
  () => {
    /** V1 holds everything; the dataset is re-converted (sub-01 changed); a filtered update follows. */
    async function filteredUpdate() {
      const v1 = await h.run();
      reconvert(h.stand, h.src, { changed: [S1.zarr] });
      const f = await h.run({ mode: "update", selection: { filters: { subjects: "sub-01" } } });
      return { v1, f };
    }
    const level0Of = (dir: string, z: string) => join(dir, z, h.level0Chunk(z));

    test("records the whole kept selection, stays in_progress, and its outcome is complete", async () => {
      const { v1, f } = await filteredUpdate();
      expect(f.versionId).not.toBe(v1.versionId);
      expect(f.stores.map((s) => s.zarr)).toEqual([S1.zarr]);
      expect(f).toMatchObject({ outcome: "complete", status: "in_progress", notInThisRun: 2 });
      const m = h.manifestOf(f.versionDir);
      expect(m.status).toBe("in_progress");
      expect(m.selection.stores).toEqual([S1.zarr, S2.zarr, S3.zarr]);
      expect(m.selection.parts).toEqual([expect.objectContaining({ filters: {} })]);
      expect(existsSync(join(f.versionDir, S2.zarr))).toBe(false);
    });

    test("--update without filters fills in the rest from V1 (same inode), then --prune removes V1", async () => {
      const { v1, f } = await filteredUpdate();
      const u = await h.run({
        mode: "update",
        prune: true,
        confirmPrune: () => true,
      });
      expect(u.versionId).toBe(f.versionId);
      expect(u.status).toBe("complete");
      expect(u.stores.map((s) => s.zarr).sort()).toEqual([S1.zarr, S2.zarr, S3.zarr]);
      // V1 is the older version here, and was pruned once the new one held everything.
      expect(u.prune?.removed.map((v) => v.version)).toEqual([v1.versionId]);
      expect(existsSync(v1.versionDir)).toBe(false);
      h.expectIdenticalToServer(u.versionDir);
    });

    test("--update without filters links the rest from V1", async () => {
      const { v1 } = await filteredUpdate();
      const u = await h.run({ mode: "update" });
      expect(u.reuse.filesLinked).toBeGreaterThan(0);
      expect(inodeOf(level0Of(u.versionDir, S2.zarr))).toBe(
        inodeOf(level0Of(v1.versionDir, S2.zarr)),
      );
    });

    test("--resume fills in the rest, also linking from V1", async () => {
      const { v1 } = await filteredUpdate();
      const u = await h.run({ mode: "resume" });
      expect(u.status).toBe("complete");
      expect(u.reuse.filesLinked).toBeGreaterThan(0);
      expect(inodeOf(level0Of(u.versionDir, S3.zarr))).toBe(
        inodeOf(level0Of(v1.versionDir, S3.zarr)),
      );
      h.expectIdenticalToServer(u.versionDir);
    });

    test("a plain re-run links from V1 instead of fetching again", async () => {
      const { v1 } = await filteredUpdate();
      h.stand.requestLog.length = 0;
      const u = await h.run();
      expect(u.status).toBe("complete");
      expect(u.reuse.fromVersion).toBe(v1.versionId);
      expect(inodeOf(level0Of(u.versionDir, S2.zarr))).toBe(
        inodeOf(level0Of(v1.versionDir, S2.zarr)),
      );
      expect(chunkGets(S2.zarr)).toEqual([]);
    });
  },
);

describe.skipIf(!ready)(
  "missing recordings: the outcome is this run's, the status is the kept selection's",
  () => {
    const failed = {
      path: "sub-02/eeg/sub-02_task-b_eeg.edf",
      code: "unreadable",
      reason: "unsupported format",
    };
    const withFailure = () =>
      publishDataset(h.stand, {
        id: ID,
        dir: h.src,
        stores: STORES,
        events: true,
        failures: [failed],
      });

    test("a failure of the kept selection outside a filtered --update leaves the outcome complete and the status partial", async () => {
      await h.run({ selection: { filters: { subjects: "sub-01,sub-02" } } });
      withFailure();
      const w = await h.run({ mode: "update", selection: { filters: { subjects: "sub-01" } } });
      expect(w.missingRecordings).toEqual([]);
      expect(w.outcome).toBe("complete");
      expect(w.status).toBe("partial");
      expect(h.manifestOf(w.versionDir).status).toBe("partial");
    });

    test("the same failure inside an unfiltered --update makes the outcome and the status partial", async () => {
      await h.run({ selection: { filters: { subjects: "sub-01,sub-02" } } });
      withFailure();
      const w = await h.run({ mode: "update" });
      expect(w.missingRecordings).toHaveLength(1);
      expect(w.outcome).toBe("partial");
      expect(w.status).toBe("partial");
      expect(h.manifestOf(w.versionDir).status).toBe("partial");
    });
  },
);

describe.skipIf(!ready)(
  "a flag never claims more than is on disk when the kept level widens",
  () => {
    const flagsOf = (dir: string, zarr: string) => {
      const st = h.manifestOf(dir).stores.find((x) => x.zarr === zarr);
      return { state: st?.state, level0_complete: st?.level0_complete };
    };

    test("a filtered --update that widens a level-0-only version leaves the other stores not complete, and a later --update fills their views", async () => {
      const a = await h.run({ level0Only: true });
      const b = await h.run({ mode: "update", selection: { filters: { subjects: "sub-01" } } });
      expect(b.versionId).toBe(a.versionId);
      expect(b.status).toBe("in_progress");
      const m = h.manifestOf(b.versionDir);
      expect(m.status).toBe("in_progress");
      expect(m.selection.level0_only).toBe(false);
      // sub-01 (processed at the full level) is complete; sub-02's views are not on disk.
      expect(flagsOf(b.versionDir, S1.zarr)).toEqual({ state: "complete", level0_complete: true });
      expect(flagsOf(b.versionDir, S2.zarr)).toEqual({
        state: "in_progress",
        level0_complete: true,
      });
      expect(existsSync(join(b.versionDir, S2.zarr, h.viewChunk(S2.zarr)))).toBe(false);
      const u = await h.run({ mode: "update" });
      expect(existsSync(join(u.versionDir, S2.zarr, h.viewChunk(S2.zarr)))).toBe(true);
      expect(flagsOf(u.versionDir, S2.zarr)).toEqual({ state: "complete", level0_complete: true });
      expect(u.status).toBe("complete");
      h.expectIdenticalToServer(u.versionDir);
    });

    test("--update --level0-only over a full kept selection ends every processed store level0_complete, never complete", async () => {
      await h.run();
      reconvert(h.stand, h.src, { changed: [S1.zarr] });
      const w = await h.run({ mode: "update", level0Only: true });
      expect(w.outcome).toBe("complete");
      for (const z of [S1.zarr, S2.zarr, S3.zarr]) {
        expect(flagsOf(w.versionDir, z), z).toEqual({
          state: "in_progress",
          level0_complete: true,
        });
      }
      expect(w.stores.every((x) => x.state === "in_progress" && x.level0_complete)).toBe(true);
      expect(w.status).toBe("in_progress");
    });

    test("a plain re-run widening level-0-only to full clears complete before the views are fetched", async () => {
      const a = await h.run({ level0Only: true });
      expect(flagsOf(a.versionDir, S1.zarr).state).toBe("complete");
      const gate = new Gate();
      h.stand.fault(`${ID}/zarr/${S1.zarr}/${h.viewChunk(S1.zarr)}`, {
        kind: "hold",
        afterBytes: 0,
        gate,
        times: 1,
      });
      const pending = h.run();
      await gate.reached;
      // The view fetch is held: the manifest on disk already claims no store is complete.
      expect(h.manifestOf(a.versionDir).status).toBe("in_progress");
      for (const z of [S1.zarr, S2.zarr, S3.zarr]) {
        expect(flagsOf(a.versionDir, z), z).toEqual({
          state: "in_progress",
          level0_complete: true,
        });
      }
      gate.release();
      const r = await pending;
      expect(r.status).toBe("complete");
      expect(flagsOf(a.versionDir, S1.zarr)).toEqual({ state: "complete", level0_complete: true });
      h.expectIdenticalToServer(a.versionDir);
    });
  },
);
