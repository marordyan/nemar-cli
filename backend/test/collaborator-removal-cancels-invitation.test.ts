/**
 * Ending a collaborator's access cancels the open invitation behind it (#2196; ADR "A collaborator
 * grant records what GitHub confirmed", whose residual this closes; hard rule "Revocation
 * cascades, always").
 *
 * The fault: the three paths that end a grant (the dataset owner's removal, an admin's revocation
 * of the account, the owner-only deletion of the account) asked GitHub to remove a collaborator
 * and never looked at invitations. A person whose invitation was still open had no collaborator
 * entry to remove, so the invitation outlived the NEMAR-side removal and accepting it gave push on
 * a repository their access to had just ended.
 *
 * Real engine: every migration on bun:sqlite behind realD1, real Hono dispatch through the real
 * middleware with real hashed tokens, and the stateful GitHub stand-in on 127.0.0.1 reached through
 * `NEMAR_GITHUB_API_URL`. Its collaborator DELETE leaves invitations alone, which is the strict
 * reading of what GitHub has not been measured to do. Repositories are fixture dataset ids and
 * every login ends in a hyphen, which GitHub issues to nobody.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { COLLABORATOR_ATTESTATION_VERSION } from "../../shared/contract/collaborators.js";
import {
  GITHUB_REMOVAL_ATTESTATION,
  githubRemovalCloseResponseSchema,
} from "../../shared/contract/github-removals.js";
import worker from "../src/index";
import { adminRoutes } from "../src/routes/admin";
import { datasetRoutes } from "../src/routes/datasets";
import {
  ACCOUNT_REMOVAL_LIMITS,
  OwedRemovalsUnavailableError,
  performOwedGithubRemovals,
} from "../src/services/github-removals-owed";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";
import { nextTestDatasetId } from "./helpers/fixture-ids";
import { startFixtureServer } from "./helpers/fixture-server";
import {
  type CollaboratorStandIn,
  startCollaboratorStandIn,
} from "./helpers/github-collaborators-standin";
import { startOpenNeuroStandin } from "./helpers/openneuro-standin";

const CLI_VERSION = "0.10.70";
const PAT = "c4-standin-token";
const OWNER_KEY = "c4removal-owner-key-0123456789abcdef0123456789";
const TARGET_LOGIN = "c4-target-";
const TARGET_GITHUB_ID = 900_401;
const OTHER_LOGIN = "c4-other-";
const OTHER_GITHUB_ID = 900_402;
/** Whoever registered a login after its first holder renamed away from it. */
const STRANGER_GITHUB_ID = 900_499;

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

function addUser(username: string, githubLogin: string | null, role = "member"): number {
  db.query(
    `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified, service_access, sandbox_completed)
     VALUES (?, ?, 'x', ?, 'approved', ?, 1, 1, 1)`,
  ).run(username, `${username}@nemar.test`, githubLogin, role);
  const row = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?")
    .get(username);
  if (!row) throw new Error(`seed: ${username} insert failed`);
  return row.id;
}

/** A private dataset the platform owner holds; its repository is named after its id. */
function addDataset(): string {
  const dataset = nextTestDatasetId();
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
     VALUES (?, 'Removal Fixture', ?, ?, 0, 'private', 'active')`,
  ).run(dataset, ownerId, `nemarDatasets/${dataset}`);
  return dataset;
}

/**
 * The target's grant on a dataset as NEMAR recorded it. With no stamp its GitHub columns are NULL,
 * as every row from before the migration is (the 322 rows of #2196).
 */
function seedGrant(
  dataset: string,
  stamp: { state?: string; userId?: number; invitationId?: number } = {},
  grantee: number = targetId,
): void {
  db.query(
    `INSERT INTO dataset_collaborators
       (dataset_id, user_id, granted_by, access_type, github_state, github_user_id, github_login, github_invitation_id)
     SELECT id, ?, ?, 'invited', ?, ?, ?, ? FROM datasets WHERE dataset_id = ?`,
  ).run(
    grantee,
    ownerId,
    stamp.state ?? null,
    stamp.userId ?? null,
    stamp.userId ? TARGET_LOGIN : null,
    stamp.invitationId ?? null,
    dataset,
  );
  db.query(
    "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by) VALUES (?, ?, 'read_write', ?)",
  ).run(grantee, dataset, ownerId);
}

const grantRows = () =>
  db
    .query<{ n: number }, [number]>(
      "SELECT COUNT(*) AS n FROM dataset_collaborators WHERE user_id = ?",
    )
    .get(targetId)?.n ?? -1;

const s3Rows = () =>
  db
    .query<{ n: number }, [number]>(
      "SELECT COUNT(*) AS n FROM user_s3_permissions WHERE user_id = ?",
    )
    .get(targetId)?.n ?? -1;

/** What GitHub still holds for the target on a repository: collaborator entries and invitations. */
function githubHolds(repo: string): { collaborator: number; invitations: number } {
  return {
    collaborator: github.collaborators(repo).filter((c) => c.id === TARGET_GITHUB_ID).length,
    invitations: github.invitations(repo).filter((i) => i.invitee.id === TARGET_GITHUB_ID).length,
  };
}

const NOTHING_ON_GITHUB = { collaborator: 0, invitations: 0 };

function env(d1: D1Database = realD1(db)): Bindings {
  return { DB: d1, ENVIRONMENT: "test", GITHUB_ADMIN_PAT: PAT, EMAIL: undefined } as Bindings;
}

/**
 * The environment the owed work runs in: the daily job refuses anywhere but exact production. The
 * stand-in is still the only GitHub there is (`NEMAR_GITHUB_API_URL`).
 */
function prodEnv(d1?: D1Database): Bindings {
  return { ...env(d1), ENVIRONMENT: "production" } as Bindings;
}

function request(
  method: "GET" | "POST" | "DELETE",
  path: string,
  d1?: D1Database,
): Promise<Response> {
  return app.request(
    path,
    {
      method,
      headers: { "X-CLI-Version": CLI_VERSION, Authorization: `Bearer ${OWNER_KEY}` },
    },
    env(d1),
  );
}

interface OwedRow {
  repo: string;
  github_login: string | null;
  github_user_id: number | null;
  github_invitation_id: number | null;
  work: string;
  source: string;
  reason: string | null;
  attempts: number;
  done_at: string | null;
  done_by_kind: string | null;
}

/** Every record of GitHub work the target's removals left, in the order written. */
const owedRows = () =>
  db
    .query<OwedRow, [number]>(
      `SELECT repo, github_login, github_user_id, github_invitation_id, work, source, reason,
              attempts, done_at, done_by_kind
         FROM github_removals_owed WHERE user_id = ? ORDER BY id`,
    )
    .all(targetId);

const openOwed = () => owedRows().filter((r) => r.done_at === null);

const needsPerson = () =>
  db
    .query<{ needs_person_at: string | null }, [number]>(
      "SELECT needs_person_at FROM github_removals_owed WHERE user_id = ? ORDER BY id",
    )
    .all(targetId)
    .map((r) => r.needs_person_at);

const lastAttempts = () =>
  db
    .query<{ last_attempt_at: string | null }, [number]>(
      "SELECT last_attempt_at FROM github_removals_owed WHERE user_id = ? ORDER BY id",
    )
    .all(targetId)
    .map((r) => r.last_attempt_at);

function auditDetails(action: string): Record<string, unknown> {
  const row = db
    .query<{ details: string }, [string]>("SELECT details FROM audit_log WHERE action = ?")
    .get(action);
  return JSON.parse(row?.details ?? "null") as Record<string, unknown>;
}

/**
 * What NEMAR held at the moment GitHub was first asked: the grant rows, the upload permissions and
 * the records of owed work. The removal is right only when the first two are already 0 and the
 * records already exist, so that nothing GitHub does or fails to do can keep access or lose work.
 */
function watchFirstGithubRequest(): { seen: { grants: number; s3: number; owed: number } | null } {
  const watch: { seen: { grants: number; s3: number; owed: number } | null } = { seen: null };
  github.onRequest = () => {
    watch.seen ??= { grants: grantRows(), s3: s3Rows(), owed: openOwed().length };
  };
  return watch;
}

const limits = { ...ACCOUNT_REMOVAL_LIMITS };
afterEach(() => {
  Object.assign(ACCOUNT_REMOVAL_LIMITS, limits);
});

beforeEach(async () => {
  github.reset();
  github.addUser(TARGET_LOGIN, TARGET_GITHUB_ID);
  github.addUser(OTHER_LOGIN, OTHER_GITHUB_ID);
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/datasets", datasetRoutes);
  app.route("/admin", adminRoutes);
  // A platform owner: the dataset owner for the first route, and allowed on both account routes.
  ownerId = addUser("c4-owner", "c4-owner-", "owner");
  // A second owner, so deleting or revoking is never refused as "the last owner".
  addUser("c4-owner-two", "c4-owner-two-", "owner");
  targetId = addUser("c4-target", TARGET_LOGIN);
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    ownerId,
    await hashApiKey(OWNER_KEY),
    OWNER_KEY.slice(0, 8),
  );
});

describe("DELETE /datasets/:id/collaborators/:username", () => {
  test("an open invitation is canceled, and another person's invitation is left alone", async () => {
    const dataset = addDataset();
    const theirs = github.addInvitation(dataset, TARGET_LOGIN);
    const someoneElses = github.addInvitation(dataset, OTHER_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: theirs });

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    expect(grantRows()).toBe(0);
    expect(s3Rows()).toBe(0);
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
    expect(github.invitations(dataset).map((i) => i.id)).toEqual([someoneElses]);
  });

  test("an expired invitation is deleted too", async () => {
    const dataset = addDataset();
    const theirs = github.addInvitation(dataset, TARGET_LOGIN, { expired: true });
    seedGrant(dataset, { state: "expired", userId: TARGET_GITHUB_ID, invitationId: theirs });

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    expect(grantRows()).toBe(0);
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("a row never checked against GitHub: the invitation is found by listing", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });
});

/** One accepted grant, one pending grant with its stored invitation id, one row never checked. */
function seedThreeGrants(): { accepted: string; pending: string; unchecked: string; id: number } {
  const accepted = addDataset();
  github.addCollaborator(accepted, TARGET_LOGIN);
  seedGrant(accepted, { state: "accepted", userId: TARGET_GITHUB_ID });

  const pending = addDataset();
  const id = github.addInvitation(pending, TARGET_LOGIN);
  github.addInvitation(pending, OTHER_LOGIN);
  seedGrant(pending, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });

  const unchecked = addDataset();
  github.addInvitation(unchecked, TARGET_LOGIN);
  seedGrant(unchecked);
  return { accepted, pending, unchecked, id };
}

function expectNothingLeft(repos: { accepted: string; pending: string; unchecked: string }): void {
  expect(githubHolds(repos.accepted)).toEqual(NOTHING_ON_GITHUB);
  expect(githubHolds(repos.pending)).toEqual(NOTHING_ON_GITHUB);
  expect(githubHolds(repos.unchecked)).toEqual(NOTHING_ON_GITHUB);
  // The other person's invitation on the same repository is not the account's to end.
  expect(github.invitations(repos.pending).map((i) => i.invitee.login)).toEqual([OTHER_LOGIN]);
}

describe("POST /admin/revoke/:username", () => {
  test("an accepted grant, a pending one and a never-checked one all end on GitHub", async () => {
    const repos = seedThreeGrants();

    const res = await request("POST", "/admin/revoke/c4-target");

    expect(res.status).toBe(200);
    expect(
      db.query<{ status: string }, [number]>("SELECT status FROM users WHERE id = ?").get(targetId)
        ?.status,
    ).toBe("revoked");
    expect(grantRows()).toBe(0);
    expect(s3Rows()).toBe(0);
    expectNothingLeft(repos);
    // The pending grant's invitation goes by its stored id, with no list read of that repository.
    const onPending = github.requests.filter((r) => r.path.includes(`/${repos.pending}/`));
    expect(onPending.map((r) => `${r.method} ${r.path}`)).toContain(
      `DELETE /repos/nemarDatasets/${repos.pending}/invitations/${repos.id}`,
    );
    expect(onPending.filter((r) => r.method === "GET")).toEqual([]);
  });
});

describe("DELETE /admin/users/by-id/:id", () => {
  test("an accepted grant, a pending one and a never-checked one all end on GitHub", async () => {
    const repos = seedThreeGrants();

    const res = await request("DELETE", `/admin/users/by-id/${targetId}`);

    expect(res.status).toBe(200);
    expect(
      db
        .query<{ deleted_at: string | null }, [number]>("SELECT deleted_at FROM users WHERE id = ?")
        .get(targetId)?.deleted_at,
    ).not.toBeNull();
    expect(grantRows()).toBe(0);
    expect(s3Rows()).toBe(0);
    expectNothingLeft(repos);
  });
});

describe("the order: NEMAR-side removal and the record first, GitHub after", () => {
  test("the dataset owner's removal", async () => {
    const dataset = addDataset();
    const id = github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });
    const watch = watchFirstGithubRequest();

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    expect(watch.seen).toEqual({ grants: 0, s3: 0, owed: 1 });
    // Done, and the login is not kept past the work.
    expect(owedRows()).toEqual([
      expect.objectContaining({
        repo: dataset,
        source: "owner_removal",
        work: "resolve",
        done_by_kind: "request",
        // Closed: no GitHub identifier is kept past the work.
        github_login: null,
        github_user_id: null,
        github_invitation_id: null,
        reason: null,
      }),
    ]);
    expect(auditDetails("dataset_collaborator_removed")).toMatchObject({ github: "ended" });
  });

  test("an admin's revoke", async () => {
    seedThreeGrants();
    const watch = watchFirstGithubRequest();

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(watch.seen).toEqual({ grants: 0, s3: 0, owed: 3 });
    expect(body.repos_removed).toBe(3);
    expect(body.owed).toBeUndefined();
    expect(owedRows().map((r) => [r.work, r.source, r.done_by_kind, r.github_login])).toEqual([
      ["collaborator", "revoke", "request", null],
      ["invitation_by_id", "revoke", "request", null],
      ["invitation_by_list", "revoke", "request", null],
    ]);
    expect(auditDetails("user_revoked")).toMatchObject({ repos_removed: 3, owed: [] });
  });

  test("the deletion of an account", async () => {
    seedThreeGrants();
    const watch = watchFirstGithubRequest();

    const res = await request("DELETE", `/admin/users/by-id/${targetId}`);

    expect(res.status).toBe(200);
    expect(watch.seen).toEqual({ grants: 0, s3: 0, owed: 3 });
    expect(openOwed()).toEqual([]);
    expect(auditDetails("user_deleted")).toMatchObject({ repos_removed: 3, owed: [] });
  });
});

describe("GitHub is down", () => {
  test("a revoke still completes; every repository is owed and the owed work finishes it later", async () => {
    const repos = seedThreeGrants();
    github.failEverything = 500;

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as {
      user?: { status?: string };
      repos_removed?: number;
      owed?: Array<{ repo: string; reason: string }>;
    };

    expect(res.status).toBe(200);
    expect(body.user?.status).toBe("revoked");
    expect(grantRows()).toBe(0);
    expect(s3Rows()).toBe(0);
    // A 500 is never a removal.
    expect(body.repos_removed).toBe(0);
    const owed = [repos.accepted, repos.pending, repos.unchecked]
      .map((repo) => ({ repo, reason: "unavailable" }))
      .sort((a, b) => a.repo.localeCompare(b.repo));
    expect([...(body.owed ?? [])].sort((a, b) => a.repo.localeCompare(b.repo))).toEqual(owed);
    expect(JSON.stringify(body)).not.toContain(TARGET_LOGIN);
    expect(JSON.stringify(auditDetails("user_revoked"))).not.toContain(TARGET_LOGIN);
    expect((auditDetails("user_revoked").owed as unknown[]).length).toBe(3);
    expect(githubHolds(repos.accepted).collaborator).toBe(1);
    expect(openOwed().map((r) => [r.reason, r.attempts, r.github_login])).toEqual([
      ["unavailable", 1, TARGET_LOGIN],
      ["unavailable", 1, TARGET_LOGIN],
      ["unavailable", 1, TARGET_LOGIN],
    ]);

    // The admin listing shows what is owed, and never the login.
    const listing = await request("GET", "/admin/github-removals");
    const listed = (await listing.json()) as { open: number; records: Array<{ repo: string }> };
    expect(listing.status).toBe(200);
    expect(listed.open).toBe(3);
    expect(listed.records.map((r) => r.repo).sort()).toEqual(owed.map((o) => o.repo));
    expect(JSON.stringify(listed)).not.toContain(TARGET_LOGIN);

    // GitHub comes back; the owed work is done by doing it.
    github.failEverything = undefined;
    const later = await performOwedGithubRemovals(prodEnv());
    expect(later).toMatchObject({ examined: 3, done: 3, owed: [] });
    expectNothingLeft(repos);
    expect(owedRows().map((r) => [r.done_by_kind, r.github_login])).toEqual([
      ["owed_work", null],
      ["owed_work", null],
      ["owed_work", null],
    ]);
    expect(
      ((await (await request("GET", "/admin/github-removals")).json()) as { open: number }).open,
    ).toBe(0);
  });

  test("the dataset owner's removal still removes the NEMAR-side grant and answers 204", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    github.failEverything = 503;

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    expect(grantRows()).toBe(0);
    expect(s3Rows()).toBe(0);
    expect(auditDetails("dataset_collaborator_removed")).toMatchObject({ github: "unavailable" });
    expect(openOwed()).toEqual([
      expect.objectContaining({ repo: dataset, reason: "unavailable", source: "owner_removal" }),
    ]);
    expect(githubHolds(dataset).invitations).toBe(1);

    github.failEverything = undefined;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ done: 1, owed: [] });
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("the deletion of an account still completes and says what is owed", async () => {
    const repos = seedThreeGrants();
    github.failEverything = 502;

    const res = await request("DELETE", `/admin/users/by-id/${targetId}`);
    const body = (await res.json()) as {
      deleted?: boolean;
      steps?: { github_repos_removed?: number; owed?: Array<{ repo: string; reason: string }> };
    };

    expect(res.status).toBe(200);
    expect(body.deleted).toBe(true);
    expect(grantRows()).toBe(0);
    expect(body.steps?.github_repos_removed).toBe(0);
    expect(body.steps?.owed?.map((o) => o.reason)).toEqual([
      "unavailable",
      "unavailable",
      "unavailable",
    ]);
    expect(JSON.stringify(auditDetails("user_deleted"))).not.toContain(TARGET_LOGIN);

    // The account is masked; the records still hold what the work needs, and finish it.
    github.failEverything = undefined;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ done: 3 });
    expectNothingLeft(repos);
    expect(owedRows().every((r) => r.github_login === null)).toBe(true);
  });

  test("an invitation list that cannot be read is not 'no invitation'", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    github.listStatus = { invitations: 500 };

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(body.repos_removed).toBe(0);
    expect(body.owed).toEqual([{ repo: dataset, reason: "unavailable" }]);
    expect(githubHolds(dataset).invitations).toBe(1);
    expect(openOwed()).toHaveLength(1);

    github.listStatus = {};
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ done: 1, owed: [] });
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("GitHub stops answering in the middle: access is gone, the rest is owed and finished later", async () => {
    const repos: string[] = [];
    for (let n = 0; n < 3; n++) {
      const dataset = addDataset();
      const id = github.addInvitation(dataset, TARGET_LOGIN);
      seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });
      repos.push(dataset);
    }
    // One repository at a time; the first one's three requests (the account by id, the
    // collaborator, the invitation) are answered and nothing after.
    Object.assign(ACCOUNT_REMOVAL_LIMITS, { pool: 1, deadlineMs: 500 });
    github.hangAfter = 3;

    const started = Date.now();
    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2_400);
    expect(grantRows()).toBe(0);
    expect(s3Rows()).toBe(0);
    expect(body.repos_removed).toBe(1);
    expect(body.owed).toEqual([
      { repo: repos[1], reason: "unavailable" },
      { repo: repos[2], reason: "budget" },
    ]);
    expect(githubHolds(repos[0] as string)).toEqual(NOTHING_ON_GITHUB);
    expect(githubHolds(repos[2] as string).invitations).toBe(1);
    expect(openOwed().map((r) => [r.repo, r.reason, r.attempts])).toEqual([
      [repos[1], "unavailable", 1],
      [repos[2], "budget", 0],
    ]);
    // Every record the pass looked at is stamped, reached or not, so the next pass moves on.
    expect(lastAttempts().every((at) => at !== null)).toBe(true);

    github.hangAfter = undefined;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({
      examined: 2,
      done: 2,
      owed: [],
    });
    for (const repo of repos) expect(githubHolds(repo)).toEqual(NOTHING_ON_GITHUB);
  });
});

describe("the request budget", () => {
  test("a budget of two repositories with three grants: the third is owed with `budget`", async () => {
    const repos: string[] = [];
    for (let n = 0; n < 3; n++) {
      const dataset = addDataset();
      const id = github.addInvitation(dataset, TARGET_LOGIN);
      seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });
      repos.push(dataset);
    }
    // Four a repository: the account read by id (a read counts as two), the collaborator, the
    // recorded invitation.
    Object.assign(ACCOUNT_REMOVAL_LIMITS, { pool: 1, requests: 8 });

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(body.repos_removed).toBe(2);
    expect(body.owed).toEqual([{ repo: repos[2], reason: "budget" }]);
    expect(auditDetails("user_revoked")).toMatchObject({
      owed: [{ repo: repos[2], reason: "budget" }],
    });
    expect(github.requests).toHaveLength(6);
    expect(githubHolds(repos[2] as string).invitations).toBe(1);
    expect(grantRows()).toBe(0);
  });
});

describe("who is asked about", () => {
  test("no handle, no recorded GitHub id, no recorded invitation: GitHub is not asked", async () => {
    db.query("UPDATE users SET github_username = NULL WHERE id = ?").run(targetId);
    seedGrant(addDataset());

    const res = await request("POST", "/admin/revoke/c4-target");

    expect(res.status).toBe(200);
    expect(grantRows()).toBe(0);
    expect(github.requests).toEqual([]);
    expect(owedRows()).toEqual([]);
  });

  test("no handle on the profile, a recorded invitation: it is canceled by its id", async () => {
    db.query("UPDATE users SET github_username = NULL WHERE id = ?").run(targetId);
    const dataset = addDataset();
    const id = github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });

    const res = await request("POST", "/admin/revoke/c4-target");

    expect(res.status).toBe(200);
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
    expect(openOwed()).toEqual([]);
  });

  test("a renamed account: its access ends under the login GitHub now shows", async () => {
    const dataset = addDataset();
    github.addCollaborator(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "accepted", userId: TARGET_GITHUB_ID });
    github.renameUser(TARGET_LOGIN, "c4-renamed-");

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(body.repos_removed).toBe(1);
    expect(body.owed).toBeUndefined();
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
    expect(github.writes().map((r) => r.path)).toEqual([
      `/repos/nemarDatasets/${dataset}/collaborators/c4-renamed-`,
    ]);
  });

  test("the old login now belongs to a stranger who is a collaborator: the stranger is untouched", async () => {
    const one = addDataset();
    const two = addDataset();
    github.addCollaborator(one, TARGET_LOGIN);
    seedGrant(one, { state: "accepted", userId: TARGET_GITHUB_ID });
    seedGrant(two, { state: "accepted", userId: TARGET_GITHUB_ID });
    // The person renamed their account, and someone else registered the old login.
    github.renameUser(TARGET_LOGIN, "c4-renamed-");
    github.addUser(TARGET_LOGIN, STRANGER_GITHUB_ID);
    github.addCollaborator(one, TARGET_LOGIN);
    github.addCollaborator(two, TARGET_LOGIN);

    const res = await request("POST", "/admin/revoke/c4-target");

    expect(res.status).toBe(200);
    expect(github.collaborators(one).map((c) => c.id)).toEqual([STRANGER_GITHUB_ID]);
    expect(github.collaborators(two).map((c) => c.id)).toEqual([STRANGER_GITHUB_ID]);
    expect(openOwed()).toEqual([]);
  });

  test("the same through the dataset owner's removal, which matches by the id alone", async () => {
    const dataset = addDataset();
    github.addCollaborator(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "accepted", userId: TARGET_GITHUB_ID });
    github.renameUser(TARGET_LOGIN, "c4-renamed-");
    github.addUser(TARGET_LOGIN, STRANGER_GITHUB_ID);
    github.addCollaborator(dataset, TARGET_LOGIN);
    github.addInvitation(dataset, TARGET_LOGIN);

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    expect(github.collaborators(dataset).map((c) => c.id)).toEqual([STRANGER_GITHUB_ID]);
    expect(github.invitations(dataset).map((i) => i.invitee.id)).toEqual([STRANGER_GITHUB_ID]);
  });

  test("the account cannot be read by its id: the collaborator stays owed, the recorded invitation still goes", async () => {
    const dataset = addDataset();
    const id = github.addInvitation(dataset, TARGET_LOGIN);
    github.addCollaborator(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });
    github.userByIdStatus = 500;

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(body.repos_removed).toBe(0);
    expect(body.owed).toEqual([{ repo: dataset, reason: "unavailable" }]);
    // Nothing was deleted by the handle, and the invitation id needed no account.
    expect(githubHolds(dataset)).toEqual({ collaborator: 1, invitations: 0 });
    expect(github.writes().map((r) => r.path)).toEqual([
      `/repos/nemarDatasets/${dataset}/invitations/${id}`,
    ]);

    github.userByIdStatus = undefined;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ done: 1, owed: [] });
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("the GitHub account no longer exists: the collaborator work is settled", async () => {
    const dataset = addDataset();
    seedGrant(dataset, { state: "accepted", userId: TARGET_GITHUB_ID });
    github.removeUser(TARGET_LOGIN);

    const res = await request("POST", "/admin/revoke/c4-target");

    expect(res.status).toBe(200);
    expect(github.writes()).toEqual([]);
    expect(openOwed()).toEqual([]);
    expect(owedRows()[0]?.done_by_kind).toBe("request");
  });

  test("the dataset owner's removal reaches a renamed account by its recorded id", async () => {
    const dataset = addDataset();
    github.addCollaborator(dataset, TARGET_LOGIN);
    github.addCollaborator(dataset, OTHER_LOGIN);
    seedGrant(dataset, { state: "accepted", userId: TARGET_GITHUB_ID });
    github.renameUser(TARGET_LOGIN, "c4-renamed-");

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    expect(github.collaborators(dataset).map((c) => c.login)).toEqual([OTHER_LOGIN]);
  });
});

describe("a deletion whose tombstone fails", () => {
  test("the account stands, its grants stand, and no GitHub work is left owed or done", async () => {
    const repos = seedThreeGrants();
    const failing = interceptingD1(
      realD1(db),
      () => {},
      (statements) => {
        if (statements.some((s) => s.sql.includes("DELETE FROM user_s3_permissions"))) {
          throw new Error("D1 is unavailable (injected)");
        }
      },
    );

    const res = await request("DELETE", `/admin/users/by-id/${targetId}`, failing);

    expect(res.status).toBe(500);
    expect(grantRows()).toBe(3);
    expect(owedRows()).toEqual([]);
    expect(github.requests).toEqual([]);
    expect(githubHolds(repos.pending).invitations).toBe(1);
  });
});

/** The target owns a dataset and is its direct collaborator on GitHub, as the reconcile leaves an owner. */
function addOwnedDataset(): string {
  const dataset = addDataset();
  db.query("UPDATE datasets SET owner_user_id = ? WHERE dataset_id = ?").run(targetId, dataset);
  github.addCollaborator(dataset, TARGET_LOGIN, "maintain");
  return dataset;
}

const setStatus = (status: string) =>
  db.query("UPDATE users SET status = ? WHERE id = ?").run(status, targetId);

describe("a repository the account owns", () => {
  test("a revoke removes the owner's collaborator entry, and nothing else is asked", async () => {
    const dataset = addOwnedDataset();
    github.addInvitation(dataset, OTHER_LOGIN);

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number };

    expect(res.status).toBe(200);
    expect(body.repos_removed).toBe(1);
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
    expect(github.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `DELETE /repos/nemarDatasets/${dataset}/collaborators/${TARGET_LOGIN}`,
    ]);
    expect(owedRows()).toEqual([
      expect.objectContaining({ work: "collaborator", source: "revoke", done_by_kind: "request" }),
    ]);
  });
});

describe("one open record for a person and a repository", () => {
  test("revoke with GitHub down, re-approval, a new invitation, the owner's removal: the invitation is canceled", async () => {
    const dataset = addDataset();
    github.addCollaborator(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "accepted", userId: TARGET_GITHUB_ID });
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    expect(openOwed()).toEqual([
      expect.objectContaining({ work: "collaborator", reason: "unavailable" }),
    ]);

    // GitHub is back. The account is approved again and holds a new, open invitation; the row is
    // written directly, so nothing but the removal below gets to look at the open record.
    github.failEverything = undefined;
    setStatus("approved");
    const id = github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    // The old record was rewritten to what this removal needs, not worked as it stood.
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
    expect(owedRows()).toEqual([
      expect.objectContaining({
        work: "resolve",
        source: "owner_removal",
        done_by_kind: "request",
      }),
    ]);
  });

  test("a closed record is never worked again", async () => {
    const first = addDataset();
    github.addInvitation(first, TARGET_LOGIN);
    seedGrant(first);
    expect((await request("DELETE", `/datasets/${first}/collaborators/c4-target`)).status).toBe(
      204,
    );
    expect(openOwed()).toEqual([]);

    // The person is invited to the first repository again by hand, outside NEMAR, and holds a
    // grant on a second one that an admin's revoke ends.
    github.addInvitation(first, TARGET_LOGIN);
    const second = addDataset();
    seedGrant(second);
    github.requests.length = 0;

    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);

    expect(github.requests.filter((r) => r.path.includes(`/${first}/`))).toEqual([]);
    expect(githubHolds(first).invitations).toBe(1);
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ examined: 0 });
  });
});

describe("a removal that is no longer owed is superseded, and GitHub is not asked", () => {
  test("the owner removes with GitHub down, invites again: the new grant closes the record", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    github.failEverything = 503;
    expect((await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`)).status).toBe(
      204,
    );
    expect(openOwed()).toHaveLength(1);

    github.failEverything = undefined;
    const invited = await app.request(
      `/datasets/${dataset}/invite`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-CLI-Version": CLI_VERSION,
          Authorization: `Bearer ${OWNER_KEY}`,
        },
        body: JSON.stringify({
          username: "c4-target",
          attestation: { version: COLLABORATOR_ATTESTATION_VERSION },
        }),
      },
      env(),
    );
    expect(invited.status).toBe(200);

    // Closed by the grant itself, in its batch, before any run of the owed work.
    expect(owedRows()).toEqual([
      expect.objectContaining({ done_by_kind: "superseded", github_login: null }),
    ]);
    github.requests.length = 0;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ examined: 0, done: 0 });
    expect(github.requests).toEqual([]);
    expect(githubHolds(dataset).invitations).toBe(1);
    expect(grantRows()).toBe(1);
  });

  test("a grant that exists when the owed work runs: the record is closed and the grant keeps its invitation", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    github.failEverything = 503;
    expect((await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`)).status).toBe(
      204,
    );
    github.failEverything = undefined;
    // A grant recorded by a path that does not close the record (written directly here).
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID });
    github.requests.length = 0;

    const later = await performOwedGithubRemovals(prodEnv());

    expect(later).toMatchObject({ examined: 1, superseded: 1, done: 0, owed: [] });
    expect(github.requests).toEqual([]);
    expect(githubHolds(dataset).invitations).toBe(1);
    // The one attempt is the removal's own; the superseded check asked GitHub nothing.
    expect(owedRows()[0]).toMatchObject({ done_by_kind: "superseded", attempts: 1 });
  });

  test("a delete whose tombstone fails and whose records cannot be withdrawn: the standing account keeps everything", async () => {
    const repos = seedThreeGrants();
    const failing = interceptingD1(
      realD1(db),
      (sql) => {
        if (sql.includes("DELETE FROM github_removals_owed")) {
          throw new Error("D1 is unavailable (injected)");
        }
      },
      (statements) => {
        if (statements.some((s) => s.sql.includes("DELETE FROM user_s3_permissions"))) {
          throw new Error("D1 is unavailable (injected)");
        }
      },
    );
    expect((await request("DELETE", `/admin/users/by-id/${targetId}`, failing)).status).toBe(500);
    expect(openOwed()).toHaveLength(3);
    expect(grantRows()).toBe(3);

    const later = await performOwedGithubRemovals(prodEnv());

    expect(later).toMatchObject({ examined: 3, superseded: 3, done: 0 });
    expect(github.requests).toEqual([]);
    expect(githubHolds(repos.accepted).collaborator).toBe(1);
    expect(githubHolds(repos.pending).invitations).toBe(1);
    expect(githubHolds(repos.unchecked).invitations).toBe(1);
  });

  test("a revoked account that is approved again keeps push on the repositories it owns", async () => {
    const dataset = addOwnedDataset();
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    expect(openOwed()).toEqual([
      expect.objectContaining({ repo: dataset, work: "collaborator", source: "revoke" }),
    ]);
    github.failEverything = undefined;
    // As a re-approval leaves the row.
    setStatus("approved");
    github.requests.length = 0;

    const later = await performOwedGithubRemovals(prodEnv());

    expect(later).toMatchObject({ examined: 1, superseded: 1, done: 0 });
    expect(github.requests).toEqual([]);
    expect(githubHolds(dataset).collaborator).toBe(1);
  });

  test("while the account stays revoked, the same record is worked", async () => {
    const dataset = addOwnedDataset();
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    github.failEverything = undefined;

    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ superseded: 0, done: 1 });
    expect(githubHolds(dataset).collaborator).toBe(0);
  });

  test("the check itself cannot run: nothing is sent to GitHub, and the record stays owed", async () => {
    const dataset = addOwnedDataset();
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    github.failEverything = undefined;
    setStatus("approved");
    github.requests.length = 0;
    const failing = interceptingD1(realD1(db), (sql) => {
      if (sql.includes("RETURNING id")) throw new Error("D1 is unavailable (injected)");
    });

    // A removal that may no longer be owed is not sent on a guess, and the run says it failed.
    await expect(performOwedGithubRemovals(prodEnv(failing))).rejects.toBeInstanceOf(
      OwedRemovalsUnavailableError,
    );
    expect(openOwed().map((r) => [r.repo, r.reason])).toEqual([[dataset, "unavailable"]]);
    expect(github.requests).toEqual([]);
    expect(githubHolds(dataset).collaborator).toBe(1);
    expect(openOwed()).toHaveLength(1);
  });

  test("after a deletion, a new account with the same GitHub login is invited: it is untouched", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    github.failEverything = 502;
    expect((await request("DELETE", `/admin/users/by-id/${targetId}`)).status).toBe(200);
    expect(openOwed()).toEqual([expect.objectContaining({ github_login: TARGET_LOGIN })]);
    github.failEverything = undefined;

    // Someone else signs up with that GitHub login and is granted the same dataset.
    const newcomer = addUser("c4-newcomer", TARGET_LOGIN);
    seedGrant(dataset, {}, newcomer);
    github.requests.length = 0;

    const later = await performOwedGithubRemovals(prodEnv());

    expect(later).toMatchObject({ examined: 1, superseded: 1, done: 0 });
    expect(github.requests).toEqual([]);
    expect(github.invitations(dataset)).toHaveLength(1);
  });
});

describe("what a record keeps, and when it stops", () => {
  test("a closed record holds no GitHub identifier, and the listing of all records shows none", async () => {
    const repos = seedThreeGrants();
    expect((await request("DELETE", `/admin/users/by-id/${targetId}`)).status).toBe(200);

    expect(
      owedRows().map((r) => [r.github_login, r.github_user_id, r.github_invitation_id]),
    ).toEqual([
      [null, null, null],
      [null, null, null],
      [null, null, null],
    ]);
    const listing = await request("GET", "/admin/github-removals?all=1");
    const text = JSON.stringify(await listing.json());
    expect(text).toContain(repos.pending);
    expect(text).not.toContain(TARGET_LOGIN);
    expect(text).not.toContain(String(TARGET_GITHUB_ID));
    expect(text).not.toContain(String(repos.id));
  });

  test("a record that names no usable repository is closed at once, with its reason", async () => {
    const dataset = addDataset();
    db.query(
      "UPDATE datasets SET github_repo = 'nemarDatasets/not a repository' WHERE dataset_id = ?",
    ).run(dataset);
    seedGrant(dataset, { state: "accepted", userId: TARGET_GITHUB_ID });

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(body.owed).toEqual([{ repo: "not a repository", reason: "failed" }]);
    expect(github.requests).toEqual([]);
    expect(owedRows()).toEqual([
      expect.objectContaining({
        done_by_kind: "unusable",
        reason: "failed",
        github_login: null,
        github_user_id: null,
      }),
    ]);
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ examined: 0 });
  });

  test("a repository GitHub no longer has and no dataset names: the record is closed as gone", async () => {
    const dataset = addDataset();
    seedGrant(dataset);
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    // The dataset was deleted since, and its repository with it.
    github.failEverything = undefined;
    github.goneRepos.add(dataset);
    db.query("DELETE FROM user_s3_permissions WHERE s3_prefix = ?").run(dataset);
    db.query("DELETE FROM datasets WHERE dataset_id = ?").run(dataset);

    const later = await performOwedGithubRemovals(prodEnv());

    expect(later).toMatchObject({ examined: 1, done: 1, repositoryGone: 1, owed: [] });
    expect(owedRows()).toEqual([
      expect.objectContaining({ done_by_kind: "repository_gone", github_login: null }),
    ]);
  });

  test("a 404 from a repository that exists is not 'gone'", async () => {
    const dataset = addDataset();
    seedGrant(dataset);
    // No account has the profile's handle any more; the repository is there.
    github.removeUser(TARGET_LOGIN);

    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);

    expect(owedRows()).toEqual([expect.objectContaining({ done_by_kind: "request" })]);
  });

  test("owed for 14 passes: it stops being retried, keeps the ids a person needs and loses the login", async () => {
    const dataset = addDataset();
    const id = github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    db.query("UPDATE github_removals_owed SET attempts = 12").run();

    // The thirteenth pass leaves it as it is.
    await expect(performOwedGithubRemovals(prodEnv())).rejects.toBeInstanceOf(
      OwedRemovalsUnavailableError,
    );
    expect(needsPerson()).toEqual([null]);
    expect(openOwed()[0]?.github_login).toBe(TARGET_LOGIN);

    // The fourteenth marks it.
    await expect(performOwedGithubRemovals(prodEnv())).rejects.toBeInstanceOf(
      OwedRemovalsUnavailableError,
    );
    expect(needsPerson()[0]).not.toBeNull();
    expect(openOwed()).toEqual([
      expect.objectContaining({
        attempts: 14,
        github_login: null,
        github_user_id: TARGET_GITHUB_ID,
        github_invitation_id: id,
      }),
    ]);
    const listed = (await (await request("GET", "/admin/github-removals")).json()) as {
      open: number;
      needs_person: number;
    };
    expect(listed).toMatchObject({ open: 1, needs_person: 1 });

    // And it is not picked up again.
    github.requests.length = 0;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ examined: 0 });
    expect(github.requests).toEqual([]);
  });

  test("owed for more than 30 days and asked three times: the same, and a record with only a login keeps it", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    expect(needsPerson()).toEqual([null]);
    db.query(
      "UPDATE github_removals_owed SET created_at = datetime('now', '-31 days'), attempts = 2",
    ).run();

    await expect(performOwedGithubRemovals(prodEnv())).rejects.toBeInstanceOf(
      OwedRemovalsUnavailableError,
    );

    expect(needsPerson()[0]).not.toBeNull();
    // Nothing else says who to remove, so the login is what a person finishes the work with.
    expect(openOwed()[0]?.github_login).toBe(TARGET_LOGIN);
  });
});

describe("the remaining rules of the work", () => {
  test("GitHub's rate limit answers: the loop stops at once and the rest is left for later", async () => {
    const repos = [addOwnedDataset(), addOwnedDataset(), addOwnedDataset()];
    Object.assign(ACCOUNT_REMOVAL_LIMITS, { pool: 1 });
    github.failEverything = 429;
    github.failHeaders = { "retry-after": "60" };

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { owed?: unknown };

    expect(res.status).toBe(200);
    expect(github.requests).toHaveLength(1);
    expect(body.owed).toEqual([
      { repo: repos[0], reason: "unavailable" },
      { repo: repos[1], reason: "budget" },
      { repo: repos[2], reason: "budget" },
    ]);
  });

  test("a refusal that is not the rate limit does not stop the loop", async () => {
    addOwnedDataset();
    addOwnedDataset();
    Object.assign(ACCOUNT_REMOVAL_LIMITS, { pool: 1 });
    github.failEverything = 403;

    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);

    expect(github.requests).toHaveLength(2);
    expect(openOwed().map((r) => r.reason)).toEqual(["unavailable", "unavailable"]);
  });

  test("the owner's removal with both lists unreadable: the recorded invitation is still deleted, and the record stays owed", async () => {
    const dataset = addDataset();
    const id = github.addInvitation(dataset, TARGET_LOGIN);
    github.addCollaborator(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });
    github.listStatus = { collaborators: 500, invitations: 500 };

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    expect(githubHolds(dataset)).toEqual({ collaborator: 1, invitations: 0 });
    expect(openOwed()).toEqual([expect.objectContaining({ reason: "unavailable" })]);
    expect(auditDetails("dataset_collaborator_removed")).toMatchObject({ github: "unavailable" });
  });

  test("the owed work reads the repository whatever the record says: a newer invitation behind an accepted row goes too", async () => {
    const dataset = addDataset();
    github.addCollaborator(dataset, TARGET_LOGIN);
    // Stamped accepted, and invited again since without the row being stamped.
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "accepted", userId: TARGET_GITHUB_ID });
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    github.failEverything = undefined;

    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ done: 1, ended: 1 });

    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("GitHub holds nothing of theirs: the audit row says `nothing`, not `ended`", async () => {
    const dataset = addDataset();
    seedGrant(dataset);

    const res = await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`);

    expect(res.status).toBe(204);
    expect(auditDetails("dataset_collaborator_removed")).toMatchObject({ github: "nothing" });
    expect(openOwed()).toEqual([]);
  });

  test("the NEMAR-side removal of a revoke is tried once more before the route gives up", async () => {
    const repos = seedThreeGrants();
    let failures = 0;
    const flaky = interceptingD1(
      realD1(db),
      () => {},
      (statements) => {
        const removal = statements.some((s) =>
          s.sql.includes("DELETE FROM dataset_collaborators WHERE user_id"),
        );
        if (removal && failures++ === 0) throw new Error("D1 is unavailable (injected)");
      },
    );

    const res = await request("POST", "/admin/revoke/c4-target", flaky);

    expect(res.status).toBe(200);
    expect(failures).toBe(2);
    expect(grantRows()).toBe(0);
    expect(s3Rows()).toBe(0);
    expectNothingLeft(repos);
  });
});

describe("POST /admin/github-removals/:id/close, an owner's statement for a record that needs a person", () => {
  const SECOND_OWNER_KEY = "c4removal-owner2-key-0123456789abcdef012345678";
  const ADMIN_KEY = "c4removal-admin-key-0123456789abcdef0123456789";
  let recordId: number;
  let dataset: string;

  const closeAs = (key: string, id: number | string, d1?: D1Database) =>
    app.request(
      `/admin/github-removals/${id}/close`,
      { method: "POST", headers: { "X-CLI-Version": CLI_VERSION, Authorization: `Bearer ${key}` } },
      env(d1),
    );
  const closeAudits = () =>
    db
      .query<{ user_id: number; resource_id: string; details: string }, []>(
        "SELECT user_id, resource_id, details FROM audit_log WHERE action = 'github_removal_closed'",
      )
      .all();
  const markNeedsPerson = () =>
    db.query("UPDATE github_removals_owed SET needs_person_at = datetime('now')").run();

  beforeEach(async () => {
    for (const [username, key] of [
      ["c4-owner-two", SECOND_OWNER_KEY],
      ["c4-admin", ADMIN_KEY],
    ] as const) {
      const id =
        username === "c4-admin"
          ? addUser(username, "c4-admin-", "admin")
          : (db
              .query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?")
              .get(username)?.id ?? 0);
      db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
        id,
        await hashApiKey(key),
        key.slice(0, 8),
      );
    }
    // A removal GitHub never confirmed: the account is revoked, the record is open.
    dataset = addDataset();
    const invitation = github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, {
      state: "pending",
      userId: TARGET_GITHUB_ID,
      invitationId: invitation,
    });
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    recordId = db.query<{ id: number }, []>("SELECT id FROM github_removals_owed").get()?.id ?? 0;
    github.requests.length = 0;
  });

  test("an owner closes it: recorded as attested, identifiers gone, one audit row, GitHub not asked", async () => {
    markNeedsPerson();

    const res = await closeAs(OWNER_KEY, recordId);
    const body = (await res.json()) as {
      closed?: boolean;
      attestation?: string;
      verified_on_github?: boolean;
      record?: Record<string, unknown>;
    };

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      closed: true,
      attestation: GITHUB_REMOVAL_ATTESTATION,
      verified_on_github: false,
    });
    expect(githubRemovalCloseResponseSchema.safeParse(body).success).toBe(true);
    expect(body.record).toMatchObject({
      id: recordId,
      repo: dataset,
      done_by_kind: "attested",
      github_user_id: null,
      github_invitation_id: null,
    });
    expect(body.record).not.toHaveProperty("github_login");
    expect(owedRows()).toEqual([
      expect.objectContaining({ done_by_kind: "attested", github_login: null }),
    ]);
    expect(github.requests).toEqual([]);
    const audits = closeAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ user_id: ownerId, resource_id: String(recordId) });
    expect(JSON.parse(audits[0]?.details ?? "{}")).toEqual({
      attested_by_id: ownerId,
      account_id: targetId,
      repo: dataset,
      source: "revoke",
      reason: "unavailable",
      attempts: 1,
      attestation: GITHUB_REMOVAL_ATTESTATION,
      verified_on_github: false,
    });
    expect(audits[0]?.details).not.toContain(TARGET_LOGIN);

    // A second close finds it closed, and adds no audit row.
    const again = await closeAs(SECOND_OWNER_KEY, recordId);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toBe("already_closed");
    expect(closeAudits()).toHaveLength(1);
  });

  test("a record that is still worked automatically cannot be closed by a statement", async () => {
    const res = await closeAs(OWNER_KEY, recordId);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("not_needing_person");
    expect(openOwed()).toHaveLength(1);
    expect(closeAudits()).toEqual([]);
  });

  test("a record the work already closed answers 409", async () => {
    github.failEverything = undefined;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ done: 1 });

    const res = await closeAs(OWNER_KEY, recordId);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("already_closed");
    expect(owedRows()[0]?.done_by_kind).toBe("owed_work");
    expect(closeAudits()).toEqual([]);
  });

  test("an id that is not one answers 400, and one no record has answers 404", async () => {
    markNeedsPerson();
    for (const bad of ["0", "abc", "-1", "1e3", "12345678901234567890"]) {
      const res = await closeAs(OWNER_KEY, bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_id");
    }
    const missing = await closeAs(OWNER_KEY, recordId + 1000);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toBe("not_found");
    expect(openOwed()).toHaveLength(1);
  });

  test("an owner cannot close a record about their own account", async () => {
    markNeedsPerson();
    db.query("UPDATE github_removals_owed SET user_id = ? WHERE id = ?").run(ownerId, recordId);

    const res = await closeAs(OWNER_KEY, recordId);

    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("own_record");
    expect(closeAudits()).toEqual([]);
    // Another owner can.
    expect((await closeAs(SECOND_OWNER_KEY, recordId)).status).toBe(200);
  });

  test("an admin who is not an owner cannot close; the record stays open", async () => {
    markNeedsPerson();

    const res = await closeAs(ADMIN_KEY, recordId);

    expect(res.status).toBe(403);
    expect(
      db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM github_removals_owed WHERE done_at IS NULL",
        )
        .get()?.n,
    ).toBe(1);
    expect(closeAudits()).toEqual([]);
  });

  test("another owner closes it between this close's read and its write: 409, and one audit row", async () => {
    markNeedsPerson();
    let raced = false;
    const racing = interceptingD1(
      realD1(db),
      () => {},
      async (statements) => {
        if (raced || !statements.some((s) => s.sql.includes("done_by_kind = 'attested'"))) return;
        raced = true;
        expect((await closeAs(SECOND_OWNER_KEY, recordId)).status).toBe(200);
      },
    );

    const res = await closeAs(OWNER_KEY, recordId, racing);

    expect(raced).toBe(true);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("already_closed");
    const audits = closeAudits();
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]?.details ?? "{}")).toMatchObject({ verified_on_github: false });
    expect(audits[0]?.user_id).not.toBe(ownerId);
  });
});

describe("the final review's probes", () => {
  const SECOND_LOGIN = "c4-second-";
  const SECOND_GITHUB_ID = 900_403;
  const ageRecords = (days: number, attempts: number) =>
    db
      .query(
        `UPDATE github_removals_owed SET created_at = datetime('now', '-${days} days'), attempts = ?`,
      )
      .run(attempts);

  test("two datasets naming one repository: the revoke still ends both grants, and one record is owed", async () => {
    const one = addDataset();
    const two = addDataset();
    db.query("UPDATE datasets SET github_repo = ? WHERE dataset_id = ?").run(
      `nemarDatasets/${one}`,
      two,
    );
    github.addInvitation(one, TARGET_LOGIN);
    seedGrant(one);
    seedGrant(two);
    github.failEverything = 500;

    const res = await request("POST", "/admin/revoke/c4-target");

    expect(res.status).toBe(200);
    expect(grantRows()).toBe(0);
    expect(s3Rows()).toBe(0);
    expect(openOwed().map((r) => r.repo)).toEqual([one]);

    github.failEverything = undefined;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ done: 1 });
    expect(githubHolds(one)).toEqual(NOTHING_ON_GITHUB);
  });

  test("a revoke the budget cut short, then a re-approval: the collaborator grant's invitation is still canceled", async () => {
    const dataset = addDataset();
    const id = github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });
    Object.assign(ACCOUNT_REMOVAL_LIMITS, { requests: 0 });
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    expect(openOwed()).toEqual([expect.objectContaining({ reason: "budget", attempts: 0 })]);
    expect(grantRows()).toBe(0);

    // Approved again. The grant row is gone and stays gone, so the invitation is still owed.
    setStatus("approved");
    const later = await performOwedGithubRemovals(prodEnv());

    expect(later).toMatchObject({ examined: 1, superseded: 0, done: 1 });
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("removed while GitHub is down, then invited again under another GitHub account: the first account's invitation is still canceled", async () => {
    const dataset = addDataset();
    const first = github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: first });
    github.failEverything = 503;
    expect((await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`)).status).toBe(
      204,
    );
    github.failEverything = undefined;

    // The person now uses a second GitHub account, and the owner invites them again.
    github.addUser(SECOND_LOGIN, SECOND_GITHUB_ID);
    db.query("UPDATE users SET github_username = ? WHERE id = ?").run(SECOND_LOGIN, targetId);
    const invited = await app.request(
      `/datasets/${dataset}/invite`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-CLI-Version": CLI_VERSION,
          Authorization: `Bearer ${OWNER_KEY}`,
        },
        body: JSON.stringify({
          username: "c4-target",
          attestation: { version: COLLABORATOR_ATTESTATION_VERSION },
        }),
      },
      env(),
    );
    expect(invited.status).toBe(200);
    expect(
      github
        .invitations(dataset)
        .map((i) => i.invitee.id)
        .sort(),
    ).toEqual([TARGET_GITHUB_ID, SECOND_GITHUB_ID]);

    // The new grant is for another GitHub identity: the record is not superseded by it.
    expect(openOwed()).toEqual([
      expect.objectContaining({ github_user_id: TARGET_GITHUB_ID, github_invitation_id: first }),
    ]);

    // Nor by the owed run, which works it: the first account's invitation goes, the new one stays.
    const later = await performOwedGithubRemovals(prodEnv());
    expect(later).toMatchObject({ examined: 1, superseded: 0, done: 1 });
    expect(github.invitations(dataset).map((i) => i.invitee.id)).toEqual([SECOND_GITHUB_ID]);
    expect(grantRows()).toBe(1);
  });

  test("the same when neither side has a GitHub id: another handle is another identity", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    github.failEverything = 503;
    expect((await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`)).status).toBe(
      204,
    );
    github.failEverything = undefined;
    github.addUser(SECOND_LOGIN, SECOND_GITHUB_ID);
    db.query("UPDATE users SET github_username = ? WHERE id = ?").run(SECOND_LOGIN, targetId);
    github.addInvitation(dataset, SECOND_LOGIN);
    seedGrant(dataset);

    const later = await performOwedGithubRemovals(prodEnv());

    expect(later).toMatchObject({ examined: 1, superseded: 0, done: 1 });
    expect(github.invitations(dataset).map((i) => i.invitee.id)).toEqual([SECOND_GITHUB_ID]);
  });

  test("an old record that a pass did not reach is not marked, and the next pass selects it", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    Object.assign(ACCOUNT_REMOVAL_LIMITS, { requests: 0 });
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    // Old, and tried often enough before: still not marked by a pass that never asked GitHub.
    ageRecords(40, 5);

    expect(await performOwedGithubRemovals(prodEnv(), { requests: 0 })).toMatchObject({
      examined: 1,
      owed: [{ repo: dataset, reason: "budget" }],
    });
    expect(needsPerson()).toEqual([null]);

    // And an old record's first answered attempt, here a rate limit, leaves it for the next pass.
    ageRecords(40, 0);
    github.failEverything = 429;
    github.failHeaders = { "retry-after": "60" };
    await expect(performOwedGithubRemovals(prodEnv())).rejects.toBeInstanceOf(
      OwedRemovalsUnavailableError,
    );
    expect(needsPerson()).toEqual([null]);

    github.failEverything = undefined;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ examined: 1, done: 1 });
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("an old record is marked at its third answered attempt, not before", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    ageRecords(40, 1);

    await expect(performOwedGithubRemovals(prodEnv())).rejects.toBeInstanceOf(
      OwedRemovalsUnavailableError,
    );
    expect(openOwed()[0]?.attempts).toBe(2);
    expect(needsPerson()).toEqual([null]);

    await expect(performOwedGithubRemovals(prodEnv())).rejects.toBeInstanceOf(
      OwedRemovalsUnavailableError,
    );
    expect(openOwed()[0]?.attempts).toBe(3);
    expect(needsPerson()[0]).not.toBeNull();
  });

  test("a marked record that the same grant's next removal rewrites gets a full run again", async () => {
    const dataset = addDataset();
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset);
    github.failEverything = 500;
    expect((await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`)).status).toBe(
      204,
    );
    ageRecords(40, 13);
    db.query("UPDATE github_removals_owed SET needs_person_at = datetime('now')").run();
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ examined: 0 });

    // Granted again (written directly) and removed again, GitHub still down.
    seedGrant(dataset);
    expect((await request("DELETE", `/datasets/${dataset}/collaborators/c4-target`)).status).toBe(
      204,
    );

    // One record, started over: this removal's own attempt, today's date, not marked.
    expect(owedRows()).toHaveLength(1);
    expect(openOwed()[0]?.attempts).toBe(1);
    expect(needsPerson()).toEqual([null]);
    expect(
      db
        .query<{ fresh: number }, []>(
          "SELECT created_at > datetime('now', '-1 day') AS fresh FROM github_removals_owed",
        )
        .get()?.fresh,
    ).toBe(1);
    github.failEverything = undefined;
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ examined: 1, done: 1 });
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("GitHub answers 404 for a repository a dataset still names: the record stays owed, identifiers kept", async () => {
    const dataset = addDataset();
    const id = github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });
    // As an installation that can no longer see the repository would be answered.
    github.goneRepos.add(dataset);

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(body.repos_removed).toBe(0);
    expect(body.owed).toEqual([{ repo: dataset, reason: "unavailable" }]);
    expect(openOwed()).toEqual([
      expect.objectContaining({
        reason: "unavailable",
        github_user_id: TARGET_GITHUB_ID,
        github_invitation_id: id,
      }),
    ]);

    // The repository is visible again: the work is done after all.
    github.goneRepos.clear();
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({
      done: 1,
      repositoryGone: 0,
    });
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("GitHub answers 404 for the account's id while it is still a collaborator: the lists decide, and it is removed", async () => {
    const dataset = addDataset();
    github.addCollaborator(dataset, TARGET_LOGIN);
    github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "accepted", userId: TARGET_GITHUB_ID });
    github.userByIdStatus = 404;

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(body.repos_removed).toBe(1);
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
    expect(openOwed()).toEqual([]);
  });

  test("the same 404 with the collaborator list unreadable settles nothing", async () => {
    const dataset = addDataset();
    github.addCollaborator(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "accepted", userId: TARGET_GITHUB_ID });
    github.userByIdStatus = 404;
    github.listStatus = { collaborators: 500 };

    const res = await request("POST", "/admin/revoke/c4-target");
    const body = (await res.json()) as { repos_removed?: number; owed?: unknown };

    expect(res.status).toBe(200);
    expect(body.repos_removed).toBe(0);
    expect(body.owed).toEqual([{ repo: dataset, reason: "unavailable" }]);
    expect(githubHolds(dataset).collaborator).toBe(1);
    expect(github.writes()).toEqual([]);
  });
});

describe("the daily job github-removals-owed", () => {
  const DAILY_CRON = "0 3 * * *";
  // The whole daily tick runs, every other job included; it takes 10 to 20 seconds on an idle
  // machine, so the limits leave room for a loaded one.
  const SETTLE_TIMEOUT_MS = 75_000;

  const guardedFetch = globalThis.fetch;
  const globals = globalThis as { NEMAR_NEUROBAGEL_UPSTREAM_URL?: string };
  let dashboard: ReturnType<typeof startFixtureServer>;
  let openNeuro: ReturnType<typeof startOpenNeuroStandin>;
  let savedUpstream: string | undefined;

  beforeAll(() => {
    dashboard = startFixtureServer();
    openNeuro = startOpenNeuroStandin();
    openNeuro.status(503);
    savedUpstream = globals.NEMAR_NEUROBAGEL_UPSTREAM_URL;
    globals.NEMAR_NEUROBAGEL_UPSTREAM_URL = github.url;
    globalThis.fetch = new Proxy(guardedFetch, {
      apply(fetch, _this, args: Parameters<typeof fetch>) {
        const [input, init] = args;
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === "https://dashboard.nemar.org") {
          return fetch(new Request(`${dashboard.url}${url.pathname}${url.search}`, request));
        }
        if (url.href === "https://openneuro.org/crn/graphql") {
          return fetch(new Request(openNeuro.url, request));
        }
        return fetch(...args);
      },
    });
  });

  afterAll(() => {
    globalThis.fetch = guardedFetch;
    globals.NEMAR_NEUROBAGEL_UPSTREAM_URL = savedUpstream;
    openNeuro.stop();
    dashboard.stop();
  });

  /** Fire the daily tick through the Worker's own `scheduled()` and wait for all it handed out. */
  async function fireDaily(environment: string): Promise<void> {
    const handed: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => void handed.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const event = { cron: DAILY_CRON, scheduledTime: Date.now() } as ScheduledEvent;
    await worker.scheduled(
      event,
      { DB: realD1(db), ENVIRONMENT: environment, GITHUB_ADMIN_PAT: PAT } as Bindings,
      ctx,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let seen = -1;
    // A job may hand more work to `waitUntil` while it runs; wait until the list stops growing.
    while (seen !== handed.length) {
      seen = handed.length;
      await Promise.race([
        Promise.allSettled(handed),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("the daily tick did not settle")),
            SETTLE_TIMEOUT_MS,
          );
        }),
      ]).finally(() => clearTimeout(timer));
    }
  }

  const heartbeat = () =>
    db
      .query<{ last_outcome: string | null }, []>(
        "SELECT last_outcome FROM job_heartbeats WHERE job_id = 'github-removals-owed'",
      )
      .get();

  /** A revoke GitHub never confirmed: one open record, the invitation still on GitHub. */
  async function leaveOneOwed(): Promise<string> {
    const dataset = addDataset();
    const id = github.addInvitation(dataset, TARGET_LOGIN);
    seedGrant(dataset, { state: "pending", userId: TARGET_GITHUB_ID, invitationId: id });
    github.failEverything = 500;
    expect((await request("POST", "/admin/revoke/c4-target")).status).toBe(200);
    github.failEverything = undefined;
    github.requests.length = 0;
    expect(openOwed()).toHaveLength(1);
    return dataset;
  }

  /** The owed records exactly as they are, to show a skipped run wrote nothing. */
  const recordsAsStored = () => db.query("SELECT * FROM github_removals_owed ORDER BY id").all();

  test("through scheduled() in production: the owed record is worked, and the heartbeat is ok", async () => {
    const dataset = await leaveOneOwed();

    await fireDaily("production");

    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
    expect(owedRows()).toEqual([
      expect.objectContaining({ done_by_kind: "owed_work", github_login: null }),
    ]);
    expect(heartbeat()?.last_outcome).toBe("ok");
  }, 90_000);

  test("through scheduled() on staging: GitHub receives no write, no record changes, no heartbeat row", async () => {
    const dataset = await leaveOneOwed();
    const before = recordsAsStored();

    await fireDaily("staging");

    expect(github.writes()).toEqual([]);
    expect(github.requests.filter((r) => r.path.includes(`/${dataset}`))).toEqual([]);
    expect(recordsAsStored()).toEqual(before);
    expect(githubHolds(dataset).invitations).toBe(1);
    expect(heartbeat()).toBeNull();
  }, 90_000);

  for (const environment of [
    "development",
    "staging",
    "test",
    "",
    undefined,
    "prod",
    "Production",
    " production",
  ]) {
    test(`ENVIRONMENT=${JSON.stringify(environment)}: the job is skipped, with GitHub not asked and nothing written`, async () => {
      const dataset = await leaveOneOwed();
      const before = recordsAsStored();

      const run = await performOwedGithubRemovals({
        ...env(),
        ENVIRONMENT: environment,
      } as unknown as Bindings);

      expect(run).toMatchObject({ skipped: true, examined: 0, done: 0, owed: [] });
      expect(github.requests).toEqual([]);
      expect(recordsAsStored()).toEqual(before);
      expect(githubHolds(dataset).invitations).toBe(1);
    });
  }

  test("every record asked about is unavailable: the run rejects with counts only, and the records stay owed with the attempt stamped", async () => {
    const dataset = await leaveOneOwed();
    const second = addDataset();
    db.query(
      `INSERT INTO github_removals_owed (dataset_id, repo, user_id, github_login, work, source)
       VALUES (?, ?, ?, ?, 'collaborator', 'revoke')`,
    ).run(second, second, targetId, TARGET_LOGIN);
    github.failEverything = 500;

    const failure = await performOwedGithubRemovals(prodEnv()).then(
      () => null,
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(OwedRemovalsUnavailableError);
    expect(failure).toMatchObject({ examined: 2, asked: 2, unavailable: 2 });
    const said = `${(failure as Error).message} ${JSON.stringify(failure)}`;
    expect(said).not.toContain(TARGET_LOGIN);
    expect(said).not.toContain(String(TARGET_GITHUB_ID));
    expect(said).not.toContain(dataset);
    // Written before the rejection: nothing is lost by it.
    expect(openOwed().map((r) => [r.reason, r.attempts])).toEqual([
      ["unavailable", 2],
      ["unavailable", 1],
    ]);
    expect(lastAttempts().every((at) => at !== null)).toBe(true);
  });

  test("through scheduled() with GitHub down: the heartbeat reads failed, and the records are still owed", async () => {
    const dataset = await leaveOneOwed();
    github.failEverything = 503;

    await fireDaily("production");

    expect(heartbeat()?.last_outcome).toBe("failed");
    expect(openOwed()).toEqual([
      expect.objectContaining({ repo: dataset, reason: "unavailable", attempts: 2 }),
    ]);
    expect(githubHolds(dataset).invitations).toBe(1);
  }, 90_000);

  test("the installation token cannot be minted, with two open records: the run rejects, and the records are still owed", async () => {
    const dataset = await leaveOneOwed();
    const second = addDataset();
    db.query(
      `INSERT INTO github_removals_owed (dataset_id, repo, user_id, github_login, work, source)
       VALUES (?, ?, ?, ?, 'collaborator', 'revoke')`,
    ).run(second, second, targetId, TARGET_LOGIN);
    // Production with no GitHub credential at all: nothing to mint a token from.
    const noToken = { DB: realD1(db), ENVIRONMENT: "production" } as Bindings;

    const failure = await performOwedGithubRemovals(noToken).then(
      () => null,
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(OwedRemovalsUnavailableError);
    expect(failure).toMatchObject({ examined: 2, asked: 0, unavailable: 2 });
    const said = `${(failure as Error).message} ${JSON.stringify(failure)}`;
    expect(said).not.toContain(TARGET_LOGIN);
    expect(said).not.toContain(dataset);
    expect(github.requests).toEqual([]);
    // Marked before the rejection, and no attempt counted: GitHub was never asked.
    expect(openOwed().map((r) => [r.reason, r.attempts])).toEqual([
      ["unavailable", 1],
      ["unavailable", 0],
    ]);
    expect(lastAttempts().every((at) => at !== null)).toBe(true);
    expect(githubHolds(dataset).invitations).toBe(1);
  });

  test("a rate limit on the first request is the same failure", async () => {
    await leaveOneOwed();
    github.failEverything = 429;
    github.failHeaders = { "retry-after": "60" };

    await expect(performOwedGithubRemovals(prodEnv())).rejects.toBeInstanceOf(
      OwedRemovalsUnavailableError,
    );
    expect(openOwed()).toHaveLength(1);
  });

  test("one record finished and the rest unavailable: the run resolves", async () => {
    const dataset = await leaveOneOwed();
    const unreadable = addDataset();
    db.query(
      `INSERT INTO github_removals_owed (dataset_id, repo, user_id, github_user_id, work, source)
       VALUES (?, ?, ?, ?, 'resolve', 'revoke')`,
    ).run(unreadable, unreadable, targetId, TARGET_GITHUB_ID);
    // Only the second repository's lists cannot be read.
    github.onRequest = () => {
      github.listStatus = github.requests.at(-1)?.path.includes(`/${unreadable}/`)
        ? { collaborators: 500, invitations: 500 }
        : {};
    };

    const run = await performOwedGithubRemovals(prodEnv(), { pool: 1 });

    expect(run).toMatchObject({ examined: 2, asked: 2, done: 1 });
    expect(run.owed).toEqual([{ repo: unreadable, reason: "unavailable" }]);
    expect(githubHolds(dataset)).toEqual(NOTHING_ON_GITHUB);
  });

  test("nothing to do, and a run that stopped only on its own budget, resolve", async () => {
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({
      skipped: false,
      examined: 0,
      asked: 0,
    });
    await leaveOneOwed();
    expect(await performOwedGithubRemovals(prodEnv(), { requests: 0 })).toMatchObject({
      examined: 1,
      asked: 0,
      owed: [expect.objectContaining({ reason: "budget" })],
    });
  });

  test("a run cannot be asked past its bounds: 50 records, and at most 105 D1 queries", async () => {
    // 60 open records for repositories the account owned, each one DELETE.
    for (let n = 0; n < 60; n++) {
      db.query(
        `INSERT INTO github_removals_owed (dataset_id, repo, user_id, github_login, work, source)
         VALUES (?, ?, ?, ?, 'collaborator', 'revoke')`,
      ).run(`bounds-${n}`, `bounds-repo-${n}`, targetId, TARGET_LOGIN);
    }
    db.query("UPDATE users SET status = 'revoked' WHERE id = ?").run(targetId);
    let queries = 0;
    const counting = interceptingD1(
      realD1(db),
      () => {
        queries++;
      },
      () => {
        queries++;
      },
    );

    const run = await performOwedGithubRemovals(prodEnv(counting), {
      records: 10_000,
      requests: 10_000,
      deadlineMs: 10_000_000,
      pool: 64,
    });

    expect(run).toMatchObject({ skipped: false, examined: 50, done: 50 });
    expect(github.requests).toHaveLength(50);
    expect(queries).toBeLessThanOrEqual(105);
    expect(openOwed()).toHaveLength(10);
    // The ten it did not reach are the next run's.
    expect(await performOwedGithubRemovals(prodEnv())).toMatchObject({ examined: 10, done: 10 });
  });

  test("a request bound of its own is honored below the maximum", async () => {
    for (let n = 0; n < 5; n++) {
      db.query(
        `INSERT INTO github_removals_owed (dataset_id, repo, user_id, github_login, work, source)
         VALUES (?, ?, ?, ?, 'collaborator', 'revoke')`,
      ).run(`bounds-${n}`, `bounds-repo-${n}`, targetId, TARGET_LOGIN);
    }
    db.query("UPDATE users SET status = 'revoked' WHERE id = ?").run(targetId);

    const run = await performOwedGithubRemovals(prodEnv(), { requests: 3, pool: 1 });

    expect(run).toMatchObject({ examined: 5, done: 3 });
    expect(run.owed.map((o) => o.reason)).toEqual(["budget", "budget"]);
    expect(github.requests).toHaveLength(3);
  });
});
