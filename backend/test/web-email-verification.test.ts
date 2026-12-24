/**
 * Real route tests for a web account's road to `verified` (ADR 0040 phase 2,
 * #1252).
 *
 * ORCID sign-up used to write `status='approved'` itself, so 19 accounts held
 * the upload tier with no admin, no audit row and an unconfirmed email. It now
 * lands at `pending` and mails a code; redeeming that code — through the
 * dedicated endpoint or through an email-code sign-in, which proves the same
 * inbox by the same means — is what makes an account `verified`.
 *
 * Real engine throughout: bun:sqlite behind realD1 with every migration
 * applied, real Hono dispatch, real session issuance via issueSession(), real
 * HMAC code hashing via the production hashAuthCode, orcid-mock standing in
 * for ORCID's public record API (helpers/orcid-mock.ts), and a local Bun.serve
 * and a recording EMAIL binding: the two external boundaries.
 * No mocks.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { authOrcidRoutes } from "../src/routes/auth-orcid";
import { authWebRoutes } from "../src/routes/auth-web";
import {
  EMAIL_CHANGE_PURPOSE,
  EMAIL_VERIFY_PURPOSE,
  MAX_CODE_ATTEMPTS,
  type UserBoundCodePurpose,
  hashAuthCode,
} from "../src/services/auth-code";
import { PENDING_COOKIE_NAME, signPending } from "../src/services/orcid-auth";
import { issueSession } from "../src/services/web-session";
import type { Bindings, Variables } from "../src/types/bindings";
import { CAPTURE_EMAIL, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";
import { useOrcidMock } from "./helpers/orcid-mock";

const ORIGIN = "https://nemar.org";
const ENCRYPTION_KEY = "web-verify-test-encryption-key-0123456789";
/** `@nemar.test` is the synthetic-target suffix the non-production fence
 *  admits (services/auth-code.ts), so codes for it are echoed rather than
 *  mailed — and the allow-list below lets the ADMIN notification through to
 *  the recording binding so it can be counted. */
const USER_EMAIL = "newweb@nemar.test";
const ADMIN_EMAIL = "tieradmin@nemar.test";
/** The address an /auth/email/change/* flow moves TO. Same synthetic suffix,
 *  so its code is echoed rather than mailed. */
const NEW_EMAIL = "movedweb@nemar.test";

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

/**
 * Every send of this file goes to the recording EMAIL binding, the ones a test does not
 * assert on included; a test that reads mail opens its own `withMailCapture` inside this one, which
 * takes its sends while it runs. Nothing leaves loopback: without this, those sends went to the
 * real mail provider (#2724).
 */
let releaseFileMailCapture: () => void = () => {};
let fileMailCapture: Promise<void> = Promise.resolve();
beforeAll(() => {
  fileMailCapture = withMailCapture(
    () =>
      new Promise<void>((resolve) => {
        releaseFileMailCapture = resolve;
      }),
  );
});
afterAll(async () => {
  releaseFileMailCapture();
  await fileMailCapture;
});
/**
 * ORCID's PUBLIC API. finalize kicks off a best-effort name refresh AFTER the
 * response (`afterResponse` + refreshUserName), which reads the record from
 * orcidPubBase(); ORCID_PUB_API_BASE points that at orcid-mock, so the call
 * never reaches the live internet.
 */
const orcid = useOrcidMock({
  clientId: "APP-TEST",
  clientSecret: "test-secret",
  redirectUri: "https://app.nemar.org/auth/orcid/callback",
});
/** The brand-new iD the finalize tests sign up with; minted once, only read. */
let orcidId: string;

beforeAll(async () => {
  orcidId = await orcid.mintUser({ given: "Ada", family: "Lovelace" });
});
/** Bumped per seeded row so each gets its own iD; reset with the database. */
let seededOrcidCount = 0;

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    ENCRYPTION_KEY,
    WEB_SESSION_COOKIE_DOMAIN: "",
    EMAIL: CAPTURE_EMAIL,
    DEV_EMAIL_ALLOWLIST: "@nemar.test",
    // Admin notifications are production-only by default
    // (getAdminEmailsForCategory's fence in services/email.ts); this suite is
    // about WHEN the admin notification fires (once, on the pending->verified
    // transition, through either road), not about that fence, so it opts back
    // in deliberately. The fence itself is covered in tier-emails.test.ts and
    // email-delivery-fence.test.ts.
    DEV_ADMIN_NOTIFICATIONS: "1",
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    ORCID_API_BASE: orcid.url,
    ORCID_PUB_API_BASE: orcid.url,
  } as unknown as Bindings;
}

function seedAdmin(): void {
  db.run(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access)
     VALUES ('tieradmin', ?, 'x', 'approved', 'admin', 1, 1)`,
    [ADMIN_EMAIL],
  );
}

/**
 * A web/ORCID-shaped row: username NULL, ORCID verified, email unverified.
 *
 * Each seeded row gets a DISTINCT iD. It used to reuse orcidId for every
 * call, which migration 0077 now refuses outright (an iD backs one live
 * account, ADR 0043) -- the fixture was manufacturing exactly the duplicate
 * this suite's sibling tests exist to prevent. Keeping orcidId off these rows
 * also means the finalize tests below, which sign a pending token FOR
 * orcidId, are exercising an unclaimed iD rather than colliding with a
 * fixture.
 */
function seedWebUser(email: string, status = "pending"): number {
  seededOrcidCount += 1;
  const orcid = `0000-0002-9999-${String(seededOrcidCount).padStart(4, "0")}`;
  db.run(
    `INSERT INTO users (email, status, signup_source, email_verified, orcid, orcid_verified,
                        given_name, family_name, service_access)
     VALUES (?, ?, 'web', 0, ?, 1, 'Ada', 'Lovelace', 0)`,
    [email, status, orcid],
  );
  const row = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get(email);
  if (!row) throw new Error(`seed failed for ${email}`);
  return row.id;
}

async function sessionCookie(userId: number): Promise<string> {
  const { cookieIdRaw } = await issueSession(env(), userId, false, null, null, "orcid");
  return `nemar_session=${cookieIdRaw}`;
}

function post(path: string, cookie: string, body?: unknown): Promise<Response> {
  return app.request(
    path,
    {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookie, "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    },
    env(),
  );
}

/** Insert a code for (email, userId), using the production hasher so the
 *  route's compare is the real one. `expiresIn` is an SQLite datetime
 *  modifier so a test can plant an EXPIRED code (nothing else in the suite
 *  does, and the TTL is otherwise unfalsifiable); `attempts` pre-loads the
 *  guess counter. `purpose` is what the issuing route would have written: an
 *  account-bound code defaults to a verification code, a sign-in code (no
 *  user) has none. */
async function plantCode(
  email: string,
  userId: number | null,
  code: string,
  {
    expiresIn = "+10 minutes",
    attempts = 0,
    createdIn = "+0 seconds",
    purpose = userId === null ? null : EMAIL_VERIFY_PURPOSE,
  }: {
    expiresIn?: string;
    attempts?: number;
    createdIn?: string;
    purpose?: UserBoundCodePurpose | null;
  } = {},
): Promise<void> {
  db.run(
    `INSERT INTO auth_codes (email, code_hash, expires_at, user_id, attempts, created_at, purpose)
     VALUES (?, ?, datetime('now', ?), ?, ?, datetime('now', ?), ?)`,
    [email, await hashAuthCode(code, env()), expiresIn, userId, attempts, createdIn, purpose],
  );
}

function userRow(id: number) {
  const row = db
    .query<{ status: string; email_verified: number; service_access: number }, [number]>(
      "SELECT status, email_verified, service_access FROM users WHERE id = ?",
    )
    .get(id);
  if (!row) throw new Error(`no user ${id}`);
  return row;
}

function liveCodes(email: string): number {
  return (
    db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM auth_codes WHERE email = ? AND used_at IS NULL",
      )
      .get(email)?.n ?? 0
  );
}

/**
 * Make every UPDATE on `users` fail, for real, using SQLite's own trigger
 * machinery — the same kind of fault injection the phase 1 tests use when
 * they DROP the audit table. Nothing is mocked: the production statements run
 * against a database that genuinely refuses them, which is the only way to
 * reach the post-consumption failure branch of the two verify routes.
 */
function blockUserWrites(): void {
  db.run(
    `CREATE TRIGGER refuse_user_updates BEFORE UPDATE ON users
     BEGIN SELECT RAISE(ABORT, 'user writes are blocked in this test'); END`,
  );
}

/**
 * Make every read of `users` fail, and let it be undone.
 *
 * `blockUserWrites` cannot do this: SQLite has no SELECT trigger, so a fault
 * on the READ path has to come from the schema. Renaming the table makes the
 * next `SELECT ... FROM users` fail to prepare with "no such table", which is
 * the shape of a transient storage failure and is reversible -- every row
 * survives the round trip, so the same request can be replayed once the fault
 * clears. Still the real engine: nothing is stubbed, the statement genuinely
 * fails.
 */
function hideUsersTable(): void {
  db.run("ALTER TABLE users RENAME TO users_hidden");
}

function restoreUsersTable(): void {
  db.run("ALTER TABLE users_hidden RENAME TO users");
}

function codeRow(email: string) {
  const row = db
    .query<{ id: number; used_at: string | null }, [string]>(
      "SELECT id, used_at FROM auth_codes WHERE email = ? ORDER BY id DESC LIMIT 1",
    )
    .get(email);
  if (!row) throw new Error(`no code for ${email}`);
  return row;
}

beforeEach(() => {
  db = freshDb();
  seededOrcidCount = 0;
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/auth", authWebRoutes);
  app.route("/auth", authOrcidRoutes);
});

describe("POST /auth/orcid/finalize", () => {
  async function finalize(email = USER_EMAIL, iD = orcidId): Promise<Response> {
    const pending = await signPending(
      { orcid: iD, name: "Ada Lovelace", exp: Date.now() + 60_000 },
      ENCRYPTION_KEY,
    );
    return app.request(
      "https://app.nemar.org/auth/orcid/finalize",
      {
        method: "POST",
        headers: {
          Origin: ORIGIN,
          Cookie: `${PENDING_COOKIE_NAME}=${pending}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email, city: "Cambridge", country: "GB" }),
      },
      env(),
    );
  }

  test("lands the account at `pending`, unverified, with no approval stamps", async () => {
    const res = await finalize();
    expect(res.status).toBe(200);
    const body = await res.json();
    // The dashboard reads this to decide whether to show the verify step.
    expect(body.user.status).toBe("pending");

    const row = db
      .query<
        {
          status: string;
          email_verified: number;
          approved_at: string | null;
          service_access: number;
        },
        [string]
      >("SELECT status, email_verified, approved_at, service_access FROM users WHERE email = ?")
      .get(USER_EMAIL);
    expect(row?.status).toBe("pending");
    expect(row?.email_verified).toBe(0);
    // Auto-approval is what ADR 0040 removed: no stamp, no grant, no admin
    // was ever involved, and the row must not pretend otherwise.
    expect(row?.approved_at).toBeNull();
    expect(row?.service_access).toBe(0);
  });

  test("stores the public name from the ORCID record, after the response", async () => {
    // The INSERT writes no name; the refresh behind the response reads the
    // public record from orcid-mock, so a real wait on the row, not on the
    // response, is what proves the read and the parse both happened. The
    // record's name differs from the pending token's ("Ada Lovelace"), so only
    // a name read from the record can pass.
    const grace = await orcid.mintUser({ given: "Grace", family: "Hopper" });
    const res = await finalize(USER_EMAIL, grace);
    expect(res.status).toBe(200);
    const id = ((await res.json()) as { user: { id: number } }).user.id;

    let row: { given_name: string | null; family_name: string | null } | null = null;
    const deadline = Date.now() + 5_000;
    while (!row?.given_name && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      row = db
        .query<{ given_name: string | null; family_name: string | null }, [number]>(
          "SELECT given_name, family_name FROM users WHERE id = ?",
        )
        .get(id);
    }
    expect(row).toEqual({ given_name: "Grace", family_name: "Hopper" });
  });

  test("mails exactly one verification code, bound to the new account", async () => {
    const res = await finalize();
    const body = await res.json();
    expect(body.code_sent).toBe(true);

    const userId = db
      .query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?")
      .get(USER_EMAIL)?.id;
    const codes = db
      .query<{ n: number; user_id: number | null }, [string]>(
        "SELECT COUNT(*) AS n, user_id FROM auth_codes WHERE email = ?",
      )
      .get(USER_EMAIL);
    expect(codes?.n).toBe(1);
    // user_id set is what keeps this code out of the sign-in lookup, which
    // filters `user_id IS NULL`.
    expect(codes?.user_id).toBe(userId ?? -1);
  });

  test("a duplicate email is refused before any account or code exists", async () => {
    seedWebUser("taken@nemar.test", "verified");
    const res = await finalize("taken@nemar.test");
    expect(res.status).toBe(409);
    expect(liveCodes("taken@nemar.test")).toBe(0);
  });
});

describe("POST /auth/email/verify", () => {
  test("flips pending -> verified, audits it, and notifies the admins once", async () => {
    seedAdmin();
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(USER_EMAIL, id, "123456");

    const calls = await withMailCapture(async (calls) => {
      const res = await post("/auth/email/verify", cookie, { code: "123456" });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.user.status).toBe("active");
      expect(body.user.email_verified).toBe(true);
      return calls;
    });

    const row = userRow(id);
    expect(row.status).toBe("verified");
    expect(row.email_verified).toBe(1);
    // Verification is not approval: the upload grant has exactly one writer
    // and it is not this route.
    expect(row.service_access).toBe(0);

    const audit = db
      .query<{ details: string }, [string]>(
        "SELECT details FROM audit_log WHERE action = 'email_verified' AND resource_id = ?",
      )
      .get(String(id));
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit?.details ?? "{}").via).toBe("verify_endpoint");

    expect(sendsTo(calls, ADMIN_EMAIL).length).toBe(1);
  });

  test("a second call is idempotent: 200, no second notification, no second audit row", async () => {
    seedAdmin();
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(USER_EMAIL, id, "123456");

    // BOTH calls run behind the recording binding: the first one legitimately
    // notifies, and missing it at the binding boundary
    // suite is not an option. The assertion is on the SECOND call's sends.
    const [before, after] = await withMailCapture(async (calls) => {
      await post("/auth/email/verify", cookie, { code: "123456" });
      const notifiedOnce = sendsTo(calls, ADMIN_EMAIL).length;

      const res = await post("/auth/email/verify", cookie, { code: "123456" });
      // The code is spent, but the honest answer to "verify me" from a
      // verified account is "done" -- not "invalid code".
      expect(res.status).toBe(200);
      expect((await res.json()).already_verified).toBe(true);
      return [notifiedOnce, sendsTo(calls, ADMIN_EMAIL).length];
    });

    expect(before).toBe(1);
    expect(after).toBe(1);
    expect(
      db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'email_verified' AND resource_id = ?",
        )
        .get(String(id))?.n,
    ).toBe(1);
  });

  test("a wrong code is refused, counted, and changes nothing", async () => {
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(USER_EMAIL, id, "123456");

    const res = await post("/auth/email/verify", cookie, { code: "654321" });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("code_incorrect");
    expect(userRow(id).status).toBe("pending");
    expect(
      db.query<{ attempts: number }, []>("SELECT attempts FROM auth_codes LIMIT 1").get()?.attempts,
    ).toBe(1);
  });

  test("another account's code for the same address cannot be redeemed", async () => {
    // The (email, user_id) pairing from migration 0066 is what makes this
    // impossible; without it a shared inbox would be a takeover vector.
    const mine = seedWebUser(USER_EMAIL);
    const other = seedWebUser("other@nemar.test");
    const cookie = await sessionCookie(mine);
    await plantCode(USER_EMAIL, other, "123456");

    const res = await post("/auth/email/verify", cookie, { code: "123456" });
    expect(res.status).toBe(401);
    expect(userRow(mine).status).toBe("pending");
  });

  test("an EXPIRED code is refused and the account stays pending", async () => {
    // The TTL is enforced in the lookup SQL (`expires_at > datetime('now')`).
    // Without a code planted in the past, dropping that clause changes
    // nothing anywhere in the suite.
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(USER_EMAIL, id, "123456", { expiresIn: "-1 minute" });

    const res = await post("/auth/email/verify", cookie, { code: "123456" });
    expect(res.status).toBe(401);
    // Expired is reported as gone, not as mistyped: the user needs a new
    // code, not another look at the digits.
    expect((await res.json()).error).toBe("code_expired");
    expect(userRow(id).status).toBe("pending");
    expect(userRow(id).email_verified).toBe(0);
  });

  test("after MAX_CODE_ATTEMPTS wrong guesses the CORRECT code no longer works", async () => {
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(USER_EMAIL, id, "123456");

    for (let i = 1; i <= MAX_CODE_ATTEMPTS; i++) {
      const res = await post("/auth/email/verify", cookie, { code: "000000" });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe("code_incorrect");
      // The count is part of the answer on a session-bound route, and it
      // reaches 0 on the guess that burns the code.
      expect(body.attempts_remaining).toBe(MAX_CODE_ATTEMPTS - i);
    }

    const res = await post("/auth/email/verify", cookie, { code: "123456" });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("code_expired");
    expect(userRow(id).status).toBe("pending");
  });

  test("no session is a 401, not a verification", async () => {
    const id = seedWebUser(USER_EMAIL);
    await plantCode(USER_EMAIL, id, "123456");
    const res = await post("/auth/email/verify", "", { code: "123456" });
    expect(res.status).toBe(401);
    expect(userRow(id).status).toBe("pending");
  });
});

describe("when the write after the code is consumed fails", () => {
  test("/auth/email/verify says so, changes nothing, and puts the code back", async () => {
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(USER_EMAIL, id, "123456");
    blockUserWrites();

    const res = await post("/auth/email/verify", cookie, { code: "123456" });

    expect(res.status).toBe(500);
    const body = await res.json();
    // NOT the generic "Verification failed": the caller has to be able to
    // tell "your code was wrong" from "your code was right and we dropped it".
    expect(body.error).toBe("verification_incomplete");
    expect(body.message).toContain("nothing was changed");

    // The account is untouched...
    const row = userRow(id);
    expect(row.status).toBe("pending");
    expect(row.email_verified).toBe(0);
    // ...and the code they correctly typed still works, so the advice the
    // message gives them is advice they can act on.
    expect(codeRow(USER_EMAIL).used_at).toBeNull();
  });

  test("the restored code really is redeemable once the fault clears", async () => {
    // The assertion above reads a column; this one proves the column means
    // what it says by driving the same code back through the route.
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(USER_EMAIL, id, "123456");
    blockUserWrites();
    expect((await post("/auth/email/verify", cookie, { code: "123456" })).status).toBe(500);

    db.run("DROP TRIGGER refuse_user_updates");

    const res = await post("/auth/email/verify", cookie, { code: "123456" });
    expect(res.status).toBe(200);
    expect(userRow(id).status).toBe("verified");
  });

  test("/auth/code/verify says so, and issues no session", async () => {
    const id = seedWebUser(USER_EMAIL);
    await plantCode(USER_EMAIL, null, "222222");
    blockUserWrites();

    const res = await app.request(
      "/auth/code/verify",
      {
        method: "POST",
        headers: { Origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ email: USER_EMAIL, code: "222222", remember: false }),
      },
      env(),
    );

    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("sign_in_incomplete");
    // The session INSERT is in the same batch as the promotion, so the
    // rollback takes it with it: no half-signed-in state, and no Set-Cookie
    // for a session row that does not exist.
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM web_sessions").get()?.n).toBe(0);
    expect(res.headers.getSetCookie().some((ck) => ck.startsWith("nemar_session="))).toBe(false);
    expect(userRow(id).status).toBe("pending");
    expect(codeRow(USER_EMAIL).used_at).toBeNull();
  });

  test("/auth/email/change/verify says so, changes nothing, and puts the code back", async () => {
    // The third consumer of a code, and the one that used to rethrow: its
    // catch special-cased a users.email UNIQUE violation and let everything
    // else fall to the outer catch, which answers a generic "Verification
    // failed" 500 and never restores. The address the user just proved they
    // control would then be unreachable until they requested another code.
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    // A code for the NEW address, bound to this account, exactly as
    // /email/change/request writes it.
    await plantCode(NEW_EMAIL, id, "654321", { purpose: EMAIL_CHANGE_PURPOSE });
    blockUserWrites();

    const res = await post("/auth/email/change/verify", cookie, {
      email: NEW_EMAIL,
      code: "654321",
    });

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("email_change_incomplete");
    expect(body.message).toContain("nothing was changed");

    // The address did not move...
    expect(
      db.query<{ email: string }, [number]>("SELECT email FROM users WHERE id = ?").get(id)?.email,
    ).toBe(USER_EMAIL);
    // ...and the code is usable again, which is what the message promises.
    expect(codeRow(NEW_EMAIL).used_at).toBeNull();
  });

  test("/auth/email/change/verify promotes a pending account whose inbox it just proved", async () => {
    // A web sign-up lands `pending` with email_verified=0. Changing the
    // address and redeeming the code proves the inbox, so it must reach
    // `verified` like /email/verify does. Stamping the flag alone left the
    // account at `pending` with a verified email, where /email/verify then
    // answers already_verified and no road out of `pending` remained.
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(NEW_EMAIL, id, "654321", { purpose: EMAIL_CHANGE_PURPOSE });

    const res = await post("/auth/email/change/verify", cookie, {
      email: NEW_EMAIL,
      code: "654321",
    });

    expect(res.status).toBe(200);
    const row = userRow(id);
    expect(row.status).toBe("verified");
    expect(row.email_verified).toBe(1);
    expect(row.service_access).toBe(0);
  });

  test("the restored email-change code really is redeemable once the fault clears", async () => {
    // Reads the column above; drives it here, so "usable again" is a claim the
    // route itself has honoured rather than one a SELECT infers.
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(NEW_EMAIL, id, "654321", { purpose: EMAIL_CHANGE_PURPOSE });
    blockUserWrites();
    expect(
      (await post("/auth/email/change/verify", cookie, { email: NEW_EMAIL, code: "654321" }))
        .status,
    ).toBe(500);

    db.run("DROP TRIGGER refuse_user_updates");

    const res = await post("/auth/email/change/verify", cookie, {
      email: NEW_EMAIL,
      code: "654321",
    });
    expect(res.status).toBe(200);
    expect(
      db.query<{ email: string }, [number]>("SELECT email FROM users WHERE id = ?").get(id)?.email,
    ).toBe(NEW_EMAIL);
    // 10 s, not the 5 s default: #1885 saw this take 5,113 ms in a starved
    // shared test process against about 200 ms when quiet.
  }, 10_000);

  test("/auth/code/verify does not burn a code when the account read fails", async () => {
    // The window this closes: the code used to be consumed immediately after
    // the hash compare, with the account SELECT, the revoked check and the
    // session-statement build all sitting between the burn and the catch that
    // restores it. A failure in any of them reached the outer catch, answered
    // a generic 500, and left the user holding a correctly-typed code that
    // would thereafter read "Invalid or expired code".
    const id = seedWebUser(USER_EMAIL);
    await plantCode(USER_EMAIL, null, "222222");
    const planted = codeRow(USER_EMAIL).id;
    hideUsersTable();

    const res = await app.request(
      "/auth/code/verify",
      {
        method: "POST",
        headers: { Origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ email: USER_EMAIL, code: "222222", remember: false }),
      },
      env(),
    );
    expect(res.status).toBe(500);
    // Nothing was signed in, and no cookie was handed out for a session that
    // does not exist.
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM web_sessions").get()?.n).toBe(0);
    expect(res.headers.getSetCookie().some((ck) => ck.startsWith("nemar_session="))).toBe(false);
    // The point of the test: the code is still spendable.
    expect(
      db
        .query<{ used_at: string | null }, [number]>("SELECT used_at FROM auth_codes WHERE id = ?")
        .get(planted)?.used_at,
    ).toBeNull();

    // And spendable in practice, not just on paper.
    restoreUsersTable();
    const retry = await app.request(
      "/auth/code/verify",
      {
        method: "POST",
        headers: { Origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ email: USER_EMAIL, code: "222222", remember: false }),
      },
      env(),
    );
    expect(retry.status).toBe(200);
    expect(userRow(id).status).toBe("verified");
    expect(retry.headers.getSetCookie().some((ck) => ck.startsWith("nemar_session="))).toBe(true);
  });

  test("a code is NOT restored behind a newer one", async () => {
    // Reviving a code that a rotation had retired would leave two live codes
    // for one inbox, so the restore is skipped when a newer row exists.
    //
    // The fixture is deliberately inside-out: the redeemed code is the newest
    // by TIMESTAMP (which is what the lookup orders by) while a later-id row
    // sits behind it (which is what the guard tests, and what rotation
    // actually produces). The real sequence -- a /request landing between
    // this call's lookup and its restore -- is a race that cannot be staged
    // from outside the route, so this stands in for it; without a fixture
    // like this the guard has no coverage at all.
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    await plantCode(USER_EMAIL, id, "123456");
    const redeemed = codeRow(USER_EMAIL).id;
    await plantCode(USER_EMAIL, id, "999999", { createdIn: "-1 minute" });

    blockUserWrites();
    expect((await post("/auth/email/verify", cookie, { code: "123456" })).status).toBe(500);

    // Spent and left spent: the user is told to request a new one, and the
    // message says that too.
    expect(
      db
        .query<{ used_at: string | null }, [number]>("SELECT used_at FROM auth_codes WHERE id = ?")
        .get(redeemed)?.used_at,
    ).not.toBeNull();
  });
});

describe("an email change by a pending account (#1765)", () => {
  /** Move the session's account to `to` through both change routes, redeeming
   *  the code the request echoed. Returns the verify response. */
  async function changeEmail(cookie: string, to: string): Promise<Response> {
    const requested = await post("/auth/email/change/request", cookie, { email: to });
    expect(requested.status).toBe(200);
    const { dev_code } = (await requested.json()) as { dev_code?: string };
    expect(dev_code).toMatch(/^\d{6}$/);
    return post("/auth/email/change/verify", cookie, { email: to, code: dev_code });
  }

  function emailOf(id: number): string | undefined {
    return db.query<{ email: string }, [number]>("SELECT email FROM users WHERE id = ?").get(id)
      ?.email;
  }

  function allCodes(): number {
    return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM auth_codes").get()?.n ?? -1;
  }

  function verificationRoads(id: number): string[] {
    return db
      .query<{ details: string }, [string]>(
        "SELECT details FROM audit_log WHERE action = 'email_verified' AND resource_id = ? ORDER BY id",
      )
      .all(String(id))
      .map((r) => JSON.parse(r.details).via as string);
  }

  test("changing the address and changing it back leaves both readers agreeing", async () => {
    // The reported sequence: sign up, change the address, change it back, ask
    // for a verification code. The dashboard reads `status` (through
    // /auth/me) and /email/verify/request reads `email_verified`; when the
    // change stamped the flag without the transition, the first said
    // "pending, verify your email" and the second said "already verified",
    // and the account had no way out.
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);

    // Each landed change tells the address it moved away from.
    await withMailCapture(async (calls) => {
      const away = await changeEmail(cookie, NEW_EMAIL);
      expect(away.status).toBe(200);
      expect(emailOf(id)).toBe(NEW_EMAIL);
      // Promoted by the first change already, not by the round trip.
      expect(userRow(id).status).toBe("verified");

      const back = await changeEmail(cookie, USER_EMAIL);
      expect(back.status).toBe(200);
      expect(emailOf(id)).toBe(USER_EMAIL);
      expect(sendsTo(calls, USER_EMAIL).length).toBe(1);
      expect(sendsTo(calls, NEW_EMAIL).length).toBe(1);
    });

    const row = userRow(id);
    expect(row.status).toBe("verified");
    expect(row.email_verified).toBe(1);
    expect(row.service_access).toBe(0);

    // Reader one: the dashboard.
    const me = await app.request("/auth/me", { headers: { Cookie: cookie } }, env());
    expect(me.status).toBe(200);
    const { user } = (await me.json()) as {
      user: { status: string; email_verified: boolean; profile_gaps: { field: string }[] };
    };
    expect(user.status).toBe("active");
    expect(user.email_verified).toBe(true);
    expect(user.profile_gaps.map((g) => g.field)).not.toContain("email_verified");

    // Reader two: the code request. Same answer, and no code issued.
    const codesBefore = allCodes();
    const requested = await post("/auth/email/verify/request", cookie);
    expect(requested.status).toBe(200);
    expect((await requested.json()).already_verified).toBe(true);
    expect(allCodes()).toBe(codesBefore);
    expect(liveCodes(USER_EMAIL)).toBe(0);
  });

  test("a code for the old address is not redeemed by /email/verify once the address has moved", async () => {
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);

    // Mid-verification: a code for the first address is out and unredeemed.
    const asked = await post("/auth/email/verify/request", cookie);
    expect(asked.status).toBe(200);
    const oldCode = ((await asked.json()) as { dev_code: string }).dev_code;
    expect(oldCode).toMatch(/^\d{6}$/);
    const oldCodeId = codeRow(USER_EMAIL).id;

    await withMailCapture(async (calls) => {
      expect((await changeEmail(cookie, NEW_EMAIL)).status).toBe(200);
      // The old inbox is told its address was replaced.
      expect(sendsTo(calls, USER_EMAIL).length).toBe(1);
    });
    expect(emailOf(id)).toBe(NEW_EMAIL);
    expect(userRow(id).status).toBe("verified");
    // The one road to `verified` this account took is the change's own code.
    expect(verificationRoads(id)).toEqual(["email_change"]);

    // The old code is presented after the move. The account is already
    // verified, so /email/verify answers that before it looks any code up,
    // and redeems nothing. /auth/email/change/verify refuses the same code
    // too, since it was issued for verification (#2913; the next describe).
    const late = await post("/auth/email/verify", cookie, { code: oldCode });
    expect(late.status).toBe(200);
    expect((await late.json()).already_verified).toBe(true);
    expect(
      db
        .query<{ used_at: string | null }, [number]>("SELECT used_at FROM auth_codes WHERE id = ?")
        .get(oldCodeId)?.used_at,
    ).toBeNull();
    expect(
      db
        .query<{ n: number }, [string, number]>(
          "SELECT COUNT(*) AS n FROM auth_codes WHERE email = ? AND user_id = ? AND used_at IS NULL",
        )
        .get(NEW_EMAIL, id)?.n,
    ).toBe(0);
    expect(verificationRoads(id)).toEqual(["email_change"]);
    expect(emailOf(id)).toBe(NEW_EMAIL);
  });

  test("a verified account cannot be written back to `pending` with its email still verified", async () => {
    // The stuck shape from the other side: not a flag stamped on a pending
    // row, but a status reset on a verified one.
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);
    expect((await changeEmail(cookie, NEW_EMAIL)).status).toBe(200);

    expect(() => db.run("UPDATE users SET status = 'pending' WHERE id = ?", [id])).toThrow(
      /pending account cannot have a verified email/,
    );
    expect(userRow(id).status).toBe("verified");
    expect(userRow(id).email_verified).toBe(1);
  });

  describe("a code is redeemed only by the flow it was issued for (#2913)", () => {
    function codeById(codeId: number) {
      return db
        .query<{ used_at: string | null; attempts: number }, [number]>(
          "SELECT used_at, attempts FROM auth_codes WHERE id = ?",
        )
        .get(codeId);
    }

    test("a verification code for the old address cannot move the account back", async () => {
      // The reported sequence: ask for a verification code for A, change the
      // address to B, then present A's verification code to the CHANGE route
      // with A as the target. Both flows used to look codes up by (address,
      // account) alone, so this answered 200 and moved the account back to A
      // although no change to A was ever requested.
      const id = seedWebUser(USER_EMAIL);
      const cookie = await sessionCookie(id);

      const asked = await post("/auth/email/verify/request", cookie);
      expect(asked.status).toBe(200);
      const oldCode = ((await asked.json()) as { dev_code: string }).dev_code;
      expect(oldCode).toMatch(/^\d{6}$/);
      const oldCodeId = codeRow(USER_EMAIL).id;

      await withMailCapture(async () => {
        expect((await changeEmail(cookie, NEW_EMAIL)).status).toBe(200);
      });
      expect(emailOf(id)).toBe(NEW_EMAIL);

      await withMailCapture(async (calls) => {
        const back = await post("/auth/email/change/verify", cookie, {
          email: USER_EMAIL,
          code: oldCode,
        });
        expect(back.status).toBe(401);
        // Not "wrong digits": for this route the code does not exist.
        expect((await back.json()).error).toBe("code_expired");
        // No change landed, so nobody is told about one.
        expect(calls.length).toBe(0);
      });

      // The account stays on B, and the only change it made is the one it asked for.
      expect(emailOf(id)).toBe(NEW_EMAIL);
      expect(verificationRoads(id)).toEqual(["email_change"]);
      expect(
        db
          .query<{ n: number }, [string]>(
            "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'email_changed' AND resource_id = ?",
          )
          .get(String(id))?.n,
      ).toBe(1);
      // The refused code was never found, so nothing was spent or counted against it.
      expect(codeById(oldCodeId)).toEqual({ used_at: null, attempts: 0 });
    });

    test("an email-change code cannot verify the address it was issued for", async () => {
      // The other direction. No route leaves an account holding an unverified
      // address it has a live change code for, so the state is arranged: the
      // account's address is set to the change target directly, as any future
      // writer of users.email might leave it. The verify route must still
      // refuse a code that was issued to change the address, not to prove it.
      const id = seedWebUser(USER_EMAIL);
      const cookie = await sessionCookie(id);

      const requested = await post("/auth/email/change/request", cookie, { email: NEW_EMAIL });
      expect(requested.status).toBe(200);
      const changeCode = ((await requested.json()) as { dev_code: string }).dev_code;
      const changeCodeId = codeRow(NEW_EMAIL).id;

      db.run("UPDATE users SET email = ? WHERE id = ?", [NEW_EMAIL, id]);

      const res = await post("/auth/email/verify", cookie, { code: changeCode });
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe("code_expired");
      expect(userRow(id).status).toBe("pending");
      expect(userRow(id).email_verified).toBe(0);
      expect(verificationRoads(id)).toEqual([]);
      expect(codeById(changeCodeId)).toEqual({ used_at: null, attempts: 0 });
    });

    test("each flow still redeems its own code", async () => {
      const id = seedWebUser(USER_EMAIL);
      const cookie = await sessionCookie(id);

      const asked = await post("/auth/email/verify/request", cookie);
      expect(asked.status).toBe(200);
      const verifyCode = ((await asked.json()) as { dev_code: string }).dev_code;
      expect((await post("/auth/email/verify", cookie, { code: verifyCode })).status).toBe(200);
      expect(userRow(id).status).toBe("verified");
      expect(verificationRoads(id)).toEqual(["verify_endpoint"]);

      await withMailCapture(async () => {
        expect((await changeEmail(cookie, NEW_EMAIL)).status).toBe(200);
      });
      expect(emailOf(id)).toBe(NEW_EMAIL);
    });

    test("a code issued before codes carried a purpose is refused by both flows", async () => {
      // Rows written before migration 0192 have purpose NULL. Which flow wrote
      // one cannot be recovered, so neither redeems it; it expires within 10
      // minutes of being issued and the user asks for a new one.
      const id = seedWebUser(USER_EMAIL);
      const cookie = await sessionCookie(id);
      await plantCode(USER_EMAIL, id, "123456", { purpose: null });
      await plantCode(NEW_EMAIL, id, "654321", { purpose: null });

      const verify = await post("/auth/email/verify", cookie, { code: "123456" });
      expect(verify.status).toBe(401);
      expect((await verify.json()).error).toBe("code_expired");

      const change = await post("/auth/email/change/verify", cookie, {
        email: NEW_EMAIL,
        code: "654321",
      });
      expect(change.status).toBe(401);
      expect((await change.json()).error).toBe("code_expired");

      expect(emailOf(id)).toBe(USER_EMAIL);
      expect(userRow(id).status).toBe("pending");
    });
  });
});

describe("POST /auth/email/verify/request", () => {
  test("issues a code for the session's own address and echoes it in non-production", async () => {
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);

    const res = await post("/auth/email/verify/request", cookie);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dev_code).toMatch(/^\d{6}$/);
    expect(liveCodes(USER_EMAIL)).toBe(1);

    // Round-trip the echoed code through the real endpoint: the two halves
    // agree on the hashing, the (email, user) binding and the TTL.
    const verified = await post("/auth/email/verify", cookie, { code: body.dev_code });
    expect(verified.status).toBe(200);
    expect(userRow(id).status).toBe("verified");
  });

  test("an already-verified account gets an answer, not a code", async () => {
    const id = seedWebUser(USER_EMAIL, "approved");
    db.run("UPDATE users SET email_verified = 1 WHERE id = ?", [id]);
    const cookie = await sessionCookie(id);

    const res = await post("/auth/email/verify/request", cookie);
    expect(res.status).toBe(200);
    expect((await res.json()).already_verified).toBe(true);
    expect(liveCodes(USER_EMAIL)).toBe(0);
  });

  test("without a session it is a 401, and no code is issued", async () => {
    const id = seedWebUser(USER_EMAIL);
    const res = await post("/auth/email/verify/request", "");
    expect(res.status).toBe(401);
    expect(liveCodes(USER_EMAIL)).toBe(0);
    expect(userRow(id).status).toBe("pending");
  });

  test("the per-minute bucket refuses a second request", async () => {
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);

    expect((await post("/auth/email/verify/request", cookie)).status).toBe(200);
    const second = await post("/auth/email/verify/request", cookie);
    expect(second.status).toBe(429);
    expect(liveCodes(USER_EMAIL)).toBe(1);
  });
});

describe("POST /auth/code/verify (the sign-in road to verified)", () => {
  test("signing in with an emailed code promotes a pending account", async () => {
    seedAdmin();
    const id = seedWebUser(USER_EMAIL);
    // A sign-in code carries no user_id (0066): that is what separates it
    // from the account-bound verification and email-change codes.
    await plantCode(USER_EMAIL, null, "222222");

    let signIn!: Response;
    const calls = await withMailCapture(async (calls) => {
      signIn = await app.request(
        "/auth/code/verify",
        {
          method: "POST",
          headers: { Origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ email: USER_EMAIL, code: "222222", remember: false }),
        },
        env(),
      );
      expect(signIn.status).toBe(200);
      expect((await signIn.clone().json()).user.status).toBe("active");
      return calls;
    });

    const row = userRow(id);
    expect(row.status).toBe("verified");
    expect(row.email_verified).toBe(1);
    expect(sendsTo(calls, ADMIN_EMAIL).length).toBe(1);
    // The session row rides in the SAME transaction as the promotion, so the
    // cookie the response set must actually resolve. A batch that silently
    // dropped the session INSERT would still return 200 with a Set-Cookie
    // for a session that does not exist.
    const setCookie = signIn.headers.getSetCookie().find((c) => c.startsWith("nemar_session="));
    expect(setCookie).toBeDefined();
    const me = await app.request(
      "/auth/me",
      { headers: { Cookie: (setCookie ?? "").split(";")[0] } },
      env(),
    );
    expect((await me.json()).user?.status).toBe("active");
    expect(
      db
        .query<{ details: string }, [string]>(
          "SELECT details FROM audit_log WHERE action = 'email_verified' AND resource_id = ?",
        )
        .get(String(id))?.details,
    ).toContain("code_signin");
  });

  test("a revoked account is refused, and nothing about it is touched", async () => {
    // The revoked check sits between the code compare and the write, so a
    // reordering that moved the promotion above it would silently re-activate
    // an account an admin had revoked.
    const id = seedWebUser(USER_EMAIL, "revoked");
    await plantCode(USER_EMAIL, null, "444444");

    const res = await app.request(
      "/auth/code/verify",
      {
        method: "POST",
        headers: { Origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ email: USER_EMAIL, code: "444444", remember: false }),
      },
      env(),
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Account revoked");

    const row = userRow(id);
    expect(row.status).toBe("revoked");
    expect(row.email_verified).toBe(0);
    // No session was issued either -- a revoked account must not end the
    // request holding a cookie.
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM web_sessions").get()?.n).toBe(0);
  });

  test("an approved account signing in keeps its tier and re-notifies nobody", async () => {
    // The promotion is conditional on `status = 'pending'`. If it were an
    // unconditional write, every sign-in would demote an approved account to
    // the base tier and silently revoke its upload access.
    seedAdmin();
    const id = seedWebUser(USER_EMAIL, "approved");
    db.run("UPDATE users SET service_access = 1 WHERE id = ?", [id]);
    await plantCode(USER_EMAIL, null, "333333");

    const calls = await withMailCapture(async (calls) => {
      const res = await app.request(
        "/auth/code/verify",
        {
          method: "POST",
          headers: { Origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ email: USER_EMAIL, code: "333333", remember: false }),
        },
        env(),
      );
      expect(res.status).toBe(200);
      return calls;
    });

    const row = userRow(id);
    expect(row.status).toBe("approved");
    expect(row.service_access).toBe(1);
    expect(row.email_verified).toBe(1);
    expect(sendsTo(calls, ADMIN_EMAIL).length).toBe(0);
  });
});

describe("GET /auth/me", () => {
  test("reports a `verified` account as active, and says the email is verified", async () => {
    const id = seedWebUser(USER_EMAIL, "verified");
    db.run("UPDATE users SET email_verified = 1 WHERE id = ?", [id]);
    const cookie = await sessionCookie(id);

    const res = await app.request("/auth/me", { headers: { Cookie: cookie } }, env());
    expect(res.status).toBe(200);
    const { user } = await res.json();
    // The mapping that migration 0075 depends on: without it every account
    // it moved to `verified` reads as pending with nothing to act on.
    expect(user.status).toBe("active");
    expect(user.email_verified).toBe(true);
    // Active, but not yet allowed to upload -- two fields, two meanings.
    expect(user.service_access).toBe(false);
  });

  test("reports a `pending` account as pending with an unverified email", async () => {
    const id = seedWebUser(USER_EMAIL);
    const cookie = await sessionCookie(id);

    const { user } = await (
      await app.request("/auth/me", { headers: { Cookie: cookie } }, env())
    ).json();
    expect(user.status).toBe("pending");
    expect(user.email_verified).toBe(false);
  });
});
