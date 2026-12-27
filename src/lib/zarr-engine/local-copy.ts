/**
 * The downloaded copy as the engine reads it (ADR 0198 decision 7), for `nemar zarr read`. The
 * version choice, coverage, the re-check and the file-backed fetcher are `../zarr-copy/`, the same
 * code `nemar mcp serve` reads a copy through; this only joins them to the engine's source.
 *
 * Copy bytes pass through no range or disk cache, and their JSON documents go into a fresh
 * in-memory cache: a copy's `data_base` is the live one, so a shared cache would mix the two.
 * Each command is a new process, so nothing has to be invalidated.
 */

import { ZarrDownloadContractError } from "../../../shared/contract/zarr-download.js";
import type { ZarrIndex } from "../../../shared/contract/zarr-index.js";
import type { Fetcher, JsonCache } from "../../../shared/zarr/interfaces.js";
import { chooseCopy, localVersionsOf } from "../zarr-copy/choose.js";
import { covers, recheck } from "../zarr-copy/coverage.js";
import { createCopyFetcher } from "../zarr-copy/fetcher.js";
import { datasetDirOf } from "../zarr-copy/layout.js";
import type { DataRootSource, ResolvedDataRoot } from "../zarr-data-root.js";
import { MemoryJsonCache } from "./http.js";
import type { EngineIndex } from "./source.js";

/** The data root and where it was set, as the parent passes them to the engine child. */
export const COPY_ROOT_ENV = "NEMAR_ZARR_COPY_ROOT";
export const COPY_ROOT_SOURCE_ENV = "NEMAR_ZARR_COPY_ROOT_SOURCE";

/** One usable downloaded version of a dataset. */
export interface HeldCopy {
  versionId: string;
  dataRoot: string;
  dataRootSource: DataRootSource;
  /** The live index when online, the copy's own when offline. */
  index: EngineIndex;
  /** Is level 0 of this store on disk? */
  covers(zarr: string): boolean;
  /** {@link covers} against what is on disk NOW. */
  stillCovers(zarr: string): boolean;
  fetcher: Fetcher;
  jsonCache: JsonCache;
}

export type CopyLookup =
  | { kind: "none" }
  | {
      kind: "stale";
      localVersions: string[];
      liveVersion: string;
      dataRoot: string;
      dataRootSource: DataRootSource;
    }
  | { kind: "usable"; held: HeldCopy };

export interface EngineCopy {
  /** Does the data root hold any version of this dataset? The same test as the MCP server's. */
  holds(datasetId: string): boolean;
  choose(datasetId: string, live: EngineIndex | "offline"): CopyLookup;
}

export function engineCopy(
  dataRoot: ResolvedDataRoot,
  warn: (message: string) => void = (message) => console.error(`[zarr-engine] ${message}`),
): EngineCopy {
  const { path: root, source } = dataRoot;
  return {
    holds(datasetId) {
      return localVersionsOf(datasetDirOf(root, datasetId), warn).length > 0;
    },
    choose(datasetId, live) {
      let choice: ReturnType<typeof chooseCopy>;
      try {
        choice = chooseCopy({
          root,
          rootSource: source,
          datasetId,
          live: live as ZarrIndex | "offline",
          warn,
        });
      } catch (err) {
        // A live index whose version cannot be named: the copy is not used (as in the MCP server).
        if (err instanceof ZarrDownloadContractError && live !== "offline") return { kind: "none" };
        throw err;
      }
      if (choice.kind === "none") return choice;
      if (choice.kind === "stale") return { ...choice, dataRoot: root, dataRootSource: source };
      const { versionId, versionDir, manifest, index } = choice;
      return {
        kind: "usable",
        held: {
          versionId,
          dataRoot: root,
          dataRootSource: source,
          index: index as EngineIndex,
          covers: (zarr) => covers(manifest, zarr, "level0"),
          stillCovers: (zarr) => recheck(versionDir, zarr, "level0"),
          fetcher: createCopyFetcher({ versionDir, index }),
          jsonCache: new MemoryJsonCache("public"),
        },
      };
    },
  };
}

/** The copy the parent asked for, or none. */
export function engineCopyFromEnv(env: Record<string, string | undefined>): EngineCopy | undefined {
  const path = env[COPY_ROOT_ENV];
  const source = env[COPY_ROOT_SOURCE_ENV];
  if (!path || (source !== "flag" && source !== "env" && source !== "config")) return undefined;
  return engineCopy({ path, source });
}
