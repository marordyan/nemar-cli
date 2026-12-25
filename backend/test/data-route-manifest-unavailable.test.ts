/**
 * An unreadable version manifest answers 503, not "Version not published" (#1507).
 *
 * When S3 answers the manifest object with a 5xx (500, or 503 SlowDown), a network error, or the
 * signed retry after a 403 cannot be made, the data plane cannot tell whether the version exists.
 * `manifest.json`, a file GET, a directory listing and a HEAD then answer 503 with `Retry-After`
 * and `Cache-Control: no-store` ("A transient backend condition answers 503 with Retry-After"),
 * recorded as `s3-manifest-unavailable` under a cap of its own.
 *
 * The Worker's IAM user holds `s3:ListBucket`. The stand-in answers 404 for a missing
 * key and can refuse both the unsigned and signed requests with 403.
 *
 * `metadata.json` keeps serving without its digest (ADR 0005, availability is reported, never a
 * precondition for serving) but is not cacheable while the digest is missing because S3 could not
 * say. A whole answer takes the page bundle's edge policy; a degraded one (the digest unavailable, or
 * the pipeline namespaces left out) is `no-store`. The tombstone hint and the "removed since" footer
 * keep degrading silently. The API host's `GET /datasets/<id>/manifest/<version>` answers the same 503
 * on a 5xx or a surviving 403.
 *
 * Driven through the real worker entry (`worker.fetch`), so the host fork, the no-store middleware
 * and the error recorder are all on the path. Real SQLite with every migration, a loopback HTTP
 * stand-in for S3 through `S3_ENDPOINT_URL` under ENVIRONMENT `test` (the override is fenced to
 * non-production environments), and an Analytics Engine binding whose `writeDataPoint` appends to
 * an array (the accepted test binding, as in `server-errors.test.ts`).
 *
 * CI TIER: unit-pure. Offline: a local `Bun.serve` stand-in, no real S3.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { publicStorageRoot } from "../../shared/storage-location";
import worker from "../src/index";
import {
  ERROR_POINTS_PER_MINUTE,
  ERROR_REASON_HEADER,
  __resetServerErrorCapForTests,
  capKindOf,
} from "../src/middleware/server-errors";
import { MANIFEST_UNAVAILABLE_RETRY_AFTER_SECONDS } from "../src/routes/data";
import { resetManifestAnswerMemo } from "../src/services/manifest-source";
import {
  fetchManifestObject,
  getManifest,
  headManifestObject,
  s3OptionsFromEnv,
} from "../src/services/s3";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const ID = "nm000779";
const HASH = "cd".repeat(32);
const KEY = `SHA256E-s10--${HASH}.edf.gz`;
const FILE = "sub-01/eeg/sub-01_task-rest_eeg.edf.gz";
const KEPT = "sub-02/eeg/sub-02_task-rest_eeg.edf.gz";
const V1 = `/${ID}/version/v1.0.0.json`;
const V2 = `/${ID}/version/v1.1.0.json`;
const BASE = `https://data.nemar.org/${ID}`;
const API_MANIFEST = `https://api.nemar.org/datasets/${ID}/manifest/v1.0.0`;
const RETRY = String(MANIFEST_UNAVAILABLE_RETRY_AFTER_SECONDS);

function manifest(version: string, paths: string[]): string {
  return JSON.stringify({
    dataset_id: ID,
    version,
    doi: null,
    concept_doi: null,
    created: "2026-11-01T00:00:00Z",
    files: Object.fromEntries(
      paths.map((p) => [p, { key: KEY, size: 10, checksum: `sha256:${HASH}` }]),
    ),
  });
}

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let s3: S3ManifestStandin;
let db: Database;
let points: AnalyticsEngineDataPoint[];

beforeAll(() => {
  s3 = startS3ManifestStandin();
});
afterAll(() => s3.stop());

beforeEach(() => {
  db = freshDb();
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
     VALUES (?, ?, 1, 'active', 'public', 0)`,
  ).run(ID, ID);
  for (const [v, created] of [
    ["1.0.0", "2026-10-01 00:00:00"],
    ["1.1.0", "2026-11-01 00:00:00"],
  ]) {
    db.prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
       VALUES (?, ?, ?, 'ezid', ?)`,
    ).run(ID, v, `10.5072/FK2${ID}${v}`, created);
  }
  // v1.0.0 has FILE and KEPT; v1.1.0 removed FILE.
  s3.put(V1, manifest("1.0.0", [FILE, KEPT]));
  s3.put(V2, manifest("1.1.0", [KEPT]));
  s3.put(`/${ID}/objects/${KEY}`, "0123456789");
  s3.setFixedStatus(V1, null);
  s3.setFixedStatus(V2, null);
  s3.setMissingKeyStatus(404);
  points = [];
  __resetServerErrorCapForTests();
  resetManifestAnswerMemo();
});

function env(overrides: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    DATA_BASE_URL: "https://data.nemar.org",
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
    ...overrides,
  } as Bindings;
}

async function call(url: string, init: RequestInit = {}, e: Bindings = env()) {
  resetManifestAnswerMemo();
  const res = await worker.fetch(new Request(url, init), e, ctx);
  return { status: res.status, headers: res.headers, body: await res.text() };
}

/** The four primary answers that read the version's own manifest. */
const PRIMARY: { name: string; url: string; init?: RequestInit }[] = [
  { name: "manifest.json", url: `${BASE}/v1.0.0/manifest.json` },
  { name: "file GET", url: `${BASE}/v1.0.0/${FILE}`, init: { redirect: "manual" } },
  { name: "directory JSON", url: `${BASE}/v1.0.0/sub-01/?format=json` },
  { name: "file HEAD", url: `${BASE}/v1.0.0/${FILE}`, init: { method: "HEAD" } },
];

type Answer = Awaited<ReturnType<typeof call>>;

function expectUnavailable(r: Answer, head: boolean): void {
  expect(r.status).toBe(503);
  expect(r.headers.get("Retry-After")).toBe(RETRY);
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  expect(r.headers.get(ERROR_REASON_HEADER)).toBeNull();
  if (!head) {
    const body = JSON.parse(r.body) as { error: string; retry_after: number };
    expect(body.error).toBe("Service Unavailable");
    expect(body.retry_after).toBe(MANIFEST_UNAVAILABLE_RETRY_AFTER_SECONDS);
    expect(r.body).not.toContain("Version not published");
  }
  expect(points.map((pt) => [pt.doubles?.[0], pt.blobs?.[6]])).toEqual([
    [503, "s3-manifest-unavailable"],
  ]);
}

function expectNotPublished(r: Answer, head: boolean): void {
  expect(r.status).toBe(404);
  expect(r.headers.get("Retry-After")).toBeNull();
  if (!head) expect(JSON.parse(r.body)).toEqual({ error: "Version not published" });
  expect(points).toEqual([]);
}

describe("S3 could not say: the primary answers are 503 with Retry-After and no-store (#1507)", () => {
  for (const status of [500, 503]) {
    for (const p of PRIMARY) {
      test(`S3 ${status} on the manifest: ${p.name} answers 503`, async () => {
        s3.setFixedStatus(V1, status);
        expectUnavailable(await call(p.url, p.init), p.init?.method === "HEAD");
      });
    }
  }

  for (const p of PRIMARY) {
    test(`a 403 whose signed retry cannot be built: ${p.name} answers 503`, async () => {
      s3.setFixedStatus(V1, 403);
      const before = s3.log.length;
      // No credentials: the signed retry cannot be built (`signed-fallback-failed`).
      const r = await call(
        p.url,
        p.init,
        env({ AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined }),
      );
      expectUnavailable(r, p.init?.method === "HEAD");
      // Only the unsigned request reached S3.
      const tried = s3.log.slice(before).filter((l) => l.path === V1);
      expect(tried.map((l) => l.signed)).toEqual([false]);
    });
  }

  test("manifest.json: the count read succeeds and the entries read fails, still 503", async () => {
    // Each manifest.json reads the manifest twice (a count, then the entries); fail only the second.
    s3.setFixedStatus(V1, 500, "GET", undefined, { after: 1 });
    const before = s3.log.length;
    const r = await call(`${BASE}/v1.0.0/manifest.json`);
    const tried = s3.log.slice(before).filter((l) => l.path === V1);
    expect(tried.map((l) => l.status)).toEqual([200, 500]);
    expectUnavailable(r, false);
  });
  for (const p of PRIMARY) {
    test(`a 403 that survives the signed retry: ${p.name} answers 503`, async () => {
      s3.setFixedStatus(V1, 403);
      const before = s3.log.length;
      expectUnavailable(await call(p.url, p.init), p.init?.method === "HEAD");
      const tried = s3.log.slice(before).filter((l) => l.path === V1);
      expect(tried.map((l) => [l.signed, l.status])).toEqual([
        [false, 403],
        [true, 403],
      ]);
    });
  }
});

describe("absence still answers 404 Version not published", () => {
  for (const p of PRIMARY) {
    test(`a missing key answered 404: ${p.name} answers 404`, async () => {
      s3.remove(V1);
      expectNotPublished(await call(p.url, p.init), p.init?.method === "HEAD");
    });
  }

  test("control, a readable manifest: the file GET still redirects", async () => {
    const r = await call(`${BASE}/v1.0.0/${FILE}`, { redirect: "manual" });
    expect(r.status).toBe(302);
  });
});

describe("standalone sibling artifacts", () => {
  for (const artifact of ["summary", "records"]) {
    test(`${artifact}.json answers retryable 503 on signed refusal and 404 on absence`, async () => {
      const path = V1.replace(".json", `-${artifact}.json`);
      const url = `${BASE}/v1.0.0/${artifact}.json`;
      const before = s3.log.length;
      s3.setFixedStatus(path, 403);
      try {
        const refused = await call(url);
        expect(refused.status).toBe(503);
        expect(refused.headers.get("Retry-After")).toBe(RETRY);
        expect(refused.headers.get("Cache-Control")).toBe("no-store");
        expect(s3.log.slice(before).map((r) => [r.path, r.signed, r.status])).toEqual([
          [path, false, 403],
          [path, true, 403],
        ]);
      } finally {
        s3.setFixedStatus(path, null);
      }
      const missing = await call(url);
      expect(missing.status).toBe(404);
      expect(missing.headers.get("Retry-After")).toBeNull();
    });
  }
});

/**
 * metadata.json's edge policy for a whole answer: the policy the page bundle gives a complete bundle.
 */
const WHOLE_EDGE_POLICY = "public, max-age=60, s-maxage=300, stale-while-revalidate=86400";

/** The latest version's summary: with its manifest, what the page bundle needs to be complete. */
const SUMMARY = `/${ID}/version/v1.1.0-summary.json`;

describe("metadata.json: edge policy when whole, no-store when degraded", () => {
  for (const status of [500, 503]) {
    test(`S3 ${status} on the latest manifest: 200 with no-store and no BIDS index`, async () => {
      s3.setFixedStatus(V2, status);
      const r = await call(`${BASE}/metadata.json`);
      expect(r.status).toBe(200);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      const doc = JSON.parse(r.body) as { extensions: { nemar: { bids_index: unknown } } };
      expect(doc.extensions.nemar.bids_index).toBeNull();
    });
  }

  test("a 403 that survives the signed retry degrades metadata without caching it", async () => {
    s3.setFixedStatus(V2, 403);
    const r = await call(`${BASE}/metadata.json`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
  });

  test("control: a readable manifest has the edge policy", async () => {
    const r = await call(`${BASE}/metadata.json`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe(WHOLE_EDGE_POLICY);
  });

  test("control: an absent manifest is a stable answer and has the edge policy", async () => {
    s3.remove(V2);
    const r = await call(`${BASE}/metadata.json`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe(WHOLE_EDGE_POLICY);
  });

  test("whole answer has the page bundle's policy, degraded is no-store", async () => {
    s3.put(SUMMARY, "{}");
    try {
      const bundle = await call(`${BASE}/page-bundle.json`);
      expect(bundle.status).toBe(200);
      expect((JSON.parse(bundle.body) as { complete: boolean }).complete).toBe(true);

      const whole = await call(`${BASE}/metadata.json`);
      expect(whole.status).toBe(200);
      expect(whole.headers.get("Cache-Control")).toBe(bundle.headers.get("Cache-Control"));
      expect(bundle.headers.get("Cache-Control")).toBe(WHOLE_EDGE_POLICY);

      // A real failure of the pipeline read: the table it reads is gone, as in
      // metadata-json-quality.test.ts. The manifest is still readable here, so the pipeline
      // alone makes this answer degraded; a 503 set earlier would mask that.
      db.run("DROP TABLE compute_pipeline_progress");
      const pipeline = await call(`${BASE}/metadata.json`);
      expect(pipeline.status).toBe(200);
      expect(pipeline.headers.get("Cache-Control")).toBe("no-store");

      // The manifest unreadable as well: both causes hold now, so this answer is degraded too.
      s3.setFixedStatus(V2, 503);
      const unreadable = await call(`${BASE}/metadata.json`);
      expect(unreadable.status).toBe(200);
      expect(unreadable.headers.get("Cache-Control")).toBe("no-store");
    } finally {
      s3.setFixedStatus(V2, null);
      s3.remove(SUMMARY);
    }
  });
});

describe("the secondary reads keep their silent degrade", () => {
  test("tombstone walk: an unreadable older manifest only costs the hint", async () => {
    // FILE is gone from v1.1.0; the walk would find it in v1.0.0, which S3 now refuses.
    s3.setFixedStatus(V1, 500);
    const r = await call(`${BASE}/v1.1.0/${FILE}`);
    expect(r.status).toBe(404);
    const body = JSON.parse(r.body) as { error: string; last_seen_version?: string };
    expect(body.last_seen_version).toBeUndefined();
    expect(points).toEqual([]);
  });

  test("control: with v1.0.0 readable the walk does find it", async () => {
    const r = await call(`${BASE}/v1.1.0/${FILE}`);
    expect(r.status).toBe(404);
    expect((JSON.parse(r.body) as { last_seen_version?: string }).last_seen_version).toBe("v1.0.0");
  });

  test("removed-since footer: an unreadable prior manifest only costs the footer", async () => {
    s3.setFixedStatus(V1, 500);
    const r = await call(`${BASE}/v1.1.0/`, { headers: { Accept: "text/html" } });
    expect(r.status).toBe(200);
    expect(r.body).not.toContain("sub-01");
  });

  test("control: with v1.0.0 readable the footer names the removed directory", async () => {
    const r = await call(`${BASE}/v1.1.0/`, { headers: { Accept: "text/html" } });
    expect(r.status).toBe(200);
    expect(r.body).toContain("sub-01");
  });
});

describe("the API host's version-manifest route", () => {
  test("S3 500: 503 with Retry-After and no-store", async () => {
    s3.setFixedStatus(V1, 500);
    const r = await call(API_MANIFEST);
    expectUnavailable(r, false);
  });

  test("a 403 that survives the signed retry: 503 with Retry-After", async () => {
    s3.setFixedStatus(V1, 403);
    expectUnavailable(await call(API_MANIFEST), false);
  });

  test("control: a missing manifest answers 404", async () => {
    s3.remove(V1);
    const r = await call(API_MANIFEST);
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body)).toEqual({ error: "Manifest not found for this version" });
    expect(points).toEqual([]);
  });

  test("control: a readable manifest answers 200", async () => {
    const r = await call(API_MANIFEST);
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { version: string }).version).toBe("1.0.0");
  });
});

describe("s3-manifest-unavailable has a cap of its own", () => {
  test("12 in one minute write 10 points, a plain 500 still writes, the next minute carries 2", async () => {
    s3.setFixedStatus(V1, 500);
    try {
      setSystemTime(new Date("2026-12-07T12:00:05Z"));
      for (let i = 0; i < 12; i++) {
        expect((await call(`${BASE}/v1.0.0/manifest.json`)).status).toBe(503);
      }
      expect(ERROR_POINTS_PER_MINUTE.manifest).toBe(10);
      expect(capKindOf({ kind: "data", reason: "s3-manifest-unavailable" })).toBe("manifest");
      expect(points).toHaveLength(10);

      // The response cap is untouched: a plain 500 in the same minute is still written.
      const plain = await call(`${BASE}/v1.0.0/manifest.json`, {}, env({ DB: undefined }));
      expect(plain.status).toBe(500);
      expect(points).toHaveLength(11);
      expect(points.at(-1)?.blobs?.[6]).toBe("exception:TypeError");

      setSystemTime(new Date("2026-12-07T12:01:00Z"));
      await call(`${BASE}/v1.0.0/manifest.json`);
      expect(points.at(-1)?.blobs?.[6]).toBe("s3-manifest-unavailable");
      expect(points.at(-1)?.doubles).toEqual([503, 2]);
    } finally {
      setSystemTime();
    }
  });
});

describe("getManifest and headManifestObject", () => {
  test("fetchManifestObject and getManifest distinguish 404 from a surviving 403", async () => {
    const opts = s3OptionsFromEnv(env());
    s3.setFixedStatus(V1, 403);
    expect(await fetchManifestObject(opts, publicStorageRoot(ID), "v1.0.0")).toEqual({
      kind: "unavailable",
      reason: "signed-fallback-refused",
      cause: "HTTP 403",
    });
    await expect(getManifest(opts, publicStorageRoot(ID), "v1.0.0")).rejects.toThrow("HTTP 403");
    // Clear the refusal and exercise the stand-in's normal NoSuchKey path.
    s3.setFixedStatus(V1, null);
    s3.remove(V1);
    expect(await fetchManifestObject(opts, publicStorageRoot(ID), "v1.0.0")).toEqual({
      kind: "absent",
    });
    expect(s3.log.at(-1)).toMatchObject({ path: V1, signed: false, status: 404 });
    expect(s3.objects.has(V1)).toBe(false);
    expect(await getManifest(opts, publicStorageRoot(ID), "v1.0.0")).toBeNull();
  });

  test("getManifest throws for an unbuildable signed retry and a 500", async () => {
    const opts = s3OptionsFromEnv(env());
    s3.setFixedStatus(V1, 403);
    const noCreds = s3OptionsFromEnv(
      env({ AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined }),
    );
    await expect(getManifest(noCreds, publicStorageRoot(ID), "v1.0.0")).rejects.toThrow(
      "signed-fallback-failed",
    );
    s3.setFixedStatus(V1, 500);
    await expect(getManifest(opts, publicStorageRoot(ID), "v1.0.0")).rejects.toThrow("HTTP 500");
  });

  test("headManifestObject: 404 is absent, a surviving 403 is unavailable", async () => {
    const opts = s3OptionsFromEnv(env());
    s3.remove(V1);
    expect(await headManifestObject(opts, publicStorageRoot(ID), "v1.0.0")).toEqual({
      kind: "absent",
    });
    s3.put(V1, manifest("1.0.0", [FILE]));
    s3.setFixedStatus(V1, 403);
    const before = s3.log.length;
    expect(await headManifestObject(opts, publicStorageRoot(ID), "v1.0.0")).toEqual({
      kind: "unavailable",
      reason: "signed-fallback-refused",
      cause: "HTTP 403",
    });
    expect(s3.log.slice(before).map((r) => [r.method, r.signed, r.status])).toEqual([
      ["HEAD", false, 403],
      ["HEAD", true, 403],
    ]);
  });

  test("headManifestObject: an unbuildable signed retry is unavailable", async () => {
    s3.setFixedStatus(V1, 403);
    const noCreds = s3OptionsFromEnv(
      env({ AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined }),
    );
    expect(await headManifestObject(noCreds, publicStorageRoot(ID), "v1.0.0")).toEqual({
      kind: "unavailable",
      reason: "signed-fallback-failed",
    });
  });
});
