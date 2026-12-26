/**
 * The CLI host's {@link CopySource} (ADR 0196 decision 7): the downloaded copy under one data
 * root. The version choice, coverage and the file-backed fetcher are `../zarr-copy/`; this adds
 * the per-version in-memory caches the tools read through, and nothing here is written to disk.
 * The caches are dropped when the version's manifest is seen to change, as a repair changes it
 * (best effort, see {@link manifestStamp}).
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import { ZarrDownloadContractError } from "../../../shared/contract/zarr-download.js";
import type { ZarrIndex } from "../../../shared/contract/zarr-index.js";
import type { CopyAnswer, CopySource, LocalVersion } from "../../../shared/mcp/copy.js";
import { type UsableCopy, chooseCopy, localVersionsOf } from "../zarr-copy/choose.js";
import { covers, hasEvents, recheck } from "../zarr-copy/coverage.js";
import { createCopyFetcher } from "../zarr-copy/fetcher.js";
import { datasetDirOf } from "../zarr-copy/layout.js";
import type { ResolvedDataRoot } from "../zarr-data-root.js";
import { type MemoryProjectionStore, memoryProjectionStore } from "./projection-store.js";

/** Versions whose caches are kept at once; the least recently used goes first. */
const MAX_KEPT_VERSIONS = 4;

/**
 * Identifies the manifest file as it is now; null when it cannot be stat'ed.
 *
 * Dropping the cache on it is best effort, not a guarantee. A changed manifest usually shows a
 * different inode, size or change time on the next request, but a change can go undetected: an
 * invalidate-then-repair writes two manifests of the same size, the second can reuse the first's
 * inode number, and the change time may not differ when both writes fall within the filesystem's
 * timestamp resolution. On NFS, the client's attribute cache can also hide a change for a while.
 * Restarting `nemar mcp serve` always drops the cache.
 */
function manifestStamp(versionDir: string): string | null {
  try {
    const { ino, size, ctimeNs } = statSync(join(versionDir, ".nemar", "manifest.json"), {
      bigint: true,
    });
    return `${ino}:${size}:${ctimeNs}`;
  } catch {
    return null;
  }
}

export function dataRootCopySource(
  dataRoot: ResolvedDataRoot,
  warn: (message: string) => void = (message) => console.error(`[nemar mcp] ${message}`),
): CopySource {
  const root = dataRoot.path;
  const caches = new Map<string, { store: MemoryProjectionStore; stamp: string | null }>();
  /** Asked once per request, before anything is read from the version or its caches. */
  const cacheOf = (versionDir: string): MemoryProjectionStore => {
    const stamp = manifestStamp(versionDir);
    const kept = caches.get(versionDir);
    const held =
      kept && stamp !== null && kept.stamp === stamp
        ? kept
        : { store: memoryProjectionStore(), stamp };
    caches.delete(versionDir);
    caches.set(versionDir, held);
    for (const oldest of caches.keys()) {
      if (caches.size <= MAX_KEPT_VERSIONS) break;
      caches.delete(oldest);
    }
    return held.store;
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
      return localVersionsOf(datasetDirOf(root, datasetId), warn).length > 0;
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
