/**
 * `GET /admin/mesh` and `POST /admin/mesh/sync`, driven through the Worker's own entry point
 * (`worker.fetch`) with real API keys, over Miniflare D1 (the implementation `wrangler --local`
 * runs) with every migration applied, and a `Bun.serve` stand-in for NLM's download directory
 * serving the committed desc2026 excerpt. Nothing of NEMAR's is replaced.
 *
 * The route steps with the real clock, so the stand-in serves the fixture at the current UTC
 * year's file name.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import worker from "../src/index";
import { hashApiKey } from "../src/services/token";
import type { Bindings } from "../src/types/bindings";
import { startMiniflareWithD1Template } from "./helpers/miniflare-d1";
import {
  MINIFLARE_START_BUDGET_MS,
  keepMiniflareForFile,
  selectOne,
} from "./helpers/miniflare-lifecycle";
import {
  type NlmMeshDownloadStandin,
  startNlmMeshDownloadStandin,
} from "./helpers/nlm-mesh-download-standin";

const FIXTURE_XML = new Uint8Array(
  readFileSync(join(import.meta.dir, "fixtures/mesh/desc2026-excerpt.xml")),
);
const ADMIN_KEY = "mesh-admin-key-0123456789abcdef0123456789abcdef";
const MEMBER_KEY = "mesh-member-key-0123456789abcdef0123456789abcde";
const API = "https://api.nemar.org";

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let nlm: NlmMeshDownloadStandin;
let db: D1Database;
let counter = 0;
const DB_COUNT = 6;

beforeAll(() => {
  nlm = startNlmMeshDownloadStandin();
});

/**
 * The file's Miniflare with six databases. Each test takes the next one in its `beforeEach`; the start
 * resets the count, because a replacement instance has all six untouched.
 */
const d1Databases = Object.fromEntries(
  Array.from({ length: DB_COUNT }, (_, i) => [`DB${i + 1}`, `admin-mesh-${i + 1}`]),
);
const kept = keepMiniflareForFile({
  start: () => {
    counter = 0;
    return startMiniflareWithD1Template(
      Object.values(d1Databases),
      (d1Persist) =>
        new Miniflare({
          d1Persist,
          modules: true,
          script: "export default { fetch() { return new Response('ok'); } }",
          d1Databases,
        }),
    );
  },
  probe: async ({ mf }) => selectOne(await mf.getD1Database("DB1")),
});

afterAll(() => {
  nlm.stop();
});

async function seedKeyed(username: string, role: "admin" | "member", key: string): Promise<number> {
  const inserted = await db
    .prepare(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access)
       VALUES (?, ?, 'x', 'approved', ?, 1, 1)`,
    )
    .bind(username, `${username}@mesh.test`, role)
    .run();
  const id = Number(inserted.meta.last_row_id);
  await db
    .prepare("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)")
    .bind(id, await hashApiKey(key), key.slice(0, 8))
    .run();
  return id;
}

let adminId: number;

beforeEach(async () => {
  counter += 1;
  if (counter > DB_COUNT) throw new Error("raise DB_COUNT");
  db = (await kept.current.mf.getD1Database(`DB${counter}`)) as unknown as D1Database;
  adminId = await seedKeyed("meshadmin", "admin", ADMIN_KEY);
  await seedKeyed("meshmember", "member", MEMBER_KEY);
  nlm.files.clear();
  nlm.log.length = 0;
  nlm.files.set(new Date().getUTCFullYear(), {
    xml: FIXTURE_XML,
    lastModified: "Wed, 12 Aug 2026 18:33:47 GMT",
    etag: '"1008a44-658ddd3fe86cb"',
  });
}, MINIFLARE_START_BUDGET_MS);

function call(method: "GET" | "POST", path: string, key: string, body?: string): Promise<Response> {
  return worker.fetch(
    new Request(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
      body,
    }),
    {
      DB: db,
      ENVIRONMENT: "development",
      API_BASE_URL: API,
      APP_BASE_URL: "https://nemar.org",
      MESH_DOWNLOAD_BASE_URL: nlm.url,
    } as unknown as Bindings,
    ctx,
  );
}

interface AuditRow {
  user_id: number;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  details: string;
}

async function auditRows(): Promise<AuditRow[]> {
  const r = await db
    .prepare(
      "SELECT user_id, action, resource_type, resource_id, details FROM audit_log WHERE action = 'mesh_sync_step' ORDER BY id",
    )
    .all<AuditRow>();
  return r.results;
}

describe("the MeSH admin routes", () => {
  test("refuse a member with 403, and a member's sync reaches nothing", async () => {
    expect((await call("GET", "/admin/mesh", MEMBER_KEY)).status).toBe(403);
    expect((await call("POST", "/admin/mesh/sync", MEMBER_KEY, "{}")).status).toBe(403);
    expect(nlm.log).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  test("GET /admin/mesh answers the state and its freshness", async () => {
    const res = await call("GET", "/admin/mesh", ADMIN_KEY);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      state: {
        active: null,
        orphanedActive: null,
        loading: null,
        unpurged: [],
        sync: {
          lastCheckAt: null,
          lastCheckOkAt: null,
          lastCheckError: null,
          newestSeen: null,
          refused: null,
          updatedAt: null,
        },
      },
      freshness: { status: "empty", reasons: [] },
    });
  });

  test("POST /admin/mesh/sync runs exactly one step per request and audits each", async () => {
    const first = await call("POST", "/admin/mesh/sync", ADMIN_KEY);
    expect(first.status).toBe(200);
    const r1 = (await first.json()) as {
      step: string;
      generation: number;
      state: { loading: { generation: number; cursor: number } | null };
    };
    expect(r1.step).toBe("load_started");
    expect(r1.state.loading?.cursor).toBe(0);
    // One check: two HEADs and no download.
    expect(nlm.log.map((r) => r.method).sort()).toEqual(["HEAD", "HEAD"]);

    nlm.log.length = 0;
    const second = await call("POST", "/admin/mesh/sync", ADMIN_KEY, '{"force":false}');
    expect(second.status).toBe(200);
    const r2 = (await second.json()) as { step: string; generation: number };
    // The whole excerpt fits one chunk, and 14 descriptors are below the production floors.
    expect(r2.step).toBe("activation_refused");
    expect(r2.generation).toBe(r1.generation);
    expect(nlm.log.map((r) => r.method)).toEqual(["GET"]);

    const rows = await auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      user_id: adminId,
      resource_type: "mesh_release",
      resource_id: String(r1.generation),
    });
    expect(JSON.parse(rows[0].details)).toEqual({
      step: "load_started",
      generation: r1.generation,
      force: false,
    });
    expect(JSON.parse(rows[1].details)).toEqual({
      step: "activation_refused",
      generation: r1.generation,
      force: false,
    });

    nlm.log.length = 0;
    const third = await call("POST", "/admin/mesh/sync", ADMIN_KEY, '{"force":true}');
    expect(((await third.json()) as { step: string }).step).toBe("purged");
    expect(nlm.log).toHaveLength(0);
    const rows3 = await auditRows();
    expect(rows3).toHaveLength(3);
    expect(JSON.parse(rows3[2].details)).toMatchObject({ step: "purged", force: true });
  });

  test("POST /admin/mesh/sync refuses a body other than an optional boolean force, and runs nothing", async () => {
    for (const body of ['{"force":"yes"}', '{"force":true,"year":2027}', "not json", "[]"]) {
      const res = await call("POST", "/admin/mesh/sync", ADMIN_KEY, body);
      expect([body, res.status]).toEqual([body, 400]);
    }
    expect(nlm.log).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });
});
