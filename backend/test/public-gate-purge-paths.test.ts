/**
 * The cascade delete and the E2E fixture reset purge the data plane's cached public gate answer
 * (ADR 0173), and a failed purge is reported, never a clean success (review of #3035).
 * The cascade also purges the shared quality and derivative host cache tag on a best-effort basis.
 *
 * Real throughout: `deleteDatasetCascade` and the admin router's `POST /admin/datasets/:id/reset`
 * behind its real auth, over bun:sqlite with every migration applied. Three stand-ins reached over
 * the wire: GitHub (`NEMAR_GITHUB_API_URL`: a repository delete, create and collaborator grant
 * succeed), the Cloudflare API (`NEMAR_CLOUDFLARE_API_URL`: records each purge, removes the URL
 * from the shared in-memory Cache API double when it answers 200), and, for the admin delete route
 * only, S3 (an `*.amazonaws.com` request is sent to a local stand-in that lists no objects and keeps
 * the bucket policy). Every other request for a host that is not loopback is refused and named, so
 * the reset's S3 cleanup fails here (it is best effort and does not decide the reset's status) and
 * nothing can reach AWS.
 *
 * CI TIER: unit-pure. A D1 in memory and loopback stand-ins; no process is spawned.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { adminRoutes } from "../src/routes/admin";
import {
  type BucketPolicy,
  buildPublicAccessPolicy,
  isDatasetPrivate,
} from "../src/services/bucket-policy";
import { PURGE_TIMEOUT_MS } from "../src/services/cloudflare";
import { deleteDatasetCascade } from "../src/services/deletion";
import {
  GATE_CACHE_STALL_MS,
  GATE_PURGE_ATTEMPTS,
  GATE_PURGE_BACKOFF_MS,
  GATE_REPURGE_DELAY_MS,
  WAIT_UNTIL_CEILING_MS,
  publicGateKey,
  purgePublicGate,
} from "../src/services/public-gate";
import type { Bindings, Variables } from "../src/types/bindings";
import { DrainingCache } from "./helpers/cache";
import { freshDb, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";
import { seedUser } from "./helpers/publication-review";

const ADMIN_KEY = "gate-paths-admin-key-0123456789abcdef0123456789abcdef";
const PUBLIC_ID = "nm000741";
const PRIVATE_ID = "nm000742";
const FIXTURE = "nm099999";

// biome-ignore lint/suspicious/noExplicitAny: a response body is read field by field
type Json = Record<string, any>;

let db: Database;
let cache: DrainingCache;
let originalCaches: unknown;
let github: ReturnType<typeof Bun.serve>;
let cloudflare: ReturnType<typeof Bun.serve>;
let s3: ReturnType<typeof Bun.serve>;
/** When true, an `*.amazonaws.com` request goes to the S3 stand-in instead of being refused. */
let s3Reachable = false;
/** Set: the bucket's policy document, read and written. Null: the bucket has none, and a write is dropped. */
let s3Policy: string | null = null;
let policyWrites = 0;
/** What a listing answers under a prefix: an HTTP status, or the keys there. */
let s3List: (prefix: string) => number | string[] = () => [];
const purgeBodies: Array<{ files?: string[]; tags?: string[] }> = [];
const tagPurges: Array<{ tags: string[]; rowPresent: boolean }> = [];
let purgeStatus = 200;
let tagPurgeStatus: number | null = null;
/** Run when the GitHub stand-in takes a repository delete: a write that lands mid-deletion. */
let onRepoDelete: (() => void) | null = null;
/** False: the stand-in accepts a purge (200, success) and leaves the cache as it was. */
let purgeApplies = true;
/** Set: the stand-in answers every purge 200 with exactly this body, and removes nothing. */
let purgeRawBody: string | null = null;
const realFetch = globalThis.fetch;
const refused: string[] = [];

beforeAll(() => {
  github = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === "DELETE" && /^\/repos\/nemarDatasets\/[^/]+$/.test(path)) {
        onRepoDelete?.();
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST" && path === "/orgs/nemarDatasets/repos") {
        return Response.json(
          { name: FIXTURE, full_name: `nemarDatasets/${FIXTURE}`, private: true },
          { status: 201 },
        );
      }
      if (req.method === "PUT" && /\/collaborators\//.test(path)) {
        return new Response(null, { status: 204 });
      }
      return new Response("not stood in", { status: 404 });
    },
  });
  cloudflare = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as { files?: string[]; tags?: string[] };
      purgeBodies.push(body);
      if (body.tags) {
        const id = body.tags[0]?.slice("nemar-dq-".length);
        const row = db.query("SELECT 1 FROM datasets WHERE dataset_id = ?").get(id ?? "");
        tagPurges.push({ tags: body.tags, rowPresent: row !== null });
      }
      const status = body.tags ? (tagPurgeStatus ?? purgeStatus) : purgeStatus;
      if (purgeRawBody !== null) {
        return new Response(purgeRawBody, { headers: { "Content-Type": "application/json" } });
      }
      if (status === 200 && purgeApplies) {
        for (const url of body.files ?? []) cache.store.delete(url);
      }
      return Response.json({ success: status === 200 }, { status });
    },
  });
  // Just enough of S3 for a deletion: a listing (`s3List`), a bulk delete that refuses every key, as
  // a locked object is refused, and the bucket policy (`s3Policy`).
  s3 = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const xml = { headers: { "Content-Type": "application/xml" } };
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const listed = s3List(url.searchParams.get("prefix") ?? "");
        if (typeof listed === "number") {
          return new Response("<Error><Code>AccessDenied</Code></Error>", { status: listed });
        }
        const contents = listed.map(
          (key) => `<Contents><Key>${key}</Key><Size>1</Size></Contents>`,
        );
        return new Response(
          `<ListBucketResult>${contents.join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`,
          xml,
        );
      }
      if (req.method === "POST" && url.searchParams.has("delete")) {
        const keys = [...(await req.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
        const errors = keys.map(
          (key) =>
            `<Error><Key>${key}</Key><Code>AccessDenied</Code><Message>locked</Message></Error>`,
        );
        return new Response(`<DeleteResult>${errors.join("")}</DeleteResult>`, xml);
      }
      if (url.search === "?policy" && req.method === "PUT") {
        policyWrites += 1;
        const written = await req.text();
        if (s3Policy !== null) s3Policy = written;
        return new Response(null, { status: 204 });
      }
      if (url.search === "?policy" && req.method === "GET" && s3Policy !== null) {
        return new Response(s3Policy, { headers: { "Content-Type": "application/json" } });
      }
      return new Response("<Error><Code>NoSuchBucketPolicy</Code></Error>", { status: 404 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://127.0.0.1:${github.port}`;
  (globalThis as { NEMAR_CLOUDFLARE_API_URL?: string }).NEMAR_CLOUDFLARE_API_URL =
    `http://127.0.0.1:${cloudflare.port}`;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
    if (s3Reachable && url.hostname.endsWith(".amazonaws.com")) {
      const req = input instanceof Request ? input : new Request(input, init);
      return realFetch(
        new Request(new URL(url.pathname + url.search, `http://127.0.0.1:${s3.port}`), req),
      );
    }
    refused.push(url.hostname);
    return Promise.reject(new Error(`this test file does not reach ${url.hostname}`));
  }) as typeof fetch;
  originalCaches = (globalThis as { caches?: unknown }).caches;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  (globalThis as { NEMAR_CLOUDFLARE_API_URL?: string }).NEMAR_CLOUDFLARE_API_URL = undefined;
  github.stop(true);
  cloudflare.stop(true);
  s3.stop(true);
});

beforeEach(async () => {
  db = freshDb();
  const adminId = await seedUser(db, "gatepathsadmin", "admin", ADMIN_KEY);
  db.run("UPDATE users SET github_username = 'gatepathsadmin' WHERE id = ?", [adminId]);
  for (const [id, visibility] of [
    [PUBLIC_ID, "public"],
    [PRIVATE_ID, "private"],
  ]) {
    db.run(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox, github_repo)
       VALUES (?, ?, ?, 'active', ?, 0, ?)`,
      [id, id, adminId, visibility, `nemarDatasets/${id}`],
    );
  }
  cache = new DrainingCache();
  (globalThis as { caches?: unknown }).caches = { default: cache };
  purgeBodies.length = 0;
  tagPurges.length = 0;
  purgeStatus = 200;
  tagPurgeStatus = null;
  purgeApplies = true;
  purgeRawBody = null;
  onRepoDelete = null;
  refused.length = 0;
  s3Reachable = false;
  s3Policy = null;
  policyWrites = 0;
  s3List = () => [];
});

afterEach(() => {
  (globalThis as { caches?: unknown }).caches = originalCaches;
});

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "production",
    DATA_HOSTNAME: "data.nemar.org",
    GITHUB_ADMIN_PAT: "ghp_gate_paths_test",
    S3_BUCKET: "nemar-gate-paths-test",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATESTONLYNOTREAL",
    AWS_SECRET_ACCESS_KEY: "test-only-secret-not-real",
    CLOUDFLARE_CACHE_PURGE_TOKEN: "test-purge-token",
    CLOUDFLARE_ZONE_ID: "zone123",
  } as Bindings;
}

/** A warm entry, as a public dataset's first data-plane request leaves one. */
async function warm(id: string): Promise<string> {
  const key = publicGateKey(env(), id);
  await cache.put(
    new Request(key),
    new Response(
      JSON.stringify({ dataset_id: id, visibility: "public", storage_location: "public" }),
      {
        headers: { "Cache-Control": "public, max-age=604800" },
      },
    ),
  );
  return key;
}

const gatePurges = () => purgeBodies.filter((b) => b.files);

describe("the cascade delete purges the gate", () => {
  test("a public row: purged by URL after the delete, and deleted", async () => {
    const key = await warm(PUBLIC_ID);
    const result = await deleteDatasetCascade(realD1(db), env(), PUBLIC_ID, { skipS3: true });
    expect(result.steps.d1.success).toBe(true);
    expect(result.steps.gatePurge).toEqual({ status: "purged", attempts: 1 });
    expect(result.deleted).toBe(true);
    expect(gatePurges()).toEqual([{ files: [key] }]);
    expect(cache.store.has(key)).toBe(false);
  });

  test("a failed purge reports deleted: false with the retry in a warning", async () => {
    await warm(PUBLIC_ID);
    purgeStatus = 500;
    let result: Awaited<ReturnType<typeof deleteDatasetCascade>> | undefined;
    await logged(async () => {
      result = await deleteDatasetCascade(realD1(db), env(), PUBLIC_ID, { skipS3: true });
    });
    expect(result?.steps.d1.success).toBe(true);
    expect(result?.steps.gatePurge).toMatchObject({
      status: "failed",
      attempts: GATE_PURGE_ATTEMPTS,
    });
    expect(result?.deleted).toBe(false);
    expect(result?.warnings.some((w) => w.includes(`purge-gate ${PUBLIC_ID}`))).toBe(true);
  });

  test("a retried delete of a row already gone purges again, and only then reports deleted (MUTATION: skip the purge for an absent row)", async () => {
    // The import rollback's retry (review of #3035): the first attempt deleted the row and lost
    // the purge; the second finds no row. It must not record `not-public` and report done.
    const key = await warm(PUBLIC_ID);
    purgeStatus = 500;
    await logged(async () => {
      const first = await deleteDatasetCascade(realD1(db), env(), PUBLIC_ID, { skipS3: true });
      expect(first.deleted).toBe(false);
    });
    expect(db.query("SELECT 1 FROM datasets WHERE dataset_id = ?").get(PUBLIC_ID)).toBeNull();
    // This data center's copy went with the local delete; the others keep theirs until a purge by
    // URL lands, which is what the retry is for. Put it back as one of them would still hold it.
    expect(cache.store.has(key)).toBe(false);
    await warm(PUBLIC_ID);

    purgeStatus = 200;
    purgeBodies.length = 0;
    const retry = await deleteDatasetCascade(realD1(db), env(), PUBLIC_ID, { skipS3: true });
    expect(retry.steps.gatePurge).toEqual({ status: "purged", attempts: 1 });
    expect(retry.deleted).toBe(true);
    expect(gatePurges()).toEqual([{ files: [key] }]);
    expect(cache.store.has(key)).toBe(false);
  });

  test("a row made public after the read is purged: the decision is the deleted row's (MUTATION: decide from the read)", async () => {
    // The cascade reads the row (private), then deletes the repository; the dataset is made public
    // in between, and a data-plane request stores its public answer, before the D1 batch runs.
    const key = await warm(PRIVATE_ID);
    onRepoDelete = () => {
      db.run("UPDATE datasets SET visibility = 'public' WHERE dataset_id = ?", [PRIVATE_ID]);
    };
    const result = await deleteDatasetCascade(realD1(db), env(), PRIVATE_ID, { skipS3: true });
    expect(result.steps.d1.success).toBe(true);
    expect(result.steps.gatePurge).toEqual({ status: "purged", attempts: 1 });
    expect(result.deleted).toBe(true);
    expect(gatePurges()).toEqual([{ files: [key] }]);
    expect(cache.store.has(key)).toBe(false);
  });

  test("a row deleted while private is not purged", async () => {
    const result = await deleteDatasetCascade(realD1(db), env(), PRIVATE_ID, { skipS3: true });
    expect(result.steps.gatePurge).toEqual({ status: "skipped", reason: "not-public" });
    expect(result.deleted).toBe(true);
    expect(gatePurges()).toEqual([]);
  });
});

describe("the cascade delete purges the derivative host's cache tag (MUTATION: drop the tag purge)", () => {
  test("a public row: the tag is purged after the batch", async () => {
    const result = await deleteDatasetCascade(realD1(db), env(), PUBLIC_ID, { skipS3: true });
    expect(tagPurges).toEqual([{ tags: [`nemar-dq-${PUBLIC_ID}`], rowPresent: false }]);
    expect(result.deleted).toBe(true);
  });

  test("a private row: no tag purge is sent", async () => {
    await deleteDatasetCascade(realD1(db), env(), PRIVATE_ID, { skipS3: true });
    expect(tagPurges).toEqual([]);
  });

  test("a row made public mid-delete: its tag is purged", async () => {
    onRepoDelete = () => {
      db.run("UPDATE datasets SET visibility = 'public' WHERE dataset_id = ?", [PRIVATE_ID]);
    };
    await deleteDatasetCascade(realD1(db), env(), PRIVATE_ID, { skipS3: true });
    expect(tagPurges).toEqual([{ tags: [`nemar-dq-${PRIVATE_ID}`], rowPresent: false }]);
  });

  test("a retry of an absent row: its tag is purged again", async () => {
    purgeStatus = 500;
    await logged(async () => {
      const first = await deleteDatasetCascade(realD1(db), env(), PUBLIC_ID, { skipS3: true });
      expect(first.deleted).toBe(false);
    });
    expect(db.query("SELECT 1 FROM datasets WHERE dataset_id = ?").get(PUBLIC_ID)).toBeNull();

    tagPurges.length = 0;
    purgeStatus = 200;
    const retry = await deleteDatasetCascade(realD1(db), env(), PUBLIC_ID, { skipS3: true });
    expect(tagPurges).toEqual([{ tags: [`nemar-dq-${PUBLIC_ID}`], rowPresent: false }]);
    expect(retry.deleted).toBe(true);
  });

  test("a refused tag purge is logged without changing the deletion result", async () => {
    tagPurgeStatus = 500;
    const lines = await logged(async () => {
      const result = await deleteDatasetCascade(realD1(db), env(), PUBLIC_ID, { skipS3: true });
      expect(result.steps.gatePurge).toEqual({ status: "purged", attempts: 1 });
      expect(result.deleted).toBe(true);
      expect(result.warnings.some((line) => /nemar-dq|quality/.test(line))).toBe(false);
    });
    expect(lines).toContain(`[quality] cache_purge_failed dataset=${PUBLIC_ID} cause=delete`);
  });
});

describe("the admin delete route answers 200 only when the purge landed", () => {
  const OWNER_KEY = "gate-paths-owner-key-0123456789abcdef0123456789abcdef";
  const del = async (id: string): Promise<{ status: number; body: Json }> => {
    const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    app.route("/admin", adminRoutes);
    const res = await app.request(
      `/admin/datasets/${id}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${OWNER_KEY}`,
          "Content-Type": "application/json",
          "X-CLI-Version": "99.0.0",
        },
        body: JSON.stringify({ force: true }),
      },
      env(),
    );
    return { status: res.status, body: (await res.json()) as Json };
  };

  beforeEach(async () => {
    // A public dataset is deleted only by the owner, with force.
    await seedUser(db, "gatepathsowner", "owner", OWNER_KEY);
    s3Reachable = true;
  });

  test("a public dataset deleted and its key purged: 200 (MUTATION: always answer 207)", async () => {
    const key = await warm(PUBLIC_ID);
    const r = await del(PUBLIC_ID);
    expect(r.status).toBe(200);
    expect(r.body.deleted).toBe(true);
    expect(r.body.steps.gatePurge).toEqual({ status: "purged", attempts: 1 });
    expect(gatePurges()).toEqual([{ files: [key] }]);
    expect(tagPurges).toEqual([{ tags: [`nemar-dq-${PUBLIC_ID}`], rowPresent: false }]);
    expect(refused).toEqual([]);
  });

  test("the same delete with the purge refused: 207, not deleted, the retry named (MUTATION: always answer 200)", async () => {
    await warm(PUBLIC_ID);
    purgeStatus = 500;
    let r = { status: 0, body: {} as Json };
    await logged(async () => {
      r = await del(PUBLIC_ID);
    });
    expect(r.status).toBe(207);
    expect(r.body.deleted).toBe(false);
    expect(r.body.steps.d1.success).toBe(true);
    expect(r.body.steps.gatePurge).toMatchObject({ status: "failed" });
    expect(r.body.warnings.some((w: string) => w.includes(`purge-gate ${PUBLIC_ID}`))).toBe(true);
    expect(refused).toEqual([]);
  });
});

describe("a private dataset's carve-out outlives a deletion that left objects", () => {
  const BUCKET = "nemar-gate-paths-test";
  const remove = async () => {
    let result: Awaited<ReturnType<typeof deleteDatasetCascade>> | undefined;
    await logged(async () => {
      result = await deleteDatasetCascade(realD1(db), env(), PRIVATE_ID);
    });
    if (!result) throw new Error("the deletion returned nothing");
    return result;
  };
  const stillPrivate = () =>
    isDatasetPrivate(JSON.parse(s3Policy ?? "null") as BucketPolicy, BUCKET, PRIVATE_ID);

  beforeEach(() => {
    s3Reachable = true;
    s3Policy = JSON.stringify(buildPublicAccessPolicy(BUCKET, [PRIVATE_ID]));
  });

  test("everything deleted: the carve-out is dropped", async () => {
    expect(stillPrivate()).toBe(true);
    const result = await remove();
    expect(result.steps.s3.failed).toEqual([]);
    expect(policyWrites).toBe(1);
    expect(stillPrivate()).toBe(false);
  });

  test.each<[string, (prefix: string) => number | string[]]>([
    ["its prefix cannot be listed", (prefix) => (prefix === `${PRIVATE_ID}/` ? 403 : [])],
    [
      "an object's delete is refused",
      (prefix) => (prefix === `${PRIVATE_ID}/` ? [`${PRIVATE_ID}/objects/SHA256E-s1--aa.edf`] : []),
    ],
  ])(
    "%s: it is kept, and the warning says so (MUTATION: drop it whatever failed)",
    async (_name, list) => {
      s3List = list;
      const result = await remove();
      expect(result.deleted).toBe(false);
      expect(result.steps.s3.failed).toHaveLength(1);
      expect(policyWrites).toBe(0);
      expect(stillPrivate()).toBe(true);
      expect(result.warnings.join(" ")).toContain(
        "carve-out kept: some S3 objects were not deleted",
      );
    },
  );
});

describe("the E2E fixture reset purges the gate", () => {
  beforeEach(() => {
    s3Reachable = true;
  });

  const reset = async (): Promise<{ status: number; body: Json }> => {
    const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    app.route("/admin", adminRoutes);
    const res = await app.request(
      `/admin/datasets/${FIXTURE}/reset`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_KEY}`, "X-CLI-Version": "99.0.0" },
      },
      env(),
    );
    return { status: res.status, body: (await res.json()) as Json };
  };

  test("a published fixture is reset private and its gate key purged: 200", async () => {
    const key = await warm(FIXTURE);
    let r = { status: 0, body: {} as Json };
    await logged(async () => {
      r = await reset();
    });
    expect(r.status).toBe(200);
    expect(r.body.steps.gate_purge).toEqual({ status: "purged", attempts: 1 });
    expect(gatePurges()).toEqual([{ files: [key] }]);
    expect(r.body.steps.s3_failed).toBe(0);
    expect(refused).toEqual([]);
  });

  test.each<[string, () => void]>([
    [
      "a prefix that cannot be listed",
      () => {
        s3List = (prefix) => (prefix === `${FIXTURE}/` ? 403 : []);
      },
    ],
    [
      "an S3 that cannot be reached",
      () => {
        s3Reachable = false;
      },
    ],
  ])("%s makes it a 207 partial reset (MUTATION: ignore s3_failed)", async (_name, breakS3) => {
    breakS3();
    let r = { status: 0, body: {} as Json };
    await logged(async () => {
      r = await reset();
    });
    expect(r.status).toBe(207);
    expect(r.body.success).toBe(false);
    expect(r.body.steps.s3_failed).toBeGreaterThan(0);
  });

  test("a failed purge makes it a 207 partial reset", async () => {
    await warm(FIXTURE);
    purgeStatus = 500;
    let r = { status: 0, body: {} as Json };
    await logged(async () => {
      r = await reset();
    });
    expect(r.status).toBe(207);
    expect(r.body.message).toBe(`Dataset ${FIXTURE} partially reset`);
    expect(r.body.steps.github_recreated).toBe(true);
    expect(r.body.steps.d1_cleaned).toBe(true);
    expect(r.body.steps.gate_purge).toMatchObject({ status: "failed" });
  });
});

describe("a 2xx purge counts only with success: true", () => {
  test.each([
    ["200 with success: false", JSON.stringify({ success: false, errors: [{ code: 1 }] })],
    ["200 with a body that is not JSON", "<html>gateway</html>"],
    ["200 with no success field", JSON.stringify({ result: { id: "x" } })],
  ])("%s is a failed purge, every attempt (MUTATION: count any 2xx)", async (_name, body) => {
    const key = await warm(PUBLIC_ID);
    purgeRawBody = body;
    let outcome: Awaited<ReturnType<typeof purgePublicGate>> | undefined;
    await logged(async () => {
      outcome = await purgePublicGate(env(), PUBLIC_ID, "operator", { record: false });
    });
    expect(outcome).toMatchObject({ status: "failed", attempts: GATE_PURGE_ATTEMPTS, key });
    expect(gatePurges()).toHaveLength(GATE_PURGE_ATTEMPTS);
  });

  test("200 with success: true is a purge", async () => {
    await warm(PUBLIC_ID);
    purgeRawBody = JSON.stringify({ success: true, result: { id: "x" } });
    const outcome = await purgePublicGate(env(), PUBLIC_ID, "operator", { record: false });
    expect(outcome).toEqual({ status: "purged", attempts: 1 });
  });
});

describe("the local delete is a belt, never the purge (ADR 0173)", () => {
  test("a purge Cloudflare accepts without reaching the entry still leaves this data center without it (MUTATION: drop the local delete)", async () => {
    const key = await warm(PUBLIC_ID);
    purgeApplies = false;
    const outcome = await purgePublicGate(env(), PUBLIC_ID, "operator", { record: false });
    expect(outcome).toEqual({ status: "purged", attempts: 1 });
    expect(gatePurges()).toEqual([{ files: [key] }]);
    expect(cache.store.has(key)).toBe(false);
  });

  test("a refused purge is reported failed although the local delete removed the entry", async () => {
    const key = await warm(PUBLIC_ID);
    purgeStatus = 500;
    let outcome: Awaited<ReturnType<typeof purgePublicGate>> | undefined;
    await logged(async () => {
      outcome = await purgePublicGate(env(), PUBLIC_ID, "operator", { record: false });
    });
    expect(cache.store.has(key)).toBe(false);
    expect(outcome).toMatchObject({ status: "failed", attempts: GATE_PURGE_ATTEMPTS, key });
  });

  test("a local delete that throws is logged, and the purge by URL still decides the outcome", async () => {
    class RefusingDelete extends DrainingCache {
      override async delete(): Promise<boolean> {
        throw new Error("this data center refused the delete");
      }
    }
    const refusing = new RefusingDelete();
    (globalThis as { caches?: unknown }).caches = { default: refusing };
    cache = refusing;
    const key = await warm(PUBLIC_ID);
    let outcome: Awaited<ReturnType<typeof purgePublicGate>> | undefined;
    const lines = await logged(async () => {
      outcome = await purgePublicGate(env(), PUBLIC_ID, "operator", { record: false });
    });
    expect(outcome).toEqual({ status: "purged", attempts: 1 });
    expect(
      lines.some((l) => l === `[gate] local_delete_failed dataset=${PUBLIC_ID} cause=operator`),
    ).toBe(true);
    // The purge by URL (the stand-in) is what removed it here.
    expect(cache.store.has(key)).toBe(false);
  });
});

describe("the delayed second purge fits inside waitUntil (review of #3035)", () => {
  test("delay + the local delete's stall + every attempt's timeout + the backoff ends before the ~30 s ceiling", () => {
    // The backoff doubles between attempts: 250 ms, 500 ms, ... (attempts - 1 waits).
    let backoff = 0;
    for (let attempt = 1; attempt < GATE_PURGE_ATTEMPTS; attempt++) {
      backoff += GATE_PURGE_BACKOFF_MS * 2 ** (attempt - 1);
    }
    // The local delete runs once before the second purge and may stall up to GATE_CACHE_STALL_MS.
    const worst =
      GATE_REPURGE_DELAY_MS +
      GATE_CACHE_STALL_MS +
      GATE_PURGE_ATTEMPTS * PURGE_TIMEOUT_MS +
      backoff;
    expect(worst).toBe(26_750);
    expect(worst).toBeLessThan(WAIT_UNTIL_CEILING_MS);
    expect(WAIT_UNTIL_CEILING_MS).toBe(30_000);
  });
});
