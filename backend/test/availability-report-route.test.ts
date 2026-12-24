/**
 * Real POST /admin/datasets/:id/availability-report route tests (epic #999
 * Phase 1, #1000).
 *
 * Covers admin gating, unknown datasets, and S3 refusals on either manifest
 * read during a dry run. The write path is covered against loopback GitHub and
 * S3 servers in availability-report-never-creates-main.test.ts.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { adminRoutes } from "../src/routes/admin";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const ADMIN_KEY = "avail-admin-key-0123456789abcdef0123456789abcdef";

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

async function seedAdmin(): Promise<void> {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES ('availadmin', 'availadmin@example.org', 'x', 'approved', 'admin', 1)`,
  );
  const u = db.query<{ id: number }, []>("SELECT id FROM users WHERE username='availadmin'").get();
  if (!u) throw new Error("seed: admin insert failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
}

function env(): Bindings {
  return { DB: realD1(db), ENVIRONMENT: "development" } as Bindings;
}

function post(path: string, bindings: Partial<Bindings> = {}): Promise<Response> {
  return app.request(
    path,
    { method: "POST", headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
    { ...env(), ...bindings },
  );
}

beforeEach(async () => {
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  await seedAdmin();
});

describe("availability-report manifest reads", () => {
  // The report reads its manifest once (#3300), so a refusal of that one read is the only one.
  test("a signed refusal of the manifest read answers 503", async () => {
    const id = "nm000778";
    const path = `/${id}/version/v1.0.0.json`;
    db.run(
      "INSERT INTO datasets (dataset_id, name, owner_user_id, status) VALUES (?, ?, 1, 'active')",
      [id, id],
    );
    db.run(
      "INSERT INTO dataset_versions (dataset_id, version, doi) VALUES (?, '1.0.0', '10.82901/availability-refusal')",
      [id],
    );

    const s3 = startS3ManifestStandin();
    try {
      s3.put(path, '{"files":{}}');
      s3.put("/", "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
      s3.setFixedStatus(path, 403, "GET", undefined, { after: 0 });
      const res = await post(`/admin/datasets/${id}/availability-report?dry_run=1`, {
        S3_ENDPOINT_URL: s3.url,
        S3_BUCKET: "availability-report-fixture",
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "test-access-key",
        AWS_SECRET_ACCESS_KEY: "test-secret-key",
      });
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("30");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ error: "Service Unavailable" });
      const refusal = [
        [path, false, 403],
        [path, true, 403],
      ];
      expect(s3.log.map((r) => [r.path, r.signed, r.status])).toEqual(refusal);
    } finally {
      s3.stop();
    }
  });
});

describe("POST /admin/datasets/:id/availability-report (real route, unknown dataset -> zero S3 calls)", () => {
  test("?dry_run=1 -> 404 when the dataset does not exist, before any S3 call", async () => {
    const res = await post("/admin/datasets/nm999999/availability-report?dry_run=1");
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toContain("nm999999");
  });

  test("without ?dry_run -> also 404 for an unknown dataset (the not-found check runs before the write branch)", async () => {
    const res = await post("/admin/datasets/nm999999/availability-report");
    expect(res.status).toBe(404);
  });

  test("non-admin cannot generate an availability report", async () => {
    db.run(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified)
       VALUES ('availuser', 'availuser@example.org', 'x', 'approved', 'member', 1)`,
    );
    const u = db.query<{ id: number }, []>("SELECT id FROM users WHERE username='availuser'").get();
    const userKey = "avail-user-key-0123456789abcdef0123456789abcdef";
    await db
      .query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)")
      .run(u?.id ?? 0, await hashApiKey(userKey), userKey.slice(0, 8));
    const res = await app.request(
      "/admin/datasets/nm999999/availability-report?dry_run=1",
      { method: "POST", headers: { Authorization: `Bearer ${userKey}` } },
      env(),
    );
    expect(res.status).toBe(403);
  });
});
