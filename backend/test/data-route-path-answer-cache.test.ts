/**
 * The per-path answer cache at the route (ADR 0150, item 5; #2635): the real
 * `dataRoutes` app, a real D1 (every migration applied), the S3 stand-in
 * through `S3_ENDPOINT_URL`, a raw-content stand-in through `GITHUB_RAW_BASE`,
 * and a `DrainingCache` installed as `caches.default`.
 *
 * Every comparison is against the SAME request sent with no cache installed,
 * so each one asks: does an answer from the per-path cache change anything a
 * client can see except the `manifest` stage of `Server-Timing`? Sends are
 * separated by a memo reset (`resetManifestAnswerMemo`), standing in for the
 * next request landing on another isolate of the same data center, which is
 * the case this cache exists for.
 *
 * The clock is pinned with `setSystemTime`: the 302's presigned `Location`
 * carries the signing second, so two sends straddling a second boundary
 * would differ for a reason that has nothing to do with this cache.
 *
 * CI TIER: unit-pure. Everything runs in this process: bun:sqlite for D1, and
 * two `Bun.serve` stand-ins on loopback for S3 and the raw content host.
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
  MANIFEST_CACHE_TTL_SECONDS,
  MANIFEST_TRUST_WINDOW_MS,
  PATH_ANSWER_MIN_MANIFEST_BYTES,
  manifestCacheKey,
  pathAnswerCacheKey,
  resetManifestAnswerMemo,
} from "../src/services/manifest-source";
import { latestAliasKey, publicGateKey } from "../src/services/public-gate";
import type { Bindings, Variables } from "../src/types/bindings";
import { DrainingCache, keyFor } from "./helpers/cache";
import { freshDb, realD1 } from "./helpers/d1";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const CURRENT_TEXT = readFileSync(
  join(import.meta.dir, "fixtures/manifest-nm000132-v1.1.1.json"),
  "utf8",
);
const CURRENT: VersionManifest = JSON.parse(CURRENT_TEXT);

/** v1.0.0: the real v1.1.1 plus entries v1.1.1 no longer has (as in the stream suite). */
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
const ORIGIN = "https://data.nemar.org";
/** The public gate's own entries (ADR 0173), which every request looks up before any manifest layer. */
const notGate = (key: string) => !key.includes("/__nemar-internal/public-gate/");
const ANSWER_PREFIX = `${ORIGIN}/__nemar-internal/manifest-answer/`;
const BYPASS = "path-answer-suite-bypass";
const T0 = Date.parse("2026-12-02T12:00:00.000Z");

const FILES = Object.keys(CURRENT.files);
const ANNEX = FILES.filter((p) => !CURRENT.files[p].key.startsWith("git:"));
const GIT = FILES.filter((p) => CURRENT.files[p].key.startsWith("git:"));
/** The annexed files the S3 stand-in holds at their exact size, so their GET reaches the 302. */
const STORED_ANNEX = [...ANNEX]
  .sort((a, b) => CURRENT.files[a].size - CURRENT.files[b].size)
  .slice(0, 40);

let s3: S3ManifestStandin;
let raw: import("bun").Server;
let db: Database;
let cache: PathKeyCache;
let originalCaches: unknown;

/**
 * A `DrainingCache` (real storage, real expiry) that also records which keys
 * were matched and put, so a test can say which layer was consulted.
 */
class PathKeyCache extends DrainingCache {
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

  answerKeysStored(): string[] {
    return [...this.store.keys()].filter((k) => k.startsWith(ANSWER_PREFIX));
  }
}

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
  // The raw content host answers 503 to everything: the broker then reports
  // the upstream unavailable at once, without its GitHub API blob fallback
  // (which a 404 would trigger), so no test here leaves this process.
  raw = Bun.serve({ port: 0, fetch: () => new Response("unavailable", { status: 503 }) });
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
  cache = new PathKeyCache();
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

function env(): Bindings {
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
    // The git-file miss budget is a Cache API counter in the same cache;
    // bypassing it keeps this suite's cache holding only what it measures.
    TEST_BYPASS_TOKEN: BYPASS,
    // Keep this suite testing the per-path answer cache in isolation; index
    // fallback is covered by data-route-path-index.test.ts.
    MANIFEST_PATH_INDEX_DISABLED: "1",
  } as Bindings;
}

function urlOf(datasetId: string, version: string, path: string): string {
  return `/${datasetId}/${version}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

async function send(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("X-Test-Bypass", BYPASS);
  return app().request(`${ORIGIN}${path}`, { ...init, headers }, env());
}

/** The same request with no edge cache at all: today's answer. */
async function sendUncached(path: string, init: RequestInit = {}): Promise<Response> {
  const installed = (globalThis as { caches?: unknown }).caches;
  (globalThis as { caches?: unknown }).caches = undefined;
  try {
    return await send(path, init);
  } finally {
    (globalThis as { caches?: unknown }).caches = installed;
  }
}

interface Snapshot {
  status: number;
  headers: [string, string][];
  body: Uint8Array;
}

/** Status, body bytes and every header except `Server-Timing`. */
async function snapshot(res: Response): Promise<Snapshot> {
  const headers = [...res.headers.entries()]
    .filter(([name]) => name.toLowerCase() !== "server-timing")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { status: res.status, headers, body: new Uint8Array(await res.arrayBuffer()) };
}

/** The `desc` of the `manifest` stage, or null when there is none. */
function manifestDesc(res: Response): string | null {
  const match = res.headers.get("Server-Timing")?.match(/manifest;dur=[\d.]+;desc="([a-z]+)"/);
  return match ? match[1] : null;
}

function readsOf(datasetId: string): string[] {
  return s3.log
    .filter((r) => r.path.startsWith(`/${datasetId}/`))
    .map((r) => `${r.method} ${r.ifNoneMatch ? "INM " : ""}${r.status} ${r.path}`);
}

function etagOf(object: string): string {
  const stored = s3.objects.get(object);
  if (!stored) throw new Error(`no object ${object}`);
  return stored.etag;
}

/** The uncached answer, then two cached sends with the memo reset before each. */
async function threeSends(path: string, init: RequestInit = {}) {
  resetManifestAnswerMemo();
  const expected = await snapshot(await sendUncached(path, init));
  resetManifestAnswerMemo();
  const first = await send(path, init);
  const firstDesc = manifestDesc(first);
  const firstSnap = await snapshot(first);
  resetManifestAnswerMemo();
  const putsBefore = cache.putKeys.length;
  const second = await send(path, init);
  const secondPuts = cache.putKeys.slice(putsBefore);
  const secondDesc = manifestDesc(second);
  const secondSnap = await snapshot(second);
  return { expected, firstSnap, firstDesc, secondSnap, secondDesc, secondPuts };
}

/** Run `fn` with console output collected rather than printed (the sweep logs thousands of expected upstream failures). */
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

describe("(a) every fixture path, 20 absent paths and 10 directories, as GET, HEAD and a Range GET", () => {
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

  test("the fixture lists match their descriptions", () => {
    expect(FILES.length).toBe(1462);
    expect(ABSENT.length).toBe(20);
    expect(DIRS.length).toBe(10);
    for (const path of ABSENT) {
      expect(Object.hasOwn(CURRENT.files, path)).toBe(false);
      expect(FILES.some((p) => p.startsWith(`${path}/`))).toBe(false);
    }
    for (const dir of DIRS) {
      expect(Object.hasOwn(CURRENT.files, dir)).toBe(false);
      expect(FILES.some((p) => p.startsWith(`${dir}/`))).toBe(true);
    }
    // The fixture is above the floor, so the per-path layer is live for it.
    expect(new TextEncoder().encode(CURRENT_TEXT).byteLength).toBeGreaterThanOrEqual(
      PATH_ANSWER_MIN_MANIFEST_BYTES,
    );
  });

  const METHODS: { name: string; init: RequestInit }[] = [
    { name: "GET", init: {} },
    { name: "HEAD", init: { method: "HEAD" } },
    { name: "GET with Range: bytes=0-99", init: { headers: { Range: "bytes=0-99" } } },
  ];

  for (const { name, init } of METHODS) {
    test(
      `${name}: every answer equals the uncached one, and a file's second send is the per-path answer`,
      async () => {
        const { result, lines } = await quietly(async () => {
          let compared = 0;
          let answeredWithDesc = 0;
          const statuses = new Map<number, number>();
          for (const path of [...FILES, ...ABSENT, ...DIRS]) {
            const isFile = Object.hasOwn(CURRENT.files, path);
            const r = await threeSends(urlOf(SMALL, "v1.1.1", path), init);
            expect(r.firstSnap, `${name} ${path}, first send`).toEqual(r.expected);
            expect(r.secondSnap, `${name} ${path}, second send`).toEqual(r.expected);
            compared += 2;
            statuses.set(r.expected.status, (statuses.get(r.expected.status) ?? 0) + 1);
            // The second send scanned nothing: a scan of a file would have
            // stored its answer again, and nothing else is ever stored.
            expect(
              r.secondPuts.filter((k) => k.startsWith(ANSWER_PREFIX)),
              path,
            ).toEqual([]);
            if (isFile) {
              // Every response that reports the manifest stage names the
              // per-path cache; a HEAD for a file always reports it.
              if (init.method === "HEAD") expect(r.secondDesc, path).toBe("answer");
              if (r.secondDesc !== null) {
                expect(r.secondDesc, path).toBe("answer");
                answeredWithDesc++;
              }
              expect(r.firstDesc, path).not.toBe("answer");
            } else {
              expect(r.firstDesc, path).not.toBe("answer");
              expect(r.secondDesc, path).not.toBe("answer");
            }
          }
          return { compared, answeredWithDesc, statuses };
        });
        expect(result.compared).toBe(2 * (FILES.length + 30));
        // One stored answer per file, and none for a directory or absent path.
        const stored = cache
          .answerKeysStored()
          .map((k) => decodeURIComponent(k.slice(k.lastIndexOf("/") + 1)));
        expect(stored.sort()).toEqual([...FILES].sort());
        // Nothing in the sweep was a per-path cache fault.
        expect(lines.filter((l) => l.includes("[manifest-answer]"))).toEqual([]);
        // A GET reports the manifest stage for every git-tracked file (the
        // broker's answer) and for the annexed files the stand-in holds (the
        // 302); the other annexed files answer 503 without `Server-Timing`.
        if (init.method === "HEAD") expect(result.answeredWithDesc).toBe(FILES.length);
        else expect(result.answeredWithDesc).toBe(GIT.length + STORED_ANNEX.length);
        console.log(
          `[path-answer sweep] ${name}: ${result.compared} cached answers compared, ${result.answeredWithDesc} carried desc="answer", statuses ${JSON.stringify([...result.statuses].sort())}`,
        );
      },
      SWEEP_TIMEOUT_MS,
    );
  }
});

describe("(b) a rewritten manifest is never answered from the old entry", () => {
  test("past the window, the new ETag's answer is the new manifest's", async () => {
    const path = STORED_ANNEX[0];
    const url = urlOf(SMALL, "v1.1.1", path);
    const head = { method: "HEAD" };
    const oldEtag = etagOf(SMALL_OBJECT);

    expect(manifestDesc(await send(url, head))).toBe("rewrite");
    resetManifestAnswerMemo();
    const warm = await send(url, head);
    expect(manifestDesc(warm)).toBe("answer");
    expect(warm.headers.get("ETag")).toBe(`"${CURRENT.files[path].checksum}"`);

    const rewritten: VersionManifest = {
      ...CURRENT,
      files: {
        ...CURRENT.files,
        [path]: { ...CURRENT.files[path], checksum: "sha256:rewritten-in-place" },
      },
    };
    s3.put(SMALL_OBJECT, JSON.stringify(rewritten, null, 2));
    const newEtag = etagOf(SMALL_OBJECT);
    expect(newEtag).not.toBe(oldEtag);

    setSystemTime(new Date(T0 + MANIFEST_TRUST_WINDOW_MS + 1_000));
    resetManifestAnswerMemo();
    const expected = await snapshot(await sendUncached(url, head));
    resetManifestAnswerMemo();
    s3.log.length = 0;
    const after = await send(url, head);
    expect(manifestDesc(after)).toBe("rewrite");
    expect(after.headers.get("ETag")).toBe('"sha256:rewritten-in-place"');
    expect(await snapshot(after)).toEqual(expected);
    expect(readsOf(SMALL)).toEqual([`GET INM 200 ${SMALL_OBJECT}`]);

    // The old entry is still stored, unreachable; the new ETag has its own.
    expect(cache.store.has(pathAnswerCacheKey(ORIGIN, SMALL, "v1.1.1", oldEtag, path))).toBe(true);
    expect(cache.store.has(pathAnswerCacheKey(ORIGIN, SMALL, "v1.1.1", newEtag, path))).toBe(true);
    resetManifestAnswerMemo();
    const again = await send(url, head);
    expect(manifestDesc(again)).toBe("answer");
    expect(await snapshot(again)).toEqual(expected);
  });

  test("once another request moves the copy to the new ETag, the old entry never answers", async () => {
    const path = "stimuli/task-N170/cars scrambled/S_back_V1.bmp";
    const url = urlOf(SMALL, "v1.1.1", path);
    const head = { method: "HEAD" };
    expect(manifestDesc(await send(url, head))).toBe("rewrite");
    // The key holds S3's ETag for the fixture, quotes included, and the path
    // as one escaped component: spelled out here, not built by the code
    // under test.
    expect(etagOf(SMALL_OBJECT)).toBe(
      '"4105c66f172a8f22313479a66e97b9b2df2cec6145ed114c1a642781598d8e51"',
    );
    expect(cache.answerKeysStored()).toEqual([
      "https://data.nemar.org/__nemar-internal/manifest-answer/v1/nm000132/v1.1.1/%224105c66f172a8f22313479a66e97b9b2df2cec6145ed114c1a642781598d8e51%22/stimuli%2Ftask-N170%2Fcars%20scrambled%2FS_back_V1.bmp",
    ]);
    resetManifestAnswerMemo();
    expect(manifestDesc(await send(url, head))).toBe("answer");

    const rewritten: VersionManifest = {
      ...CURRENT,
      files: {
        ...CURRENT.files,
        [path]: { ...CURRENT.files[path], checksum: "sha256:rewritten-in-place" },
      },
    };
    s3.put(SMALL_OBJECT, JSON.stringify(rewritten, null, 2));

    // Past the window, a request for ANOTHER path reads S3 and moves the
    // edge copy to the new ETag, restamped.
    setSystemTime(new Date(T0 + MANIFEST_TRUST_WINDOW_MS + 1_000));
    resetManifestAnswerMemo();
    s3.log.length = 0;
    const moved = await send(urlOf(SMALL, "v1.1.1", "participants.tsv"), head);
    expect(manifestDesc(moved)).toBe("rewrite");
    expect(readsOf(SMALL)).toEqual([`GET INM 200 ${SMALL_OBJECT}`]);

    // Inside the new window, the path warmed under the old ETag has no entry
    // under the new one: it scans the new copy, whatever the old key holds.
    resetManifestAnswerMemo();
    const expected = await snapshot(await sendUncached(url, head));
    resetManifestAnswerMemo();
    s3.log.length = 0;
    const res = await send(url, head);
    expect(manifestDesc(res)).toBe("fresh");
    expect(res.headers.get("ETag")).toBe('"sha256:rewritten-in-place"');
    expect(await snapshot(res)).toEqual(expected);
    expect(readsOf(SMALL)).toEqual([]);
  });
});

describe("(c) the visibility gate runs before the per-path cache", () => {
  test("a dataset flipped private with a warm entry is refused without a per-path match once its gate key is purged", async () => {
    const path = "participants.tsv";
    const url = urlOf(SMALL, "v1.1.1", path);
    await send(url, { method: "HEAD" });
    resetManifestAnswerMemo();
    expect(manifestDesc(await send(url, { method: "HEAD" }))).toBe("answer");
    expect(cache.answerKeysStored().length).toBe(1);

    db.prepare("UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?").run(SMALL);
    // What the flip's purge does at Cloudflare (ADR 0173): the cached public gate answer is gone.
    cache.store.delete(publicGateKey(env(), SMALL));
    resetManifestAnswerMemo();
    const matchesBefore = cache.matches;
    const keysBefore = cache.matchedKeys.length;
    s3.log.length = 0;
    for (const init of [{}, { method: "HEAD" }, { headers: { Range: "bytes=0-99" } }]) {
      const res = await send(url, init);
      expect(res.status).toBe(404);
      if (init.method !== "HEAD") expect(await res.json()).toEqual({ error: "Dataset not found" });
    }
    // Only the gate's own lookups, each a miss; the per-path entry is never asked.
    expect(cache.matches).toBe(matchesBefore + 3);
    expect(cache.matchedKeys.slice(keysBefore).filter(notGate)).toEqual([]);
    expect(readsOf(SMALL)).toEqual([]);
  });
});

describe("(d) latest is keyed by the version it resolves to", () => {
  test("an entry warmed through v1.1.1 answers a latest request, and no key names latest", async () => {
    const path = "dataset_description.json";
    await send(urlOf(SMALL, "v1.1.1", path), { method: "HEAD" });
    for (const init of [{ method: "HEAD" }, {}]) {
      resetManifestAnswerMemo();
      const expected = await snapshot(await sendUncached(urlOf(SMALL, "latest", path), init));
      resetManifestAnswerMemo();
      const res = await send(urlOf(SMALL, "latest", path), init);
      expect(manifestDesc(res)).toBe("answer");
      expect(await snapshot(res)).toEqual(expected);
    }
    // The one key that names `latest` is the file path's own 60 s alias (ADR 0173), not a manifest layer.
    const alias = latestAliasKey(env(), SMALL);
    const keys = [...cache.store.keys(), ...cache.matchedKeys, ...cache.putKeys];
    expect(keys.filter((k) => k.includes("latest") && k !== alias)).toEqual([]);
    const key = pathAnswerCacheKey(ORIGIN, SMALL, "v1.1.1", etagOf(SMALL_OBJECT), path);
    expect(cache.answerKeysStored()).toEqual([key]);
    // Stored for the edge copy's own lifetime.
    expect(cache.store.get(key)?.headers.get("Cache-Control")).toBe(
      `max-age=${MANIFEST_CACHE_TTL_SECONDS}`,
    );
  });
});

describe("(e) an entry that does not read back is a miss, never a 404", () => {
  const BROKEN: [string, string][] = [
    ["not JSON", '{"header":{"dataset_id":'],
    ["no entry", JSON.stringify({ header: { dataset_id: SMALL, created: CURRENT.created } })],
    ["entry not an object", JSON.stringify({ header: { created: CURRENT.created }, entry: "x" })],
    ["a JSON array", "[1,2]"],
  ];

  for (const [what, body] of BROKEN) {
    test(`${what}: the scan answers, identically, and the next send is the per-path answer again`, async () => {
      const path = STORED_ANNEX[1];
      const url = urlOf(SMALL, "v1.1.1", path);
      for (const init of [{}, { method: "HEAD" }]) {
        await send(url, init);
        const key = pathAnswerCacheKey(ORIGIN, SMALL, "v1.1.1", etagOf(SMALL_OBJECT), path);
        const stored = cache.store.get(key);
        if (!stored) throw new Error("the entry was not stored");
        cache.store.set(key, { ...stored, body: new TextEncoder().encode(body) });

        resetManifestAnswerMemo();
        const expected = await snapshot(await sendUncached(url, init));
        resetManifestAnswerMemo();
        const { result: scanned } = await quietly(() => send(url, init));
        expect(manifestDesc(scanned)).toBe("fresh");
        expect(await snapshot(scanned)).toEqual(expected);

        resetManifestAnswerMemo();
        const answered = await send(url, init);
        expect(manifestDesc(answered)).toBe("answer");
        expect(await snapshot(answered)).toEqual(expected);
      }
    });
  }
});

describe("(f) the 256 KiB floor, counted from the bytes the scan read", () => {
  /** The fixture cut to a prefix of its entries, padded with trailing whitespace to exactly `bytes`. */
  function manifestOfExactly(bytes: number, datasetId: string): string {
    const entries = Object.entries(CURRENT.files);
    const text = (n: number) =>
      JSON.stringify(
        {
          ...CURRENT,
          dataset_id: datasetId,
          version: "1.0.0",
          files: Object.fromEntries(entries.slice(0, n)),
        },
        null,
        2,
      );
    let lo = 1;
    let hi = entries.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (new TextEncoder().encode(text(mid)).byteLength <= bytes) lo = mid;
      else hi = mid - 1;
    }
    const cut = text(lo);
    const padded = `${cut}\n${" ".repeat(bytes - new TextEncoder().encode(cut).byteLength - 1)}`;
    expect(new TextEncoder().encode(padded).byteLength).toBe(bytes);
    expect(JSON.parse(padded).files).toEqual(Object.fromEntries(entries.slice(0, lo)));
    return padded;
  }

  const A = "dataset_description.json";
  const B = "participants.tsv";
  const C = "README.md";

  test("one byte under the floor: never stored, never answered, and no per-path match after the first scan", async () => {
    const id = "nm000911";
    seed(id, "public", [["1.0.0", "2026-12-01 00:00:00"]]);
    s3.put(`/${id}/version/v1.0.0.json`, manifestOfExactly(PATH_ANSWER_MIN_MANIFEST_BYTES - 1, id));
    const edgeKey = manifestCacheKey(ORIGIN, id, "v1.0.0");
    const head = { method: "HEAD" };

    expect(manifestDesc(await send(urlOf(id, "v1.0.0", A), head))).toBe("rewrite");

    for (const path of [B, C]) {
      const before = cache.matchedKeys.length;
      const res = await send(urlOf(id, "v1.0.0", path), head);
      expect(res.status).toBe(200);
      expect(manifestDesc(res)).toBe("fresh");
      // Exactly one match, the edge copy's: the isolate knows the manifest
      // is under the floor, and a HEAD never reads the git-file cache.
      expect(cache.matchedKeys.slice(before).filter(notGate)).toEqual([edgeKey]);
    }

    // A memo reset forgets the floor too; the layer is then asked (and has
    // nothing), the scan re-learns the size, and still nothing is stored.
    for (let i = 0; i < 2; i++) {
      resetManifestAnswerMemo();
      expect(manifestDesc(await send(urlOf(id, "v1.0.0", A), head))).toBe("fresh");
      expect(manifestDesc(await send(urlOf(id, "v1.0.0", A), {}))).not.toBe("answer");
    }
    expect(cache.putKeys.filter((k) => k.startsWith(ANSWER_PREFIX))).toEqual([]);
    expect(cache.answerKeysStored()).toEqual([]);
  });

  test("exactly at the floor: stored, and the memo-reset second send is the per-path answer", async () => {
    const id = "nm000912";
    seed(id, "public", [["1.0.0", "2026-12-01 00:00:00"]]);
    s3.put(`/${id}/version/v1.0.0.json`, manifestOfExactly(PATH_ANSWER_MIN_MANIFEST_BYTES, id));
    const edgeKey = manifestCacheKey(ORIGIN, id, "v1.0.0");
    const etag = etagOf(`/${id}/version/v1.0.0.json`);
    const head = { method: "HEAD" };

    expect(manifestDesc(await send(urlOf(id, "v1.0.0", A), head))).toBe("rewrite");
    expect(cache.answerKeysStored()).toEqual([pathAnswerCacheKey(ORIGIN, id, "v1.0.0", etag, A)]);
    resetManifestAnswerMemo();
    expect(manifestDesc(await send(urlOf(id, "v1.0.0", A), head))).toBe("answer");

    // Above the floor a new path IS looked up (and misses) before the scan.
    const before = cache.matchedKeys.length;
    expect(manifestDesc(await send(urlOf(id, "v1.0.0", B), head))).toBe("fresh");
    expect(cache.matchedKeys.slice(before).filter(notGate)).toEqual([
      edgeKey,
      pathAnswerCacheKey(ORIGIN, id, "v1.0.0", etag, B),
    ]);
  });
});

describe("(g) after a 304", () => {
  test("the per-path cache answers, the copy is restamped, and the next request asks S3 nothing", async () => {
    const path = "participants.tsv";
    const url = urlOf(SMALL, "v1.1.1", path);
    const head = { method: "HEAD" };
    expect(manifestDesc(await send(url, head))).toBe("rewrite");

    setSystemTime(new Date(T0 + MANIFEST_TRUST_WINDOW_MS + 1_000));
    resetManifestAnswerMemo();
    const expected = await snapshot(await sendUncached(url, head));
    resetManifestAnswerMemo();
    s3.log.length = 0;
    const res = await send(url, head);
    expect(manifestDesc(res)).toBe("answer");
    expect(await snapshot(res)).toEqual(expected);
    expect(readsOf(SMALL)).toEqual([`GET INM 304 ${SMALL_OBJECT}`]);

    // Inside the restamped window: another file scans the copy, no S3 call.
    s3.log.length = 0;
    const next = await send(urlOf(SMALL, "v1.1.1", "dataset_description.json"), head);
    expect(manifestDesc(next)).toBe("fresh");
    expect(readsOf(SMALL)).toEqual([]);
  });
});

describe("(h) a per-path answer is memoized", () => {
  test("a third send, without a memo reset, is a memo hit", async () => {
    for (const init of [{ method: "HEAD" }, {}]) {
      resetManifestAnswerMemo();
      const path = init.method === "HEAD" ? "participants.tsv" : STORED_ANNEX[2];
      const url = urlOf(SMALL, "v1.1.1", path);
      await send(url, init);
      resetManifestAnswerMemo();
      expect(manifestDesc(await send(url, init))).toBe("answer");
      const before = cache.matchedKeys.length;
      expect(manifestDesc(await send(url, init))).toBe("memo");
      expect(cache.matchedKeys.slice(before).filter((k) => k.startsWith(ANSWER_PREFIX))).toEqual(
        [],
      );
    }
  });
});

describe("(i) the root, invalid paths and the prior-version comparison", () => {
  const ROOT_AND_INVALID = [
    "",
    "sub-001//eeg/sub-001_task-ERN_eeg.set",
    "sub-001/__proto__",
    "__proto__/x.json",
    "sub-001/eeg/constructor",
  ];

  test("the root and invalid paths never match or store a manifest-answer key", async () => {
    for (const raw of ROOT_AND_INVALID) {
      const url = `/${SMALL}/v1.1.1/${raw}`;
      for (const init of [{}, { method: "HEAD" }, { headers: { Accept: "text/html" } }]) {
        const r = await threeSends(url, init);
        expect(r.firstSnap, `${raw} ${JSON.stringify(init)}`).toEqual(r.expected);
        expect(r.secondSnap, `${raw} ${JSON.stringify(init)}`).toEqual(r.expected);
      }
    }
    expect(cache.matchedKeys.filter((k) => k.startsWith(ANSWER_PREFIX))).toEqual([]);
    expect(cache.putKeys.filter((k) => k.startsWith(ANSWER_PREFIX))).toEqual([]);
  });

  test("an HTML listing compared with v1.0.0 is identical on both sends, and no directory is stored", async () => {
    const html = { headers: { Accept: "text/html" } };
    for (const dir of ["sub-001/eeg/", "sub-001/", "stimuli/task-N170/"]) {
      const r = await threeSends(`/${SMALL}/v1.1.1/${dir}`, html);
      expect(r.firstSnap, dir).toEqual(r.expected);
      expect(r.secondSnap, dir).toEqual(r.expected);
    }
    // The footer is really there, so the comparison really ran.
    const footer = await send(`/${SMALL}/v1.1.1/sub-001/eeg/`, html);
    expect(await footer.text()).toContain("Files removed since v1.0.0 (1)");
    // Both versions' directory keys were asked, and missed.
    const current = etagOf(SMALL_OBJECT);
    const prior = etagOf(`/${SMALL}/version/v1.0.0.json`);
    expect(cache.matchedKeys).toContain(
      pathAnswerCacheKey(ORIGIN, SMALL, "v1.1.1", current, "sub-001/eeg"),
    );
    expect(cache.matchedKeys).toContain(
      pathAnswerCacheKey(ORIGIN, SMALL, "v1.0.0", prior, "sub-001/eeg"),
    );
    expect(cache.answerKeysStored()).toEqual([]);
    expect(cache.putKeys.filter((k) => k.startsWith(ANSWER_PREFIX))).toEqual([]);
  });
});

describe("(j) an entry JSON.stringify would not write back as itself is never stored", () => {
  test("1e999 and -0, at the top of an entry and nested, both sends equal the uncached answer", async () => {
    const id = "nm000913";
    seed(id, "public", [["1.0.0", "2026-12-01 00:00:00"]]);
    const INFINITE = "dataset_description.json";
    const NEGATIVE_ZERO = "participants.tsv";
    const NESTED = STORED_ANNEX[3];
    const PLAIN = "README.md";
    const doc = {
      ...CURRENT,
      dataset_id: id,
      version: "1.0.0",
      files: {
        ...CURRENT.files,
        [INFINITE]: { ...CURRENT.files[INFINITE], size: "@INFINITE@" },
        [NEGATIVE_ZERO]: { ...CURRENT.files[NEGATIVE_ZERO], size: "@NEGATIVE_ZERO@" },
        [NESTED]: {
          ...CURRENT.files[NESTED],
          extra: { values: [1, "@NEGATIVE_ZERO@"], big: "@INFINITE@" },
        },
      },
    };
    const text = JSON.stringify(doc, null, 2)
      .replaceAll('"@INFINITE@"', "1e999")
      .replaceAll('"@NEGATIVE_ZERO@"', "-0");
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThanOrEqual(
      PATH_ANSWER_MIN_MANIFEST_BYTES,
    );
    const parsed = JSON.parse(text) as VersionManifest;
    expect(parsed.files[INFINITE].size).toBe(Number.POSITIVE_INFINITY);
    expect(Object.is(parsed.files[NEGATIVE_ZERO].size, -0)).toBe(true);
    s3.put(`/${id}/version/v1.0.0.json`, text);
    // The plain file is stored, so the layer is live for this manifest.
    const etag = etagOf(`/${id}/version/v1.0.0.json`);

    const { lines } = await quietly(async () => {
      for (const path of [INFINITE, NEGATIVE_ZERO, NESTED, PLAIN]) {
        for (const init of [{ method: "HEAD" }, {}]) {
          const r = await threeSends(urlOf(id, "v1.0.0", path), init);
          expect(r.firstSnap, `${path} ${JSON.stringify(init)}`).toEqual(r.expected);
          expect(r.secondSnap, `${path} ${JSON.stringify(init)}`).toEqual(r.expected);
          if (path !== PLAIN) expect(r.secondDesc, path).not.toBe("answer");
          else if (r.secondDesc !== null) expect(r.secondDesc).toBe("answer");
        }
      }
    });
    expect(lines.filter((l) => l.includes("[manifest-answer]"))).toEqual([]);
    expect(cache.answerKeysStored()).toEqual([
      pathAnswerCacheKey(ORIGIN, id, "v1.0.0", etag, PLAIN),
    ]);
  });
});

describe("a per-path put never holds back or changes the answer", () => {
  /** A Workers execution context: `waitUntil` collects, nothing else is used. */
  function executionContext() {
    const deferred: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (work: Promise<unknown>) => {
        deferred.push(work);
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    return { ctx, deferred };
  }

  /** Real storage for everything but the per-path entries, whose put never settles or throws. */
  class FaultyAnswerPuts extends DrainingCache {
    answerPuts = 0;
    constructor(private readonly fault: "stall" | "throw") {
      super();
    }
    override async put(request: RequestInfo | URL, response: Response): Promise<void> {
      if (!keyFor(request).startsWith(ANSWER_PREFIX)) return super.put(request, response);
      this.answerPuts++;
      if (this.fault === "throw") throw new Error("cache down");
      return new Promise<void>(() => {});
    }
  }

  for (const fault of ["stall", "throw"] as const) {
    test(`a put that ${fault === "stall" ? "never settles" : "throws"}: answered at once, and the same answer`, async () => {
      const faulty = new FaultyAnswerPuts(fault);
      (globalThis as { caches?: unknown }).caches = { default: faulty };
      const path = STORED_ANNEX[4];
      const url = urlOf(SMALL, "v1.1.1", path);
      const expected = await snapshot(await sendUncached(url));
      resetManifestAnswerMemo();
      const { ctx, deferred } = executionContext();
      const started = performance.now();
      const { result: res } = await quietly(() =>
        app().request(`${ORIGIN}${url}`, { headers: { "X-Test-Bypass": BYPASS } }, env(), ctx),
      );
      expect(performance.now() - started).toBeLessThan(2000);
      expect(await snapshot(res)).toEqual(expected);
      expect(faulty.answerPuts).toBe(1);
      expect(deferred.length).toBeGreaterThan(0);
      // Nothing was stored, so the next memo-reset send scans again.
      resetManifestAnswerMemo();
      const { result: again } = await quietly(() =>
        app().request(`${ORIGIN}${url}`, { headers: { "X-Test-Bypass": BYPASS } }, env(), ctx),
      );
      // A scan ("fresh", or "rewrite" if the deferred edge-copy write has not
      // landed yet), never the per-path cache, which holds nothing.
      expect(["fresh", "rewrite"]).toContain(manifestDesc(again) ?? "");
      expect(await snapshot(again)).toEqual(expected);
    });
  }
});
