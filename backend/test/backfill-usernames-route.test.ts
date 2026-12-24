/**
 * POST /admin/users/backfill-usernames (ADR 0042, #1253, epic #1250).
 *
 * 19 live accounts have `username = NULL`: web/ORCID sign-ups, where the column
 * has been NULL by design since migration 0026. 16 of them have a full name on
 * the row, 3 have a given name only, and 18 have never verified their inbox.
 * This sweep gives the 16 a handle derived from their own name and lists the 3
 * for a human. It sends no mail to anyone (ADR "No admin sweep mails an
 * account").
 *
 * Real engine: bun:sqlite behind realD1 with every migration applied, the real
 * admin router (authMiddleware + adminMiddleware, real hashed tokens), real zod
 * validation. ORCID's public API is orcid-mock (helpers/orcid-mock.ts) and
 * mail a recording EMAIL binding, so `fetchOrcidName`'s own
 * parse runs on ORCID's response shapes, a failing record is a real HTTP
 * failure rather than a thrown stub, and any message the route tried to send
 * would land in the capture.
 *
 * The load-bearing assertions are about restraint: a dry run writes nothing, a
 * one-part name is never guessed at, and no run, apply or not, writes a
 * verification code or mails anybody (AGENTS.md -- the dev D1 holds roughly
 * 609 real addresses behind a live EMAIL binding).
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { adminRoutes } from "../src/routes/admin";
import { hashApiKey } from "../src/services/token";
import { USERNAME_SUFFIX_LIMIT } from "../src/services/username";
import type { Bindings, Variables } from "../src/types/bindings";
import { CAPTURE_EMAIL, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";
import { useOrcidMock, useOrcidOutage } from "./helpers/orcid-mock";

const ADMIN_KEY = "backfill-usernames-admin-key-0123456789abcd";

const orcid = useOrcidMock({
  clientId: "APP-TEST",
  clientSecret: "test-secret",
  redirectUri: "https://app.nemar.org/auth/orcid/callback",
});
/** ORCID's public API during an outage, for the one transient-failure case. */
const outage = useOrcidOutage(503);
/** Where the next run reads ORCID's public API: the mock unless a case moves it. */
let pubBase: string;

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    ORCID_PUB_API_BASE: pubBase,
    EMAIL: CAPTURE_EMAIL,
    // What the fence lets through in a non-production environment: the
    // synthetic domain only. An @domain entry admits nothing outside the
    // reserved test domains, so a real domain could be listed only address
    // by address, and the sweep sends no mail, so it needs none.
    DEV_EMAIL_ALLOWLIST: "@nemar.test",
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    ENCRYPTION_KEY: "backfill-usernames-test-encryption-key-0123",
  } as unknown as Bindings;
}

async function seedAdmin(): Promise<void> {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        given_name, family_name)
     VALUES ('unameadmin', 'unameadmin@nemar.test', 'x', 'approved', 'admin', 1, 'Root', 'Admin')`,
  ).run();
  const u = db.query<{ id: number }, []>("SELECT id FROM users WHERE username='unameadmin'").get();
  if (!u) throw new Error("seed: admin insert failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
}

interface CandidateOptions {
  given_name?: string | null;
  family_name?: string | null;
  orcid?: string | null;
  email_verified?: number;
}

/** An unrelated account already holding a handle, to take it out of the pool. */
function seedTaken(username: string): void {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES (?, ?, 'x', 'approved', 'member', 1)`,
  ).run(username, `${username}@example.org`);
}

/** A username-less row, the shape the sweep exists for. */
function seedCandidate(email: string, options: CandidateOptions = {}): number {
  const row = {
    given_name: "Ada",
    family_name: "Lovelace",
    orcid: null,
    email_verified: 0,
    ...options,
  };
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        given_name, family_name, orcid, orcid_verified, signup_source)
     VALUES (NULL, ?, 'x', 'pending', 'member', ?, ?, ?, ?, ?, 'web')`,
  ).run(email, row.email_verified, row.given_name, row.family_name, row.orcid, row.orcid ? 1 : 0);
  const u = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get(email);
  if (!u) throw new Error(`seed failed for ${email}`);
  return u.id;
}

/**
 * The same bindings with ENVIRONMENT="production".
 *
 * Needed by the no-mail tests: outside production the mail fence echoes a code
 * for a synthetic `@nemar.test` target instead of sending it, so a send the
 * route attempted would never reach the capture. Declaring production takes
 * that fence out of the way, with the EMAIL binding recording all mail.
 */
function prodEnv(): Bindings {
  return { ...env(), ENVIRONMENT: "production" } as Bindings;
}

function run(body: Record<string, unknown> = {}, bindings: Bindings = env()): Promise<Response> {
  return app.request(
    "/admin/users/backfill-usernames",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    bindings,
  );
}

function usernameOf(id: number): string | null {
  return (
    db
      .query<{ username: string | null }, [number]>("SELECT username FROM users WHERE id = ?")
      .get(id)?.username ?? null
  );
}

/** Every verification code in the table, for any account. */
function allCodes(): number {
  return db.query<{ n: number }, []>("SELECT COUNT(*) as n FROM auth_codes").get()?.n ?? 0;
}

function codesFor(email: string): number {
  return (
    db
      .query<{ n: number }, [string]>("SELECT COUNT(*) as n FROM auth_codes WHERE email = ?")
      .get(email)?.n ?? 0
  );
}

beforeEach(async () => {
  db = freshDb();
  pubBase = orcid.url;
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  await seedAdmin();
});

describe("backfill-usernames: dry run", () => {
  test("reports the exact usernames apply would assign, and writes nothing", async () => {
    const id = seedCandidate("ada@nemar.test");

    const body = await (await withMailCapture(() => run())).json();
    expect(body.apply).toBe(false);
    expect(body.would_assign).toBe(1);
    expect(body.assigned).toBe(0);
    expect(body.results[0]).toMatchObject({
      id,
      outcome: "would_assign",
      username: "alovelace",
    });

    expect(usernameOf(id)).toBeNull();
    expect(codesFor("ada@nemar.test")).toBe(0);
    // Still a candidate, so `remaining` counts it.
    expect(body.remaining).toBe(1);
  });

  test("a dry run sends nothing at all", async () => {
    seedCandidate("ada@nemar.test");

    const calls = await withMailCapture(async (captured) => {
      await run();
      return captured;
    });
    expect(calls).toHaveLength(0);
  });
});

describe("backfill-usernames: apply", () => {
  test("assigns the suggested username and audits the batch", async () => {
    const id = seedCandidate("ada@nemar.test", { email_verified: 1 });

    const body = await (await withMailCapture(() => run({ apply: true }))).json();
    expect(body.assigned).toBe(1);
    expect(usernameOf(id)).toBe("alovelace");
    expect(body.remaining).toBe(0);

    // The 0079 column, which is the STATE half and the reason the sweep must go
    // through `usernameClaimStatement` rather than write its own UPDATE: the
    // "we chose this from your name, change it if you like" offer renders on
    // every page load and cannot scan an audit log for permission to appear.
    expect(
      db
        .query<{ username_auto_assigned: number }, [number]>(
          "SELECT username_auto_assigned FROM users WHERE id = ?",
        )
        .get(id)?.username_auto_assigned,
    ).toBe(1);

    const audit = db
      .query<{ details: string | null }, [string]>("SELECT details FROM audit_log WHERE action = ?")
      .all("usernames_backfilled");
    expect(audit).toHaveLength(1);
    // Exactly these keys: the batch record carries no mail count.
    expect(JSON.parse(audit[0].details ?? "{}")).toEqual({ assigned: 1, user_ids: [id] });

    // And the PER-ROW event, which is the same action the three sign-in doors
    // write and is told apart from them only by `source` (#1268, ADR 0045). The
    // batch row above has no `user_id` subject, so without this one an operator
    // cannot ask "how did THIS account get its handle".
    const perRow = db
      .query<{ user_id: number; details: string | null }, [string]>(
        "SELECT user_id, details FROM audit_log WHERE action = ?",
      )
      .all("username_auto_assigned");
    expect(perRow).toHaveLength(1);
    expect(perRow[0].user_id).toBe(id);
    expect(JSON.parse(perRow[0].details ?? "{}")).toEqual({
      username: "alovelace",
      source: "admin_backfill",
    });
  });

  test("two rows sharing a suggestion get a collision suffix", async () => {
    // End to end: whichever mechanism resolves it (here the first row's write
    // is already visible to the second row's scan, because the loop is
    // sequential), two accounts must never come out of one batch sharing a
    // handle. The dry-run test below is the one that pins the in-batch
    // reservation set, which is the only thing standing between those two rows
    // when nothing has been written yet.
    const first = seedCandidate("ada@nemar.test", { email_verified: 1 });
    const second = seedCandidate("alan@nemar.test", {
      given_name: "Alan",
      family_name: "Lovelace",
      email_verified: 1,
    });

    const body = await (await withMailCapture(() => run({ apply: true }))).json();
    expect(body.assigned).toBe(2);
    expect(usernameOf(first)).toBe("alovelace");
    expect(usernameOf(second)).toBe("alovelace-2");
  });

  test("a dry run over two rows sharing a suggestion also suffixes", async () => {
    seedCandidate("ada@nemar.test");
    seedCandidate("alan@nemar.test", { given_name: "Alan", family_name: "Lovelace" });

    const body = await (await withMailCapture(() => run())).json();
    expect(body.results.map((r: { username: string }) => r.username)).toEqual([
      "alovelace",
      "alovelace-2",
    ]);
  });

  test("suffixes past a username an existing account already holds", async () => {
    db.query(
      "INSERT INTO users (username, email, password_hash, status) VALUES ('ALovelace', 'held@example.org', 'x', 'approved')",
    ).run();
    const id = seedCandidate("ada@nemar.test", { email_verified: 1 });

    await withMailCapture(() => run({ apply: true }));
    // COLLATE NOCASE: `ALovelace` takes `alovelace`.
    expect(usernameOf(id)).toBe("alovelace-2");
  });

  test("a re-run walks forward instead of re-doing the batch", async () => {
    const id = seedCandidate("ada@nemar.test", { email_verified: 1 });

    await withMailCapture(() => run({ apply: true }));
    const second = await (await withMailCapture(() => run({ apply: true }))).json();
    expect(second.scanned).toBe(0);
    expect(second.remaining).toBe(0);
    expect(usernameOf(id)).toBe("alovelace");
  });
});

describe("backfill-usernames: rows it will not guess at", () => {
  test("a saturated base is `exhausted`, which is not a retryable conflict", async () => {
    // The suffix search is bounded, and exhausting it used to be reported as a
    // `conflict` -- a value whose whole meaning is "retry, it will pick the next
    // suffix", which this case never will. The bound is
    // `pickAvailableUsername`'s own constant, imported rather than written down
    // here so the fixture follows it instead of pinning a copy. It also proves
    // the search terminates rather than looping inside a Worker request.
    seedTaken("alovelace");
    for (let n = 2; n <= USERNAME_SUFFIX_LIMIT; n++) seedTaken(`alovelace-${n}`);
    const id = seedCandidate("ada@nemar.test", { email_verified: 1 });

    const body = await (await withMailCapture(() => run({ apply: true }))).json();

    expect(body.exhausted).toBe(1);
    expect(body.conflict).toBe(0);
    expect(body.assigned).toBe(0);
    expect(body.results[0]).toMatchObject({
      id,
      outcome: "exhausted",
      error: "No free variant of 'alovelace' within the suffix limit",
    });
    expect(usernameOf(id)).toBeNull();
    // Still a candidate, and it will be one after every future run too.
    expect(body.remaining).toBe(1);
  });

  test("a one-part name is reported, not derived from the email", async () => {
    // 3 of the 19 production rows are exactly this. `pemberly@nemar.test` would
    // make a perfectly plausible handle and is not this person's name.
    const id = seedCandidate("pemberly@nemar.test", { given_name: "Prince", family_name: null });

    const body = await (await withMailCapture(() => run({ apply: true }))).json();
    expect(body.single_name).toBe(1);
    expect(body.assigned).toBe(0);
    expect(body.results[0]).toMatchObject({ outcome: "single_name", given_name: "Prince" });
    expect(usernameOf(id)).toBeNull();
  });

  test("no name at all is a different outcome from one name", async () => {
    seedCandidate("blank@nemar.test", { given_name: null, family_name: null });

    const body = await (await withMailCapture(() => run({ apply: true }))).json();
    expect(body.no_name).toBe(1);
    expect(body.single_name).toBe(0);
  });

  test("reads a missing family name from the ORCID record", async () => {
    const ada = await orcid.mintUser({ given: "Ada", family: "Lovelace" });
    const id = seedCandidate("orcidname@nemar.test", {
      given_name: null,
      family_name: null,
      orcid: ada,
      email_verified: 1,
    });

    const body = await (await withMailCapture(() => run({ apply: true }))).json();
    expect(body.assigned).toBe(1);
    expect(usernameOf(id)).toBe("alovelace");
  });

  test("an ORCID read failure is transient, not a verdict", async () => {
    pubBase = outage.url;
    outage.resetCalls();
    const id = seedCandidate("flaky@nemar.test", {
      given_name: null,
      family_name: null,
      orcid: "0000-0002-1825-0097",
    });

    const body = await (await withMailCapture(() => run({ apply: true }))).json();
    expect(outage.calls).toBe(1);
    expect(body.lookup_failed).toBe(1);
    expect(body.no_name).toBe(0);
    expect(usernameOf(id)).toBeNull();
    // Still a candidate: the next run retries it.
    expect(body.remaining).toBe(1);
  });
});

describe("backfill-usernames: sends no mail", () => {
  /** A row an earlier run already named, whose inbox is still unproven. */
  function seedNamedButUnverified(email: string, username: string): number {
    db.query(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                          given_name, family_name, signup_source)
       VALUES (?, ?, 'x', 'pending', 'member', 0, 'Ada', 'Lovelace', 'web')`,
    ).run(username, email);
    const u = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get(email);
    if (!u) throw new Error(`seed failed for ${email}`);
    return u.id;
  }

  // Each case runs in both environments: the test environment the sibling
  // suites use, and production, where no fence stands between a send and the
  // capture.
  for (const [label, bindings] of [
    ["test", env],
    ["production", prodEnv],
  ] as const) {
    test(`${label}: an unverified web account with a username and no code is not mailed`, async () => {
      // A web account holding a username, an unproven inbox and no live code:
      // the run must leave it without a new code and without a message.
      seedNamedButUnverified("named@nemar.test", "alovelace");
      const before = allCodes();

      const calls = await withMailCapture(async (captured) => {
        const res = await run({ apply: true }, bindings());
        expect(res.status).toBe(200);
        return captured;
      });

      expect(allCodes()).toBe(before);
      expect(calls).toHaveLength(0);
    });

    test(`${label}: a candidate it gives a username is not mailed`, async () => {
      const id = seedCandidate("ada@nemar.test");

      const { body, calls } = await withMailCapture(async (captured) => {
        const b = await (await run({ apply: true }, bindings())).json();
        return { body: b, calls: captured };
      });

      expect(codesFor("ada@nemar.test")).toBe(0);
      expect(calls).toHaveLength(0);
      expect(usernameOf(id)).toBe("alovelace");
      expect(body.results[0]).toEqual({
        id,
        email: "ada@nemar.test",
        orcid: null,
        outcome: "assigned",
        username: "alovelace",
        given_name: "Ada",
        family_name: "Lovelace",
      });
    });

    test(`${label}: a dry run plans the same handles and writes nothing`, async () => {
      seedNamedButUnverified("named@nemar.test", "someone");
      const id = seedCandidate("ada@nemar.test");
      const before = allCodes();

      const { body, calls } = await withMailCapture(async (captured) => {
        const b = await (await run({}, bindings())).json();
        return { body: b, calls: captured };
      });

      expect(body.apply).toBe(false);
      expect(body.results).toEqual([
        {
          id,
          email: "ada@nemar.test",
          orcid: null,
          outcome: "would_assign",
          username: "alovelace",
          given_name: "Ada",
          family_name: "Lovelace",
        },
      ]);
      expect(usernameOf(id)).toBeNull();
      expect(allCodes()).toBe(before);
      expect(calls).toHaveLength(0);
      expect(
        db
          .query<{ n: number }, []>(
            "SELECT COUNT(*) as n FROM audit_log WHERE action IN ('usernames_backfilled', 'username_auto_assigned')",
          )
          .get()?.n,
      ).toBe(0);
    });
  }

  test("the response carries no mail fields", async () => {
    seedNamedButUnverified("named@nemar.test", "someone");
    seedCandidate("ada@nemar.test");

    const body = await (await withMailCapture(() => run({ apply: true }))).json();
    expect(Object.keys(body).filter((k) => k.startsWith("verify"))).toEqual([]);
  });
});

describe("backfill-usernames: batching", () => {
  test("limit bounds the batch and remaining reports the rest", async () => {
    seedCandidate("a@nemar.test", { given_name: "Ada", family_name: "Aardvark" });
    seedCandidate("b@nemar.test", { given_name: "Ben", family_name: "Bishop" });
    seedCandidate("c@nemar.test", { given_name: "Cleo", family_name: "Carver" });

    const body = await (await withMailCapture(() => run({ apply: true, limit: 2 }))).json();
    expect(body.scanned).toBe(2);
    expect(body.assigned).toBe(2);
    expect(body.remaining).toBe(1);
  });

  test("a tombstoned row is not a candidate", async () => {
    const id = seedCandidate("gone@nemar.test");
    db.query("UPDATE users SET deleted_at = datetime('now') WHERE id = ?").run(id);

    const body = await (await withMailCapture(() => run({ apply: true }))).json();
    expect(body.scanned).toBe(0);
    expect(body.remaining).toBe(0);
  });

  test("one failed claim is one row's outcome, not the batch's (#1274)", async () => {
    // The ORCID read was wrapped per row; the claim that follows it was not.
    // A write failure threw out of the loop into a bare 500, discarding the
    // summary of every username already assigned -- so an operator could not
    // tell what the run had done, and a re-run was the only option.
    const blocked = seedCandidate("blocked@nemar.test", {
      given_name: "Ada",
      family_name: "Aardvark",
    });
    const survivor = seedCandidate("survivor@nemar.test", {
      given_name: "Ben",
      family_name: "Bishop",
    });
    // Row-scoped, so the other candidate's claim still lands.
    db.run(
      `CREATE TRIGGER refuse_one_claim BEFORE UPDATE ON users
       WHEN NEW.id = ${blocked}
       BEGIN SELECT RAISE(ABORT, 'claim blocked for this row'); END`,
    );

    const res = await withMailCapture(() => run({ apply: true }));
    // NOT a 500: the batch completed, one row did not.
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.assigned).toBe(1);
    expect(body.write_failed).toBe(1);
    // Reported as its own outcome, not as a conflict: nobody else took the
    // handle, our own write refused it.
    expect(body.conflict).toBe(0);
    const failed = body.results.find((r: { id: number }) => r.id === blocked);
    expect(failed.outcome).toBe("write_failed");
    expect(failed.error).toContain("claim blocked for this row");

    expect(usernameOf(survivor)).toBe("bbishop");
    expect(usernameOf(blocked)).toBeNull();
    // Still a candidate: the next run retries it.
    expect(body.remaining).toBe(1);
  });
});
