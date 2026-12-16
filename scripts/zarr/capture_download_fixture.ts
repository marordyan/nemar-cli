/**
 * Capture a download-contract fixture from one real public Zarr store.
 *
 *   bun run scripts/zarr/capture_download_fixture.ts <dataset_id> <zarr path> <short-name>
 *
 * Fetches the dataset's index and every `zarr.json` of the store, derives each
 * chunk key with `shared/contract/zarr-download.ts`, HEADs every derived key,
 * and writes `test/fixtures/zarr-download/<id>-<short-name>/` with the
 * documents (mirroring the store's key layout) and `keys.json`
 * (`[{key, size, etag}]`). Exits 1 without writing `keys.json` when any derived
 * key does not answer 200: that would mean the converter skips empty chunks.
 * Run by hand; not part of the test suite.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  arrayKeysFromGroup,
  chunkKeysForArray,
  groupKeysFromStoreRoot,
  storeMetadataKeys,
} from "../../shared/contract/zarr-download.ts";
import { parseZarrIndex } from "../../shared/contract/zarr-index.ts";

const CONCURRENCY = 8;

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

async function pool<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

const [datasetId, zarr, shortName] = process.argv.slice(2);
if (!datasetId || !zarr || !shortName) {
  console.error("usage: capture_download_fixture.ts <dataset_id> <zarr path> <short-name>");
  process.exit(2);
}

const base = `https://nemar.s3.us-east-2.amazonaws.com/${datasetId}/zarr/`;
const index = parseZarrIndex(await getJson(`${base}index.json`));
if (!index.stores.some((s) => s.zarr === zarr)) {
  console.error(`${zarr} is not a store of ${datasetId}`);
  process.exit(2);
}
const outDir = join("test/fixtures/zarr-download", `${datasetId}-${shortName}`);
const docs = new Map<string, unknown>();
async function fetchDoc(key: string): Promise<unknown> {
  const doc = await getJson(base + key);
  docs.set(key, doc);
  return doc;
}

const rootKey = storeMetadataKeys(zarr)[0] as string;
const rootDoc = await fetchDoc(rootKey);
const arrayDocs: { path: string; doc: unknown }[] = [];
for (const groupKey of groupKeysFromStoreRoot(zarr, rootDoc)) {
  const groupDoc = await fetchDoc(groupKey);
  const group = groupKey.slice(zarr.length + 1, -"/zarr.json".length);
  for (const key of arrayKeysFromGroup(zarr, group, groupDoc)) {
    const doc = await fetchDoc(key);
    // `<g>/view/zarr.json` is a group; the others are arrays.
    if ((doc as { node_type?: string }).node_type === "array") {
      arrayDocs.push({ path: key.slice(0, -"/zarr.json".length), doc });
    }
  }
}

const keys = [...docs.keys()];
const chunkKeys = arrayDocs.flatMap((a) => chunkKeysForArray(a.path, a.doc));
const all = [...keys, ...chunkKeys].sort();

const heads = await pool(all, async (key) => {
  const res = await fetch(base + key, { method: "HEAD" });
  return {
    key,
    status: res.status,
    size: Number(res.headers.get("content-length") ?? -1),
    etag: (res.headers.get("etag") ?? "").replaceAll('"', ""),
  };
});
const failed = heads.filter((h) => h.status !== 200);
console.log(`${datasetId} ${zarr}: ${all.length} keys, ${all.length - failed.length} answered 200`);
if (failed.length > 0) {
  console.error(`${failed.length} derived keys did not answer 200:`);
  for (const f of failed) console.error(`  ${f.status} ${f.key}`);
  process.exit(1);
}
if (all.length > 2000) {
  console.error(`${all.length} keys is too many for a fixture; pick a smaller store`);
  process.exit(1);
}

for (const [key, doc] of docs) {
  const path = join(outDir, key.slice(zarr.length + 1));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
}
writeFileSync(
  join(outDir, "keys.json"),
  `${JSON.stringify(
    heads.map(({ key, size, etag }) => ({ key: key.slice(zarr.length + 1), size, etag })),
    null,
    2,
  )}\n`,
);
writeFileSync(
  join(outDir, "store.json"),
  `${JSON.stringify({ dataset_id: datasetId, zarr }, null, 2)}\n`,
);
