/**
 * The ORCID proof is a compute-access gap, and the status and the request agree on it (#2098, ADR 0045).
 *
 * Before #2098 the matrix's `orcid_verified` row blocked upload access only, so `GET /users/me` and
 * `GET /auth/me` told an account with no ORCID sign-in that nothing it lacked stopped compute access,
 * and `POST /users/me/compute-access/request` then refused it `orcid_not_proven`. Compute access asks
 * for an ORCID sign-in (an `oauth_identities` row), which an owner's attestation (ADR 0106: the
 * `orcid_verified` flag with no sign-in) is not, so the sign-in is its own row, `orcid_signed_in`,
 * blocking compute access alone (ADR 0106, amendment of 2026-12-02). The status and the request read
 * it through one SELECT expression (`orcidSignedInSql`) and one matrix call, with the account's kind.
 * The trap that change carries: a gap call that leaves the proof or the kind out reads every account
 * as unproven and refuses everyone `orcid_not_proven`.
 *
 * Real engine throughout: bun:sqlite behind realD1 with every migration applied, the real `userRoutes`
 * and `authWebRoutes` behind their real middleware, real hashed API keys, real session issuance. The one
 * external mail boundary uses a recording EMAIL binding. No mocks of NEMAR logic.
 *
 * `COMPUTE_TERMS_PUBLISHED` is false, so the two payloads withhold every `compute_access` block until
 * the terms are published (the owner's ruling, see `ProfileGapOptions`). The published view is shown on
 * `profileGapsForRow`, the row adapter both payloads call, as `profile-gaps-route.test.ts` does.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { COMPUTE_TERMS_VERSION } from "../../shared/contract/compute-terms";
import { userMeResponseSchema, webUserSchema } from "../../shared/contract/user";
import {
  PUBLIC_USER_BY_EMAIL_SQL,
  PUBLIC_USER_BY_ID_SQL,
  authWebRoutes,
} from "../src/routes/auth-web";
import { USERS_ME_ROW_SQL, userRoutes } from "../src/routes/users";
import {
  type ProfileGapRow,
  orcidSignedInSql,
  profileGapsForRow,
} from "../src/services/profile-gaps";
import { hashApiKey } from "../src/services/token";
import { SESSION_LOOKUP_SQL, hashCookieId, issueSession } from "../src/services/web-session";
import type { Bindings, Variables } from "../src/types/bindings";
import { CAPTURE_EMAIL, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";

const USER_KEY = "orcidgap-user-key-0123456789abcdef0123456789ab";
const ENCRYPTION_KEY = "orcid-gap-test-encryption-key-0123456789abcdef";
const USER_EMAIL = "orcidgap-person@nemar.test";
/** A made-up iD with a valid checksum; no real ORCID host is reached. */
const ORCID = "0000-0002-1825-0097";
const PURPOSE =
  "Run ICA decompositions on public EEG datasets for a methods comparison, 40 subjects.";

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    ENCRYPTION_KEY,
    EMAIL: CAPTURE_EMAIL,
    DEV_EMAIL_ALLOWLIST: "@nemar.test",
    FROM_EMAIL: "NEMAR <noreply@nemar.org>",
    WEB_SESSION_COOKIE_DOMAIN: "",
  } as unknown as Bindings;
}

interface Seed {
  /** Whether an ORCID sign-in row exists, and the flag says so too: the two agree for a real account. */
  proven: boolean;
  /** The flag set with no sign-in row behind it: an owner's attestation (ADR 0106). */
  attested?: boolean;
  account_kind?: "person" | "service" | "test";
  city?: string | null;
}

async function seed({
  proven,
  attested = false,
  account_kind = "person",
  city = "San Diego",
}: Seed): Promise<number> {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        given_name, family_name, github_username, city, country, affiliation,
                        orcid, orcid_verified, signup_source, service_access, account_kind)
     VALUES ('orcidgap', ?, 'x', 'verified', 'member', 1, 'Ada', 'Rivers', 'adarivers', ?, 'USA',
             'Swartz Center', ?, ?, 'cli', 0, ?)`,
  ).run(USER_EMAIL, city, ORCID, proven || attested ? 1 : 0, account_kind);
  const u = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?")
    .get(USER_EMAIL);
  if (!u) throw new Error("seed: insert failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(USER_KEY),
    USER_KEY.slice(0, 8),
  );
  if (proven) {
    db.query(
      "INSERT INTO oauth_identities (user_id, provider, provider_subject) VALUES (?, 'orcid', ?)",
    ).run(u.id, ORCID);
  }
  return u.id;
}

function rowFor(): ProfileGapRow {
  const row = db
    .query<ProfileGapRow, [string]>(
      `SELECT status, account_kind, email_verified, orcid_verified,
              ${orcidSignedInSql("users.id")} AS orcid_signed_in, username, given_name, family_name,
              github_username, city, country, affiliation FROM users WHERE email = ?`,
    )
    .get(USER_EMAIL);
  if (!row) throw new Error("row vanished");
  return row;
}

type Gap = { field: string; blocks: readonly string[] };

async function usersMeGaps(): Promise<Gap[]> {
  const res = await app.request(
    "/users/me",
    { headers: { Authorization: `Bearer ${USER_KEY}` } },
    env(),
  );
  const gaps = userMeResponseSchema.parse(await res.json()).user.profile_gaps;
  if (gaps === undefined) throw new Error("GET /users/me carried no profile_gaps key");
  return gaps;
}

async function authMeGaps(userId: number): Promise<Gap[]> {
  const { cookieIdRaw } = await issueSession(env(), userId, false, null, null, "orcid");
  const res = await app.request(
    "/auth/me",
    { headers: { Cookie: `nemar_session=${cookieIdRaw}` } },
    env(),
  );
  return webUserSchema.parse((await res.json()).user).profile_gaps;
}

async function requestCompute(): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await withMailCapture(() =>
    app.request(
      "/users/me/compute-access/request",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${USER_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ purpose: PURPOSE, accept_terms_version: COMPUTE_TERMS_VERSION }),
      },
      env(),
    ),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The fields whose published gap names compute access: what a status would tell the person. */
function computeGapsPublished(): string[] {
  return profileGapsForRow(rowFor(), { computeTermsPublished: true })
    .filter((g) => g.blocks.includes("compute_access"))
    .map((g) => g.field);
}

beforeEach(() => {
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/users", userRoutes);
  app.route("/auth", authWebRoutes);
});

describe("an account with no ORCID sign-in (#2098)", () => {
  test("both payloads list the upload gap, and once published the sign-in gap joins it", async () => {
    const id = await seed({ proven: false });
    // Unpublished (the production constant): the payloads carry the upload gap only.
    const expected = [
      { field: "orcid_verified", blocks: ["upload_access"], set_on: ["web", "cli"] },
    ];
    expect(await usersMeGaps()).toEqual(expected);
    expect(await authMeGaps(id)).toEqual(expected);
    expect(profileGapsForRow(rowFor())).toEqual(expected);
    // Published: the same row adapter adds the sign-in, which blocks compute access alone.
    expect(profileGapsForRow(rowFor(), { computeTermsPublished: true })).toEqual([
      ...expected,
      { field: "orcid_signed_in", blocks: ["compute_access"], set_on: ["web", "cli"] },
    ]);
  });

  test("its compute request is refused orcid_not_proven, the field the status names", async () => {
    await seed({ proven: false });
    const { status, body } = await requestCompute();
    expect(status).toBe(400);
    expect(body.error).toBe("orcid_not_proven");
    expect(body.missing).toEqual(["orcid_signed_in"]);
    expect(computeGapsPublished()).toEqual(body.missing as string[]);
  });
});

describe("an attested account with no ORCID sign-in (ADR 0106, amendment of 2026-12-02)", () => {
  test("once published, its status names the sign-in as a compute gap, and nothing for upload", async () => {
    // MUTATION: put `compute_access` back on the `orcid_verified` row (origin/dev before this change)
    // and this account shows no gap at all, the divergence #2098 is about.
    const id = await seed({ proven: false, attested: true });
    // Unpublished (the production constant): nothing, since the one gap blocks compute access alone.
    expect(await usersMeGaps()).toEqual([]);
    expect(await authMeGaps(id)).toEqual([]);
    expect(profileGapsForRow(rowFor())).toEqual([]);
    expect(profileGapsForRow(rowFor(), { computeTermsPublished: true })).toEqual([
      { field: "orcid_signed_in", blocks: ["compute_access"], set_on: ["web", "cli"] },
    ]);
  });

  test("its compute request is refused orcid_not_proven, naming the field the status names", async () => {
    await seed({ proven: false, attested: true });
    const { status, body } = await requestCompute();
    expect(status).toBe(400);
    expect(body.error).toBe("orcid_not_proven");
    expect(body.missing).toEqual(["orcid_signed_in"]);
    expect(computeGapsPublished()).toEqual(body.missing as string[]);
  });
});

describe("the four payload rows select the sign-in (#2098)", () => {
  // While the compute terms are unpublished the routes' `profile_gaps` cannot show the sign-in gap, so
  // a payload query that dropped `orcid_signed_in` would pass every route test and then raise the gap
  // for everyone at publication. These run the routes' own SQL against the real schema. MUTATION:
  // drop `orcidSignedInColumn` from any one of the four and its case fails (undefined, not 0 or 1).
  async function signedInPerQuery(id: number): Promise<Record<string, unknown>> {
    const { cookieIdRaw } = await issueSession(env(), id, false, null, null, "orcid");
    const read = (sql: string, ...binds: (string | number)[]) =>
      (db.query(sql).get(...binds) as { orcid_signed_in?: unknown } | null)?.orcid_signed_in;
    return {
      usersMe: read(USERS_ME_ROW_SQL, id, id),
      codeVerify: read(PUBLIC_USER_BY_EMAIL_SQL, USER_EMAIL),
      byId: read(PUBLIC_USER_BY_ID_SQL, id),
      session: read(SESSION_LOOKUP_SQL, await hashCookieId(cookieIdRaw), "app"),
    };
  }

  test("1 for an account that signed in with ORCID", async () => {
    const id = await seed({ proven: true });
    expect(await signedInPerQuery(id)).toEqual({ usersMe: 1, codeVerify: 1, byId: 1, session: 1 });
  });

  test("0 for an attested account with no sign-in row", async () => {
    const id = await seed({ proven: false, attested: true });
    expect(await signedInPerQuery(id)).toEqual({ usersMe: 0, codeVerify: 0, byId: 0, session: 0 });
  });
});

describe("the request is unchanged for every other account", () => {
  test("a proven iD and a complete profile: no gap, and the request is accepted", async () => {
    // The trap: a gap call without the proof refuses this account `profile_incomplete`.
    const id = await seed({ proven: true });
    expect(await usersMeGaps()).toEqual([]);
    expect(await authMeGaps(id)).toEqual([]);
    expect(computeGapsPublished()).toEqual([]);
    const { status, body } = await requestCompute();
    expect([status, body.error]).toEqual([201, undefined]);
    const stored = db
      .query<{ compute_access: string }, [number]>("SELECT compute_access FROM users WHERE id = ?")
      .get(id);
    expect(stored?.compute_access).toBe("requested");
  });

  for (const account_kind of ["service", "test"] as const) {
    test(`a ${account_kind} account with no sign-in shows no ORCID gap and is not refused for it`, async () => {
      // The trap's other half: a gap call without the kind refuses this account too.
      const id = await seed({ proven: false, account_kind });
      expect(await usersMeGaps()).toEqual([]);
      expect(await authMeGaps(id)).toEqual([]);
      expect(computeGapsPublished()).toEqual([]);
      const { status, body } = await requestCompute();
      expect([status, body.error]).toEqual([201, undefined]);
    });
  }

  test("a proven iD and a missing city is refused profile_incomplete naming city alone", async () => {
    await seed({ proven: true, city: null });
    const { status, body } = await requestCompute();
    expect(status).toBe(400);
    expect(body.error).toBe("profile_incomplete");
    expect(body.missing).toEqual(["city"]);
    expect(computeGapsPublished()).toEqual(["city"]);
  });
});
