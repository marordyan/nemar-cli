/**
 * The 403 body a user actually receives when they lack upload access
 * (ADR 0040, #1251), read off the real route rather than the constant.
 *
 * The message has been wrong twice. It first said "Request upload access from
 * your account settings", pointing at a settings feature that has never existed
 * (website ADR 0010's phase 2 was never built, #1249) -- so the one place the
 * product ever explains the gate sent people to a page with nothing on it.
 * Phase 1 replaced that with the support page plus a promise that a request
 * flow was coming; phase 3 (ADR 0042) built it, so the message now names the
 * two places a person can actually ask. This pins the current text at the
 * boundary, and pins that `error` did NOT change: the CLI matches on it.
 *
 * Entry point is POST /datasets/:id/upload-urls, whose service gate is the one
 * a collaborator or owner hits when pushing bytes. Real engine: bun:sqlite
 * behind realD1 with every migration applied, real Hono dispatch through
 * authMiddleware, real hashed tokens. The 403 returns before generateDatasetUploadUrls,
 * so no S3 call is made (no-mocks policy).
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { datasetRoutes } from "../src/routes/datasets";
import { hashApiKey } from "../src/services/token";
import { SERVICE_ACCESS_ERROR } from "../src/services/upload-gate";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const OWNER_KEY = "gatemsg-owner-key-0123456789abcdef0123456789abcdef";
const DATASET_ID = "nm000281";

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

/** A member (not admin -- admins skip the gate) with S3 permission on the
 *  dataset but no upload grant: exactly the person the message is written for. */
async function seedOwnerWithoutUploadAccess(serviceAccess: 0 | 1): Promise<void> {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        service_access, sandbox_completed)
     VALUES ('gateuser', 'gateuser@example.org', 'x', 'approved', 'member', 1, ?, 1)`,
  ).run(serviceAccess);
  const u = db.query<{ id: number }, []>("SELECT id FROM users WHERE username='gateuser'").get();
  if (!u) throw new Error("seed: user insert failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(OWNER_KEY),
    OWNER_KEY.slice(0, 8),
  );
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
     VALUES (?, 'Gate Message Fixture', ?, ?, 0, 'private', 'active')`,
  ).run(DATASET_ID, u.id, `nemarDatasets/${DATASET_ID}`);
  db.query("INSERT INTO user_s3_permissions (user_id, s3_prefix) VALUES (?, ?)").run(
    u.id,
    DATASET_ID,
  );
}

function requestUploadUrls(): Promise<Response> {
  return app.request(
    `/datasets/${DATASET_ID}/upload-urls`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${OWNER_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ files: ["dataset_description.json"] }),
    },
    { DB: realD1(db), ENVIRONMENT: "test" } as Bindings,
  );
}

beforeEach(() => {
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/datasets", datasetRoutes);
});

describe("the upload gate's 403 body", () => {
  test("names the two places a request can actually be made", async () => {
    await seedOwnerWithoutUploadAccess(0);

    const res = await requestUploadUrls();
    expect(res.status).toBe(403);
    const body = await res.json();

    expect(body.message).toBe(
      "Request upload access from Settings on nemar.org or run `nemar auth request-upload-access`; an admin reviews it once.",
    );
    // Both dead pointers this replaced, asserted negatively so a well-meaning
    // reinstatement of either has to argue with a test rather than slip
    // through: the settings page that never existed (#1249), and phase 1's
    // "coming soon", which stopped being true when ADR 0042 shipped the flow.
    expect(body.message).not.toContain("account settings");
    expect(body.message).not.toContain("coming");
    // The command it names has to be the real one.
    expect(body.message).toContain("nemar auth request-upload-access");
  });

  test("the machine-readable `error` is unchanged (the CLI matches on it)", async () => {
    await seedOwnerWithoutUploadAccess(0);

    const body = await (await requestUploadUrls()).json();
    expect(body.error).toBe("Service access required");
    // The route must send the shared constant verbatim, not its own copy.
    expect(body).toEqual({ ...SERVICE_ACCESS_ERROR });
  });

  test("a user who holds upload access is not stopped by this gate", async () => {
    await seedOwnerWithoutUploadAccess(1);

    // No S3 credentials in the test env, so the request cannot reach a 200: the
    // next step, reading the bucket policy for this private dataset's entry,
    // cannot be done, and the route logs that and refuses with its own code.
    // That it got there shows that the gate is behind us.
    const res = await requestUploadUrls();
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toContain(SERVICE_ACCESS_ERROR.error);
    expect(JSON.parse(text).code).toBe("dataset_storage_not_private");
  });
});
