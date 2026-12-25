/**
 * POST /users/me/upload-access/request (ADR 0042, #1253, epic #1250).
 *
 * ADR 0040 made admin approval the single writer of `service_access` and left
 * users with no way to ask for it: the 403 pointed at a support page. This is
 * the ask, and it is also the export-control review packet, so what it refuses
 * and what it mails are the whole point.
 *
 * Real engine throughout: bun:sqlite behind realD1 with every migration
 * applied, real Hono dispatch through `authMiddleware` (so BOTH credential
 * paths are the production ones), real hashed API keys, real session issuance
 * via issueSession, real zod validation. The two external boundaries are local
 * `Bun.serve()` instances, not mocks: GitHub's `/users/:login` through the
 * `NEMAR_GITHUB_API_URL` override, and the recording EMAIL binding, so
 * services/email.ts builds its real HTML and passes its real delivery fence.
 *
 * The load-bearing assertions are about what does NOT happen: a second request
 * must not mail the admins twice, and the requester must never be mailed at
 * all.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { userRoutes } from "../src/routes/users";
import { hashApiKey } from "../src/services/token";
import { issueSession } from "../src/services/web-session";
import type { Bindings, Variables } from "../src/types/bindings";
import { CAPTURE_EMAIL, sendsTo, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";

const USER_KEY = "uploadreq-user-key-0123456789abcdef0123456789ab";
const ENCRYPTION_KEY = "upload-access-test-encryption-key-0123456789";
/** `@nemar.test` is on DEV_EMAIL_ALLOWLIST below, which is what lets the admin
 *  notification reach the recording binding so it can be counted at all. */
const USER_EMAIL = "requester@nemar.test";
const ADMIN_EMAIL = "uploadadmin@nemar.test";
const WHY = "Depositing our lab's 64-channel EEG study of motor imagery, 40 participants.";

/** GitHub logins the local GitHub server resolves. Anything else 404s, which
 *  is how validateGitHubUsername reports "does not exist". */
let knownGitHubLogins: Set<string>;
/** Requested handle -> the canonical login GitHub answers with, when they
 *  differ (a rename, or a case variant). */
let canonicalGitHubLogins: Map<string, string>;
/** Set to a 5xx to make the lookup UNAVAILABLE rather than an answer. */
let githubStatus: number;
let server: ReturnType<typeof Bun.serve>;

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

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      if (githubStatus !== 200) {
        return new Response(JSON.stringify({ message: "upstream" }), { status: githubStatus });
      }
      const login = new URL(req.url).pathname.match(/^\/users\/(.+)$/)?.[1];
      if (login && knownGitHubLogins.has(login)) {
        return new Response(
          JSON.stringify({ login: canonicalGitHubLogins.get(login) ?? login, id: 4242 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://localhost:${server.port}`;
});

afterAll(() => {
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  server.stop(true);
});

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    ENCRYPTION_KEY,
    EMAIL: CAPTURE_EMAIL,
    DEV_EMAIL_ALLOWLIST: "@nemar.test",
    // Admin notifications are production-only by default
    // (getAdminEmailsForCategory's fence in services/email.ts); this suite
    // is about the review card's content and retry semantics, not about
    // that fence, so it opts back in deliberately. The fence itself is
    // covered separately below and in email-delivery-fence.test.ts.
    DEV_ADMIN_NOTIFICATIONS: "1",
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    GITHUB_ADMIN_PAT: "test-pat-never-used-against-a-real-host",
    WEB_SESSION_COOKIE_DOMAIN: "",
  } as unknown as Bindings;
}

function seedAdmin(): void {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access)
     VALUES ('uploadadmin', ?, 'x', 'approved', 'admin', 1, 1)`,
  ).run(ADMIN_EMAIL);
}

/** Every column the request needs, filled. Individual tests blank out the one
 *  they are about, so the fixture is complete by default and each refusal test
 *  changes exactly one thing. */
interface Overrides {
  username?: string | null;
  given_name?: string | null;
  family_name?: string | null;
  github_username?: string | null;
  city?: string | null;
  country?: string | null;
  affiliation?: string | null;
  email_verified?: number;
  /** 1 by default: an unverified iD is its own refusal (#1271), so the fixture
   *  carries a proven one and the tests about it blank it deliberately. */
  orcid_verified?: number;
  /** `person` by default; `service`/`test` kinds are exempt from the
   *  `orcid_verified` row (epic #1272 phase 4, #1284; ADR 0048). */
  account_kind?: "person" | "service" | "test";
  service_access?: number;
  status?: string;
  upload_access_requested_at?: string | null;
}

async function seedRequester(overrides: Overrides = {}): Promise<number> {
  const row = {
    username: "arivers",
    given_name: "Ada",
    family_name: "Rivers",
    github_username: "adarivers",
    city: "San Diego",
    country: "USA",
    affiliation: "Swartz Center",
    email_verified: 1,
    orcid_verified: 1,
    account_kind: "person" as const,
    service_access: 0,
    status: "verified",
    upload_access_requested_at: null,
    ...overrides,
  };
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        given_name, family_name, github_username, city, country, affiliation,
                        orcid, orcid_verified, signup_source, service_access,
                        upload_access_requested_at, account_kind)
     VALUES (?, ?, 'x', ?, 'member', ?, ?, ?, ?, ?, ?, ?,
             '0000-0002-1825-0097', ?, 'web', ?, ?, ?)`,
  ).run(
    row.username,
    USER_EMAIL,
    row.status,
    row.email_verified,
    row.given_name,
    row.family_name,
    row.github_username,
    row.city,
    row.country,
    row.affiliation,
    row.orcid_verified,
    row.service_access,
    row.upload_access_requested_at,
    row.account_kind,
  );
  const u = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?")
    .get(USER_EMAIL);
  if (!u) throw new Error("seed: requester insert failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(USER_KEY),
    USER_KEY.slice(0, 8),
  );
  return u.id;
}

function requestWithToken(why: string = WHY): Promise<Response> {
  return app.request(
    "/users/me/upload-access/request",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${USER_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ why }),
    },
    env(),
  );
}

async function requestWithCookie(userId: number, why: string = WHY): Promise<Response> {
  const { cookieIdRaw } = await issueSession(env(), userId, false, null, null, "orcid");
  return app.request(
    "/users/me/upload-access/request",
    {
      method: "POST",
      headers: { Cookie: `nemar_session=${cookieIdRaw}`, "content-type": "application/json" },
      body: JSON.stringify({ why }),
    },
    env(),
  );
}

/** Re-open the account for another request, without re-seeding its token. */
function clearRequest(id: number): void {
  db.query(
    "UPDATE users SET upload_access_requested_at = NULL, upload_access_notified_at = NULL WHERE id = ?",
  ).run(id);
}

function notifiedAt(id: number): string | null {
  return (
    db
      .query<{ upload_access_notified_at: string | null }, [number]>(
        "SELECT upload_access_notified_at FROM users WHERE id = ?",
      )
      .get(id)?.upload_access_notified_at ?? null
  );
}

function storedRow(id: number) {
  return db
    .query<{ upload_access_requested_at: string | null; description: string | null }, [number]>(
      "SELECT upload_access_requested_at, description FROM users WHERE id = ?",
    )
    .get(id);
}

beforeEach(() => {
  db = freshDb();
  knownGitHubLogins = new Set(["adarivers"]);
  canonicalGitHubLogins = new Map();
  githubStatus = 200;
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/users", userRoutes);
  seedAdmin();
});

describe("upload-access request: preconditions", () => {
  test("a why text under 20 characters is refused, naming `why`", async () => {
    await seedRequester();

    const res = await requestWithToken("too short");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("why_required");
    expect(body.missing).toEqual(["why"]);
  });

  test("the why bounds are inclusive at both ends", async () => {
    // Both boundaries, both sides: a `<=` slipped in for a `<` survives a test
    // that only ever passes 9 and 400 characters.
    await seedRequester();
    const seedRequesterId = async () =>
      db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get(USER_EMAIL)
        ?.id ?? 0;

    expect((await requestWithToken("x".repeat(19))).status).toBe(400);
    expect((await requestWithToken("x".repeat(501))).status).toBe(400);
    expect((await (await requestWithToken("x".repeat(501))).json()).error).toBe("why_required");

    // 20 and 500 are accepted. The stamp is cleared between them because the
    // first success opens the request and every later call short-circuits on
    // it -- which would make the second assertion pass for the wrong reason.
    const id = await seedRequesterId();
    expect((await withMailCapture(() => requestWithToken("x".repeat(20)))).status).toBe(201);
    clearRequest(id);
    expect((await withMailCapture(() => requestWithToken("x".repeat(500)))).status).toBe(201);
  });

  test("an unverified inbox is refused before anything about the profile", async () => {
    // Should be unreachable in a well-formed catalog -- authMiddleware admits
    // only `verified`/`approved`, and both roads to `verified` set
    // email_verified. Nothing in the SCHEMA ties the two together, though, so
    // this row is constructible and the check is not decorative.
    await seedRequester({ email_verified: 0, username: null });

    const res = await requestWithToken();
    expect(res.status).toBe(400);
    const body = await res.json();
    // The username is missing too; the inbox is what it is told to fix first.
    expect(body.error).toBe("email_not_verified");
    expect(body.missing).toEqual(["email_verified"]);
  });

  test("every missing profile field is reported at once, in one refusal", async () => {
    await seedRequester({ username: null, city: "  ", country: null });

    const res = await requestWithToken();
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("profile_incomplete");
    // Whitespace counts as absent, which is why `city` is in this list.
    expect(body.missing).toEqual(["username", "city", "country"]);
  });

  test("the missing list is in the API's own field order, not the row's", async () => {
    // Non-adjacent fields, so the order is a property of the check rather than
    // of which columns happen to be blank: a client rendering `missing` in the
    // order it arrives should get username before country every time.
    await seedRequester({ username: null, country: null });

    expect((await (await requestWithToken()).json()).missing).toEqual(["username", "country"]);
  });

  test("a missing name is reported as its two fields, not as one", async () => {
    // ADR 0041 needs both halves to cite a depositor, so a client has to be
    // able to highlight exactly the half that is absent.
    await seedRequester({ family_name: null });

    const body = await (await requestWithToken()).json();
    expect(body.missing).toEqual(["family_name"]);
  });

  test("an account lacking only its affiliation is not refused: that row blocks compute alone", async () => {
    // Epic #2021 phase D1 added `affiliation` to the gap matrix with the block `compute_access` ONLY.
    // The upload-access `missing` list is the matrix filtered to `upload_access`, so it must come out
    // exactly as it did before the row existed: a person is not turned away from upload access for
    // a field only compute asks for. MUTATION: drop the block argument of `profileGapFields` in
    // `checkUploadAccessRequest`, and this account is refused with `missing: ["affiliation"]`.
    await seedRequester({ affiliation: null });

    const res = await withMailCapture(() => requestWithToken());
    expect(res.status).toBe(201);
  });

  test("the missing list is unchanged when the affiliation is blank beside other gaps", async () => {
    await seedRequester({ affiliation: null, username: null, country: null });

    const res = await requestWithToken();
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("profile_incomplete");
    expect(body.missing).toEqual(["username", "country"]);
  });

  test("an unverified ORCID iD is refused, by name", async () => {
    // The gate #1271 adds: `nemar auth signup` takes a TYPED iD and leaves the
    // flag at 0, so a CLI account can claim someone else's. An admin reviewing
    // an export-control request needs the record proved, and the requester
    // needs to be told which record it is -- hence the field name, not just
    // "profile incomplete".
    await seedRequester({ orcid_verified: 0 });

    const res = await requestWithToken();
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("profile_incomplete");
    expect(body.missing).toEqual(["orcid_verified"]);
  });

  test("the same row with the iD verified is accepted", async () => {
    // The other half of the previous test: nothing else about this account
    // changed, so the refusal above was the ORCID row and not something the
    // fixture happened to be missing.
    await seedRequester({ orcid_verified: 1 });

    const res = await withMailCapture(() => requestWithToken());
    expect(res.status).toBe(201);
    expect((await res.json()).already_requested).toBe(false);
  });

  test("a service-kind account is not blocked by the ORCID row", async () => {
    // Epic #1272 phase 4 (ADR 0048): a service account has no human signing
    // in to it to prove an identity, so it must not be locked out of asking.
    await seedRequester({ orcid_verified: 0, account_kind: "service" });

    const res = await withMailCapture(() => requestWithToken());
    expect(res.status).toBe(201);
  });

  test("the ORCID row is listed in matrix order among the rest", async () => {
    // Between the name and the GitHub handle, which is where both surfaces
    // render it (#1271; nemarOrg/website#312).
    await seedRequester({ orcid_verified: 0, family_name: null, country: null });

    expect((await (await requestWithToken()).json()).missing).toEqual([
      "family_name",
      "orcid_verified",
      "country",
    ]);
  });

  test("a GitHub handle that does not resolve is refused", async () => {
    await seedRequester({ github_username: "ghost-account-42" });

    const res = await requestWithToken();
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("github_username_unverified");
    expect(body.missing).toEqual(["github_username"]);
  });

  test("a refused request writes nothing", async () => {
    const id = await seedRequester({ country: null });

    await requestWithToken();
    const row = storedRow(id);
    expect(row?.upload_access_requested_at).toBeNull();
    expect(row?.description).toBeNull();
  });
});

describe("upload-access request: success", () => {
  test("stores the stamp and the why text, and audits it", async () => {
    const id = await seedRequester();

    const res = await withMailCapture(() => requestWithToken());
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      ok: true,
      already_requested: false,
      email_sent: true,
      admins_notified: 1,
    });

    const row = storedRow(id);
    expect(row?.upload_access_requested_at).toBeTruthy();
    expect(row?.description).toBe(WHY);

    const audit = db
      .query<{ user_id: number; details: string | null }, [string]>(
        "SELECT user_id, details FROM audit_log WHERE action = ?",
      )
      .all("upload_access_requested");
    expect(audit).toHaveLength(1);
    expect(audit[0].user_id).toBe(id);
    // The channel is derived from the credential, never from the body.
    expect(JSON.parse(audit[0].details ?? "{}")).toMatchObject({
      via: "cli",
      why_chars: WHY.length,
    });
  });

  test("mails the admins exactly one review card carrying every review field", async () => {
    await seedRequester();

    const calls = await withMailCapture(async (captured) => {
      await requestWithToken();
      return captured;
    });

    const toAdmin = sendsTo(calls, ADMIN_EMAIL);
    expect(toAdmin).toHaveLength(1);
    expect(toAdmin[0].subject).toBe("[NEMAR] Upload access requested: arivers");
    const html = toAdmin[0].html;
    for (const field of [
      "arivers",
      "Ada Rivers",
      USER_EMAIL,
      "0000-0002-1825-0097",
      "adarivers",
      "San Diego",
      "USA",
      "Swartz Center",
    ]) {
      expect(html).toContain(field);
    }
    // The why text arrives HTML-ESCAPED. Asserted in its escaped form rather
    // than by choosing a fixture without an apostrophe: escapeHtml running over
    // user-supplied prose in an admin's inbox is the property worth pinning.
    expect(html).toContain(WHY.replace("'", "&#39;"));
    // The command an admin runs next, keyed on the username the request
    // guarantees exists.
    expect(html).toContain("nemar admin users approve");
  });

  test("nothing is sent to the requester", async () => {
    // The request is a message to the admins. A "we got your request" mail
    // would be a second delivery path to keep working for no new information.
    await seedRequester();

    const calls = await withMailCapture(async (captured) => {
      await requestWithToken();
      return captured;
    });
    expect(sendsTo(calls, USER_EMAIL)).toHaveLength(0);
  });

  test("a web session is accepted as well as a bearer token", async () => {
    const id = await seedRequester();

    const res = await withMailCapture(() => requestWithCookie(id));
    expect(res.status).toBe(201);

    const audit = db
      .query<{ details: string | null }, [string]>("SELECT details FROM audit_log WHERE action = ?")
      .all("upload_access_requested");
    // The channel follows the credential that authenticated the request.
    expect(JSON.parse(audit[0].details ?? "{}").via).toBe("web");
  });
});

describe("upload-access request: the production-only admin-notification fence", () => {
  test("on a dev-configured app without the opt-in, the request still succeeds but mails no admin", async () => {
    const id = await seedRequester();
    // The plain env(), minus the DEV_ADMIN_NOTIFICATIONS opt-in the rest of
    // this file adds -- ADMIN_EMAIL is still on DEV_EMAIL_ALLOWLIST, so a
    // failure here would mean the per-recipient delivery fence let this
    // through; it is getAdminEmailsForCategory's separate production-only
    // fence that must stop it.
    const noOptInEnv = { ...env(), DEV_ADMIN_NOTIFICATIONS: undefined } as unknown as Bindings;

    const calls = await withMailCapture(async (captured) => {
      const res = await app.request(
        "/users/me/upload-access/request",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${USER_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ why: WHY }),
        },
        noOptInEnv,
      );
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({
        ok: true,
        already_requested: false,
        email_sent: false,
        admins_notified: 0,
      });
      return captured;
    });

    expect(sendsTo(calls, ADMIN_EMAIL)).toHaveLength(0);
    // The request itself is still recorded -- only the mail is suppressed.
    const row = storedRow(id);
    expect(row?.upload_access_requested_at).toBeTruthy();
  });
});

describe("upload-access request: asking twice", () => {
  test("the second call reports the open request and mails nobody", async () => {
    const id = await seedRequester();

    const calls = await withMailCapture(async (captured) => {
      await requestWithToken();
      const second = await requestWithToken("A completely different reason, also long enough.");
      expect(second.status).toBe(200);
      const body = await second.json();
      expect(body.already_requested).toBe(true);
      expect(body.requested_at).toBeTruthy();
      return captured;
    });

    expect(sendsTo(calls, ADMIN_EMAIL)).toHaveLength(1);
    // The stored text is the FIRST one: an open request is not editable by
    // re-submitting it, or the admin's inbox and the row would disagree.
    expect(storedRow(id)?.description).toBe(WHY);
    expect(
      db
        .query<{ n: number }, [string]>("SELECT COUNT(*) as n FROM audit_log WHERE action = ?")
        .get("upload_access_requested")?.n,
    ).toBe(1);
  });

  test("an open request is reported even when the profile has since regressed", async () => {
    // The request is already with an admin; telling its owner to go fix their
    // profile would read as though it had failed.
    const id = await seedRequester({ upload_access_requested_at: "2026-09-01T00:00:00Z" });
    db.query("UPDATE users SET city = NULL WHERE id = ?").run(id);

    const res = await requestWithToken();
    expect(res.status).toBe(200);
    expect((await res.json()).already_requested).toBe(true);
    // 10 s, not the 5 s default: #1885 saw this take 5,055 ms in a starved
    // shared test process against about 250 ms when quiet.
  }, 10_000);
});

describe("upload-access request: the GitHub handle on the card", () => {
  test("the card carries GitHub's canonical login, not what was stored", async () => {
    // GitHub resolves renames and case variants to a canonical login, and the
    // review card is what an admin reads before adding that account as a
    // repository collaborator. Rendering the stored spelling would show them a
    // handle that is not the one they will be granting access to.
    canonicalGitHubLogins.set("adarivers", "AdaRivers");
    await seedRequester();

    const calls = await withMailCapture(async (captured) => {
      await requestWithToken();
      return captured;
    });
    const html = sendsTo(calls, ADMIN_EMAIL)[0].html;
    expect(html).toContain("https://github.com/AdaRivers");
    expect(html).not.toContain("https://github.com/adarivers");
  });

  test("a GitHub outage is a 503, not a claim that the handle is wrong", async () => {
    // #1052. Telling a requester their handle does not exist sends them to
    // Settings to change a field that is already right, and the change does not
    // help -- the request keeps failing until GitHub recovers, silently.
    githubStatus = 503;
    const id = await seedRequester();

    const res = await requestWithToken();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("github_unavailable");
    // Nothing about the ACCOUNT is wrong, so a client rendering `missing` as
    // "fields to fix" must be handed nothing to render.
    expect(body.missing).toEqual([]);
    // And the request is not half-written: it is retryable as-is.
    expect(storedRow(id)?.upload_access_requested_at).toBeNull();
  });
});

describe("upload-access request: an undelivered notification", () => {
  test("a request nobody received is stored, reported, and NOT stamped as notified", async () => {
    const id = await seedRequester();

    const res = await withMailCapture(() => requestWithToken(), {
      code: "E_INTERNAL_SERVER_ERROR",
    });
    // The request itself succeeded: it is on the row and in the admin queue.
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.already_requested).toBe(false);
    // ...and the caller is told the admins were not reached, rather than being
    // handed an unqualified ok:true.
    expect(body.email_sent).toBe(false);
    expect(body.admins_notified).toBe(0);

    expect(notifiedAt(id)).toBeNull();
    expect(storedRow(id)?.upload_access_requested_at).toBeTruthy();
  });

  test("the next call re-sends instead of short-circuiting", async () => {
    // Without the second stamp this is where request-once becomes
    // request-NEVER: the row says answered, the idempotency guard refuses to
    // act, and no admin ever learns the request exists.
    const id = await seedRequester();
    await withMailCapture(() => requestWithToken(), { code: "E_INTERNAL_SERVER_ERROR" });

    const calls = await withMailCapture(async (captured) => {
      const second = await requestWithToken();
      expect(second.status).toBe(200);
      const body = await second.json();
      expect(body.already_requested).toBe(true);
      expect(body.email_sent).toBe(true);
      expect(body.admins_notified).toBe(1);
      return captured;
    });

    expect(sendsTo(calls, ADMIN_EMAIL)).toHaveLength(1);
    expect(notifiedAt(id)).toBeTruthy();
  });

  test("a delivered request is never re-sent", async () => {
    await seedRequester();
    await withMailCapture(() => requestWithToken());

    const calls = await withMailCapture(async (captured) => {
      const second = await requestWithToken();
      expect((await second.json()).email_sent).toBe(true);
      return captured;
    });
    expect(sendsTo(calls, ADMIN_EMAIL)).toHaveLength(0);
  });

  test("the retry carries the ORIGINAL why text, read back off the row", async () => {
    // The retry does not re-read the request body, so the card an admin
    // eventually gets is the one the user actually submitted.
    await seedRequester();
    await withMailCapture(() => requestWithToken(), { code: "E_INTERNAL_SERVER_ERROR" });

    const calls = await withMailCapture(async (captured) => {
      await requestWithToken("An entirely different sentence, comfortably long enough.");
      return captured;
    });
    expect(sendsTo(calls, ADMIN_EMAIL)[0].html).toContain(WHY.replace("'", "&#39;"));
  });

  test("no eligible admin still succeeds, and says nobody was notified", async () => {
    db.query("DELETE FROM users WHERE username = 'uploadadmin'").run();
    const id = await seedRequester();

    const calls = await withMailCapture(async (captured) => {
      const res = await requestWithToken();
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.email_sent).toBe(false);
      expect(body.admins_notified).toBe(0);
      return captured;
    });

    expect(calls).toHaveLength(0);
    // Unstamped, so a later run (once an admin exists again) still notifies.
    expect(notifiedAt(id)).toBeNull();
  });
});

describe("upload-access request: already granted", () => {
  test("409s once the account holds upload access", async () => {
    await seedRequester({ service_access: 1, status: "approved" });

    const res = await requestWithToken();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("already_approved");
  });

  test("a granted account cannot re-open a request by asking again", async () => {
    const id = await seedRequester({
      service_access: 1,
      status: "approved",
      upload_access_requested_at: "2026-08-01T00:00:00Z",
    });

    const calls = await withMailCapture(async (captured) => {
      await requestWithToken();
      return captured;
    });
    expect(sendsTo(calls, ADMIN_EMAIL)).toHaveLength(0);
    expect(storedRow(id)?.upload_access_requested_at).toBe("2026-08-01T00:00:00Z");
  });
});
