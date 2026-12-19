/**
 * Gate G3c, links that fail after the probe passed (epic #20, phase 3.3). The downloader plans
 * with a probe of hard links, but a link can still fail: a store directory on another
 * filesystem (EXDEV), a link-count limit (EMLINK), a rule on one file (EPERM). Before any copy
 * the free-space check is re-run with the copy bytes added; if the copies fit they are made
 * (tmp, size and hash against the record, read-only, rename); if not, nothing is copied and the
 * run stops as a space failure naming the extra space needed.
 *
 * The real EXDEV needs a second filesystem (tmpfs at /dev/shm against the test disk) and is
 * skipped, visibly, where there is none. EMLINK, EPERM and the Windows paths go through the
 * downloader's link-function seam (`link`, injected like `platform`): the link is real
 * (`linkSync`) except where the test makes it fail.
 */

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ID, STORES, createHarness, ready } from "./helpers/zarr-download-harness";
import { inodeOf, reconvert } from "./helpers/zarr-versions";

const h = createHarness();
const [S1, S2, S3] = STORES as [(typeof STORES)[0], (typeof STORES)[0], (typeof STORES)[0]];

const chunkFiles = (dir: string, zarr: string) =>
  readdirSync(join(dir, zarr), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && `${e.parentPath}/${e.name}`.includes("/c/"))
    .map((e) => join(e.parentPath, e.name))
    .sort();

/** A link function that fails like `code` for the files `when` picks (never the probe's). */
const failingLink =
  (code: string, when: (source: string, nth: number) => boolean) =>
  (source: string, target: string): void => {
    if (!source.includes("/.nemar/tmp/probe-") && when(source, ++failingLink.calls)) {
      throw Object.assign(new Error(`${code}: link`), { code });
    }
    linkSync(source, target);
  };
failingLink.calls = 0;

/** V on disk (complete), the dataset re-converted without a change, and a free-space figure. */
async function versionAndUpdateSetup() {
  const v1 = await h.run();
  reconvert(h.stand, h.src, {});
  failingLink.calls = 0;
  return v1;
}

describe.skipIf(!ready)("a link fails although the probe passed", () => {
  test("a systematic error (EPERM) counts every remaining reused file as a copy, after a space re-check", async () => {
    const v1 = await versionAndUpdateSetup();
    const asked: number[] = [];
    const w = await h.run({
      mode: "update",
      jobs: 1,
      freeBytes: () => {
        asked.push(1);
        return 1e12;
      },
      link: failingLink("EPERM", () => true),
    });
    expect(w).toMatchObject({ outcome: "complete", status: "complete" });
    expect(w.reuse).toMatchObject({ linkFailure: "EPERM", filesLinked: 0, copiesRejected: 0 });
    const chunks = [S1, S2, S3].flatMap((s) => chunkFiles(w.versionDir, s.zarr));
    expect(w.reuse.filesCopied).toBe(chunks.length);
    // The free space was asked at planning, and again when the first link failed.
    expect(asked.length).toBe(2);
    expect(w.notes.join("\n")).toMatch(
      /Hard links failed \(EPERM\); copying [\d.]+ [kMG]?B of reused files/,
    );
    // A copy is a new file: its own inode, read-only, byte-identical.
    for (const f of chunks) {
      expect(inodeOf(f)).not.toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
      expect(statSync(f).nlink).toBe(1);
      expect(statSync(f).mode & 0o777).toBe(0o444);
    }
    h.expectIdenticalToServer(w.versionDir);
    expect(h.tmpLeft(w.versionDir)).toEqual([]);
  });

  test("EMLINK on one file counts only that store's remaining files as copies", async () => {
    const v1 = await versionAndUpdateSetup();
    let inS2 = 0;
    const w = await h.run({
      mode: "update",
      jobs: 1,
      freeBytes: () => 1e12,
      // The third link of sub-02 hits the link-count limit.
      link: failingLink("EMLINK", (source) => source.includes(S2.zarr) && ++inS2 === 3),
    });
    expect(w.outcome).toBe("complete");
    const s2 = chunkFiles(w.versionDir, S2.zarr);
    expect(w.reuse.linkFailure).toBe("EMLINK");
    expect(w.reuse.filesCopied).toBe(s2.length - 2);
    // sub-01 and sub-03 are all links; sub-02 has two links then copies.
    for (const z of [S1.zarr, S3.zarr]) {
      for (const f of chunkFiles(w.versionDir, z)) {
        expect(inodeOf(f), f).toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
      }
    }
    const linked = s2.filter((f) => inodeOf(f) === inodeOf(f.replace(w.versionDir, v1.versionDir)));
    expect(linked.length).toBe(2);
    expect(w.reuse.filesLinked).toBe(
      chunkFiles(w.versionDir, S1.zarr).length + chunkFiles(w.versionDir, S3.zarr).length + 2,
    );
    for (const f of s2.filter((x) => !linked.includes(x))) {
      expect(statSync(f).mode & 0o777).toBe(0o444);
    }
    expect(w.notes.filter((n) => n.startsWith("Hard links failed (EMLINK)")).length).toBe(1);
    h.expectIdenticalToServer(w.versionDir);
  });

  test("two stores that hit EMLINK are checked together: room for one store's copies is not enough", async () => {
    const v1 = await versionAndUpdateSetup();
    const bytesOf = (z: string) =>
      chunkFiles(v1.versionDir, z).reduce((n, f) => n + statSync(f).size, 0);
    const b1 = bytesOf(S1.zarr);
    const b2 = bytesOf(S2.zarr);
    let asked = 0;
    const w = await h.run({
      mode: "update",
      // Every file at once, so a store that switched to copying still has files to copy when
      // the next one switches.
      jobs: 64,
      // The plan and the first switch (sub-01 alone) see room; the second sees room for
      // sub-02's copies and about half of sub-01's, but not both.
      freeBytes: () => (++asked <= 2 ? 1e12 : Math.ceil((b2 + b1 / 2) * 1.1)),
      link: failingLink("EMLINK", (source) => source.includes(S1.zarr) || source.includes(S2.zarr)),
    });
    expect(w).toMatchObject({ outcome: "failed", outOfSpace: true });
    expect(w.reuse.linkFailure).toBe("EMLINK");
    expect(w.reuse.extraSpaceNeeded).toBeGreaterThan(0);
    expect(w.errors.join("\n")).toMatch(/Hard links failed \(EMLINK\) and copying/);
  });

  test("with too little room for the copies nothing is copied, the run stops as a space failure naming the extra space, and a later run continues", async () => {
    const v1 = await versionAndUpdateSetup();
    let asked = 0;
    // Room for the plan, none for the copies by the time the first link fails.
    const w = await h.run({
      mode: "update",
      jobs: 1,
      freeBytes: () => (++asked === 1 ? 1e12 : 1000),
      link: failingLink("EXDEV", () => true),
    });
    expect(w).toMatchObject({ outcome: "failed", outOfSpace: true });
    expect(w.reuse.filesCopied).toBe(0);
    expect(w.reuse.linkFailure).toBe("EXDEV");
    expect(w.reuse.extraSpaceNeeded).toBeGreaterThan(0);
    expect(w.errors.join("\n")).toMatch(
      /Hard links failed \(EXDEV\) and copying [\d.]+ [kMG]?B of reused files needs about [\d.]+ [kMG]?B more space than is free/,
    );
    expect(w.notes.join("\n")).toContain("Free that space");
    // No chunk was written, and no store is flagged.
    expect(
      readdirSync(w.versionDir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile() && `${e.parentPath}/${e.name}`.includes("/c/"))
        .map((e) => e.name),
    ).toEqual([]);
    expect(h.manifestOf(w.versionDir).status).not.toBe("complete");
    for (const s of h.manifestOf(w.versionDir).stores) {
      expect(s.state).not.toBe("complete");
      expect(s.level0_complete).not.toBe(true);
    }
    expect(h.tmpLeft(w.versionDir)).toEqual([]);

    // Space freed (here: the links work again): the next run continues the same version.
    const next = await h.run({ mode: "update" });
    expect(next).toMatchObject({ outcome: "complete", versionId: w.versionId });
    expect(next.reuse.filesLinked).toBeGreaterThan(0);
    for (const f of chunkFiles(next.versionDir, S1.zarr)) {
      expect(inodeOf(f)).toBe(inodeOf(f.replace(next.versionDir, v1.versionDir)));
    }
  });

  test("when the probe itself fails the copies are counted from the start and the size report says so", async () => {
    await versionAndUpdateSetup();
    let seen: { copiedBytes: number } | null = null;
    const w = await h.run({
      mode: "update",
      freeBytes: () => 1e12,
      link: () => {
        throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      },
      beforeDownload: (size) => {
        seen = size;
        return true;
      },
    });
    expect(w.outcome).toBe("complete");
    expect((seen as unknown as { copiedBytes: number }).copiedBytes).toBeGreaterThan(0);
    expect(w.reuse.linkFailure).toBe("EXDEV");
    expect(w.reuse.filesLinked).toBe(0);
    expect(w.reuse.filesCopied).toBeGreaterThan(0);
  });

  test("Windows (platform injected): a link that fails falls back to a copy, and the copy is read-only", async () => {
    const v1 = await versionAndUpdateSetup();
    const w = await h.run({
      mode: "update",
      platform: "win32",
      freeBytes: () => 1e12,
      link: failingLink("EPERM", () => true),
    });
    expect(w.outcome).toBe("complete");
    expect(w.reuse.filesCopied).toBeGreaterThan(0);
    for (const f of chunkFiles(w.versionDir, S1.zarr)) {
      expect(statSync(f).mode & 0o777).toBe(0o444);
      expect(inodeOf(f)).not.toBe(inodeOf(f.replace(w.versionDir, v1.versionDir)));
    }
    h.expectIdenticalToServer(w.versionDir);
  });

  test("a copy is checked against its record: a damaged source is fetched instead, unless --no-verify", async () => {
    const v1 = await versionAndUpdateSetup();
    const rel = join(S1.zarr, h.level0Chunk(S1.zarr));
    const source = join(v1.versionDir, rel);
    // Damage that keeps the size and the mtime, so the older version still trusts the file.
    const before = statSync(source);
    const bytes = readFileSync(source);
    bytes[5] = (bytes[5] as number) ^ 0xff;
    chmodSync(source, 0o644);
    writeFileSync(source, bytes);
    utimesSync(source, before.atime, before.mtime);
    chmodSync(source, 0o444);
    const w = await h.run({
      mode: "update",
      freeBytes: () => 1e12,
      link: failingLink("EXDEV", () => true),
    });
    expect(w.outcome).toBe("complete");
    expect(w.reuse.copiesRejected).toBe(1);
    h.expectIdenticalToServer(w.versionDir);
    expect(readFileSync(join(w.versionDir, rel)).equals(bytes)).toBe(false);
    // --no-verify keeps the size check only: the damaged bytes arrive.
    rmSync(w.versionDir, { recursive: true, force: true });
    failingLink.calls = 0;
    const loose = await h.run({
      mode: "update",
      verify: false,
      freeBytes: () => 1e12,
      link: failingLink("EXDEV", () => true),
    });
    expect(loose.reuse.copiesRejected).toBe(0);
    expect(readFileSync(join(loose.versionDir, rel)).equals(bytes)).toBe(true);
  });
});

// A real EXDEV: a store folder of the older version lives on tmpfs, the rest of it on the test
// disk, so the probe (between the two `.nemar/tmp/` folders) passes and the link of that store's
// files fails. Skipped, visibly, where no second filesystem exists.
const shm = "/dev/shm";
const haveSecondFilesystem = ((): boolean => {
  try {
    return statSync(shm).dev !== statSync(tmpdir()).dev;
  } catch {
    return false;
  }
})();

describe.skipIf(!ready)("a real EXDEV", () => {
  test.skipIf(!haveSecondFilesystem)(
    "a store folder on another filesystem switches the run to copies, re-checks the space first, then copies and reports it",
    async () => {
      const v1 = await h.run();
      const away = mkdtempSync(join(shm, "nemar-exdev-"));
      try {
        // Move sub-01's folder to tmpfs and leave a symbolic link in its place.
        const folder = join(v1.versionDir, "sub-01");
        cpSync(folder, join(away, "sub-01"), { recursive: true, preserveTimestamps: true });
        rmSync(folder, { recursive: true });
        symlinkSync(join(away, "sub-01"), folder);
        expect(statSync(join(away, "sub-01")).dev).not.toBe(statSync(v1.versionDir).dev);
        reconvert(h.stand, h.src, {});
        const asked: number[] = [];
        const w = await h.run({
          mode: "update",
          jobs: 1,
          freeBytes: () => {
            asked.push(1);
            return 1e12;
          },
        });
        expect(w.outcome).toBe("complete");
        expect(w.reuse.linkFailure).toBe("EXDEV");
        expect(w.reuse.filesCopied).toBeGreaterThan(0);
        expect(asked.length).toBe(2);
        for (const z of [S1.zarr, S2.zarr, S3.zarr]) {
          for (const f of chunkFiles(w.versionDir, z)) {
            expect(statSync(f).mode & 0o777).toBe(0o444);
          }
        }
        for (const f of chunkFiles(w.versionDir, S1.zarr)) expect(statSync(f).nlink).toBe(1);
        h.expectIdenticalToServer(w.versionDir);
      } finally {
        rmSync(away, { recursive: true, force: true });
      }
    },
  );
});
