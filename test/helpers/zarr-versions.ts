/**
 * Helpers of the version tests (phase 3.3): re-convert the stand-in's dataset the way the
 * converter does (`aws s3 sync --delete`, then a new `index.json`), so a test can have a
 * version V on disk and a live version W on the server.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { S3Standin } from "./s3-standin";
import { type DatasetStore, objectsOf, publishDataset } from "./zarr-dataset-standin";
import { type GeneratedStore, generateStores } from "./zarr-download-gen";
import { ID, STORES, spec } from "./zarr-download-harness";

export const V1_UPDATED = "2026-12-10T11:00:00Z";
export const V2_UPDATED = "2026-12-11T11:00:00Z";
export const V2_COMMIT = "b".repeat(40);
export const V2_AT = Date.parse("2026-12-11T12:00:00Z");

export interface Reconversion {
  /** Stores whose bytes change (they get the new `updated_utc`). */
  changed?: string[];
  /** Stores dropped from the new index (and from the server). */
  removed?: string[];
  updated_utc?: string;
  source_commit?: string;
  at?: number;
  stores?: DatasetStore[];
  /** How a changed store is written (default: random noise, seed 100 + its position). */
  specFor?: (zarr: string, position: number) => GeneratedStore;
}

/**
 * Publish a new version of the dataset on the stand-in: unchanged stores keep their own
 * `updated_utc` (and bytes), changed ones get new bytes and the new time, removed ones go.
 * Returns the new index document.
 */
export function reconvert(stand: S3Standin, src: string, over: Reconversion = {}) {
  const updated = over.updated_utc ?? V2_UPDATED;
  const at = over.at ?? V2_AT;
  const changed = new Set(over.changed ?? []);
  const removed = new Set(over.removed ?? []);
  const base = over.stores ?? STORES;
  const stores: DatasetStore[] = base
    .filter((s) => !removed.has(s.zarr))
    .map((s) => ({ ...s, updated_utc: changed.has(s.zarr) ? updated : V1_UPDATED }));
  const alt = mkdtempSync(join(tmpdir(), "zarr-reconvert-"));
  try {
    if (changed.size > 0) {
      generateStores(
        alt,
        [...changed].map((z, i) => (over.specFor ?? ((zz, n) => spec(zz, 100 + n)))(z, i)),
      );
    }
    for (const z of removed) {
      for (const k of objectsOf(stand, ID, z).keys()) stand.remove(`${ID}/zarr/${z}/${k}`);
    }
    for (const z of changed) {
      for (const k of objectsOf(stand, ID, z).keys()) stand.remove(`${ID}/zarr/${z}/${k}`);
    }
    const index = publishDataset(stand, {
      id: ID,
      dir: src,
      stores: stores.filter((s) => !changed.has(s.zarr)),
      updated_utc: updated,
      source_commit: over.source_commit ?? V2_COMMIT,
      events: true,
      at,
    });
    // The changed stores come from their own folder, and the index lists them all.
    publishDataset(stand, {
      id: ID,
      dir: alt,
      stores: stores.filter((s) => changed.has(s.zarr)),
      updated_utc: updated,
      source_commit: over.source_commit ?? V2_COMMIT,
      events: true,
      at,
    });
    const doc = {
      ...index,
      store_count: stores.length,
      n_recordings: stores.length,
      discovered_count: stores.length,
      stores: stores.map((s) => ({
        path: s.path,
        zarr: s.zarr,
        source_tree: "raw",
        derived: false,
        updated_utc: s.updated_utc ?? updated,
      })),
    };
    stand.put(`${ID}/zarr/index.json`, new TextEncoder().encode(JSON.stringify(doc)), {
      lastModified: at + 1000,
    });
    return doc;
  } finally {
    rmSync(alt, { recursive: true, force: true });
  }
}

/** The inode of a file, as a string (two paths with the same inode are one file). */
export const inodeOf = (path: string): string => {
  const st = statSync(path);
  return `${st.dev}:${st.ino}`;
};

/** Every entry under `dir` with its mtime and size, to prove a refused run wrote nothing. */
export function snapshot(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => {
      const p = join(e.parentPath, e.name);
      const st = statSync(p);
      return `${p.slice(dir.length)}|${st.size}|${st.mtimeMs}`;
    })
    .sort();
}

export const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
