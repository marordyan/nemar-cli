/**
 * The collaborator reconcile: the daily sweep, the listing's refresh, and the repository reconcile
 * (#2196, #2928; ADR "A collaborator grant records what GitHub confirmed").
 *
 * Three entry points, each the real one:
 *  - the sweep as the daily tick runs it: `runCollaboratorReconcile(env)`, the function `scheduled()`
 *    hands to `beat`, and twice through the Worker's own `scheduled()` on the daily cron (production
 *    and staging). Only twice, because one fire runs every other daily job as well, about 4 s each;
 *  - `GET /datasets/:id/collaborators` through the real router and `authMiddleware`;
 *  - the repository reconcile as every caller runs it: `resolveRepoCollaborators` from the ledger,
 *    then `reconcileCollaborators`.
 *
 * Real engine: every migration on bun:sqlite behind realD1, and the stateful GitHub stand-in on
 * 127.0.0.1 (helpers/github-collaborators-standin.ts) reached through `NEMAR_GITHUB_API_URL`. A
 * fence on `fetch` answers every other host 503, so no job of the daily tick reaches anything
 * real. Repositories are fixture dataset ids and every login ends in a hyphen, which GitHub issues
 * to nobody.
 *
 * The class guards: a read that did not complete writes nothing (not `absent`, not a time), and
 * the sweep never sends a PUT or a DELETE, in any case of this file.
 *
 * CI TIER: unit-pure. bun:sqlite in memory and a loopback stand-in; nothing is spawned.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { accountCopy } from "../../shared/contract/account-copy";
import { collaboratorListResponseSchema } from "../../shared/contract/collaborators";
import worker from "../src/index";
import { datasetRoutes } from "../src/routes/datasets";
import { reconcileCollaborators } from "../src/services/github/collaborators";
import {
  mirrorReconcileRemovals,
  resolveApprovedWriters,
  resolveRepoCollaborators,
} from "../src/services/repo-spec";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1, wrapD1 } from "./helpers/d1";
import { nextTestDatasetId } from "./helpers/fixture-ids";
import {
  type CollaboratorStandIn,
  startCollaboratorStandIn,
} from "./helpers/github-collaborators-standin";

const DAILY_CRON = "0 3 * * *";
const PAT = "collab-reconcile-standin-token";
const OWNER_KEY = "collabreconcile-owner-key-0123456789abcdef01234";
const CLI_VERSION = "0.10.70";
const SQLITE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
/** The daily tick's other jobs run against an empty database and a fenced network. */
const SETTLE_TIMEOUT_MS = 30_000;

let github: CollaboratorStandIn;
let db: Database;
let ownerId: number;
let offHost: string[] = [];
const realFetch = globalThis.fetch;
const original = { error: console.error, warn: console.warn, log: console.log };

beforeAll(() => {
  github = startCollaboratorStandIn(PAT);
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = github.url;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const host = new URL(req.url).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") {
      offHost.push(host);
      return Promise.resolve(new Response("refused by the test", { status: 503 }));
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  console.error = () => {};
  console.warn = () => {};
  console.log = () => {};
});

afterAll(() => {
  Object.assign(console, original);
  globalThis.fetch = realFetch;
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

function addDataset(): string {
  const id = nextTestDatasetId();
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, is_sandbox, visibility, status)
     VALUES (?, 'Reconcile Fixture', ?, ?, 0, 'private', 'active')`,
  ).run(id, ownerId, `nemarDatasets/${id}`);
  return id;
}

interface Stamp {
  state?: string | null;
  checkedAt?: string | null;
  userId?: number | null;
  login?: string | null;
  invitationId?: number | null;
}

function grant(dataset: string, userId: number, stamp: Stamp = {}): void {
  db.query(
    `INSERT INTO dataset_collaborators
       (dataset_id, user_id, granted_by, access_type, granted_at,
        github_state, github_checked_at, github_user_id, github_login, github_invitation_id)
     SELECT id, ?, ?, 'invited', '2026-09-01 10:00:00', ?, ?, ?, ?, ? FROM datasets WHERE dataset_id = ?`,
  ).run(
    userId,
    ownerId,
    stamp.state ?? null,
    stamp.checkedAt ?? null,
    stamp.userId ?? null,
    stamp.login ?? null,
    stamp.invitationId ?? null,
    dataset,
  );
  db.query(
    "INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by) VALUES (?, ?, 'read_write', ?)",
  ).run(userId, dataset, ownerId);
}

interface Row {
  github_state: string | null;
  github_checked_at: string | null;
  github_invitation_id: number | null;
  github_invited_at: string | null;
  github_user_id: number | null;
  github_login: string | null;
}

function row(dataset: string, userId: number): Row {
  const r = db
    .query<Row, [string, number]>(
      `SELECT dc.github_state, dc.github_checked_at, dc.github_invitation_id, dc.github_invited_at,
              dc.github_user_id, dc.github_login
         FROM dataset_collaborators dc JOIN datasets d ON d.id = dc.dataset_id
        WHERE d.dataset_id = ? AND dc.user_id = ?`,
    )
    .get(dataset, userId);
  if (!r) throw new Error(`no collaborator row for ${dataset}`);
  return r;
}

/** Everything a sweep may not change: who holds a grant, and who may upload. */
function grantsAndPermissions(): unknown {
  return {
    grants: db
      .query(
        "SELECT dataset_id, user_id, granted_by, access_type, granted_at FROM dataset_collaborators ORDER BY 1, 2",
      )
      .all(),
    s3: db
      .query("SELECT user_id, s3_prefix, permission FROM user_s3_permissions ORDER BY 1, 2")
      .all(),
  };
}

function env(environment: string): Bindings {
  return { DB: realD1(db), ENVIRONMENT: environment, GITHUB_ADMIN_PAT: PAT } as Bindings;
}

/** Fire the daily tick through the Worker's own `scheduled()` and wait for all it handed out. */
async function fireDaily(environment: string): Promise<void> {
  const handed: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void handed.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  const event = { cron: DAILY_CRON, scheduledTime: Date.now() } as ScheduledEvent;
  await worker.scheduled(event, env(environment), ctx);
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

/** The job itself, as `scheduled()` calls it: no options. */
async function sweep(environment = "production") {
  const { runCollaboratorReconcile } = await import("../src/services/collaborator-reconcile");
  return runCollaboratorReconcile(env(environment));
}

/** The sweep's own GitHub traffic: the two lists of a dataset repository. */
function grantReads(dataset?: string): string[] {
  return github.requests
    .filter((r) => /\/(collaborators|invitations)(\?|$)/.test(r.path))
    .filter((r) => !dataset || r.path.includes(`/${dataset}/`))
    .map((r) => `${r.method} ${r.path}`);
}

function heartbeat(): { last_outcome: string | null } | null {
  return db
    .query<{ last_outcome: string | null }, []>(
      "SELECT last_outcome FROM job_heartbeats WHERE job_id = 'collaborator-reconcile'",
    )
    .get();
}

beforeEach(() => {
  github.reset();
  offHost = [];
  db = freshDb();
  ownerId = addUser("c2-owner", "c2-owner-");
});

afterEach(() => {
  // The class guard of the whole file: nothing here may send GitHub a write.
  if (!allowWrites) expect(github.writes()).toEqual([]);
  allowWrites = false;
});
/** Set by the one group whose subject IS a write (the repository reconcile). */
let allowWrites = false;

describe("the daily sweep in production", () => {
  test("through scheduled(): a pending grant that GitHub now shows accepted, expired and gone is stamped as each", async () => {
    const accepted = addUser("c2-accepted", "c2-accepted-");
    const expired = addUser("c2-expired", "c2-expired-");
    const gone = addUser("c2-gone", "c2-gone-");
    github.addUser("c2-accepted-", 910_001);
    github.addUser("c2-expired-", 910_002);
    github.addUser("c2-gone-", 910_003);
    const dataset = addDataset();
    for (const [userId, githubId] of [
      [accepted, 910_001],
      [expired, 910_002],
      [gone, 910_003],
    ] as const) {
      grant(dataset, userId, {
        state: "pending",
        checkedAt: "2026-11-01 00:00:00",
        userId: githubId,
        invitationId: 6_000,
      });
    }
    github.addCollaborator(dataset, "c2-accepted-");
    const expiredInvitation = github.addInvitation(dataset, "c2-expired-", {
      expired: true,
      createdAt: "2026-11-02T03:04:05Z",
    });
    const before = grantsAndPermissions();

    await fireDaily("production");

    expect(row(dataset, accepted)).toMatchObject({
      github_state: "accepted",
      github_invitation_id: null,
      github_user_id: 910_001,
      github_login: "c2-accepted-",
    });
    expect(row(dataset, expired)).toMatchObject({
      github_state: "expired",
      github_invitation_id: expiredInvitation,
      github_invited_at: "2026-11-02 03:04:05",
      github_user_id: 910_002,
    });
    // Gone: the recorded account id stays, since it says who the grant was confirmed for.
    expect(row(dataset, gone)).toMatchObject({
      github_state: "absent",
      github_invitation_id: null,
      github_user_id: 910_003,
    });
    for (const userId of [accepted, expired, gone]) {
      expect(row(dataset, userId).github_checked_at).toMatch(SQLITE_TIME);
      expect(row(dataset, userId).github_checked_at).not.toBe("2026-11-01 00:00:00");
    }
    // One read of each list for the whole dataset, however many rows it has.
    expect(grantReads(dataset)).toHaveLength(2);
    expect(grantsAndPermissions()).toEqual(before);
    expect(github.invitations(dataset)).toHaveLength(1);
    expect(heartbeat()?.last_outcome).toBe("ok");
  }, 40_000);

  test("a renamed login is followed by its account id", async () => {
    const person = addUser("c2-renamed", "c2-old-name-");
    github.addUser("c2-old-name-", 910_010);
    const dataset = addDataset();
    grant(dataset, person, { state: "pending", userId: 910_010, login: "c2-old-name-" });
    github.addCollaborator(dataset, "c2-old-name-");
    github.renameUser("c2-old-name-", "c2-new-name-");
    // A stranger now holds the old login, with an open invitation of their own.
    github.addUser("c2-old-name-", 910_011);
    github.addInvitation(dataset, "c2-old-name-");

    await sweep();

    expect(row(dataset, person)).toMatchObject({
      github_state: "accepted",
      github_user_id: 910_010,
      github_login: "c2-new-name-",
    });
  });

  test("a collaborator list that answers 500 changes no column, the time included", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_020);
    const dataset = addDataset();
    const stamp = {
      state: "pending",
      checkedAt: "2026-11-01 00:00:00",
      userId: 910_020,
      login: "c2-person-",
      invitationId: 6_100,
    };
    grant(dataset, person, stamp);
    const before = row(dataset, person);
    github.listStatus.collaborators = 500;

    // Every dataset the run tried was unreadable: that is a failed run, not a quiet one, and a
    // rejection is what the heartbeat ledger records as a failure.
    await expect(sweep()).rejects.toThrow();

    expect(row(dataset, person)).toEqual(before);
    expect(grantReads(dataset).length).toBeGreaterThan(0);
  });

  test("an invitation list cut before its last page changes no column: half a list is no list", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_030);
    const dataset = addDataset();
    grant(dataset, person, { state: "pending", checkedAt: "2026-11-01 00:00:00", userId: 910_030 });
    // The person's invitation is on page 2, which is never served. Page 1 alone says "absent".
    github.addInvitation(dataset, "c2-person-");
    github.fillInvitations(dataset, 100);
    github.cutAfterFirstPage.invitations = true;
    const before = row(dataset, person);

    await expect(sweep()).rejects.toThrow("could not be read");

    expect(row(dataset, person)).toEqual(before);
    expect(grantReads(dataset).some((r) => r.includes("page=2"))).toBe(true);
  });

  test("one unreadable repository does not stop the others, and the run is not a failure", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_040);
    const readable = addDataset();
    const garbled = addDataset();
    grant(readable, person);
    grant(garbled, person, { state: "pending", checkedAt: "2026-10-01 00:00:00" });
    github.addCollaborator(readable, "c2-person-");
    // The stand-in garbles a list for every repository, so the readable one is given its own run.
    github.onRequest = (r) => {
      github.garble.invitations = r.path.includes(`/${garbled}/`);
    };
    const before = row(garbled, person);

    const result = await sweep();

    expect(result).toMatchObject({ status: "ok", datasets: 2, unavailable: 1 });
    expect(row(garbled, person)).toEqual(before);
    expect(row(readable, person).github_state).toBe("accepted");
  });

  test("a person with no GitHub handle is skipped and stays unchecked", async () => {
    const noHandle = addUser("c2-nohandle", null);
    const withHandle = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_050);
    const dataset = addDataset();
    const onlyNoHandle = addDataset();
    grant(dataset, noHandle);
    grant(dataset, withHandle);
    grant(onlyNoHandle, noHandle);

    await sweep();

    expect(row(dataset, noHandle)).toEqual({
      github_state: null,
      github_checked_at: null,
      github_invitation_id: null,
      github_invited_at: null,
      github_user_id: null,
      github_login: null,
    });
    expect(row(dataset, withHandle).github_state).toBe("absent");
    // A dataset with nobody to check is never read at all.
    expect(grantReads(onlyNoHandle)).toEqual([]);
  });

  test("a removed account's grant is not checked", async () => {
    const removed = addUser("c2-removed", "c2-removed-");
    db.query("UPDATE users SET deleted_at = datetime('now') WHERE id = ?").run(removed);
    const dataset = addDataset();
    grant(dataset, removed);

    await sweep();

    expect(grantReads(dataset)).toEqual([]);
    expect(row(dataset, removed).github_checked_at).toBeNull();
  });

  test("an invitation that matches no grant is counted and left where it is", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_060);
    github.addUser("c2-stray-", 910_061);
    const dataset = addDataset();
    grant(dataset, person);
    github.addCollaborator(dataset, "c2-person-");
    const stray = github.addInvitation(dataset, "c2-stray-");
    const lines: string[] = [];
    console.log = (...args: unknown[]) => void lines.push(args.join(" "));
    console.error = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      await sweep();
    } finally {
      console.log = () => {};
      console.error = () => {};
    }

    expect(github.invitations(dataset).map((i) => i.id)).toEqual([stray]);
    const line = lines.find((l) => l.includes("[collaborator-reconcile]"));
    expect(line).toMatch(/stray_invitations=1\b/);
    expect(line).toMatch(/accepted=1\b/);
    // Counts only: no login, no address, in any line the job wrote.
    const own = lines.filter((l) => l.includes("[collaborator-reconcile]")).join("\n");
    expect(own).not.toContain("c2-person-");
    expect(own).not.toContain("c2-stray-");
    expect(own).not.toContain("@");
  });

  test("more datasets than the run's cap: half never-checked, half the oldest, the rest untouched", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_070);
    // 60 never-checked datasets and 60 checked ones. Never-checked would fill the run alone, and
    // an unreadable one stays never-checked for good, so they get at most half of it.
    const fresh: string[] = [];
    const checked: string[] = [];
    for (let n = 0; n < 60; n++) fresh.push(addDataset());
    for (let n = 0; n < 60; n++) checked.push(addDataset());
    for (const dataset of fresh) grant(dataset, person);
    checked.forEach((dataset, n) => {
      // The LAST ones seeded are the oldest checks, so the order is by time and not by id.
      const at = new Date(Date.UTC(2026, 7, 1) + (60 - n) * 86_400_000).toISOString().slice(0, 10);
      grant(dataset, person, { state: "pending", checkedAt: `${at} 00:00:00` });
    });

    // Every D1 query of the run, a batch as one: the tick shares 1,000 with every other daily job.
    let d1Queries = 0;
    const { runCollaboratorReconcile } = await import("../src/services/collaborator-reconcile");
    const result = await runCollaboratorReconcile({
      ...env("production"),
      DB: wrapD1(
        realD1(db),
        () => void d1Queries++,
        () => void d1Queries++,
      ),
    });

    // Two candidate selects, two selects of rows (chunks of 50), one of the collaborators'
    // accounts, one batch a dataset.
    expect(d1Queries).toBe(105);
    expect(result).toMatchObject({ status: "ok", datasets: 100, unavailable: 0, stopped: "done" });
    const done = (ids: string[]) => ids.filter((id) => row(id, person).github_state === "absent");
    expect(done(fresh)).toEqual(fresh.slice(0, 50));
    expect(done(checked)).toEqual(checked.slice(10));
    for (const dataset of [...fresh.slice(50), ...checked.slice(0, 10)]) {
      expect(grantReads(dataset)).toEqual([]);
    }
    // Two pages a dataset, and one read of the organization's owners for the whole run.
    expect(grantReads()).toHaveLength(200);
    expect(github.requests.filter((r) => r.path.startsWith("/orgs/"))).toHaveLength(1);
    expect(result).toMatchObject({ github_requests: 201 });
  }, 30_000);

  test("with no checked dataset waiting, never-checked ones take the whole run", async () => {
    const { runCollaboratorReconcile } = await import("../src/services/collaborator-reconcile");
    const person = addUser("c2-person", "c2-person-");
    const sets = [addDataset(), addDataset(), addDataset(), addDataset()];
    for (const dataset of sets) grant(dataset, person);

    const result = await runCollaboratorReconcile(env("production"), { maxDatasets: 4 });

    expect(result).toMatchObject({ datasets: 4 });
  });

  test("a dataset that is not active, or has no repository, is not read", async () => {
    const person = addUser("c2-person", "c2-person-");
    const archived = addDataset();
    const noRepo = addDataset();
    grant(archived, person);
    grant(noRepo, person);
    db.query("UPDATE datasets SET status = 'archived' WHERE dataset_id = ?").run(archived);
    db.query("UPDATE datasets SET github_repo = NULL WHERE dataset_id = ?").run(noRepo);

    const result = await sweep();

    expect(result).toMatchObject({ status: "ok", datasets: 0 });
    expect(github.requests).toEqual([]);
  });

  test("an organization owner, who is in neither list, is stamped accepted and not absent", async () => {
    const owner = addUser("c2-orgowner", "c2-orgowner-");
    const plain = addUser("c2-person", "c2-person-");
    github.addUser("c2-orgowner-", 910_300);
    github.addOrgOwner("c2-orgowner-");
    const dataset = addDataset();
    // As the invite records an owner: accepted, and no account id.
    grant(dataset, owner, { state: "accepted", checkedAt: "2026-11-01 00:00:00" });
    grant(dataset, plain, { state: "accepted", checkedAt: "2026-11-01 00:00:00" });

    await sweep();

    expect(row(dataset, owner)).toMatchObject({ github_state: "accepted", github_user_id: null });
    expect(row(dataset, owner).github_checked_at).not.toBe("2026-11-01 00:00:00");
    expect(row(dataset, plain).github_state).toBe("absent");
  });

  test("the owners list unreadable: no row is stamped absent, with or without a recorded account", async () => {
    const maybeOwner = addUser("c2-orgowner", "c2-orgowner-");
    const known = addUser("c2-person", "c2-person-");
    const present = addUser("c2-present", "c2-present-");
    github.addUser("c2-present-", 910_311);
    const dataset = addDataset();
    grant(dataset, maybeOwner, { state: "accepted", checkedAt: "2026-11-01 00:00:00" });
    grant(dataset, known, { state: "pending", checkedAt: "2026-11-01 00:00:00", userId: 910_310 });
    grant(dataset, present, { state: "pending", checkedAt: "2026-11-01 00:00:00" });
    github.addCollaborator(dataset, "c2-present-");
    github.listStatus.owners = 502;
    const before = row(dataset, maybeOwner);
    const knownBefore = row(dataset, known);

    const result = await sweep();

    // It may be an owner's row, and nothing read says otherwise: every column as it was.
    expect(row(dataset, maybeOwner)).toEqual(before);
    // The same for a recorded account: it can have become an owner since, and `absent` here would
    // be a verdict that a failed read contributed to.
    expect(row(dataset, known)).toEqual(knownBefore);
    // What the two lists DID show is stamped.
    expect(row(dataset, present).github_state).toBe("accepted");
    expect(result).toMatchObject({ status: "ok", undetermined: 2, unavailable: 0 });
    // Asked once for the run, not once per row or per dataset.
    expect(github.requests.filter((r) => r.path.startsWith("/orgs/")).length).toBeLessThanOrEqual(
      2,
    );
  });

  test("an owner is recognized whatever the case of the handle on the profile and of GitHub's login", async () => {
    const byHandle = addUser("c2-orgowner", "c2-OrgOwner-");
    const byId = addUser("c2-orgowner2", "c2-orgowner2-");
    github.addUser("C2-orgowner-", 910_340);
    github.addUser("C2-OrgOwner2-", 910_341);
    github.addOrgOwner("C2-orgowner-");
    github.addOrgOwner("C2-OrgOwner2-");
    const dataset = addDataset();
    grant(dataset, byHandle);
    // Once a direct collaborator, recorded by id, an owner since.
    grant(dataset, byId, { state: "accepted", userId: 910_341, login: "c2-orgowner2-" });

    await sweep();

    expect(row(dataset, byHandle).github_state).toBe("accepted");
    expect(row(dataset, byId)).toMatchObject({ github_state: "accepted", github_user_id: 910_341 });
  });

  test("an invitations list that answers 403 (no permission to list them): nothing stamped, the run fails", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_350);
    const sets = [addDataset(), addDataset()];
    for (const dataset of sets) {
      grant(dataset, person, { state: "pending", checkedAt: "2026-11-01 00:00:00" });
      // On the repository, and still not stamped: half a read is no read.
      github.addCollaborator(dataset, "c2-person-");
    }
    github.listStatus.invitations = 403;
    const before = sets.map((dataset) => row(dataset, person));

    await expect(sweep()).rejects.toThrow("could not be read");

    expect(sets.map((dataset) => row(dataset, person))).toEqual(before);
  });

  test("a run stops before the dataset whose rows would pass the row budget", async () => {
    const { runCollaboratorReconcile } = await import("../src/services/collaborator-reconcile");
    const people = [0, 1, 2].map((n) => addUser(`c2-p${n}`, `c2-p${n}-`));
    const first = addDataset();
    const second = addDataset();
    for (const userId of people)
      grant(first, userId, { state: "pending", checkedAt: "2026-11-01 00:00:00" });
    for (const userId of people)
      grant(second, userId, { state: "pending", checkedAt: "2026-11-02 00:00:00" });

    const result = await runCollaboratorReconcile(env("production"), { maxRows: 4 });

    expect(result).toMatchObject({ status: "ok", datasets: 1, stopped: "row_budget" });
    expect(grantReads(second)).toEqual([]);
    // A dataset with more rows than the whole budget is still done, alone: it cannot block the queue.
    const alone = await runCollaboratorReconcile(env("production"), { maxRows: 2 });
    expect(alone).toMatchObject({ datasets: 1, stopped: "row_budget" });
    expect(row(second, people[0] as number).github_state).toBe("absent");
  });

  test("an unreadable dataset spends none of the row budget: the readable ones behind it are done", async () => {
    const { runCollaboratorReconcile } = await import("../src/services/collaborator-reconcile");
    const person = addUser("c2-person", "c2-person-");
    const unreadable = addDataset();
    const first = addDataset();
    const second = addDataset();
    // The unreadable one is the oldest check, so it is at the head of the queue every night.
    grant(unreadable, person, { state: "pending", checkedAt: "2026-10-01 00:00:00" });
    grant(first, person, { state: "pending", checkedAt: "2026-11-01 00:00:00" });
    grant(second, person, { state: "pending", checkedAt: "2026-11-02 00:00:00" });
    github.onRequest = (r) => {
      github.garble.invitations = r.path.includes(`/${unreadable}/`);
    };

    const result = await runCollaboratorReconcile(env("production"), { maxRows: 2 });

    expect(result).toMatchObject({ status: "ok", datasets: 3, unavailable: 1, stopped: "done" });
    expect(row(first, person).github_state).toBe("absent");
    expect(row(second, person).github_state).toBe("absent");
    expect(row(unreadable, person).github_checked_at).toBe("2026-10-01 00:00:00");
  });

  test("rows left undetermined put the run's line at error level", async () => {
    const person = addUser("c2-person", "c2-person-");
    const dataset = addDataset();
    grant(dataset, person);
    const errors: string[] = [];
    const logs: string[] = [];
    console.error = (...args: unknown[]) => void errors.push(args.join(" "));
    console.log = (...args: unknown[]) => void logs.push(args.join(" "));
    try {
      await sweep();
      github.listStatus.owners = 502;
      db.query(
        "UPDATE dataset_collaborators SET github_state = NULL, github_checked_at = NULL",
      ).run();
      await sweep();
    } finally {
      console.error = () => {};
      console.log = () => {};
    }
    const summary = (lines: string[]) => lines.filter((l) => /\bdatasets=1\b/.test(l));
    // The clean run's line is routine; the run whose owners read failed is not.
    expect(summary(logs)).toHaveLength(1);
    expect(summary(logs)[0]).toMatch(/undetermined=0\b/);
    expect(summary(errors)).toHaveLength(1);
    expect(summary(errors)[0]).toMatch(/undetermined=1\b/);
  });

  test("a collaborator on the repository without push is stamped accepted, and counted apart", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_320);
    const dataset = addDataset();
    grant(dataset, person);
    github.addCollaborator(dataset, "c2-person-", "read");

    const result = await sweep();

    expect(row(dataset, person)).toMatchObject({
      github_state: "accepted",
      github_user_id: 910_320,
      github_login: "c2-person-",
    });
    expect(result).toMatchObject({ accepted_below_tier: 1 });
    // Stamped, so it does not stay first in line for every run after this one.
    expect(row(dataset, person).github_checked_at).toMatch(SQLITE_TIME);
  });

  test("the owner's identity is not read: an invitation for the owner is counted like any other", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-owner-", 910_330);
    const dataset = addDataset();
    grant(dataset, person);
    github.addInvitation(dataset, "c2-owner-");
    const statements: string[] = [];
    const { runCollaboratorReconcile } = await import("../src/services/collaborator-reconcile");

    const result = await runCollaboratorReconcile({
      ...env("production"),
      DB: wrapD1(
        realD1(db),
        (sql) => void statements.push(sql),
        (batch) => void statements.push(...batch.map((s) => s.sql)),
      ),
    });

    // The owner has no collaborator row, so nothing matches the invitation; telling it apart
    // would take reading who the owner is, which an anonymous deposit must not allow.
    expect(result).toMatchObject({ stray_invitations: 1 });
    expect(statements.length).toBeGreaterThan(3);
    for (const sql of statements) expect(sql).not.toMatch(/owner_user_id/);
  });

  test("five unreadable repositories in a row end the run: GitHub is down", async () => {
    const person = addUser("c2-person", "c2-person-");
    const sets: string[] = [];
    for (let n = 0; n < 8; n++) {
      const dataset = addDataset();
      sets.push(dataset);
      grant(dataset, person);
    }
    github.listStatus.invitations = 503;

    await expect(sweep()).rejects.toThrow("could not be read");

    expect(new Set(grantReads().map((r) => r.split("/")[3])).size).toBe(5);
    for (const dataset of sets) expect(row(dataset, person).github_checked_at).toBeNull();
  }, 30_000);
});

describe("the sweep's own budget", () => {
  test("three datasets and a budget of two: the oldest two are done, the third is untouched", async () => {
    const { runCollaboratorReconcile } = await import("../src/services/collaborator-reconcile");
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_080);
    const oldest = addDataset();
    const middle = addDataset();
    const newest = addDataset();
    grant(newest, person, { state: "pending", checkedAt: "2026-11-03 00:00:00" });
    grant(oldest, person, { state: "pending", checkedAt: "2026-11-01 00:00:00" });
    grant(middle, person, { state: "pending", checkedAt: "2026-11-02 00:00:00" });

    const result = await runCollaboratorReconcile(env("production"), { maxDatasets: 2 });

    expect(result).toMatchObject({ status: "ok", datasets: 2, unavailable: 0 });
    expect(row(oldest, person).github_state).toBe("absent");
    expect(row(middle, person).github_state).toBe("absent");
    expect(row(newest, person)).toMatchObject({
      github_state: "pending",
      github_checked_at: "2026-11-03 00:00:00",
    });
    expect(grantReads(newest)).toEqual([]);
  });

  test("a request budget smaller than the next dataset's worst case stops the run before it", async () => {
    const { runCollaboratorReconcile } = await import("../src/services/collaborator-reconcile");
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_090);
    const first = addDataset();
    const second = addDataset();
    grant(first, person, { state: "pending", checkedAt: "2026-11-01 00:00:00" });
    grant(second, person, { state: "pending", checkedAt: "2026-11-02 00:00:00" });

    const result = await runCollaboratorReconcile(env("production"), { maxGithubRequests: 11 });

    // The first dataset is read (2 pages, and one for the owners); 8 are left, fewer than the 10
    // a repository can cost at worst, so the second is not started.
    expect(result).toMatchObject({ status: "ok", datasets: 1, stopped: "request_budget" });
    expect(grantReads(second)).toEqual([]);
    expect(row(second, person).github_checked_at).toBe("2026-11-02 00:00:00");
  });
});

describe("the daily sweep outside production", () => {
  test("through scheduled() on staging: GitHub receives no request and no row changes", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_100);
    const dataset = addDataset();
    grant(dataset, person);
    github.addCollaborator(dataset, "c2-person-");

    await fireDaily("staging");

    expect(grantReads()).toEqual([]);
    expect(row(dataset, person).github_checked_at).toBeNull();
    expect(heartbeat()).toBeNull();
  }, 40_000);

  test("the job refuses on its own, before any read, whoever calls it", async () => {
    const { runCollaboratorReconcile } = await import("../src/services/collaborator-reconcile");
    const person = addUser("c2-person", "c2-person-");
    const dataset = addDataset();
    grant(dataset, person);
    for (const environment of ["development", "staging", "test", "", undefined, "prod"]) {
      const result = await runCollaboratorReconcile({
        ...env("test"),
        ENVIRONMENT: environment,
      } as Bindings);
      expect(result).toMatchObject({ status: "skipped" });
    }
    expect(github.requests).toEqual([]);
    expect(row(dataset, person).github_checked_at).toBeNull();
  });
});

describe("GET /datasets/:id/collaborators refreshes what it shows", () => {
  let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

  beforeEach(async () => {
    app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    app.route("/datasets", datasetRoutes);
    db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
      ownerId,
      await hashApiKey(OWNER_KEY),
      OWNER_KEY.slice(0, 8),
    );
  });

  interface Listing {
    collaborators: Array<Row & { username: string }>;
    count: number;
    github_state_stale?: boolean;
  }

  async function list(dataset: string): Promise<{ status: number; body: Listing }> {
    const res = await app.request(
      `/datasets/${dataset}/collaborators`,
      { headers: { "X-CLI-Version": CLI_VERSION, Authorization: `Bearer ${OWNER_KEY}` } },
      env("test"),
    );
    return { status: res.status, body: (await res.json()) as Listing };
  }

  test("a stamp older than ten minutes is refreshed before the list is returned", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_200);
    const dataset = addDataset();
    grant(dataset, person, { state: "pending", checkedAt: "2026-11-01 00:00:00", userId: 910_200 });
    github.addCollaborator(dataset, "c2-person-");

    const { status, body } = await list(dataset);

    expect(status).toBe(200);
    expect(body.github_state_stale).toBe(false);
    expect(body.collaborators[0]).toMatchObject({
      username: "c2-person",
      github_state: "accepted",
      github_login: "c2-person-",
    });
    expect(body.collaborators[0]?.github_checked_at).toMatch(SQLITE_TIME);
    expect(row(dataset, person).github_state).toBe("accepted");
    expect(grantReads(dataset)).toHaveLength(2);
  });

  test("a never-checked row is refreshed", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("c2-person-", 910_210);
    const dataset = addDataset();
    grant(dataset, person);
    github.addInvitation(dataset, "c2-person-", { createdAt: "2026-12-01T08:00:00Z" });

    const { body } = await list(dataset);

    expect(body.collaborators[0]).toMatchObject({
      github_state: "pending",
      github_invited_at: "2026-12-01 08:00:00",
    });
  });

  test("a stamp under ten minutes old is returned as stored, with no request to GitHub", async () => {
    const person = addUser("c2-person", "c2-person-");
    const dataset = addDataset();
    grant(dataset, person, { state: "pending" });
    db.query(
      "UPDATE dataset_collaborators SET github_checked_at = datetime('now', '-5 minutes')",
    ).run();

    const { body } = await list(dataset);

    expect(body.collaborators[0]?.github_state).toBe("pending");
    expect(body.github_state_stale).toBe(false);
    expect(github.requests).toEqual([]);
  });

  test("a list of people with no handle asks GitHub nothing, every time", async () => {
    const noHandle = addUser("c2-nohandle", null);
    const dataset = addDataset();
    grant(dataset, noHandle);

    const { status, body } = await list(dataset);

    expect(status).toBe(200);
    expect(body.collaborators[0]?.github_state).toBeNull();
    expect(github.requests).toEqual([]);
  });

  test("GitHub unavailable: the stored values, the stale flag, and still 200", async () => {
    const person = addUser("c2-person", "c2-person-");
    const dataset = addDataset();
    grant(dataset, person, { state: "pending", checkedAt: "2026-11-01 00:00:00" });
    github.listStatus.invitations = 503;

    const { status, body } = await list(dataset);

    expect(status).toBe(200);
    expect(body.github_state_stale).toBe(true);
    expect(body.count).toBe(1);
    expect(body.collaborators[0]).toMatchObject({
      github_state: "pending",
      github_checked_at: "2026-11-01 00:00:00",
    });
    expect(row(dataset, person).github_checked_at).toBe("2026-11-01 00:00:00");
  });
});

describe("the listing while GitHub is down", () => {
  let app: Hono<{ Bindings: Bindings; Variables: Variables }>;
  let dataset: string;
  let person: number;

  beforeEach(async () => {
    app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    app.route("/datasets", datasetRoutes);
    db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
      ownerId,
      await hashApiKey(OWNER_KEY),
      OWNER_KEY.slice(0, 8),
    );
    person = addUser("c2-person", "c2-person-");
    dataset = addDataset();
    grant(dataset, person, { state: "pending", checkedAt: "2026-11-01 00:00:00" });
  });

  async function list(bindings: Bindings = env("test")) {
    const res = await app.request(
      `/datasets/${dataset}/collaborators`,
      { headers: { "X-CLI-Version": CLI_VERSION, Authorization: `Bearer ${OWNER_KEY}` } },
      bindings,
    );
    expect(res.status).toBe(200);
    // As a client reads it: through the contract.
    return collaboratorListResponseSchema.parse(await res.json());
  }

  /** Two listings in a row: both stale, the note shown, and the second asks GitHub nothing. */
  async function staleAndThenQuiet(): Promise<void> {
    const first = await list();
    const asked = github.requests.length;
    const second = await list();

    expect(asked).toBeGreaterThan(0);
    expect(github.requests.length).toBe(asked);
    for (const body of [first, second]) {
      expect(body.github_state_stale).toBe(true);
      expect(body.github_state_note).toBe(accountCopy("collaborator.github.stale_note"));
      expect(body.collaborators[0]).toMatchObject({
        github_state: "pending",
        github_checked_at: "2026-11-01 00:00:00",
      });
    }
  }

  test("a list answering 500: stale, and a second listing within the retry window asks nothing", async () => {
    github.listStatus.collaborators = 500;
    await staleAndThenQuiet();
  });

  test("the invitations list answering 403: the same", async () => {
    github.addUser("c2-person-", 910_400);
    github.addCollaborator(dataset, "c2-person-");
    github.listStatus.invitations = 403;
    await staleAndThenQuiet();
  });

  test("the owners list answering 502: the row is not refreshed, so the listing is stale and waits", async () => {
    // Both repository lists are readable and show nobody, so the row's state hangs on the owners.
    github.listStatus.owners = 502;
    await staleAndThenQuiet();
  });

  test("a token that cannot be minted: stale, and the same wait before the next try", async () => {
    const noToken = { ...env("test"), GITHUB_ADMIN_PAT: undefined } as unknown as Bindings;

    const first = await list(noToken);
    // The token works again; the window armed by the failure still holds.
    const second = await list();

    expect(first.github_state_stale).toBe(true);
    expect(second.github_state_stale).toBe(true);
    expect(github.requests).toEqual([]);
  });

  test("a backend from before the field existed is read as not stale", () => {
    const old = collaboratorListResponseSchema.parse({
      dataset_id: dataset,
      collaborators: [],
      count: 0,
    });
    expect(old.github_state_stale).toBe(false);
  });
});

describe("the repository reconcile no longer undoes a refused handle (#2928)", () => {
  /** As upload finalize, publication, visibility and the fleet run it: resolve, reconcile, mirror. */
  async function reconcile(dataset: string) {
    allowWrites = true;
    // The owner already holds maintain, so every write below is about the collaborator.
    github.addUser("c2-owner-", 920_000);
    github.addCollaborator(dataset, "c2-owner-", "maintain");
    const d1 = realD1(db);
    const ledger = await resolveRepoCollaborators(d1, dataset);
    const result = await reconcileCollaborators(
      { repo: dataset, visibility: "private", ...ledger },
      PAT,
    );
    await mirrorReconcileRemovals(d1, dataset, result);
    return result;
  }
  const puts = () =>
    github
      .writes()
      .filter((r) => r.method === "PUT")
      .map((r) => r.path.split("/").pop());

  test("the repository reconcile uses the dataset tier and preserves direct roles when it is missing", async () => {
    const dataset = addDataset();
    const otherDataset = addDataset();
    const entries = [
      { login: "c2-read-", stored: "read", current: "write", wanted: "pull" },
      { login: "c2-write-", stored: "read_write", current: "read", wanted: "push" },
      { login: "c2-unknown-reader-", stored: null, current: "read", wanted: null },
      { login: "c2-unknown-writer-", stored: null, current: "write", wanted: null },
    ];
    for (const [index, { login, stored, current }] of entries.entries()) {
      const userId = addUser(`c2-tier-${index}`, login);
      github.addUser(login, 921_000 + index);
      grant(dataset, userId);
      grant(otherDataset, userId);
      db.query("UPDATE user_s3_permissions SET permission = 'read' WHERE s3_prefix = ?").run(
        otherDataset,
      );
      if (stored === null) {
        db.query("DELETE FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?").run(
          userId,
          dataset,
        );
      } else {
        db.query(
          "UPDATE user_s3_permissions SET permission = ? WHERE user_id = ? AND s3_prefix = ?",
        ).run(stored, userId, dataset);
      }
      github.addCollaborator(dataset, login, current);
    }
    const writers = await resolveApprovedWriters(realD1(db), dataset);
    expect(writers).toEqual(
      expect.arrayContaining(
        entries.map(({ login, wanted }) => ({ login, githubUserId: null, role: wanted })),
      ),
    );
    expect(writers).toHaveLength(entries.length);

    const result = await reconcile(dataset);

    expect(result).toMatchObject({ demoted: ["c2-read-"], promoted: ["c2-write-"], removed: [] });
    expect([...result.untouched].sort()).toEqual(["c2-unknown-reader-", "c2-unknown-writer-"]);
    expect(puts()).toEqual(["c2-write-", "c2-read-"]);
  });

  test("a row stamped absent for a recorded account is not invited under the profile's handle", async () => {
    // What `github_handle_changed` leaves: the grant was confirmed for account 920001, which is
    // nowhere on the repository, and the handle on the profile now belongs to account 920002.
    const person = addUser("c2-person", "c2-taken-");
    github.addUser("c2-taken-", 920_002);
    const dataset = addDataset();
    grant(dataset, person, { state: "absent", userId: 920_001, login: "c2-taken-" });

    const result = await reconcile(dataset);

    expect(puts()).toEqual([]);
    expect(result.added).toEqual([]);
    expect(github.invitations(dataset)).toEqual([]);
    // The row is the owner's decision and stays.
    expect(row(dataset, person).github_state).toBe("absent");
  });

  test("a renamed account is recognized by its id: not removed, and not invited by its old handle", async () => {
    const person = addUser("c2-person", "c2-before-");
    github.addUser("c2-before-", 920_010);
    const dataset = addDataset();
    grant(dataset, person, { state: "accepted", userId: 920_010, login: "c2-before-" });
    github.addCollaborator(dataset, "c2-before-");
    github.renameUser("c2-before-", "c2-after-");
    github.addUser("c2-before-", 920_011);

    const result = await reconcile(dataset);

    expect(github.writes()).toEqual([]);
    expect(result).toMatchObject({ added: [], removed: [] });
    expect(github.collaborators(dataset).map((c) => c.id)).toEqual([920_010, 920_000]);
  });

  test("a recorded account whose GitHub login has capital letters is kept: no PUT, no DELETE", async () => {
    const person = addUser("c2-person", "c2-person-");
    github.addUser("C2-Person-", 920_070);
    const dataset = addDataset();
    grant(dataset, person, { state: "accepted", userId: 920_070, login: "C2-Person-" });
    github.addCollaborator(dataset, "C2-Person-");

    const result = await reconcile(dataset);

    expect(github.writes()).toEqual([]);
    expect(result).toMatchObject({ added: [], promoted: [], removed: [] });
    expect(github.collaborators(dataset).map((c) => c.login)).toContain("C2-Person-");
  });

  test("a grant with no recorded account is still added by its handle, as before", async () => {
    const person = addUser("c2-person", "c2-first-");
    github.addUser("c2-first-", 920_020);
    const dataset = addDataset();
    grant(dataset, person);

    const result = await reconcile(dataset);

    expect(puts()).toEqual(["c2-first-"]);
    expect(result.added).toEqual(["c2-first-"]);
    // A PUT is not a state: the reconcile read no invitations, so the row stays unchecked.
    expect(row(dataset, person).github_state).toBeNull();
  });

  test("a stranger holding the person's old handle is removed, and the person's grant is kept", async () => {
    const person = addUser("c2-person", "c2-taken-");
    github.addUser("c2-taken-", 920_032);
    const dataset = addDataset();
    grant(dataset, person, { state: "absent", userId: 920_031, login: "c2-taken-" });
    // What the reconcile did before this fix: it invited the handle, and the stranger accepted.
    github.addCollaborator(dataset, "c2-taken-");

    const result = await reconcile(dataset);

    expect(result.removed).toEqual(["c2-taken-"]);
    expect(puts()).toEqual([]);
    // The row is the owner's decision about the PERSON; removing a stranger does not delete it.
    expect(row(dataset, person)).toMatchObject({ github_state: "absent", github_user_id: 920_031 });
  });

  test("a recorded account that is nowhere on the repository is not invited, whatever state is stored", async () => {
    for (const state of ["pending", "expired", "accepted"]) {
      const person = addUser(`c2-${state}`, `c2-${state}-`);
      github.addUser(`c2-${state}-`, 920_040);
      const dataset = addDataset();
      grant(dataset, person, { state, userId: 920_041, login: `c2-${state}-` });

      const result = await reconcile(dataset);

      expect(result.added).toEqual([]);
      expect(row(dataset, person).github_state).toBe(state);
    }
    expect(puts()).toEqual([]);
  });

  test("a writer the reconcile found on the repository is stamped accepted, and only that", async () => {
    const onRepo = addUser("c2-onrepo", "c2-onrepo-");
    const readOnly = addUser("c2-readonly", "c2-readonly-");
    const invited = addUser("c2-invited", "c2-invited-");
    github.addUser("c2-onrepo-", 920_050);
    github.addUser("c2-readonly-", 920_051);
    github.addUser("c2-invited-", 920_052);
    const dataset = addDataset();
    grant(dataset, onRepo);
    grant(dataset, readOnly);
    grant(dataset, invited, {
      state: "pending",
      checkedAt: "2026-11-01 00:00:00",
      userId: 920_052,
    });
    github.addCollaborator(dataset, "c2-onrepo-");
    github.addCollaborator(dataset, "c2-readonly-", "read");
    github.addInvitation(dataset, "c2-invited-", { expired: true });

    const result = await reconcile(dataset);

    expect(row(dataset, onRepo)).toMatchObject({
      github_state: "accepted",
      github_user_id: 920_050,
      github_login: "c2-onrepo-",
    });
    expect(row(dataset, onRepo).github_checked_at).toMatch(SQLITE_TIME);
    // Raised to push by this reconcile, and on the repository either way.
    expect(result.promoted).toEqual(["c2-readonly-"]);
    expect(row(dataset, readOnly).github_state).toBe("accepted");
    // The invitation list was not read: nothing is said about a person who is not a collaborator.
    expect(row(dataset, invited)).toMatchObject({
      github_state: "pending",
      github_checked_at: "2026-11-01 00:00:00",
    });
    expect(puts()).toEqual(["c2-readonly-"]);
  });

  test("a removed account's collaborator is taken off the repository and its row deleted, as before", async () => {
    const gone = addUser("c2-gone", "c2-gone-");
    github.addUser("c2-gone-", 920_060);
    const dataset = addDataset();
    grant(dataset, gone, { state: "accepted", userId: 920_060, login: "c2-gone-" });
    github.addCollaborator(dataset, "c2-gone-");
    db.query("UPDATE users SET deleted_at = datetime('now') WHERE id = ?").run(gone);

    const result = await reconcile(dataset);

    expect(result.removed).toEqual(["c2-gone-"]);
    expect(() => row(dataset, gone)).toThrow("no collaborator row");
  });
});
