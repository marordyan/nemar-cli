/**
 * Capture the "written by the pre-sync CLI" fixtures of the zod 4 compatibility test,
 * with the real downloader against the S3 stand-in. Run ONCE, while zod 3 still parsed the
 * contracts.
 *
 * After the capture this script was moved here from `scripts/zarr/capture_download_v1_fixtures.ts`
 * and changed (the lock placeholders below were added). It is kept as a record of how the
 * fixtures were made, and is not to be re-run as is: the point of the fixtures is that the old
 * code wrote them.
 *
 * Writes `test/fixtures/zarr-download-v1/`: the `.nemar/` documents (manifest, store records)
 * of three data roots, a lock `owner.json` written by `acquireDownloadLock`, and
 * `expected.json`, what `parseDownloadManifest`, `parseStoreRecords` and `inspectLock` read from
 * each of them. The lock owner's `host`, `machine_id` and `boot_id` are written as placeholders
 * in both `owner.json` and `expected.json`, so no machine's identity is committed.
 * Needs `uv`. Not part of the test suite.
 */

import { spawn } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDownloadManifest, parseStoreRecords } from "../../shared/contract/zarr-download";
import { inspectLock } from "../../src/lib/zarr-download/lock";
import { type ZarrDownloadOptions, runZarrDownload } from "../../src/lib/zarr-download/run";
import { startS3Standin } from "./s3-standin";
import { publishDataset } from "./zarr-dataset-standin";
import { generateStores } from "./zarr-download-gen";

const ID = "nm000001";
const OUT = join(import.meta.dir, "../fixtures/zarr-download-v1");
const stores = ["sub-01", "sub-02", "sub-03"].map((sub) => ({
  path: `${sub}/eeg/${sub}_task-a_eeg.edf`,
  zarr: `${sub}/eeg/${sub}_task-a_eeg.zarr`,
}));
const V1 = "2026-12-10T11:00:00Z";
const V2 = "2026-12-11T11:00:00Z";
const at1 = Date.parse("2026-12-10T12:00:00Z");
const at2 = Date.parse("2026-12-11T12:00:00Z");
/** Written instead of the capturing machine's own host name, machine id and boot id. */
const LOCK_PLACEHOLDERS = {
  host: "fixture-host",
  machine_id: "0".repeat(32),
  boot_id: "00000000-0000-0000-0000-000000000000",
};

const src = mkdtempSync(join(tmpdir(), "v1fx-src-"));
const alt = mkdtempSync(join(tmpdir(), "v1fx-alt-"));
const gen = (zarr: string, seed: number) => ({
  zarr,
  channels: 4,
  samples: 7000,
  chunk_samples: 500,
  shard_samples: 3000,
  kind: "noise" as const,
  seed,
});
const storeAt = (i: number) => {
  const store = stores[i];
  if (!store) throw new Error(`the fixture has no store at index ${i}`);
  return store;
};
const sub02 = storeAt(1);
const sub03 = storeAt(2);
generateStores(
  src,
  stores.map((s, i) => gen(s.zarr, i + 1)),
);
generateStores(alt, [gen(sub02.zarr, 101)]);
const stand = await startS3Standin();

function publishV1() {
  stand.files.clear();
  stand.meta.clear();
  stand.clearFaults();
  publishDataset(stand, { id: ID, dir: src, stores, events: true, updated_utc: V1, at: at1 });
}
/** Re-convert as the converter does: sub-02 changes, the index is new. */
function reconvert() {
  const z = sub02.zarr;
  for (const k of [...stand.files.keys()]) if (k.startsWith(`${ID}/zarr/${z}/`)) stand.remove(k);
  const commit = "b".repeat(40);
  const kept = stores.filter((s) => s.zarr !== z).map((s) => ({ ...s, updated_utc: V1 }));
  const index = publishDataset(stand, {
    id: ID,
    dir: src,
    stores: kept,
    updated_utc: V2,
    source_commit: commit,
    events: true,
    at: at2,
  });
  publishDataset(stand, {
    id: ID,
    dir: alt,
    stores: [{ ...sub02, updated_utc: V2 }],
    updated_utc: V2,
    source_commit: commit,
    events: true,
    at: at2,
  });
  const all = [...kept, { ...sub02, updated_utc: V2 }];
  const doc = {
    ...index,
    store_count: 3,
    n_recordings: 3,
    discovered_count: 3,
    stores: all.map((s) => ({
      path: s.path,
      zarr: s.zarr,
      source_tree: "raw",
      derived: false,
      updated_utc: s.updated_utc,
    })),
  };
  stand.put(`${ID}/zarr/index.json`, new TextEncoder().encode(JSON.stringify(doc)), {
    lastModified: at2 + 1000,
  });
}
const opts = (root: string, over: Partial<ZarrDownloadOptions> = {}): ZarrDownloadOptions => ({
  datasetId: ID,
  root,
  selection: { filters: {} },
  level0Only: false,
  metadataOnly: false,
  verify: true,
  zarrBase: stand.url,
  retry: { backoffMs: 2 },
  recordFlushMs: 20,
  ...over,
});

rmSync(OUT, { recursive: true, force: true });
const keep = (name: string, root: string) => {
  const zarrDir = join(root, ID, "zarr");
  for (const v of readdirSync(zarrDir)) {
    const from = join(zarrDir, v, ".nemar");
    const to = join(OUT, name, ID, "zarr", v, ".nemar");
    mkdirSync(to, { recursive: true });
    cpSync(join(from, "manifest.json"), join(to, "manifest.json"));
    cpSync(join(from, "stores"), join(to, "stores"), { recursive: true });
  }
};
const roots: string[] = [];
const newRoot = () => {
  const r = mkdtempSync(join(tmpdir(), "v1fx-root-"));
  roots.push(r);
  return r;
};

// 1. "complete-then-level0": V1 complete; after a re-conversion `--update --level0-only` makes
//    V2 in progress, every store `level0_complete`. V1 is complete and not superseded.
publishV1();
const rootA = newRoot();
await runZarrDownload(opts(rootA));
reconvert();
await runZarrDownload(opts(rootA, { mode: "update", level0Only: true }));
keep("complete-and-level0", rootA);

// 2. "superseded": V1 incomplete (the chunks of sub-03 refused), then re-converted and updated.
publishV1();
const rootB = newRoot();
for (const k of [...stand.files.keys()].filter(
  (k) => k.includes(`/${sub03.zarr}/`) && k.includes("/c/"),
)) {
  stand.fault(k, { kind: "status", status: 503 });
}
await runZarrDownload(opts(rootB));
stand.clearFaults();
reconvert();
await runZarrDownload(opts(rootB, { mode: "update" }));
keep("superseded", rootB);

// 3. a lock taken by the real `acquireDownloadLock` in another process.
const rootC = newRoot();
const child = spawn("bun", [join(import.meta.dir, "zarr-lock-runner.ts"), "hold", rootC, ID], {
  stdio: ["pipe", "pipe", "inherit"],
});
await new Promise<void>((resolve, reject) => {
  child.stdout.once("data", (b) =>
    JSON.parse(String(b)).ok ? resolve() : reject(new Error(String(b))),
  );
});
const lockDir = join(OUT, "lock", ID, ".nemar", "download.lock");
mkdirSync(lockDir, { recursive: true });
const taken = JSON.parse(
  readFileSync(join(rootC, ID, ".nemar", "download.lock", "owner.json"), "utf8"),
);
writeFileSync(
  join(lockDir, "owner.json"),
  `${JSON.stringify({ ...taken, ...LOCK_PLACEHOLDERS })}\n`,
);
const seen = inspectLock(rootC, ID);
if (!seen.exists || seen.owner === null) throw new Error("the lock was not readable");
const lockRead = { ...seen, owner: { ...seen.owner, ...LOCK_PLACEHOLDERS } };
child.stdin.write("\n");
await new Promise((r) => child.once("exit", r));

// What the pre-sync parsers read from every fixture.
const expected: Record<string, unknown> = {};
const walk = (dir: string, rel = ""): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`],
  );
for (const f of walk(OUT)) {
  const doc = JSON.parse(readFileSync(join(OUT, f), "utf8"));
  if (f.endsWith("/manifest.json")) expected[f] = parseDownloadManifest(doc);
  else if (f.includes("/stores/")) expected[f] = parseStoreRecords(doc);
}
expected[`lock/${ID}/.nemar/download.lock/owner.json`] = lockRead;
writeFileSync(join(OUT, "expected.json"), `${JSON.stringify(expected, null, 2)}\n`);

stand.stop();
for (const d of [src, alt, ...roots]) rmSync(d, { recursive: true, force: true });
console.log(`wrote ${Object.keys(expected).length} parsed documents to ${OUT}`);
