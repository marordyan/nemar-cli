/**
 * A dataset on the S3 stand-in: real zarr-python stores (see `zarr-download-gen.ts`) published
 * under `<id>/zarr/`, an `index.json` that describes them, and a `events.parquet`.
 *
 * Like the converter, `publishDataset` writes the chunk objects first and `index.json` after
 * them, so every chunk's `Last-Modified` is not later than the index's.
 */

import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import indexTemplate from "../fixtures/zarr-index-v3.json";
import type { S3Standin } from "./s3-standin";

export interface DatasetStore {
  /** The recording's BIDS path. */
  path: string;
  /** The store path under `<id>/zarr/`. */
  zarr: string;
  updated_utc?: string;
}

export interface PublishOptions {
  id: string;
  /** The folder zarr-python wrote the stores into. */
  dir: string;
  stores: DatasetStore[];
  updated_utc?: string;
  source_commit?: string;
  failures?: Array<{ path: string; zarr?: string; code: string; reason: string }>;
  pending?: Array<{ path: string; zarr: string; reason: string; attempts: number }>;
  events?: boolean;
  /** Epoch ms of the chunk objects; the index is one second later. */
  at?: number;
}

export const SOURCE_COMMIT = "fa8340e0760e5969237e5731f6283461843234f0";

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1));
}

/** Publish the stores of `dir` and an index for `stores`; returns the index document. */
export function publishDataset(stand: S3Standin, options: PublishOptions) {
  const { id, dir, stores } = options;
  const at = options.at ?? Date.parse("2026-12-10T12:00:00Z");
  const updated = options.updated_utc ?? "2026-12-10T11:00:00Z";
  for (const store of stores) {
    const root = join(dir, store.zarr);
    for (const rel of filesUnder(root)) {
      stand.put(`${id}/zarr/${store.zarr}/${rel}`, new Uint8Array(readFileSync(join(root, rel))), {
        lastModified: at,
      });
    }
  }
  const dataBase = `${stand.url}/${id}/zarr/`;
  if (options.events) {
    stand.put(`${id}/zarr/events.parquet`, new Uint8Array(randomBytes(3000)), { lastModified: at });
  }
  const index = {
    ...indexTemplate,
    dataset_id: id,
    contract_base: dataBase,
    data_base: dataBase,
    s3_uri: `s3://nemar/${id}/zarr/`,
    source_commit: options.source_commit ?? SOURCE_COMMIT,
    updated_utc: updated,
    store_count: stores.length,
    n_recordings: stores.length,
    failure_count: options.failures?.length ?? 0,
    pending_count: options.pending?.length ?? 0,
    discovered_count:
      stores.length + (options.failures?.length ?? 0) + (options.pending?.length ?? 0),
    stores: stores.map((s) => ({
      path: s.path,
      zarr: s.zarr,
      source_tree: "raw",
      derived: false,
      updated_utc: s.updated_utc ?? updated,
    })),
    failures: options.failures ?? [],
    pending: options.pending ?? [],
    ...(options.events
      ? { events_parquet: `${dataBase}events.parquet`, events_row_count: 10 }
      : { events_parquet: undefined }),
  };
  stand.put(`${id}/zarr/index.json`, new TextEncoder().encode(JSON.stringify(index)), {
    lastModified: at + 1000,
  });
  return index;
}

export const md5 = (bytes: Uint8Array): string => createHash("md5").update(bytes).digest("hex");

/** Every object the stand-in holds under `<id>/zarr/<zarr>/`, keyed store-relative. */
export function objectsOf(stand: S3Standin, id: string, zarr: string): Map<string, Uint8Array> {
  const prefix = `${id}/zarr/${zarr}/`;
  const out = new Map<string, Uint8Array>();
  for (const [key, bytes] of stand.files)
    if (key.startsWith(prefix)) out.set(key.slice(prefix.length), bytes);
  return out;
}
