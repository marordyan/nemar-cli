/**
 * The Zarr downloader's file-system rules (src/lib/zarr-download/fs-safe.ts), on a real
 * filesystem: nothing is written outside the version directory or in place, a verified file is
 * read-only and a replacement gets a new inode, and Windows' rename and delete retries run
 * (with `platform: "win32"` injected, the module's one injected seam) against a folder that really
 * refuses the operation until it is released.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FsSafeError,
  claimPath,
  newTmpPath,
  prepareDestination,
  removeWithRetry,
  renameIntoPlace,
  writeJsonAtomic,
} from "../src/lib/zarr-download/fs-safe";

let base = "";
let version = "";
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "zarr-fs-safe-"));
  version = join(base, "version");
  mkdirSync(version);
});
afterEach(() => {
  // A test may leave a folder unwritable.
  for (const dir of [version, join(version, "a")]) {
    try {
      chmodSync(dir, 0o755);
    } catch {
      // not there
    }
  }
  rmSync(base, { recursive: true, force: true });
});

async function writeVerified(dest: string, text: string): Promise<void> {
  const tmp = newTmpPath(version);
  writeFileSync(tmp, text);
  await renameIntoPlace(tmp, dest);
}

describe("paths", () => {
  test("an unsafe key is refused before anything is created", () => {
    for (const key of ["../x", "/abs/x", "a//b", "a/./b", "a\\b", "a/../../x", ""]) {
      expect(() => prepareDestination(version, key)).toThrow(FsSafeError);
    }
    expect(readdirSync(version)).toEqual([]);
  });

  test("a symbolic link that leaves the version directory is refused and nothing is made there", () => {
    const outside = join(base, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(version, "sub"));
    expect(() => prepareDestination(version, "sub/new/x.zarr/zarr.json")).toThrow(
      /symbolic link out of the download/,
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  test("a symbolic link at the destination, and a folder, are refused", () => {
    symlinkSync(join(base, "elsewhere"), join(version, "link"));
    expect(() => prepareDestination(version, "link")).toThrow(/symbolic link is in the way/);
    mkdirSync(join(version, "dir"));
    expect(() => prepareDestination(version, "dir")).toThrow(/folder is in the way/);
  });

  test("a temporary file that is a symbolic link is never renamed into place", async () => {
    const target = join(base, "target");
    writeFileSync(target, "x");
    const tmp = newTmpPath(version);
    symlinkSync(target, tmp);
    await expect(renameIntoPlace(tmp, join(version, "out"))).rejects.toThrow(FsSafeError);
  });

  test("a path over 259 characters is refused on Windows only", () => {
    const key = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}/${"g".repeat(60)}/x`;
    expect(() => prepareDestination(version, key, "win32")).toThrow(/longer than 259/);
    expect(prepareDestination(version, key, "linux")).toContain("x");
  });

  test("keys that differ only in case are refused", () => {
    const claimed = new Map<string, string>();
    claimPath(claimed, "sub-01/eeg/A.zarr/zarr.json");
    expect(() => claimPath(claimed, "sub-01/eeg/a.zarr/zarr.json")).toThrow(/differs only in case/);
    claimPath(claimed, "sub-01/eeg/b.zarr/zarr.json");
  });
});

describe("read-only and never in place", () => {
  test("a file at a final path is read-only and cannot be opened for writing", async () => {
    const dest = prepareDestination(version, "x.zarr/zarr.json");
    await writeVerified(dest, "verified");
    expect(statSync(dest).mode & 0o777).toBe(0o444);
    await expect(open(dest, "w")).rejects.toMatchObject({ code: "EACCES" });
    expect(readFileSync(dest, "utf8")).toBe("verified");
  });

  test("a replacement is a new inode: a hard link to the old file keeps the old bytes", async () => {
    const dest = prepareDestination(version, "x.zarr/zarr.json");
    await writeVerified(dest, "old bytes");
    const other = join(base, "other-version-link");
    linkSync(dest, other);
    const oldInode = statSync(dest).ino;
    await writeVerified(dest, "new bytes");
    expect(statSync(dest).ino).not.toBe(oldInode);
    expect(readFileSync(dest, "utf8")).toBe("new bytes");
    expect(readFileSync(other, "utf8")).toBe("old bytes");
    expect(statSync(other).ino).toBe(oldInode);
  });

  test("JSON is written through .nemar/tmp and left read-only, leaving no temporary file", async () => {
    await writeJsonAtomic(version, ".nemar/manifest.json", { a: 1 });
    await writeJsonAtomic(version, ".nemar/manifest.json", { a: 2 });
    const path = join(version, ".nemar/manifest.json");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ a: 2 });
    expect(statSync(path).mode & 0o777).toBe(0o444);
    expect(readdirSync(join(version, ".nemar/tmp"))).toEqual([]);
  });

  test("a failed rename leaves no temporary file from writeJsonAtomic", async () => {
    mkdirSync(join(version, "a"));
    chmodSync(join(version, "a"), 0o555);
    await expect(writeJsonAtomic(version, "a/doc.json", {})).rejects.toMatchObject({
      code: "EACCES",
    });
    expect(readdirSync(join(version, ".nemar/tmp"))).toEqual([]);
  });
});

describe("Windows retries", () => {
  /** Make `dir` refuse renames and deletes now, and allow them again after `ms`. */
  function holdFor(dir: string, ms: number): void {
    chmodSync(dir, 0o555);
    setTimeout(() => chmodSync(dir, 0o755), ms);
  }

  test("on Linux a refused rename fails at once", async () => {
    mkdirSync(join(version, "a"));
    const tmp = newTmpPath(version);
    writeFileSync(tmp, "x");
    holdFor(join(version, "a"), 150);
    await expect(renameIntoPlace(tmp, join(version, "a", "f"), "linux")).rejects.toMatchObject({
      code: "EACCES",
    });
    await Bun.sleep(200);
  });

  test("with win32 the rename is retried until the folder lets go", async () => {
    mkdirSync(join(version, "a"));
    const tmp = newTmpPath(version);
    writeFileSync(tmp, "held then renamed");
    holdFor(join(version, "a"), 150);
    await renameIntoPlace(tmp, join(version, "a", "f"), "win32");
    expect(readFileSync(join(version, "a", "f"), "utf8")).toBe("held then renamed");
    expect(statSync(join(version, "a", "f")).mode & 0o777).toBe(0o444);
  });

  test("with win32 a read-only file is replaced and deleted, after retries", async () => {
    mkdirSync(join(version, "a"));
    const dest = join(version, "a", "f");
    await writeVerified(dest, "first");
    const tmp = newTmpPath(version);
    writeFileSync(tmp, "second");
    await renameIntoPlace(tmp, dest, "win32");
    expect(readFileSync(dest, "utf8")).toBe("second");
    holdFor(join(version, "a"), 150);
    await removeWithRetry(dest, "win32");
    expect(readdirSync(join(version, "a"))).toEqual([]);
  });

  test("a delete on Linux is not retried", async () => {
    mkdirSync(join(version, "a"));
    const dest = join(version, "a", "f");
    await writeVerified(dest, "x");
    holdFor(join(version, "a"), 150);
    await expect(removeWithRetry(dest, "linux")).rejects.toMatchObject({ code: "EACCES" });
    await Bun.sleep(200);
  });

  test("retries stop: a folder that never lets go fails with its error", async () => {
    mkdirSync(join(version, "a"));
    const tmp = newTmpPath(version);
    writeFileSync(tmp, "x");
    chmodSync(join(version, "a"), 0o555);
    await expect(
      renameIntoPlace(tmp, join(version, "a", "f"), "win32", { delaysMs: [5, 5] }),
    ).rejects.toMatchObject({ code: "EACCES" });
  });

  test("an error that is not a held file is not retried", async () => {
    const tmp = newTmpPath(version);
    writeFileSync(tmp, "x");
    const started = Date.now();
    await expect(
      renameIntoPlace(tmp, join(version, "missing-folder", "f"), "win32", { delaysMs: [500, 500] }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(Date.now() - started).toBeLessThan(400);
  });
});
