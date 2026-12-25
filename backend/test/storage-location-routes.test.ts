/**
 * Every route that names a dataset's storage reads the row's `storage_location` (ADR 0194, #3319).
 *
 * Each route is driven through the Worker's entry point twice: for a row at `public`, whose keys must
 * be byte-identical to what they always were, and for a row the test sets to `prepublish`, where a
 * path that ignores the column asks S3 for the wrong key and fails. No production code sets that value
 * yet. The data plane serves only public datasets, so its staged row is one that is public and stored
 * under `prepublish/`: a state no flow makes, used here because it shows which root the route built.
 *
 * Real SQLite with every migration, loopback S3 stand-ins, and for AWS STS (which has no endpoint
 * override) a canned HTTP answer to that one host, which also records the session policy it was sent.
 *
 * CI TIER: unit-pure. Offline: no request leaves the machine.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { StorageLocation } from "../../shared/storage-location";
import { withWorkerdMd5 } from "../../test/helpers/workerd-md5";
import worker from "../src/index";
import { buildPublicAccessPolicy } from "../src/services/bucket-policy";
import { resetManifestAnswerMemo } from "../src/services/manifest-source";
import { loadPublicGate, publicGateKey } from "../src/services/public-gate";
import { hashApiKey } from "../src/services/token";
import type { Bindings } from "../src/types/bindings";
import { InMemoryCache } from "./helpers/cache";
import { freshDb, realD1 } from "./helpers/d1";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const ID = "nm000779";
const HASH = "cd".repeat(32);
const KEY = `SHA256E-s10--${HASH}.edf.gz`;
const FILE = "sub-01/eeg/sub-01_task-rest_eeg.edf.gz";
const DATA = "https://data.nemar.org";
const API = "https://api.nemar.org";
const DATA_HOST = "data.nemar.org";
const BUCKET = "nemar";
const OWNER_KEY = "storageloc-owner-key-0123456789abcdef0123456789";
const ADMIN_KEY = "storageloc-admin-key-0123456789abcdef0123456789";

/** The root each location gives, spelled out here rather than taken from the module under test. */
const ROOTS = { public: `${ID}/`, prepublish: `prepublish/${ID}/` } as const;
const LOCATIONS = ["public", "prepublish"] as const;

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let s3: S3ManifestStandin;
let db: Database;
const cacheStorage = globalThis as { caches?: unknown };
let originalCaches: unknown;
const realFetch = globalThis.fetch;
/** The session policies STS was asked to attach. */
let policies: Array<{ Statement: Array<{ Sid: string; Resource: string }> }>;

beforeAll(() => {
  s3 = startS3ManifestStandin();
});
afterAll(() => s3.stop());

beforeEach(async () => {
  originalCaches = cacheStorage.caches;
  db = freshDb();
  for (const [name, role, key] of [
    ["storageloc-owner", "member", OWNER_KEY],
    ["storageloc-admin", "admin", ADMIN_KEY],
  ] as const) {
    db.query(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access, sandbox_completed)
       VALUES (?, ?, 'x', 'approved', ?, 1, 1, 1)`,
    ).run(name, `${name}@example.org`, role);
    db.query(
      "INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) SELECT id, ?, ? FROM users WHERE username = ?",
    ).run(await hashApiKey(key), key.slice(0, 8), name);
  }
  s3.log.length = 0;
  s3.objects.clear();
  resetManifestAnswerMemo();
  policies = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!/^sts\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) return realFetch(input, init);
    policies.push(JSON.parse(url.searchParams.get("Policy") ?? "null"));
    return new Response(
      "<Credentials><AccessKeyId>ASIADUMMY</AccessKeyId><SecretAccessKey>dummy</SecretAccessKey><SessionToken>dummy</SessionToken><Expiration>2030-01-01T00:00:00Z</Expiration></Credentials>",
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  cacheStorage.caches = originalCaches;
});

function addDataset(visibility: "public" | "private", location: StorageLocation): void {
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, status, visibility, is_sandbox, storage_location, latest_version_doi)
     SELECT ?, 'Storage Fixture', id, ?, 'active', ?, 0, ?, NULL FROM users WHERE username = 'storageloc-owner'`,
  ).run(ID, `nemarDatasets/${ID}`, visibility, location);
  db.query(
    `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
     VALUES (?, '1.0.0', ?, 'ezid', '2026-10-01 00:00:00')`,
  ).run(ID, `10.5072/FK2${ID}`);
  db.query(
    "INSERT INTO user_s3_permissions (user_id, s3_prefix) SELECT id, ? FROM users WHERE username = 'storageloc-owner'",
  ).run(ID);
}

function env(overrides: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    DATA_BASE_URL: DATA,
    S3_ENDPOINT_URL: s3.url,
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "local-only",
    ...overrides,
  } as Bindings;
}

async function call(url: string, init: RequestInit = {}, e: Bindings = env()): Promise<Response> {
  return worker.fetch(new Request(url, init), e, ctx);
}

function post(path: string, key: string, body: unknown, e?: Bindings): Promise<Response> {
  return call(
    `${API}${path}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "X-CLI-Version": "0.10.80",
      },
      body: JSON.stringify(body),
    },
    e,
  );
}

/** Store the version manifest, its summary, the object and the zarr index under one root only. */
function putDataset(root: string): void {
  s3.put(
    `/${root}version/v1.0.0.json`,
    JSON.stringify({
      dataset_id: ID,
      version: "1.0.0",
      doi: null,
      concept_doi: null,
      created: "2026-10-01T00:00:00Z",
      files: { [FILE]: { key: KEY, size: 10, checksum: `sha256:${HASH}` } },
    }),
  );
  s3.put(`/${root}version/v1.0.0-summary.json`, JSON.stringify({ schema_version: "1.1" }));
  s3.put(`/${root}objects/${KEY}`, "0123456789");
}

describe.each(LOCATIONS)("credentials for a dataset at %s", (location) => {
  // A staged dataset's routes first prove its prefix private, and one at its public root is given upload
  // access only while the policy has its entry (prepublish-deposits.test.ts).
  beforeEach(() => {
    s3.setBucketPolicy(buildPublicAccessPolicy(BUCKET, location === "public" ? [ID] : []));
    s3.put("/prepublish/access-probe.txt", "probe", { private: true });
  });
  afterEach(() => s3.setBucketPolicy(null));

  test.each(["upload", "download"] as const)(
    "%s-credentials scope the session and name the prefix from the row",
    async (kind) => {
      addDataset("private", location);
      const res = await post(`/datasets/${ID}/${kind}-credentials`, OWNER_KEY, {});
      expect(res.status).toBe(200);
      const body = (await res.json()) as { s3: Record<string, string> };
      expect(body.s3).toEqual({
        bucket: BUCKET,
        region: "us-east-2",
        prefix: `${ROOTS[location]}objects`,
      });
      expect(policies).toHaveLength(1);
      expect(policies[0].Statement.map((s) => s.Resource)).toEqual([
        `arn:aws:s3:::${BUCKET}/${ROOTS[location]}objects/*`,
        `arn:aws:s3:::${BUCKET}`,
      ]);
    },
  );

  test("upload-urls sign keys under the row's root", async () => {
    addDataset("private", location);
    const res = await post(`/datasets/${ID}/upload-urls`, OWNER_KEY, { files: [KEY] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { upload_urls: Record<string, string> };
    const urls = Object.values(body.upload_urls);
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]).pathname.replace(`/${BUCKET}/`, "/")).toStartWith(
      `/${ROOTS[location]}objects/`,
    );
  });
});

describe.each(LOCATIONS)("the data plane for a dataset at %s", (location) => {
  beforeEach(() => {
    addDataset("public", location);
    putDataset(ROOTS[location]);
  });

  test("a file GET reads the manifest and redirects to the object under the row's root", async () => {
    const res = await call(`${DATA}/${ID}/v1.0.0/${FILE}`);
    expect(res.status).toBe(302);
    const target = new URL(res.headers.get("location") ?? "");
    expect(target.pathname).toBe(`/${ROOTS[location]}objects/${KEY}`);
    expect(s3.log.length).toBeGreaterThan(0);
    for (const request of s3.log) expect(request.path).toStartWith(`/${ROOTS[location]}`);
  });

  test("summary.json is read under the row's root", async () => {
    const res = await call(`${DATA}/${ID}/v1.0.0/summary.json`);
    expect(res.status).toBe(200);
    expect(s3.log.map((r) => r.path)).toEqual([`/${ROOTS[location]}version/v1.0.0-summary.json`]);
  });

  test("the archive is looked for under the row's root", async () => {
    s3.put(`/${ROOTS[location]}archives/${ID}_v1.0.0.zip`, "zip");
    const res = await call(`${DATA}/${ID}/v1.0.0.zip`);
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location") ?? "").pathname).toBe(
      `/${ROOTS[location]}archives/${ID}_v1.0.0.zip`,
    );
  });
});

describe("the cached gate answer carries the location", () => {
  let cache: InMemoryCache;
  const gateEnv = () => env({ DATA_HOSTNAME: DATA_HOST });
  const seedCache = (key: string, body: unknown) =>
    cache.put(
      new Request(key),
      new Response(JSON.stringify(body), { headers: { "Cache-Control": "public, max-age=600" } }),
    );

  beforeEach(() => {
    cache = new InMemoryCache();
    cacheStorage.caches = { default: cache };
    addDataset("public", "prepublish");
  });

  test("a stored answer gives back the root it was read with, without D1", async () => {
    expect((await loadPublicGate(gateEnv(), ID))?.root as string).toBe(ROOTS.prepublish);
    db.query("DELETE FROM datasets WHERE dataset_id = ?").run(ID);
    expect((await loadPublicGate(gateEnv(), ID))?.root as string).toBe(ROOTS.prepublish);
  });

  test.each([
    ["written before the location was recorded", {}],
    ["with a location this code does not know", { storage_location: "elsewhere" }],
    ["with a null location", { storage_location: null }],
  ])("an entry %s is a miss, never public", async (_name, extra) => {
    const key = publicGateKey(gateEnv(), ID) as string;
    await seedCache(key, { dataset_id: ID, visibility: "public", ...extra });
    expect((await loadPublicGate(gateEnv(), ID))?.root as string).toBe(ROOTS.prepublish);
  });
});

describe("zarr.nemar.org's proxied index", () => {
  test.each(LOCATIONS)("is fetched under the row's root for a dataset at %s", async (location) => {
    addDataset("public", location);
    s3.put(`/${ROOTS[location]}zarr/index.json`, "{}");
    const { createZarrDataRoutes } = await import("../src/routes/zarr-data");
    const app = createZarrDataRoutes({
      cache: () => new InMemoryCache(),
      fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
      s3Base: s3.url,
    });
    const res = await app.request(`/${ID}/zarr/index.json`, {}, env(), ctx);
    expect(res.status).toBe(200);
    expect(s3.log.map((r) => r.path)).toEqual([`/${ROOTS[location]}zarr/index.json`]);
  });
});

describe("the object lock route", () => {
  /** What S3 was asked, as `METHOD path?query`. */
  let asked: string[];
  let bucket: ReturnType<typeof Bun.serve>;

  beforeEach(() => {
    asked = [];
    bucket = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const path = decodeURIComponent(url.pathname);
        const prefix = url.searchParams.get("prefix");
        asked.push(`${req.method} ${path}${prefix === null ? "" : `?prefix=${prefix}`}`);
        if (req.method === "GET" && prefix !== null) {
          return new Response(
            `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${prefix}${KEY}</Key></Contents></ListBucketResult>`,
          );
        }
        return new Response(null, { status: 200, headers: { "x-amz-version-id": "v-1" } });
      },
    });
  });
  afterEach(() => bucket.stop(true));

  const lock = (body: unknown) =>
    withWorkerdMd5(() =>
      post(
        `/admin/datasets/${ID}/s3-lock`,
        ADMIN_KEY,
        body,
        env({ S3_ENDPOINT_URL: `http://localhost:${bucket.port}` }),
      ),
    );

  test("a batch lists and locks <id>/objects/ for a dataset at public", async () => {
    addDataset("public", "public");
    const res = await lock({});
    expect(await res.json()).toMatchObject({ locked: 1, failed: [], hasMore: false });
    expect(asked).toEqual([`GET /?prefix=${ID}/objects/`, `PUT /${ID}/objects/${KEY}`]);
  });

  test("named objects are locked under <id>/objects/ for a dataset at public", async () => {
    addDataset("public", "public");
    const res = await lock({ objects: [KEY] });
    expect(await res.json()).toMatchObject({ locked: 1, failed: [] });
    expect(asked).toEqual([`HEAD /${ID}/objects/${KEY}`, `PUT /${ID}/objects/${KEY}`]);
  });

  test.each(["prepublish", "promoting"] as const)(
    "nothing is locked, listed or read for a dataset at %s",
    async (location) => {
      addDataset("private", location);
      for (const body of [{}, { objects: [KEY] }]) {
        const res = await lock(body);
        expect(res.status).toBe(500);
        expect(((await res.json()) as { error: string }).error).toContain("prepublish");
      }
      expect(asked).toEqual([]);
    },
  );
});

describe("the location is internal", () => {
  test.each([null, ADMIN_KEY])(
    "GET /datasets/:id does not answer storage_location",
    async (key) => {
      addDataset("public", "prepublish");
      const headers: Record<string, string> = { "X-CLI-Version": "0.10.80" };
      if (key) headers.Authorization = `Bearer ${key}`;
      const res = await call(`${API}/datasets/${ID}`, { headers });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain(ID);
      expect(text).not.toContain("storage_location");
      expect(text).not.toContain("prepublish");
    },
  );

  test.each(["/datasets", "/datasets?limit=5"])(
    "GET %s does not answer it either",
    async (path) => {
      addDataset("public", "prepublish");
      const res = await call(`${API}${path}`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain(ID);
      expect(text).not.toContain("storage_location");
      expect(text).not.toContain("prepublish");
    },
  );

  test.each(["metadata.json", "page-bundle.json", "", "v1.0.0/manifest.json"])(
    "data.nemar.org/<id>/%s does not answer it",
    async (path) => {
      addDataset("public", "prepublish");
      putDataset(ROOTS.prepublish);
      const res = await call(`${DATA}/${ID}/${path}`, { headers: { Accept: "application/json" } });
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain("storage_location");
    },
  );
});
