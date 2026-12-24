/**
 * A collaborator grant is recorded after GitHub is read back, and a repeated invite renews a dead
 * invitation (#2196; ADR "A collaborator grant records what GitHub confirmed").
 *
 * The two faults this file pins, both through the real routes:
 *
 * 1. `POST /datasets/:id/invite` recorded a grant whatever GitHub answered. A refused request (an
 *    unknown login, a rate limit, a server error) and a request GitHub accepted but kept nothing
 *    of both left a `dataset_collaborators` row and an upload permission, and told the owner the
 *    person was invited.
 * 2. Any existing row answered 409 "already has access", so an owner whose collaborator's
 *    invitation had expired (GitHub drops one after 7 days) or been declined could never send
 *    another.
 *
 * Real engine: every migration on bun:sqlite behind realD1, real Hono dispatch through
 * authMiddleware with real hashed tokens, and a stateful stand-in for GitHub on 127.0.0.1
 * (helpers/github-collaborators-standin.ts) reached through `NEMAR_GITHUB_API_URL`. The repository
 * is a fixture dataset id and every login ends in a hyphen, which GitHub issues to nobody.
 *
 * The class guard is "GitHub answers 201 and then shows nothing": an effect is recorded only
 * after it is read back.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { accountCopy, fillCopy } from "../../shared/contract/account-copy";
import {
  COLLABORATOR_ATTESTATION_VERSION,
  COLLABORATOR_GITHUB_STATES,
  type CollaboratorAccess,
  collaboratorListResponseSchema,
} from "../../shared/contract/collaborators";
import { datasetRoutes } from "../src/routes/datasets";
import { ensureCollaboratorGrant } from "../src/services/collaborator-grants";
import { GRANT_LIST_MAX_PAGES, putCollaborator } from "../src/services/github/collaborators";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { nextTestDatasetId } from "./helpers/fixture-ids";
import {
  type CollaboratorStandIn,
  startCollaboratorStandIn,
} from "./helpers/github-collaborators-standin";

const CLI_VERSION = "0.10.70";
const ATTESTATION = { version: COLLABORATOR_ATTESTATION_VERSION };
const PAT = "collab-standin-token";
const OWNER_KEY = "collabinvite-owner-key-0123456789abcdef0123456";
const INVITEE_KEY = "collabinvite-invitee-key-0123456789abcdef01234";
const STRANGER_KEY = "collabinvite-stranger-key-0123456789abcdef0123";
const OWNER_LOGIN = "c1-owner-";
const INVITEE_LOGIN = "c1-invitee-";
const INVITEE_GITHUB_ID = 900_001;

let github: CollaboratorStandIn;
let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let dataset: string;
let ownerId: number;
let inviteeId: number;
const original = { error: console.error, warn: console.warn, log: console.log };

beforeAll(() => {
  github = startCollaboratorStandIn(PAT);
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = github.url;
  // The refusals log what they refused, and the transport logs one line per request.
  console.error = () => {};
  console.warn = () => {};
  console.log = () => {};
});

afterAll(() => {
  Object.assign(console, original);
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  github.stop();
});

function addUser(username: string, githubLogin: string | null): number {
  db.query(
    `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified, service_access, sandbox_completed)
     VALUES (?, ?, 'x', ?, 'approved', 'member', 1, 1, 1)`,
  ).run(username, `${username}@nemar.test`, githubLogin);
  const row = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?")
    .get(username);
  if (!row) throw new Error(`seed: ${username} insert failed`);
  return row.id;
}

beforeEach(async () => {
  github.reset();
  github.addUser(INVITEE_LOGIN, INVITEE_GITHUB_ID);
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/datasets", datasetRoutes);
  dataset = nextTestDatasetId();
  ownerId = addUser("c1-owner", OWNER_LOGIN);
  inviteeId = addUser("c1-invitee", INVITEE_LOGIN);
  for (const [userId, key] of [
    [ownerId, OWNER_KEY],
    [inviteeId, INVITEE_KEY],
    [addUser("c1-stranger", "c1-stranger-"), STRANGER_KEY],
  ] as const) {
    db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
      userId,
      await hashApiKey(key),
      key.slice(0, 8),
    );
  }
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
     VALUES (?, 'Collaborator Fixture', ?, ?, 0, 'private', 'active')`,
  ).run(dataset, ownerId, `nemarDatasets/${dataset}`);
});

/** Every answer of these routes that was checked for a leaked template placeholder. */
let answersChecked = 0;

async function call(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  key: string = OWNER_KEY,
  rawBody?: string,
): Promise<Response> {
  const res = await app.request(
    `/datasets/${dataset}${path}`,
    {
      method,
      headers: {
        "content-type": "application/json",
        "X-CLI-Version": CLI_VERSION,
        Authorization: `Bearer ${key}`,
      },
      body: rawBody ?? (method === "POST" && body !== undefined ? JSON.stringify(body) : undefined),
    },
    { DB: realD1(db), ENVIRONMENT: "test", GITHUB_ADMIN_PAT: PAT } as Bindings,
  );
  // No answer may show a person a template: "{date}" is a sentence nobody filled.
  const said = (await res.clone().json()) as { message?: unknown; error?: unknown };
  for (const text of [said.message, said.error]) {
    if (typeof text === "string") expect(text).not.toMatch(/[{}]/);
  }
  answersChecked++;
  return res;
}

const invite = (username = "c1-invitee", key: string = OWNER_KEY) =>
  call("POST", "/invite", { username, attestation: ATTESTATION }, key);

interface Answer {
  error?: string;
  code?: string;
  message?: string;
  github_state?: string | null;
  detail?: string;
}

interface GrantRow {
  granted_at: string;
  granted_by: number | null;
  github_state: string | null;
  github_checked_at: string | null;
  attested_at: string | null;
  attestation_version: string | null;
  github_invitation_id: number | null;
  github_invited_at: string | null;
  github_user_id: number | null;
  github_login: string | null;
}

/** The grant as NEMAR holds it: the collaborator rows and the upload permissions. */
function grant(): { rows: GrantRow[]; s3: number } {
  const rows = db
    .query<GrantRow, [number]>(
      `SELECT granted_at, granted_by, github_state, github_checked_at, github_invitation_id,
              github_invited_at, github_user_id, github_login, attested_at, attestation_version
         FROM dataset_collaborators WHERE user_id = ?`,
    )
    .all(inviteeId);
  const s3 = db
    .query<{ n: number }, [number, string]>(
      "SELECT COUNT(*) AS n FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?",
    )
    .get(inviteeId, dataset);
  return { rows, s3: s3?.n ?? 0 };
}

const NOTHING = { rows: [], s3: 0 };
const SEEDED_AT = "2026-09-01 10:00:00";

/**
 * A grant recorded on an earlier day. With no columns given its GitHub state is NULL, as every
 * row from before the migration is (the rows of #2196).
 */
function seedExistingGrant(
  stamp: { state?: string; userId?: number; login?: string; invitationId?: number } = {},
  permission: "read" | "read_write" = "read",
): void {
  db.query(
    `INSERT INTO dataset_collaborators
       (dataset_id, user_id, granted_by, access_type, granted_at,
        github_state, github_user_id, github_login, github_invitation_id)
     SELECT id, ?, ?, 'invited', ?, ?, ?, ?, ? FROM datasets WHERE dataset_id = ?`,
  ).run(
    inviteeId,
    ownerId,
    SEEDED_AT,
    stamp.state ?? null,
    stamp.userId ?? null,
    stamp.login ?? null,
    stamp.invitationId ?? null,
    dataset,
  );
  db.query(
    "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by) VALUES (?, ?, ?, ?)",
  ).run(inviteeId, dataset, permission, ownerId);
}

function seedAccessRequest(): void {
  db.query(
    "INSERT INTO access_requests (dataset_id, user_id, status) SELECT id, ?, 'pending' FROM datasets WHERE dataset_id = ?",
  ).run(inviteeId, dataset);
}

function requestStatus(): string | undefined {
  return db
    .query<{ status: string }, [number]>("SELECT status FROM access_requests WHERE user_id = ?")
    .get(inviteeId)?.status;
}

const writes = () => github.writes().map((r) => r.method);
const SQLITE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function expectAttestedGrant(access: CollaboratorAccess): void {
  const row = db
    .query<{ granted_by: number; attested_at: string; attestation_version: string }, [number]>(
      "SELECT granted_by, attested_at, attestation_version FROM dataset_collaborators WHERE user_id = ?",
    )
    .get(inviteeId);
  expect(row).toMatchObject({
    granted_by: ownerId,
    attestation_version: COLLABORATOR_ATTESTATION_VERSION,
  });
  expect(row?.attested_at).toMatch(SQLITE_TIME);
  expect(Math.abs(Date.now() - Date.parse(`${row?.attested_at.replace(" ", "T")}Z`))).toBeLessThan(
    60_000,
  );
  expect(
    db
      .query("SELECT permission FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?")
      .get(inviteeId, dataset),
  ).toEqual({ permission: access === "write" ? "read_write" : "read" });
  const audit = db
    .query<{ details: string }, [string]>(
      "SELECT details FROM audit_log WHERE action = 'dataset_access_granted' AND resource_id = ?",
    )
    .get(dataset);
  expect(audit).not.toBeNull();
  expect(JSON.parse(audit?.details ?? "{}")).toMatchObject({
    access,
    attestation_version: COLLABORATOR_ATTESTATION_VERSION,
  });
}

async function expectAttestationRefusal(res: Response): Promise<void> {
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    code: "attestation_required",
    error: accountCopy("collaborator.attestation.required"),
  });
  expect(github.requests).toEqual([]);
  expect(grant()).toEqual(NOTHING);
}

describe("POST /datasets/:id/invite, a first invitation", () => {
  test("an invite without attestation gives the update instruction before GitHub", async () => {
    await expectAttestationRefusal(await call("POST", "/invite", { username: "c1-invitee" }));
  });

  test("an invite with an old attestation version is refused before GitHub", async () => {
    await expectAttestationRefusal(
      await call("POST", "/invite", {
        username: "c1-invitee",
        attestation: { version: "old-version" },
      }),
    );
  });

  test("an attested invite with no access tier records a read grant", async () => {
    const res = await invite();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ access: "read" });
    expectAttestedGrant("read");
  });

  test("an attested invite can explicitly grant write", async () => {
    const res = await call("POST", "/invite", {
      username: "c1-invitee",
      access: "write",
      attestation: ATTESTATION,
    });
    expect(res.status).toBe(200);
    expectAttestedGrant("write");
  });

  test("a first grant replaces a stale permission and refreshes its timestamp", async () => {
    db.query(
      "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by, granted_at) VALUES (?, ?, 'read_write', ?, ?)",
    ).run(inviteeId, dataset, ownerId, SEEDED_AT);

    const res = await invite();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ access: "read" });
    expectAttestedGrant("read");
    const permission = db
      .query<{ granted_at: string }, [number, string]>(
        "SELECT granted_at FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?",
      )
      .get(inviteeId, dataset);
    const grantedAt = Date.parse(`${permission?.granted_at.replace(" ", "T")}Z`);
    expect(Math.abs(Date.now() - grantedAt)).toBeLessThan(60_000);
  });

  test.each(["read", "write"] as const)(
    "the grant service cannot set a collaborator tier of %s for the creator",
    async (access) => {
      const datasetPk = db
        .query<{ id: number }, [string]>("SELECT id FROM datasets WHERE dataset_id = ?")
        .get(dataset)?.id;
      if (datasetPk === undefined) throw new Error("seed: no dataset");
      const permission = db.query(
        "SELECT * FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?",
      );
      db.query(
        "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by, granted_at) VALUES (?, ?, 'read_write', ?, ?)",
      ).run(ownerId, dataset, ownerId, SEEDED_AT);
      const before = permission.get(ownerId, dataset);
      github.addUser(OWNER_LOGIN, INVITEE_GITHUB_ID + 1);
      const invitation = github.addInvitation(dataset, OWNER_LOGIN);

      const result = await ensureCollaboratorGrant(
        { GITHUB_ADMIN_PAT: PAT, ENVIRONMENT: "test" } as Bindings,
        realD1(db),
        {
          repoName: dataset,
          datasetPk,
          datasetId: dataset,
          granteeUserId: ownerId,
          granteeGithubUsername: OWNER_LOGIN,
          grantedBy: ownerId,
          accessType: "invited",
          access,
          attestation: ATTESTATION,
        },
      );

      expect(permission.get(ownerId, dataset)).toEqual(before);
      expect(result.granted).toBe(false);
      expect(github.invitations(dataset).map(({ id }) => id)).toEqual([invitation]);
      expect(
        db.query("SELECT 1 FROM dataset_collaborators WHERE user_id = ?").get(ownerId),
      ).toBeNull();
    },
  );

  test("GitHub creates the invitation: the grant is recorded as pending, with what GitHub showed", async () => {
    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      code: "sent",
      message: accountCopy("collaborator.invite.sent"),
      github_state: "pending",
      dataset_id: dataset,
      invitee: "c1-invitee",
    });
    expect(body.error).toBeUndefined();

    const [open] = github.invitations(dataset);
    expect(open).toMatchObject({ invitee: { login: INVITEE_LOGIN }, permissions: "read" });
    expect(github.writes()[0]?.body).toEqual({ permission: "pull" });
    const { rows, s3 } = grant();
    expect(s3).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      granted_by: ownerId,
      github_state: "pending",
      github_invitation_id: open?.id,
      // The id comes from the read-back, so the takeover check works from the second call on.
      github_user_id: INVITEE_GITHUB_ID,
      github_login: INVITEE_LOGIN,
    });
    expect(rows[0]?.github_checked_at).toMatch(SQLITE_TIME);
    expect(rows[0]?.github_invited_at).toMatch(SQLITE_TIME);
    expect(writes()).toEqual(["PUT"]);
    // Two reads, the PUT, two reads.
    expect(github.requests).toHaveLength(5);

    const audit = db
      .query<{ details: string }, []>(
        "SELECT details FROM audit_log WHERE action = 'dataset_access_granted'",
      )
      .all();
    expect(audit.map((a) => JSON.parse(a.details))).toEqual([
      {
        grantee_user_id: inviteeId,
        access_type: "invited",
        access: "read",
        attestation_version: COLLABORATOR_ATTESTATION_VERSION,
        github_state: "pending",
        renewed: false,
      },
    ]);
  });

  test("an attested write grant sends a push invitation", async () => {
    const res = await call("POST", "/invite", {
      username: "c1-invitee",
      access: "write",
      attestation: ATTESTATION,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ code: "sent", access: "write" });
    expect(github.writes().map(({ method, body }) => ({ method, body }))).toEqual([
      { method: "PUT", body: { permission: "push" } },
    ]);
    expect(github.invitations(dataset)[0]?.permissions).toBe("write");
  });

  test("a read grant corrects a preexisting push collaborator and confirms the role", async () => {
    github.addCollaborator(dataset, INVITEE_LOGIN, "write");

    const res = await invite();

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ code: "already_accepted", github_state: "accepted" });
    expect(github.writes().map(({ method, body }) => ({ method, body }))).toEqual([
      { method: "PUT", body: { permission: "pull" } },
    ]);
    expect(github.collaborators(dataset)[0]?.role_name).toBe("read");
    expect(grant().rows[0]?.github_state).toBe("accepted");
  });

  test("a read grant corrects a preexisting push invitation without sending another one", async () => {
    const id = github.addInvitation(dataset, INVITEE_LOGIN, { permissions: "write" });

    const res = await invite();

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ code: "still_pending", github_state: "pending" });
    expect(github.writes()).toEqual([
      {
        method: "PATCH",
        path: `/repos/nemarDatasets/${dataset}/invitations/${id}`,
        body: { permissions: "read" },
      },
    ]);
    expect(github.invitations(dataset)).toMatchObject([{ id, permissions: "read" }]);
    expect(grant().rows[0]?.github_invitation_id).toBe(id);
  });

  // What GitHub refuses is never recorded as a grant, and each refusal has its own answer.
  const REFUSALS = [
    {
      status: 404,
      body: { message: "Not Found" },
      http: 409,
      code: "github_handle_not_found",
      sentence: accountCopy("collaborator.invite.handle_not_found"),
    },
    {
      status: 422,
      body: { message: "Validation Failed" },
      http: 502,
      code: "github_refused",
      sentence: accountCopy("collaborator.invite.github_refused"),
    },
    {
      status: 403,
      body: { message: "Resource not accessible by integration" },
      http: 503,
      code: "github_unavailable",
      sentence: accountCopy("collaborator.invite.github_unavailable"),
    },
    {
      status: 429,
      body: { message: "Too Many Requests" },
      http: 503,
      code: "github_unavailable",
      sentence: accountCopy("collaborator.invite.github_unavailable"),
    },
    {
      status: 500,
      body: { message: "Server Error" },
      http: 503,
      code: "github_unavailable",
      sentence: accountCopy("collaborator.invite.github_unavailable"),
    },
  ] as const;

  for (const refusal of REFUSALS) {
    test(`GitHub refuses the invitation with ${refusal.status}: nothing is recorded`, async () => {
      github.put = { kind: "refuse", status: refusal.status, body: refusal.body };
      const res = await invite();
      const body = (await res.json()) as Answer;

      expect(grant()).toEqual(NOTHING);
      expect(res.status).toBe(refusal.http);
      expect(body.code).toBe(refusal.code);
      // A released CLI prints `error`, so it holds the sentence; the word is in `code`.
      expect(body.error).toBe(refusal.sentence);
      expect(body.message).toBe(refusal.sentence);
    });
  }

  test("GitHub answers 201 and then shows nothing: nothing is recorded", async () => {
    github.put = { kind: "created_but_nothing_kept" };
    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(grant()).toEqual(NOTHING);
    expect(res.status).toBe(502);
    expect(body.code).toBe("github_refused");
    expect(body.github_state).toBe("absent");
  });

  test("the PUT's answer is lost (500) but the invitation exists: the read-back records it", async () => {
    github.put = { kind: "keep_then_fail", status: 500 };
    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body.code).toBe("sent");
    expect(grant()).toMatchObject({ rows: [{ github_state: "pending" }], s3: 1 });
  });

  test("an organization owner (GitHub's 'Cannot assign' 422) has access: recorded as accepted", async () => {
    github.put = {
      kind: "refuse",
      status: 422,
      body: { message: `Cannot assign ${INVITEE_LOGIN} permission of write` },
    };
    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      code: "already_accepted",
      message: accountCopy("collaborator.invite.already_accepted"),
      github_state: "accepted",
    });
    expect(grant()).toMatchObject({
      rows: [{ github_state: "accepted", github_login: INVITEE_LOGIN }],
      s3: 1,
    });
  });

  test("GitHub already shows an open invitation and NEMAR has no record (a call that died after the PUT): recorded, nothing sent", async () => {
    const id = github.addInvitation(dataset, INVITEE_LOGIN, {
      createdAt: "2026-11-30T08:15:00Z",
      permissions: "read",
    });
    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body.code).toBe("still_pending");
    expect(writes()).toEqual([]);
    expect(grant()).toMatchObject({
      rows: [
        {
          github_state: "pending",
          github_invitation_id: id,
          github_invited_at: "2026-11-30 08:15:00",
          github_user_id: INVITEE_GITHUB_ID,
        },
      ],
      s3: 1,
    });
  });

  test("GitHub already shows read access and NEMAR has no record: recorded, 200, nothing sent", async () => {
    github.addCollaborator(dataset, INVITEE_LOGIN, "read");
    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body.code).toBe("already_accepted");
    expect(writes()).toEqual([]);
    expect(grant()).toMatchObject({ rows: [{ github_state: "accepted" }], s3: 1 });
  });

  test("an invitee with no GitHub handle: 409 and no GitHub request at all", async () => {
    addUser("c1-web", null);
    const res = await invite("c1-web");
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(409);
    expect(body).toMatchObject({
      error: "user_no_github",
      code: "user_no_github",
      message: accountCopy("collaborator.invite.no_handle"),
    });
    expect(github.requests).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM dataset_collaborators").get()).toEqual({ n: 0 });
  });

  test("two invites at once: one row, one upload permission, stamps that agree", async () => {
    // Neither PUT is answered until both have arrived, so both calls read an empty repository.
    github.putBarrier = 2;
    const [a, b] = await Promise.all([invite(), invite()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    // Both conversations ran before either recorded: each asked GitHub once.
    expect(writes()).toEqual(["PUT", "PUT"]);

    const { rows, s3 } = grant();
    expect(s3).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      github_state: "pending",
      github_invitation_id: github.invitations(dataset)[0]?.id,
      github_user_id: INVITEE_GITHUB_ID,
    });
    expect(github.invitations(dataset)).toHaveLength(1);
  });
});

describe("POST /datasets/:id/invite, a grant that already has a row", () => {
  test("its invitation expired: one DELETE, one PUT, 'resent', and the grant keeps its date", async () => {
    const expiredId = github.addInvitation(dataset, INVITEE_LOGIN, { expired: true });
    seedExistingGrant({
      state: "expired",
      userId: INVITEE_GITHUB_ID,
      login: INVITEE_LOGIN,
      invitationId: expiredId,
    });

    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body.code).toBe("resent");
    expect(body.message).toBe(accountCopy("collaborator.invite.resent"));
    expect(writes()).toEqual(["DELETE", "PUT"]);
    const open = github.invitations(dataset);
    expect(open.map((i) => i.expired)).toEqual([false]);
    expect(open[0]?.id).not.toBe(expiredId);

    const { rows, s3 } = grant();
    expect(s3).toBe(1);
    // The re-invite keeps the original grant date.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      granted_at: SEEDED_AT,
      granted_by: ownerId,
      github_state: "pending",
      github_invitation_id: open[0]?.id,
    });
  });

  test("a row from before the migration (NULL state) with an expired invitation, the #2196 shape: renewed", async () => {
    seedExistingGrant();
    github.addInvitation(dataset, INVITEE_LOGIN, { expired: true });

    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body.code).toBe("resent");
    expect(writes()).toEqual(["DELETE", "PUT"]);
    expect(grant().rows[0]).toMatchObject({
      granted_at: SEEDED_AT,
      github_state: "pending",
      github_user_id: INVITEE_GITHUB_ID,
    });
    const audit = db
      .query<{ details: string }, []>(
        "SELECT details FROM audit_log WHERE action = 'dataset_access_granted'",
      )
      .all();
    expect(audit.map((a) => JSON.parse(a.details))).toEqual([
      {
        grantee_user_id: inviteeId,
        access_type: "invited",
        github_state: "pending",
        renewed: true,
        access: "read",
        attestation_version: COLLABORATOR_ATTESTATION_VERSION,
      },
    ]);
  });

  test("an attested matching re-invite records the attester without re-sending a pending invitation", async () => {
    seedExistingGrant();
    db.query(
      "UPDATE dataset_collaborators SET granted_by = ?, attested_at = ?, attestation_version = 'old' WHERE user_id = ?",
    ).run(inviteeId, SEEDED_AT, inviteeId);
    const id = github.addInvitation(dataset, INVITEE_LOGIN, {
      createdAt: "2026-12-01T09:30:00Z",
      permissions: "read",
    });

    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ code: "still_pending", access: "read" });
    expectAttestedGrant("read");
    expect(body.message).toBe(
      fillCopy(accountCopy("collaborator.invite.still_pending"), { date: "2026-12-01" }),
    );
    expect(writes()).toEqual([]);
    expect(github.requests).toHaveLength(2);
    expect(grant().rows[0]).toMatchObject({
      granted_at: SEEDED_AT,
      github_state: "pending",
      github_invitation_id: id,
      github_invited_at: "2026-12-01 09:30:00",
    });
  });

  test.each([
    ["read", "write", "read"],
    ["read_write", "read", "write"],
  ] as const)(
    "an existing %s permission cannot be changed by a %s re-invite",
    async (permission, access, heldTier) => {
      seedExistingGrant({}, permission);
      const before = grant();
      const res = await call("POST", "/invite", {
        username: "c1-invitee",
        access,
        attestation: ATTESTATION,
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "collaborator_access_differs",
        error: accountCopy("collaborator.access.differs"),
        access: heldTier,
      });
      expect(github.requests).toEqual([]);
      expect(grant()).toEqual(before);
      expect(
        db
          .query("SELECT permission FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?")
          .get(inviteeId, dataset),
      ).toEqual({ permission });
      expect(
        db.query("SELECT 1 FROM audit_log WHERE action = 'dataset_access_granted'").get(),
      ).toBeNull();
    },
  );

  test("a grant with no permission refuses re-invite without claiming a held tier", async () => {
    seedExistingGrant();
    db.query("DELETE FROM user_s3_permissions WHERE user_id = ?").run(inviteeId);

    const res = await invite();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({
      code: "collaborator_access_differs",
      error: accountCopy("collaborator.access.missing"),
    });
    expect(body).not.toHaveProperty("access");
    expect(github.requests).toEqual([]);
  });

  test("the stand-in rejects invalid collaborator permissions and defaults fixture invitations to write", async () => {
    github.addInvitation(dataset, INVITEE_LOGIN);
    const response = await putCollaborator(
      dataset,
      INVITEE_LOGIN,
      "invalid" as Parameters<typeof putCollaborator>[2],
      { token: PAT },
    );
    expect(response).toMatchObject({ answered: true, status: 422 });
    expect(github.invitations(dataset)[0]?.permissions).toBe("write");
  });

  test("a concurrent tier change wins over a re-invite that already read the old tier", async () => {
    seedExistingGrant();
    github.addInvitation(dataset, INVITEE_LOGIN);
    github.onRequest = () => {
      db.query("UPDATE user_s3_permissions SET permission = 'read_write' WHERE user_id = ?").run(
        inviteeId,
      );
    };

    const res = await invite();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "collaborator_access_differs",
      access: "write",
    });
    expect(writes()).toEqual([]);
    expect(grant().rows[0]).toMatchObject({ attested_at: null, github_state: null });
    expect(
      db.query("SELECT 1 FROM audit_log WHERE action = 'dataset_access_granted'").get(),
    ).toBeNull();
  });

  test.each(["read", "triage"])(
    "an accepted %s collaborator at the read tier is reconfirmed without a write",
    async (role) => {
      seedExistingGrant();
      github.addCollaborator(dataset, INVITEE_LOGIN, role);

      const res = await invite();
      const body = (await res.json()) as Answer;

      expect(res.status).toBe(409);
      expect(body).toMatchObject({
        error: accountCopy("collaborator.invite.already_accepted"),
        code: "already_accepted",
        message: accountCopy("collaborator.invite.already_accepted"),
        github_state: "accepted",
      });
      expect(writes()).toEqual([]);
      expect(grant().rows[0]).toMatchObject({
        github_state: "accepted",
        github_invitation_id: null,
      });
    },
  );

  test("GitHub shows nothing, as after a decline: the invitation is sent again", async () => {
    seedExistingGrant();

    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body.message).toBe(accountCopy("collaborator.invite.resent"));
    expect(writes()).toEqual(["PUT"]);
    expect(github.invitations(dataset)).toHaveLength(1);
    expect(grant().rows[0]).toMatchObject({ granted_at: SEEDED_AT, github_state: "pending" });
  });

  test("the expired invitation is deleted and the new one refused: the row is kept and says absent", async () => {
    seedExistingGrant();
    github.addInvitation(dataset, INVITEE_LOGIN, { expired: true });
    github.put = { kind: "refuse", status: 422, body: { message: "Validation Failed" } };

    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(502);
    expect(body).toMatchObject({ code: "github_refused", github_state: "absent" });
    expect(writes()).toEqual(["DELETE", "PUT"]);
    expect(github.invitations(dataset)).toEqual([]);
    // The owner's decision stands, upload permission included; the stamp is what a sweep and the
    // collaborator list read to see that GitHub holds nothing for it.
    const { rows, s3 } = grant();
    expect(s3).toBe(1);
    expect(rows[0]).toMatchObject({
      granted_at: SEEDED_AT,
      github_state: "absent",
      github_invitation_id: null,
      github_invited_at: null,
    });
    expect(rows[0]?.github_checked_at).toMatch(SQLITE_TIME);
  });

  test("the expired invitation cannot be deleted: 503, no PUT, the row untouched", async () => {
    seedExistingGrant();
    github.addInvitation(dataset, INVITEE_LOGIN, { expired: true });
    github.deleteStatus = 500;

    const res = await invite();
    expect(res.status).toBe(503);
    expect(writes()).toEqual(["DELETE"]);
    expect(grant().rows[0]).toMatchObject({ github_state: null, github_checked_at: null });
  });

  test("the account was renamed: it is found by id, and the invitation goes to the login GitHub shows", async () => {
    seedExistingGrant({ state: "pending", userId: INVITEE_GITHUB_ID, login: INVITEE_LOGIN });
    github.addInvitation(dataset, INVITEE_LOGIN, { expired: true });
    github.renameUser(INVITEE_LOGIN, "c1-renamed-");

    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body.code).toBe("resent");
    expect(
      github
        .writes()
        .map((r) => `${r.method} ${r.path.split("/").at(-2)}/${r.path.split("/").at(-1)}`),
    ).toEqual([
      expect.stringMatching(/^DELETE invitations\/\d+$/),
      "PUT collaborators/c1-renamed-",
    ]);
    expect(grant().rows[0]).toMatchObject({
      github_state: "pending",
      github_user_id: INVITEE_GITHUB_ID,
      github_login: "c1-renamed-",
    });
  });

  test("the profile's handle now belongs to another account: 409, no PUT, the row says absent", async () => {
    seedExistingGrant({ state: "pending", userId: INVITEE_GITHUB_ID, login: INVITEE_LOGIN });
    // The person renamed their account and someone else registered the old login.
    github.renameUser(INVITEE_LOGIN, "c1-moved-");
    github.addUser(INVITEE_LOGIN, 900_777);

    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(409);
    expect(body).toMatchObject({
      code: "github_handle_changed",
      message: accountCopy("collaborator.invite.handle_changed"),
      github_state: "absent",
    });
    expect(writes()).toEqual([]);
    expect(github.invitations(dataset)).toEqual([]);
    expect(grant().rows[0]).toMatchObject({
      github_state: "absent",
      // The id the grant was confirmed for is kept; a stranger's id never replaces it.
      github_user_id: INVITEE_GITHUB_ID,
    });
  });

  test("a stranger holding the login is already a collaborator: still not this grant", async () => {
    seedExistingGrant({ state: "pending", userId: INVITEE_GITHUB_ID, login: INVITEE_LOGIN });
    github.renameUser(INVITEE_LOGIN, "c1-moved-");
    github.addUser(INVITEE_LOGIN, 900_777);
    github.addCollaborator(dataset, INVITEE_LOGIN);

    const res = await invite();
    expect(res.status).toBe(409);
    expect(((await res.json()) as Answer).code).toBe("github_handle_changed");
    expect(grant().rows[0]).toMatchObject({ github_state: "absent" });
  });

  test("the profile's handle names no account any more: 409 'handle not found', no PUT", async () => {
    seedExistingGrant({ state: "pending", userId: INVITEE_GITHUB_ID, login: INVITEE_LOGIN });
    github.renameUser(INVITEE_LOGIN, "c1-moved-");

    const res = await invite();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(409);
    expect(body.code).toBe("github_handle_not_found");
    expect(writes()).toEqual([]);
    expect(grant().rows[0]).toMatchObject({ github_state: "absent" });
  });

  test("the recorded account still holds the handle and was simply removed: invited again", async () => {
    seedExistingGrant({ state: "accepted", userId: INVITEE_GITHUB_ID, login: INVITEE_LOGIN });

    const res = await invite();
    expect(res.status).toBe(200);
    expect(writes()).toEqual(["PUT"]);
    // Two reads, the account lookup, the PUT, two reads.
    expect(github.requests).toHaveLength(6);
  });
});

describe("GitHub cannot be read: 503, nothing sent, nothing written", () => {
  // Each arranges a read that did not complete. The invitee's expired invitation sits where a
  // careless read would miss it, so "absent" is the wrong answer a broken reader would give, and
  // the PUT it would then send is what the assertions catch.
  const UNREADABLE: Array<{ name: string; arrange: () => void; detail?: string }> = [
    {
      name: "the collaborator list answers 500",
      arrange: () => {
        github.listStatus.collaborators = 500;
      },
    },
    {
      name: "the invitation list answers 404",
      arrange: () => {
        github.listStatus.invitations = 404;
      },
    },
    {
      name: "the invitation list answers 403 (the installation may not list invitations)",
      arrange: () => {
        github.listStatus.invitations = 403;
      },
      detail: "invitations_list_forbidden",
    },
    {
      name: "an invitation list of 101 entries is cut at 100: its second page answers 502",
      arrange: () => {
        github.fillInvitations(dataset, 100);
        github.cutAfterFirstPage.invitations = true;
      },
    },
    {
      name: "the invitation list's second page never answers",
      arrange: () => {
        github.fillInvitations(dataset, 100);
        github.hangAfterFirstPage.invitations = true;
      },
    },
    {
      name: "the invitation list answers 200 with a body that is not JSON",
      arrange: () => {
        github.garble.invitations = true;
      },
    },
    {
      name: `the invitation list is longer than ${GRANT_LIST_MAX_PAGES} pages`,
      arrange: () => {
        github.fillInvitations(dataset, GRANT_LIST_MAX_PAGES * 100);
      },
      detail: "collaborator_list_too_long",
    },
    // A damaged entry is never read with a default: "not expired" and "no date" are both guesses
    // that would turn the invitee's expired invitation into an open one.
    {
      name: "the invitee's invitation has no `expired` field",
      arrange: () => {
        Reflect.deleteProperty(github.invitations(dataset)[0] as object, "expired");
      },
    },
    {
      name: "the invitee's invitation has a `created_at` that is not a time",
      arrange: () => {
        Object.assign(github.invitations(dataset)[0] as object, { created_at: "not a time" });
      },
    },
    {
      name: "an invitation's invitee is an object without a login or an id",
      arrange: () => {
        Object.assign(github.invitations(dataset)[0] as object, { invitee: {} });
      },
    },
    {
      name: "every request is answered 401, and a fresh token changes nothing",
      arrange: () => {
        github.unauthorized = 1_000;
      },
    },
  ];

  for (const unreadable of UNREADABLE) {
    test(unreadable.name, async () => {
      seedExistingGrant();
      github.addInvitation(dataset, INVITEE_LOGIN, { expired: true });
      unreadable.arrange();

      const res = await invite();
      const body = (await res.json()) as Answer;

      expect(res.status).toBe(503);
      expect(body).toMatchObject({
        error: accountCopy("collaborator.invite.github_unavailable"),
        code: "github_unavailable",
        message: accountCopy("collaborator.invite.github_unavailable"),
        github_state: null,
      });
      expect(body.detail).toBe(unreadable.detail);
      expect(writes()).toEqual([]);
      // The row is exactly as it was: not stamped, not removed.
      expect(grant()).toEqual({
        rows: [
          {
            granted_at: SEEDED_AT,
            granted_by: ownerId,
            attested_at: null,
            attestation_version: null,
            github_state: null,
            github_checked_at: null,
            github_invitation_id: null,
            github_invited_at: null,
            github_user_id: null,
            github_login: null,
          },
        ],
        s3: 1,
      });
    }, 15_000);
  }

  test("an open invitation with a `created_at` that is not a time is unreadable too: no answer is built from it", async () => {
    github.addInvitation(dataset, INVITEE_LOGIN);
    Object.assign(github.invitations(dataset)[0] as object, { created_at: "" });
    const res = await invite();
    expect(res.status).toBe(503);
    expect(grant()).toEqual(NOTHING);
  });

  test("with no record yet, an unreadable GitHub leaves none", async () => {
    github.listStatus.collaborators = 500;
    const res = await invite();
    expect(res.status).toBe(503);
    expect(writes()).toEqual([]);
    expect(grant()).toEqual(NOTHING);
  });

  test("the PUT is answered and the read after it fails: nothing is recorded, and the next call records it", async () => {
    // The first read succeeds; the lists fail from the moment the PUT arrives.
    github.onRequest = (r) => {
      if (r.method === "PUT") github.listStatus.invitations = 500;
    };
    const res = await invite();

    expect(res.status).toBe(503);
    expect(github.invitations(dataset)).toHaveLength(1);
    expect(grant()).toEqual(NOTHING);

    github.listStatus = {};
    const again = await invite();
    expect(again.status).toBe(200);
    expect(((await again.json()) as Answer).code).toBe("still_pending");
    expect(writes()).toEqual(["PUT"]);
    expect(grant()).toMatchObject({ rows: [{ github_state: "pending" }], s3: 1 });
  });
});

describe("what the lists hold besides the person asked about", () => {
  test("an invitation whose invitee is null (a deleted GitHub account) is passed over", async () => {
    seedExistingGrant();
    github.addInvitation(dataset, INVITEE_LOGIN, { expired: true });
    github.fillInvitations(dataset, 1);
    Object.assign(github.invitations(dataset)[0] as object, { invitee: null });

    const res = await invite();
    expect(res.status).toBe(200);
    expect(((await res.json()) as Answer).code).toBe("resent");
    expect(writes()).toEqual(["DELETE", "PUT"]);
  });

  test("a stale token is refreshed once on a 401 and the invite goes through", async () => {
    github.unauthorized = 1;
    const res = await invite();
    expect(res.status).toBe(200);
    expect(((await res.json()) as Answer).code).toBe("sent");
    // The first read's two requests, one of them asked again, then the PUT and the second read.
    expect(github.requests).toHaveLength(6);
    expect(grant()).toMatchObject({ rows: [{ github_state: "pending" }], s3: 1 });
  });

  test("the PUT is answered 401: unavailable, nothing recorded", async () => {
    github.onRequest = (r) => {
      if (r.method === "PUT") github.unauthorized = 1;
    };
    const res = await invite();
    expect(res.status).toBe(503);
    expect(((await res.json()) as Answer).code).toBe("github_unavailable");
    expect(grant()).toEqual(NOTHING);
  });
});

describe("a write grant needs a direct collaborator role that can push", () => {
  const inviteWriter = () =>
    call("POST", "/invite", {
      username: "c1-invitee",
      access: "write",
      attestation: ATTESTATION,
    });
  for (const withRow of [false, true]) {
    test(`a 'read' collaborator, ${withRow ? "with" : "without"} a record: the role is raised, then read back, then recorded`, async () => {
      if (withRow) seedExistingGrant({}, "read_write");
      github.addCollaborator(dataset, INVITEE_LOGIN, "read");

      const res = await inviteWriter();
      const body = (await res.json()) as Answer;

      expect(res.status).toBe(200);
      expect(body).toMatchObject({ code: "already_accepted", github_state: "accepted" });
      expect(writes()).toEqual(["PUT"]);
      expect(github.collaborators(dataset).map((c) => c.role_name)).toEqual(["write"]);
      expect(github.invitations(dataset)).toEqual([]);
      expect(grant()).toMatchObject({
        rows: [{ github_state: "accepted", github_user_id: INVITEE_GITHUB_ID }],
        s3: 1,
      });
    });

    test(`a 'read' collaborator, ${withRow ? "with" : "without"} a record, whose role GitHub will not raise: nothing new is recorded`, async () => {
      if (withRow) seedExistingGrant({}, "read_write");
      github.addCollaborator(dataset, INVITEE_LOGIN, "read");
      github.put = { kind: "refuse", status: 422, body: { message: "Validation Failed" } };

      const res = await inviteWriter();
      const body = (await res.json()) as Answer;

      expect(res.status).toBe(502);
      expect(body.code).toBe("github_refused");
      expect(writes()).toEqual(["PUT"]);
      expect(github.collaborators(dataset).map((c) => c.role_name)).toEqual(["read"]);
      if (withRow) {
        // Kept, and not stamped: none of the four states says "on the repository without push".
        expect(grant()).toMatchObject({
          rows: [{ granted_at: SEEDED_AT, github_state: null, github_checked_at: null }],
          s3: 1,
        });
      } else {
        expect(grant()).toEqual(NOTHING);
      }
    });
  }

  for (const role of ["triage", "write", "maintain", "admin"] as const) {
    test(`a '${role}' collaborator ${role === "triage" ? "cannot push either: the PUT is sent" : "can push: nothing is sent"}`, async () => {
      github.addCollaborator(dataset, INVITEE_LOGIN, role);
      const res = await inviteWriter();
      expect(res.status).toBe(200);
      expect(writes()).toEqual(role === "triage" ? ["PUT"] : []);
    });
  }
});

describe("who may grant, and to whom: refused before GitHub is asked", () => {
  // GitHub is arranged to show access in every case, so a guard that let the call through would
  // record a grant at once and without a single write to catch it by. What is asserted is that
  // GitHub was not even asked.
  const untouched = () => {
    expect(github.requests).toEqual([]);
    expect(grant()).toEqual(NOTHING);
  };
  const approveAs = (key: string) =>
    call("POST", "/access-requests/c1-invitee/approve", { attestation: ATTESTATION }, key);

  beforeEach(() => {
    github.addCollaborator(dataset, INVITEE_LOGIN);
    seedAccessRequest();
  });

  test("someone who is not the owner invites: 403", async () => {
    const res = await invite("c1-invitee", STRANGER_KEY);
    expect(res.status).toBe(403);
    untouched();
  });

  test("someone who is not the owner approves: 403, the request stays pending", async () => {
    const res = await approveAs(STRANGER_KEY);
    expect(res.status).toBe(403);
    untouched();
    expect(requestStatus()).toBe("pending");
  });

  test("the requester approves their own request: 403, the request stays pending", async () => {
    const res = await approveAs(INVITEE_KEY);
    expect(res.status).toBe(403);
    untouched();
    expect(requestStatus()).toBe("pending");
  });

  test("the requester invites themselves: 403", async () => {
    const res = await invite("c1-invitee", INVITEE_KEY);
    expect(res.status).toBe(403);
    untouched();
  });

  for (const status of ["pending", "verified", "revoked"] as const) {
    test(`an invitee whose account is '${status}': refused by invite and by approve`, async () => {
      // A `pending` account cannot hold a verified email (a trigger refuses the row).
      db.query("UPDATE users SET status = ?, email_verified = ? WHERE id = ?").run(
        status,
        status === "pending" ? 0 : 1,
        inviteeId,
      );

      const invited = await invite();
      expect(invited.status).toBe(400);
      untouched();

      const approved = await approveAs(OWNER_KEY);
      expect(approved.status).toBe(400);
      untouched();
      expect(requestStatus()).toBe("pending");
    });
  }

  test("an invitee whose account is deleted: not found by invite and by approve", async () => {
    db.query("UPDATE users SET deleted_at = datetime('now') WHERE id = ?").run(inviteeId);

    const invited = await invite();
    expect(invited.status).toBe(404);
    untouched();

    const approved = await approveAs(OWNER_KEY);
    expect(approved.status).toBe(404);
    untouched();
    expect(requestStatus()).toBe("pending");
  });
});

describe("POST /datasets/:id/access-requests/:username/approve", () => {
  const path = "/access-requests/c1-invitee/approve";
  const approve = () => call("POST", path, { attestation: ATTESTATION });

  test("approval without a JSON body gets the attestation refusal", async () => {
    seedAccessRequest();
    await expectAttestationRefusal(await call("POST", path));
    expect(requestStatus()).toBe("pending");
  });

  test("approval with an empty text body gets the attestation refusal", async () => {
    seedAccessRequest();
    await expectAttestationRefusal(await call("POST", path, undefined, OWNER_KEY, ""));
  });

  test("approval distinguishes malformed JSON from an invalid decision", async () => {
    seedAccessRequest();
    const malformed = await call("POST", path, undefined, OWNER_KEY, "{");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ code: "invalid_json" });
    const invalid = await call("POST", path, { access: "admin", attestation: ATTESTATION });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      code: "invalid_collaborator_grant",
      issues: [expect.objectContaining({ path: ["access"] })],
    });
    expect(requestStatus()).toBe("pending");
    expect(github.requests).toEqual([]);
  });

  test("approval with an old version is refused before GitHub", async () => {
    seedAccessRequest();
    await expectAttestationRefusal(
      await call("POST", path, { attestation: { version: "old-version" } }),
    );
    expect(requestStatus()).toBe("pending");
  });

  test("approval cannot replace the owner's permission even if an old request is pending", async () => {
    db.query(
      "INSERT INTO access_requests (dataset_id, user_id, status) SELECT id, ?, 'pending' FROM datasets WHERE dataset_id = ?",
    ).run(ownerId, dataset);
    db.query(
      "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by) VALUES (?, ?, 'read_write', ?)",
    ).run(ownerId, dataset, ownerId);

    const res = await call("POST", "/access-requests/c1-owner/approve", {
      attestation: ATTESTATION,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "owner_access_fixed" });
    expect(github.requests).toEqual([]);
    expect(
      db
        .query("SELECT permission FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?")
        .get(ownerId, dataset),
    ).toEqual({ permission: "read_write" });
  });

  test("attested approval defaults to read and resolves the access request", async () => {
    seedAccessRequest();
    const res = await approve();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ access: "read" });
    expect(requestStatus()).toBe("approved");
    expectAttestedGrant("read");
  });

  test("attested approval can explicitly grant write", async () => {
    seedAccessRequest();
    expect((await call("POST", path, { access: "write", attestation: ATTESTATION })).status).toBe(
      200,
    );
    expect(requestStatus()).toBe("approved");
    expectAttestedGrant("write");
  });

  test("the request is denied while GitHub is being asked: not a grant, and the answer says it is no longer pending", async () => {
    seedAccessRequest();
    let denied: Response | undefined;
    github.onRequest = async (r) => {
      if (r.method === "PUT") denied = await call("POST", "/access-requests/c1-invitee/deny");
    };

    const res = await approve();
    const body = (await res.json()) as Answer;

    expect(denied?.status).toBe(200);
    expect(res.status).toBe(404);
    expect(body.error).toBe("No pending access request from 'c1-invitee'");
    expect(requestStatus()).toBe("denied");
    expect(grant()).toEqual(NOTHING);
    // The PUT had already been sent. The invitation it created is withdrawn, so the person who
    // was just denied has nothing on GitHub to accept.
    expect(writes()).toEqual(["PUT", "DELETE"]);
    expect(github.invitations(dataset)).toEqual([]);
  });

  test("the request is denied while GitHub is being read, and an invitation was already there: it is not this call's, and stays", async () => {
    seedAccessRequest();
    const existing = github.addInvitation(dataset, INVITEE_LOGIN, { permissions: "read" });
    let denied: Response | undefined;
    github.onRequest = async () => {
      if (!denied) {
        denied = new Response(null);
        denied = await call("POST", "/access-requests/c1-invitee/deny");
      }
    };

    const res = await approve();

    expect(denied?.status).toBe(200);
    expect(res.status).toBe(404);
    expect(requestStatus()).toBe("denied");
    expect(grant()).toEqual(NOTHING);
    expect(writes()).toEqual([]);
    expect(github.invitations(dataset).map((i) => i.id)).toEqual([existing]);
  });

  test("GitHub creates the invitation: the grant is recorded and the request approved", async () => {
    seedAccessRequest();
    const res = await approve();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ code: "sent", github_state: "pending", username: "c1-invitee" });
    expect(grant()).toMatchObject({ rows: [{ github_state: "pending" }], s3: 1 });
    expect(github.writes()[0]?.body).toEqual({ permission: "pull" });
    expect(github.invitations(dataset)[0]?.permissions).toBe("read");
    expect(requestStatus()).toBe("approved");
  });

  test("a recorded grant with an unresolved approval logs that the request is still pending", async () => {
    seedAccessRequest();
    // Force only the request update to affect zero rows, after the database records the grant.
    db.exec(`CREATE TRIGGER leave_approval_pending BEFORE UPDATE OF status ON access_requests
             WHEN NEW.status = 'approved' BEGIN SELECT RAISE(IGNORE); END`);
    const errors: string[] = [];
    const priorError = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    try {
      expect((await approve()).status).toBe(500);
    } finally {
      console.error = priorError;
    }

    expect(grant()).toMatchObject({ rows: [{ github_state: "pending" }], s3: 1 });
    expect(requestStatus()).toBe("pending");
    expect(errors).toContainEqual(
      expect.stringMatching(/CRITICAL .*grant recorded, request still pending/),
    );
  });

  test("a grant GitHub refuses leaves the request pending and records nothing", async () => {
    seedAccessRequest();
    github.put = { kind: "refuse", status: 500, body: { message: "Server Error" } };

    const res = await approve();
    const body = (await res.json()) as Answer;

    expect(grant()).toEqual(NOTHING);
    expect(requestStatus()).toBe("pending");
    expect(res.status).toBe(503);
    expect(body.code).toBe("github_unavailable");
    expect(body.message).toBe(accountCopy("collaborator.invite.github_unavailable"));
  });

  test("GitHub cannot be read: the request stays pending", async () => {
    seedAccessRequest();
    github.listStatus.collaborators = 500;

    const res = await approve();
    expect(res.status).toBe(503);
    expect(requestStatus()).toBe("pending");
    expect(grant()).toEqual(NOTHING);
  });

  test("the requester already has access and a record: approved, not a conflict", async () => {
    seedAccessRequest();
    seedExistingGrant();
    github.addCollaborator(dataset, INVITEE_LOGIN);

    const res = await approve();
    const body = (await res.json()) as Answer;

    expect(res.status).toBe(200);
    expect(body.code).toBe("already_accepted");
    expect(body.error).toBeUndefined();
    expect(requestStatus()).toBe("approved");
  });
});

describe("GET /datasets/:id/collaborators", () => {
  test("returns the GitHub columns as stored, NULL for a row never checked", async () => {
    await invite();
    // No handle: the listing has nothing to ask GitHub about this person, so the row is served as
    // stored. (A row of a person WITH a handle is refreshed first; collaborator-reconcile.test.ts.)
    const unchecked = addUser("c1-legacy", null);
    db.query(
      `INSERT INTO dataset_collaborators (dataset_id, user_id, granted_by, access_type, granted_at)
       SELECT id, ?, ?, 'invited', ? FROM datasets WHERE dataset_id = ?`,
    ).run(unchecked, ownerId, SEEDED_AT, dataset);

    const res = await call("GET", "/collaborators");
    expect(res.status).toBe(200);
    const body = collaboratorListResponseSchema.strict().parse(await res.json());
    const byName = new Map(body.collaborators.map((c) => [c.username, c]));

    expect(Object.keys(byName.get("c1-invitee") ?? {}).sort()).toEqual(
      [
        "access",
        "access_type",
        "github_checked_at",
        "github_invitation_id",
        "github_invited_at",
        "github_login",
        "github_state",
        "github_user_id",
        "github_username",
        "granted_at",
        "granted_by_username",
        "username",
      ].sort(),
    );
    expect(byName.get("c1-invitee")).toMatchObject({
      access: "read",
      github_state: "pending",
      github_user_id: INVITEE_GITHUB_ID,
      github_login: INVITEE_LOGIN,
      github_invitation_id: github.invitations(dataset)[0]?.id,
    });
    expect(byName.get("c1-legacy")).toMatchObject({
      access: null,
      github_state: null,
      github_checked_at: null,
      github_invitation_id: null,
      github_invited_at: null,
      github_user_id: null,
      github_login: null,
    });
  });
});

describe("the deadline over the whole GitHub conversation", () => {
  // `deadlineMs` is an argument of the function and of nothing else: no route passes it, so this
  // one case calls the function the routes call, with the same database and stand-in.
  test("a slow GitHub runs past it after the PUT: 503, nothing recorded, and the next call records what was sent", async () => {
    // Each answer takes 600 ms: the first read ends at about 600, the PUT at 1200, and the second
    // read would end at 1800, past a deadline of 1500.
    github.delayMs = 600;
    const datasetPk = db
      .query<{ id: number }, [string]>("SELECT id FROM datasets WHERE dataset_id = ?")
      .get(dataset)?.id;
    if (datasetPk === undefined) throw new Error("seed: no dataset");

    const slow = await ensureCollaboratorGrant(
      { GITHUB_ADMIN_PAT: PAT, ENVIRONMENT: "test" } as Bindings,
      realD1(db),
      {
        repoName: dataset,
        datasetPk,
        datasetId: dataset,
        granteeUserId: inviteeId,
        granteeGithubUsername: INVITEE_LOGIN,
        grantedBy: ownerId,
        accessType: "invited",
        access: "read",
        attestation: ATTESTATION,
      },
      { deadlineMs: 1_500 },
    );

    expect(slow).toMatchObject({
      code: "github_unavailable",
      status: 503,
      message: accountCopy("collaborator.invite.github_unavailable"),
      granted: false,
    });
    expect(writes()).toEqual(["PUT"]);
    expect(grant()).toEqual(NOTHING);

    github.delayMs = 0;
    const next = await invite();
    expect(next.status).toBe(200);
    expect(((await next.json()) as Answer).code).toBe("still_pending");
    expect(writes()).toEqual(["PUT"]);
    expect(grant()).toMatchObject({ rows: [{ github_state: "pending" }], s3: 1 });
  });

  test("the option is not something a request can set", async () => {
    github.delayMs = 150;
    const res = await call("POST", "/invite?deadlineMs=1&deadline_ms=1", {
      username: "c1-invitee",
      attestation: ATTESTATION,
      deadlineMs: 1,
    });
    expect(res.status).toBe(200);
    expect(grant()).toMatchObject({ rows: [{ github_state: "pending" }], s3: 1 });
  });
});

test("every answer in this file was checked for an unfilled placeholder", () => {
  expect(answersChecked).toBeGreaterThan(60);
});

test("the state list is the four states GitHub can show, and has no word for 'could not be read'", () => {
  expect([...COLLABORATOR_GITHUB_STATES]).toEqual(["accepted", "pending", "expired", "absent"]);
});
