/**
 * Engine-level tests for migrations 0066 (auth_codes.user_id) and 0192
 * (auth_codes.purpose) and the email-change rate buckets (#911 hardening):
 *   - the sign-in and email-change flows can never redeem each other's codes
 *     (the "structural instead of emergent" separation the migration exists for)
 *   - the email-change and email-verification flows, which share user_id, can
 *     never redeem each other's codes either (#2913)
 *   - the atomic INSERT guard enforces all three buckets: per-target 1/min,
 *     per-target 5/hour, and per-account 5/hour across ALL targets
 *
 * Runs the production SQL — imported from services/auth-code.ts (the
 * account-bound insert/lookup, shared since ADR 0040 phase 2 with the
 * email-verification flow) and auth-web.ts (the sign-in lookup), never
 * copied, so the test cannot drift from what the routes execute — against
 * real in-memory
 * SQLite via the shared freshDb helper. No mocks. Complements the live-worker
 * E2E in test/auth-passwordless.test.ts, which proves the HTTP-level guards
 * but deliberately avoids driving the shared dev worker into a rate-limit
 * state that would poison subsequent runs inside the same window.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SIGNIN_CODE_LOOKUP_SQL } from "../src/routes/auth-web.js";
import {
  CODE_TTL_MINUTES,
  EMAIL_CHANGE_PURPOSE,
  EMAIL_VERIFY_PURPOSE,
  PER_HOUR_LIMIT,
  PER_MINUTE_LIMIT,
  USER_BOUND_CODE_INSERT_SQL,
  USER_BOUND_CODE_LOOKUP_SQL,
  type UserBoundCodePurpose,
} from "../src/services/auth-code.js";
import { freshDb } from "./helpers/d1.js";

/** Run the production guarded INSERT for an account-bound code (an email
 *  change unless `purpose` says otherwise); returns rows changed (0 = a bucket
 *  refused it). */
function guardedInsert(
  db: Database,
  email: string,
  userId: number,
  purpose: UserBoundCodePurpose = EMAIL_CHANGE_PURPOSE,
): number {
  return db
    .prepare(USER_BOUND_CODE_INSERT_SQL)
    .run(
      email,
      "hash",
      CODE_TTL_MINUTES * 60,
      userId,
      purpose,
      email,
      PER_MINUTE_LIMIT,
      email,
      PER_HOUR_LIMIT,
      userId,
      PER_HOUR_LIMIT,
    ).changes;
}

/** Direct insert bypassing the guard, for arranging preconditions.
 *  createdAgo is an SQLite datetime modifier, e.g. "-5 minutes". An
 *  account-bound code is an email-change code unless `purpose` says otherwise;
 *  a sign-in code (userId null) has no purpose. */
function insertCode(
  db: Database,
  opts: {
    email: string;
    userId: number | null;
    createdAgo?: string;
    purpose?: UserBoundCodePurpose | null;
  },
): void {
  const purpose =
    opts.purpose !== undefined ? opts.purpose : opts.userId === null ? null : EMAIL_CHANGE_PURPOSE;
  db.prepare(
    `INSERT INTO auth_codes (email, code_hash, expires_at, user_id, created_at, purpose)
     VALUES (?, 'hash', '9999-01-01 00:00:00', ?, datetime('now', ?), ?)`,
  ).run(opts.email, opts.userId, opts.createdAgo ?? "-0 seconds", purpose);
}

describe("migration 0066: auth_codes.user_id", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
  });

  test("column exists and is nullable (sign-in codes leave it NULL)", () => {
    insertCode(db, { email: "signin@nemar.org", userId: null });
    insertCode(db, { email: "change@nemar.org", userId: 7 });
    const rows = db.prepare("SELECT email, user_id FROM auth_codes ORDER BY id").all() as Array<{
      email: string;
      user_id: number | null;
    }>;
    expect(rows).toEqual([
      { email: "signin@nemar.org", user_id: null },
      { email: "change@nemar.org", user_id: 7 },
    ]);
  });

  test("a change code is invisible to the sign-in lookup", () => {
    insertCode(db, { email: "shared@lab.org", userId: 7 });
    expect(db.prepare(SIGNIN_CODE_LOOKUP_SQL).get("shared@lab.org")).toBeFalsy();
  });

  test("a sign-in code is invisible to the change-verify lookup", () => {
    insertCode(db, { email: "shared@lab.org", userId: null });
    expect(
      db.prepare(USER_BOUND_CODE_LOOKUP_SQL).get("shared@lab.org", 7, EMAIL_CHANGE_PURPOSE),
    ).toBeFalsy();
    expect(
      db.prepare(USER_BOUND_CODE_LOOKUP_SQL).get("shared@lab.org", 7, EMAIL_VERIFY_PURPOSE),
    ).toBeFalsy();
  });

  test("each lookup sees exactly its own kind for the same address", () => {
    // The shared-inbox scenario the migration comment names: both flows have
    // live codes for one address, and each query resolves only its own.
    insertCode(db, { email: "shared@lab.org", userId: null });
    insertCode(db, { email: "shared@lab.org", userId: 7 });
    const signin = db.prepare(SIGNIN_CODE_LOOKUP_SQL).get("shared@lab.org") as { id: number };
    const change = db
      .prepare(USER_BOUND_CODE_LOOKUP_SQL)
      .get("shared@lab.org", 7, EMAIL_CHANGE_PURPOSE) as {
      id: number;
    };
    expect(signin).toBeTruthy();
    expect(change).toBeTruthy();
    expect(signin.id).not.toBe(change.id);
  });

  test("another signed-in user cannot see someone else's change code", () => {
    insertCode(db, { email: "shared@lab.org", userId: 7 });
    expect(
      db.prepare(USER_BOUND_CODE_LOOKUP_SQL).get("shared@lab.org", 8, EMAIL_CHANGE_PURPOSE),
    ).toBeFalsy();
  });
});

describe("migration 0192: auth_codes.purpose", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
  });

  test("a verification code is invisible to the change lookup, and a change code to the verify lookup", () => {
    // #2913: both flows bind the code to the account, so (address, account)
    // alone could not tell them apart once the account's address had moved.
    insertCode(db, { email: "old@lab.org", userId: 7, purpose: EMAIL_VERIFY_PURPOSE });
    insertCode(db, { email: "new@lab.org", userId: 7, purpose: EMAIL_CHANGE_PURPOSE });
    expect(
      db.prepare(USER_BOUND_CODE_LOOKUP_SQL).get("old@lab.org", 7, EMAIL_CHANGE_PURPOSE),
    ).toBeFalsy();
    expect(
      db.prepare(USER_BOUND_CODE_LOOKUP_SQL).get("new@lab.org", 7, EMAIL_VERIFY_PURPOSE),
    ).toBeFalsy();
    expect(
      db.prepare(USER_BOUND_CODE_LOOKUP_SQL).get("old@lab.org", 7, EMAIL_VERIFY_PURPOSE),
    ).toBeTruthy();
    expect(
      db.prepare(USER_BOUND_CODE_LOOKUP_SQL).get("new@lab.org", 7, EMAIL_CHANGE_PURPOSE),
    ).toBeTruthy();
  });

  test("the guarded INSERT stores the purpose it is given", () => {
    expect(guardedInsert(db, "self@lab.org", 7, EMAIL_VERIFY_PURPOSE)).toBe(1);
    expect(guardedInsert(db, "target@lab.org", 7, EMAIL_CHANGE_PURPOSE)).toBe(1);
    expect(db.prepare("SELECT email, purpose FROM auth_codes ORDER BY id").all()).toEqual([
      { email: "self@lab.org", purpose: EMAIL_VERIFY_PURPOSE },
      { email: "target@lab.org", purpose: EMAIL_CHANGE_PURPOSE },
    ]);
  });

  test("a misspelled purpose is refused at the INSERT", () => {
    expect(() =>
      insertCode(db, {
        email: "x@lab.org",
        userId: 7,
        purpose: "email_verification" as UserBoundCodePurpose,
      }),
    ).toThrow(/CHECK constraint failed/);
  });

  test("an account-bound code written before 0192 stays and is refused by both lookups", () => {
    // Applied over a populated table, as in production: the rows keep their
    // place with a NULL purpose, and neither flow redeems one.
    const migrations = join(import.meta.dir, "../src/db/migrations");
    const target = "0192_auth_codes_purpose.sql";
    const old = new Database(":memory:");
    for (const file of readdirSync(migrations)
      .filter((f) => f.endsWith(".sql") && f < target)
      .sort()) {
      old.exec(readFileSync(join(migrations, file), "utf8"));
    }
    old.run(
      `INSERT INTO auth_codes (email, code_hash, expires_at, user_id)
       VALUES ('inflight@lab.org', 'hash', '9999-01-01 00:00:00', 7),
              ('signin@lab.org', 'hash', '9999-01-01 00:00:00', NULL)`,
    );

    old.exec(readFileSync(join(migrations, target), "utf8"));

    expect(old.prepare("SELECT email, user_id, purpose FROM auth_codes ORDER BY id").all()).toEqual(
      [
        { email: "inflight@lab.org", user_id: 7, purpose: null },
        { email: "signin@lab.org", user_id: null, purpose: null },
      ],
    );
    for (const purpose of [EMAIL_VERIFY_PURPOSE, EMAIL_CHANGE_PURPOSE]) {
      expect(
        old.prepare(USER_BOUND_CODE_LOOKUP_SQL).get("inflight@lab.org", 7, purpose),
      ).toBeFalsy();
    }
    // Sign-in codes are untouched by the purpose: still found by their own lookup.
    expect(old.prepare(SIGNIN_CODE_LOOKUP_SQL).get("signin@lab.org")).toBeTruthy();
  });
});

describe("account-bound code expiry", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
  });

  test("the guarded INSERT adds the TTL in seconds to the database clock", () => {
    expect(guardedInsert(db, "self@lab.org", 7, EMAIL_VERIFY_PURPOSE)).toBe(1);
    expect(
      db.query("SELECT unixepoch(expires_at) - unixepoch(created_at) AS ttl FROM auth_codes").get(),
    ).toEqual({ ttl: CODE_TTL_MINUTES * 60 });
  });
});

describe("email-change rate buckets (guarded INSERT)", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
  });

  test("per-target 1/min: an immediate repeat to the same address is refused", () => {
    expect(guardedInsert(db, "new@nemar.org", 1)).toBe(1);
    expect(guardedInsert(db, "new@nemar.org", 1)).toBe(0);
  });

  test("per-target 5/hour holds even when each request clears the minute bucket", () => {
    for (let i = 0; i < PER_HOUR_LIMIT; i++) {
      insertCode(db, { email: "new@nemar.org", userId: 1, createdAgo: `-${i + 2} minutes` });
    }
    expect(guardedInsert(db, "new@nemar.org", 1)).toBe(0);
  });

  test("per-account 5/hour caps one account across DISTINCT targets", () => {
    // The bucket the #911 hardening added: without it a session could cycle
    // fresh addresses to spray codes, since the per-email buckets reset with
    // every new target.
    for (let i = 0; i < PER_HOUR_LIMIT; i++) {
      expect(guardedInsert(db, `target-${i}@nemar.org`, 2)).toBe(1);
    }
    expect(guardedInsert(db, "target-fresh@nemar.org", 2)).toBe(0);
  });

  test("one account at its cap does not throttle another account", () => {
    for (let i = 0; i < PER_HOUR_LIMIT; i++) {
      guardedInsert(db, `target-${i}@nemar.org`, 2);
    }
    expect(guardedInsert(db, "other@nemar.org", 3)).toBe(1);
  });

  test("sign-in codes (user_id NULL) do not consume any account's bucket", () => {
    // user_id = ? never matches NULL rows, so a burst of sign-in codes for
    // unrelated addresses leaves every account's change budget intact.
    for (let i = 0; i < PER_HOUR_LIMIT + 2; i++) {
      insertCode(db, { email: `signin-${i}@nemar.org`, userId: null });
    }
    expect(guardedInsert(db, "new@nemar.org", 4)).toBe(1);
  });

  test("codes older than the hour window free the account bucket again", () => {
    for (let i = 0; i < PER_HOUR_LIMIT; i++) {
      insertCode(db, { email: `target-${i}@nemar.org`, userId: 5, createdAgo: "-61 minutes" });
    }
    expect(guardedInsert(db, "target-fresh@nemar.org", 5)).toBe(1);
  });
});
