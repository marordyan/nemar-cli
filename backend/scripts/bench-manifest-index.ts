/**
 * Receipts for ADR 0150 (#2635, #1509): what a file request on data.nemar.org
 * costs with the path index off versus on. Every number it prints is MEASURED
 * on the machine that runs it; the ADR labels what it computes from them.
 *
 * Not a `bun:test` file on purpose, like `bench-git-file-cache.ts`: it prints
 * a report, its numbers depend on the machine, and nothing here gates CI. Uses
 * the production `manifest-path-index.ts` module directly in both Bun and
 * local workerd.
 *
 * Run with (from the repository root):
 *   bun run backend/scripts/bench-manifest-index.ts
 *       sections 1, 2, 4 and 6
 *   bun run backend/scripts/bench-manifest-index.ts --manifests=<dir> --weights=<file>
 *       adds section 3
 *   bun run backend/scripts/bench-manifest-index.ts --workerd
 *       adds section 5; with --manifests=<dir> --workerd-manifests=<a.json,b.json>
 *       it also scans and builds those manifests under workerd
 * Other flags: --runs=N (default 7), --requests=N (default 1000),
 * --lookups=N (default 2000).
 *
 * `--manifests` names a directory of version manifests named
 * `<dataset>-<version>.json`; `--weights` a file of `<dataset> <requests>`
 * lines (sampled request counts).
 *
 * Sections:
 *  1. CPU time of the scan a file request runs (`ResolvePathQuery` over a
 *     stream) and of a build of the index (`ManifestIndexBuilder`) from the
 *     same bytes, interleaved run by run, for the nm000132 fixture and the
 *     generated 149,979-entry manifest in nm000281's shape.
 *  2. The index at four shard sizes: shard count, sizes, header, and one
 *     lookup (`parseStoredShard` + `lookupInPairs`), each lookup compared
 *     strictly with `JSON.parse`'s entry; and the builder's refusals.
 *  3. Real manifests: size, entries, whether keys strictly ascend, scan CPU,
 *     shard count, and the request-weighted shares.
 *  4. The floor: CPU per file request on an answer-memo hit and on a distinct-
 *     path scan (`MANIFEST_PATH_INDEX_DISABLED="1"`) through the real
 *     `dataRoutes` app (production D1 schema on bun:sqlite, S3 stand-in in a
 *     child process so its CPU is not counted), plus SigV4 HEAD signing and
 *     presigning on their own.
 *  5. Under local workerd (Miniflare): the scan beside Bun's for the same
 *     bytes; Workers Cache API put, match and read of a 512-entry shard and of
 *     a per-path entry; and `buildManifestPathIndex` with real puts.
 *  6. Before/after `dataRoutes` walk of 200 distinct files (100 git-tracked
 *     200s + 100 annexed 302s) of the 63.1 MB manifest: kill switch on
 *     (`MANIFEST_PATH_INDEX_DISABLED="1"`) versus kill switch off (indexed).
 */

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { AwsClient } from "aws4fetch";
import { Hono } from "hono";
import { dataRoutes } from "../src/routes/data";
import {
  INDEX_SHARD_MAX_BYTES,
  INDEX_SHARD_MAX_ENTRIES,
  ManifestIndexBuilder,
  lookupInPairs,
  parseStoredShard,
  shardFor,
} from "../src/services/manifest-path-index";
import { ResolvePathQuery } from "../src/services/manifest-queries";
import {
  type FilesContainerKind,
  type FilesVisitor,
  scanManifestStream,
} from "../src/services/manifest-scan";
import { resetManifestAnswerMemo } from "../src/services/manifest-source";
import { generatePresignedGetUrl } from "../src/services/s3";
import type { Bindings, Variables } from "../src/types/bindings";
import { DrainingCache } from "../test/helpers/cache";
import { freshDb, realD1 } from "../test/helpers/d1";
import {
  largeManifestEntryCount,
  largeManifestPaths,
  largeManifestPieces,
  largeManifestText,
} from "../test/helpers/large-manifest";
import { startS3ManifestStandin } from "../test/helpers/s3-manifest-standin";

const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "true"];
  }),
);
const RUNS = Number(args.get("runs") ?? 7);
const REQUESTS = Number(args.get("requests") ?? 1000);
const LOOKUPS = Number(args.get("lookups") ?? 2000);
const SHARD_MAX_BYTES = INDEX_SHARD_MAX_BYTES;
const SHARD_SIZES = [128, 256, 512, 1024];
const CHOSEN_SHARD_ENTRIES = INDEX_SHARD_MAX_ENTRIES;
const SECTION4_SCAN_PATHS = 200;
const SECTION6_FILES = 200;

const FIXTURE_PATH = join(import.meta.dir, "../test/fixtures/manifest-nm000132-v1.1.1.json");
const LARGE_OPTS = { subjects: 374, runsPerSession: 50, datasetId: "nm000281", version: "1.0.3" };
const BYPASS = "bench-manifest-index-bypass";

// ---- helpers ---------------------------------------------------------------

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

function ms(x: number): string {
  return `${x.toFixed(3)} ms`;
}

/** CPU milliseconds (user and system) this process spends in `fn`. */
async function cpuMs(fn: () => Promise<unknown>): Promise<number> {
  const start = process.cpuUsage();
  await fn();
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
}

/** The body as S3 would deliver it: 64 KiB chunks. */
function chunked(bytes: Uint8Array, size = 64 * 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(offset, offset + size));
      offset += size;
    },
  });
}

async function scanOk(bytes: Uint8Array, visitor: FilesVisitor): Promise<void> {
  const result = await scanManifestStream(chunked(bytes), visitor);
  if (result.kind !== "ok") throw new Error(`scan did not accept the manifest: ${result.kind}`);
}

/** Parse one shard and find `path` using the production parser and binary search. */
function lookupInShard(shardJson: string, path: string): unknown {
  const pairs = parseStoredShard(shardJson);
  if (pairs === null) throw new Error("stored shard failed validation");
  return lookupInPairs(pairs, path);
}

/** Exact `git hash-object` SHA-1 for `bytes`. */
async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const framed = new Uint8Array(header.byteLength + bytes.byteLength);
  framed.set(header, 0);
  framed.set(bytes, header.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", framed);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Only checks what the builder checks, building nothing. */
class OrderCheck implements FilesVisitor {
  refused: string | null = null;
  entries = 0;
  private previous: string | null = null;
  private resets = 0;

  reset(kind?: FilesContainerKind): void {
    this.resets++;
    if (this.resets > 1) this.refused ??= "a second files member";
    else if (kind !== "object") this.refused ??= "files is not an object";
  }

  key(path: string): boolean {
    this.entries++;
    if (this.refused === null && this.previous !== null && !(this.previous < path)) {
      this.refused = "keys not strictly ascending";
    }
    this.previous = path;
    return this.refused === null;
  }

  value(_path: string, value: unknown): void {
    if (this.refused !== null) return;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      this.refused = "an entry that is not an object";
    }
  }
}

function headerJson(builder: ManifestIndexBuilder): string {
  return JSON.stringify({
    format: "v1",
    etag: '"0123456789abcdef0123456789abcdef-12"',
    entries: builder.entries,
    header: {
      dataset_id: "nm000281",
      version: "1.0.3",
      doi: "10.82901/nemar.nm000281.v1.0.3",
      concept_doi: "10.82901/nemar.nm000281",
      created: "2026-08-31T00:21:32.972Z",
    },
    firsts: builder.firsts,
  });
}

/** A deterministic sample of `n` paths. */
function samplePaths(paths: string[], n: number): string[] {
  const out: string[] = [];
  let x = 2635;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out.push(paths[x % paths.length]);
  }
  return out;
}

// ---- stand-in child processes (so server CPU is not counted) ---------------

if (args.get("standin") === "true") {
  const fixtureBytes = readFileSync(FIXTURE_PATH);
  const fixture = JSON.parse(fixtureBytes.toString("utf8")) as {
    files: Record<string, { key: string; size: number; checksum: string }>;
  };
  const s3 = startS3ManifestStandin();
  s3.put("/nm000132/version/v1.1.1.json", fixtureBytes);
  const annexEntries = Object.entries(fixture.files)
    .filter(([, f]) => !f.key.startsWith("git:"))
    .sort(([, a], [, b]) => a.size - b.size)
    .slice(0, SECTION4_SCAN_PATHS);
  const buffersBySize = new Map<number, Uint8Array>();
  for (const [, f] of annexEntries) {
    let buf = buffersBySize.get(f.size);
    if (!buf) {
      buf = new Uint8Array(f.size);
      buffersBySize.set(f.size, buf);
    }
    s3.put(`/nm000132/objects/${f.key}`, buf);
  }
  console.log(JSON.stringify({ url: s3.url, annexPaths: annexEntries.map(([p]) => p) }));
  await Bun.stdin.text();
  s3.stop();
  process.exit(0);
}

if (args.get("standin-large") === "true") {
  const allPaths = [...largeManifestPaths(LARGE_OPTS)];
  const gitIndices: number[] = [];
  const annexIndices: number[] = [];
  for (let i = 0; i < allPaths.length; i++) {
    if (allPaths[i].endsWith(".bdf")) annexIndices.push(i);
    else gitIndices.push(i);
  }
  const half = SECTION6_FILES / 2;
  const pickSpread = (indices: number[], count: number): number[] => {
    const step = Math.floor(indices.length / count);
    return Array.from({ length: count }, (_, k) => indices[k * step]);
  };
  const sampledGit = pickSpread(gitIndices, half);
  const sampledAnnex = pickSpread(annexIndices, half);

  const s3 = startS3ManifestStandin();
  const rawBodies = new Map<string, Uint8Array>();
  const overrides = new Map<number, string>();
  const encoder = new TextEncoder();

  for (const idx of sampledGit) {
    const path = allPaths[idx];
    const body = encoder.encode(`{"path":${JSON.stringify(path)},"idx":${idx}}\n`);
    const sha = await gitBlobSha(body);
    rawBodies.set(`/nemarDatasets/nm000281/v1.0.3/${path}`, body);
    const comma = idx === 0 ? "" : ",";
    overrides.set(
      idx,
      `${comma}\n    ${JSON.stringify(path)}: {\n      "key": "git:${sha}",\n      "size": ${body.byteLength},\n      "checksum": "git:${sha}",\n      "bytes_url": "https://raw.githubusercontent.com/nemarDatasets/nm000281/v1.0.3/${path}"\n    }`,
    );
  }
  for (const idx of sampledAnnex) {
    const path = allPaths[idx];
    const size = 256 + (idx % 512);
    const hash = idx.toString(16).padStart(64, "0");
    const key = `SHA256E-s${size}--${hash}.bdf`;
    s3.put(`/nm000281/objects/${key}`, new Uint8Array(size));
    const comma = idx === 0 ? "" : ",";
    overrides.set(
      idx,
      `${comma}\n    ${JSON.stringify(path)}: {\n      "key": "${key}",\n      "size": ${size},\n      "checksum": "sha256:${hash}",\n      "bytes_url": "https://data.nemar.org/nm000281/v1.0.3/${path}"\n    }`,
    );
  }

  const pieces: string[] = [];
  let pieceIndex = -1;
  for (const piece of largeManifestPieces(LARGE_OPTS)) {
    pieces.push((pieceIndex >= 0 ? overrides.get(pieceIndex) : undefined) ?? piece);
    pieceIndex++;
  }
  const manifestText = pieces.join("");
  s3.put("/nm000281/version/v1.0.3.json", manifestText);

  const raw = Bun.serve({
    port: 0,
    fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      const body = rawBodies.get(path);
      if (body !== undefined) {
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }
      return new Response("unavailable", { status: 503 });
    },
  });

  console.log(
    JSON.stringify({
      s3Url: s3.url,
      rawUrl: `http://127.0.0.1:${raw.port}`,
      gitPaths: sampledGit.map((i) => allPaths[i]),
      annexPaths: sampledAnnex.map((i) => allPaths[i]),
      warmupPaths: [allPaths[2], allPaths[3]],
      manifestBytes: Buffer.byteLength(manifestText),
      entries: allPaths.length,
    }),
  );
  await Bun.stdin.text();
  s3.stop();
  raw.stop(true);
  process.exit(0);
}

async function spawnStandin<T>(flag: string): Promise<{ info: T; stop: () => void }> {
  const child = Bun.spawn([process.execPath, "run", import.meta.path, flag], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n")) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`stand-in ${flag} exited before printing its URL`);
    text += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
  const info = JSON.parse(text.slice(0, text.indexOf("\n"))) as T;
  return {
    info,
    stop: () => {
      child.stdin.end();
    },
  };
}

// ---- 1. scan and build, interleaved ----------------------------------------

const fixtureBytes = readFileSync(FIXTURE_PATH);
const fixture = JSON.parse(fixtureBytes.toString("utf8")) as {
  files: Record<string, { key: string; size: number; checksum: string }>;
};
const fixturePaths = Object.keys(fixture.files);
const largeText = largeManifestText(LARGE_OPTS);
const largeBytes = new TextEncoder().encode(largeText);
const largeFiles = (JSON.parse(largeText) as { files: Record<string, unknown> }).files;
const largePaths = Object.keys(largeFiles);
const deepLarge = largePaths[largePaths.length >> 1];
const deepFixture = fixturePaths[fixturePaths.length >> 1];

/**
 * Median CPU of a scan and of a build of the same bytes, measured in turn in
 * each run (after one untimed run of each), and the median of the per-run
 * ratios. The build's shards are dropped as they are cut, as the real
 * builder's are once stored.
 */
async function scanAndBuild(
  bytes: Uint8Array,
  path: string,
): Promise<{ scan: number; build: number; ratio: number }> {
  const scan = () => scanOk(bytes, new ResolvePathQuery(path));
  const build = async () => {
    const builder = new ManifestIndexBuilder({
      maxEntriesPerShard: CHOSEN_SHARD_ENTRIES,
      maxShardBytes: SHARD_MAX_BYTES,
    });
    await scanOk(bytes, builder);
    builder.finish();
    if (builder.refused !== null) throw new Error(`refused: ${builder.refused}`);
  };
  await scan();
  await build();
  const scans: number[] = [];
  const builds: number[] = [];
  const ratios: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const s = await cpuMs(scan);
    const b = await cpuMs(build);
    scans.push(s);
    builds.push(b);
    ratios.push(b / s);
  }
  return { scan: median(scans), build: median(builds), ratio: median(ratios) };
}

console.log("# 1. Scan and build CPU, interleaved (process CPU time, 64 KiB chunks)");
console.log(`runs: ${RUNS} of each, medians, after one untimed run of each`);
const fixtureCost = await scanAndBuild(fixtureBytes, deepFixture);
console.log(
  `nm000132 fixture: ${fixtureBytes.length} bytes, ${fixturePaths.length} entries: scan ${ms(fixtureCost.scan)}, build ${ms(fixtureCost.build)}, build/scan ${fixtureCost.ratio.toFixed(2)}`,
);
const largeCost = await scanAndBuild(largeBytes, deepLarge);
console.log(
  `generated manifest: ${largeBytes.length} bytes, ${largeManifestEntryCount(LARGE_OPTS)} entries: scan ${ms(largeCost.scan)}, build ${ms(largeCost.build)}, build/scan ${largeCost.ratio.toFixed(2)}`,
);

// ---- 2. the index ----------------------------------------------------------

console.log("\n# 2. The index over the generated manifest (shards cut at N entries or 256 KiB)");
console.log(
  "entries/shard | shards | largest shard B | header B | header parse | lookup p50 | lookup p99 | lookup mean CPU",
);
const lookups = samplePaths(largePaths, LOOKUPS);
let sampleShard = "";
for (const maxEntries of SHARD_SIZES) {
  const shards: string[] = [];
  const builder = new ManifestIndexBuilder({
    maxEntriesPerShard: maxEntries,
    maxShardBytes: SHARD_MAX_BYTES,
    maxShards: 2000,
    onShard: (_idx, json) => shards.push(json),
  });
  await scanOk(largeBytes, builder);
  builder.finish();
  if (builder.refused !== null)
    throw new Error(`the generated manifest was refused: ${builder.refused}`);
  if (maxEntries === CHOSEN_SHARD_ENTRIES) sampleShard = shards[shards.length >> 1];
  const header = headerJson(builder);
  const headerTimes: number[] = [];
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    JSON.parse(header);
    headerTimes.push(performance.now() - t0);
  }
  for (const path of lookups.slice(0, 200)) {
    lookupInShard(shards[shardFor(builder.firsts, path)], path);
  }
  const lookupTimes: number[] = [];
  const lookupCpu = await cpuMs(async () => {
    for (const path of lookups) {
      const t0 = performance.now();
      lookupInShard(shards[shardFor(builder.firsts, path)], path);
      lookupTimes.push(performance.now() - t0);
    }
  });
  for (const path of lookups) {
    const entry = lookupInShard(shards[shardFor(builder.firsts, path)], path);
    if (!Bun.deepEquals(entry, largeFiles[path], true)) {
      throw new Error(`lookup of ${path} does not equal JSON.parse's entry`);
    }
  }
  console.log(
    `${maxEntries} | ${builder.shards} | ${builder.largestShardBytes} | ${Buffer.byteLength(header)} | ${ms(median(headerTimes))} | ${ms(median(lookupTimes))} | ${ms(quantile(lookupTimes, 0.99))} | ${ms(lookupCpu / LOOKUPS)}`,
  );
}
console.log(
  `every lookup (${LOOKUPS} sampled paths per size) equals JSON.parse's entry under Bun.deepEquals(strict)`,
);
const refusals: [string, string][] = [
  ["size 1e999", '{"files":{"a":{"key":"k","size":1e999}}}'],
  ["size -0", '{"files":{"a":{"key":"k","size":-0}}}'],
  ["keys out of order", '{"files":{"b":{"size":1},"a":{"size":1}}}'],
  ["a repeated key", '{"files":{"a":{"size":1},"a":{"size":2}}}'],
  ["two files members", '{"files":{"a":{"size":1}},"files":{"b":{"size":1}}}'],
  ["files is an array", '{"files":[{"size":1}]}'],
  ["a non-object entry", '{"files":{"a":7}}'],
  ["an entry over 256 KiB", `{"files":{"a":{"key":"${"x".repeat(SHARD_MAX_BYTES)}"}}}`],
];
for (const [label, text] of refusals) {
  const builder = new ManifestIndexBuilder({
    maxEntriesPerShard: CHOSEN_SHARD_ENTRIES,
    maxShardBytes: SHARD_MAX_BYTES,
  });
  await scanOk(new TextEncoder().encode(text), builder);
  console.log(`builder on ${label}: ${builder.refused ?? "NOT REFUSED"}`);
}

// ---- 3. real manifests -----------------------------------------------------

const manifestDir = args.get("manifests");
const weightsFile = args.get("weights");
if (manifestDir && weightsFile) {
  console.log("\n# 3. Real manifests, weighted by sampled requests");
  const weights = new Map<string, number>();
  for (const line of readFileSync(weightsFile, "utf8").split("\n")) {
    const [id, count] = line.trim().split(/\s+/);
    if (id && count) weights.set(id, Number(count));
  }
  console.log("dataset | version | bytes | entries | order | scan CPU | shards@512");
  let total = 0;
  let matched = 0;
  let ascendingWeight = 0;
  let weightedScan = 0;
  let largestShards = 0;
  for (const name of readdirSync(manifestDir).sort()) {
    const match = /^([a-z]{2}\d{6})-(v[^/]+)\.json$/.exec(name);
    if (!match) continue;
    const [, id, version] = match;
    const weight = weights.get(id);
    if (weight === undefined) continue;
    matched++;
    const bytes = readFileSync(join(manifestDir, name));
    const parsed = JSON.parse(bytes.toString("utf8")) as { files?: unknown };
    const check = new OrderCheck();
    await scanOk(bytes, check);
    const verdict = Array.isArray(parsed.files)
      ? "refused: files is an array"
      : check.refused === null
        ? "ascending"
        : `refused: ${check.refused}`;
    const anyPath = Object.keys(parsed.files as object)[0] ?? "";
    await scanOk(bytes, new ResolvePathQuery(anyPath));
    const scans: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      scans.push(await cpuMs(() => scanOk(bytes, new ResolvePathQuery(anyPath))));
    }
    const scan = median(scans);
    const builder = new ManifestIndexBuilder({
      maxEntriesPerShard: CHOSEN_SHARD_ENTRIES,
      maxShardBytes: SHARD_MAX_BYTES,
    });
    await scanOk(bytes, builder);
    builder.finish();
    largestShards = Math.max(largestShards, builder.shards);
    total += weight;
    if (verdict === "ascending" && builder.refused === null) ascendingWeight += weight;
    weightedScan += weight * scan;
    console.log(
      `${id} | ${version} | ${bytes.length} | ${check.entries} | ${verdict} | ${ms(scan)} | ${builder.refused === null ? builder.shards : `refused: ${builder.refused}`}`,
    );
  }
  console.log(
    `weights matched: ${matched} of ${weights.size} datasets; ${((100 * ascendingWeight) / total).toFixed(1)}% of ${total} sampled requests read a manifest the builder accepts; request-weighted scan CPU ${ms(weightedScan / total)}; most shards for one manifest ${largestShards}`,
  );
}

// ---- 4. the floor ----------------------------------------------------------

console.log("\n# 4. The floor: a GET for an annexed file through dataRoutes (302)");
const standin = await spawnStandin<{ url: string; annexPaths: string[] }>("--standin");
const annexPath = standin.info.annexPaths[0];
const annex = fixture.files[annexPath];

const db = freshDb();
db.prepare(
  `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
   VALUES ('nm000132', 'nm000132', 1, 'active', 'public', 0)`,
).run();
for (const [version, createdAt] of [
  ["1.0.0", "2026-03-14 12:20:43"],
  ["1.1.1", "2026-04-04 06:05:15"],
]) {
  db.prepare(
    `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
     VALUES ('nm000132', ?, ?, 'ezid', ?)`,
  ).run(version, `10.5072/FK2nm000132${version}`, createdAt);
}
const baseEnv = {
  DB: realD1(db),
  ENVIRONMENT: "test",
  DATA_BASE_URL: "https://data.nemar.org",
  S3_ENDPOINT_URL: standin.info.url,
  S3_BUCKET: "nemar",
  AWS_REGION: "us-east-2",
  AWS_ACCESS_KEY_ID: "AKIATEST",
  AWS_SECRET_ACCESS_KEY: "secret",
  TEST_BYPASS_TOKEN: BYPASS,
} as Bindings;
const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
app.route("/", dataRoutes);
const cache = new DrainingCache();
(globalThis as { caches?: unknown }).caches = { default: cache };

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

async function measureRepeatedRequests(label: string, version: string): Promise<void> {
  const url = `https://data.nemar.org/nm000132/${version}/${encodePath(annexPath)}`;
  for (let i = 0; i < 20; i++) {
    await app.request(url, { headers: { "X-Test-Bypass": BYPASS } }, baseEnv);
  }
  const descs = new Map<string, number>();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  for (let i = 0; i < REQUESTS; i++) {
    const res = await app.request(url, { headers: { "X-Test-Bypass": BYPASS } }, baseEnv);
    if (res.status !== 302) throw new Error(`${label}: expected 302, got ${res.status}`);
    const desc = /manifest;dur=[\d.]+;desc="(\w+)"/.exec(res.headers.get("Server-Timing") ?? "");
    const d = desc?.[1] ?? "none";
    descs.set(d, (descs.get(d) ?? 0) + 1);
  }
  const wall = (performance.now() - t0) / REQUESTS;
  const cpu = process.cpuUsage(cpu0);
  const cpuPer = (cpu.user + cpu.system) / 1000 / REQUESTS;
  console.log(
    `${label}: CPU ${ms(cpuPer)} per request, wall ${ms(wall)}, manifest desc ${JSON.stringify(Object.fromEntries(descs))}, ${REQUESTS} requests`,
  );
}

await measureRepeatedRequests("memo hit, explicit version v1.1.1", "v1.1.1");
await measureRepeatedRequests("memo hit, version latest (one more D1 query)", "latest");

// Distinct paths with MANIFEST_PATH_INDEX_DISABLED="1" in a fresh cache so every request scans (`fresh`).
{
  const scanCache = new DrainingCache();
  (globalThis as { caches?: unknown }).caches = { default: scanCache };
  resetManifestAnswerMemo();
  const disabledEnv = { ...baseEnv, MANIFEST_PATH_INDEX_DISABLED: "1" } as Bindings;
  // Warm edge copy using a non-annex path outside the timed set.
  const warm = await app.request(
    "https://data.nemar.org/nm000132/v1.1.1/participants.tsv",
    { method: "HEAD", headers: { "X-Test-Bypass": BYPASS } },
    disabledEnv,
  );
  if (warm.status !== 200) throw new Error(`section 4 warm-up failed: ${warm.status}`);

  const distinctPaths = standin.info.annexPaths;
  const descs = new Map<string, number>();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  for (const p of distinctPaths) {
    const res = await app.request(
      `https://data.nemar.org/nm000132/v1.1.1/${encodePath(p)}`,
      { headers: { "X-Test-Bypass": BYPASS } },
      disabledEnv,
    );
    if (res.status !== 302) throw new Error(`section 4 scan: expected 302, got ${res.status}`);
    const desc = /manifest;dur=[\d.]+;desc="(\w+)"/.exec(res.headers.get("Server-Timing") ?? "");
    const d = desc?.[1] ?? "none";
    descs.set(d, (descs.get(d) ?? 0) + 1);
  }
  const wall = (performance.now() - t0) / distinctPaths.length;
  const cpu = process.cpuUsage(cpu0);
  const cpuPer = (cpu.user + cpu.system) / 1000 / distinctPaths.length;
  console.log(
    `scan of the 341 KB fixture (distinct paths, kill switch on): CPU ${ms(cpuPer)} per request, wall ${ms(wall)}, manifest desc ${JSON.stringify(Object.fromEntries(descs))}, ${distinctPaths.length} requests`,
  );
}
standin.stop();

const options = {
  bucket: "nemar",
  region: "us-east-2",
  accessKeyId: "AKIATEST",
  secretAccessKey: "secret",
};
const client = new AwsClient({ ...options, service: "s3" });
const objectUrl = `https://nemar.s3.us-east-2.amazonaws.com/nm000132/objects/${annex.key}`;
for (let i = 0; i < 50; i++) await client.sign(objectUrl, { method: "HEAD" });
const signCpu = await cpuMs(async () => {
  for (let i = 0; i < REQUESTS; i++) await client.sign(objectUrl, { method: "HEAD" });
});
console.log(`SigV4 signing of the HEAD alone: CPU ${ms(signCpu / REQUESTS)}`);
const presign = () =>
  generatePresignedGetUrl(options, `nm000132/objects/${annex.key}`, 3600, "attachment");
for (let i = 0; i < 50; i++) await presign();
const presignCpu = await cpuMs(async () => {
  for (let i = 0; i < REQUESTS; i++) await presign();
});
console.log(`presigning the redirect alone: CPU ${ms(presignCpu / REQUESTS)}`);

// ---- 5. under local workerd (optional) -------------------------------------

/** CPU milliseconds the workerd processes this one started have used so far. */
function workerdCpuMs(): number {
  const out = execFileSync("ps", ["-A", "-o", "ppid=,time=,comm="], { encoding: "utf8" });
  let total = 0;
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) !== process.pid || !m[3].includes("workerd")) continue;
    let seconds = 0;
    for (const p of m[2].split(/[:-]/).map(Number)) seconds = seconds * 60 + p;
    total += seconds * 1000;
  }
  return total;
}

if (args.get("workerd") === "true") {
  console.log("\n# 5. Under local workerd (Miniflare, warm isolate)");
  console.log(
    "each figure: (wall or workerd CPU of a dispatch doing the operation K+1 times) minus (once), over K, median of rounds",
  );
  const { Miniflare } = await import("miniflare");
  const services = join(import.meta.dir, "../src/services");
  const entry = `
    import {
      buildManifestPathIndex,
      lookupInPairs,
      parseStoredShard,
    } from ${JSON.stringify(join(services, "manifest-path-index.ts"))};
    import { ResolvePathQuery } from ${JSON.stringify(join(services, "manifest-queries.ts"))};
    import { scanManifestStream } from ${JSON.stringify(join(services, "manifest-scan.ts"))};
    function chunked(bytes, size = 65536) {
      let offset = 0;
      return new ReadableStream({
        pull(controller) {
          if (offset >= bytes.length) { controller.close(); return; }
          controller.enqueue(bytes.subarray(offset, offset + size));
          offset += size;
        },
      });
    }
    export default {
      async fetch(req) {
        const url = new URL(req.url);
        const op = url.searchParams.get("op");
        const n = Number(url.searchParams.get("n"));
        const path = url.searchParams.get("path") ?? "";
        const body = new Uint8Array(await req.arrayBuffer());
        const cache = caches.default;
        const key = new Request("https://bench.internal/" + url.searchParams.get("key"));
        const stored = () => new Response(body, {
          headers: { "Content-Type": "application/json", "Cache-Control": "max-age=604800" },
        });
        if (op === "scan") {
          for (let i = 0; i < n; i++) {
            const r = await scanManifestStream(chunked(body), new ResolvePathQuery(path));
            if (r.kind !== "ok") return new Response(r.kind);
          }
        } else if (op === "put") {
          for (let i = 0; i < n; i++) await cache.put(key, stored());
        } else if (op === "read" || op === "lookup") {
          await cache.put(key, stored());
          for (let i = 0; i < n; i++) {
            const hit = await cache.match(key);
            if (!hit) return new Response("miss");
            const text = await hit.text();
            if (op === "lookup") {
              const pairs = parseStoredShard(text);
              if (pairs === null || lookupInPairs(pairs, path) === undefined) return new Response("absent");
            }
          }
        } else if (op === "build") {
          for (let i = 0; i < n; i++) {
            const etag = '"' + crypto.randomUUID() + '"';
            const r = await buildManifestPathIndex({
              cache,
              origin: "https://bench.internal",
              datasetId: "nm000281",
              version: "v1.0.3",
              etag,
              readEdgeCopy: async () => ({ etag, body: chunked(body) }),
            });
            if (r !== "built") return new Response(r);
          }
        }
        return new Response("ok");
      },
    };`;
  const built = await Bun.build({
    entrypoints: ["bench-worker"],
    target: "browser",
    format: "esm",
    plugins: [
      {
        name: "bench-worker",
        setup(build) {
          build.onResolve({ filter: /^bench-worker$/ }, (a) => ({
            path: a.path,
            namespace: "bench",
          }));
          build.onLoad({ filter: /.*/, namespace: "bench" }, () => ({
            contents: entry,
            loader: "js",
          }));
        },
      },
    ],
  });
  if (!built.success) throw new Error(`bundling the bench worker failed: ${built.logs.join("\n")}`);
  const mf = new Miniflare({
    modules: true,
    script: await built.outputs[0].text(),
    compatibilityDate: "2024-12-01",
  });
  let keyCounter = 0;
  /** Wall and workerd CPU per operation: (K+1 operations) minus (1), over K, median of rounds. */
  const perOp = async (
    op: string,
    body: Uint8Array,
    k: number,
    path = "",
    rounds = 5,
  ): Promise<{ wall: number; cpu: number }> => {
    const dispatch = async (n: number): Promise<{ wall: number; cpu: number }> => {
      const key = `k${keyCounter++}`;
      const cpu0 = workerdCpuMs();
      const t0 = performance.now();
      const res = await mf.dispatchFetch(
        `http://bench/?op=${op}&n=${n}&key=${key}&path=${encodeURIComponent(path)}`,
        { method: "POST", body },
      );
      const answer = await res.text();
      const wall = performance.now() - t0;
      if (answer !== "ok") throw new Error(`workerd ${op} answered ${answer}`);
      return { wall, cpu: workerdCpuMs() - cpu0 };
    };
    await dispatch(Math.min(k, 3));
    const walls: number[] = [];
    const cpus: number[] = [];
    for (let r = 0; r < rounds; r++) {
      const one = await dispatch(1);
      const many = await dispatch(k + 1);
      walls.push((many.wall - one.wall) / k);
      cpus.push((many.cpu - one.cpu) / k);
    }
    return { wall: median(walls), cpu: median(cpus) };
  };
  const show = (x: { wall: number; cpu: number }) => `wall ${ms(x.wall)}, workerd CPU ${ms(x.cpu)}`;

  const named: [string, Uint8Array][] = [];
  if (manifestDir) {
    for (const name of (args.get("workerd-manifests") ?? "").split(",").filter(Boolean)) {
      named.push([name, readFileSync(join(manifestDir, name))]);
    }
  }
  console.log("manifest | bytes | Bun scan CPU | workerd scan | workerd CPU / Bun CPU");
  for (const [label, bytes] of [
    ["nm000132 fixture", fixtureBytes] as [string, Uint8Array],
    ["generated manifest", largeBytes] as [string, Uint8Array],
    ...named,
  ]) {
    const paths = Object.keys(
      (JSON.parse(new TextDecoder().decode(bytes)) as { files: object }).files,
    );
    const path = paths[paths.length >> 1];
    const k = bytes.length > 20_000_000 ? 4 : bytes.length > 2_000_000 ? 20 : 100;
    await scanOk(bytes, new ResolvePathQuery(path));
    const bunScans: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      bunScans.push(await cpuMs(() => scanOk(bytes, new ResolvePathQuery(path))));
    }
    const bunScan = median(bunScans);
    const w = await perOp("scan", bytes, k, path);
    console.log(
      `${label} | ${bytes.length} | ${ms(bunScan)} | ${show(w)} | ${(w.cpu / bunScan).toFixed(2)}`,
    );
  }

  const shardBytes = new TextEncoder().encode(sampleShard);
  const shardPath = (JSON.parse(sampleShard) as [string, unknown][])[255][0];
  const small = new TextEncoder().encode(
    JSON.stringify({
      format: "v1",
      header: { dataset_id: "nm000281", version: "1.0.3", created: "2026-08-31T00:21:32.972Z" },
      entry: largeFiles[shardPath],
    }),
  );
  console.log(
    `Cache API, a 512-entry shard of ${shardBytes.length} bytes and a per-path entry of ${small.length} bytes:`,
  );
  console.log(`  put of the shard: ${show(await perOp("put", shardBytes, 100))}`);
  console.log(`  put of the per-path entry: ${show(await perOp("put", small, 200))}`);
  console.log(`  match and text() of the shard: ${show(await perOp("read", shardBytes, 200))}`);
  console.log(
    `  match, text(), parse and search of the shard: ${show(await perOp("lookup", shardBytes, 200, shardPath))}`,
  );
  console.log(`  match and text() of the per-path entry: ${show(await perOp("read", small, 400))}`);

  console.log("build with real puts (512 entries, two puts in flight, header last):");
  for (const [label, bytes] of [
    ["generated manifest", largeBytes] as [string, Uint8Array],
    ...named,
  ]) {
    const paths = Object.keys(
      (JSON.parse(new TextDecoder().decode(bytes)) as { files: object }).files,
    );
    const k = bytes.length > 20_000_000 ? 2 : bytes.length > 2_000_000 ? 8 : 40;
    const scan = await perOp("scan", bytes, k, paths[0], 3);
    const build = await perOp("build", bytes, k, "", 3);
    console.log(
      `  ${label}: build ${show(build)}; scan ${show(scan)}; build/scan wall ${(build.wall / scan.wall).toFixed(2)}, CPU ${(build.cpu / scan.cpu).toFixed(2)}`,
    );
  }
  await mf.dispose();
}

// ---- 6. dataRoutes before/after on 200 distinct files of the 63.1 MB manifest

interface LargeStandinInfo {
  s3Url: string;
  rawUrl: string;
  gitPaths: string[];
  annexPaths: string[];
  warmupPaths: [string, string];
  manifestBytes: number;
  entries: number;
}

console.log(
  `\n# 6. dataRoutes before/after: ${SECTION6_FILES} distinct files (git 200 + annex 302) of the 63.1 MB manifest`,
);
const largeStandin = await spawnStandin<LargeStandinInfo>("--standin-large");
try {
  const s6Db = freshDb();
  s6Db
    .prepare(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
       VALUES ('nm000281', 'nm000281', 1, 'active', 'public', 0)`,
    )
    .run();
  s6Db
    .prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
       VALUES ('nm000281', '1.0.3', '10.82901/nemar.nm000281.v1.0.3', 'ezid', '2026-08-31 00:21:32')`,
    )
    .run();

  const s6App = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  s6App.route("/", dataRoutes);

  const s6BaseEnv = {
    DB: realD1(s6Db),
    ENVIRONMENT: "test",
    DATA_BASE_URL: "https://data.nemar.org",
    DATA_HOSTNAME: "data.nemar.org",
    S3_ENDPOINT_URL: largeStandin.info.s3Url,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "secret",
    GITHUB_RAW_BASE: largeStandin.info.rawUrl,
    TEST_BYPASS_TOKEN: BYPASS,
  } as Bindings;

  // Interleave git-tracked (200) and annexed (302) paths across shards.
  const walkCases: Array<{ path: string; expectedStatus: number }> = [];
  for (let i = 0; i < largeStandin.info.gitPaths.length; i++) {
    walkCases.push({ path: largeStandin.info.gitPaths[i], expectedStatus: 200 });
    walkCases.push({ path: largeStandin.info.annexPaths[i], expectedStatus: 302 });
  }

  const runWalk = async (
    label: string,
    disablePathIndex: boolean,
  ): Promise<{ totalCpu: number; cpuPer: number; wallPer: number; buildCpu?: number }> => {
    const s6Cache = new DrainingCache();
    (globalThis as { caches?: unknown }).caches = { default: s6Cache };
    resetManifestAnswerMemo();
    const runEnv = (
      disablePathIndex ? { ...s6BaseEnv, MANIFEST_PATH_INDEX_DISABLED: "1" } : s6BaseEnv
    ) as Bindings;

    // Warm edge copy (`rewrite`) outside the timed walk.
    const warm1 = await s6App.request(
      `https://data.nemar.org/nm000281/v1.0.3/${encodePath(largeStandin.info.warmupPaths[0])}`,
      { method: "HEAD", headers: { "X-Test-Bypass": BYPASS } },
      runEnv,
    );
    if (warm1.status !== 200) throw new Error(`${label} warm1 failed: ${warm1.status}`);

    let buildCpu: number | undefined;
    if (!disablePathIndex) {
      resetManifestAnswerMemo();
      const bCpu0 = process.cpuUsage();
      const warm2 = await s6App.request(
        `https://data.nemar.org/nm000281/v1.0.3/${encodePath(largeStandin.info.warmupPaths[1])}`,
        { method: "HEAD", headers: { "X-Test-Bypass": BYPASS } },
        runEnv,
      );
      const bUsed = process.cpuUsage(bCpu0);
      buildCpu = (bUsed.user + bUsed.system) / 1000;
      if (warm2.status !== 200) throw new Error(`${label} warm2 failed: ${warm2.status}`);
      if (!(warm2.headers.get("Server-Timing") ?? "").includes('build;desc="scheduled"')) {
        throw new Error(`${label} warm2 did not schedule build`);
      }
      resetManifestAnswerMemo();
    }

    const descs = new Map<string, number>();
    const statuses = new Map<number, number>();
    const savedWarn = console.warn;
    console.warn = () => {};
    let totalCpu = 0;
    let totalWall = 0;
    try {
      const cpu0 = process.cpuUsage();
      const t0 = performance.now();
      for (const c of walkCases) {
        const res = await s6App.request(
          `https://data.nemar.org/nm000281/v1.0.3/${encodePath(c.path)}`,
          { headers: { "X-Test-Bypass": BYPASS } },
          runEnv,
        );
        if (res.status !== c.expectedStatus) {
          throw new Error(`${label} ${c.path}: expected ${c.expectedStatus}, got ${res.status}`);
        }
        await res.arrayBuffer();
        statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
        const m = /manifest;dur=[\d.]+;desc="(\w+)"/.exec(res.headers.get("Server-Timing") ?? "");
        const d = m?.[1] ?? "none";
        descs.set(d, (descs.get(d) ?? 0) + 1);
      }
      totalWall = performance.now() - t0;
      const used = process.cpuUsage(cpu0);
      totalCpu = (used.user + used.system) / 1000;
    } finally {
      console.warn = savedWarn;
    }

    const cpuPer = totalCpu / walkCases.length;
    const wallPer = totalWall / walkCases.length;
    console.log(
      `${label}: total CPU ${ms(totalCpu)} (${ms(cpuPer)}/req), wall ${ms(wallPer)}/req, statuses ${JSON.stringify(Object.fromEntries(statuses))}, manifest desc ${JSON.stringify(Object.fromEntries(descs))}`,
    );
    if (buildCpu !== undefined) {
      console.log(
        `  index build-trigger request (1 scan + 293 shard puts + header): CPU ${ms(buildCpu)}`,
      );
    }
    return { totalCpu, cpuPer, wallPer, buildCpu };
  };

  console.log(
    `manifest: ${largeStandin.info.manifestBytes} bytes, ${largeStandin.info.entries} entries`,
  );
  const before = await runWalk("before (kill switch on, MANIFEST_PATH_INDEX_DISABLED=1)", true);
  const after = await runWalk("after  (kill switch off, path index active)", false);
  const dropPct = (1 - after.totalCpu / before.totalCpu) * 100;
  console.log(
    `walk CPU reduction: ${dropPct.toFixed(2)}% (${ms(before.cpuPer)}/req -> ${ms(after.cpuPer)}/req)`,
  );
} finally {
  largeStandin.stop();
}
