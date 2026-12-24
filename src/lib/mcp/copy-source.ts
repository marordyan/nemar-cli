/**
 * The CLI host's {@link CopySource} (ADR 0185 decision 7): the downloaded copy under one data
 * root. The version choice, coverage and the file-backed fetcher are `../zarr-copy/`; this adds
 * the per-version in-memory caches the tools read through, and nothing here is written to disk.
 */

import { join } from "node:path";
import { ZarrDownloadContractError } from "../../../shared/contract/zarr-download.js";
import type { ZarrIndex } from "../../../shared/contract/zarr-index.js";
import type { CopyAnswer, CopySource, LocalVersion } from "../../../shared/mcp/copy.js";
import { type UsableCopy, chooseCopy, localVersionsOf } from "../zarr-copy/choose.js";
import { covers, hasEvents, recheck } from "../zarr-copy/coverage.js";
import { createCopyFetcher } from "../zarr-copy/fetcher.js";
import type { ResolvedDataRoot } from "../zarr-data-root.js";
import { type MemoryProjectionStore, memoryProjectionStore } from "./projection-store.js";

/** Versions whose caches are kept at once; the least recently used goes first. */
const MAX_KEPT_VERSIONS = 4;

export function dataRootCopySource(
  dataRoot: ResolvedDataRoot,
  warn: (message: string) => void = (message) => console.error(`[nemar mcp] ${message}`),
): CopySource {
  const root = dataRoot.path;
  const caches = new Map<string, MemoryProjectionStore>();
  const cacheOf = (versionDir: string): MemoryProjectionStore => {
    const held = caches.get(versionDir) ?? memoryProjectionStore();
    caches.delete(versionDir);
    caches.set(versionDir, held);
    for (const oldest of caches.keys()) {
      if (caches.size <= MAX_KEPT_VERSIONS) break;
      caches.delete(oldest);
    }
    return held;
  };

  const localVersion = (copy: UsableCopy): LocalVersion => {
    const { versionDir, versionId, manifest, index } = copy;
    const store = cacheOf(versionDir);
    return {
      versionId,
      versionDir,
      dataRoot: root,
      dataRootSource: dataRoot.source,
      index,
      storePath: (zarr) => join(versionDir, zarr),
      covers: (zarr, need) =>
        need === "events" ? hasEvents(versionDir) : covers(manifest, zarr, need),
      stillCovers: (zarr, need) =>
        need === "events" ? hasEvents(versionDir) : recheck(versionDir, zarr, need),
      fetch: createCopyFetcher({ versionDir, index }),
      projections: store,
      forget: (reads) => store.forgetJson(reads.json),
      discard: () => {
        caches.delete(versionDir);
      },
    };
  };

  return {
    holds(datasetId) {
      return localVersionsOf(join(root, datasetId), warn).length > 0;
    },
    choose(datasetId, live: ZarrIndex | "offline"): CopyAnswer {
      let choice: ReturnType<typeof chooseCopy>;
      try {
        choice = chooseCopy({ root, rootSource: dataRoot.source, datasetId, live, warn });
      } catch (err) {
        // A live index whose version cannot be named: the live version is malformed, not
        // unknown, so the copy is not used and the request is answered remotely.
        if (err instanceof ZarrDownloadContractError && live !== "offline") return { kind: "none" };
        throw err;
      }
      if (choice.kind === "usable") return { kind: "usable", version: localVersion(choice) };
      if (choice.kind === "stale") {
        return { ...choice, dataRoot: root, dataRootSource: dataRoot.source };
      }
      return choice;
    },
  };
}
