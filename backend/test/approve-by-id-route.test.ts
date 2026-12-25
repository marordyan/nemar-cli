/**
 * Real route tests for POST /admin/approve/by-id/:id and the widened
 * eligibility gate on POST /admin/approve/:username (#1012).
 *
 * Web/ORCID signups have username = NULL (migration 0026), so the
 * username-keyed approve route can never address them. #1012 also let a
 * `pending` ORCID-verified web row be approved on the reasoning that ORCID
 * was its identity proof; ADR 0040 phase 2 narrowed that — approval now
 * requires a verified EMAIL from every signup source, because ORCID proves
 * the person and the code proves the inbox, and approval sits above the tier
 * that needs both. These tests pin that:
 *   - a web row that has verified its email is approvable by id,
 *   - a revoked web row that has verified its email is re-approvable by id,
 *   - a web row with an UNVERIFIED email is refused, ORCID or not,
 *   - a pending web row WITHOUT ORCID verification is refused,
 *   - a pending CLI row (unverified email) is still refused, by id too,
 *   - the username route's verified/revoked behavior is unchanged,
 *   - approval writes approved_at and a user_approved audit row keyed on
 *     the stable numeric id when there is no username.
 *
 * Real engine throughout: bun:sqlite behind realD1 (every migration
 * applied), real Hono dispatch through authMiddleware + adminMiddleware
 * with a real hashed token. the EMAIL binding is absent, so the routes take
 * the email-unconfigured path (email_sent: false) without any network.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { adminRoutes } from "../src/routes/admin";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const ADMIN_KEY = "approve-admin-key-0123456789abcdef0123456789abcdef";

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

async function seedAdmin(): Promise<void> {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES ('approveadmin', 'approveadmin@example.org', 'x', 'approved', 'admin', 1)`,
  );
  const u = db
    .query<{ id: number }, []>("SELECT id FROM users WHERE username='approveadmin'")
    .get();
  if (!u) throw new Error("seed: admin insert failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
}

interface WebUserSeed {
  status?: string;
  orcidVerified?: 0 | 1;
  /** ADR 0040: an `approved` row 409s only when it already holds the grant. */
  serviceAccess?: 0 | 1;
  /** ADR 0040 phase 2: approval requires this, whatever the signup source. */
  emailVerified?: 0 | 1;
}

/** Web/ORCID-style row: username NULL, signup_source 'web'. */
function seedWebUser(
  email: string,
  { status = "pending", orcidVerified = 1, serviceAccess = 0, emailVerified = 0 }: WebUserSeed = {},
) {
  db.run(
    `INSERT INTO users (email, status, signup_source, email_verified, orcid, orcid_verified, service_access)
     VALUES (?, ?, 'web', ?, ?, ?, ?)`,
    [
      email,
      status,
      emailVerified,
      orcidVerified ? "0000-0002-1825-0097" : null,
      orcidVerified,
      serviceAccess,
    ],
  );
  const row = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get(email);
  if (!row) throw new Error(`seed failed for ${email}`);
  return row;
}

/** CLI-style row: username set, signup_source 'cli'. */
function seedCliUser(username: string, status: string, emailVerified: 0 | 1) {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, signup_source, email_verified)
     VALUES (?, ?, 'x', ?, 'cli', ?)`,
    [username, `${username}@example.org`, status, emailVerified],
  );
  const row = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?")
    .get(username);
  if (!row) throw new Error(`seed failed for ${username}`);
  return row;
}

function env(): Bindings {
  return { DB: realD1(db), ENVIRONMENT: "development" } as Bindings;
}

function post(path: string, key = ADMIN_KEY): Promise<Response> {
  return app.request(path, { method: "POST", headers: { Authorization: `Bearer ${key}` } }, env());
}

function userRow(id: number) {
  return db
    .query<{ status: string; approved_at: string | null; service_access: number }, [number]>(
      "SELECT status, approved_at, service_access FROM users WHERE id = ?",
    )
    .get(id);
}

beforeEach(async () => {
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  await seedAdmin();
});

describe("POST /admin/approve/by-id/:id (#1012)", () => {
  test("approves a web signup that has verified its email (username NULL)", async () => {
    // A web row that has verified its email is `verified`, not `pending` --
    // both roads out of `pending` set the status with the flag. Seeded that
    // way so the fixture is a state the product can actually produce.
    const { id } = seedWebUser("orcid-pending@example.org", {
      status: "verified",
      emailVerified: 1,
    });
    const res = await post(`/admin/approve/by-id/${id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user).toEqual({
      id,
      username: null,
      email: "orcid-pending@example.org",
      status: "approved",
      // Approval grants upload access in the same write (ADR 0040, #1251).
      service_access: true,
    });
    expect(body.email_sent).toBe(false); // no EMAIL binding in tests

    const row = userRow(id);
    expect(row?.status).toBe("approved");
    expect(row?.approved_at).not.toBeNull();
  });

  test("audit row is keyed on the stable numeric id when username is NULL", async () => {
    const { id } = seedWebUser("orcid-audit@example.org", {
      status: "verified",
      emailVerified: 1,
    });
    await post(`/admin/approve/by-id/${id}`);
    const audit = db
      .query<{ resource_id: string; details: string }, [string]>(
        "SELECT resource_id, details FROM audit_log WHERE action = 'user_approved' AND resource_id = ?",
      )
      .get(String(id));
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit?.details ?? "{}").approved_by).toBe("approveadmin");
  });

  test("re-approves a revoked web account that had verified its email", async () => {
    const { id } = seedWebUser("orcid-revoked@example.org", {
      status: "revoked",
      emailVerified: 1,
    });
    const res = await post(`/admin/approve/by-id/${id}`);
    expect(res.status).toBe(200);
    expect(userRow(id)?.status).toBe("approved");
  });

  test("refuses a web signup whose email is unverified, ORCID or not (ADR 0040)", async () => {
    // The #1012 shape this narrows: ORCID-verified, admin willing, inbox
    // never confirmed. Approval must not be the step that skips it.
    const { id } = seedWebUser("orcid-unverified@example.org");
    const res = await post(`/admin/approve/by-id/${id}`);
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("verify their email");
    expect(userRow(id)?.status).toBe("pending");
    expect(userRow(id)?.service_access).toBe(0);
  });

  test("refuses a pending web signup without ORCID verification", async () => {
    // Email verified, ORCID not: the second condition still bites, so the
    // email check has not swallowed the ORCID one.
    const { id } = seedWebUser("web-no-orcid@example.org", {
      orcidVerified: 0,
      emailVerified: 1,
    });
    const res = await post(`/admin/approve/by-id/${id}`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toContain("not ORCID-verified");
    expect(userRow(id)?.status).toBe("pending");
    // A refused approval must not have granted upload access on the way out.
    // The grant write sits after this check today; asserting it here is what
    // stops a refactor from hoisting it above the eligibility gate (ADR 0040).
    expect(userRow(id)?.service_access).toBe(0);
  });

  test("refuses a pending CLI signup (email still unverified), even by id", async () => {
    const { id } = seedCliUser("cliuser1", "pending", 0);
    const res = await post(`/admin/approve/by-id/${id}`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toContain("verify their email");
    expect(userRow(id)?.status).toBe("pending");
    expect(userRow(id)?.service_access).toBe(0);
  });

  test("approves a verified CLI signup by id (id path is not web-only)", async () => {
    const { id } = seedCliUser("cliuser2", "verified", 1);
    const res = await post(`/admin/approve/by-id/${id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user.username).toBe("cliuser2");
    expect(userRow(id)?.status).toBe("approved");
  });

  test("409 on an account that is approved AND already holds upload access", async () => {
    const { id } = seedWebUser("orcid-approved@example.org", {
      status: "approved",
      serviceAccess: 1,
      emailVerified: 1,
    });
    const res = await post(`/admin/approve/by-id/${id}`);
    expect(res.status).toBe(409);
  });

  test("404 on an unknown id, 400 on a non-numeric id", async () => {
    expect((await post("/admin/approve/by-id/99999")).status).toBe(404);
    expect((await post("/admin/approve/by-id/nope")).status).toBe(400);
    expect((await post("/admin/approve/by-id/-1")).status).toBe(400);
  });

  test("the eligibility 400 leaves the grant alone on the username route too", async () => {
    const { id } = seedCliUser("cliuser5", "pending", 0);
    expect((await post("/admin/approve/cliuser5")).status).toBe(400);
    expect(userRow(id)?.service_access).toBe(0);
  });

  test("non-admin token is refused", async () => {
    const { id: memberId } = seedCliUser("plainmember", "approved", 1);
    const memberKey = "approve-member-key-0123456789abcdef0123456789abcdef";
    db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
      memberId,
      await hashApiKey(memberKey),
      memberKey.slice(0, 8),
    );
    const { id } = seedWebUser("orcid-notyours@example.org", {
      status: "verified",
      emailVerified: 1,
    });
    const res = await post(`/admin/approve/by-id/${id}`, memberKey);
    expect(res.status).toBe(403);
    // Unchanged by the refused call: still the tier it was seeded at, and
    // still holding no grant.
    expect(userRow(id)?.status).toBe("verified");
    expect(userRow(id)?.service_access).toBe(0);
  });
});

describe("POST /admin/approve/:username after #1012", () => {
  test("verified CLI user is still approvable by username (regression)", async () => {
    const { id } = seedCliUser("cliuser3", "verified", 1);
    const res = await post("/admin/approve/cliuser3");
    expect(res.status).toBe(200);
    expect(userRow(id)?.status).toBe("approved");
  });

  test("pending CLI user is still refused by username (regression)", async () => {
    seedCliUser("cliuser4", "pending", 0);
    const res = await post("/admin/approve/cliuser4");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toContain("verify their email");
  });
});
