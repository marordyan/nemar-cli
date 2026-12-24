/**
 * CLI update check
 *
 * Checks the npm registry for a newer version of nemar-cli and displays
 * a banner after command output.
 *
 * Strategy:
 * - If cache exists and is fresh (<24h): use cached result (no network call)
 * - If cache exists but is stale: use cached result, refresh in background
 * - If no cache exists (cold start): do a blocking fetch (up to 5s) so the
 *   user sees the update notice on their very first run
 *
 * Disable with NEMAR_NO_UPDATE_CHECK=1.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import nodePath, { join } from "node:path";
import chalk from "chalk";
import semver from "semver";
import {
  CLI_PACKAGE_NAME,
  type CliInstallMethod,
  cliUpdateCommand,
} from "../../shared/cli-update.js";
import { version as currentVersion } from "./version.js";

// Resolve the config dir lazily on each call so tests that set
// NEMAR_CONFIG_DIR in beforeAll aren't defeated by Bun's module cache
// pinning the value at first import (same hazard as src/lib/config.ts
// before #489 — see that file's getConfigDir for context).
function getConfigDir(): string {
  return process.env.NEMAR_CONFIG_DIR || join(homedir(), ".config", "nemar");
}
function getCacheFile(): string {
  return join(getConfigDir(), "update-check.json");
}
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NPM_URL = "https://registry.npmjs.org/nemar-cli/latest";
const FETCH_TIMEOUT_MS = 5000;

interface UpdateCache {
  checkedAt: number;
  latestVersion: string;
}

/**
 * Is `latest` actually newer than the running version?
 *
 * Compares with semver.gt() against the full current version, prerelease
 * suffix included. The comparator this replaced stripped the ENTIRE
 * prerelease suffix off the current version before comparing, so a stable
 * "0.9.15" release compared as merely EQUAL to a running "0.9.15-dev4" and
 * the update banner never fired for anyone on a -devN build -- a real
 * release is newer than a prerelease of the same X.Y.Z under semver
 * ordering, so that comparison should have come out true (#1163).
 * semver.gt() gets prerelease precedence right without any stripping.
 *
 * `latest` is guarded with semver.valid() because it can come from a cached
 * file on disk (readCache() only checks it's a string, not that it parses);
 * an invalid cached value degrades to "no update available" here rather than
 * throwing out of initUpdateCheck().
 *
 * Exported for direct unit testing as a supplement to the initUpdateCheck()
 * entry-point tests below (test/update-check.test.ts).
 */
export function isNewerVersion(latest: string): boolean {
  if (!semver.valid(latest)) return false;
  return semver.gt(latest, currentVersion);
}

function readCache(): UpdateCache | null {
  try {
    const cacheFile = getCacheFile();
    if (!existsSync(cacheFile)) return null;
    const raw = readFileSync(cacheFile, "utf-8");
    const data = JSON.parse(raw) as UpdateCache;
    if (typeof data.checkedAt !== "number" || typeof data.latestVersion !== "string") return null;
    return data;
  } catch (err) {
    if (process.env.VERBOSE) {
      process.stderr.write(
        `[update-check] Cache read failed: ${err instanceof Error ? err.message : err}\n`,
      );
    }
    return null;
  }
}

function writeCache(latestVersion: string): void {
  try {
    mkdirSync(getConfigDir(), { recursive: true });
    const cache: UpdateCache = { checkedAt: Date.now(), latestVersion };
    writeFileSync(getCacheFile(), JSON.stringify(cache));
  } catch (err) {
    if (process.env.VERBOSE) {
      process.stderr.write(
        `[update-check] Cache write failed: ${err instanceof Error ? err.message : err}\n`,
      );
    }
  }
}

async function fetchLatestVersion(): Promise<string | null> {
  try {
    const response = await fetch(NPM_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      if (process.env.VERBOSE) {
        process.stderr.write(`[update-check] npm registry returned HTTP ${response.status}\n`);
      }
      return null;
    }
    const data = (await response.json()) as { version?: string };
    return data.version ?? null;
  } catch (err) {
    if (process.env.VERBOSE) {
      process.stderr.write(
        `[update-check] Fetch failed: ${err instanceof Error ? err.message : err}\n`,
      );
    }
    return null;
  }
}

function refreshCacheInBackground(): void {
  fetchLatestVersion()
    .then((version) => {
      if (version) writeCache(version);
    })
    .catch((err) => {
      if (process.env.VERBOSE) {
        process.stderr.write(
          `[update-check] Background refresh failed: ${err instanceof Error ? err.message : err}\n`,
        );
      }
    });
}

/** The path functions of one platform: `node:path` itself, or its `win32` or `posix` member. */
type PathRules = Pick<typeof nodePath, "relative" | "isAbsolute" | "sep">;

/** The real path of `path`, or the path as given when it cannot be resolved. */
function realPathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // A path that does not resolve (deleted while running, a directory that was never made)
    // still names its directories, which is all the detection reads.
    return path;
  }
}

/**
 * Is `path` inside the directory `dir`? Decided by `relative`, not by comparing text, so a
 * sibling whose name starts the same way is outside, and on Windows a difference in the case of
 * a drive letter or a directory does not put a path outside.
 */
function isInsideDir(path: string, dir: string, p: PathRules): boolean {
  if (!dir) return false;
  const rel = p.relative(dir, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

/**
 * How an installation at `scriptPath` is updated, given the directories Bun installs into.
 *
 * - npm: the path lies under `lib/node_modules/nemar-cli/` or `npm/node_modules/nemar-cli/`
 *   (npm's global directory on Unix and on Windows) and is not inside one of Bun's directories.
 * - bun: a global Bun install, and anything not recognized (a source checkout, a compiled
 *   binary, an npx cache, a project's own `node_modules`), because the Bun command works
 *   wherever Bun is, and the CLI runs on Bun. Naming npm for a path that only looks like it
 *   would send a person to a package manager they may not have.
 *
 * The bunx rule is `detectInstallMethod`'s and comes first. Exported for the unit rows in
 * test/update-check.test.ts that need another platform's path rules; `p` is the platform's own
 * everywhere else.
 */
export function installMethodForPath(
  scriptPath: string,
  bunDirs: string[],
  p: PathRules = nodePath,
): CliInstallMethod {
  const parts = scriptPath.split(p.sep);
  let at = -1;
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === "node_modules" && parts[i + 1] === CLI_PACKAGE_NAME) at = i;
  }
  if (at === -1) return "bun";
  if (bunDirs.some((dir) => isInsideDir(scriptPath, dir, p))) return "bun";
  const parent = at > 0 ? parts[at - 1] : "";
  return parent === "lib" || parent === "npm" ? "npm" : "bun";
}

/**
 * How this CLI was installed, read from the running script's path: bunx when the path names bunx
 * or Bun's cache, otherwise what `installMethodForPath` says of the script's real path. Bun's
 * directories are `BUN_INSTALL`, `BUN_INSTALL_GLOBAL_DIR` (a moved global directory) and `.bun`
 * in the home directory, each as given and as resolved.
 */
export function detectInstallMethod(): CliInstallMethod {
  const argv1 = process.argv[1] || "";
  if (argv1.includes("bunx") || argv1.includes(".cache/bun")) return "bunx";
  if (!argv1) return "bun";

  const bunDirs = [
    process.env.BUN_INSTALL || "",
    process.env.BUN_INSTALL_GLOBAL_DIR || "",
    join(homedir(), ".bun"),
  ]
    .filter((dir) => dir !== "")
    .flatMap((dir) => [dir, realPathOr(dir)]);
  return installMethodForPath(realPathOr(argv1), bunDirs);
}

/**
 * Initialize the update check. Returns the latest version if an update is
 * available, or null. On cold start (no cache), does a blocking fetch
 * (up to 5s) so the user sees the notice on their first run.
 */
export async function initUpdateCheck(): Promise<string | null> {
  if (process.env.NEMAR_NO_UPDATE_CHECK === "1") return null;

  const cache = readCache();

  if (cache) {
    const isFresh = Date.now() - cache.checkedAt < CACHE_TTL_MS;
    if (!isFresh) {
      refreshCacheInBackground();
    }
    return isNewerVersion(cache.latestVersion) ? cache.latestVersion : null;
  }

  // Cold start: no cache exists. Do a blocking fetch so the user sees
  // the update notice on their very first run.
  if (process.env.VERBOSE) {
    process.stderr.write("[update-check] First run, checking for updates...\n");
  }
  const latestVersion = await fetchLatestVersion();
  if (latestVersion) {
    writeCache(latestVersion);
    return isNewerVersion(latestVersion) ? latestVersion : null;
  }

  return null;
}

let bannerPrinted = false;

/**
 * Print update available banner to stderr (keeps stdout clean for piping).
 * Idempotent; only prints once per process.
 */
export function printUpdateBanner(latestVersion: string): void {
  if (bannerPrinted) return;
  bannerPrinted = true;

  const cmd = cliUpdateCommand(detectInstallMethod());
  const border = chalk.yellow("\u2500".repeat(50));
  const lines = [
    "",
    border,
    `${chalk.yellow("  Update available: ")}${chalk.dim(currentVersion)} -> ${chalk.green(latestVersion)}`,
    `${chalk.yellow("  Run: ")}${chalk.cyan(cmd)}`,
    border,
    "",
  ].join("\n");
  process.stderr.write(lines);
}
