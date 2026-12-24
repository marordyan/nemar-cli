/**
 * A version over `manifest.json`'s bound is listed whole by `files.json.gz` (#1506).
 *
 * Driven through the real worker entry (`worker.fetch`), with real SQLite (every migration) and a
 * loopback HTTP stand-in for S3 through `S3_ENDPOINT_URL` under ENVIRONMENT `test`. The stand-in
 * stores what the Worker PUTs, with its headers, so every assertion about the stored list reads the
 * object the Worker actually wrote, by its key: a signed redirect always names the real AWS host,
 * so the Location is checked for its key and expiry and never followed.
 *
 * CI TIER: unit-pure. Offline: a local `Bun.serve` stand-in, no real S3.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { publicStorageRoot } from "../../shared/storage-location";
import worker from "../src/index";
import { __resetServerErrorCapForTests } from "../src/middleware/server-errors";
import { MAX_MANIFEST_JSON_ENTRIES } from "../src/routes/data";
import {
  FULL_MANIFEST_FORMAT,
  ensureFullList,
  fullListBuildsInFlight,
  setFullListDeadlineForTests,
} from "../src/services/full-manifest";
import { resetManifestAnswerMemo } from "../src/services/manifest-source";
import { s3OptionsFromEnv } from "../src/services/s3";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import {
  largeManifestEntryCount,
  largeManifestPaths,
  largeManifestText,
} from "./helpers/large-manifest";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const BIG = "nm000281";
const BIG_OPTS = { subjects: 100, runsPerSession: 50, datasetId: BIG };
const BIG_MANIFEST = `/${BIG}/version/v1.0.3.json`;
const BIG_LIST = `/${BIG}/version/v1.0.3-files.json.gz`;
const SMALL = "nm000132";
const SMALL_MANIFEST = `/${SMALL}/version/v1.1.1.json`;
const SMALL_LIST = `/${SMALL}/version/v1.1.1-files.json.gz`;
const SMALL_TEXT = readFileSync(
  join(import.meta.dir, "fixtures/manifest-nm000132-v1.1.1.json"),
  "utf8",
);
const UNSORTED = "nm000290";
const ANON = "nm000291";
const PRIVATE = "nm000292";
const ASTRAL = "nm000293";
const DATA_ORIGIN = "https://data.nemar.org";
const ENTRY_KEYS = ["path", "size", "checksum_algorithm", "checksum", "bytes_url", "url"];
const TIMEOUT_MS = 60_000;

const ANON_DOI = "10.82901/nemar.nm000291.v1.0.0";
const ANON_CONCEPT = "10.82901/nemar.nm000291";
const ANON_KEY = `SHA256E-s10--${"ab".repeat(32)}.edf`;
const ANON_TEXT = JSON.stringify({
  dataset_id: ANON,
  version: "1.0.0",
  doi: ANON_DOI,
  concept_doi: ANON_CONCEPT,
  created: "2026-11-01T00:00:00Z",
  files: {
    "dataset_description.json": {
      key: `git:${"c".repeat(40)}`,
      size: 50,
      checksum: `git:${"c".repeat(40)}`,
    },
    "sub-01/eeg/sub-01_task-rest_eeg.edf": {
      key: ANON_KEY,
      size: 10,
      checksum: `sha256:${"ab".repeat(32)}`,
    },
  },
});

/** Every promise the Worker handed to `waitUntil`, kept so a test can see what outlives a request. */
const deferred: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
    deferred.push(p);
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let s3: S3ManifestStandin;
let db: Database;
let bigEtag: string;
/** The failures `recordServerErrors` wrote, through the Analytics Engine binding. */
let points: AnalyticsEngineDataPoint[] = [];

beforeAll(() => {
  s3 = startS3ManifestStandin();
  bigEtag = s3.put(BIG_MANIFEST, largeManifestText(BIG_OPTS));
});
afterAll(() => s3.stop());

function seed(
  id: string,
  version: string,
  opts: { visibility?: string; anonymous?: boolean } = {},
) {
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox, anonymous)
     VALUES (?, ?, 1, 'active', ?, 0, ?)`,
  ).run(id, id, opts.visibility ?? "public", opts.anonymous ? 1 : 0);
  db.prepare(
    `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
     VALUES (?, ?, ?, 'ezid', '2026-11-01 00:00:00')`,
  ).run(id, version, `10.5072/FK2${id}${version}`);
}

beforeEach(() => {
  db = freshDb();
  seed(BIG, "1.0.3");
  seed(SMALL, "1.1.1");
  seed(UNSORTED, "1.0.0");
  seed(ANON, "1.0.0", { anonymous: true });
  seed(PRIVATE, "1.0.0", { visibility: "private" });
  seed(ASTRAL, "1.0.0");
  // Every test starts with no stored list and the fixtures as written.
  for (const id of [BIG, SMALL, UNSORTED, ANON, PRIVATE, ASTRAL]) {
    for (const v of ["v1.0.3", "v1.1.1", "v1.0.0"]) s3.remove(`/${id}/version/${v}-files.json.gz`);
  }
  s3.setMissingKeyStatus(404);
  bigEtag = s3.objects.get(BIG_MANIFEST)?.etag ?? bigEtag;
  s3.put(SMALL_MANIFEST, SMALL_TEXT);
  s3.put(`/${ANON}/version/v1.0.0.json`, ANON_TEXT);
  s3.put(`/${PRIVATE}/version/v1.0.0.json`, ANON_TEXT);
  s3.setFixedStatus(BIG_MANIFEST, null);
  s3.setFixedStatus(BIG_LIST, null);
  s3.log.length = 0;
  points = [];
  __resetServerErrorCapForTests();
  resetManifestAnswerMemo();
});

/** Each recorded failure as [status, reason]. */
function recorded(): [unknown, unknown][] {
  return points.map((pt) => [pt.doubles?.[0], pt.blobs?.[6]]);
}

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    DATA_BASE_URL: DATA_ORIGIN,
    S3_ENDPOINT_URL: s3.url,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "secret",
    ANALYTICS_ERRORS: {
      writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
        if (point) points.push(point);
      },
    } as AnalyticsEngineDataset,
  } as Bindings;
}

async function call(url: string): Promise<Response> {
  const headers = { "CF-Connecting-IP": "192.0.2.1" };
  return worker.fetch(new Request(url, { redirect: "manual", headers }), env(), ctx);
}

/** The PUTs the Worker sent for one stored list. */
function putsOf(path: string): number {
  return s3.log.filter((r) => r.method === "PUT" && r.path === path).length;
}

/** The stored list, decompressed and parsed, with the headers it was stored with. */
function storedList(path: string): {
  entries: Record<string, unknown>[];
  headers: Record<string, string>;
} {
  const obj = s3.objects.get(path);
  if (!obj) throw new Error(`nothing stored at ${path}`);
  const text = new TextDecoder().decode(Bun.gunzipSync(obj.body));
  return { entries: JSON.parse(text), headers: obj.headers ?? {} };
}

function expectRedirectTo(res: Response, key: string): void {
  expect(res.status).toBe(302);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const location = new URL(res.headers.get("Location") ?? "");
  expect(decodeURIComponent(location.pathname)).toBe(`/${key}`);
  expect(location.searchParams.get("X-Amz-Expires")).toBe("300");
  expect(location.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
}

describe("files.json.gz lists a version over the manifest.json bound", () => {
  test(
    "the 413 names it, it redirects to the stored list, and the list holds every entry",
    async () => {
      expect(largeManifestEntryCount(BIG_OPTS)).toBeGreaterThan(MAX_MANIFEST_JSON_ENTRIES);
      const refused = await call(`${DATA_ORIGIN}/${BIG}/latest/manifest.json`);
      expect(refused.status).toBe(413);
      const body = (await refused.json()) as { full_manifest_url: string; error: string };
      expect(body.full_manifest_url).toBe(`${DATA_ORIGIN}/${BIG}/v1.0.3/files.json.gz`);
      expect(body.error).toContain(body.full_manifest_url);

      const res = await call(body.full_manifest_url);
      expectRedirectTo(res, `${BIG}/version/v1.0.3-files.json.gz`);
      expect(putsOf(BIG_LIST)).toBe(1);
      expect(s3.log.find((r) => r.method === "PUT" && r.path === BIG_LIST)?.signed).toBe(true);

      const { entries, headers } = storedList(BIG_LIST);
      expect(headers["content-type"]).toBe("application/json");
      expect(headers["content-encoding"]).toBe("gzip");
      expect(headers["x-amz-meta-source-etag"]).toBe(bigEtag);
      expect(headers["x-amz-meta-format"]).toBe(FULL_MANIFEST_FORMAT);
      expect(headers["x-amz-meta-data-origin"]).toBe(DATA_ORIGIN);
      expect(entries.length).toBe(largeManifestEntryCount(BIG_OPTS));
      expect(entries.map((e) => e.path)).toEqual([...largeManifestPaths(BIG_OPTS)]);
      for (const entry of entries) expect(Object.keys(entry)).toEqual(ENTRY_KEYS);
      const first = entries[0] as { path: string; bytes_url: string; url: string };
      expect(first.bytes_url).toBe(`${DATA_ORIGIN}/${BIG}/v1.0.3/${first.path}`);
      expect(first.url).toBe(first.bytes_url);
      expect(fullListBuildsInFlight()).toBe(0);
    },
    TIMEOUT_MS,
  );

  test(
    "a second request answers from the stored list; a rewritten manifest rebuilds it once",
    async () => {
      const url = `${DATA_ORIGIN}/${BIG}/v1.0.3/files.json.gz`;
      expectRedirectTo(await call(url), `${BIG}/version/v1.0.3-files.json.gz`);
      expectRedirectTo(await call(url), `${BIG}/version/v1.0.3-files.json.gz`);
      expect(putsOf(BIG_LIST)).toBe(1);
      // The second request asked S3 whether the manifest changed, and was told it had not.
      const conditional = s3.log.filter((r) => r.path === BIG_MANIFEST && r.ifNoneMatch !== null);
      expect(conditional.map((r) => [r.ifNoneMatch, r.status])).toEqual([[bigEtag, 304]]);

      const original = s3.objects.get(BIG_MANIFEST)?.body as Uint8Array;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(original)) as {
          files: Record<string, unknown>;
        };
        // One more entry, last in key order as in document order.
        const added = "zz_added.txt";
        parsed.files[added] = {
          key: `git:${"d".repeat(40)}`,
          size: 3,
          checksum: `git:${"d".repeat(40)}`,
        };
        const rewritten = JSON.stringify(parsed);
        const newEtag = s3.put(BIG_MANIFEST, rewritten);
        expectRedirectTo(await call(url), `${BIG}/version/v1.0.3-files.json.gz`);
        expectRedirectTo(await call(url), `${BIG}/version/v1.0.3-files.json.gz`);
        expect(putsOf(BIG_LIST)).toBe(2);
        const { entries, headers } = storedList(BIG_LIST);
        expect(headers["x-amz-meta-source-etag"]).toBe(newEtag);
        expect(entries.length).toBe(largeManifestEntryCount(BIG_OPTS) + 1);
        expect(entries.some((e) => e.path === added)).toBe(true);
      } finally {
        s3.put(BIG_MANIFEST, original);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "concurrent first requests on one isolate share one build",
    async () => {
      const url = `${DATA_ORIGIN}/${BIG}/v1.0.3/files.json.gz`;
      const answers = await Promise.all([call(url), call(url), call(url)]);
      for (const res of answers) expectRedirectTo(res, `${BIG}/version/v1.0.3-files.json.gz`);
      expect(putsOf(BIG_LIST)).toBe(1);
    },
    TIMEOUT_MS,
  );

  test("a refused signed HEAD of the stored list answers 503 and does not rebuild", async () => {
    s3.setFixedStatus(SMALL_LIST, 403, "HEAD");
    const url = `${DATA_ORIGIN}/${SMALL}/v1.1.1/files.json.gz`;
    const refused = await call(url);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("Retry-After")).toBe("30");
    expect(refused.headers.get("Cache-Control")).toBe("no-store");
    expect(s3.log.map((r) => [r.method, r.path, r.signed, r.status])).toEqual([
      ["HEAD", SMALL_LIST, true, 403],
    ]);
    s3.setFixedStatus(SMALL_LIST, null, "HEAD");
    expectRedirectTo(await call(url), `${SMALL}/version/v1.1.1-files.json.gz`);
    expect(s3.log.at(1)?.status).toBe(404);
    expect(putsOf(SMALL_LIST)).toBe(1);
  });

  test("a version manifest refusing both GETs answers 503 and does not build a list", async () => {
    s3.setFixedStatus(SMALL_MANIFEST, 403, "GET");
    try {
      const res = await call(`${DATA_ORIGIN}/${SMALL}/v1.1.1/files.json.gz`);
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("30");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(
        s3.log.filter((r) => r.path === SMALL_MANIFEST).map((r) => [r.signed, r.status]),
      ).toEqual([
        [false, 403],
        [true, 403],
      ]);
      expect(putsOf(SMALL_LIST)).toBe(0);
    } finally {
      s3.setFixedStatus(SMALL_MANIFEST, null, "GET");
    }
  });

  test("a stored list of another format or data origin is rebuilt", async () => {
    const url = `${DATA_ORIGIN}/${SMALL}/v1.1.1/files.json.gz`;
    expectRedirectTo(await call(url), `${SMALL}/version/v1.1.1-files.json.gz`);
    const stored = s3.objects.get(SMALL_LIST);
    if (!stored?.headers) throw new Error("no stored list");
    stored.headers["x-amz-meta-format"] = "v0";
    expectRedirectTo(await call(url), `${SMALL}/version/v1.1.1-files.json.gz`);
    expect(putsOf(SMALL_LIST)).toBe(2);
    const again = s3.objects.get(SMALL_LIST);
    if (!again?.headers) throw new Error("no stored list");
    again.headers["x-amz-meta-data-origin"] = "https://elsewhere.example";
    expectRedirectTo(await call(url), `${SMALL}/version/v1.1.1-files.json.gz`);
    expect(putsOf(SMALL_LIST)).toBe(3);
  });

  test("its entries are exactly manifest.json's, for a version under the bound", async () => {
    const manifest = await call(`${DATA_ORIGIN}/${SMALL}/v1.1.1/manifest.json`);
    expect(manifest.status).toBe(200);
    const served = (await manifest.json()) as unknown[];
    expectRedirectTo(
      await call(`${DATA_ORIGIN}/${SMALL}/v1.1.1/files.json.gz`),
      `${SMALL}/version/v1.1.1-files.json.gz`,
    );
    expect(storedList(SMALL_LIST).entries).toEqual(served as Record<string, unknown>[]);
  });
});

describe("files.json.gz refuses what it cannot list", () => {
  test(
    "a manifest whose keys do not ascend is refused, and nothing is stored",
    async () => {
      s3.put(
        `/${UNSORTED}/version/v1.0.0.json`,
        largeManifestText({
          subjects: 2,
          runsPerSession: 2,
          datasetId: UNSORTED,
          descending: true,
        }),
      );
      const res = await call(`${DATA_ORIGIN}/${UNSORTED}/v1.0.0/files.json.gz`);
      expect(res.status).toBe(500);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(((await res.json()) as { error: string }).error).toContain("cannot be built");
      expect(putsOf(`/${UNSORTED}/version/v1.0.0-files.json.gz`)).toBe(0);
      expect(recorded()).toEqual([[500, "full-list-refused"]]);
    },
    TIMEOUT_MS,
  );

  test("a manifest S3 cannot serve answers 503 with Retry-After", async () => {
    s3.setFixedStatus(BIG_MANIFEST, 500);
    const res = await call(`${DATA_ORIGIN}/${BIG}/v1.0.3/files.json.gz`);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(putsOf(BIG_LIST)).toBe(0);
    // The route looked for its stored list first, then asked for the manifest.
    expect(s3.log.filter((r) => r.path === BIG_LIST).map((r) => r.method)).toEqual(["HEAD"]);
    expect(recorded()).toEqual([[503, "s3-manifest-unavailable"]]);
  });

  test("a manifest that is not JSON is a server fault, not an unpublished version", async () => {
    s3.put(`/${UNSORTED}/version/v1.0.0.json`, '{"files": {"a": ');
    const res = await call(`${DATA_ORIGIN}/${UNSORTED}/v1.0.0/files.json.gz`);
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.text()).not.toContain("Version not published");
    expect(recorded()).toEqual([[500, "full-list-refused"]]);
  });

  test("a stored list S3 cannot HEAD answers 503 with Retry-After", async () => {
    s3.setFixedStatus(BIG_LIST, 500, "HEAD");
    const res = await call(`${DATA_ORIGIN}/${BIG}/v1.0.3/files.json.gz`);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
  });

  test("a list S3 cannot store for now answers 503 with Retry-After, under its own reason", async () => {
    s3.setFixedStatus(SMALL_LIST, 500, "PUT");
    try {
      const res = await call(`${DATA_ORIGIN}/${SMALL}/v1.1.1/files.json.gz`);
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("30");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const body = (await res.json()) as { message: string };
      expect(body.message).toBe("The version's file list could not be stored. Try again shortly.");
      expect(recorded()).toEqual([[503, "full-list-store-failed"]]);
    } finally {
      s3.setFixedStatus(SMALL_LIST, null);
    }
  });

  test("a list S3 refuses to store answers 500, not a retry", async () => {
    s3.setFixedStatus(SMALL_LIST, 403, "PUT");
    try {
      const res = await call(`${DATA_ORIGIN}/${SMALL}/v1.1.1/files.json.gz`);
      expect(res.status).toBe(500);
      expect(res.headers.get("Retry-After")).toBeNull();
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(((await res.json()) as { error: string }).error).toContain("could not be stored");
      expect(recorded()).toEqual([[500, "full-list-store-refused"]]);
    } finally {
      s3.setFixedStatus(SMALL_LIST, null);
    }
  });

  test("a private dataset is not listed, and nothing is read or stored", async () => {
    const res = await call(`${DATA_ORIGIN}/${PRIVATE}/v1.0.0/files.json.gz`);
    expect(res.status).toBe(404);
    expect(s3.log.filter((r) => r.path.startsWith(`/${PRIVATE}/`))).toEqual([]);
    // The same manifest under a public dataset is listed: the gate, not the manifest, refused.
    s3.put(`/${ANON}/version/v1.0.0.json`, ANON_TEXT);
    expect((await call(`${DATA_ORIGIN}/${ANON}/v1.0.0/files.json.gz`)).status).toBe(302);
  });

  test("a version with no manifest is not published", async () => {
    s3.remove(`/${ANON}/version/v1.0.0.json`);
    const res = await call(`${DATA_ORIGIN}/${ANON}/v1.0.0/files.json.gz`);
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(((await res.json()) as { error: string }).error).toBe("Version not published");
  });
});

describe("a stalled build is not waited on past its deadline", () => {
  afterEach(() => setFullListDeadlineForTests(null));

  test("its requests answer 503 at the deadline, and a later request replaces it", async () => {
    const DEADLINE = 300;
    let handedOver: Promise<unknown>[] = [];
    setFullListDeadlineForTests(DEADLINE);
    const url = `${DATA_ORIGIN}/${SMALL}/v1.1.1/files.json.gz`;
    // The manifest stops arriving after its first kilobyte, for every read from now on.
    const stall = s3.stallBody(SMALL_MANIFEST, 1024);
    try {
      const started = Date.now();
      const before = deferred.length;
      const [first, joined] = await Promise.all([call(url), Bun.sleep(50).then(() => call(url))]);
      const waited = Date.now() - started;
      // Only the stalled build was started by these two requests; whatever else they handed to
      // waitUntil (the rate limiter's cache writes) settles to something that is not an outcome.
      handedOver = deferred.slice(before);
      for (const res of [first, joined]) {
        expect(res.status).toBe(503);
        expect(res.headers.get("Retry-After")).toBe("30");
        expect(res.headers.get("Cache-Control")).toBe("no-store");
      }
      expect(waited).toBeGreaterThanOrEqual(DEADLINE - 10);
      expect(waited).toBeLessThan(DEADLINE + 2000);
      expect(putsOf(SMALL_LIST)).toBe(0);
      // The stalled build is still in flight; it is too old to join, so it is replaced.
      expect(fullListBuildsInFlight()).toBe(1);
      stall.stopNew();
      expectRedirectTo(await call(url), `${SMALL}/version/v1.1.1-files.json.gz`);
      expect(putsOf(SMALL_LIST)).toBe(1);
      // The replacement settled and left the map; the stalled build is no longer in it.
      expect(fullListBuildsInFlight()).toBe(0);
    } finally {
      stall.release();
    }
    // Released, the stalled build runs to its end (it was handed to waitUntil) and stores the
    // same list again, without putting anything back in the map.
    for (let i = 0; i < 100 && putsOf(SMALL_LIST) < 2; i++) await Bun.sleep(20);
    expect(putsOf(SMALL_LIST)).toBe(2);
    expect(fullListBuildsInFlight()).toBe(0);
    // The stalled build was handed to waitUntil, which is what let it finish after its
    // requests were answered; its promise settles to that build's outcome.
    const outcomes = (await Promise.all(handedOver)).filter(
      (v) => typeof v === "object" && v !== null && "kind" in v,
    );
    expect(outcomes).toEqual([
      { kind: "ready", key: `${SMALL}/version/v1.1.1-files.json.gz`, built: true },
    ]);
  });
});

describe("a key S3 cannot be asked for", () => {
  // Unreachable through the route: the gate admits only valid dataset ids, and a version comes
  // from the dataset's own D1 rows. So the module is driven directly, as the route drives it.
  test("is a permanent refusal, decided before any request to S3", async () => {
    const outcome = await ensureFullList({
      s3: s3OptionsFromEnv(env()),
      root: publicStorageRoot("nm000132"),
      version: "v1.1.1#x",
      dataOrigin: DATA_ORIGIN,
      entryOf: () => {
        throw new Error("no entry is built for a refused key");
      },
    });
    expect(outcome).toMatchObject({ kind: "store_failed", transient: false, status: null });
    expect(s3.log).toEqual([]);
  });
});

describe("files.json.gz orders keys by code point", () => {
  // U+E000 is a BMP character above the surrogates; U+1F600 is written as a surrogate pair, so
  // JavaScript's `<` puts it first, while code point order (Python's `sorted`) puts it last.
  const BMP = "sub-01/a\uE000.txt";
  const ASTRAL_PATH = "sub-01/a\u{1F600}.txt";
  const manifestOf = (paths: string[]) =>
    JSON.stringify({
      dataset_id: ASTRAL,
      version: "1.0.0",
      doi: null,
      concept_doi: null,
      created: "2026-11-01T00:00:00Z",
      files: Object.fromEntries(
        paths.map((p) => [
          p,
          { key: `git:${"e".repeat(40)}`, size: 1, checksum: `git:${"e".repeat(40)}` },
        ]),
      ),
    });

  test("a character above U+FFFF after one in U+E000 to U+FFFF ascends", async () => {
    s3.put(`/${ASTRAL}/version/v1.0.0.json`, manifestOf([BMP, ASTRAL_PATH]));
    expectRedirectTo(
      await call(`${DATA_ORIGIN}/${ASTRAL}/v1.0.0/files.json.gz`),
      `${ASTRAL}/version/v1.0.0-files.json.gz`,
    );
    const { entries } = storedList(`/${ASTRAL}/version/v1.0.0-files.json.gz`);
    expect(entries.map((e) => e.path)).toEqual([BMP, ASTRAL_PATH]);
  });

  test("the same two in UTF-16 code unit order are refused", async () => {
    s3.remove(`/${ASTRAL}/version/v1.0.0-files.json.gz`);
    s3.put(`/${ASTRAL}/version/v1.0.0.json`, manifestOf([ASTRAL_PATH, BMP]));
    const res = await call(`${DATA_ORIGIN}/${ASTRAL}/v1.0.0/files.json.gz`);
    expect(res.status).toBe(500);
    expect(putsOf(`/${ASTRAL}/version/v1.0.0-files.json.gz`)).toBe(0);
  });
});

describe("an anonymous deposit's full list carries nothing manifest.json withholds", () => {
  test("same keys per entry as manifest.json, and no DOI or storage key", async () => {
    const manifest = await call(`${DATA_ORIGIN}/${ANON}/v1.0.0/manifest.json`);
    expect(manifest.status).toBe(200);
    const served = (await manifest.json()) as Record<string, unknown>[];
    expectRedirectTo(
      await call(`${DATA_ORIGIN}/${ANON}/v1.0.0/files.json.gz`),
      `${ANON}/version/v1.0.0-files.json.gz`,
    );
    const path = `/${ANON}/version/v1.0.0-files.json.gz`;
    expect(putsOf(path)).toBe(1);
    const { entries } = storedList(path);
    expect(entries).toEqual(served);
    for (const entry of entries) {
      expect(Object.keys(entry)).toEqual(ENTRY_KEYS);
      expect(entry).not.toHaveProperty("doi");
      expect(entry).not.toHaveProperty("concept_doi");
      expect(entry).not.toHaveProperty("key");
    }
    const text = new TextDecoder().decode(Bun.gunzipSync(s3.objects.get(path)?.body as Uint8Array));
    expect(text).not.toContain(ANON_DOI);
    expect(text).not.toContain(ANON_CONCEPT);
    expect(text).not.toContain(ANON_KEY);
    expect(text).not.toContain("SHA256E-s10");
  });
});
