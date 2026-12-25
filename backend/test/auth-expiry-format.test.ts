/** CI TIER: unit-pure. Real Hono dispatch and migrated SQLite in-process. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { SQL_DATETIME_RE, toSqlDatetime } from "../src/lib/sql-time";
import { authOrcidRoutes } from "../src/routes/auth-orcid";
import { SIGNIN_CODE_LOOKUP_SQL, authWebRoutes } from "../src/routes/auth-web";
import {
  CODE_TTL_MINUTES,
  EMAIL_CHANGE_PURPOSE,
  EMAIL_VERIFY_PURPOSE,
  USER_BOUND_CODE_LOOKUP_SQL,
} from "../src/services/auth-code";
import { verifyCliState } from "../src/services/orcid-auth";
import { issueSession } from "../src/services/web-session";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const ORIGIN = "http://localhost";
const USER_EMAIL = "expiry@nemar.test";
const NEW_EMAIL = "new-expiry@nemar.test";
const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
app.route("/auth", authWebRoutes);
app.route("/auth", authOrcidRoutes);

let db: Database;
let env: Bindings;

beforeEach(() => {
  db = freshDb();
  env = {
    DB: realD1(db),
    ENVIRONMENT: "test",
    APP_BASE_URL: ORIGIN,
    ENCRYPTION_KEY: "local-auth-expiry-fixture",
    ORCID_CLIENT_ID: "local-fixture",
    ORCID_CLIENT_SECRET: "local-fixture",
  } as Bindings;
});

afterEach(() => db.close());

function seedUser(verified = true): number {
  return Number(
    db.run(
      `INSERT INTO users (username, email, status, role, email_verified)
       VALUES ('expiryuser', ?, ?, 'member', ?)`,
      [USER_EMAIL, verified ? "verified" : "pending", Number(verified)],
    ).lastInsertRowid,
  );
}

async function sessionCookie(userId: number): Promise<string> {
  const { cookieIdRaw } = await issueSession(env, userId, false, null, null, "email_code");
  return `nemar_session=${cookieIdRaw}`;
}

function post(path: string, body: object, cookie = ""): Promise<Response> {
  return app.request(
    `${ORIGIN}/auth${path}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: cookie },
      body: JSON.stringify(body),
    },
    env,
  );
}

async function expectCodeExpiry(email: string, userId: number | null, purpose: string | null) {
  const stored = await env.DB.prepare(
    `SELECT expires_at,
            expires_at BETWEEN datetime('now', ?) AND datetime('now', ?) AS within_ttl
       FROM auth_codes WHERE email = ? AND user_id IS ? AND purpose IS ?`,
  )
    .bind(
      `+${CODE_TTL_MINUTES - 1} minutes`,
      `+${CODE_TTL_MINUTES + 1} minutes`,
      email,
      userId,
      purpose,
    )
    .first<{ expires_at: string; within_ttl: number }>();
  expect(stored?.expires_at).toMatch(SQL_DATETIME_RE);
  expect(stored?.within_ttl).toBe(1);
}

test("sign-in code is stored in SQLite format within its TTL", async () => {
  seedUser();
  expect((await post("/code/request", { email: USER_EMAIL })).status).toBe(200);
  await expectCodeExpiry(USER_EMAIL, null, null);
});

test("email-change code is stored in SQLite format within its TTL", async () => {
  const userId = seedUser();
  const response = await post(
    "/email/change/request",
    { email: NEW_EMAIL },
    await sessionCookie(userId),
  );
  expect(response.status).toBe(200);
  await expectCodeExpiry(NEW_EMAIL, userId, EMAIL_CHANGE_PURPOSE);
});

test("email-verification code is stored in SQLite format within its TTL", async () => {
  const userId = seedUser(false);
  expect((await post("/email/verify/request", {}, await sessionCookie(userId))).status).toBe(200);
  await expectCodeExpiry(USER_EMAIL, userId, EMAIL_VERIFY_PURPOSE);
});

test("ORCID link expiry uses the instant from the signed state", async () => {
  const userId = seedUser();
  const response = await post("/orcid/cli-start", {}, await sessionCookie(userId));
  expect(response.status).toBe(200);
  const { authorize_url } = (await response.json()) as { authorize_url: string };
  const token = new URL(authorize_url).searchParams.get("t");
  const state = await verifyCliState(token, env.ENCRYPTION_KEY, Date.now());
  if (!state) throw new Error("Expected a signed ORCID link state");
  const row = await env.DB.prepare("SELECT expires_at FROM orcid_link_intents WHERE nonce = ?")
    .bind(state.nonce)
    .first<{ expires_at: string }>();
  expect(row?.expires_at).toBe(toSqlDatetime(state.exp));
});

test("both code lookups refuse rows one second past expiry", async () => {
  const userId = seedUser();
  const cookie = await sessionCookie(userId);
  expect((await post("/code/request", { email: USER_EMAIL })).status).toBe(200);
  expect((await post("/email/change/request", { email: NEW_EMAIL }, cookie)).status).toBe(200);

  const signin = env.DB.prepare(SIGNIN_CODE_LOOKUP_SQL).bind(USER_EMAIL);
  const change = env.DB.prepare(USER_BOUND_CODE_LOOKUP_SQL).bind(
    NEW_EMAIL,
    userId,
    EMAIL_CHANGE_PURPOSE,
  );
  expect(await signin.first()).not.toBeNull();
  expect(await change.first()).not.toBeNull();
  db.run("UPDATE auth_codes SET expires_at = datetime('now', '-1 seconds')");
  expect(await signin.first()).toBeNull();
  expect(await change.first()).toBeNull();

  // Keep the ISO control on today's UTC date during the first second after midnight.
  db.run(`UPDATE auth_codes SET expires_at = MAX(
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 seconds'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now', 'start of day')
  )`);
  expect(await signin.first()).not.toBeNull();
  expect(await change.first()).not.toBeNull();
});

test("SQLite compares equal instants differently when one uses ISO text", () => {
  expect(
    db
      .query(
        `SELECT (date('now') || 'T00:00:00.000Z') > datetime('now') AS iso_live,
              (date('now') || ' 00:00:00') > datetime('now') AS sql_live`,
      )
      .get(),
  ).toEqual({ iso_live: 1, sql_live: 0 });
});

test("migration normalizes only UTC ISO expiries and changes zero rows on replay", () => {
  const userId = seedUser();
  const iso = "2026-09-10T11:07:21.484Z";
  const sqlTime = "2026-09-10 11:07:21";
  const offset = "2026-09-10T11:07:21+02:00";
  const lowercase = "2026-09-10t11:07:21.484Z";
  const isoNoMillis = "2026-09-10T11:07:21Z";
  for (const [index, value] of [iso, sqlTime, offset, lowercase, isoNoMillis].entries()) {
    db.run("INSERT INTO auth_codes (email, code_hash, expires_at) VALUES (?, 'fixture', ?)", [
      `${index}@nemar.test`,
      value,
    ]);
    db.run(
      "INSERT INTO orcid_link_intents (nonce, user_id, mode, expires_at) VALUES (?, ?, 'link', ?)",
      [String(index), userId, value],
    );
  }
  db.run(
    "INSERT INTO tokens (user_id, api_key_hash, api_key_prefix, expires_at) VALUES (?, 'fixture', 'fixture', ?)",
    [userId, iso],
  );
  db.run("UPDATE users SET verification_expires_at = ? WHERE id = ?", [iso, userId]);

  const migrations = join(import.meta.dir, "../src/db/migrations");
  const [file] = readdirSync(migrations).filter((name) => name.endsWith("_auth_expiry_format.sql"));
  if (!file) throw new Error("Missing auth expiry migration");
  const migration = readFileSync(join(migrations, file), "utf8");
  const changes = db.query<{ count: number }, []>("SELECT total_changes() AS count");
  const before = changes.get()?.count;
  db.exec(migration);
  const expected = [sqlTime, sqlTime, offset, lowercase, sqlTime].map((expires_at) => ({
    expires_at,
  }));
  expect(db.query("SELECT expires_at FROM auth_codes ORDER BY id").all()).toEqual(expected);
  expect(db.query("SELECT expires_at FROM orcid_link_intents ORDER BY nonce").all()).toEqual(
    expected,
  );
  expect(db.query("SELECT expires_at FROM tokens WHERE user_id = ?").get(userId)).toEqual({
    expires_at: iso,
  });
  expect(db.query("SELECT verification_expires_at FROM users WHERE id = ?").get(userId)).toEqual({
    verification_expires_at: iso,
  });
  const after = changes.get()?.count;
  expect(after).toBe((before ?? 0) + 4);
  db.exec(migration);
  expect(changes.get()?.count).toBe(after);
});
