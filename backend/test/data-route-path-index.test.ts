/**
 * ETag-keyed version manifest path index at the HTTP route (ADR 0150, #1509, Card 3).
 *
 * Drives the real `dataRoutes` Hono app, real SQLite D1 (all migrations), real
 * loopback S3 and raw-content stand-ins, real `DrainingCache`, the real
 * nm000132 v1.1.1 manifest fixture, and the 63.1 MB nm000281-shape manifest.
 * Every response is compared byte for byte against the same request with no
 * edge cache (`sendUncached`) across status, body, and all headers except
 * `Server-Timing`.
 *
 * CI TIER: unit-pure. Offline: no network, no live hosts.
 */

import type { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { dataRoutes } from "../src/routes/data";
import type { VersionManifest } from "../src/services/manifest";
import {
  INDEX_FAILED_TTL_SECONDS,
  type StoredIndexHeaderOk,
  manifestIndexHeaderKey,
  manifestIndexShardKey,
  shardFor,
} from "../src/services/manifest-path-index";
import {
  MANIFEST_TRUST_WINDOW_MS,
  PATH_ANSWER_MIN_MANIFEST_BYTES,
  resetManifestAnswerMemo,
} from "../src/services/manifest-source";
import { latestAliasKey, publicGateKey } from "../src/services/public-gate";
import type { Bindings, Variables } from "../src/types/bindings";
import { DrainingCache, keyFor } from "./helpers/cache";
import { freshDb, realD1 } from "./helpers/d1";
import {
  largeManifestEntryCount,
  largeManifestPaths,
  largeManifestPieces,
} from "./helpers/large-manifest";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const CURRENT_TEXT = readFileSync(
  join(import.meta.dir, "fixtures/manifest-nm000132-v1.1.1.json"),
  "utf8",
);
const CURRENT: VersionManifest = JSON.parse(CURRENT_TEXT);

const REMOVED_FILE = "sub-001/eeg/sub-001_task-ERN_desc-old_eeg.set";
const PRIOR: VersionManifest = {
  ...CURRENT,
  version: "1.0.0",
  files: Object.fromEntries(
    [
      ...Object.entries(CURRENT.files),
      [REMOVED_FILE, { key: "SHA256E-s10--aaaa.set", size: 10, checksum: "sha256:aaaa" }],
      ["CITATION.cff", { key: "git:bbbb", size: 20, checksum: "git:bbbb" }],
      [
        "sub-999/eeg/sub-999_task-ERN_eeg.set",
        { key: "SHA256E-s30--cccc.set", size: 30, checksum: "sha256:cccc" },
      ],
    ].sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1)),
  ),
};
const PRIOR_TEXT = JSON.stringify(PRIOR, null, 2);

const SMALL = "nm000132";
const SMALL_OBJECT = `/${SMALL}/version/v1.1.1.json`;
const LARGE_ID = "nm000281";
const LARGE_VERSION = "v1.0.3";
const LARGE_OBJECT = `/${LARGE_ID}/version/${LARGE_VERSION}.json`;
const LARGE_OPTS = { subjects: 374, runsPerSession: 50, datasetId: LARGE_ID, version: "1.0.3" };
const ORIGIN = "https://data.nemar.org";
const INDEX_PREFIX = `${ORIGIN}/__nemar-internal/manifest-index/`;
const BYPASS = "path-index-route-bypass";
const T0 = Date.parse("2026-12-25T12:00:00.000Z");

const FILES = Object.keys(CURRENT.files);
const ANNEX = FILES.filter((p) => !CURRENT.files[p].key.startsWith("git:"));
const GIT = FILES.filter((p) => CURRENT.files[p].key.startsWith("git:"));
const STORED_ANNEX = [...ANNEX]
  .sort((a, b) => CURRENT.files[a].size - CURRENT.files[b].size)
  .slice(0, 40);

const ABSENT = [
  REMOVED_FILE,
  "CITATION.cff",
  "sub-999/eeg/sub-999_task-ERN_eeg.set",
  "sub-001/never.txt",
  "nope",
  "participants.tsv.bak",
  "PARTICIPANTS.TSV",
  "sub-001/eeg/sub-001_task-ERN_eeg.set.gz",
  "sub-001/eeg/missing_eeg.json",
  "sub-002/anat/sub-002_T1w.nii.gz",
  "stimuli/task-N170/cars/none.bmp",
  "code/none.m",
  ".nemar/none.json",
  "dataset_description.json/child",
  "sub-040/eeg/sub-040_task-ERN_events.tsv",
  "derivatives/x.json",
  "sub-001/eeg/sub-001_task-ERN_channels.tsv~",
  "sub-001/ses-01/eeg/x.set",
  "stimuli/task-MMN/video.mp4",
  "README",
];

const DIRS = [
  "sub-001",
  "sub-001/eeg",
  "sub-002/eeg",
  "stimuli",
  "stimuli/task-MMN",
  "stimuli/task-N170",
  "stimuli/task-N170/cars scrambled",
  "stimuli/task-N400",
  "code",
  ".nemar",
];

const notGate = (key: string) => !key.includes("/__nemar-internal/public-gate/");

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

class ObservingCache extends DrainingCache {
  readonly matchedKeys: string[] = [];
  readonly putKeys: string[] = [];

  override async match(request: RequestInfo | URL): Promise<Response | undefined> {
    this.matchedKeys.push(keyFor(request));
    return super.match(request);
  }

  override async put(request: RequestInfo | URL, response: Response): Promise<void> {
    this.putKeys.push(keyFor(request));
    return super.put(request, response);
  }

  indexKeysStored(): string[] {
    return [...this.store.keys()].filter((k) => k.startsWith(INDEX_PREFIX));
  }
}

let s3: S3ManifestStandin;
let raw: import("bun").Server;
const rawBodies = new Map<string, Uint8Array>();
let db: Database;
let cache: ObservingCache;
let originalCaches: unknown;

function seed(id: string, visibility: "public" | "private", versions: [string, string][]): void {
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
     VALUES (?, ?, 1, 'active', ?, 0)`,
  ).run(id, id, visibility);
  for (const [version, createdAt] of versions) {
    db.prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
       VALUES (?, ?, ?, 'ezid', ?)`,
    ).run(id, version, `10.5072/FK2${id}${version}`, createdAt);
  }
}

beforeAll(() => {
  originalCaches = (globalThis as { caches?: unknown }).caches;
  s3 = startS3ManifestStandin();
  for (const path of STORED_ANNEX) {
    const file = CURRENT.files[path];
    s3.put(`/${SMALL}/objects/${file.key}`, new Uint8Array(file.size));
  }
  raw = Bun.serve({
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
      // 503 stops the broker before any GitHub API blob fallback.
      return new Response("unavailable", { status: 503 });
    },
  });
});

afterAll(() => {
  s3.stop();
  raw.stop(true);
  (globalThis as { caches?: unknown }).caches = originalCaches;
  setSystemTime();
});

beforeEach(() => {
  setSystemTime(new Date(T0));
  db = freshDb();
  seed(SMALL, "public", [
    ["1.0.0", "2026-03-14 12:20:43"],
    ["1.1.1", "2026-04-04 06:05:15"],
  ]);
  s3.put(SMALL_OBJECT, CURRENT_TEXT);
  s3.put(`/${SMALL}/version/v1.0.0.json`, PRIOR_TEXT);
  s3.log.length = 0;
  cache = new ObservingCache();
  (globalThis as { caches?: unknown }).caches = { default: cache };
  resetManifestAnswerMemo();
});

afterEach(() => {
  setSystemTime();
});

function app(): Hono<{ Bindings: Bindings; Variables: Variables }> {
  const hono = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  hono.route("/", dataRoutes);
  return hono;
}

function env(overrides: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    DATA_BASE_URL: ORIGIN,
    DATA_HOSTNAME: "data.nemar.org",
    S3_ENDPOINT_URL: s3.url,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "secret",
    GITHUB_RAW_BASE: `http://127.0.0.1:${raw.port}`,
    TEST_BYPASS_TOKEN: BYPASS,
    ...overrides,
  } as Bindings;
}

function urlOf(datasetId: string, version: string, path: string): string {
  return `/${datasetId}/${version}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

async function send(
  path: string,
  init: RequestInit = {},
  overrides: Partial<Bindings> = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("X-Test-Bypass", BYPASS);
  return app().request(`${ORIGIN}${path}`, { ...init, headers }, env(overrides));
}

async function sendUncached(
  path: string,
  init: RequestInit = {},
  overrides: Partial<Bindings> = {},
): Promise<Response> {
  const installed = (globalThis as { caches?: unknown }).caches;
  (globalThis as { caches?: unknown }).caches = undefined;
  try {
    return await send(path, init, overrides);
  } finally {
    (globalThis as { caches?: unknown }).caches = installed;
  }
}

interface Snapshot {
  status: number;
  headers: [string, string][];
  body: Uint8Array;
}

async function snapshot(res: Response): Promise<Snapshot> {
  const headers = [...res.headers.entries()]
    .filter(([name]) => name.toLowerCase() !== "server-timing")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { status: res.status, headers, body: new Uint8Array(await res.arrayBuffer()) };
}

function manifestDesc(res: Response): string | null {
  const match = res.headers.get("Server-Timing")?.match(/manifest;dur=[\d.]+;desc="([a-z]+)"/);
  return match ? match[1] : null;
}

function indexDesc(res: Response): string | null {
  const match = res.headers.get("Server-Timing")?.match(/index;dur=[\d.]+;desc="([^"]+)"/);
  return match ? match[1] : null;
}

function hasBuildScheduled(res: Response): boolean {
  return (res.headers.get("Server-Timing") ?? "").includes('build;desc="scheduled"');
}

function etagOf(object: string): string {
  const stored = s3.objects.get(object);
  if (!stored) throw new Error(`no object ${object}`);
  return stored.etag;
}

function readsOf(datasetId: string): string[] {
  return s3.log
    .filter((r) => r.path.startsWith(`/${datasetId}/`))
    .map((r) => `${r.method} ${r.ifNoneMatch ? "INM " : ""}${r.status} ${r.path}`);
}

/** Warm edge copy (`rewrite`) and build the path index (`fresh` + `build;desc="scheduled"`). */
async function warmIndex(
  datasetId: string,
  version: string,
  firstPath: string,
  secondPath: string,
): Promise<void> {
  const first = await send(urlOf(datasetId, version, firstPath), { method: "HEAD" });
  expect(manifestDesc(first)).toBe("rewrite");
  resetManifestAnswerMemo();
  const second = await send(urlOf(datasetId, version, secondPath), { method: "HEAD" });
  expect(manifestDesc(second)).toBe("fresh");
  expect(indexDesc(second)).toBe("none reads=1");
  expect(hasBuildScheduled(second)).toBe(true);
  resetManifestAnswerMemo();
}

async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const keep = (...args: unknown[]) => {
    lines.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
  };
  console.log = keep;
  console.warn = keep;
  console.error = keep;
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = saved.log;
    console.warn = saved.warn;
    console.error = saved.error;
  }
}

const SWEEP_TIMEOUT_MS = 180_000;

describe("full route parity on nm000132 (I9, I10)", () => {
  const METHODS: { name: string; init: RequestInit }[] = [
    { name: "GET", init: {} },
    { name: "HEAD", init: { method: "HEAD" } },
    { name: "Range bytes=0-99", init: { headers: { Range: "bytes=0-99" } } },
  ];

  for (const { name, init } of METHODS) {
    test(
      `${name}: all 1,462 files, 20 absent, and 10 dirs match sendUncached byte for byte`,
      async () => {
        await warmIndex(SMALL, "v1.1.1", "participants.tsv", "README.md");
        const { result, lines } = await quietly(async () => {
          let fileHitsWithTiming = 0;
          for (const path of [...FILES, ...ABSENT, ...DIRS]) {
            const isFile = Object.hasOwn(CURRENT.files, path);
            const url = urlOf(SMALL, "v1.1.1", path);
            resetManifestAnswerMemo();
            const expected = await snapshot(await sendUncached(url, init));
            resetManifestAnswerMemo();
            const res = await send(url, init);
            const mDesc = manifestDesc(res);
            const iDesc = indexDesc(res);
            const actual = await snapshot(res);
            expect(actual, `${name} ${path}`).toEqual(expected);

            if (isFile) {
              if (init.method === "HEAD") {
                expect(mDesc, path).toBe("index");
                expect(iDesc, path).toMatch(/^hit reads=\d+$/);
              }
              if (mDesc !== null) {
                expect(mDesc, path).toBe("index");
                expect(iDesc, path).toMatch(/^hit reads=\d+$/);
                fileHitsWithTiming++;
              }
            } else {
              expect(mDesc, path).not.toBe("index");
              if (iDesc !== null) expect(iDesc, path).not.toMatch(/^hit /);
            }
          }
          return { fileHitsWithTiming };
        });

        expect(lines.filter((l) => l.includes("[manifest-index]"))).toEqual([]);
        if (init.method === "HEAD") expect(result.fileHitsWithTiming).toBe(FILES.length);
        else expect(result.fileHitsWithTiming).toBe(GIT.length + STORED_ANNEX.length);
      },
      SWEEP_TIMEOUT_MS,
    );
  }

  test("Range malformed (streamed 200) and unsatisfiable (416) match sendUncached via index", async () => {
    await warmIndex(SMALL, "v1.1.1", "participants.tsv", "README.md");
    const path = STORED_ANNEX[0];
    const url = urlOf(SMALL, "v1.1.1", path);

    for (const [label, rangeHeader, expectedStatus] of [
      ["plain range", "bytes=0-99", 302],
      ["malformed multi-range", "bytes=0-9, 20-29", 200],
      ["unsatisfiable range", "bytes=999999999-", 416],
    ] as const) {
      const init: RequestInit = { headers: { Range: rangeHeader } };
      resetManifestAnswerMemo();
      const expected = await snapshot(await sendUncached(url, init));
      expect(expected.status, label).toBe(expectedStatus);
      resetManifestAnswerMemo();
      const res = await send(url, init);
      expect(manifestDesc(res), label).toBe("index");
      expect(indexDesc(res), label).toMatch(/^hit reads=\d+$/);
      expect(await snapshot(res), label).toEqual(expected);
    }
  });

  test("prior-version HTML directory diff matches sendUncached and never answers from index", async () => {
    await warmIndex(SMALL, "v1.1.1", "participants.tsv", "README.md");
    const html = { headers: { Accept: "text/html" } };
    for (const dir of ["sub-001/eeg/", "sub-001/", "stimuli/task-N170/"]) {
      const url = `/${SMALL}/v1.1.1/${dir}`;
      resetManifestAnswerMemo();
      const expected = await snapshot(await sendUncached(url, html));
      resetManifestAnswerMemo();
      const res = await send(url, html);
      expect(manifestDesc(res), dir).not.toBe("index");
      expect(await snapshot(res), dir).toEqual(expected);
    }
    const footer = await send(`/${SMALL}/v1.1.1/sub-001/eeg/`, html);
    expect(await footer.text()).toContain("Files removed since v1.0.0 (1)");
  });
});

describe("63.1 MB nm000281-shape manifest parity across GET (git 200 + annex 302), HEAD, and Range", () => {
  test(
    "200 sampled paths hit the index and match sendUncached byte for byte",
    async () => {
      const allPaths = [...largeManifestPaths(LARGE_OPTS)];
      const gitIndices: number[] = [];
      const annexIndices: number[] = [];
      for (let i = 0; i < allPaths.length; i++) {
        if (allPaths[i].endsWith(".bdf")) annexIndices.push(i);
        else gitIndices.push(i);
      }

      // 100 git-tracked + 100 annexed paths spread across the full 149,979-entry manifest.
      const pickSpread = (indices: number[], count: number): number[] => {
        const step = Math.floor(indices.length / count);
        return Array.from({ length: count }, (_, k) => indices[k * step]);
      };
      const sampledGit = pickSpread(gitIndices, 100);
      const sampledAnnex = pickSpread(annexIndices, 100);

      const overrides = new Map<number, string>();
      const encoder = new TextEncoder();
      for (const idx of sampledGit) {
        const path = allPaths[idx];
        const body = encoder.encode(`{"path":${JSON.stringify(path)},"idx":${idx}}\n`);
        const sha = await gitBlobSha(body);
        rawBodies.set(`/nemarDatasets/${LARGE_ID}/${LARGE_VERSION}/${path}`, body);
        const comma = idx === 0 ? "" : ",";
        overrides.set(
          idx,
          `${comma}\n    ${JSON.stringify(path)}: {\n      "key": "git:${sha}",\n      "size": ${body.byteLength},\n      "checksum": "git:${sha}",\n      "bytes_url": "https://raw.githubusercontent.com/nemarDatasets/${LARGE_ID}/${LARGE_VERSION}/${path}"\n    }`,
        );
      }
      for (const idx of sampledAnnex) {
        const path = allPaths[idx];
        const size = 256 + (idx % 512);
        const hash = idx.toString(16).padStart(64, "0");
        const key = `SHA256E-s${size}--${hash}.bdf`;
        const body = new Uint8Array(size);
        body.fill(idx & 0xff);
        s3.put(`/${LARGE_ID}/objects/${key}`, body);
        const comma = idx === 0 ? "" : ",";
        overrides.set(
          idx,
          `${comma}\n    ${JSON.stringify(path)}: {\n      "key": "${key}",\n      "size": ${size},\n      "checksum": "sha256:${hash}",\n      "bytes_url": "https://data.nemar.org/${LARGE_ID}/${LARGE_VERSION}/${path}"\n    }`,
        );
      }

      const pieces: string[] = [];
      let pieceIndex = -1;
      for (const piece of largeManifestPieces(LARGE_OPTS)) {
        const override = pieceIndex >= 0 ? overrides.get(pieceIndex) : undefined;
        pieces.push(override ?? piece);
        pieceIndex++;
      }
      const largeText = pieces.join("");
      expect(largeManifestEntryCount(LARGE_OPTS)).toBe(149_979);
      expect(largeText.length).toBeGreaterThan(60_000_000);

      seed(LARGE_ID, "public", [["1.0.3", "2026-08-31 00:21:32"]]);
      s3.put(LARGE_OBJECT, largeText);

      // Warm edge copy and build the 293-shard index using two unsampled paths.
      await warmIndex(LARGE_ID, LARGE_VERSION, allPaths[2], allPaths[3]);
      const shardKeys = cache.indexKeysStored().filter((k) => k.includes("/shard-"));
      expect(shardKeys.length).toBe(293);

      // Drive all 200 sampled paths across GET (git 200 + annex 302), HEAD, and Range (302, 200, 416).
      const cases: Array<{ path: string; init: RequestInit; expectedStatus: number }> = [];
      for (let i = 0; i < 100; i++) {
        const gitPath = allPaths[sampledGit[i]];
        const annexPath = allPaths[sampledAnnex[i]];
        cases.push(
          i < 70
            ? { path: gitPath, init: {}, expectedStatus: 200 }
            : { path: gitPath, init: { method: "HEAD" }, expectedStatus: 200 },
        );
        if (i < 50) {
          cases.push({ path: annexPath, init: {}, expectedStatus: 302 });
        } else if (i < 70) {
          cases.push({ path: annexPath, init: { method: "HEAD" }, expectedStatus: 200 });
        } else if (i < 80) {
          cases.push({
            path: annexPath,
            init: { headers: { Range: "bytes=0-99" } },
            expectedStatus: 302,
          });
        } else if (i < 90) {
          cases.push({
            path: annexPath,
            init: { headers: { Range: "bytes=0-9, 20-29" } },
            expectedStatus: 200,
          });
        } else {
          cases.push({
            path: annexPath,
            init: { headers: { Range: "bytes=999999999-" } },
            expectedStatus: 416,
          });
        }
      }
      expect(cases.length).toBe(200);

      const { result: seenStatuses, lines } = await quietly(async () => {
        const statuses = new Map<number, number>();
        for (const c of cases) {
          const url = urlOf(LARGE_ID, LARGE_VERSION, c.path);
          resetManifestAnswerMemo();
          const expected = await snapshot(await sendUncached(url, c.init));
          expect(expected.status, c.path).toBe(c.expectedStatus);
          resetManifestAnswerMemo();
          const res = await send(url, c.init);
          expect(manifestDesc(res), c.path).toBe("index");
          expect(indexDesc(res), c.path).toMatch(/^hit reads=\d+$/);
          expect(await snapshot(res), c.path).toEqual(expected);
          statuses.set(expected.status, (statuses.get(expected.status) ?? 0) + 1);
        }
        return statuses;
      });

      expect(lines.filter((l) => l.includes("[manifest-index]"))).toEqual([]);
      expect(seenStatuses.get(200)).toBe(130);
      expect(seenStatuses.get(302)).toBe(60);
      expect(seenStatuses.get(416)).toBe(10);
    },
    SWEEP_TIMEOUT_MS,
  );
});

describe("rewritten manifest invalidates old ETag index past trust window (I3)", () => {
  test("GET and HEAD serve new checksum and removal after S3 rewrite + 60 s", async () => {
    const changedPath = STORED_ANNEX[0];
    const removedPath = STORED_ANNEX[1];
    const oldEtag = etagOf(SMALL_OBJECT);

    await warmIndex(SMALL, "v1.1.1", "participants.tsv", "README.md");
    const beforeChanged = await send(urlOf(SMALL, "v1.1.1", changedPath), { method: "HEAD" });
    expect(manifestDesc(beforeChanged)).toBe("index");
    expect(beforeChanged.headers.get("ETag")).toBe(`"${CURRENT.files[changedPath].checksum}"`);

    const rewrittenFiles = { ...CURRENT.files };
    rewrittenFiles[changedPath] = {
      ...CURRENT.files[changedPath],
      checksum: "sha256:rewritten-for-index-test",
    };
    delete rewrittenFiles[removedPath];
    s3.put(SMALL_OBJECT, JSON.stringify({ ...CURRENT, files: rewrittenFiles }, null, 2));
    const newEtag = etagOf(SMALL_OBJECT);
    expect(newEtag).not.toBe(oldEtag);

    setSystemTime(new Date(T0 + MANIFEST_TRUST_WINDOW_MS + 1_000));
    resetManifestAnswerMemo();

    const expectedChangedHead = await snapshot(
      await sendUncached(urlOf(SMALL, "v1.1.1", changedPath), { method: "HEAD" }),
    );
    const expectedChangedGet = await snapshot(
      await sendUncached(urlOf(SMALL, "v1.1.1", changedPath)),
    );
    const expectedRemovedHead = await snapshot(
      await sendUncached(urlOf(SMALL, "v1.1.1", removedPath), { method: "HEAD" }),
    );
    const expectedRemovedGet = await snapshot(
      await sendUncached(urlOf(SMALL, "v1.1.1", removedPath)),
    );

    resetManifestAnswerMemo();
    const afterChangedHead = await send(urlOf(SMALL, "v1.1.1", changedPath), { method: "HEAD" });
    expect(manifestDesc(afterChangedHead)).toBe("rewrite");
    expect(afterChangedHead.headers.get("ETag")).toBe('"sha256:rewritten-for-index-test"');
    expect(await snapshot(afterChangedHead)).toEqual(expectedChangedHead);

    resetManifestAnswerMemo();
    const afterChangedGet = await send(urlOf(SMALL, "v1.1.1", changedPath));
    expect(manifestDesc(afterChangedGet)).toBe("answer");
    expect(afterChangedGet.headers.get("ETag")).toBe('"sha256:rewritten-for-index-test"');
    expect(await snapshot(afterChangedGet)).toEqual(expectedChangedGet);

    // Another path under the new ETag triggers building the new ETag's index.
    resetManifestAnswerMemo();
    const buildNew = await send(urlOf(SMALL, "v1.1.1", "participants.tsv"), { method: "HEAD" });
    expect(manifestDesc(buildNew)).toBe("fresh");
    expect(hasBuildScheduled(buildNew)).toBe(true);

    // Under the new ETag, the removed path is 404 on HEAD and GET (never answered from old index).
    resetManifestAnswerMemo();
    const afterRemovedHead = await send(urlOf(SMALL, "v1.1.1", removedPath), { method: "HEAD" });
    expect(afterRemovedHead.status).toBe(404);
    expect(await snapshot(afterRemovedHead)).toEqual(expectedRemovedHead);

    resetManifestAnswerMemo();
    const afterRemovedGet = await send(urlOf(SMALL, "v1.1.1", removedPath));
    expect(afterRemovedGet.status).toBe(404);
    expect(await snapshot(afterRemovedGet)).toEqual(expectedRemovedGet);

    // New ETag's index now answers the changed file with its new checksum.
    resetManifestAnswerMemo();
    const indexedNew = await send(urlOf(SMALL, "v1.1.1", changedPath), { method: "HEAD" });
    expect(manifestDesc(indexedNew)).toBe("index");
    expect(indexedNew.headers.get("ETag")).toBe('"sha256:rewritten-for-index-test"');
  });
});

describe("evicted shard falls through cleanly and heals after 600 s backoff (I11)", () => {
  test("deleting shard-1 falls through to scan on GET and HEAD, then rebuilds past 600 s", async () => {
    await warmIndex(SMALL, "v1.1.1", "participants.tsv", "README.md");
    const etag = etagOf(SMALL_OBJECT);
    const headerEntry = cache.store.get(manifestIndexHeaderKey(ORIGIN, SMALL, "v1.1.1", etag));
    expect(headerEntry).toBeDefined();
    const header = JSON.parse(new TextDecoder().decode(headerEntry?.body)) as StoredIndexHeaderOk;
    expect(header.firsts.length).toBeGreaterThanOrEqual(2);

    const evictedShard = shardFor(header.firsts, STORED_ANNEX[0]);
    expect(evictedShard).toBeGreaterThanOrEqual(0);
    const shardFiles = STORED_ANNEX.filter((p) => shardFor(header.firsts, p) === evictedShard);
    const shardExtra = FILES.filter(
      (p) => shardFor(header.firsts, p) === evictedShard && !shardFiles.includes(p),
    );
    expect(shardFiles.length).toBeGreaterThanOrEqual(1);
    expect(shardExtra.length).toBeGreaterThanOrEqual(2);

    const brokenPathA = shardFiles[0];
    const brokenPathB = shardExtra[0];
    const shardKey = manifestIndexShardKey(ORIGIN, SMALL, "v1.1.1", etag, evictedShard);
    expect(cache.store.delete(shardKey)).toBe(true);

    // Inside the 600 s cooldown: GET and HEAD fall through to scan, identical response, no rebuild yet.
    for (const [label, path, init] of [
      ["GET broken shard", brokenPathA, {}],
      ["HEAD broken shard", brokenPathB, { method: "HEAD" }],
    ] as const) {
      const url = urlOf(SMALL, "v1.1.1", path);
      resetManifestAnswerMemo();
      const expected = await snapshot(await sendUncached(url, init));
      resetManifestAnswerMemo();
      const res = await send(url, init);
      expect(manifestDesc(res), label).toBe("fresh");
      expect(indexDesc(res), label).toMatch(/^broken reads=\d+$/);
      expect(hasBuildScheduled(res), label).toBe(false);
      expect(await snapshot(res), label).toEqual(expected);
    }
    expect(cache.store.has(shardKey)).toBe(false);

    // Past the 600 s backoff: an uncached path in the evicted shard triggers a rebuild that restores it.
    const healPath = shardExtra[1];
    setSystemTime(new Date(T0 + (INDEX_FAILED_TTL_SECONDS + 1) * 1000));
    resetManifestAnswerMemo();
    const healRes = await send(urlOf(SMALL, "v1.1.1", healPath), { method: "HEAD" });
    expect(manifestDesc(healRes)).toBe("revalidated");
    expect(indexDesc(healRes)).toMatch(/^broken reads=\d+$/);
    expect(hasBuildScheduled(healRes)).toBe(true);
    expect(cache.store.has(shardKey)).toBe(true);

    // Next GET and HEAD on shard-1 hit the healed index again.
    resetManifestAnswerMemo();
    const healedGet = await send(urlOf(SMALL, "v1.1.1", brokenPathA));
    expect(manifestDesc(healedGet)).toBe("index");
    expect(indexDesc(healedGet)).toMatch(/^hit reads=\d+$/);
    resetManifestAnswerMemo();
    const healedHead = await send(urlOf(SMALL, "v1.1.1", brokenPathB), { method: "HEAD" });
    expect(manifestDesc(healedHead)).toBe("index");
    expect(indexDesc(healedHead)).toMatch(/^hit reads=\d+$/);
  });
});

describe("out-of-order manifest refuses index once and falls back to per-path cache (I6)", () => {
  test("descending keys store refusal header, scan once, and answer repeats from per-path cache", async () => {
    const id = "nm000921";
    const descendingManifest = {
      ...CURRENT,
      dataset_id: id,
      version: "1.0.0",
      files: Object.fromEntries(Object.entries(CURRENT.files).reverse()),
    };
    const text = JSON.stringify(descendingManifest, null, 2);
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThanOrEqual(
      PATH_ANSWER_MIN_MANIFEST_BYTES,
    );
    seed(id, "public", [["1.0.0", "2026-12-01 00:00:00"]]);
    s3.put(`/${id}/version/v1.0.0.json`, text);
    const annexPath = STORED_ANNEX[0];
    const annexFile = CURRENT.files[annexPath];
    s3.put(`/${id}/objects/${annexFile.key}`, new Uint8Array(annexFile.size));

    const pathA = "participants.tsv";
    const pathB = "dataset_description.json";
    const etag = etagOf(`/${id}/version/v1.0.0.json`);

    // 1st request: rewrite (no build). 2nd request: fresh -> builds and writes refusal header once.
    expect(manifestDesc(await send(urlOf(id, "v1.0.0", pathA), { method: "HEAD" }))).toBe(
      "rewrite",
    );
    resetManifestAnswerMemo();
    const trigger = await send(urlOf(id, "v1.0.0", pathB), { method: "HEAD" });
    expect(manifestDesc(trigger)).toBe("fresh");
    expect(hasBuildScheduled(trigger)).toBe(true);

    const headerKey = manifestIndexHeaderKey(ORIGIN, id, "v1.0.0", etag);
    const storedHeader = JSON.parse(new TextDecoder().decode(cache.store.get(headerKey)?.body)) as {
      refused?: boolean;
    };
    expect(storedHeader.refused).toBe(true);

    // Same isolate (refusal header already memoized): new path sees `refused reads=0` and scans.
    const firstAnnexGet = await send(urlOf(id, "v1.0.0", annexPath));
    expect(manifestDesc(firstAnnexGet)).toBe("fresh");
    expect(indexDesc(firstAnnexGet)).toBe("refused reads=0");
    expect(hasBuildScheduled(firstAnnexGet)).toBe(false);
    const firstAnnexSnap = await snapshot(firstAnnexGet);
    resetManifestAnswerMemo();
    const expectedAnnexGet = await snapshot(await sendUncached(urlOf(id, "v1.0.0", annexPath)));
    expect(firstAnnexSnap).toEqual(expectedAnnexGet);

    // Next isolate (memo reset): refusal header read once, per-path cache answers repeats (`answer`).
    resetManifestAnswerMemo();
    const repeatGet = await send(urlOf(id, "v1.0.0", annexPath));
    expect(manifestDesc(repeatGet)).toBe("answer");
    expect(indexDesc(repeatGet)).toBe("refused reads=1");
    expect(await snapshot(repeatGet)).toEqual(expectedAnnexGet);

    const repeatHead = await send(urlOf(id, "v1.0.0", pathB), { method: "HEAD" });
    expect(manifestDesc(repeatHead)).toBe("answer");
    expect(indexDesc(repeatHead)).toBe("refused reads=0");
    const repeatHeadSnap = await snapshot(repeatHead);
    resetManifestAnswerMemo();
    const expectedHead = await snapshot(
      await sendUncached(urlOf(id, "v1.0.0", pathB), { method: "HEAD" }),
    );
    expect(repeatHeadSnap).toEqual(expectedHead);
  });
});

describe("private dataset gate runs before path index (I1, ADR 0173)", () => {
  test("flipping private and purging gate key refuses GET, HEAD, and Range with 0 index/S3 reads", async () => {
    const path = STORED_ANNEX[0];
    const url = urlOf(SMALL, "v1.1.1", path);
    await warmIndex(SMALL, "v1.1.1", "participants.tsv", "README.md");

    // Confirm index and gate are both warm before flipping visibility.
    const warm = await send(url, { method: "HEAD" });
    expect(warm.status).toBe(200);
    expect(manifestDesc(warm)).toBe("index");
    expect(cache.store.has(publicGateKey(env(), SMALL))).toBe(true);

    db.prepare("UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?").run(SMALL);
    cache.store.delete(publicGateKey(env(), SMALL));
    resetManifestAnswerMemo();
    const matchesBefore = cache.matchedKeys.length;
    s3.log.length = 0;

    for (const init of [{}, { method: "HEAD" }, { headers: { Range: "bytes=0-99" } }]) {
      const res = await send(url, init);
      expect(res.status).toBe(404);
      if (init.method !== "HEAD") {
        expect(await res.json()).toEqual({ error: "Dataset not found" });
      }
    }

    const newMatches = cache.matchedKeys.slice(matchesBefore);
    expect(newMatches.length).toBe(3);
    expect(newMatches.filter(notGate)).toEqual([]);
    expect(readsOf(SMALL)).toEqual([]);
  });
});

describe("latest alias, annex 403->503, and kill switch (I13, I14)", () => {
  test("latest reuses resolved v1.1.1 index and never keys any index entry under latest (I13)", async () => {
    const path = STORED_ANNEX[0];
    await warmIndex(SMALL, "v1.1.1", "participants.tsv", "README.md");

    for (const init of [{ method: "HEAD" }, {}]) {
      resetManifestAnswerMemo();
      const expected = await snapshot(await sendUncached(urlOf(SMALL, "latest", path), init));
      resetManifestAnswerMemo();
      const res = await send(urlOf(SMALL, "latest", path), init);
      expect(manifestDesc(res)).toBe("index");
      expect(indexDesc(res)).toMatch(/^hit reads=\d+$/);
      expect(await snapshot(res)).toEqual(expected);
    }

    const alias = latestAliasKey(env(), SMALL);
    const allKeys = [...cache.store.keys(), ...cache.matchedKeys, ...cache.putKeys];
    expect(allKeys.filter((k) => k.includes("latest") && k !== alias)).toEqual([]);
  });

  test("annexed plain HEAD 403 still answers 503 on an index hit (I14)", async () => {
    const path = STORED_ANNEX[0];
    const file = CURRENT.files[path];
    const url = urlOf(SMALL, "v1.1.1", path);
    await warmIndex(SMALL, "v1.1.1", "participants.tsv", "README.md");

    s3.setFixedStatus(`/${SMALL}/objects/${file.key}`, 403, "HEAD");
    try {
      resetManifestAnswerMemo();
      const expected = await snapshot(await sendUncached(url));
      expect(expected.status).toBe(503);

      resetManifestAnswerMemo();
      s3.log.length = 0;
      const matchesBefore = cache.matchedKeys.length;
      const { result: res } = await quietly(() => send(url));
      expect(res.status).toBe(503);
      expect(await snapshot(res)).toEqual(expected);

      // The index was consulted and no manifest read went to S3; S3 still received the plain HEAD.
      expect(cache.matchedKeys.slice(matchesBefore).some((k) => k.startsWith(INDEX_PREFIX))).toBe(
        true,
      );
      expect(readsOf(SMALL)).toContain(`HEAD 403 /${SMALL}/objects/${file.key}`);
      expect(readsOf(SMALL).filter((r) => r.includes("/version/"))).toEqual([]);
    } finally {
      s3.setFixedStatus(`/${SMALL}/objects/${file.key}`, null);
    }

    // Once S3 recovers, the same warm index immediately answers 302.
    resetManifestAnswerMemo();
    const recovered = await send(url);
    expect(recovered.status).toBe(302);
    expect(manifestDesc(recovered)).toBe("index");
  });

  test("MANIFEST_PATH_INDEX_DISABLED='1' bypasses lookups and builds completely", async () => {
    const path = STORED_ANNEX[0];
    const url = urlOf(SMALL, "v1.1.1", path);
    const disabled: Partial<Bindings> = { MANIFEST_PATH_INDEX_DISABLED: "1" };

    // Cold cache: neither builds nor matches any index key.
    expect(manifestDesc(await send(url, { method: "HEAD" }, disabled))).toBe("rewrite");
    resetManifestAnswerMemo();
    const second = await send(
      urlOf(SMALL, "v1.1.1", "participants.tsv"),
      { method: "HEAD" },
      disabled,
    );
    expect(manifestDesc(second)).toBe("fresh");
    expect(indexDesc(second)).toBeNull();
    expect(hasBuildScheduled(second)).toBe(false);
    expect(cache.matchedKeys.filter((k) => k.startsWith(INDEX_PREFIX))).toEqual([]);
    expect(cache.putKeys.filter((k) => k.startsWith(INDEX_PREFIX))).toEqual([]);

    // Warm index with switch off, then flip switch on: existing index is ignored.
    resetManifestAnswerMemo();
    const built = await send(urlOf(SMALL, "v1.1.1", "README.md"), { method: "HEAD" });
    expect(hasBuildScheduled(built)).toBe(true);
    expect(cache.indexKeysStored().length).toBeGreaterThan(0);

    resetManifestAnswerMemo();
    const matchesBefore = cache.matchedKeys.length;
    const bypassed = await send(
      urlOf(SMALL, "v1.1.1", "dataset_description.json"),
      { method: "HEAD" },
      disabled,
    );
    expect(manifestDesc(bypassed)).toBe("fresh");
    expect(indexDesc(bypassed)).toBeNull();
    expect(
      cache.matchedKeys.slice(matchesBefore).filter((k) => k.startsWith(INDEX_PREFIX)),
    ).toEqual([]);
  });
});
