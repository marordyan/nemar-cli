/**
 * CI TIER: unit-pure. The Worker entry point with local Miniflare D1 and loopback S3.
 *
 * D1 statements per data-plane request (#2975). The gate's public answer and the file path's `latest`
 * alias come from the edge cache once warm (ADR 0173), so a warm file GET reads no D1 at all; the
 * statements are counted through the real D1 binding by `countD1`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { publicStorageRoot } from "../../shared/storage-location";
import backend from "../src/index";
import { countD1, guardD1Env } from "../src/lib/d1-guard";
import type { VersionManifest } from "../src/services/manifest";
import {
  LATEST_ALIAS_TTL_SECONDS,
  loadPublicGate,
  publicGateKey,
  purgePublicGate,
  resolveVersionCached,
} from "../src/services/public-gate";
import type { Bindings } from "../src/types/bindings";
import { DrainingCache } from "./helpers/cache";
import { miniflareD1ForFile } from "./helpers/miniflare-d1";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const DATASET = "nm000132";
const DATASET_NAME = "A face-perception study named only here";
const VERSION = "v1.1.1";
const HOST = "data.localhost";
const FIRST_FILE = "stimuli/task-N170/cars scrambled/S_back_V1.bmp";
const OTHER_FILE = "stimuli/task-N170/cars scrambled/S_back_V10.bmp";

const db = miniflareD1ForFile({
  seed: async (d1) => {
    await d1.batch([
      d1
        .prepare(
          `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
           VALUES (?, ?, -1, 'active', 'public', 0)`,
        )
        .bind(DATASET, DATASET_NAME),
      d1
        .prepare(
          `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
           VALUES (?, ?, '10.5072/test', 'ezid', '2026-04-04 06:05:15')`,
        )
        .bind(DATASET, VERSION.slice(1)),
    ]);
  },
});

let s3: S3ManifestStandin;
const cacheStorage = globalThis as { caches?: unknown };
let originalCaches: unknown;
let cache: DrainingCache;

beforeAll(async () => {
  const text = await Bun.file(`${import.meta.dir}/fixtures/manifest-nm000132-v1.1.1.json`).text();
  const manifest: VersionManifest = JSON.parse(text);
  s3 = startS3ManifestStandin();
  s3.put(`/${DATASET}/version/${VERSION}.json`, text);
  for (const path of [FIRST_FILE, OTHER_FILE]) {
    const file = manifest.files[path];
    s3.put(`/${DATASET}/objects/${file.key}`, new Uint8Array(file.size));
  }
});

afterAll(() => s3.stop());

beforeEach(() => {
  originalCaches = cacheStorage.caches;
  cache = new DrainingCache();
  cacheStorage.caches = { default: cache };
});

afterEach(() => {
  cacheStorage.caches = originalCaches;
});

function dataEnv(): Bindings {
  return {
    DB: db.d1 as unknown as D1Database,
    ENVIRONMENT: "test",
    DATA_HOSTNAME: HOST,
    S3_ENDPOINT_URL: s3.url,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "local-only",
  } as Bindings;
}

async function getData(version = VERSION, path = FIRST_FILE) {
  const env = dataEnv();
  const deferred: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(work: Promise<unknown>) {
      deferred.push(work);
    },
    passThroughOnException() {},
  } as ExecutionContext;
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const request = new Request(`http://${HOST}/${DATASET}/${version}/${encodedPath}`, {
    headers: { Accept: "text/html", "CF-Connecting-IP": "192.0.2.1" },
  });
  const result = await countD1(() => backend.fetch(request, env, ctx));
  await Promise.all(deferred);
  return result;
}

test.each([
  ["first pinned file GET (cold gate)", 1, VERSION, FIRST_FILE, false],
  ["repeat pinned file GET (warm gate)", 0, VERSION, FIRST_FILE, true],
  ["another file GET in the same pinned version (warm gate)", 0, VERSION, OTHER_FILE, true],
  ["first latest file GET (cold gate, cold alias)", 2, "latest", FIRST_FILE, false],
] as const)("%s has a D1 statement count of %i", async (_name, expected, version, path, warm) => {
  if (warm) expect((await getData()).value.status).toBe(302);
  const { value, statements } = await getData(version, path);
  expect(value.status).toBe(302);
  expect(statements).toBe(expected);
});

test("a repeat latest file GET reads no D1 within the alias's 60 s, and one statement after", async () => {
  expect((await getData("latest")).statements).toBe(2);
  const warm = await getData("latest", OTHER_FILE);
  expect(warm.value.status).toBe(302);
  expect(warm.statements).toBe(0);
  // Past the alias's own lifetime, the gate is still warm and only `latest` is read again.
  const now = Date.now();
  cache.getNow = () => now + LATEST_ALIAS_TTL_SECONDS * 1000;
  const expired = await getData("latest");
  expect(expired.value.status).toBe(302);
  expect(expired.statements).toBe(1);
});

test.each([
  ["pinned HTML directory GET", 2, VERSION, "stimuli/task-N170/cars scrambled/", 200],
  ["latest HTML directory GET", 3, "latest", "stimuli/task-N170/cars scrambled/", 200],
  ["pinned missing-path GET", 2, VERSION, "missing-file.txt", 404],
  ["latest missing-path GET", 3, "latest", "missing-file.txt", 404],
] as const)("%s has a D1 statement count of %i", async (_name, expected, version, path, status) => {
  const { value, statements } = await getData(version, path);
  expect(value.status).toBe(status);
  expect(value.headers.get("Content-Type")).toStartWith("text/html");
  expect(statements).toBe(expected);
});

test("a warm public gate serves a file GET without reading the row it flipped private", async () => {
  expect((await getData()).value.status).toBe(302);
  // The row now says private and nothing purged the gate: the cached public answer still serves,
  // which proves the request never read the row (ADR 0173; the purge is what ends this).
  await setVisibility("private");
  try {
    const { value, statements } = await getData();
    expect(value.status).toBe(302);
    expect(statements).toBe(0);
  } finally {
    await setVisibility("public");
  }
});

test("a private answer is never cached: every request reads D1 again", async () => {
  await setVisibility("private");
  try {
    for (let i = 0; i < 3; i++) {
      const { value, statements } = await getData();
      expect(value.status).toBe(404);
      expect(statements).toBe(1);
    }
    expect(cache.store.has(publicGateKey(dataEnv(), DATASET))).toBe(false);
    // And once the row is public again, the very next request serves it.
    await setVisibility("public");
    expect((await getData()).value.status).toBe(302);
    expect(cache.store.has(publicGateKey(dataEnv(), DATASET))).toBe(true);
  } finally {
    await setVisibility("public");
  }
});

test("a warm gate never serves a private row's own text: metadata.json and the page bundle answer 404", async () => {
  // Warm the gate with a file GET while the dataset is public.
  expect((await getData()).value.status).toBe(302);
  expect(cache.store.has(publicGateKey(dataEnv(), DATASET))).toBe(true);
  // Before the flip both answer: the differential that makes the refusal below mean something.
  expect((await getPath("metadata.json")).status).toBe(200);
  expect((await getPath("page-bundle.json")).status).toBe(200);
  await setVisibility("private");
  try {
    // The gate still answers public from its cached entry (the purge has not landed), but the row's
    // reads ask for a public row (review of #3035), so its name and description are never served.
    // MUTATION: drop `AND visibility = 'public'` from either read; its request answers 200.
    const metadata = await getPath("metadata.json");
    expect(metadata.status).toBe(404);
    expect(await metadata.text()).not.toContain(DATASET_NAME);
    const bundle = await getPath("page-bundle.json");
    expect(bundle.status).toBe(404);
    expect(await bundle.text()).not.toContain(DATASET_NAME);
  } finally {
    await setVisibility("public");
  }
});

async function getPath(path: string): Promise<Response> {
  const request = new Request(`http://${HOST}/${DATASET}/${path}`, {
    headers: { Accept: "application/json", "CF-Connecting-IP": "192.0.2.1" },
  });
  const deferred: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(work: Promise<unknown>) {
      deferred.push(work);
    },
    passThroughOnException() {},
  } as ExecutionContext;
  const res = await backend.fetch(request, dataEnv(), ctx);
  await Promise.all(deferred);
  return res;
}

test("the next file GET after the gate key is purged refuses a dataset flipped private", async () => {
  expect((await getData()).value.status).toBe(302);
  await setVisibility("private");
  try {
    // What the flip's purge does at Cloudflare: the key is gone from the cache.
    cache.store.delete(publicGateKey(dataEnv(), DATASET));
    const { value, statements } = await getData();
    expect(value.status).toBe(404);
    expect(statements).toBe(1);
  } finally {
    await setVisibility("public");
  }
});

async function setVisibility(visibility: "public" | "private"): Promise<void> {
  await db.d1
    .prepare("UPDATE datasets SET visibility = ? WHERE dataset_id = ?")
    .bind(visibility, DATASET)
    .run();
}

test("without DATA_HOSTNAME nothing is cached: every gate reads D1, and no key falls back to the production host (MUTATION: fall back to data.nemar.org)", async () => {
  // The entry point's own guard, so the statements are counted as a request's are.
  const env = guardD1Env({ ...dataEnv(), DATA_HOSTNAME: undefined } as Bindings);
  expect(publicGateKey(env, DATASET)).toBeNull();
  for (let i = 0; i < 3; i++) {
    const { value, statements } = await countD1(() => loadPublicGate(env, DATASET));
    expect(value).toEqual({ dataset_id: DATASET, root: publicStorageRoot(DATASET) });
    expect(statements).toBe(1);
  }
  const latest = await countD1(() => resolveVersionCached(env, DATASET, "latest"));
  expect(latest.value).toEqual({ ok: true, version: VERSION });
  expect((await countD1(() => resolveVersionCached(env, DATASET, "latest"))).statements).toBe(1);
  expect([...cache.store.keys()]).toEqual([]);
  // Nothing was stored, so there is nothing of this Worker's to purge, and no host to purge it on.
  expect(
    await purgePublicGate(
      { ...env, CLOUDFLARE_CACHE_PURGE_TOKEN: "t", CLOUDFLARE_ZONE_ID: "z" } as Bindings,
      DATASET,
      "operator",
    ),
  ).toEqual({ status: "skipped", reason: "no-edge-cache" });
});
