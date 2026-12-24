/**
 * The operator's re-purge of one dataset's cached public gate answer (ADR 0173):
 * `POST /admin/datasets/:id/purge-gate`, the backend of `nemar admin dataset doctor purge-gate <id>`.
 *
 * Real throughout: the admin router behind its real auth over bun:sqlite with every migration
 * applied, the shared in-memory Cache API double installed where the Worker finds it, and the Worker
 * entry point (`index.ts`) for the error record. The Cloudflare API is a stand-in reached over the
 * wire (`NEMAR_CLOUDFLARE_API_URL`) that does what a purge by URL does: it records the request and,
 * when it answers 200, removes each listed URL from that cache. The error record is the accepted
 * Analytics Engine test binding (an array of written points).
 *
 * MUTATION: answer 200 whatever the outcome (drop the 502 branch); the failure tests fail.
 *
 * CI TIER: unit-pure. A D1 in memory and loopback stand-ins; no process is spawned.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import backend from "../src/index";
import {
  ERROR_POINTS_PER_MINUTE,
  __resetServerErrorCapForTests,
  capKindOf,
  recordFailure,
} from "../src/middleware/server-errors";
import { adminRoutes } from "../src/routes/admin";
import { GATE_PURGE_ATTEMPTS, publicGateKey, purgePublicGate } from "../src/services/public-gate";
import type { Bindings, Variables } from "../src/types/bindings";
import { DrainingCache } from "./helpers/cache";
import { freshDb, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";
import { seedUser } from "./helpers/publication-review";

const ADMIN_KEY = "purge-gate-admin-key-0123456789abcdef0123456789abcdef";
const MEMBER_KEY = "purge-gate-member-key-0123456789abcdef0123456789abcd";
const ID = "nm000731";

// biome-ignore lint/suspicious/noExplicitAny: a response body is read field by field
type Json = Record<string, any>;

let db: Database;
let cache: DrainingCache;
let original: unknown;
let cloudflare: ReturnType<typeof Bun.serve>;
const purgeBodies: unknown[] = [];
let purgeStatus = 200;
let points: AnalyticsEngineDataPoint[] = [];

beforeAll(() => {
  cloudflare = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as { files?: string[] };
      purgeBodies.push(body);
      if (purgeStatus === 200) for (const url of body.files ?? []) cache.store.delete(url);
      return Response.json({ success: purgeStatus === 200 }, { status: purgeStatus });
    },
  });
  (globalThis as { NEMAR_CLOUDFLARE_API_URL?: string }).NEMAR_CLOUDFLARE_API_URL =
    `http://127.0.0.1:${cloudflare.port}`;
  original = (globalThis as { caches?: unknown }).caches;
});

afterAll(() => {
  (globalThis as { NEMAR_CLOUDFLARE_API_URL?: string }).NEMAR_CLOUDFLARE_API_URL = undefined;
  cloudflare.stop(true);
});

beforeEach(async () => {
  db = freshDb();
  await seedUser(db, "gateadmin", "admin", ADMIN_KEY);
  await seedUser(db, "gatemember", "member", MEMBER_KEY);
  cache = new DrainingCache();
  (globalThis as { caches?: unknown }).caches = { default: cache };
  purgeBodies.length = 0;
  purgeStatus = 200;
  points = [];
  __resetServerErrorCapForTests();
});

afterEach(() => {
  (globalThis as { caches?: unknown }).caches = original;
});

function env(over: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    DATA_HOSTNAME: "data.nemar.org",
    CLOUDFLARE_CACHE_PURGE_TOKEN: "test-purge-token",
    CLOUDFLARE_ZONE_ID: "zone123",
    ANALYTICS_ERRORS: {
      writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
        if (point) points.push(point);
      },
    } as AnalyticsEngineDataset,
    ...over,
  } as Bindings;
}

async function purge(
  id: string,
  key = ADMIN_KEY,
  over: Partial<Bindings> = {},
): Promise<{ status: number; reason: string | null; body: Json }> {
  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  const res = await app.request(
    `/admin/datasets/${id}/purge-gate`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "X-CLI-Version": "99.0.0",
      },
      body: "{}",
    },
    env(over),
  );
  return {
    status: res.status,
    reason: res.headers.get("x-nemar-error-reason"),
    body: (await res.json()) as Json,
  };
}

/** A warm entry, as a public dataset's first data-plane request leaves one. */
async function warm(): Promise<string> {
  const key = publicGateKey(env(), ID);
  await cache.put(
    new Request(key),
    new Response(
      JSON.stringify({ dataset_id: ID, visibility: "public", storage_location: "public" }),
      {
        headers: { "Cache-Control": "public, max-age=604800" },
      },
    ),
  );
  return key;
}

describe("POST /admin/datasets/:id/purge-gate", () => {
  test("purges exactly that dataset's gate key, by URL, and answers 200 with the outcome", async () => {
    const key = await warm();
    const r = await purge(ID);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ dataset_id: ID, key, gate_purge: { status: "purged", attempts: 1 } });
    expect(purgeBodies).toEqual([{ files: [key] }]);
    expect(cache.store.has(key)).toBe(false);
    expect(points).toEqual([]);
    const audit = db
      .query<{ action: string; resource_id: string; details: string }, []>(
        "SELECT action, resource_id, details FROM audit_log WHERE action = 'dataset_gate_purged'",
      )
      .all();
    expect(audit).toEqual([
      { action: "dataset_gate_purged", resource_id: ID, details: '{"status":"purged"}' },
    ]);
  });

  test("a refused purge is retried, then answered 502 with the reason, though this data center's copy is gone", async () => {
    const key = await warm();
    purgeStatus = 500;
    let r = { status: 0, reason: null as string | null, body: {} as Json };
    await logged(async () => {
      r = await purge(ID);
    });
    expect(r.status).toBe(502);
    expect(r.reason).toBe("gate-purge-failed");
    expect(r.body.error).toStartWith("Gate purge failed:");
    expect(r.body.gate_purge).toMatchObject({
      status: "failed",
      attempts: GATE_PURGE_ATTEMPTS,
      key,
    });
    expect(purgeBodies).toHaveLength(GATE_PURGE_ATTEMPTS);
    // The local delete reached only this data center; the 502 stands for the others (ADR 0173).
    expect(cache.store.has(key)).toBe(false);
    // The helper does not record it: the 502 is recorded once by the entry point (below).
    expect(points).toEqual([]);
  });

  test("unconfigured where a Cache API exists is a 502, never a quiet skip", async () => {
    let r = { status: 0, reason: null as string | null, body: {} as Json };
    await logged(async () => {
      r = await purge(ID, ADMIN_KEY, { CLOUDFLARE_CACHE_PURGE_TOKEN: undefined });
    });
    expect(r.status).toBe(502);
    expect(r.body.error).toContain("not configured");
    expect(purgeBodies).toEqual([]);
  });

  test("an invalid id is a 400 and nothing is sent", async () => {
    const r = await purge("nm12");
    expect(r.status).toBe(400);
    expect(purgeBodies).toEqual([]);
  });

  test("a member is refused and nothing is sent", async () => {
    const r = await purge(ID, MEMBER_KEY);
    expect(r.status).toBe(403);
    expect(purgeBodies).toEqual([]);
  });
});

describe("through the Worker entry point, a failed purge is recorded exactly once", () => {
  test("one gate-purge-failed point, from the 502", async () => {
    // No Cache API here: the entry point's rate limiter would use it (see server-errors.test.ts).
    (globalThis as { caches?: unknown }).caches = original;
    purgeStatus = 500;
    let res: Response | undefined;
    await logged(async () => {
      res = await backend.fetch(
        new Request(`https://api.nemar.org/admin/datasets/${ID}/purge-gate`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ADMIN_KEY}`,
            "Content-Type": "application/json",
            "X-CLI-Version": "99.0.0",
          },
          body: "{}",
        }),
        env({ ENVIRONMENT: "development" }),
        { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
      );
    });
    expect(res?.status).toBe(502);
    // The internal header never leaves the Worker.
    expect(res?.headers.get("x-nemar-error-reason")).toBeNull();
    expect(points.map((p) => [p.blobs?.[2], p.blobs?.[6], p.doubles?.[0]])).toEqual([
      [`/admin/datasets/${ID}/purge-gate`, "gate-purge-failed", 502],
    ]);
  });
});

describe("gate-purge-failed has a cap of its own (review of #3035)", () => {
  test("a flood of 5xx responses does not crowd out a lost purge's point", async () => {
    expect(capKindOf({ kind: "api", reason: "gate-purge-failed" })).toBe("gate");
    expect(ERROR_POINTS_PER_MINUTE.gate).toBe(5);
    const e = env();
    for (let i = 0; i <= ERROR_POINTS_PER_MINUTE.response; i++) {
      recordFailure(e, {
        kind: "api",
        method: "GET",
        path: "/datasets",
        ray: "",
        colo: "",
        datasetId: "",
        reason: "unclassified",
        status: 500,
      });
    }
    expect(points).toHaveLength(ERROR_POINTS_PER_MINUTE.response);
    purgeStatus = 500;
    await logged(() => purgePublicGate(e, ID, "delete"));
    expect(points).toHaveLength(ERROR_POINTS_PER_MINUTE.response + 1);
    expect(points.at(-1)?.blobs?.[6]).toBe("gate-purge-failed");
  });
});
