/**
 * A revocation that stopped half way is finished by revoking again (#2929; hard rule "Revocation
 * cascades, always").
 *
 * The fault: the revoke commits `revoked` in one batch, and the work after it (the dataset grants
 * and upload permissions, the GitHub removals, the email, the audit row) ran as separate steps.
 * When the dataset-grant batch failed, the route answered 500 on an account that was already
 * revoked, and every later revoke was refused with 409, so the grants, the permissions and the
 * GitHub access stayed, with no record of what was left.
 *
 * Real engine: every migration on bun:sqlite behind realD1, real Hono dispatch through the real
 * middleware with a real hashed token, the stateful GitHub stand-in on 127.0.0.1 reached through
 * `NEMAR_GITHUB_API_URL`, and the recording EMAIL binding that takes the real email send.
 * The failure is a real one: a trigger makes the database refuse the delete of the account's upload
 * permissions, which aborts the whole dataset-grant batch, as a D1 error would.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { adminRoutes } from "../src/routes/admin";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { CAPTURE_EMAIL, type SentMail, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";
import { nextTestDatasetId } from "./helpers/fixture-ids";
import {
  type CollaboratorStandIn,
  startCollaboratorStandIn,
} from "./helpers/github-collaborators-standin";

const PAT = "fx2929-standin-token";
const OWNER_KEY = "fx2929-owner-key-0123456789abcdef0123456789abcdef";
const ADMIN_KEY = "fx2929-admin-key-0123456789abcdef0123456789abcdef";
const TARGET_EMAIL = "fx2929-target@nemar.test";
/** Every login ends in a hyphen, which GitHub issues to nobody. */
const TARGET_LOGIN = "fx2929-target-";
const TARGET_GITHUB_ID = 902_929;
const REVOKED_SUBJECT = "NEMAR account access revoked";

let github: CollaboratorStandIn;
let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let ownerId: number;
let targetId: number;
const original = { error: console.error, warn: console.warn, log: console.log };

beforeAll(() => {
  github = startCollaboratorStandIn(PAT);
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = github.url;
  console.error = () => {};
  console.warn = () => {};
  console.log = () => {};
});

afterAll(() => {
  Object.assign(console, original);
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  github.stop();
});

function addUser(username: string, email: string, login: string, role: string): number {
  db.query(
    `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified, service_access, sandbox_completed)
     VALUES (?, ?, 'x', ?, 'approved', ?, 1, 1, 1)`,
  ).run(username, email, login, role);
  const row = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?")
    .get(username);
  if (!row) throw new Error(`seed: ${username} insert failed`);
  return row.id;
}

let repos: string[] = [];

/**
 * A dataset the platform owner holds, on which the target is a collaborator with an upload
 * permission: GitHub shows the target as a collaborator (`accepted`) or with an open invitation
 * (`pending`), and NEMAR recorded the same.
 */
function addGrant(state: "accepted" | "pending"): void {
  const dataset = nextTestDatasetId();
  const invitationId = state === "pending" ? github.addInvitation(dataset, TARGET_LOGIN) : null;
  if (state === "accepted") github.addCollaborator(dataset, TARGET_LOGIN);
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
     VALUES (?, 'Revoke Finish Fixture', ?, ?, 0, 'private', 'active')`,
  ).run(dataset, ownerId, `nemarDatasets/${dataset}`);
  db.query(
    `INSERT INTO dataset_collaborators
       (dataset_id, user_id, granted_by, access_type, github_state, github_user_id, github_login, github_invitation_id)
     SELECT id, ?, ?, 'invited', ?, ?, ?, ? FROM datasets WHERE dataset_id = ?`,
  ).run(targetId, ownerId, state, TARGET_GITHUB_ID, TARGET_LOGIN, invitationId, dataset);
  db.query(
    "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by) VALUES (?, ?, 'read_write', ?)",
  ).run(targetId, dataset, ownerId);
  repos.push(dataset);
}

const count = (sql: string): number =>
  db.query<{ n: number }, [number]>(sql).get(targetId)?.n ?? -1;
const grantRows = () => count("SELECT COUNT(*) AS n FROM dataset_collaborators WHERE user_id = ?");
const s3Rows = () => count("SELECT COUNT(*) AS n FROM user_s3_permissions WHERE user_id = ?");
const openOwed = () =>
  count("SELECT COUNT(*) AS n FROM github_removals_owed WHERE user_id = ? AND done_at IS NULL");
const status = () =>
  db.query<{ status: string }, [number]>("SELECT status FROM users WHERE id = ?").get(targetId)
    ?.status;

/** Every user_revoke* audit row about the target, oldest first. */
function audits(): Array<{ action: string; details: Record<string, unknown> }> {
  return db
    .query<{ action: string; details: string }, []>(
      "SELECT action, details FROM audit_log WHERE action LIKE 'user_revoke%' AND resource_id = 'fx2929-target' ORDER BY id",
    )
    .all()
    .map((r) => ({ action: r.action, details: JSON.parse(r.details) as Record<string, unknown> }));
}

/** What GitHub still holds for the target on each of its repositories. */
function githubHolds(): Array<{ collaborator: number; invitations: number }> {
  return repos.map((repo) => ({
    collaborator: github.collaborators(repo).filter((c) => c.id === TARGET_GITHUB_ID).length,
    invitations: github.invitations(repo).filter((i) => i.invitee.id === TARGET_GITHUB_ID).length,
  }));
}

const STILL_ON_GITHUB = [
  { collaborator: 1, invitations: 0 },
  { collaborator: 0, invitations: 1 },
];
const NOTHING_ON_GITHUB = [
  { collaborator: 0, invitations: 0 },
  { collaborator: 0, invitations: 0 },
];

function env(d1: D1Database = realD1(db)): Bindings {
  return {
    DB: d1,
    ENVIRONMENT: "test",
    GITHUB_ADMIN_PAT: PAT,
    EMAIL: CAPTURE_EMAIL,
    // One exact address: the revoked account's, so its revocation email passes the delivery fence.
    DEV_EMAIL_ALLOWLIST: TARGET_EMAIL,
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
  } as Bindings;
}

async function post(
  path: string,
  key: string,
  d1?: D1Database,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(
    path,
    { method: "POST", headers: { Authorization: `Bearer ${key}` } },
    env(d1),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const revoke = (d1?: D1Database) => post("/admin/revoke/fx2929-target", OWNER_KEY, d1);

const revocationEmails = (calls: SentMail[]) =>
  sendsTo(calls, TARGET_EMAIL).filter((s) => s.subject.includes(REVOKED_SUBJECT));

/** The database refuses to delete the target's upload permissions, which aborts the whole batch. */
function refuseGrantRemoval(): () => void {
  db.run(
    `CREATE TRIGGER fx2929_refuse BEFORE DELETE ON user_s3_permissions
       WHEN OLD.user_id = ${targetId}
     BEGIN SELECT RAISE(ABORT, 'test: the permission delete is refused'); END`,
  );
  return () => db.run("DROP TRIGGER fx2929_refuse");
}

beforeEach(async () => {
  github.reset();
  github.addUser(TARGET_LOGIN, TARGET_GITHUB_ID);
  db = freshDb();
  repos = [];
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  ownerId = addUser("fx2929-owner", "fx2929-owner@nemar.test", "fx2929-owner-", "owner");
  // A second owner, so a revoke is never refused as "the last owner".
  addUser("fx2929-owner-two", "fx2929-owner-two@nemar.test", "fx2929-owner-two-", "owner");
  targetId = addUser("fx2929-target", TARGET_EMAIL, TARGET_LOGIN, "member");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    ownerId,
    await hashApiKey(OWNER_KEY),
    OWNER_KEY.slice(0, 8),
  );
  const adminId = addUser("fx2929-admin", "fx2929-admin@nemar.test", "fx2929-admin-", "admin");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    adminId,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
  addGrant("accepted");
  addGrant("pending");
});

describe("the dataset-grant batch fails after the revocation committed", () => {
  test("the first revoke answers 500 naming what is left; revoking again finishes it, with one email and one user_revoked row", async () => {
    await withMailCapture(async (calls) => {
      const allow = refuseGrantRemoval();

      const first = await revoke();

      // The account IS revoked, the answer says so and names what is left.
      expect(first.status).toBe(500);
      expect(status()).toBe("revoked");
      expect(first.body).toMatchObject({
        user: { status: "revoked" },
        already_revoked: false,
        left: { dataset_collaborators: 2, s3_permissions: 2, github_removals_owed: 0 },
        email_sent: true,
      });
      expect(String(first.body.error)).toContain("Revoke fx2929-target again");
      // Nothing after the failed batch was done: the rows stand, GitHub was not asked.
      expect([grantRows(), s3Rows(), openOwed()]).toEqual([2, 2, 0]);
      expect(githubHolds()).toEqual(STILL_ON_GITHUB);
      expect(github.writes()).toEqual([]);
      // The revocation itself is recorded once, with what is left, and the person is told once.
      expect(audits()).toEqual([
        {
          action: "user_revoked",
          details: expect.objectContaining({
            dataset_access_removed: false,
            dataset_access_left: {
              dataset_collaborators: 2,
              s3_permissions: 2,
              github_removals_owed: 0,
            },
          }),
        },
      ]);
      expect(revocationEmails(calls)).toHaveLength(1);

      // The database takes the delete again; the admin revokes again.
      allow();
      const second = await revoke();

      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({
        already_revoked: true,
        user: { status: "revoked" },
        remained: { dataset_collaborators: 2, s3_permissions: 2, github_removals_owed: 0 },
        removed: { dataset_collaborators: 2, s3_permissions: 2 },
        repos_removed: 2,
        email_sent: false,
      });
      expect(second.body.owed).toBeUndefined();
      expect([grantRows(), s3Rows(), openOwed()]).toEqual([0, 0, 0]);
      expect(githubHolds()).toEqual(NOTHING_ON_GITHUB);
      expect(revocationEmails(calls)).toHaveLength(1);
      expect(audits().map((a) => a.action)).toEqual(["user_revoked", "user_revoke_finished"]);
      expect(audits()[1]?.details).toMatchObject({
        remained: { dataset_collaborators: 2, s3_permissions: 2, github_removals_owed: 0 },
        removed: { dataset_collaborators: 2, s3_permissions: 2 },
        repos_removed: 2,
      });
      expect(JSON.stringify(audits())).not.toContain(TARGET_LOGIN);

      // A third revoke finds nothing left, and still sends nothing and records no second revocation.
      const third = await revoke();
      expect(third.status).toBe(200);
      expect(third.body).toMatchObject({
        already_revoked: true,
        remained: { dataset_collaborators: 0, s3_permissions: 0, github_removals_owed: 0 },
        removed: { dataset_collaborators: 0, s3_permissions: 0 },
      });
      expect(String(third.body.message)).toContain("nothing of the revocation was left");
      expect(revocationEmails(calls)).toHaveLength(1);
      expect(audits().filter((a) => a.action === "user_revoked")).toHaveLength(1);
    });
  });

  test("a repeat whose batch fails too answers 500 with what is left, sends nothing and records nothing", async () => {
    await withMailCapture(async (calls) => {
      const allow = refuseGrantRemoval();
      expect((await revoke()).status).toBe(500);
      expect(revocationEmails(calls)).toHaveLength(1);

      const again = await revoke();

      expect(again.status).toBe(500);
      expect(again.body).toMatchObject({
        already_revoked: true,
        left: { dataset_collaborators: 2, s3_permissions: 2, github_removals_owed: 0 },
        email_sent: false,
      });
      expect(revocationEmails(calls)).toHaveLength(1);
      expect(audits().map((a) => a.action)).toEqual(["user_revoked", "user_revoke_finished"]);
      expect(audits()[1]?.details).toMatchObject({ removed: null });

      allow();
      expect((await revoke()).status).toBe(200);
      expect([grantRows(), s3Rows(), openOwed()]).toEqual([0, 0, 0]);
      expect(githubHolds()).toEqual(NOTHING_ON_GITHUB);
      expect(revocationEmails(calls)).toHaveLength(1);
    });
  });
});

describe("GitHub fails during the revoke", () => {
  test("the removals stay owed, and revoking again does them instead of answering 409", async () => {
    await withMailCapture(async (calls) => {
      github.failEverything = 500;

      const first = await revoke();

      expect(first.status).toBe(200);
      expect([grantRows(), s3Rows(), openOwed()]).toEqual([0, 0, 2]);
      expect(githubHolds()).toEqual(STILL_ON_GITHUB);

      github.failEverything = undefined;
      const second = await revoke();

      expect(second.status).toBe(200);
      expect(second.body).toMatchObject({
        already_revoked: true,
        remained: { dataset_collaborators: 0, s3_permissions: 0, github_removals_owed: 2 },
        repos_removed: 2,
      });
      expect(openOwed()).toBe(0);
      expect(githubHolds()).toEqual(NOTHING_ON_GITHUB);
      expect(revocationEmails(calls)).toHaveLength(1);
      expect(audits().filter((a) => a.action === "user_revoked")).toHaveLength(1);
    });
  });
});

describe("what a repeat says", () => {
  test("GitHub still down: the answer names how many removals are still owed, not 'finished'", async () => {
    github.failEverything = 500;
    await withMailCapture(async (calls) => {
      expect((await revoke()).status).toBe(200);
      expect(revocationEmails(calls)).toHaveLength(1);
    });

    const repeat = await revoke();

    expect(repeat.status).toBe(200);
    expect(repeat.body.owed).toHaveLength(2);
    expect(String(repeat.body.message)).toContain("and 2 GitHub removals are still owed");
    expect(String(repeat.body.message)).not.toContain("finished");
  });

  test("nothing recorded, but GitHub work done for a repository the account owns: not 'nothing was left'", async () => {
    // The target owns a dataset; the first revoke removes its collaborator entry and closes the record.
    const owned = nextTestDatasetId();
    db.query(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
       VALUES (?, 'Owned Fixture', ?, ?, 0, 'private', 'active')`,
    ).run(owned, targetId, `nemarDatasets/${owned}`);
    github.addCollaborator(owned, TARGET_LOGIN, "maintain");
    await withMailCapture(async (calls) => {
      expect((await revoke()).status).toBe(200);
      expect(revocationEmails(calls)).toHaveLength(1);
    });
    expect(openOwed()).toBe(0);

    const repeat = await revoke();

    expect(repeat.body).toMatchObject({
      remained: { dataset_collaborators: 0, s3_permissions: 0, github_removals_owed: 0 },
      repos_removed: 1,
    });
    expect(String(repeat.body.message)).toContain("has been finished");
    expect(String(repeat.body.message)).not.toContain("nothing");
  });
});

describe("two revokes that both read the account as approved", () => {
  test("only the one whose status write committed sends the email and writes user_revoked", async () => {
    await withMailCapture(async (calls) => {
      // The other revoke commits between this request's read of the account and its batch.
      let landed = false;
      const racing = interceptingD1(
        realD1(db),
        () => {},
        (statements) => {
          if (landed || !statements.some((s) => s.sql.includes("SET status = 'revoked'"))) return;
          landed = true;
          db.query(
            "UPDATE users SET status = 'revoked', revoked_at = '2026-01-01 00:00:00' WHERE id = ?",
          ).run(targetId);
        },
      );

      const res = await revoke(racing);

      expect(landed).toBe(true);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ already_revoked: true, email_sent: false });
      // The status write changed nothing: the other request's revocation stands as it wrote it.
      expect(
        db
          .query<{ revoked_at: string }, [number]>("SELECT revoked_at FROM users WHERE id = ?")
          .get(targetId)?.revoked_at,
      ).toBe("2026-01-01 00:00:00");
      // The rest of the revocation is still done by this request.
      expect([grantRows(), s3Rows(), openOwed()]).toEqual([0, 0, 0]);
      expect(githubHolds()).toEqual(NOTHING_ON_GITHUB);
      expect(revocationEmails(calls)).toHaveLength(0);
      expect(audits().map((a) => a.action)).toEqual(["user_revoke_finished"]);
    });
  });
});

describe("the request that committed is cut off after its commit", () => {
  test("a repeat records the revocation and sends the one email the first request never sent", async () => {
    await withMailCapture(async (calls) => {
      // The first request commits the revocation and then never gets further: its dataset-grant
      // batch never answers, as when the client hangs up and the Worker is cancelled.
      let reachedGrants: () => void = () => {};
      const cutOff = new Promise<void>((resolve) => {
        reachedGrants = resolve;
      });
      const hanging = interceptingD1(
        realD1(db),
        () => {},
        (statements) => {
          if (!statements.some((s) => s.sql.includes("DELETE FROM user_s3_permissions"))) return;
          reachedGrants();
          return new Promise<void>(() => {});
        },
      );
      void revoke(hanging);
      await cutOff;
      expect(status()).toBe("revoked");
      expect(audits()).toEqual([]);
      expect(revocationEmails(calls)).toHaveLength(0);

      const repeat = await revoke();

      expect(repeat.status).toBe(200);
      expect(repeat.body).toMatchObject({
        already_revoked: true,
        remained: { dataset_collaborators: 2, s3_permissions: 2, github_removals_owed: 0 },
        removed: { dataset_collaborators: 2, s3_permissions: 2 },
        revocation_recorded_late: true,
        email_sent: true,
      });
      expect(String(repeat.body.message)).toContain("the revocation email was sent");
      expect([grantRows(), s3Rows(), openOwed()]).toEqual([0, 0, 0]);
      expect(githubHolds()).toEqual(NOTHING_ON_GITHUB);
      expect(revocationEmails(calls)).toHaveLength(1);
      expect(audits().map((a) => a.action)).toEqual(["user_revoked", "user_revoke_finished"]);
      expect(audits()[0]?.details).toMatchObject({
        recorded_late: true,
        dataset_access_removed: true,
        repos_removed: 2,
      });
      expect(audits()[1]?.details).toMatchObject({
        revocation_recorded_late: true,
        email_sent: true,
      });

      // Recorded once: the next repeat neither records it nor sends anything.
      const again = await revoke();
      expect(again.body).toMatchObject({ revocation_recorded_late: false, email_sent: false });
      expect(revocationEmails(calls)).toHaveLength(1);
      expect(audits().filter((a) => a.action === "user_revoked")).toHaveLength(1);
    });
  });
});

/** `user_revoked` rows about the target under either key it has had (username, numeric id). */
function userRevokedRows(): Array<Record<string, unknown>> {
  return db
    .query<{ details: string }, [string]>(
      "SELECT details FROM audit_log WHERE action = 'user_revoked' AND resource_id IN ('fx2929-target', ?) ORDER BY id",
    )
    .all(String(targetId))
    .map((r) => JSON.parse(r.details) as Record<string, unknown>);
}

/** Start a revoke whose dataset-grant batch never answers, and wait until it committed. */
async function revokeCutOff(): Promise<void> {
  let reachedGrants: () => void = () => {};
  const cutOff = new Promise<void>((resolve) => {
    reachedGrants = resolve;
  });
  const hanging = interceptingD1(
    realD1(db),
    () => {},
    (statements) => {
      if (!statements.some((s) => s.sql.includes("DELETE FROM user_s3_permissions"))) return;
      reachedGrants();
      return new Promise<void>(() => {});
    },
  );
  void revoke(hanging);
  await cutOff;
}

describe("the revocation email is sent once", () => {
  test("a username given after the revoke does not make the record look missing", async () => {
    await withMailCapture(async (calls) => {
      // Revoked while it had no username: its row is keyed on the numeric id.
      db.query("UPDATE users SET username = NULL WHERE id = ?").run(targetId);
      expect((await post(`/admin/revoke/by-id/${targetId}`, OWNER_KEY)).status).toBe(200);
      expect(revocationEmails(calls)).toHaveLength(1);
      // Then it is given one (as backfill-usernames does for revoked accounts too).
      db.query("UPDATE users SET username = 'fx2929-target' WHERE id = ?").run(targetId);

      const repeat = await revoke();

      expect(repeat.status).toBe(200);
      expect(repeat.body).toMatchObject({ revocation_recorded_late: false, email_sent: false });
      expect(revocationEmails(calls)).toHaveLength(1);
      expect(userRevokedRows()).toHaveLength(1);
    });
  });

  test("the record of an earlier revocation does not stand for a later one", async () => {
    await withMailCapture(async (calls) => {
      expect((await revoke()).status).toBe(200);
      expect(revocationEmails(calls)).toHaveLength(1);
      // Time passes; the account is approved again, then revoked again and cut off after the commit.
      db.run(
        "UPDATE audit_log SET timestamp = '2026-01-01 00:00:00' WHERE action = 'user_revoked'",
      );
      db.query("UPDATE users SET status = 'approved', service_access = 1 WHERE id = ?").run(
        targetId,
      );
      await revokeCutOff();
      expect(status()).toBe("revoked");
      expect(revocationEmails(calls)).toHaveLength(1);

      const repeat = await revoke();

      expect(repeat.body).toMatchObject({ revocation_recorded_late: true, email_sent: true });
      expect(revocationEmails(calls)).toHaveLength(2);
      expect(userRevokedRows().map((d) => d.recorded_late ?? false)).toEqual([false, true]);
    });
  });

  test("a repeat that lands between the commit and the email: one email in all", async () => {
    await withMailCapture(async (calls) => {
      // The repeat runs, through the real route, just before the committing request's claim.
      let landed: { status: number; body: Record<string, unknown> } | null = null;
      const racing = interceptingD1(realD1(db), async (sql) => {
        if (landed !== null || !sql.includes("WHERE NOT EXISTS")) return;
        landed = { status: 0, body: {} };
        landed = await revoke();
      });

      const first = await revoke(racing);

      expect(landed).toMatchObject({
        status: 200,
        body: { revocation_recorded_late: true, email_sent: true },
      });
      expect(first.status).toBe(200);
      expect(first.body.email_sent).toBe(false);
      expect(revocationEmails(calls)).toHaveLength(1);
      expect(userRevokedRows()).toEqual([expect.objectContaining({ recorded_late: true })]);
      // The committing request keeps its own facts in a finished row.
      expect(
        audits()
          .filter((a) => a.action === "user_revoke_finished")
          .map((a) => a.details.committed_here),
      ).toEqual([false, true]);
    });
  });
});

describe("who may finish a revocation", () => {
  test("an admin repeating the revoke of a revoked owner is refused and changes nothing", async () => {
    db.query("UPDATE users SET role = 'owner', status = 'revoked' WHERE id = ?").run(targetId);

    const res = await post("/admin/revoke/fx2929-target", ADMIN_KEY);

    expect(res.status).toBe(403);
    expect([grantRows(), s3Rows(), openOwed()]).toEqual([2, 2, 0]);
    expect(githubHolds()).toEqual(STILL_ON_GITHUB);
    expect(github.requests).toEqual([]);
    expect(audits()).toEqual([]);
  });

  test("the system sentinel is no account: 404, and no audit row about it", async () => {
    // It is there, and `revoked` by construction (migration 0029): the repeat path would take it.
    expect(
      db
        .query<{ username: string; status: string }, []>(
          "SELECT username, status FROM users WHERE id = -1 AND deleted_at IS NULL",
        )
        .get(),
    ).toEqual({ username: "nemar-system", status: "revoked" });

    const res = await post("/admin/revoke/nemar-system", OWNER_KEY);

    expect(res.status).toBe(404);
    expect(
      db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM audit_log WHERE resource_id IN ('nemar-system', '-1')",
        )
        .get()?.n,
    ).toBe(0);
  });
});
