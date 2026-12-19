/**
 * Gate G3c, `--update --prune` (epic #20, phase 3.3): old versions are kept unless pruned, and
 * pruned only when the new version is complete and covers them; the warning counts only what
 * the deletion really frees (files shared by hard link with the new version free nothing); a
 * version is retired in one rename before it is deleted, so it is never left half-deleted; and
 * the dataset's download lock keeps prune away from another downloader.
 *
 * Real files, real hard links, the real S3 stand-in; needs `uv` (zarr-python 3).
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ZarrLockError, acquireDownloadLock } from "../src/lib/zarr-download/lock";
import type { PrunePlan } from "../src/lib/zarr-download/run";
import { ID, STORES, createHarness, ready } from "./helpers/zarr-download-harness";
import { V2_UPDATED, reconvert } from "./helpers/zarr-versions";

const h = createHarness();
const [S1, S2, S3] = STORES as [(typeof STORES)[0], (typeof STORES)[0], (typeof STORES)[0]];
const versions = () => readdirSync(join(h.root, ID, "zarr")).sort();
const retired = () => {
  const dir = join(h.root, ID, ".nemar/retired");
  return existsSync(dir) ? readdirSync(dir) : [];
};

/** A `confirmPrune` that records what it was shown and answers `answer`. */
function asks(answer: boolean) {
  const shown: PrunePlan[] = [];
  return {
    shown,
    confirmPrune: (plan: PrunePlan) => {
      shown.push(plan);
      return answer;
    },
  };
}

const filesOf = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));

describe.skipIf(!ready)("--update without --prune", () => {
  test("keeps every old version", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const w = await h.run({ mode: "update" });
    expect(w.prune).toBeNull();
    expect(versions()).toEqual([v1.versionId, w.versionId].sort());
    expect(existsSync(join(v1.versionDir, S1.zarr))).toBe(true);
  });
});

describe.skipIf(!ready)("--update --prune", () => {
  test("removes the old version after the new one is complete, and the space excludes shared files", async () => {
    const v1 = await h.run();
    // What deleting V frees: everything except the chunk files W takes over by hard link.
    const linked = (f: string) =>
      [S1.zarr, S3.zarr].some((z) => f.includes(`/${z}/`) && f.includes("/c/"));
    const expected = filesOf(v1.versionDir)
      .filter((f) => !linked(f))
      .reduce((n, f) => n + lstatSync(f).size, 0);
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const { shown, confirmPrune } = asks(true);
    const w = await h.run({ mode: "update", prune: true, confirmPrune });
    expect(w).toMatchObject({ outcome: "complete", status: "complete" });
    expect(shown.length).toBe(1);
    expect(shown[0]).toMatchObject({ newVersion: w.versionId });
    expect(shown[0]?.versions.map((v) => v.version)).toEqual([v1.versionId]);
    expect(shown[0]?.versions[0]?.bytesFreed).toBe(expected);
    expect(w.prune).toMatchObject({
      requested: true,
      ran: true,
      declined: false,
      removed: [{ version: v1.versionId, bytesFreed: expected }],
      kept: [],
      bytesFreed: expected,
      retiredRemaining: [],
    });
    expect(versions()).toEqual([w.versionId]);
    expect(retired()).toEqual([]);
    // What W shared with V is still there, and still correct.
    h.expectIdenticalToServer(w.versionDir);
    expect(h.manifestOf(w.versionDir).status).toBe("complete");
  });

  test("declining at the question deletes nothing, and the run still succeeds", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const { shown, confirmPrune } = asks(false);
    const w = await h.run({ mode: "update", prune: true, confirmPrune });
    expect(shown.length).toBe(1);
    expect(w.outcome).toBe("complete");
    expect(w.prune).toMatchObject({ ran: false, declined: true, removed: [] });
    expect(versions()).toEqual([v1.versionId, w.versionId].sort());
  });

  test("with no one to ask, nothing is deleted", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const w = await h.run({ mode: "update", prune: true });
    expect(w.prune).toMatchObject({ ran: false, declined: true });
    expect(versions()).toContain(v1.versionId);
  });

  test("a version that is not complete is not pruned, and the old one is kept", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    for (const k of h.chunkKeys(S2.zarr)) {
      h.stand.fault(`${ID}/zarr/${S2.zarr}/${k}`, { kind: "status", status: 503 });
    }
    const { shown, confirmPrune } = asks(true);
    const w = await h.run({ mode: "update", prune: true, confirmPrune });
    expect(w.outcome).toBe("failed");
    expect(shown).toEqual([]);
    expect(w.prune?.removed).toEqual([]);
    expect(w.prune?.kept[0]?.reason).toContain("is not complete");
    expect(versions()).toContain(v1.versionId);
  });

  describe("coverage", () => {
    test("a 1-subject update over a full version keeps it and says why", async () => {
      const v1 = await h.run();
      reconvert(h.stand, h.src, { changed: [S1.zarr] });
      const { shown, confirmPrune } = asks(true);
      const w = await h.run({
        mode: "update",
        prune: true,
        confirmPrune,
        selection: { filters: { subjects: "sub-01" } },
      });
      expect(w.outcome).toBe("complete");
      expect(shown).toEqual([]);
      expect(w.prune?.kept).toEqual([
        {
          version: v1.versionId,
          reason: expect.stringContaining(
            `the new version ${w.versionId} does not yet hold the whole recorded selection (this run updated only part of it); run \`--update\` without filters, then \`--prune\``,
          ),
        },
      ]);
      // The filtered run did all of its work, but the version holds only part of what is kept.
      expect(w.status).toBe("in_progress");
      expect(versions()).toContain(v1.versionId);
    });

    test("a --level0-only update does not prune a full version", async () => {
      const v1 = await h.run();
      reconvert(h.stand, h.src, {});
      const { shown, confirmPrune } = asks(true);
      const w = await h.run({ mode: "update", prune: true, confirmPrune, level0Only: true });
      expect(w.outcome).toBe("complete");
      expect(shown).toEqual([]);
      expect(w.prune?.kept[0]?.reason).toContain("does not yet hold the whole recorded selection");
      expect(w.status).toBe("in_progress");
      expect(versions()).toContain(v1.versionId);
    });

    test("a full update does prune a --level0-only version", async () => {
      const v1 = await h.run({ level0Only: true });
      reconvert(h.stand, h.src, {});
      const { confirmPrune } = asks(true);
      // No option: the recorded selection (level 0 only) is re-applied, which covers it.
      const w = await h.run({ mode: "update", prune: true, confirmPrune });
      expect(w.prune?.removed.map((v) => v.version)).toEqual([v1.versionId]);
    });

    test("--update with no filters re-applies the recorded selection, then prunes", async () => {
      const v1 = await h.run({ selection: { filters: { subjects: "sub-01,sub-02" } } });
      reconvert(h.stand, h.src, { changed: [S2.zarr] });
      const { confirmPrune } = asks(true);
      const w = await h.run({ mode: "update", prune: true, confirmPrune });
      expect(w.stores.map((s) => s.zarr).sort()).toEqual([S1.zarr, S2.zarr]);
      expect(w.prune?.removed.map((v) => v.version)).toEqual([v1.versionId]);
      expect(versions()).toEqual([w.versionId]);
    });

    test("coverage sees the union of a selection that a re-run added to", async () => {
      const v1 = await h.run({ selection: { filters: { subjects: "sub-01" } } });
      await h.run({ selection: { filters: { subjects: "sub-02" } } });
      reconvert(h.stand, h.src, { changed: [S2.zarr] });
      // A 1-subject update does not cover the union.
      const kept = await h.run({
        mode: "update",
        prune: true,
        confirmPrune: asks(true).confirmPrune,
        selection: { filters: { subjects: "sub-01" } },
      });
      expect(kept.prune?.kept[0]?.reason).toContain(
        "does not yet hold the whole recorded selection",
      );
      expect(versions()).toContain(v1.versionId);
    });

    test("an update that re-applies the union covers it and prunes", async () => {
      const v1 = await h.run({ selection: { filters: { subjects: "sub-01" } } });
      await h.run({ selection: { filters: { subjects: "sub-02" } } });
      reconvert(h.stand, h.src, { changed: [S2.zarr] });
      const w = await h.run({ mode: "update", prune: true, confirmPrune: asks(true).confirmPrune });
      expect(w.stores.map((s) => s.zarr).sort()).toEqual([S1.zarr, S2.zarr]);
      expect(w.prune?.removed.map((v) => v.version)).toEqual([v1.versionId]);
    });

    test("a store removed upstream does not block", async () => {
      const v1 = await h.run();
      reconvert(h.stand, h.src, { removed: [S3.zarr] });
      const { confirmPrune } = asks(true);
      const w = await h.run({ mode: "update", prune: true, confirmPrune });
      expect(w.stores.map((s) => s.zarr).sort()).toEqual([S1.zarr, S2.zarr]);
      expect(w.prune?.removed.map((v) => v.version)).toEqual([v1.versionId]);
      expect(versions()).toEqual([w.versionId]);
    });
  });
});

describe.skipIf(!ready)("prune that cannot retire a version", () => {
  test.skipIf(process.getuid?.() === 0)(
    "a retired folder that cannot be written keeps the version, and the finished download is still reported",
    async () => {
      const v1 = await h.run();
      reconvert(h.stand, h.src, { changed: [S2.zarr] });
      const dir = join(h.root, ID, ".nemar/retired");
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o555);
      try {
        const w = await h.run({
          mode: "update",
          prune: true,
          confirmPrune: asks(true).confirmPrune,
        });
        expect(w.outcome).toBe("complete");
        expect(w.status).toBe("complete");
        expect(w.prune?.removed).toEqual([]);
        expect(w.prune?.kept).toEqual([
          { version: v1.versionId, reason: expect.stringMatching(/^could not be retired \(E/) },
        ]);
        expect(versions()).toContain(v1.versionId);
        h.expectIdenticalToServer(w.versionDir);
      } finally {
        chmodSync(dir, 0o755);
      }
    },
  );
});

describe.skipIf(!ready)("versions newer than the live one", () => {
  test("are neither a reuse source nor a prune candidate", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const newer = await h.run({ mode: "update" });
    // The dataset is rolled back to a version between the two.
    reconvert(h.stand, h.src, {
      changed: [S3.zarr],
      updated_utc: "2026-12-10T12:00:00Z",
      source_commit: "c".repeat(40),
    });
    const w = await h.run({ mode: "update", prune: true, confirmPrune: asks(true).confirmPrune });
    expect(w.versionId).not.toBe(newer.versionId);
    expect(w.versionId < newer.versionId).toBe(true);
    expect(w.previousVersion).toBe(v1.versionId);
    expect(w.reuse.fromVersion).toBe(v1.versionId);
    expect(w.prune?.removed.map((v) => v.version)).toEqual([v1.versionId]);
    expect(w.prune?.kept).toEqual([]);
    expect(versions()).toEqual([w.versionId, newer.versionId].sort());
  });

  test("--resume with only a newer folder names it in the refusal", async () => {
    const newer = await h.run();
    // Rolled back to a version older than the only one on disk.
    reconvert(h.stand, h.src, {
      changed: [S3.zarr],
      updated_utc: "2000-01-01T00:00:00Z",
      source_commit: "d".repeat(40),
    });
    const err = await h.run({ mode: "resume" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("There is no download");
    expect(err.message).toContain(newer.versionId);
    expect(versions()).toEqual([newer.versionId]);
  });
});

describe.skipIf(!ready)("prune and the download lock", () => {
  test("while another downloader holds the lock the prune run is refused, and nothing is deleted", async () => {
    const v1 = await h.run();
    reconvert(h.stand, h.src, { changed: [S2.zarr] });
    const lock = await acquireDownloadLock({
      root: h.root,
      datasetId: ID,
      command: "another downloader",
    });
    try {
      const { shown, confirmPrune } = asks(true);
      const err = await h.run({ mode: "update", prune: true, confirmPrune }).catch((e) => e);
      expect(err).toBeInstanceOf(ZarrLockError);
      expect(err.message).toContain("another downloader");
      expect(shown).toEqual([]);
      expect(versions()).toEqual([v1.versionId]);
    } finally {
      lock.release();
    }
  });
});

const root = process.getuid?.() === 0;
describe.skipIf(!ready)("a version that cannot be deleted", () => {
  // Root can delete anything, so no file can be made undeletable for it: skipped, visibly.
  test.skipIf(root)(
    "Windows (platform injected): the remains stay in .nemar/retired/, never in the version folder, and the next run removes them",
    async () => {
      const v1 = await h.run();
      reconvert(h.stand, h.src, { changed: [S2.zarr] });
      // A folder that cannot be written to keeps its files from being deleted: the stand-in for
      // a file held open on Windows.
      const held = join(v1.versionDir, S3.zarr);
      chmodSync(held, 0o555);
      const { confirmPrune } = asks(true);
      try {
        const w = await h.run({ mode: "update", prune: true, confirmPrune, platform: "win32" });
        expect(w.outcome).toBe("complete");
        // The version is out of `zarr/` in one step, however far the deletion got.
        expect(versions()).toEqual([w.versionId]);
        expect(retired().length).toBe(1);
        expect(retired()[0]).toStartWith(v1.versionId);
        expect(w.prune).toMatchObject({ ran: true });
        expect(w.prune?.retiredRemaining.length).toBe(1);
        expect(w.notes.join("\n")).toContain("the next run retries it");
        // Nothing half-deleted is readable as a version any more.
        expect(existsSync(v1.versionDir)).toBe(false);
      } finally {
        for (const r of retired()) {
          chmodSync(join(h.root, ID, ".nemar/retired", r, S3.zarr), 0o755);
        }
      }
      // The next writing run retries the deletion.
      const next = await h.run({ platform: "win32" });
      expect(next.retired).toEqual({ cleaned: 1, remaining: [] });
      expect(retired()).toEqual([]);
    },
    30_000,
  );
});
