/**
 * CI TIER: unit-pure
 *
 * "One person, one account" requires case-insensitive email uniqueness.
 * Exercise the database backstop after the verify route's pre-check has passed.
 */

import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { authWebRoutes } from "../src/routes/auth-web";
import { EMAIL_CHANGE_PURPOSE, hashAuthCode } from "../src/services/auth-code";
import { issueSession } from "../src/services/web-session";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";

const OLD_EMAIL = "old.address@example.org";
const NEW_EMAIL = "new.address@example.org";
const CODE = "654321";
const ACTOR_ID = 1;
const CONSUME_SQL =
  "UPDATE auth_codes SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL";

async function verifyChange(db: Database, competingEmail?: string): Promise<Response> {
  db.run(
    `INSERT INTO users (id, username, email, status, email_verified)
     VALUES (?, 'actor', ?, 'verified', 1)`,
    [ACTOR_ID, OLD_EMAIL],
  );

  let inserted = false;
  const env = {
    DB: interceptingD1(realD1(db), (sql) => {
      if (sql !== CONSUME_SQL || inserted || competingEmail === undefined) return;
      db.run(
        `INSERT INTO users (username, email, status, email_verified)
         VALUES ('competitor', ?, 'verified', 1)`,
        [competingEmail],
      );
      inserted = true;
    }),
    ENVIRONMENT: "test",
    ENCRYPTION_KEY: "email-change-test-encryption-key",
    WEB_SESSION_COOKIE_DOMAIN: "",
  } as Bindings;
  const { cookieIdRaw } = await issueSession(env, ACTOR_ID, false, null, null, "orcid");
  db.run(
    `INSERT INTO auth_codes (email, code_hash, expires_at, user_id, purpose)
     VALUES (?, ?, datetime('now', '+10 minutes'), ?, ?)`,
    [NEW_EMAIL, await hashAuthCode(CODE, env), ACTOR_ID, EMAIL_CHANGE_PURPOSE],
  );

  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/auth", authWebRoutes);
  return app.request(
    "/auth/email/change/verify",
    {
      method: "POST",
      headers: {
        Origin: "https://nemar.org",
        Cookie: `nemar_session=${cookieIdRaw}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: NEW_EMAIL, code: CODE }),
    },
    env,
  );
}

function actorEmail(db: Database): string | undefined {
  return db.query<{ email: string }, [number]>("SELECT email FROM users WHERE id = ?").get(ACTOR_ID)
    ?.email;
}

test.each([NEW_EMAIL, "New.Address@Example.org"])(
  "a competing claim for %s leaves the address and audit unchanged and spends the code",
  async (competingEmail) => {
    using db = freshDb();
    const res = await verifyChange(db, competingEmail);
    expect(await res.json()).toMatchObject({ error: "email_in_use" });
    expect(res.status).toBe(409);
    expect(actorEmail(db)).toBe(OLD_EMAIL);
    expect(
      db
        .query("SELECT 1 FROM audit_log WHERE user_id = ? AND action = 'email_changed'")
        .get(ACTOR_ID),
    ).toBeNull();
    expect(
      db
        .query("SELECT used_at FROM auth_codes WHERE user_id = ? AND email = ?")
        .get(ACTOR_ID, NEW_EMAIL),
    ).toEqual({ used_at: expect.any(String) });
  },
);

test("an uncontested address change lands", async () => {
  using db = freshDb();
  const res = await verifyChange(db);
  expect(res.status).toBe(200);
  expect(actorEmail(db)).toBe(NEW_EMAIL);
});
