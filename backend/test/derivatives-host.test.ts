/**
 * The public derivative host (`routes/derivatives-host.ts`), as described in the ADR
 * "The public derivative host is the Zarr host's twin, and lists only stored derivatives",
 * through the real Worker (`src/index.ts`'s default export, its host fork and its path mount), over a real
 * bun:sqlite D1 carrying every production migration, counted by a wrapper around that binding, and the
 * in-memory Cache API implementation shared with the Zarr tests (`helpers/cache.ts`).
 *
 * The public bucket is a real `Bun.serve()` on loopback standing in for S3: it serves the objects a test puts
 * in it, with S3's `Range` semantics (206 and `Content-Range` for one range, 416 past the end), `HEAD`, and
 * 404 for an unknown key, and it logs every request it receives. The shared stand-in
 * (`helpers/compute-s3-standin.ts`) does not answer `Range`, which this host's proxied reads depend on;
 * nothing here stands in for NEMAR logic: the Worker signs and sends its reads through the location module
 * (`readStoreObject`, `headStoreObject`) exactly as it does in production.
 *
 * The cases, each by the mutation it kills:
 *  - dark: with `DERIVATIVES_HOSTNAME` unset, every path answers 404 on the host fork and on the path mount;
 *  - a plain GET of a file answers 302 to the S3 object before any D1 read; a malformed id, folder or path, and
 *    the private runner file, answer 404 before anything is read;
 *  - a HEAD and an allowlisted-origin GET of a listed file are proxied (Range, 206, the Zarr host's CORS);
 *    the same file of a private or `noderiv` dataset answers 404 though S3 holds it;
 *  - a `.bzx` from an allowlisted origin is proxied only for one range of at most 8 MiB, else redirected;
 *  - the index lists a canary and a catalog row with their members and omits a failed row, a row with a
 *    `location`, and the `noderiv`, `unknown`, private, anonymous, withdrawn, archived and tombstoned datasets;
 *  - a taken-down row stops being listed and served once the rows' 300 seconds pass, not at the daily pass;
 *  - `/k/<key>/<path>` redirects to the folder's path for a listed row and answers 404 otherwise;
 *  - a second folder request within 300 seconds reads D1 no more; a ranged read reads the file's size entry,
 *    never the whole description; a listing reads at most 4 descriptions at once;
 *  - a bucket that cannot be reached answers 503 `unavailable`; POST answers 405; HTML is escaped.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Server } from "bun";
import {
  BZX_PROXY_MAX_RANGE_BYTES,
  DERIVATIVE_HOST_CSP,
  DERIVATIVE_KEY_REDIRECT_CACHE_CONTROL,
  derivativeContentType,
} from "../../shared/contract/derivative-host";
import type { DerivativeRelease } from "../../shared/contract/derivative-public-view";
import { derivativeFolder } from "../../shared/contract/derivatives";
import worker from "../src/index";
import { __selectBucket } from "../src/middleware/rateLimit";
import { isDerivativeRedirect, parseDerivativeHostPath } from "../src/routes/derivatives-host";
import { TAKEDOWN_SQL } from "../src/services/compute-derivatives";
import type { Bindings } from "../src/types/bindings";
import { InMemoryCache } from "./helpers/cache";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";
import { ICA, newJobId, seedDerivative, seedIcaStamp } from "./helpers/quality-fixture";

const BUCKET = "nemar-dev";
const HOST = "derivatives-test.nemar.org";
const PAGE = "https://nemar.org";
const IMAGE_DIGEST = `sha256:${"07024ff88265".padEnd(64, "a")}`;
const RELEASE = { provider: "nemar", release: "0.1.12", manifest_sha256: "b".repeat(64) };

// --- The S3 stand-in ---------------------------------------------------------------------------------------

const objects = new Map<string, Uint8Array>();
const s3Log: { method: string; key: string; range: string | null }[] = [];
let server: Server;
const descriptionsInFlight = { now: 0, max: 0 };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const [bucket, ...rest] = url.pathname.slice(1).split("/");
      const key = rest.map(decodeURIComponent).join("/");
      const range = req.headers.get("range");
      s3Log.push({ method: req.method, key, range });
      if (key.endsWith("/derivative.json")) {
        // A description takes a moment, so the reads a listing makes at once can be counted.
        descriptionsInFlight.now += 1;
        descriptionsInFlight.max = Math.max(descriptionsInFlight.max, descriptionsInFlight.now);
        await new Promise((resolve) => setTimeout(resolve, 10));
        descriptionsInFlight.now -= 1;
      }
      const body = bucket === BUCKET ? objects.get(key) : undefined;
      if (body === undefined)
        return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      const etag = `"${createHash("md5").update(body).digest("hex")}"`;
      // A content type of S3's that the host must never pass on.
      const base = { ETag: etag, "Content-Type": "text/html", "Accept-Ranges": "bytes" };
      if (req.method === "HEAD") {
        return new Response(null, { headers: { ...base, "Content-Length": String(body.length) } });
      }
      const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
      if (m) {
        let start: number;
        let end: number;
        if (m[1] === "") {
          start = Math.max(0, body.length - Number(m[2]));
          end = body.length - 1;
        } else {
          start = Number(m[1]);
          end = m[2] === "" ? body.length - 1 : Math.min(Number(m[2]), body.length - 1);
        }
        if (start >= body.length) {
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${body.length}` },
          });
        }
        const part = body.slice(start, end + 1);
        return new Response(part, {
          status: 206,
          headers: {
            ...base,
            "Content-Length": String(part.length),
            "Content-Range": `bytes ${start}-${end}/${body.length}`,
          },
        });
      }
      return new Response(body, { headers: { ...base, "Content-Length": String(body.length) } });
    },
  });
});

afterAll(() => {
  server?.stop(true);
});

// --- The database, the cache and the Worker ----------------------------------------------------------------

let db: Database;
let cache: InMemoryCache;
let now = Date.parse("2026-12-10T12:00:00Z");
const statements: string[] = [];

/** The env of the staging Worker: the host lit, the public bucket reached through the stand-in. */
const env = (over: Partial<Bindings> = {}): Bindings =>
  ({
    DB: interceptingD1(realD1(db), (sql) => {
      statements.push(sql);
    }),
    ENVIRONMENT: "development",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "STANDINKEYID",
    AWS_SECRET_ACCESS_KEY: "standin-secret",
    S3_ENDPOINT_URL: `${server.url.origin}/${BUCKET}`,
    DERIVATIVES_HOSTNAME: HOST,
    ...over,
  }) as Bindings;

const waits: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => waits.push(p),
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

async function ask(
  path: string,
  init: {
    host?: string;
    method?: string;
    headers?: Record<string, string>;
    env?: Partial<Bindings>;
  } = {},
): Promise<Response> {
  const res = await worker.fetch(
    new Request(`https://${init.host ?? HOST}${path}`, {
      method: init.method ?? "GET",
      headers: init.headers,
      redirect: "manual",
    }),
    env(init.env),
    ctx,
  );
  await Promise.all(waits.splice(0));
  return res;
}

beforeEach(() => {
  db = freshDb();
  objects.clear();
  s3Log.length = 0;
  statements.length = 0;
  descriptionsInFlight.max = 0;
  cache = new InMemoryCache();
  cache.getNow = () => now;
  (globalThis as { caches?: unknown }).caches = { default: cache };
});

afterAll(() => {
  (globalThis as { caches?: unknown }).caches = undefined;
});

// --- Fixtures ----------------------------------------------------------------------------------------------

function seedDataset(
  id: string,
  over: {
    visibility?: string;
    tier?: string;
    anonymous?: number;
    withdrawn?: boolean;
    status?: string;
    ezidStatus?: string;
  } = {},
): void {
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox, anonymous, modalities,
                           first_published_at, license, license_tier, withdrawn_at, ezid_status)
     VALUES (?, ?, -1, ?, ?, 0, ?, 'eeg', ?, 'CC-BY-4.0', ?, ?, ?)`,
    [
      id,
      id,
      over.status ?? "active",
      over.visibility ?? "public",
      over.anonymous ?? 0,
      // A concealed deposit is never first published (the schema refuses it).
      over.anonymous ? null : "2026-01-01 00:00:00",
      over.tier ?? "attribution",
      over.withdrawn ? "2026-06-01 00:00:00" : null,
      over.ezidStatus ?? null,
    ],
  );
}

interface Seeded {
  key: string;
  folder: string;
  prefix: string;
}

const enc = (text: string) => new TextEncoder().encode(text);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * A derivative row stored direct (null `location`) with its public description and files in the stand-in,
 * unless `copied` (a row the R2 copy stored, with a `location`) or another state is asked for.
 */
async function derivative(
  dataset: string,
  over: {
    retention?: "canary" | "catalog" | "published";
    state?: "stored" | "failed";
    copied?: boolean;
    files?: Record<string, Uint8Array>;
    storedAt?: string;
    engine?: string;
    release?: DerivativeRelease;
  } = {},
): Promise<Seeded> {
  const d1 = realD1(db);
  const jobId = newJobId();
  // One stamp per run: the stamps of a dataset differ by their version, as reruns of the quality suite do.
  const runs = (
    db
      .query("SELECT COUNT(*) AS n FROM compute_pipeline_stamps WHERE dataset_id = ?")
      .get(dataset) as {
      n: number;
    }
  ).n;
  const stampId = await seedIcaStamp(d1, { datasetId: dataset, jobId, version: `v1.0.${runs}` });
  const key = await seedDerivative(d1, {
    datasetId: dataset,
    stampId,
    jobId,
    retention: over.retention ?? "catalog",
    state: over.state ?? "stored",
    storedAt: over.storedAt,
  });
  if (!over.copied) db.run("UPDATE compute_derivatives SET location = NULL WHERE key = ?", [key]);
  const folder = derivativeFolder({
    recipe: "nemar-ica",
    recipe_version: ICA.version,
    version: "v1.0.0",
    input: "bids",
    job_id: jobId,
  });
  const prefix = `${dataset}/nemar-derivatives/${folder}/`;
  const files = over.files ?? {
    "sub-01/eeg/sub-01_desc-nemarica_spectrum.tsv": enc("f\tpower\n1\t2\n2\t3\n"),
    "sub-01/eeg/sub-01_desc-nemarica_eeg.bzx": enc("PK".padEnd(4096, "z")),
  };
  for (const [path, bytes] of Object.entries(files)) objects.set(`${prefix}${path}`, bytes);
  const description = {
    format: "nemar.derivative-public.v1",
    key,
    GeneratedBy: {
      recipe: "nemar-ica",
      recipe_version: ICA.version,
      engine: over.engine ?? "e",
      image_digest: IMAGE_DIGEST,
      job_id: jobId,
      ...(over.release === undefined ? {} : { release: over.release }),
    },
    SourceDatasets: [
      {
        id: dataset,
        version: "v1.0.0",
        doi: null,
        license: "CC-BY-4.0",
        license_tier: "attribution",
      },
    ],
    Attribution: `${dataset}, ${dataset} version v1.0.0, licensed CC-BY-4.0.`,
    files: Object.entries(files).map(([path, bytes]) => ({
      path,
      size: bytes.length,
      sha256: sha256(bytes),
    })),
  };
  objects.set(`${prefix}derivative.json`, enc(`${JSON.stringify(description, null, 2)}\n`));
  // The private runner file is never in the public bucket; put one there to prove it is never served.
  objects.set(`${prefix}desc-nemarica_runner.json`, enc('{"gpu_name":"x"}'));
  return { key, folder, prefix };
}

const DS = "nm000901";
const S3_ORIGIN = `https://${BUCKET}.s3.us-east-2.amazonaws.com`;
const TSV = "sub-01/eeg/sub-01_desc-nemarica_spectrum.tsv";
const BZX = "sub-01/eeg/sub-01_desc-nemarica_eeg.bzx";

// --- Dark --------------------------------------------------------------------------------------------------

describe("dark until DERIVATIVES_HOSTNAME is set", () => {
  test("every path answers 404 on the production host fork and on the path mount, reading nothing (MUTATION: drop the dark middleware)", async () => {
    seedDataset(DS);
    const { key, folder } = await derivative(DS);
    const paths = [
      "/",
      `/${DS}/`,
      `/${DS}/${folder}/`,
      `/${DS}/${folder}/${TSV}`,
      `/k/${key}/`,
      "/nonsense",
    ];
    const dark = { DERIVATIVES_HOSTNAME: undefined };
    for (const path of paths) {
      for (const method of ["GET", "HEAD", "POST", "OPTIONS"]) {
        const onHost = await ask(path, { host: "derivatives.nemar.org", method, env: dark });
        expect([path, method, onHost.status]).toEqual([path, method, 404]);
        const onMount = await ask(`/derivativesproxy${path}`, {
          host: "api.nemar.org",
          method,
          env: dark,
        });
        expect([path, method, onMount.status]).toEqual([path, method, 404]);
      }
    }
    expect(statements).toEqual([]);
    expect(s3Log).toEqual([]);
  });
});

// --- Files -------------------------------------------------------------------------------------------------

describe("a file: a plain read is redirected, a HEAD and a browser read are proxied", () => {
  test("a plain GET answers 302 to the S3 object with no D1 read, on the host and the mount (MUTATION: gate before the redirect)", async () => {
    seedDataset(DS);
    const { folder, prefix } = await derivative(DS);
    for (const [host, base] of [
      [HOST, ""],
      ["api.nemar.org", "/derivativesproxy"],
    ] as const) {
      const res = await ask(`${base}/${DS}/${folder}/${TSV}`, { host });
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(`${S3_ORIGIN}/${prefix}${TSV}`);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
    // A redirect needs no row: a dataset the host would never list is redirected too, and S3's policy refuses it.
    const unknown = await ask(`/nm000902/${folder}/${TSV}`);
    expect(unknown.status).toBe(302);
    expect(statements).toEqual([]);
    expect(s3Log).toEqual([]);
  });

  test("a path is encoded in the Location as the Zarr host encodes it", async () => {
    const folder = derivativeFolder({
      recipe: "nemar-ica",
      recipe_version: ICA.version,
      version: "v1.0.0",
      input: "bids",
      job_id: newJobId(),
    });
    const res = await ask(`/${DS}/${folder}/a%20b/c%23d.tsv`);
    expect(res.headers.get("Location")).toBe(
      `${S3_ORIGIN}/${DS}/nemar-derivatives/${folder}/a%20b/c%23d.tsv`,
    );
  });

  test("a malformed id, folder or path, and the private runner file, answer 404 before anything is read (MUTATION: drop a path check)", async () => {
    seedDataset(DS);
    const { folder } = await derivative(DS);
    for (const path of [
      `/zz000001/${folder}/${TSV}`,
      `/nm1234567/${folder}/${TSV}`,
      `/nm999999/${folder}/${TSV}`,
      `/${DS}/not-a-folder/${TSV}`,
      `/${DS}/${folder.replace("_v1.0.0_", "_vv1.0.0_")}/${TSV}`,
      `/${DS}/${folder}/sub-01%2F..%2Fx.tsv`,
      `/${DS}/${folder}/a//b.tsv`,
      `/${DS}/${folder}/%E0%A4%A`,
      `/${DS}/${folder}/desc-nemarica_runner.json`,
      `/k/${"g".repeat(64)}/`,
      "/k/abc/",
    ]) {
      for (const headers of [{}, { Origin: PAGE }]) {
        const res = await ask(path, { headers });
        expect([path, res.status]).toEqual([path, 404]);
      }
    }
    // The runner file is refused on HEAD too.
    expect(
      (await ask(`/${DS}/${folder}/desc-nemarica_runner.json`, { method: "HEAD" })).status,
    ).toBe(404);
    expect(statements).toEqual([]);
    expect(s3Log).toEqual([]);
  });

  test("a HEAD and an allowlisted-origin ranged GET of a listed file are proxied with the Zarr host's CORS (MUTATION: redirect a HEAD)", async () => {
    seedDataset(DS);
    const { folder, prefix } = await derivative(DS);
    const head = await ask(`/${DS}/${folder}/${TSV}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("16");
    expect(head.headers.get("Content-Type")).toBe("text/tab-separated-values; charset=utf-8");
    expect(head.headers.get("ETag")).toMatch(/^"[0-9a-f]{32}"$/);

    const res = await ask(`/${DS}/${folder}/${TSV}`, {
      headers: { Origin: PAGE, Range: "bytes=2-6" },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 2-6/16");
    expect(await res.text()).toBe("power");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PAGE);
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe(
      "ETag, Content-Length, Content-Range, Accept-Ranges",
    );
    expect(res.headers.get("Vary")).toBe("Origin");
    expect(res.headers.get("Content-Security-Policy")).toBe(DERIVATIVE_HOST_CSP);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Tag")).toBe(`nemar-dq-${DS}`);
    // The S3 content type is never passed on: the host's fixed list decides.
    expect(res.headers.get("Content-Type")).toBe("text/tab-separated-values; charset=utf-8");
    // The read went to the store through the location module, with the range.
    expect(s3Log.filter((r) => r.method === "GET" && r.key === `${prefix}${TSV}`)).toEqual([
      { method: "GET", key: `${prefix}${TSV}`, range: "bytes=2-6" },
    ]);

    // A suffix range and a whole read, from the allowlisted origin.
    const tail = await ask(`/${DS}/${folder}/${TSV}`, {
      headers: { Origin: PAGE, Range: "bytes=-2" },
    });
    expect([tail.status, await tail.text(), tail.headers.get("Content-Range")]).toEqual([
      206,
      "3\n",
      "bytes 14-15/16",
    ]);
    const whole = await ask(`/${DS}/${folder}/${TSV}`, { headers: { Origin: PAGE } });
    expect([whole.status, await whole.text()]).toEqual([200, "f\tpower\n1\t2\n2\t3\n"]);
    const past = await ask(`/${DS}/${folder}/${TSV}`, {
      headers: { Origin: PAGE, Range: "bytes=50-60" },
    });
    expect([past.status, past.headers.get("Content-Range")]).toEqual([416, "bytes */16"]);
  });

  test("the same file of a private or a noderiv dataset answers 404 though S3 holds it (MUTATION: drop the gate or the tier on the proxied branch)", async () => {
    for (const [id, over] of [
      ["nm000903", { visibility: "private" }],
      ["nm000904", { tier: "noderiv" }],
      ["nm000905", { tier: "unknown" }],
    ] as const) {
      seedDataset(id, over);
      const { folder } = await derivative(id);
      expect((await ask(`/${id}/${folder}/${TSV}`, { method: "HEAD" })).status).toBe(404);
      const res = await ask(`/${id}/${folder}/${TSV}`, {
        headers: { Origin: PAGE, Range: "bytes=0-3" },
      });
      expect(res.status).toBe(404);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PAGE);
    }
    expect(s3Log).toEqual([]);
  });

  test("a file the description does not list, and a row stored by the R2 copy, answer 404 (MUTATION: serve any key under the folder)", async () => {
    seedDataset(DS);
    const { folder, prefix } = await derivative(DS);
    objects.set(`${prefix}extra.tsv`, enc("x"));
    expect((await ask(`/${DS}/${folder}/extra.tsv`, { method: "HEAD" })).status).toBe(404);
    const copied = await derivative(DS, { copied: true });
    expect((await ask(`/${DS}/${copied.folder}/${TSV}`, { method: "HEAD" })).status).toBe(404);
  });

  test("a .bzx from an allowlisted origin is proxied only for one range of at most 8 MiB (ADR 0176 decision 9)", async () => {
    seedDataset(DS);
    const { folder, prefix } = await derivative(DS);
    const path = `/${DS}/${folder}/${BZX}`;
    const ranged = await ask(path, { headers: { Origin: PAGE, Range: "bytes=-22" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("Content-Type")).toBe("application/zip");
    expect(ranged.headers.get("Content-Range")).toBe("bytes 4074-4095/4096");
    for (const range of [
      undefined,
      "bytes=0-",
      `bytes=0-${BZX_PROXY_MAX_RANGE_BYTES}`,
      "bytes=0-1,4-5",
    ]) {
      const headers: Record<string, string> = { Origin: PAGE };
      if (range !== undefined) headers.Range = range;
      const res = await ask(path, { headers });
      expect([range, res.status, res.headers.get("Location")]).toEqual([
        range,
        302,
        `${S3_ORIGIN}/${prefix}${BZX}`,
      ]);
    }
    const exact = `bytes=0-${BZX_PROXY_MAX_RANGE_BYTES - 1}`;
    expect(isDerivativeRedirect("GET", `/derivativesproxy${path}`, PAGE, exact)).toBe(false);
    const head = await ask(path, { method: "HEAD" });
    expect([
      head.status,
      head.headers.get("Content-Type"),
      head.headers.get("Content-Length"),
    ]).toEqual([200, "application/zip", "4096"]);
  });

  test("a proxied read is kept in the Worker's cache and served from it, behind the gate", async () => {
    seedDataset(DS);
    const { folder, prefix } = await derivative(DS);
    const path = `/${DS}/${folder}/${TSV}`;
    await ask(path, { headers: { Origin: PAGE, Range: "bytes=0-0" } });
    const reads = () => s3Log.filter((r) => r.key === `${prefix}${TSV}`).length;
    expect(reads()).toBe(1);
    const again = await ask(path, {
      headers: { Origin: "https://test.nemar.org", Range: "bytes=0-0" },
    });
    expect([again.status, await again.text(), again.headers.get("Content-Range")]).toEqual([
      206,
      "f",
      "bytes 0-0/16",
    ]);
    expect(again.headers.get("Access-Control-Allow-Origin")).toBe("https://test.nemar.org");
    expect(reads()).toBe(1);
    // The gate runs before the cache: once the dataset is private (and the gate's 60 seconds have passed, or
    // the tag was purged), the kept copy is never served.
    db.run("UPDATE datasets SET visibility = 'private' WHERE dataset_id = ?", [DS]);
    now += 61_000;
    expect((await ask(path, { headers: { Origin: PAGE, Range: "bytes=0-0" } })).status).toBe(404);
  });
});

// --- The index ---------------------------------------------------------------------------------------------

describe("the gated index", () => {
  test("lists a canary and a catalog row with their members and omits what is not listed (MUTATION: drop the state, location, tier or gate condition)", async () => {
    seedDataset(DS);
    const canary = await derivative(DS, { retention: "canary", storedAt: "2026-12-01 10:00:00" });
    const catalog = await derivative(DS, { retention: "catalog", storedAt: "2026-12-02 10:00:00" });
    await derivative(DS, { state: "failed" });
    await derivative(DS, { copied: true });
    const omitted: [string, Parameters<typeof seedDataset>[1]][] = [
      ["nm000911", { tier: "noderiv" }],
      ["nm000912", { tier: "unknown" }],
      ["nm000913", { visibility: "private" }],
      ["nm000914", { anonymous: 1 }],
      ["nm000915", { withdrawn: true }],
      ["nm000916", { status: "archived" }],
      ["nm000917", { ezidStatus: "unavailable" }],
    ];
    for (const [id, over] of omitted) {
      seedDataset(id, over);
      await derivative(id);
    }

    const root = await ask("/");
    expect(root.status).toBe(200);
    expect(root.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(await root.json()).toEqual({
      format: "nemar.derivative-host-datasets.v1",
      datasets: [{ dataset_id: DS, folders: 2, href: `/${DS}/` }],
    });

    const listing = await ask(`/${DS}/`);
    expect(listing.status).toBe(200);
    expect(listing.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(listing.headers.get("Cache-Tag")).toBe(`nemar-dq-${DS}`);
    // biome-ignore lint/suspicious/noExplicitAny: read field by field
    const body = (await listing.json()) as any;
    expect(body.format).toBe("nemar.derivative-host-dataset.v1");
    expect(body.folders.map((f: { folder: string }) => f.folder)).toEqual([
      catalog.folder,
      canary.folder,
    ]);
    const [cat, can] = body.folders;
    expect(can).toEqual({
      folder: canary.folder,
      recipe: "nemar-ica",
      recipe_version: ICA.version,
      version: "v1.0.0",
      input: "bids",
      profile: "archive",
      key: canary.key,
      retention: "canary",
      reviewed: false,
      stored_at: "2026-12-01 10:00:00",
      superseded_at: null,
      unread_stores: null,
      object_count: 20,
      bytes: 1000,
      license: "CC-BY-4.0",
      attribution: `${DS}, ${DS} version v1.0.0, licensed CC-BY-4.0.`,
      generated_by: {
        recipe: "nemar-ica",
        recipe_version: ICA.version,
        engine: "e",
        image_digest: IMAGE_DIGEST,
        release: null,
      },
      href: `/${DS}/${canary.folder}/`,
    });
    expect([cat.retention, cat.reviewed, cat.key]).toEqual(["catalog", true, catalog.key]);

    for (const [id] of omitted) {
      expect([id, (await ask(`/${id}/`)).status]).toEqual([id, 404]);
    }
    const missing = await ask("/nm000999/");
    expect([missing.status, missing.headers.get("Cache-Control"), await missing.json()]).toEqual([
      404,
      "public, max-age=60",
      { error: "not_found" },
    ]);
  });

  test("a folder lists its public description's files, never the runner file, under the mount's links", async () => {
    seedDataset(DS);
    const { folder } = await derivative(DS, { retention: "canary" });
    const res = await ask(`/derivativesproxy/${DS}/${folder}`, {
      host: "nemar-api-dev.sccn-org.workers.dev",
    });
    expect(res.status).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: read field by field
    const body = (await res.json()) as any;
    expect(body.format).toBe("nemar.derivative-host-folder.v1");
    expect(body.folder.reviewed).toBe(false);
    expect(body.description).toBe(`/derivativesproxy/${DS}/${folder}/derivative.json`);
    expect(body.files.map((f: { path: string; href: string }) => [f.path, f.href])).toEqual([
      [TSV, `/derivativesproxy/${DS}/${folder}/${TSV}`],
      [BZX, `/derivativesproxy/${DS}/${folder}/${BZX}`],
    ]);
    // The description itself is proxied to a browser like any listed file.
    const description = await ask(`/${DS}/${folder}/derivative.json`, {
      headers: { Origin: PAGE },
    });
    expect([description.status, description.headers.get("Content-Type")]).toEqual([
      200,
      "application/json",
    ]);
  });

  test("a second request for the same folder within 300 seconds reads D1 no more (MUTATION: drop the row or gate cache)", async () => {
    seedDataset(DS);
    const { folder } = await derivative(DS);
    statements.length = 0;
    expect((await ask(`/${DS}/${folder}/`)).status).toBe(200);
    expect(statements.length).toBe(2);
    const descriptionReads = s3Log.length;
    statements.length = 0;
    now += 59_000;
    expect((await ask(`/${DS}/${folder}/`)).status).toBe(200);
    expect((await ask(`/${DS}/${folder}/${TSV}`, { method: "HEAD" })).status).toBe(200);
    expect(statements).toEqual([]);
    expect(s3Log.length).toBe(descriptionReads + 1);
    // Past the gate's 60 seconds the gate is read again, and only the gate: the rows live 300.
    now += 2_000;
    await ask(`/${DS}/${folder}/`);
    expect(statements.length).toBe(1);
    // Past 300 seconds both are read again.
    statements.length = 0;
    now += 300_000;
    await ask(`/${DS}/${folder}/`);
    expect(statements.length).toBe(2);
  });

  test.each([
    ["with release", RELEASE, " in nemar 0.1.12"],
    ["without release", undefined, ""],
  ] as const)(
    "folder provenance %s is listed and its engine is escaped",
    async (_name, release, label) => {
      seedDataset(DS);
      const { folder, prefix } = await derivative(DS, { engine: "<script>", release });
      const path = `/${DS}/${folder}/`;
      const res = await ask(path);
      expect(res.status).toBe(200);
      const body = await res.json();
      const generated = {
        recipe: "nemar-ica",
        recipe_version: ICA.version,
        engine: "<script>",
        image_digest: IMAGE_DIGEST,
        release: release ?? null,
      };
      expect(body.folder.generated_by).toEqual(generated);
      expect(s3Log.filter((read) => read.key === `${prefix}derivative.json`)).toHaveLength(1);
      const listing = await (await ask(`/${DS}/`)).json();
      expect(listing.folders[0].generated_by).toEqual(generated);
      const html = await (await ask(path, { headers: { Accept: "text/html" } })).text();
      expect(html).toContain(
        `<dt>Made by</dt><dd>nemar-ica ${ICA.version} (&lt;script&gt;)${label}, image 07024ff88265</dd>`,
      );
      expect(html).not.toContain("<script>");
    },
  );

  test("a malformed stored release omits folder provenance and the Made by row", async () => {
    seedDataset(DS);
    const { folder } = await derivative(DS, { release: { ...RELEASE, manifest_sha256: "short" } });
    const path = `/${DS}/${folder}/`;
    const json = await ask(path);
    expect(json.status).toBe(200);
    expect((await json.json()).folder.generated_by).toBeNull();
    const html = await ask(path, { headers: { Accept: "text/html" } });
    expect(html.status).toBe(200);
    expect(await html.text()).not.toContain("Made by");
  });

  test("HTML when Accept prefers it: no script, every name escaped, the canary labeled, the CSP sent", async () => {
    seedDataset(DS);
    const odd = "sub-01/<img src=x onerror=alert(1)>&\"'.tsv";
    const { folder } = await derivative(DS, { retention: "canary", files: { [odd]: enc("x") } });
    const browser = { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
    const res = await ask(`/${DS}/${folder}/`, { headers: browser });
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    const html = await res.text();
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;&amp;&quot;&#39;.tsv");
    expect(html).toContain("<p><strong>Beta</strong></p>");
    const listing = await (await ask(`/${DS}/`, { headers: browser })).text();
    expect(listing).toContain(`${folder}</a> (Beta)`);
    // Every page says how far results are checked and links the website's support page, this environment's own; no
    // page calls a result unreviewed (owner decision, 2026-12-26).
    const root = await (await ask("/", { headers: browser })).text();
    const staging = await ask("/", {
      headers: browser,
      env: { FRONTEND_URL: "https://test.nemar.org" },
    });
    for (const text of [root, listing, html]) {
      expect(text).toContain("checked automatically and spot-checked");
      expect(text).toContain("not every recording has been looked at by a person");
      expect(text).toContain('<a href="https://nemar.org/support">send a support ticket</a>');
      expect(text.toLowerCase()).not.toContain("unreviewed");
    }
    expect(await staging.text()).toContain('<a href="https://test.nemar.org/support">');
    // The machine fields keep their words.
    const facts = (await (await ask(`/${DS}/${folder}/`)).json()).folder;
    expect([facts.retention, facts.reviewed]).toEqual(["canary", false]);
    // A plain client, and one that prefers JSON, get JSON.
    for (const accept of ["*/*", "application/json, text/html;q=0.5"]) {
      const json = await ask(`/${DS}/`, { headers: { Accept: accept } });
      expect(json.headers.get("Content-Type")).toBe("application/json");
    }
  });
});

describe("by key, methods, buckets", () => {
  test("/k/<key>/ and /k/<key>/<path> redirect to the folder's path for a listed row, 404 otherwise (MUTATION: skip the gate)", async () => {
    seedDataset(DS);
    const listed = await derivative(DS);
    const failed = await derivative(DS, { state: "failed" });
    seedDataset("nm000921", { tier: "noderiv" });
    const hidden = await derivative("nm000921");
    const folderRes = await ask(`/k/${listed.key}/`);
    expect([folderRes.status, folderRes.headers.get("Location")]).toEqual([
      302,
      `/${DS}/${listed.folder}/`,
    ]);
    expect(folderRes.headers.get("Cache-Control")).toBe(DERIVATIVE_KEY_REDIRECT_CACHE_CONTROL);
    expect(folderRes.headers.get("Content-Security-Policy")).toBe(DERIVATIVE_HOST_CSP);
    // The key's entry carries its dataset's tag, so the dataset's purge reaches it.
    const keyEntry = await cache.match(
      new Request(`https://${HOST}/__derivatives-host/v1/key/${listed.key}`),
    );
    expect(keyEntry?.headers.get("Cache-Tag")).toBe(`nemar-dq-${DS}`);
    const fileRes = await ask(`/derivativesproxy/k/${listed.key}/${TSV}`, {
      host: "api.nemar.org",
    });
    expect([fileRes.status, fileRes.headers.get("Location")]).toEqual([
      302,
      `/derivativesproxy/${DS}/${listed.folder}/${TSV}`,
    ]);
    for (const key of [failed.key, hidden.key, "f".repeat(64)]) {
      expect((await ask(`/k/${key}/${TSV}`)).status).toBe(404);
    }
  });

  test("POST and other writes answer 405; OPTIONS answers the Zarr host's preflight", async () => {
    seedDataset(DS);
    const { folder } = await derivative(DS);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await ask(`/${DS}/${folder}/${TSV}`, { method });
      expect([method, res.status, res.headers.get("Allow")]).toEqual([
        method,
        405,
        "GET, HEAD, OPTIONS",
      ]);
    }
    const preflight = await ask(`/${DS}/${folder}/${TSV}`, {
      method: "OPTIONS",
      headers: { Origin: PAGE },
    });
    expect([preflight.status, preflight.headers.get("Access-Control-Allow-Origin")]).toEqual([
      204,
      PAGE,
    ]);
    expect(preflight.headers.get("Content-Security-Policy")).toBe(DERIVATIVE_HOST_CSP);
    expect(preflight.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const redirect = await ask(`/${DS}/${folder}/${TSV}`);
    expect([redirect.status, redirect.headers.get("Content-Security-Policy")]).toEqual([
      302,
      DERIVATIVE_HOST_CSP,
    ]);
    expect(statements).toEqual([]);
  });

  test("both entry points share the data plane's per-address bucket; a path outside the mount does not", () => {
    expect(__selectBucket("/derivativesproxy/nm000901/", undefined, "10.0.0.9").keyKind).toBe(
      "data-ip",
    );
    expect(__selectBucket("/derivativesproxy", undefined, "10.0.0.9").keyKind).toBe("data-ip");
    expect(__selectBucket("/derivativesproxything", undefined, "10.0.0.9").keyKind).toBe("ip");
  });

  test("the path grammar and the content types are the contract's", () => {
    expect(parseDerivativeHostPath("/derivativesproxy")).toEqual({ kind: "root" });
    expect(parseDerivativeHostPath("/derivativesproxy/nm000901")).toEqual({
      kind: "dataset",
      dataset: "nm000901",
    });
    expect(parseDerivativeHostPath("/elsewhere/nm000901/")).toBeNull();
    expect(derivativeContentType("a/b.TSV")).toBe("text/tab-separated-values; charset=utf-8");
    expect(derivativeContentType("a/b.html")).toBe("application/octet-stream");
    expect(derivativeContentType("a/.json")).toBe("application/octet-stream");
  });
});

describe("review round 1", () => {
  test("a taken-down row stops being listed and served once the rows' 300 seconds pass (MUTATION: drop the expires_at condition)", async () => {
    seedDataset(DS);
    const kept = await derivative(DS, { storedAt: "2026-12-01 10:00:00" });
    const gone = await derivative(DS, { retention: "canary", storedAt: "2026-12-02 10:00:00" });
    // Listed and served before the takedown, which warms every cache entry.
    expect((await ask(`/${DS}/${gone.folder}/${TSV}`, { method: "HEAD" })).status).toBe(200);
    expect((await ask(`/k/${gone.key}/`)).status).toBe(302);
    const changed = db.query(TAKEDOWN_SQL).run(gone.key);
    expect(changed.changes).toBe(1);
    // Past the rows' 300 seconds, the dated row is gone everywhere, though the daily pass has not run.
    now += 301_000;
    expect((await ask(`/${DS}/${gone.folder}/`)).status).toBe(404);
    expect((await ask(`/${DS}/${gone.folder}/${TSV}`, { method: "HEAD" })).status).toBe(404);
    expect((await ask(`/k/${gone.key}/`)).status).toBe(404);
    const listing = (await (await ask(`/${DS}/`)).json()) as { folders: { key: string }[] };
    expect(listing.folders.map((f) => f.key)).toEqual([kept.key]);
    // With no other row, the dataset itself is absent from the index.
    db.query(TAKEDOWN_SQL).run(kept.key);
    now += 301_000;
    expect((await ask(`/${DS}/`)).status).toBe(404);
    expect(((await (await ask("/")).json()) as { datasets: unknown[] }).datasets).toEqual([]);
  });

  test("a bucket that cannot be reached answers 503 unavailable, never 500 (MUTATION: let a network error through)", async () => {
    seedDataset(DS);
    const { folder } = await derivative(DS);
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const unreachable = `http://127.0.0.1:${closed.port}/${BUCKET}`;
    closed.stop(true);
    const away = { S3_ENDPOINT_URL: unreachable };
    for (const [path, method, headers] of [
      [`/${DS}/${folder}/`, "GET", {}],
      [`/${DS}/`, "GET", {}],
      [`/${DS}/${folder}/${TSV}`, "HEAD", {}],
      [`/${DS}/${folder}/${TSV}`, "GET", { Origin: PAGE, Range: "bytes=0-1" }],
    ] as const) {
      const res = await ask(path, { method, headers, env: away });
      expect([path, method, res.status]).toEqual([path, method, 503]);
      if (method === "GET") expect(await res.json()).toEqual({ error: "unavailable" });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    // A HEAD whose description is cached reaches the bucket alone, and that failure is 503 too.
    expect((await ask(`/${DS}/${folder}/${TSV}`, { method: "HEAD" })).status).toBe(200);
    expect((await ask(`/${DS}/${folder}/${TSV}`, { method: "HEAD", env: away })).status).toBe(503);
  });

  test("a ranged read reads the file's size entry, never the whole description (MUTATION: size from the description)", async () => {
    seedDataset(DS);
    const { folder } = await derivative(DS);
    const asked: string[] = [];
    const real = cache;
    (globalThis as { caches?: unknown }).caches = {
      default: {
        match: (request: Request) => {
          asked.push(new URL(request.url).pathname);
          return real.match(request);
        },
        put: (request: Request, response: Response) => real.put(request, response),
      },
    };
    const path = `/${DS}/${folder}/${TSV}`;
    expect((await ask(path, { headers: { Origin: PAGE, Range: "bytes=0-1" } })).status).toBe(206);
    asked.length = 0;
    const again = await ask(path, { headers: { Origin: PAGE, Range: "bytes=3-4" } });
    expect([again.status, await again.text()]).toEqual([206, "ow"]);
    expect(asked.some((p) => p.includes("/description/"))).toBe(false);
    expect(asked.some((p) => p.includes("/file-size/"))).toBe(true);
  });

  test("a listing reads at most 4 descriptions at once, and keeps a small summary per folder (MUTATION: Promise.all)", async () => {
    seedDataset(DS);
    for (let i = 0; i < 9; i++) await derivative(DS);
    const res = await ask(`/${DS}/`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { folders: { license: string | null }[] };
    expect(body.folders).toHaveLength(9);
    expect(body.folders.every((f) => f.license === "CC-BY-4.0")).toBe(true);
    expect(descriptionsInFlight.max).toBeGreaterThan(1);
    expect(descriptionsInFlight.max).toBeLessThanOrEqual(4);
    // The listing again within 300 seconds reads no description.
    const before = s3Log.length;
    expect((await ask(`/${DS}/`)).status).toBe(200);
    expect(s3Log.length).toBe(before);
  });
});
