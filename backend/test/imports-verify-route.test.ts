/**
 * Real POST /admin/imports/:id/verify route tests (issue #969, stamping #980).
 *
 * Covers admin gating, missing import jobs, and an S3 refusal that leaves an
 * existing job unchanged. The shared post-verify stamp is covered in
 * stamp-dataset-integrity.test.ts.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { adminRoutes } from "../src/routes/admin";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const ADMIN_KEY = "verify-admin-key-0123456789abcdef0123456789abcdef";

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

async function seedAdmin(): Promise<void> {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES ('verifyadmin', 'verifyadmin@example.org', 'x', 'approved', 'admin', 1)`,
  );
  const u = db.query<{ id: number }, []>("SELECT id FROM users WHERE username='verifyadmin'").get();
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

test("a signed manifest refusal answers 503 without stamping the import", async () => {
  const id = "on000778";
  const path = `/${id}/version/v1.0.0.json`;
  db.run(
    "INSERT INTO datasets (dataset_id, name, owner_user_id, status) VALUES (?, ?, 1, 'active')",
    [id, id],
  );
  db.run(
    "INSERT INTO dataset_versions (dataset_id, version, doi) VALUES (?, '1.0.0', '10.82901/import-refusal')",
    [id],
  );
  db.run(
    "INSERT INTO import_jobs (dataset_id, source, source_id, status) VALUES (?, 'openneuro', 'ds000778', 'complete')",
    [id],
  );

  const s3 = startS3ManifestStandin();
  try {
    s3.setFixedStatus(path, 403, "GET");
    const res = await post(`/admin/imports/${id}/verify`, {
      S3_ENDPOINT_URL: s3.url,
      S3_BUCKET: "imports-verify-fixture",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "test-access-key",
      AWS_SECRET_ACCESS_KEY: "test-secret-key",
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ error: "Service Unavailable" });
    expect(s3.log.map((r) => [r.method, r.path, r.signed, r.status])).toEqual([
      ["GET", path, false, 403],
      ["GET", path, true, 403],
    ]);
    expect(
      db.query("SELECT status, integrity_checked_at FROM import_jobs WHERE dataset_id = ?").get(id),
    ).toEqual({ status: "complete", integrity_checked_at: null });
  } finally {
    s3.stop();
  }
});

describe("POST /admin/imports/:id/verify (real route, no import job -> zero S3 calls)", () => {
  test("404 when no import_jobs row exists for the dataset", async () => {
    const res = await post("/admin/imports/on999999/verify");
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toContain("No import job");
  });

  test("404 when the import job has no dataset row: the job is left alone, the attempt audited", async () => {
    const id = "on000779";
    db.run(
      "INSERT INTO import_jobs (dataset_id, source, source_id, status) VALUES (?, 'openneuro', 'ds000779', 'rolled_back')",
      [id],
    );
    const res = await post(`/admin/imports/${id}/verify`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: `The import job for ${id} has no dataset row, so there is nothing to verify. Import the dataset again to create it.`,
    });
    expect(
      db.query("SELECT status, integrity_checked_at FROM import_jobs WHERE dataset_id = ?").get(id),
    ).toEqual({ status: "rolled_back", integrity_checked_at: null });
    expect(
      db.query("SELECT user_id, action, details FROM audit_log WHERE resource_id = ?").all(id),
    ).toEqual([
      {
        user_id: (
          db.query("SELECT id FROM users WHERE username = 'verifyadmin'").get() as { id: number }
        ).id,
        action: "import_verify_forced",
        details: '{"outcome":"no_dataset_row"}',
      },
    ]);
  });

  test("non-admin cannot force a verify", async () => {
    db.run(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified)
       VALUES ('verifyuser', 'verifyuser@example.org', 'x', 'approved', 'member', 1)`,
    );
    const u = db
      .query<{ id: number }, []>("SELECT id FROM users WHERE username='verifyuser'")
      .get();
    const userKey = "verify-user-key-0123456789abcdef0123456789abcdef";
    await db
      .query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)")
      .run(u?.id ?? 0, await hashApiKey(userKey), userKey.slice(0, 8));
    const res = await app.request(
      "/admin/imports/on999999/verify",
      { method: "POST", headers: { Authorization: `Bearer ${userKey}` } },
      env(),
    );
    expect(res.status).toBe(403);
  });
});
