/**
 * `POST /admin/collaborators/reconcile`: an administrator re-reads, and on command repairs, one
 * account's or one dataset's collaborator grants (#2196; ADR "A collaborator grant records what
 * GitHub confirmed").
 *
 * The route reads by default and writes only what it was told to: nothing without `apply`, the
 * GitHub columns with `apply`, and an invitation only with `apply` and `reinvite` together, for a
 * grant GitHub shows as `expired` or `absent`. An invitation makes GitHub mail a person, so every
 * case here counts the PUTs the stand-in received.
 *
 * Real engine: every migration on bun:sqlite behind realD1, real Hono dispatch through the admin
 * router and `authMiddleware` with real hashed tokens, and the stateful GitHub stand-in on
 * 127.0.0.1 (helpers/github-collaborators-standin.ts) reached through `NEMAR_GITHUB_API_URL`.
 * Repositories are fixture dataset ids and every login ends in a hyphen, which GitHub issues to
 * nobody.
 *
 * CI TIER: unit-pure. bun:sqlite in memory and a loopback stand-in; nothing is spawned.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { COLLABORATOR_ATTESTATION_VERSION } from "../../shared/contract/collaborators.js";
import { adminMiddleware, authMiddleware } from "../src/middleware/auth";
import { adminRoutes } from "../src/routes/admin";
import {
  type ReconcileCallBounds,
  registerCollaboratorAdminRoutes,
} from "../src/routes/admin/collaborators";
import { isDevOwnedDatasetId } from "../src/services/datasetId";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1, wrapD1 } from "./helpers/d1";
import { nextTestDatasetId } from "./helpers/fixture-ids";
import {
  type CollaboratorStandIn,
  startCollaboratorStandIn,
} from "./helpers/github-collaborators-standin";

const PAT = "collab-reconcile-route-token";
const ADMIN_KEY = "collabroute-admin-key-0123456789abcdef012345678";
const MEMBER_KEY = "collabroute-member-key-0123456789abcdef01234567";
const CLI_VERSION = "0.10.70";
const PERSON_LOGIN = "c2r-person-";
const PERSON_GITHUB_ID = 930_001;
const OLD = "2026-11-01 00:00:00";

let github: CollaboratorStandIn;
let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
let adminId: number;
let ownerId: number;
let personId: number;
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

function addDataset(id: string = nextTestDatasetId(), githubRepo = `nemarDatasets/${id}`): string {
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
     VALUES (?, 'Reconcile Route Fixture', ?, ?, 0, 'private', 'active')`,
  ).run(id, ownerId, githubRepo);
  return id;
}

function grant(
  dataset: string,
  userId: number,
  stamp: { state?: string; checkedAt?: string; userId?: number; accessType?: string } = {},
): void {
  db.query(
    `INSERT INTO dataset_collaborators
       (dataset_id, user_id, granted_by, access_type, granted_at,
        github_state, github_checked_at, github_user_id)
     SELECT id, ?, ?, ?, '2026-09-01 10:00:00', ?, ?, ? FROM datasets WHERE dataset_id = ?`,
  ).run(
    userId,
    ownerId,
    stamp.accessType ?? "invited",
    stamp.state ?? null,
    stamp.checkedAt ?? null,
    stamp.userId ?? null,
    dataset,
  );
  db.query(
    "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by) VALUES (?, ?, 'read_write', ?)",
  ).run(userId, dataset, ownerId);
}

/** Every GitHub column of every grant: what a dry run may not change. */
function columns(): unknown[] {
  return db
    .query(
      `SELECT dataset_id, user_id, granted_by, access_type, granted_at, github_state,
              github_checked_at, github_invitation_id, github_invited_at, github_user_id, github_login
         FROM dataset_collaborators ORDER BY 1, 2`,
    )
    .all();
}

function stateOf(dataset: string, userId = personId): string | null {
  return (
    db
      .query<{ s: string | null }, [string, number]>(
        `SELECT dc.github_state AS s FROM dataset_collaborators dc
           JOIN datasets d ON d.id = dc.dataset_id WHERE d.dataset_id = ? AND dc.user_id = ?`,
      )
      .get(dataset, userId)?.s ?? null
  );
}

function audits(): Array<{ user_id: number; details: string }> {
  return db
    .query<{ user_id: number; details: string }, []>(
      "SELECT user_id, details FROM audit_log WHERE action = 'collaborators_reconciled'",
    )
    .all();
}

const puts = () => github.writes().filter((r) => r.method === "PUT");

interface Outcome {
  dataset_id: string;
  username: string;
  github_state: string | null;
  outcome: string;
}

interface Answer {
  error?: string;
  apply?: boolean;
  reinvite?: boolean;
  grants?: Outcome[];
  stopped?: string | null;
  unavailable?: string[];
  unavailable_reasons?: Record<string, string>;
  accepted_below_tier?: { count: number; dataset_ids: string[] };
  renewed?: number;
  renewals_attempted?: number;
  would_renew?: number;
  remaining?: number;
  next_after?: string | null;
  stray_invitations?: number;
  demoted?: number;
  promoted?: number;
  untouched?: number;
}

async function reconcile(
  body: Record<string, unknown>,
  opts: {
    environment?: string;
    key?: string;
    /** An app of the test's own, registered with other bounds. */
    on?: Hono<{ Bindings: Bindings; Variables: Variables }>;
    d1?: D1Database;
  } = {},
): Promise<{ status: number; body: Answer; text: string }> {
  const res = await (opts.on ?? app).request(
    "/admin/collaborators/reconcile",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-CLI-Version": CLI_VERSION,
        Authorization: `Bearer ${opts.key ?? ADMIN_KEY}`,
      },
      body: JSON.stringify(body),
    },
    {
      DB: opts.d1 ?? realD1(db),
      ENVIRONMENT: opts.environment ?? "production",
      GITHUB_ADMIN_PAT: PAT,
    } as Bindings,
  );
  const text = await res.text();
  let parsed: Answer = {};
  try {
    parsed = JSON.parse(text) as Answer;
  } catch {
    // A 500 from a handler that threw is not JSON.
  }
  return { status: res.status, body: parsed, text };
}

beforeEach(async () => {
  github.reset();
  github.addUser(PERSON_LOGIN, PERSON_GITHUB_ID);
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  adminId = addUser("c2r-admin", null, "admin");
  ownerId = addUser("c2r-owner", "c2r-owner-");
  personId = addUser("c2r-person", PERSON_LOGIN);
  const memberId = addUser("c2r-member", null);
  for (const [userId, key] of [
    [adminId, ADMIN_KEY],
    [memberId, MEMBER_KEY],
  ] as const) {
    db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
      userId,
      await hashApiKey(key),
      key.slice(0, 8),
    );
  }
});

/**
 * Four datasets for one person, one in each state GitHub can show: an accepted collaborator, an
 * open invitation, an expired one, and nothing at all. Every row is stored as `pending`.
 */
function fourStates(): { accepted: string; pending: string; expired: string; absent: string } {
  const sets = {
    accepted: addDataset(),
    pending: addDataset(),
    expired: addDataset(),
    absent: addDataset(),
  };
  for (const dataset of Object.values(sets)) {
    grant(dataset, personId, { state: "pending", checkedAt: OLD, userId: PERSON_GITHUB_ID });
  }
  github.addCollaborator(sets.accepted, PERSON_LOGIN);
  github.addInvitation(sets.pending, PERSON_LOGIN);
  github.addInvitation(sets.expired, PERSON_LOGIN, { expired: true });
  return sets;
}

describe("who may call it, and with what", () => {
  test("a member is refused", async () => {
    const { status } = await reconcile({ username: "c2r-person" }, { key: MEMBER_KEY });
    expect(status).toBe(403);
    expect(github.requests).toEqual([]);
  });

  test("neither a username nor a dataset: 400, because there is no 'everything'", async () => {
    for (const body of [{}, { apply: true }, { reinvite: true, apply: true, limit: 100 }]) {
      const { status } = await reconcile(body);
      expect(status).toBe(400);
    }
    expect(github.requests).toEqual([]);
  });

  test("a field the route does not know is refused: a misspelled apply is not a dry run", async () => {
    fourStates();
    for (const body of [
      { username: "c2r-person", aply: true },
      { username: "c2r-person", apply: true, reinvte: true },
      { username: "c2r-person", everything: true },
    ]) {
      const { status } = await reconcile(body);
      expect(status).toBe(400);
    }
    expect(github.requests).toEqual([]);
    expect(audits()).toEqual([]);
  });

  test("outside production a dataset is required: a username alone is 400", async () => {
    fourStates();
    for (const environment of ["development", "staging", "test"]) {
      const { status } = await reconcile({ username: "c2r-person" }, { environment });
      expect(status).toBe(400);
    }
    expect(github.requests).toEqual([]);
  });

  test("outside production a named dataset is read", async () => {
    const sets = fourStates();
    const { status, body } = await reconcile(
      { dataset_id: sets.accepted },
      { environment: "staging" },
    );
    expect(status).toBe(200);
    expect(body.grants).toMatchObject([{ dataset_id: sets.accepted, github_state: "accepted" }]);
  });

  test("a limit outside 1 to 100 is refused", async () => {
    for (const limit of [0, 101, -1, 1.5]) {
      const { status } = await reconcile({ username: "c2r-person", limit });
      expect(status).toBe(400);
    }
  });

  test("an unknown username or dataset is 404", async () => {
    expect((await reconcile({ username: "c2r-nobody" })).status).toBe(404);
    expect((await reconcile({ dataset_id: "nm099900" })).status).toBe(404);
  });
});

describe("an invitation never leaves a non-production environment for a repository it does not own", () => {
  // The datasets organization is shared with production, and the development database holds real
  // people's rows: a renewal on staging would make GitHub mail a real person.
  for (const environment of ["development", "staging", "test", ""]) {
    test(`ENVIRONMENT=${JSON.stringify(environment)}: apply with reinvite on a production-range dataset is refused`, async () => {
      const dataset = addDataset();
      grant(dataset, personId, { state: "absent", checkedAt: OLD });
      const before = columns();

      const { status } = await reconcile(
        { dataset_id: dataset, apply: true, reinvite: true },
        { environment },
      );

      expect(status).toBe(400);
      expect(github.requests).toEqual([]);
      expect(columns()).toEqual(before);
      expect(audits()).toEqual([]);
    });
  }

  test("dev apply never changes roles on a production-range dataset", async () => {
    const dataset = addDataset();
    expect(isDevOwnedDatasetId(dataset)).toBe(false);
    grant(dataset, personId);
    db.query("UPDATE user_s3_permissions SET permission = 'read' WHERE s3_prefix = ?").run(dataset);
    github.addCollaborator(dataset, PERSON_LOGIN, "write");

    const { status, body } = await reconcile(
      { dataset_id: dataset, apply: true },
      { environment: "dev" },
    );

    expect(status).toBe(200);
    expect(body).toMatchObject({ demoted: 0, promoted: 0, role_changes: [] });
    expect(github.writes()).toEqual([]);
  });

  test("a dry run with reinvite and a plain apply are allowed there, and send nothing", async () => {
    const dataset = addDataset();
    grant(dataset, personId, { state: "pending", checkedAt: OLD });

    const dry = await reconcile(
      { dataset_id: dataset, reinvite: true },
      { environment: "staging" },
    );
    const stamp = await reconcile({ dataset_id: dataset, apply: true }, { environment: "staging" });

    expect(dry.status).toBe(200);
    expect(dry.body.would_renew).toBe(1);
    expect(stamp.status).toBe(200);
    expect(stateOf(dataset)).toBe("absent");
    expect(github.writes()).toEqual([]);
  });

  test("on a dataset the environment owns, the renewal goes out", async () => {
    // The development sandbox partition, which the development Worker owns.
    const dataset = "xx090042";
    expect(isDevOwnedDatasetId(dataset)).toBe(true);
    db.query(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
       VALUES (?, 'Dev-owned Fixture', ?, ?, 0, 'private', 'active')`,
    ).run(dataset, ownerId, `nemarDatasets/${dataset}`);
    grant(dataset, personId, { state: "absent", checkedAt: OLD });

    const { status, body } = await reconcile(
      { dataset_id: dataset, apply: true, reinvite: true },
      { environment: "staging" },
    );

    expect(status).toBe(200);
    expect(body.renewed).toBe(1);
    expect(puts()).toHaveLength(1);
  });
});

describe("a dry run (no apply)", () => {
  test("reports the state of each matching grant and changes no column and no audit row", async () => {
    const sets = fourStates();
    const before = columns();

    const { status, body } = await reconcile({ username: "c2r-person" });

    expect(status).toBe(200);
    expect(body.apply).toBe(false);
    const seen = Object.fromEntries((body.grants ?? []).map((d) => [d.dataset_id, d.github_state]));
    expect(seen).toEqual({
      [sets.accepted]: "accepted",
      [sets.pending]: "pending",
      [sets.expired]: "expired",
      [sets.absent]: "absent",
    });
    expect(columns()).toEqual(before);
    expect(audits()).toEqual([]);
    expect(github.writes()).toEqual([]);
  });

  test("reinvite without apply says what would be renewed and sends nothing", async () => {
    const sets = fourStates();
    const before = columns();
    const invitationsBefore = github.invitations(sets.expired).map((i) => i.id);

    const { status, body } = await reconcile({ username: "c2r-person", reinvite: true });

    expect(status).toBe(200);
    expect(body).toMatchObject({ apply: false, reinvite: true, renewed: 0, would_renew: 2 });
    expect(github.writes()).toEqual([]);
    expect(github.invitations(sets.expired).map((i) => i.id)).toEqual(invitationsBefore);
    expect(github.invitations(sets.absent)).toEqual([]);
    expect(columns()).toEqual(before);
    expect(audits()).toEqual([]);
  });

  test("an unreadable repository is reported as unavailable, never as absent", async () => {
    const dataset = addDataset();
    grant(dataset, personId, { state: "pending", checkedAt: OLD });
    github.listStatus.invitations = 500;

    const { status, body } = await reconcile({ dataset_id: dataset });

    expect(status).toBe(200);
    expect(body.grants).toMatchObject([{ dataset_id: dataset, outcome: "github_unavailable" }]);
    expect(body.grants?.[0]?.github_state ?? null).toBeNull();
  });
});

describe("with apply", () => {
  test("stamps the states, sends nothing, and writes one audit row with counts and no login", async () => {
    const sets = fourStates();

    const { status, body, text } = await reconcile({ username: "c2r-person", apply: true });

    expect(status).toBe(200);
    expect(body).toMatchObject({ apply: true, renewed: 0 });
    expect(stateOf(sets.accepted)).toBe("accepted");
    expect(stateOf(sets.pending)).toBe("pending");
    expect(stateOf(sets.expired)).toBe("expired");
    expect(stateOf(sets.absent)).toBe("absent");
    expect(github.writes()).toEqual([]);

    const rows = audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.user_id).toBe(adminId);
    const details = JSON.parse(rows[0]?.details ?? "{}") as { dataset_ids?: string[] };
    expect([...(details.dataset_ids ?? [])].sort()).toEqual(Object.values(sets).sort());
    expect(rows[0]?.details).not.toContain(PERSON_LOGIN);
    expect(rows[0]?.details).not.toContain("@");
    // Nor does the answer carry an address.
    expect(text).not.toContain("@nemar.test");
  });

  test("an unreadable repository is not stamped, and the others are", async () => {
    const readable = addDataset();
    const unreadable = addDataset();
    grant(readable, personId, { state: "pending", checkedAt: OLD });
    grant(unreadable, personId, { state: "pending", checkedAt: OLD });
    github.onRequest = (r) => {
      github.garble.collaborators = r.path.includes(`/${unreadable}/`);
    };
    const before = columns().filter(
      (c) => (c as { github_checked_at: string }).github_checked_at === OLD,
    );
    expect(before).toHaveLength(2);

    const { body } = await reconcile({ username: "c2r-person", apply: true });

    expect(stateOf(readable)).toBe("absent");
    expect(stateOf(unreadable)).toBe("pending");
    expect((body.grants ?? []).find((d) => d.dataset_id === unreadable)).toMatchObject({
      outcome: "github_unavailable",
    });
  });

  test.each(["read", "read_write"])(
    "only a write-tier collaborator with GitHub read is accepted below tier (%s)",
    async (tier) => {
      const dataset = addDataset();
      grant(dataset, personId);
      db.query("UPDATE user_s3_permissions SET permission = ? WHERE s3_prefix = ?").run(
        tier,
        dataset,
      );
      github.addCollaborator(dataset, PERSON_LOGIN, "read");

      const { body } = await reconcile({ dataset_id: dataset });
      const belowTier = tier === "read_write";
      expect(body.accepted_below_tier).toEqual({
        count: Number(belowTier),
        dataset_ids: belowTier ? [dataset] : [],
      });
      expect(github.writes()).toEqual([]);
    },
  );

  test("apply demotes a read-tier writer and reports a maintainer as untouched", async () => {
    const dataset = addDataset();
    const maintainer = addUser("c2r-maintainer", "c2r-maintainer-");
    const orgOwner = addUser("c2r-org-owner", "c2r-org-owner-");
    github.addUser("c2r-maintainer-", 930_031);
    github.addUser("c2r-org-owner-", 930_032);
    github.addOrgOwner("c2r-org-owner-");
    const writer = addUser("c2r-writer", "c2r-writer-");
    github.addUser("c2r-writer-", 930_033);
    for (const id of [personId, maintainer, orgOwner, writer]) grant(dataset, id);
    db.query(
      "UPDATE user_s3_permissions SET permission = 'read' WHERE s3_prefix = ? AND user_id != ?",
    ).run(dataset, writer);
    github.addCollaborator(dataset, PERSON_LOGIN, "write");
    github.addCollaborator(dataset, "c2r-maintainer-", "maintain");
    github.addCollaborator(dataset, "c2r-org-owner-", "write");
    github.addCollaborator(dataset, "c2r-writer-", "read");
    const roleChanges = [
      { dataset_id: dataset, demoted: [PERSON_LOGIN], promoted: ["c2r-writer-"] },
    ];

    const dry = await reconcile({ dataset_id: dataset });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({
      demoted: 1,
      promoted: 1,
      untouched: 1,
      role_changes: roleChanges,
    });
    expect(github.writes()).toEqual([]);
    expect(audits()).toEqual([]);

    const { status, body } = await reconcile({ dataset_id: dataset, apply: true });

    expect(status).toBe(200);
    expect(body).toMatchObject({
      demoted: 1,
      promoted: 1,
      untouched: 1,
      role_errors: 0,
      role_changes: roleChanges,
    });
    expect(github.writes()).toEqual([
      {
        method: "PUT",
        path: `/repos/nemarDatasets/${dataset}/collaborators/${PERSON_LOGIN}`,
        body: { permission: "pull" },
      },
      {
        method: "PUT",
        path: `/repos/nemarDatasets/${dataset}/collaborators/c2r-writer-`,
        body: { permission: "push" },
      },
    ]);
    expect(github.collaborators(dataset).map(({ role_name }) => role_name)).toEqual([
      "read",
      "maintain",
      "write",
      "write",
    ]);
    expect(audits().map(({ details }) => JSON.parse(details))).toMatchObject([
      { demoted: 1, promoted: 1, untouched: 1, role_changes: roleChanges },
    ]);
    expect(
      github.requests.filter((r) => r.method === "GET" && r.path.includes("/collaborators?")),
    ).toHaveLength(2);
  });

  test.each(["read", "write"])(
    "apply leaves a direct %s role untouched if the tier row is missing",
    async (role) => {
      const dataset = addDataset();
      grant(dataset, personId);
      db.query("DELETE FROM user_s3_permissions WHERE s3_prefix = ?").run(dataset);
      github.addCollaborator(dataset, PERSON_LOGIN, role);
      const { body } = await reconcile({ dataset_id: dataset, apply: true });
      expect(body).toMatchObject({ demoted: 0, promoted: 0, untouched: 1, role_errors: 0 });
      expect(github.writes()).toEqual([]);
    },
  );

  test("a dataset alone covers every grant of that dataset", async () => {
    const other = addUser("c2r-other", "c2r-other-");
    github.addUser("c2r-other-", 930_002);
    const dataset = addDataset();
    grant(dataset, personId);
    grant(dataset, other);
    github.addCollaborator(dataset, PERSON_LOGIN);

    await reconcile({ dataset_id: dataset, apply: true });

    expect(stateOf(dataset, personId)).toBe("accepted");
    expect(stateOf(dataset, other)).toBe("absent");
  });
});

describe("with apply and reinvite", () => {
  test("renewing an attested read grant preserves the attestation and permission", async () => {
    const dataset = addDataset();
    grant(dataset, personId, { state: "absent" });
    db.query(
      "UPDATE dataset_collaborators SET attested_at = ?, attestation_version = ? WHERE user_id = ?",
    ).run(OLD, COLLABORATOR_ATTESTATION_VERSION, personId);
    db.query(
      "UPDATE user_s3_permissions SET permission = 'read' WHERE user_id = ? AND s3_prefix = ?",
    ).run(personId, dataset);

    const { status, body } = await reconcile({ dataset_id: dataset, apply: true, reinvite: true });
    expect(status).toBe(200);
    expect(body.renewed).toBe(1);
    expect(
      db
        .query(
          "SELECT granted_by, attested_at, attestation_version FROM dataset_collaborators WHERE user_id = ?",
        )
        .get(personId),
    ).toEqual({
      granted_by: ownerId,
      attested_at: OLD,
      attestation_version: COLLABORATOR_ATTESTATION_VERSION,
    });
    expect(
      db
        .query("SELECT permission FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?")
        .get(personId, dataset),
    ).toEqual({ permission: "read" });
    const renewal = db
      .query<{ details: string }, []>(
        "SELECT details FROM audit_log WHERE action = 'dataset_access_granted'",
      )
      .get();
    expect(JSON.parse(renewal?.details ?? "{}")).toMatchObject({
      access: null,
      attestation_version: null,
    });
  });

  test("a GitHub renewal never creates a missing permission row", async () => {
    const dataset = addDataset();
    grant(dataset, personId, { state: "absent" });
    db.query("DELETE FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?").run(
      personId,
      dataset,
    );

    const { status, body } = await reconcile({ dataset_id: dataset, apply: true, reinvite: true });
    expect(status).toBe(200);
    expect(body.renewed).toBe(1);
    expect(
      db
        .query("SELECT 1 FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?")
        .get(personId, dataset),
    ).toBeNull();
  });

  test("a grant removed during the renewal's first GitHub read sends no invitation", async () => {
    const dataset = addDataset();
    grant(dataset, personId, { state: "absent" });
    let invitationReads = 0;
    github.onRequest = (request) => {
      if (request.method !== "GET" || !request.path.includes("/invitations?")) return;
      // The route's scan reads first. The next read is the renewal's own grant check.
      if (++invitationReads === 2) {
        db.query("DELETE FROM dataset_collaborators WHERE user_id = ?").run(personId);
      }
    };

    const { status, body } = await reconcile({ dataset_id: dataset, apply: true, reinvite: true });

    expect(status).toBe(200);
    expect(invitationReads).toBe(2);
    expect(body.grants).toMatchObject([{ outcome: "grant_removed" }]);
    expect(github.writes()).toEqual([]);
  });

  test("a renewal withdraws the new invitation if the grant is removed while GitHub is being asked", async () => {
    const dataset = addDataset();
    grant(dataset, personId, { state: "absent" });
    github.onRequest = (request) => {
      if (request.method !== "PUT") return;
      db.query("DELETE FROM dataset_collaborators WHERE user_id = ?").run(personId);
      db.query("DELETE FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?").run(
        personId,
        dataset,
      );
    };

    const { status, body } = await reconcile({ dataset_id: dataset, apply: true, reinvite: true });
    expect(status).toBe(200);
    expect(body.renewed).toBe(0);
    expect(body.grants).toMatchObject([{ outcome: "grant_removed" }]);
    expect(github.writes().map((req) => req.method)).toEqual(["PUT", "DELETE"]);
    expect(github.invitations(dataset)).toEqual([]);
    expect(
      db.query("SELECT id FROM dataset_collaborators WHERE user_id = ?").get(personId),
    ).toBeNull();
    expect(
      db
        .query("SELECT permission FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?")
        .get(personId, dataset),
    ).toBeNull();
  });

  test("only the expired and the absent grants are renewed", async () => {
    const sets = fourStates();
    const pendingBefore = github.invitations(sets.pending).map((i) => i.id);

    const { status, body } = await reconcile({
      username: "c2r-person",
      apply: true,
      reinvite: true,
    });

    expect(status).toBe(200);
    expect(body).toMatchObject({ apply: true, reinvite: true, renewed: 2, remaining: 0 });
    expect(
      puts()
        .map((r) => r.path.split("/")[3])
        .sort(),
    ).toEqual([sets.expired, sets.absent].sort());
    expect(stateOf(sets.expired)).toBe("pending");
    expect(stateOf(sets.absent)).toBe("pending");
    expect(stateOf(sets.accepted)).toBe("accepted");
    expect(github.invitations(sets.pending).map((i) => i.id)).toEqual(pendingBefore);
    // A renewal keeps the owner's record: who granted, when, and how.
    const kept = columns() as Array<{ granted_by: number; granted_at: string }>;
    for (const c of kept) {
      expect(c).toMatchObject({ granted_by: ownerId, granted_at: "2026-09-01 10:00:00" });
    }
    expect(audits()).toHaveLength(1);
  });

  test("a grant that began as an approved request is renewed too", async () => {
    const dataset = addDataset();
    grant(dataset, personId, { state: "absent", checkedAt: OLD, accessType: "requested" });

    const { body } = await reconcile({ dataset_id: dataset, apply: true, reinvite: true });

    expect(body.renewed).toBe(1);
    expect(stateOf(dataset)).toBe("pending");
    expect((columns() as Array<{ access_type: string }>).map((c) => c.access_type)).toEqual([
      "requested",
    ]);
  });

  test("the limit counts datasets: two of four are read, and the rest are reported as remaining", async () => {
    const sets: string[] = [];
    for (let n = 0; n < 4; n++) {
      const dataset = addDataset();
      sets.push(dataset);
      grant(dataset, personId, { state: "absent", checkedAt: `2026-11-0${n + 1} 00:00:00` });
    }

    const { body } = await reconcile({
      username: "c2r-person",
      apply: true,
      reinvite: true,
      limit: 2,
    });

    expect(body).toMatchObject({ renewed: 2, remaining: 2 });
    expect(puts()).toHaveLength(2);
    // Dataset id order.
    expect(body.next_after).toBe(sets[1]);
    expect(puts().map((r) => r.path.split("/")[3])).toEqual([sets[0], sets[1]]);
    expect(github.requests.some((r) => r.path.includes(`/${sets[2]}/`))).toBe(false);
    expect(github.requests.some((r) => r.path.includes(`/${sets[3]}/`))).toBe(false);
  });

  test("it stops at the first unavailable answer and says how many remain", async () => {
    const sets: string[] = [];
    for (let n = 0; n < 3; n++) {
      const dataset = addDataset();
      sets.push(dataset);
      grant(dataset, personId, { state: "absent", checkedAt: `2026-11-0${n + 1} 00:00:00` });
    }
    // The second dataset's PUT is answered 503 and leaves nothing behind.
    github.onRequest = (r) => {
      if (r.method === "PUT") {
        github.put = r.path.includes(`/${sets[1]}/`)
          ? { kind: "refuse", status: 503 }
          : { kind: "real" };
      }
    };

    const { status, body } = await reconcile({
      username: "c2r-person",
      apply: true,
      reinvite: true,
    });

    expect(status).toBe(200);
    expect(body.renewed).toBe(1);
    expect(body.remaining).toBeGreaterThan(0);
    expect(puts().map((r) => r.path.split("/")[3])).toEqual([sets[0], sets[1]]);
    expect(github.requests.some((r) => r.path.includes(`/${sets[2]}/`))).toBe(false);
    expect((body.grants ?? []).find((d) => d.dataset_id === sets[1])).toMatchObject({
      outcome: "github_unavailable",
    });
  });

  test("a handle that now belongs to another account is refused for that grant, and the run goes on", async () => {
    const taken = addDataset();
    const plain = addDataset();
    // Confirmed for an account that is nowhere on the repository; the handle is another account's.
    grant(taken, personId, { state: "pending", checkedAt: OLD, userId: 930_999 });
    grant(plain, personId, { state: "pending", checkedAt: "2026-11-02 00:00:00" });

    const { body } = await reconcile({ username: "c2r-person", apply: true, reinvite: true });

    expect(body.renewed).toBe(1);
    expect((body.grants ?? []).find((d) => d.dataset_id === taken)).toMatchObject({
      outcome: "github_handle_changed",
    });
    expect(puts().map((r) => r.path.split("/")[3])).toEqual([plain]);
  });

  test("a person with no GitHub handle has nothing to renew", async () => {
    const noHandle = addUser("c2r-nohandle", null);
    const dataset = addDataset();
    grant(dataset, noHandle);

    const { status, body } = await reconcile({
      username: "c2r-nohandle",
      apply: true,
      reinvite: true,
    });

    expect(status).toBe(200);
    expect(body.renewed).toBe(0);
    expect(github.requests).toEqual([]);
  });
});

/**
 * The route with bounds of the test's choosing. No request can set them: the admin router
 * registers the route with its defaults, and this is the only other registration.
 */
function boundedApp(
  bounds: ReconcileCallBounds,
): Hono<{ Bindings: Bindings; Variables: Variables }> {
  const bounded = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  const admin = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  admin.use("*", authMiddleware);
  admin.use("*", adminMiddleware);
  registerCollaboratorAdminRoutes(admin, bounds);
  bounded.route("/admin", admin);
  return bounded;
}

/** `count` datasets on each of which the person's grant is dead, the oldest check first. */
function deadGrants(count: number): string[] {
  const sets: string[] = [];
  for (let n = 0; n < count; n++) {
    const dataset = addDataset();
    sets.push(dataset);
    grant(dataset, personId, { state: "absent", checkedAt: `2026-11-0${n + 1} 00:00:00` });
  }
  return sets;
}

describe("the bounds of one call", () => {
  test("the renewal cap: it stops, says so, and reports what it did not reach", async () => {
    const sets = deadGrants(4);

    const { status, body } = await reconcile(
      { username: "c2r-person", apply: true, reinvite: true },
      { on: boundedApp({ maxRenewals: 2, deadlineMs: 60_000 }) },
    );

    expect(status).toBe(200);
    expect(body).toMatchObject({ renewed: 2, renewals_attempted: 2, stopped: "renewal_cap" });
    expect(body.remaining).toBe(2);
    expect(puts()).toHaveLength(2);
    expect((body.grants ?? []).find((g) => g.dataset_id === sets[2])).toMatchObject({
      outcome: "not_reached",
    });
    expect(github.requests.some((r) => r.path.includes(`/${sets[3]}/`))).toBe(false);
    // It finished the first two datasets: the next call resumes after the second.
    expect(body.next_after).toBe(sets[1]);
    const again = await reconcile(
      { username: "c2r-person", apply: true, reinvite: true, after: body.next_after },
      { on: boundedApp({ maxRenewals: 2, deadlineMs: 60_000 }) },
    );
    expect(again.body).toMatchObject({ renewed: 2, remaining: 0, next_after: null, stopped: null });
    // Neither skipped nor repeated: one renewal for each dataset, in order.
    expect(puts().map((r) => r.path.split("/")[3])).toEqual(sets);
  });

  test("the cap counts attempts: a renewal that sends its PUT and is refused still counts", async () => {
    deadGrants(4);
    // Every PUT is refused, and leaves nothing: four attempts would be four requests to invite.
    github.put = { kind: "refuse", status: 422 };

    const { body } = await reconcile(
      { username: "c2r-person", apply: true, reinvite: true },
      { on: boundedApp({ maxRenewals: 2, deadlineMs: 60_000 }) },
    );

    expect(body).toMatchObject({ renewed: 0, renewals_attempted: 2, stopped: "renewal_cap" });
    expect(puts()).toHaveLength(2);
    expect(body.remaining).toBe(2);
  });

  test("the deadline: no dataset is started after it, and the rest are reported as remaining", async () => {
    const sets = deadGrants(4);
    // Each request takes 150 ms, so the first dataset's read and renewal outlast the 400 ms.
    github.delayMs = 150;

    const { status, body } = await reconcile(
      { username: "c2r-person", apply: true, reinvite: true },
      { on: boundedApp({ maxRenewals: 50, deadlineMs: 400 }) },
    );

    expect(status).toBe(200);
    expect(body.stopped).toBe("deadline");
    expect(body.remaining).toBeGreaterThan(0);
    expect((body.renewals_attempted ?? 0) + (body.remaining ?? 0)).toBeGreaterThanOrEqual(4);
    expect(puts().length).toBeLessThan(4);
    expect(github.requests.some((r) => r.path.includes(`/${sets[3]}/`))).toBe(false);
  }, 20_000);
});

describe("the deadline inside one dataset", () => {
  test("no renewal is started after it: the grants left are reported as not reached", async () => {
    const dataset = addDataset();
    const others = [1, 2].map((n) => {
      github.addUser(`c2r-other${n}-`, 930_100 + n);
      return addUser(`c2r-other${n}`, `c2r-other${n}-`);
    });
    for (const userId of [personId, ...others])
      grant(dataset, userId, { state: "absent", checkedAt: OLD });
    // The dataset's read and the owners read end at about 300 ms, inside the 400 ms; the first
    // renewal starts then and outlasts the deadline, so the second is never started.
    github.delayMs = 150;

    const { status, body } = await reconcile(
      { dataset_id: dataset, apply: true, reinvite: true },
      { on: boundedApp({ maxRenewals: 50, deadlineMs: 400 }) },
    );

    expect(status).toBe(200);
    expect(body).toMatchObject({ stopped: "deadline", renewals_attempted: 1, remaining: 1 });
    expect(puts()).toHaveLength(1);
    expect((body.grants ?? []).filter((g) => g.outcome === "not_reached")).toHaveLength(2);
  }, 20_000);
});

describe("a renewal is only for an approved account", () => {
  for (const status of ["pending", "revoked", "verified"]) {
    test(`status ${status}: reported, nothing sent, no permission written`, async () => {
      const dataset = addDataset();
      grant(dataset, personId, { state: "absent", checkedAt: OLD });
      db.query("UPDATE users SET status = ?, email_verified = ? WHERE id = ?").run(
        status,
        status === "pending" ? 0 : 1,
        personId,
      );
      db.query("DELETE FROM user_s3_permissions WHERE user_id = ?").run(personId);

      const dry = await reconcile({ dataset_id: dataset, reinvite: true });
      const applied = await reconcile({ dataset_id: dataset, apply: true, reinvite: true });

      expect(dry.body.would_renew).toBe(0);
      expect(applied.body).toMatchObject({ renewed: 0, renewals_attempted: 0 });
      expect(applied.body.grants).toMatchObject([
        { dataset_id: dataset, github_state: "absent", outcome: "account_not_active" },
      ]);
      expect(github.writes()).toEqual([]);
      expect(
        db.query("SELECT COUNT(*) AS n FROM user_s3_permissions WHERE user_id = ?").get(personId),
      ).toEqual({ n: 0 });
    });
  }
});

describe("the audit row of a call that throws", () => {
  test("what was done before the error is recorded, with the error", async () => {
    const sets = deadGrants(2);
    // The second dataset's stamp fails in the database, after the first was stamped and renewed.
    // (A renewal's own record is a batch too; it holds an INSERT, so it is not counted here.)
    let stamps = 0;
    const failing = wrapD1(
      realD1(db),
      () => {},
      (statements) => {
        if (statements.every((s) => s.sql.includes("SET github_state")) && ++stamps === 2) {
          throw new Error("D1_ERROR: stand-in failure of the second stamp");
        }
      },
    );

    const { status } = await reconcile(
      { username: "c2r-person", apply: true, reinvite: true },
      { d1: failing },
    );

    expect(status).toBe(500);
    const rows = audits();
    expect(rows).toHaveLength(1);
    const details = JSON.parse(rows[0]?.details ?? "{}") as Record<string, unknown>;
    expect(details).toMatchObject({
      ended_in_error: true,
      renewed: 1,
      dataset_ids: [sets[0]],
      remaining: 1,
    });
  });
});

describe("the cursor: a pass over more datasets than the limit", () => {
  /** GitHub reads of one dataset's collaborator list: one per time the route read the dataset. */
  const readsOf = (dataset: string) =>
    github.requests.filter(
      (r) => r.method === "GET" && r.path.includes(`/${dataset}/collaborators`),
    ).length;

  async function walk(extra: Record<string, unknown>, limit: number): Promise<Answer[]> {
    const answers: Answer[] = [];
    let after: string | null | undefined;
    // A bound on the loop, so a cursor that never advances fails here instead of hanging.
    for (let call = 0; call < 20; call++) {
      const { status, body } = await reconcile({
        username: "c2r-person",
        limit,
        ...extra,
        ...(after ? { after } : {}),
      });
      expect(status).toBe(200);
      answers.push(body);
      if ((body.remaining ?? 0) === 0) break;
      after = body.next_after;
    }
    return answers;
  }

  for (const [name, extra] of [
    ["a dry run", {}],
    ["with apply", { apply: true }],
  ] as const) {
    test(`${name} reaches remaining 0 in ceil(total / limit) calls, reading each dataset once`, async () => {
      const sets = deadGrants(5);
      const answers = await walk(extra, 2);

      expect(answers.map((a) => a.remaining)).toEqual([3, 1, 0]);
      expect(answers.map((a) => a.next_after)).toEqual([sets[1], sets[3], null]);
      expect(answers.flatMap((a) => (a.grants ?? []).map((g) => g.dataset_id))).toEqual(sets);
      for (const dataset of sets) expect(readsOf(dataset)).toBe(1);
      expect(github.writes()).toEqual([]);
    });
  }

  test("an after that is not a dataset id is refused before GitHub is asked", async () => {
    deadGrants(1);
    for (const after of ["../nm000001", "nm1", "NM050001", "", 7]) {
      const { status } = await reconcile({ username: "c2r-person", after });
      expect(status).toBe(400);
    }
    expect(github.requests).toEqual([]);
  });

  test("a renewal GitHub refuses is reported as github_refused for every grant", async () => {
    const sets = deadGrants(3);
    github.put = { kind: "refuse", status: 422 };

    const { status, body } = await reconcile({
      username: "c2r-person",
      apply: true,
      reinvite: true,
    });

    expect(status).toBe(200);
    expect(body.renewed).toBe(0);
    expect(puts()).toHaveLength(3);
    expect((body.grants ?? []).map((g) => [g.dataset_id, g.outcome])).toEqual(
      sets.map((d) => [d, "github_refused"]),
    );
  });
});

describe("where a call stops, the cursor stops", () => {
  test.each([false, true])(
    "a read cut short by the call's own deadline (apply=%s)",
    async (apply) => {
      const sets: string[] = [];
      for (let n = 0; n < 3; n++) {
        const dataset = addDataset();
        sets.push(dataset);
        grant(dataset, personId, { state: "pending", checkedAt: OLD });
        github.addInvitation(dataset, PERSON_LOGIN);
      }
      const [first, cut] = sets;
      github.onRequest = (request) => {
        github.delayMs = request.path.includes(`/${cut}/`) ? 1_000 : 0;
      };

      const { status, body } = await reconcile(
        { username: "c2r-person", apply },
        { on: boundedApp({ maxRenewals: 50, deadlineMs: 400 }) },
      );

      expect(status).toBe(200);
      expect(body).toMatchObject({
        stopped: "deadline",
        unavailable: [],
        unavailable_reasons: {},
        role_errors: 0,
        next_after: first,
        remaining: 2,
        grants: [
          { dataset_id: first, outcome: apply ? "stamped" : "read" },
          { dataset_id: cut, outcome: "not_reached" },
        ],
      });
      expect(github.writes()).toEqual([]);

      github.onRequest = undefined;
      github.delayMs = 0;
      const next = await reconcile({ username: "c2r-person", after: body.next_after });
      expect(next.body.grants?.[0]).toMatchObject({ dataset_id: cut, outcome: "read" });
      expect(next.body.remaining).toBe(0);
    },
    20_000,
  );

  test("owners that cannot be read stop the call before the first dead grant, and nothing is sent", async () => {
    const sets = deadGrants(3);
    github.listStatus.owners = 500;

    const { status, body } = await reconcile({
      username: "c2r-person",
      apply: true,
      reinvite: true,
    });

    expect(status).toBe(200);
    expect(body).toMatchObject({
      stopped: "github_unavailable",
      renewed: 0,
      renewals_attempted: 0,
    });
    expect(body.next_after ?? null).toBeNull();
    expect(body.remaining).toBe(3);
    expect(body.unavailable).toEqual([]);
    expect(puts()).toEqual([]);

    github.listStatus.owners = undefined;
    const again = await reconcile({ username: "c2r-person", apply: true, reinvite: true });
    expect(again.body).toMatchObject({ renewed: 3, remaining: 0, stopped: null });
    expect(puts().map((r) => r.path.split("/")[3])).toEqual(sets);
  });

  test.each([
    { status: 403, reason: "invitations_list_forbidden" },
    { status: 404, reason: "HTTP 404" },
    { status: null, reason: "collaborator_list_too_long" },
  ])(
    "a repeating list failure ($reason) advances the cursor and reports why",
    async ({ status, reason }) => {
      const sets = [addDataset(), addDataset(), addDataset()];
      const blocked = sets[1] as string;
      for (const dataset of sets) {
        grant(dataset, personId, { state: "pending", checkedAt: OLD });
        github.addInvitation(dataset, PERSON_LOGIN);
      }
      if (status === null) {
        github.fillInvitations(blocked, 500);
      } else {
        github.onRequest = (request) => {
          github.listStatus.invitations = request.path.includes(`/${blocked}/`)
            ? status
            : undefined;
        };
      }
      const before = columns();

      const { body } = await reconcile({ username: "c2r-person", limit: 2, apply: true });

      expect(body).toMatchObject({
        stopped: null,
        unavailable: [blocked],
        unavailable_reasons: { [blocked]: expect.stringContaining(reason) },
        next_after: blocked,
        remaining: 1,
        grants: [
          { dataset_id: sets[0], outcome: "stamped" },
          { dataset_id: blocked, outcome: "github_unavailable" },
        ],
      });
      expect(columns()[1]).toEqual(before[1]);
      expect(github.writes()).toEqual([]);
      const next = await reconcile({ username: "c2r-person", after: body.next_after, apply: true });
      expect(next.body.grants).toMatchObject([{ dataset_id: sets[2], outcome: "stamped" }]);
    },
  );

  test.each([429, 403, 503])(
    "a transient HTTP %s list failure stops before advancing the cursor",
    async (status) => {
      const first = addDataset();
      const blocked = addDataset();
      for (const dataset of [first, blocked]) {
        grant(dataset, personId, { state: "pending", checkedAt: OLD });
        github.addInvitation(dataset, PERSON_LOGIN);
      }
      if (status === 403) github.failHeaders = { "retry-after": "60" };
      github.onRequest = (request) => {
        github.failEverything = request.path.includes(`/${blocked}/invitations?`)
          ? status
          : undefined;
      };

      const { body } = await reconcile({ username: "c2r-person", apply: true });

      expect(body).toMatchObject({
        stopped: "github_unavailable",
        unavailable: [blocked],
        unavailable_reasons: {},
        next_after: first,
        remaining: 1,
      });
      expect(github.writes()).toEqual([]);
      github.onRequest = undefined;
      github.failEverything = undefined;
      const next = await reconcile({ username: "c2r-person", after: body.next_after, apply: true });
      expect(next.body.grants).toMatchObject([{ dataset_id: blocked, outcome: "stamped" }]);
    },
  );

  test("an incomplete listing keeps the cursor before that dataset", async () => {
    const sets: string[] = [];
    for (let n = 0; n < 3; n++) {
      const dataset = addDataset();
      sets.push(dataset);
      grant(dataset, personId, { state: "pending", checkedAt: OLD });
      github.addInvitation(dataset, PERSON_LOGIN);
    }
    github.onRequest = (r) => {
      github.garble.collaborators = r.path.includes(`/${sets[1]}/`);
    };

    const { body } = await reconcile({ username: "c2r-person", limit: 2 });

    expect(body.unavailable).toEqual([sets[1]]);
    expect(body).toMatchObject({
      stopped: "github_unavailable",
      remaining: 2,
      next_after: sets[0],
      role_errors: 1,
    });
    github.onRequest = undefined;
    github.garble.collaborators = false;
    const next = await reconcile({ username: "c2r-person", limit: 2, after: body.next_after });
    expect(next.body.grants?.map((g) => g.dataset_id)).toEqual(sets.slice(1));
    expect(next.body.remaining).toBe(0);
  });

  test.each([403, 429])(
    "a role PUT refusal (%s) stops before advancing past the dataset",
    async (status) => {
      const sets = [addDataset(), addDataset(), addDataset()];
      for (const dataset of sets) {
        grant(dataset, personId);
        github.addCollaborator(dataset, PERSON_LOGIN, "write");
      }
      db.query("UPDATE user_s3_permissions SET permission = 'read'").run();
      github.onRequest = (r) => {
        github.put = r.path.includes(`/${sets[1]}/`)
          ? { kind: "refuse", status }
          : { kind: "real" };
      };

      const { body } = await reconcile({ username: "c2r-person", apply: true });

      expect(body).toMatchObject({
        demoted: 1,
        role_errors: 1,
        stopped: "github_unavailable",
        remaining: 2,
        next_after: sets[0],
      });
      expect(puts().map((r) => r.path.split("/")[3])).toEqual(sets.slice(0, 2));
      github.onRequest = undefined;
      github.put = { kind: "real" };
      const next = await reconcile({ username: "c2r-person", apply: true, after: body.next_after });
      expect(next.body).toMatchObject({ demoted: 2, role_errors: 0, remaining: 0, stopped: null });
    },
  );

  test("a deadline during the role PUT leaves that dataset unfinished", async () => {
    const dataset = addDataset();
    grant(dataset, personId);
    github.addCollaborator(dataset, PERSON_LOGIN, "read");
    github.onRequest = (r) => {
      if (r.method === "PUT") github.delayMs = 1_000;
    };

    const { body } = await reconcile(
      { dataset_id: dataset, apply: true },
      { on: boundedApp({ maxRenewals: 50, deadlineMs: 400 }) },
    );

    expect(puts()).toHaveLength(1);
    expect(body).toMatchObject({
      role_errors: 1,
      stopped: "github_unavailable",
      remaining: 1,
      promoted: 0,
    });
  });

  test("an unreadable owners list records no role error when dev apply cannot reconcile roles", async () => {
    const dataset = addDataset("nm000200");
    grant(dataset, personId, { state: "absent", checkedAt: OLD });
    github.listStatus.owners = 500;

    const { status, body } = await reconcile(
      { dataset_id: dataset, apply: true },
      { environment: "development" },
    );

    expect(status).toBe(200);
    expect(body).toMatchObject({
      stopped: "github_unavailable",
      role_errors: 0,
      remaining: 1,
      grants: [{ dataset_id: dataset, outcome: "undetermined" }],
    });
    expect(github.writes()).toEqual([]);
  });

  test("owners unreadable during role planning leaves the dataset unfinished", async () => {
    const dataset = addDataset();
    grant(dataset, personId);
    github.addCollaborator(dataset, PERSON_LOGIN, "read");
    github.listStatus.owners = 403;

    const { body } = await reconcile({ dataset_id: dataset, apply: true });

    expect(body).toMatchObject({
      role_errors: 1,
      stopped: "github_unavailable",
      remaining: 1,
      promoted: 0,
    });
    expect(puts()).toEqual([]);
  });

  test("the role PUT cap leaves unapplied changes on the next page", async () => {
    const sets = [addDataset(), addDataset()];
    for (const dataset of sets) {
      grant(dataset, personId);
      github.addCollaborator(dataset, PERSON_LOGIN, "read");
    }
    const on = boundedApp({ maxRenewals: 50, maxRoleWrites: 1, deadlineMs: 60_000 });

    const request = { username: "c2r-person", apply: true };
    const { body } = await reconcile(request, { on });

    expect(body).toMatchObject({
      promoted: 1,
      stopped: "role_cap",
      remaining: 1,
      next_after: sets[0],
    });
    expect(puts()).toHaveLength(1);
    const next = await reconcile({ ...request, after: body.next_after }, { on });
    expect(next.body).toMatchObject({ promoted: 1, stopped: null, remaining: 0 });
    expect(puts()).toHaveLength(2);
  });

  test("a finished dataset after an unfinished one does not move the cursor", async () => {
    // The first dataset's renewal is never attempted (a cap of 0); the second has no repository
    // name, so it has nothing to read and is finished as it stands. The cursor must stay before
    // the first.
    const first = addDataset();
    const second = addDataset(nextTestDatasetId(), "nemarDatasets");
    grant(first, personId, { state: "absent", checkedAt: OLD });
    grant(second, personId, { state: "absent", checkedAt: OLD });

    const { body } = await reconcile(
      { username: "c2r-person", apply: true, reinvite: true },
      { on: boundedApp({ maxRenewals: 0, deadlineMs: 60_000 }) },
    );

    expect(body.stopped).toBe("renewal_cap");
    expect(body.remaining).toBe(2);
    expect(body.next_after ?? null).toBeNull();
    expect(puts()).toEqual([]);
  });

  test("every next_after is accepted as after, for each dataset id prefix", async () => {
    const sets = (["nm", "on", "xx"] as const).map((prefix) =>
      addDataset(nextTestDatasetId(prefix)),
    );
    for (const dataset of sets) grant(dataset, personId, { state: "pending", checkedAt: OLD });

    const seen: string[] = [];
    let after: string | null | undefined;
    for (let call = 0; call < 5; call++) {
      const { status, body } = await reconcile({
        username: "c2r-person",
        limit: 1,
        ...(after ? { after } : {}),
      });
      expect(status).toBe(200);
      seen.push(...(body.grants ?? []).map((g) => g.dataset_id));
      after = body.next_after;
      if (!after) break;
    }
    expect(seen).toEqual([...sets].sort());
  });
});
