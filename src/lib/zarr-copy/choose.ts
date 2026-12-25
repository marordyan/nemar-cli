/**
 * Which downloaded version of a dataset a read may use (ADR 0196 decision 7). Reads only; nothing
 * is ever downloaded or updated from here.
 *
 *  - Online (`live` is the live `index.json`): only the folder named by the live version is a
 *    candidate. Without it, a dataset with other usable versions is `stale`: nothing is read from
 *    them.
 *  - Offline: the newest usable version, with its own `index.json` as the index.
 *
 * A version folder is usable when its manifest parses and it carries no `superseded_by`. A
 * manifest written by a newer nemar, or one that cannot be read, is skipped with a warning.
 * Offline, a folder whose own `index.json` cannot be used is skipped with a warning too: there is
 * nothing to read it by. A `zarr` folder that cannot be listed counts as no copy, with a warning.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type DownloadManifest, zarrVersionId } from "../../../shared/contract/zarr-download.js";
import { DATASET_ID_RE, type ZarrIndex } from "../../../shared/contract/zarr-index.js";
import type { DataRootSource } from "../zarr-data-root.js";
import { loopbackIndexSchema } from "../zarr-download/index-schema.js";
import { listLocalVersions, readManifest } from "../zarr-download/versions.js";
import { checkHost } from "../zarr-engine/http.js";
import { datasetDirOf, versionDirOf, zarrDirOf } from "./layout.js";

export interface UsableCopy {
  kind: "usable";
  versionId: string;
  versionDir: string;
  manifest: DownloadManifest;
  /** The live index when online; the copy's own when offline. */
  index: ZarrIndex;
  root: string;
  rootSource: DataRootSource;
  offline: boolean;
}

export type CopyChoice =
  | { kind: "none" }
  /** There are usable versions, none of them the live one. Oldest first. */
  | { kind: "stale"; localVersions: string[]; liveVersion: string }
  | UsableCopy;

export interface ChooseCopyOptions {
  root: string;
  rootSource: DataRootSource;
  datasetId: string;
  /** The live `index.json`, or `"offline"` when the network cannot be reached. */
  live: ZarrIndex | "offline";
  /** Where warnings go; default stderr. Each folder is warned about once per process. */
  warn?: (message: string) => void;
}

const warned = new Set<string>();

function warnOnce(warn: (message: string) => void, folder: string, why: string): void {
  if (warned.has(folder)) return;
  warned.add(folder);
  warn(`Not reading the downloaded copy in ${folder}: ${why}`);
}

/** {@link listLocalVersions}, which throws when `<datasetDir>/zarr` is a file or cannot be
 *  listed: here that warns and answers none, so the dataset reads remotely. */
export function localVersionsOf(
  datasetDir: string,
  warn: (message: string) => void = console.warn,
): string[] {
  const zarrDir = zarrDirOf(datasetDir);
  try {
    // `existsSync` in the listing would read a refused stat as "not there".
    statSync(zarrDir);
    return listLocalVersions(datasetDir);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "ENOENT") warnOnce(warn, zarrDir, `it cannot be listed (${code ?? String(err)})`);
    return [];
  }
}

export function chooseCopy(options: ChooseCopyOptions): CopyChoice {
  const { root, rootSource, datasetId, live } = options;
  if (!DATASET_ID_RE.test(datasetId)) return { kind: "none" };
  const datasetDir = datasetDirOf(root, datasetId);
  const warn = options.warn ?? console.warn;
  const versions = localVersionsOf(datasetDir, warn);
  const dirOf = (version: string): string => versionDirOf(datasetDir, version);
  const usableManifest = (version: string): DownloadManifest | null => {
    const read = readManifest(dirOf(version));
    if (read.kind === "newer") warnOnce(warn, dirOf(version), read.message);
    if (read.kind === "unreadable") {
      warnOnce(warn, dirOf(version), "its manifest cannot be read");
    }
    if (read.kind !== "ok" || read.manifest.superseded_by !== undefined) return null;
    return read.manifest;
  };
  const usable = (version: string, manifest: DownloadManifest, index: ZarrIndex): UsableCopy => ({
    kind: "usable",
    versionId: version,
    versionDir: dirOf(version),
    manifest,
    index,
    root,
    rootSource,
    offline: live === "offline",
  });

  if (live === "offline") {
    for (const version of [...versions].reverse()) {
      const manifest = usableManifest(version);
      if (manifest === null) continue;
      const index = readCopyIndex(dirOf(version), datasetId);
      if (index === null) {
        warnOnce(warn, dirOf(version), "its index.json is missing or not usable");
        continue;
      }
      return usable(version, manifest, index);
    }
    return { kind: "none" };
  }

  const liveVersion = zarrVersionId(live);
  if (versions.includes(liveVersion)) {
    const manifest = usableManifest(liveVersion);
    if (manifest !== null) return usable(liveVersion, manifest, live);
  }
  const localVersions = versions.filter((v) => v !== liveVersion && usableManifest(v) !== null);
  return localVersions.length > 0
    ? { kind: "stale", localVersions, liveVersion }
    : { kind: "none" };
}

/** The copy's own `index.json`, under the same rules the downloader accepted it with. */
function readCopyIndex(versionDir: string, datasetId: string): ZarrIndex | null {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(join(versionDir, "index.json"), "utf8"));
  } catch {
    return null;
  }
  const parsed = loopbackIndexSchema.safeParse(doc);
  if (!parsed.success || parsed.data.dataset_id !== datasetId) return null;
  const index = parsed.data as ZarrIndex;
  return checkHost(index.data_base).ok && checkHost(index.contract_base).ok ? index : null;
}
