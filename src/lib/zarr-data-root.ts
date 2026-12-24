/**
 * Where downloaded Zarr copies live (ADR 0185): `--data-root` flag, then the
 * `NEMAR_ZARR_DATA_ROOT` environment variable, then the machine-wide
 * `zarrDataRoot` in config.json. A flag or the variable never writes config;
 * only `nemar zarr data-root <dir>` does.
 */

import { constants, accessSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const NEMAR_ZARR_DATA_ROOT_ENV = "NEMAR_ZARR_DATA_ROOT";

export type DataRootSource = "flag" | "env" | "config";
export interface ResolvedDataRoot {
  path: string;
  source: DataRootSource;
}

export class DataRootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataRootError";
  }
}

/** Expand a leading `~` and require an absolute path; throws {@link DataRootError}. */
export function normalizeDataRoot(raw: string): string {
  const trimmed = raw.trim();
  const expanded =
    trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/")
        ? join(homedir(), trimmed.slice(2))
        : trimmed;
  if (!isAbsolute(expanded)) {
    throw new DataRootError(`The data root must be an absolute path (got "${raw}").`);
  }
  return resolve(expanded);
}

/** The root in effect, or null when none is set anywhere. Empty values count as unset. */
export function resolveDataRoot(sources: {
  flag?: string;
  env?: string;
  config?: string;
  /** Names the config file in the error for a bad saved root. */
  configPath?: string;
}): ResolvedDataRoot | null {
  const ordered: [DataRootSource, string | undefined][] = [
    ["flag", sources.flag],
    ["env", sources.env],
    ["config", sources.config],
  ];
  for (const [source, value] of ordered) {
    if (!value?.trim()) continue;
    try {
      return { path: normalizeDataRoot(value), source };
    } catch (err) {
      if (!(err instanceof DataRootError)) throw err;
      const where =
        source === "flag"
          ? "the --data-root flag"
          : source === "env"
            ? `${NEMAR_ZARR_DATA_ROOT_ENV}`
            : `the saved data root in ${sources.configPath ?? "the config file"}`;
      throw new DataRootError(`${where} is not an absolute path: ${value}`);
    }
  }
  return null;
}

/**
 * The root a reader serves from, checked once at startup: null when none is set anywhere. A root
 * that is set but cannot be used throws {@link DataRootError} naming the value, where it came
 * from, what is wrong and how to fix it, so that it is never silently read around.
 */
export function resolveReadableDataRoot(sources: {
  flag?: string;
  env?: string;
  config?: string;
}): ResolvedDataRoot | null {
  const set = (
    [
      ["flag", sources.flag, "--data-root"],
      ["env", sources.env, NEMAR_ZARR_DATA_ROOT_ENV],
      ["config", sources.config, "config `zarrDataRoot`"],
    ] as const
  ).find(([, value]) => value?.trim());
  if (!set) return null;
  const [source, value, name] = set as [DataRootSource, string, string];
  const refuse = (wrong: string): never => {
    throw new DataRootError(
      `The data root "${value}" from ${name} ${wrong}. Correct it, or unset it to read remotely.`,
    );
  };
  let path: string;
  try {
    path = normalizeDataRoot(value);
  } catch (err) {
    if (!(err instanceof DataRootError)) throw err;
    return refuse("is not an absolute path");
  }
  try {
    if (!statSync(path).isDirectory()) return refuse("is not a directory");
    accessSync(path, constants.R_OK | constants.X_OK);
  } catch (err) {
    if (err instanceof DataRootError) throw err;
    const code = (err as { code?: string }).code;
    if (code === "ENOENT") return refuse("does not exist");
    if (code === "ENOTDIR") return refuse("is not a directory");
    return refuse(`is not readable (${code ?? String(err)})`);
  }
  return { path, source };
}

/** Create the directory if needed and check it is writable; throws {@link DataRootError}. */
export function ensureWritableDataRoot(path: string): void {
  try {
    mkdirSync(path, { recursive: true });
    if (!statSync(path).isDirectory()) throw new DataRootError(`${path} is not a directory.`);
    accessSync(path, constants.W_OK);
  } catch (err) {
    if (err instanceof DataRootError) throw err;
    throw new DataRootError(
      `Cannot use ${path} as the data root: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
