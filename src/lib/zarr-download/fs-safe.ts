/**
 * Everything the Zarr downloader does to the disk, in one place, so no other module can write
 * a file in a way that breaks the guarantees:
 *
 *  - a path from `index.json` or a `zarr.json` is joined under the version directory only after
 *    {@link assertSafeStorePath} and a check that the deepest folder that exists resolves
 *    (through any symbolic link) inside it; neither the destination nor the temporary file may
 *    be a symbolic link;
 *  - **nothing is ever written in place.** A new or replacement file is written under
 *    `.nemar/tmp/` and renamed into place, so a replacement gets a new inode and never changes
 *    bytes another version shares through a hard link;
 *  - **a file is read-only once it is verified**: {@link renameIntoPlace} sets mode 0444 (the
 *    read-only attribute on Windows) before the rename. Folders stay writable;
 *  - on Windows a rename or delete can fail with EPERM, EACCES or EBUSY while a virus scanner or
 *    an indexer holds the file, and renaming over or deleting a read-only file fails, so both
 *    clear the attribute first and retry with backoff. `platform` is a parameter so a test can
 *    take that path on any machine;
 *  - paths over 259 characters are refused on Windows, and keys that differ only in case are
 *    refused ({@link claimPath}).
 */

import { randomUUID } from "node:crypto";
import {
  type Stats,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import {
  ZarrKeyDerivationError,
  assertSafeStorePath,
} from "../../../shared/contract/zarr-download.js";
import { caseCollision } from "../compute/download.js";

export class FsSafeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FsSafeError";
  }
}

/** Windows' MAX_PATH is 260 including the terminating NUL. */
export const WINDOWS_MAX_PATH = 259;

/** Where files are written before they are renamed into place, under the version directory. */
export const TMP_DIR = ".nemar/tmp";

const WINDOWS_RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);
const DEFAULT_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 800, 1600];

export interface RetryOptions {
  /** Waits between attempts; the operation is tried `delaysMs.length + 1` times. */
  delaysMs?: number[];
}

const codeOf = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;

/** Retry `op` with backoff while it fails with a code Windows raises for a file that is held. */
async function withWindowsRetry<T>(
  platform: NodeJS.Platform,
  op: () => T,
  options: RetryOptions | undefined,
): Promise<T> {
  const delays = options?.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return op();
    } catch (err) {
      const code = codeOf(err);
      if (platform !== "win32" || code === undefined || !WINDOWS_RETRYABLE.has(code)) throw err;
      if (attempt >= delays.length) throw err;
      await Bun.sleep(delays[attempt] as number);
    }
  }
}

const inside = (root: string, path: string): boolean =>
  path === root || path.startsWith(root + sep);

/** The deepest existing ancestor of `path` (a folder), `path` itself included. */
function deepestExisting(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Records `path` as claimed, or throws when an earlier claim names the same file on a
 *  case-insensitive or Unicode-normalising disk. */
export function claimPath(claimed: Map<string, string>, path: string): void {
  const earlier = caseCollision(claimed, path);
  if (earlier !== null) {
    throw new FsSafeError(`${path} differs only in case or normalisation from ${earlier}`);
  }
}

/**
 * The absolute path of `key` (a path under the version directory, such as
 * `sub-01/eeg/x.zarr/eeg_250hz/0/c/0/0` or `.nemar/manifest.json`), after every check; the
 * folders it needs are created. Throws {@link FsSafeError} for a key that is unsafe, a path
 * that leaves the version directory through a symbolic link, a symbolic link or a folder at
 * the destination, or (on Windows) a path that is too long.
 */
export function prepareDestination(
  versionDir: string,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string {
  try {
    assertSafeStorePath(key);
  } catch (err) {
    if (err instanceof ZarrKeyDerivationError) throw new FsSafeError(err.message);
    throw err;
  }
  const dest = join(versionDir, key);
  if (platform === "win32" && dest.length > WINDOWS_MAX_PATH) {
    throw new FsSafeError(`${key}: the path is longer than ${WINDOWS_MAX_PATH} characters`);
  }
  mkdirSync(versionDir, { recursive: true });
  const realRoot = realpathSync(versionDir);
  // Nothing is created until the deepest folder that exists already resolves inside the root.
  if (!inside(realRoot, realpathSync(deepestExisting(dirname(dest))))) {
    throw new FsSafeError(`${key}: the path goes through a symbolic link out of the download`);
  }
  mkdirSync(dirname(dest), { recursive: true });
  if (!inside(realRoot, realpathSync(dirname(dest)))) {
    throw new FsSafeError(`${key}: the path goes through a symbolic link out of the download`);
  }
  const there = lstatOrNull(dest);
  if (there?.isSymbolicLink()) throw new FsSafeError(`${key}: a symbolic link is in the way`);
  if (there?.isDirectory()) throw new FsSafeError(`${key}: a folder is in the way`);
  return dest;
}

/** A fresh path under `<versionDir>/.nemar/tmp/`; the folder is created and must be real. */
export function newTmpPath(versionDir: string): string {
  // The length rule is the destination's: a temporary name is short and is renamed away.
  return prepareDestination(versionDir, `${TMP_DIR}/${randomUUID()}`, "linux");
}

/**
 * Make `tmp` read-only and move it to `dest`, replacing what is there. The rename gives `dest`
 * the inode of `tmp`: a file another version shares through a hard link keeps its bytes.
 */
export async function renameIntoPlace(
  tmp: string,
  dest: string,
  platform: NodeJS.Platform = process.platform,
  options?: RetryOptions,
): Promise<void> {
  const source = lstatOrNull(tmp);
  if (source === null || source.isSymbolicLink() || !source.isFile()) {
    throw new FsSafeError("the temporary file is missing or not a plain file");
  }
  const there = lstatOrNull(dest);
  if (there?.isSymbolicLink()) throw new FsSafeError("a symbolic link is in the way");
  if (there?.isDirectory()) throw new FsSafeError("a folder is in the way");
  chmodSync(tmp, 0o444);
  await withWindowsRetry(
    platform,
    () => {
      // A read-only target cannot be renamed over on Windows; it can on Linux and macOS.
      if (platform === "win32" && there !== null) chmodSync(dest, 0o666);
      renameSync(tmp, dest);
    },
    options,
  );
}

/** Delete a file or, with `recursive`, a folder. On Windows the read-only attribute is cleared
 *  first and EPERM, EACCES and EBUSY are retried. A path that is not there is not an error. */
export async function removeWithRetry(
  path: string,
  platform: NodeJS.Platform = process.platform,
  options?: RetryOptions & { recursive?: boolean },
): Promise<void> {
  await withWindowsRetry(
    platform,
    () => {
      if (platform === "win32" && existsSync(path)) {
        try {
          chmodSync(path, 0o666);
        } catch {
          // Deleting it is what fails next, and is retried.
        }
      }
      rmSync(path, { force: true, recursive: options?.recursive === true });
    },
    options,
  );
}

/**
 * Write bytes the way every file is written: to `.nemar/tmp/`, then renamed to `relPath` under
 * the version directory (read-only, like every file the downloader makes).
 */
export async function writeBytesAtomic(
  versionDir: string,
  relPath: string,
  bytes: Uint8Array | string,
  platform: NodeJS.Platform = process.platform,
  options?: RetryOptions,
): Promise<void> {
  const dest = prepareDestination(versionDir, relPath, platform);
  const tmp = newTmpPath(versionDir);
  try {
    await Bun.write(tmp, bytes);
    await renameIntoPlace(tmp, dest, platform, options);
  } catch (err) {
    await removeWithRetry(tmp, platform, options).catch(() => undefined);
    throw err;
  }
}

/** {@link writeBytesAtomic} for a JSON document. */
export function writeJsonAtomic(
  versionDir: string,
  relPath: string,
  doc: unknown,
  platform: NodeJS.Platform = process.platform,
  options?: RetryOptions,
): Promise<void> {
  return writeBytesAtomic(versionDir, relPath, `${JSON.stringify(doc)}\n`, platform, options);
}
