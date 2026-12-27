/**
 * A dataset on the S3 stand-in built from a given index document, and a copy of it made by the
 * real downloader, for the tests of the MCP tools over a downloaded copy.
 */

import { expect } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runZarrDownload } from "../../src/lib/zarr-download/run";
import type { ZarrDownloadOptions } from "../../src/lib/zarr-download/run";
import type { S3Standin } from "./s3-standin";
import { type GeneratedStore, generateStores } from "./zarr-download-gen";

export interface IndexDoc {
  dataset_id: string;
  stores: Array<{ zarr: string }>;
  events_parquet?: string;
  [key: string]: unknown;
}

export interface PublishedIndex {
  /** The stores zarr-python writes; every store of the index needs one. */
  stores: GeneratedStore[];
  /** Objects put over the generated ones, keyed below `<id>/zarr/`. */
  overlays?: Record<string, Uint8Array>;
}

/** When every object was "uploaded": before the index, as the converter does it. */
const AT = Date.parse("2026-12-10T12:00:00Z");

const bytesOf = (doc: unknown) => new TextEncoder().encode(JSON.stringify(doc));

/** `index` with its URLs on the stand-in. */
export function onStandin<T extends IndexDoc>(stand: S3Standin, index: T): T {
  const base = `${stand.url}/${index.dataset_id}/zarr/`;
  return {
    ...index,
    data_base: base,
    contract_base: base,
    ...(index.events_parquet ? { events_parquet: `${base}events.parquet` } : {}),
  };
}

export function putIndex(stand: S3Standin, index: IndexDoc): void {
  stand.put(`${index.dataset_id}/zarr/index.json`, bytesOf(index), { lastModified: AT + 1000 });
}

/** Put a dataset's objects and then its index on the stand-in; returns the index served. */
export function publishIndex(
  stand: S3Standin,
  index: IndexDoc,
  published: PublishedIndex,
): IndexDoc {
  const src = mkdtempSync(join(tmpdir(), "zarr-mcp-src-"));
  try {
    generateStores(src, published.stores);
    const prefix = `${index.dataset_id}/zarr/`;
    for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      stand.put(`${prefix}${path.slice(src.length + 1)}`, new Uint8Array(readFileSync(path)), {
        lastModified: AT,
      });
    }
    for (const [key, body] of Object.entries(published.overlays ?? {})) {
      stand.put(`${prefix}${key}`, body, { lastModified: AT });
    }
    const served = onStandin(stand, index);
    putIndex(stand, served);
    return served;
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
}

/** Download what the stand-in publishes into `root`; returns the version folder. */
export async function downloadCopy(
  stand: S3Standin,
  root: string,
  datasetId: string,
  over: Partial<ZarrDownloadOptions> = {},
): Promise<string> {
  const report = await runZarrDownload({
    datasetId,
    root,
    selection: { filters: {} },
    level0Only: false,
    metadataOnly: false,
    verify: true,
    zarrBase: stand.url,
    retry: { backoffMs: 2 },
    ...over,
  });
  expect(report).toMatchObject({ outcome: "complete", status: "complete" });
  return join(root, datasetId, "zarr", report.versionId);
}
