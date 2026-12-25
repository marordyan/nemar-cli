/**
 * Gate G3c, verification (epic #20, phase 3.3): `--verify-local` and `--verify-remote`. Every
 * check that finds a problem clears the store's flags and writes the manifest BEFORE the repair
 * is fetched (the stand-in holds the re-fetch so the test can read the manifest meanwhile).
 *
 * Real files, real hard links, the real S3 stand-in; needs `uv` (zarr-python 3).
 */

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { storeRecordsPath } from "../shared/contract/zarr-download";
import { Gate } from "./helpers/s3-standin";
import { ID, STORES, createHarness, ready, spec, store } from "./helpers/zarr-download-harness";
import { inodeOf, reconvert } from "./helpers/zarr-versions";

const ZERO = store("sub-10");
const h = createHarness({
  extra: [spec(ZERO.zarr, 10, { zero_duration: true })],
  published: [...STORES, ZERO],
});
const [S1, S2] = STORES as [(typeof STORES)[0], (typeof STORES)[0]];
const only = (s: { path: string }) => ({ filters: { subjects: s.path.split("/")[0] as string } });
const served = (zarr: string, rel: string) => `${ID}/zarr/${zarr}/${rel}`;

/** What a tool that writes despite read-only files does: change bytes, keep size and mtime. */
function corruptInPlace(path: string): void {
  const before = statSync(path);
  const bytes = readFileSync(path);
  bytes[bytes.length >> 1] = (bytes[bytes.length >> 1] as number) ^ 0xff;
  chmodSync(path, 0o644);
  writeFileSync(path, bytes);
  utimesSync(path, before.atime, before.mtime);
  chmodSync(path, 0o444);
  expect(statSync(path).size).toBe(before.size);
  // The record keeps the mtime to the millisecond.
  expect(Math.floor(statSync(path).mtimeMs)).toBe(Math.floor(before.mtimeMs));
}

/** Hold the re-fetch of `key` so the manifest can be read while a repair is under way. */
function holdFetch(key: string): Gate {
  const gate = new Gate();
  h.stand.fault(key, { kind: "hold", afterBytes: 0, gate, times: 1 });
  return gate;
}

describe.skipIf(!ready)("--verify-local", () => {
  test("a file corrupted with its size and mtime kept is caught; a plain re-run trusts it", async () => {
    const first = await h.run({ selection: only(S1) });
    const file = join(first.versionDir, S1.zarr, h.level0Chunk(S1.zarr));
    corruptInPlace(file);
    const plain = await h.run({ selection: only(S1) });
    expect(plain.filesFetched).toBe(0); // size and mtime match its record: trusted
    expect(
      readFileSync(file).equals(
        Buffer.from(h.stand.files.get(served(S1.zarr, h.level0Chunk(S1.zarr))) as Uint8Array),
      ),
    ).toBe(false);

    // The repair unlinks the bad file before it fetches the replacement, so with a link count of 1
    // the filesystem may give the freed inode number to the new file. An open descriptor keeps the
    // old inode allocated, so its number cannot be reused, and still reads the old file's bytes.
    const damaged = readFileSync(file);
    const held = openSync(file, "r");
    try {
      const before = inodeOf(file);
      const r = await h.run({ selection: only(S1), verifyLocal: true });
      expect(r).toMatchObject({ outcome: "complete", filesFetched: 1 });
      expect(r.verification.local).toMatchObject({ requested: true, filesBad: 1 });
      expect(r.verification.local.filesChecked).toBeGreaterThan(5);
      h.expectIdenticalToServer(r.versionDir);
      expect(inodeOf(file)).not.toBe(before); // repaired by rename
      // The old file was replaced, not rewritten in place: it still holds the damaged bytes.
      const old = Buffer.alloc(damaged.length);
      expect(readSync(held, old, 0, old.length, 0)).toBe(damaged.length);
      expect(old.equals(damaged)).toBe(true);
      expect(
        old.equals(
          Buffer.from(h.stand.files.get(served(S1.zarr, h.level0Chunk(S1.zarr))) as Uint8Array),
        ),
      ).toBe(false);
      expect(statSync(file).mode & 0o777).toBe(0o444);
      expect(h.tmpLeft(r.versionDir)).toEqual([]);
    } finally {
      closeSync(held);
    }
  });

  test("a bad level-0 chunk clears both flags before it is fetched again, and both are set after", async () => {
    const first = await h.run({ selection: only(S1) });
    const rel = h.level0Chunk(S1.zarr);
    corruptInPlace(join(first.versionDir, S1.zarr, rel));
    const gate = holdFetch(served(S1.zarr, rel));
    const running = h.run({ selection: only(S1), verifyLocal: true });
    await gate.reached;
    expect(h.manifestOf(first.versionDir).stores[0]).toMatchObject({
      zarr: S1.zarr,
      state: "in_progress",
      level0_complete: false,
    });
    expect(h.manifestOf(first.versionDir).status).toBe("in_progress");
    gate.release();
    const r = await running;
    expect(r.outcome).toBe("complete");
    expect(h.manifestOf(first.versionDir).stores[0]).toMatchObject({
      state: "complete",
      level0_complete: true,
    });
  });

  test("a bad view chunk clears only `complete`: level 0 is still intact", async () => {
    const first = await h.run({ selection: only(S1) });
    const rel = h.viewChunk(S1.zarr);
    corruptInPlace(join(first.versionDir, S1.zarr, rel));
    const gate = holdFetch(served(S1.zarr, rel));
    const running = h.run({ selection: only(S1), verifyLocal: true });
    await gate.reached;
    expect(h.manifestOf(first.versionDir).stores[0]).toMatchObject({
      state: "in_progress",
      level0_complete: true,
    });
    gate.release();
    expect((await running).outcome).toBe("complete");
  });

  test("a missing file is a problem too", async () => {
    const first = await h.run({ selection: only(S1) });
    const rel = h.level0Chunk(S1.zarr);
    require("node:fs").rmSync(join(first.versionDir, S1.zarr, rel));
    const r = await h.run({ selection: only(S1), verifyLocal: true });
    expect(r.verification.local.filesBad).toBe(1);
    h.expectIdenticalToServer(r.versionDir);
  });

  test("an absent-fill record is checked only for a file that appeared", async () => {
    const first = await h.run({ selection: only(ZERO) });
    const rel = "events/duration/c/0";
    expect(first.absentFillKeys).toBeGreaterThan(0);
    const clean = await h.run({ selection: only(ZERO), verifyLocal: true });
    expect(clean.verification.local.filesBad).toBe(0);
    expect(clean.absentFillKeys).toBe(first.absentFillKeys);
    // Something wrote a file where the converter wrote none.
    const path = join(first.versionDir, ZERO.zarr, rel);
    require("node:fs").mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "stray");
    const r = await h.run({ selection: only(ZERO), verifyLocal: true });
    expect(r.verification.local.filesBad).toBe(1);
    // The key still answers 403, so the repair puts the record back and removes the stray file.
    expect(existsSync(path)).toBe(false);
    expect(r.absentFillKeys).toBe(first.absentFillKeys);
  });

  test("no flag: nothing is re-hashed", async () => {
    await h.run({ selection: only(S1) });
    const r = await h.run({ selection: only(S1) });
    expect(r.verification.local).toEqual({ requested: false, filesChecked: 0, filesBad: 0 });
    expect(r.verification.remote.filesChecked).toBe(0);
  });
});

describe.skipIf(!ready)("--verify-remote", () => {
  test("a server object changed since the download is caught; a plain re-run does not see it", async () => {
    const first = await h.run({ selection: only(S1) });
    const rel = h.level0Chunk(S1.zarr);
    const key = served(S1.zarr, rel);
    const changed = new Uint8Array(h.stand.files.get(key) as Uint8Array);
    changed[3] = (changed[3] as number) ^ 0x55;
    h.stand.put(key, changed, { lastModified: Date.parse("2026-12-10T12:00:00Z") });
    const plain = await h.run({ selection: only(S1) });
    expect(plain.filesFetched).toBe(0);

    h.stand.requestLog.length = 0;
    const gate = holdFetch(key);
    const running = h.run({ selection: only(S1), verifyRemote: true });
    await gate.reached;
    expect(h.manifestOf(first.versionDir).stores[0]).toMatchObject({
      state: "in_progress",
      level0_complete: false,
    });
    gate.release();
    const r = await running;
    expect(r).toMatchObject({ outcome: "complete", filesFetched: 1 });
    expect(r.verification.remote).toMatchObject({
      requested: true,
      filesBad: 1,
      filesUnchecked: 0,
    });
    h.expectIdenticalToServer(r.versionDir);
    // One HEAD per chunk file, no GET of an unchanged chunk.
    const heads = h.stand.requests("", "HEAD").filter((x) => x.key.includes("/c/"));
    expect(heads.length).toBe(r.verification.remote.filesChecked);
    expect(
      h.stand
        .requests("", "GET")
        .filter((x) => x.key.includes("/c/"))
        .map((x) => x.key),
    ).toEqual([key]);
  });

  test("a record with no ETag cannot be compared: it is counted, not trusted blindly or refetched", async () => {
    const first = await h.run({ selection: only(S1) });
    const path = join(first.versionDir, storeRecordsPath(S1.zarr));
    const doc = JSON.parse(readFileSync(path, "utf8"));
    const target = doc.objects.find((o: { key: string }) => o.key === h.level0Chunk(S1.zarr));
    // A record written by a run that did not keep the ETag.
    target.etag = undefined;
    chmodSync(path, 0o644);
    writeFileSync(path, JSON.stringify(doc));
    const r = await h.run({ selection: only(S1), verifyRemote: true });
    expect(r.verification.remote).toMatchObject({ filesBad: 0, filesUnchecked: 1 });
    expect(r.filesFetched).toBe(0);
  });

  test("an absent-fill key must still answer 403: one that now exists is fetched", async () => {
    const first = await h.run({ selection: only(ZERO) });
    const ok = await h.run({ selection: only(ZERO), verifyRemote: true });
    expect(ok.verification.remote).toMatchObject({ filesBad: 0 });
    expect(ok.verification.remote.filesChecked).toBeGreaterThan(0);
    expect(ok.absentFillKeys).toBe(first.absentFillKeys);
    // The converter now writes that chunk.
    const rel = "events/duration/c/0";
    h.stand.put(served(ZERO.zarr, rel), new Uint8Array([1, 2, 3, 4]), {
      lastModified: Date.parse("2026-12-10T12:00:00Z"),
    });
    const r = await h.run({ selection: only(ZERO), verifyRemote: true });
    expect(r.verification.remote.filesBad).toBe(1);
    expect(readFileSync(join(first.versionDir, ZERO.zarr, rel))).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  test("both flags combine with each other and with filters", async () => {
    await h.run({ selection: only(S2) });
    const r = await h.run({ selection: only(S2), verifyLocal: true, verifyRemote: true });
    expect(r.stores.map((s) => s.zarr)).toEqual([S2.zarr]);
    expect(r.verification.local.filesChecked).toBeGreaterThan(0);
    expect(r.verification.remote.filesChecked).toBe(r.verification.local.filesChecked);
    expect(r.filesFetched).toBe(0);
  });
});

describe.skipIf(!ready)("damage that other versions share", () => {
  test("--verify-local repairs the new version by rename, leaves the old file alone, and warns, naming it", async () => {
    const v1 = await h.run({ selection: only(S1) });
    reconvert(h.stand, h.src, {});
    const w = await h.run({ mode: "update" });
    expect(w.reuse.filesLinked).toBeGreaterThan(0);
    const rel = join(S1.zarr, h.level0Chunk(S1.zarr));
    const shared = join(w.versionDir, rel);
    const old = join(v1.versionDir, rel);
    expect(inodeOf(shared)).toBe(inodeOf(old));
    // A misbehaving tool writes through the shared inode, after making it writable.
    corruptInPlace(shared);
    const damaged = readFileSync(old);

    const r = await h.run({ selection: only(S1), verifyLocal: true });
    expect(r).toMatchObject({ outcome: "complete", versionId: w.versionId });
    expect(r.verification.local.filesBad).toBe(1);
    expect(inodeOf(shared)).not.toBe(inodeOf(old)); // repaired by rename: a new inode
    expect(
      readFileSync(shared).equals(
        Buffer.from(h.stand.files.get(`${ID}/zarr/${rel}`) as Uint8Array),
      ),
    ).toBe(true);
    // The old version's file is untouched, damage and all.
    expect(readFileSync(old).equals(damaged)).toBe(true);
    expect(r.verification.sharedDamage).toEqual([{ file: rel, versions: [v1.versionId] }]);
    expect(r.notes.join("\n")).toContain(v1.versionId);
    expect(r.notes.join("\n")).toContain("may also be damaged");
  });
});
