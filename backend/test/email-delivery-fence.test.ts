/**
 * Tests for the non-production email delivery fence (issue #957): dev D1 is
 * not purged of the `users` table (roughly 609 real addresses, see
 * AGENTS.md) and the dev worker holds a live EMAIL binding, so a manual
 * send (a per-user transactional email, or `nemar admin notify`'s group
 * broadcast) must not be able to reach a real address outside production.
 *
 * Covers:
 *   - isRecipientAllowlisted / isEmailDeliveryAllowed / redactRecipient:
 *     the pure predicates, exhaustively. A `@domain` entry admits mail only
 *     under a reserved TLD that can never deliver (`.test`, `.example`,
 *     `.invalid`, `.localhost`); `@nemar.org` admits nothing (issue #1280).
 *   - sendEmail's fence (driven through a real exported wrapper,
 *     sendRevocationEmail -- not a hand-copied re-implementation): a
 *     suppressed send never reaches the network and rejects with
 *     DevEmailFenceError; an allowed send passes the fence and reaches the
 *     EMAIL binding, captured in memory.
 *   - sendBroadcast's fence (services/broadcast.ts): the SAME predicate,
 *     applied per-recipient to a batch before any chunk is built, so
 *     `nemar admin notify` -- the highest-blast-radius manual flow -- gets
 *     the identical guarantee as a single transactional send.
 *   - isAdminNotificationAllowed / getAdminEmailsForCategory: a SEPARATE,
 *     stricter fence for admin-facing notification mail (new-user approval,
 *     upload-access/publication requests, import recovery, cron digests).
 *     The dev worker's own admin account is on DEV_EMAIL_ALLOWLIST above (so
 *     staging sign-in codes reach it), which means the recipient-level fence
 *     alone does NOT stop admin notifications from reaching it outside
 *     production -- this fence stops them being generated at all. Real D1
 *     (freshDb/realD1) for getAdminEmailsForCategory's own query.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { sendBroadcast } from "../src/services/broadcast";
import {
  type AdminNotificationEnv,
  DevEmailFenceError,
  type EmailDeliveryEnv,
  getAdminEmailsForCategory,
  isAdminNotificationAllowed,
  isEmailDeliveryAllowed,
  isRecipientAllowlisted,
  redactRecipient,
  sendRevocationEmail,
} from "../src/services/email";
import { CAPTURE_EMAIL, withMailCapture } from "./helpers/cloudflare-email";
import { freshDb, realD1 } from "./helpers/d1";

/** The ignored-entry note, spelled out here so a test fails if the wording drifts. */
const IGNORED_ENTRY_NOTE =
  "DEV_EMAIL_ALLOWLIST holds a domain entry outside .test, .example, .invalid and .localhost, which is ignored; list exact addresses";

/** Every console.warn line `run` emits, with console.warn restored afterwards. */
async function captureWarnings(run: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    await run();
  } finally {
    console.warn = realWarn;
  }
  return warnings;
}

/** Strings that hide a second address behind a reserved-TLD domain. */
const SMUGGLED_RECIPIENTS = ["v@gmail.com,a@nemar.test", "v@gmail.com@nemar.test"];

// ---------------------------------------------------------------------------
// isRecipientAllowlisted
// ---------------------------------------------------------------------------

describe("isRecipientAllowlisted", () => {
  test("unset/empty allowlist matches nothing (fail-closed)", () => {
    expect(isRecipientAllowlisted("alice@example.org", undefined)).toBe(false);
    expect(isRecipientAllowlisted("alice@example.org", "")).toBe(false);
    expect(isRecipientAllowlisted("alice@example.org", "   ")).toBe(false);
  });

  test("matches an exact address, case-insensitively", () => {
    expect(isRecipientAllowlisted("alice@example.org", "alice@example.org")).toBe(true);
    expect(isRecipientAllowlisted("Alice@Example.ORG", "alice@example.org")).toBe(true);
    expect(isRecipientAllowlisted("bob@example.org", "alice@example.org")).toBe(false);
  });

  test("@nemar.org admits nothing: a real-domain entry is ignored", () => {
    expect(isRecipientAllowlisted("anyone@nemar.org", "@nemar.org")).toBe(false);
    expect(isRecipientAllowlisted("ANYONE@NEMAR.ORG", "@NEMAR.ORG")).toBe(false);
    expect(isRecipientAllowlisted("testAdmin@nemar.org", "@nemar.test,@nemar.org")).toBe(false);
    for (const entry of [
      "@example.org",
      "@gmail.com",
      "@test.nemar.org",
      "@nemar.testing",
      "@nemar.latest",
      "@nemar.contest",
    ]) {
      const recipient = `someone${entry}`;
      expect([entry, isRecipientAllowlisted(recipient, entry)]).toEqual([entry, false]);
    }
  });

  test("an @domain entry under a reserved TLD admits that exact domain, case-insensitively", () => {
    expect(isRecipientAllowlisted("a@nemar.test", "@nemar.test")).toBe(true);
    expect(isRecipientAllowlisted("A@NEMAR.TEST", "@nemar.test")).toBe(true);
    expect(isRecipientAllowlisted("a@nemar.test", "@NEMAR.TEST")).toBe(true);
    for (const domain of ["nemar.example", "nemar.invalid", "nemar.localhost"]) {
      expect([domain, isRecipientAllowlisted(`a@${domain}`, `@${domain}`)]).toEqual([domain, true]);
    }
    expect(isRecipientAllowlisted("a@notnemar.test", "@nemar.test")).toBe(false);
  });

  test("a reserved-TLD @domain entry does not match a subdomain or a suffix", () => {
    // domain comparison is the whole domain, not `includes` or `endsWith`.
    expect(isRecipientAllowlisted("a@sub.nemar.test", "@nemar.test")).toBe(false);
    expect(isRecipientAllowlisted("a@nemar.test.evil.com", "@nemar.test")).toBe(false);
  });

  test("a recipient that is not one plain address matches nothing", () => {
    for (const recipient of SMUGGLED_RECIPIENTS) {
      expect([recipient, isRecipientAllowlisted(recipient, "@nemar.test")]).toEqual([
        recipient,
        false,
      ]);
    }
    for (const recipient of [
      "v@gmail.com a@nemar.test",
      "v@gmail.com\ta@nemar.test",
      "v@gmail.com;a@nemar.test",
      "<v@gmail.com>a@nemar.test",
      "v@gmail.com<a@nemar.test",
      '"v@gmail.com"a@nemar.test',
      "(v@gmail.com)a@nemar.test",
      // One "@" only, so the multiple-@ check passes them; only the
      // not-one-address pattern refuses these.
      "real user@nemar.test",
      "a,b@nemar.test",
      "x;y@nemar.test",
    ]) {
      expect([recipient, isRecipientAllowlisted(recipient, "@nemar.test")]).toEqual([
        recipient,
        false,
      ]);
    }
    // Surrounding whitespace is trimmed, so a plain padded address still matches.
    expect(isRecipientAllowlisted("  a@nemar.test  ", "@nemar.test")).toBe(true);
  });

  test("an exact real address admits only that address", () => {
    expect(isRecipientAllowlisted("person@nemar.org", "person@nemar.org")).toBe(true);
    expect(isRecipientAllowlisted("Person@Nemar.org", "person@nemar.org")).toBe(true);
    expect(isRecipientAllowlisted("other@nemar.org", "person@nemar.org")).toBe(false);
  });

  test("parses comma-separated entries, trimming whitespace", () => {
    const allowlist = " alice@example.org , @nemar.test ,bob@example.org, @nemar.org";
    expect(isRecipientAllowlisted("alice@example.org", allowlist)).toBe(true);
    expect(isRecipientAllowlisted("bob@example.org", allowlist)).toBe(true);
    expect(isRecipientAllowlisted("fixture@nemar.test", allowlist)).toBe(true);
    expect(isRecipientAllowlisted("testAdmin@nemar.org", allowlist)).toBe(false);
    expect(isRecipientAllowlisted("carol@example.org", allowlist)).toBe(false);
  });

  test("ignores empty entries from stray commas", () => {
    expect(isRecipientAllowlisted("alice@example.org", "alice@example.org,,")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isEmailDeliveryAllowed
// ---------------------------------------------------------------------------

describe("isEmailDeliveryAllowed", () => {
  test("production always allows, allowlist or not", () => {
    expect(isEmailDeliveryAllowed("real-user@gmail.com", { ENVIRONMENT: "production" })).toBe(true);
    expect(
      isEmailDeliveryAllowed("real-user@gmail.com", {
        ENVIRONMENT: "PRODUCTION",
        DEV_EMAIL_ALLOWLIST: undefined,
      }),
    ).toBe(true);
  });

  for (const environment of ["development", "staging", "test", "", undefined]) {
    test(`ENVIRONMENT=${JSON.stringify(environment)} requires the allow-list`, () => {
      const env: EmailDeliveryEnv = {
        ENVIRONMENT: environment,
        DEV_EMAIL_ALLOWLIST: "@nemar.test,person@nemar.org",
      };
      expect(isEmailDeliveryAllowed("someone@nemar.test", env)).toBe(true);
      expect(isEmailDeliveryAllowed("person@nemar.org", env)).toBe(true);
      expect(isEmailDeliveryAllowed("someone@nemar.org", env)).toBe(false);
      expect(isEmailDeliveryAllowed("real-user@gmail.com", env)).toBe(false);
    });

    test(`ENVIRONMENT=${JSON.stringify(environment)}: @nemar.org admits nothing`, () => {
      const env: EmailDeliveryEnv = { ENVIRONMENT: environment, DEV_EMAIL_ALLOWLIST: "@nemar.org" };
      expect(isEmailDeliveryAllowed("someone@nemar.org", env)).toBe(false);
      expect(isEmailDeliveryAllowed("testAdmin@nemar.org", env)).toBe(false);
    });

    test(`ENVIRONMENT=${JSON.stringify(environment)}: a subdomain or suffixed real domain admits nothing`, () => {
      const env: EmailDeliveryEnv = {
        ENVIRONMENT: environment,
        DEV_EMAIL_ALLOWLIST: "@test.nemar.org,@nemar.test.evil.com",
      };
      expect(isEmailDeliveryAllowed("x@test.nemar.org", env)).toBe(false);
      expect(isEmailDeliveryAllowed("x@nemar.test.evil.com", env)).toBe(false);
    });

    test(`ENVIRONMENT=${JSON.stringify(environment)}: a smuggled second address is refused`, () => {
      const env: EmailDeliveryEnv = {
        ENVIRONMENT: environment,
        DEV_EMAIL_ALLOWLIST: "@nemar.test",
      };
      for (const recipient of SMUGGLED_RECIPIENTS) {
        expect([recipient, isEmailDeliveryAllowed(recipient, env)]).toEqual([recipient, false]);
      }
    });
  }

  test("production with @nemar.org on the allow-list still delivers anywhere", () => {
    const env: EmailDeliveryEnv = { ENVIRONMENT: "production", DEV_EMAIL_ALLOWLIST: "@nemar.org" };
    expect(isEmailDeliveryAllowed("real-user@gmail.com", env)).toBe(true);
    expect(isEmailDeliveryAllowed("someone@nemar.org", env)).toBe(true);
  });

  test("a wholly unset env (undefined) refuses -- fails toward restricting, not allowing", () => {
    expect(isEmailDeliveryAllowed("someone@nemar.org", undefined)).toBe(false);
  });

  test("an env with no DEV_EMAIL_ALLOWLIST refuses every recipient outside production", () => {
    expect(isEmailDeliveryAllowed("someone@nemar.org", { ENVIRONMENT: "development" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// redactRecipient
// ---------------------------------------------------------------------------

describe("redactRecipient", () => {
  test("keeps the first character and the full domain", () => {
    expect(redactRecipient("alice@example.org")).toBe("a***@example.org");
  });

  test("falls back to '***' for a string with no (or a leading) @", () => {
    expect(redactRecipient("not-an-email")).toBe("***");
    expect(redactRecipient("@example.org")).toBe("***");
  });
});

// ---------------------------------------------------------------------------
// sendEmail's fence, driven through the real sendRevocationEmail wrapper.
// withMailCapture records what reaches the EMAIL binding after the real delivery fence.
// ---------------------------------------------------------------------------

describe("sendEmail delivery fence (via sendRevocationEmail)", () => {
  test("SUPPRESSED: non-production + non-allowlisted recipient rejects with DevEmailFenceError and never reaches the binding", async () => {
    await withMailCapture(async (calls) => {
      const env: EmailDeliveryEnv = {
        EMAIL: CAPTURE_EMAIL,
        ENVIRONMENT: "development",
        DEV_EMAIL_ALLOWLIST: "@nemar.test,testAdmin@nemar.org",
      };
      await expect(
        sendRevocationEmail(
          "real-user@gmail.com",
          "realuser",
          "NEMAR <noreply@nemar.org>",
          undefined,
          false,
          env,
        ),
      ).rejects.toBeInstanceOf(DevEmailFenceError);
      expect(calls.length).toBe(0);
    });
  });

  test("SUPPRESSED: an unset deliveryEnv also refuses (fails closed, not open)", async () => {
    await withMailCapture(async (calls) => {
      await expect(
        sendRevocationEmail("real-user@gmail.com", "realuser", "NEMAR <noreply@nemar.org>"),
      ).rejects.toBeInstanceOf(DevEmailFenceError);
      expect(calls.length).toBe(0);
    });
  });

  const ignoredEntryCases = [
    { allowlist: "@nemar.org", to: "testAdmin@nemar.org", redacted: "t***@nemar.org" },
    {
      allowlist: "@test.nemar.org,@nemar.test.evil.com",
      to: "x@test.nemar.org",
      redacted: "x***@test.nemar.org",
    },
    // Neither a bare reserved TLD nor a trailing-dot domain is a real domain, yet both are
    // ignored; the note's wording ("outside .test, ...") stays true for them.
    { allowlist: "@test,@localhost,@nemar.test.", to: "x@nemar.test", redacted: "x***@nemar.test" },
  ];
  for (const environment of ["development", "staging"]) {
    for (const { allowlist, to, redacted } of ignoredEntryCases) {
      test(`SUPPRESSED: ENVIRONMENT=${environment} with ${allowlist} refuses ${to}, and the warning says the entry is ignored`, async () => {
        const warnings = await captureWarnings(async () => {
          await withMailCapture(async (calls) => {
            const env: EmailDeliveryEnv = {
              EMAIL: CAPTURE_EMAIL,
              ENVIRONMENT: environment,
              DEV_EMAIL_ALLOWLIST: allowlist,
            };
            const sent = sendRevocationEmail(
              to,
              "someone",
              "NEMAR <noreply@nemar.org>",
              undefined,
              false,
              env,
            );
            await expect(sent).rejects.toBeInstanceOf(DevEmailFenceError);
            await expect(sent).rejects.toThrow(
              "Add the exact recipient address to DEV_EMAIL_ALLOWLIST to permit this send.",
            );
            expect(calls.length).toBe(0);
          });
        });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(IGNORED_ENTRY_NOTE);
        // The redacted recipient only: never the full address.
        expect(warnings[0]).toContain(redacted);
        expect(warnings[0]).not.toContain(to);
      });
    }

    test(`SUPPRESSED: ENVIRONMENT=${environment} refuses a smuggled second address with zero provider calls`, async () => {
      for (const recipient of SMUGGLED_RECIPIENTS) {
        await captureWarnings(async () => {
          await withMailCapture(async (calls) => {
            const env: EmailDeliveryEnv = {
              EMAIL: CAPTURE_EMAIL,
              ENVIRONMENT: environment,
              DEV_EMAIL_ALLOWLIST: "@nemar.test",
            };
            await expect(
              sendRevocationEmail(
                recipient,
                "someone",
                "NEMAR <noreply@nemar.org>",
                undefined,
                false,
                env,
              ),
            ).rejects.toBeInstanceOf(DevEmailFenceError);
            expect([recipient, calls.length]).toEqual([recipient, 0]);
          });
        });
      }
    });
  }

  for (const allowlist of ["@nemar.test,person@nemar.org,@NEMAR.EXAMPLE"]) {
    test(`SUPPRESSED: ${allowlist} holds no ignored entry, so the warning carries no note`, async () => {
      const warnings = await captureWarnings(async () => {
        await withMailCapture(async () => {
          const env: EmailDeliveryEnv = {
            EMAIL: CAPTURE_EMAIL,
            ENVIRONMENT: "development",
            DEV_EMAIL_ALLOWLIST: allowlist,
          };
          await expect(
            sendRevocationEmail(
              "real-user@gmail.com",
              "realuser",
              "NEMAR <noreply@nemar.org>",
              undefined,
              false,
              env,
            ),
          ).rejects.toBeInstanceOf(DevEmailFenceError);
        });
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).not.toContain("which is ignored");
    });
  }

  test("ALLOWED: an allow-listed recipient on a non-production env passes the fence and reaches the binding", async () => {
    await withMailCapture(async (calls) => {
      const env: EmailDeliveryEnv = {
        EMAIL: CAPTURE_EMAIL,
        ENVIRONMENT: "development",
        DEV_EMAIL_ALLOWLIST: "testAdmin@nemar.org",
      };
      await sendRevocationEmail(
        "testAdmin@nemar.org",
        "testAdmin",
        "NEMAR <noreply@nemar.org>",
        undefined,
        false,
        env,
      );
      expect(calls.length).toBe(1);
      expect(typeof calls[0].to).toBe("string");
      const sent = calls[0];
      expect(sent.to).toBe("testAdmin@nemar.org");
    });
  });

  test("ALLOWED: production bypasses the allow-list entirely", async () => {
    await withMailCapture(async (calls) => {
      const env: EmailDeliveryEnv = { ENVIRONMENT: "production", EMAIL: CAPTURE_EMAIL };
      await sendRevocationEmail(
        "real-user@gmail.com",
        "realuser",
        "NEMAR <noreply@nemar.org>",
        undefined,
        false,
        env,
      );
      expect(calls.length).toBe(1);
      const sent = calls[0];
      expect(sent.to).toBe("real-user@gmail.com");
    });
  });
});

// ---------------------------------------------------------------------------
// sendBroadcast's fence (services/broadcast.ts) -- the highest-blast-radius
// manual flow (`nemar admin notify`, up to a whole recipient group in one
// call). Real D1 (bun:sqlite behind realD1, every migration applied) for
// the broadcast_emails audit write and the same binding recorder as above.
// ---------------------------------------------------------------------------

function seedSender(db: Database): number {
  db.prepare(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES ('broadcastadmin', 'broadcastadmin@nemar.org', 'x', 'approved', 'admin', 1)`,
  ).run();
  const row = db
    .query<{ id: number }, []>("SELECT id FROM users WHERE username = 'broadcastadmin'")
    .get();
  if (!row) throw new Error("seed: sender insert failed");
  return row.id;
}

describe("sendBroadcast delivery fence", () => {
  test("a mixed broadcast sends only to allow-listed recipients; suppressed ones are counted, not attempted", async () => {
    const db = freshDb();
    const sentById = seedSender(db);
    const env: EmailDeliveryEnv = {
      EMAIL: CAPTURE_EMAIL,
      ENVIRONMENT: "development",
      DEV_EMAIL_ALLOWLIST: "testAdmin@nemar.org,testOwner@nemar.org",
    };

    await withMailCapture(async (calls) => {
      const result = await sendBroadcast(
        realD1(db),
        "NEMAR <noreply@nemar.org>",
        {
          sentById,
          group: "user:broadcastadmin",
          subject: "Test broadcast",
          bodyMarkdown: "Hello",
          recipients: [
            "testAdmin@nemar.org",
            "real-user-1@gmail.com",
            "testOwner@nemar.org",
            "real-user-2@yahoo.com",
          ],
        },
        undefined,
        false,
        env,
      );

      expect(result.suppressed_count).toBe(2);
      expect(result.recipient_count).toBe(2);
      expect(result.failure_count).toBe(0);
      expect(result.failed_recipients).toEqual([]);

      // Each binding call sends to one address.
      expect(calls.length).toBe(2);
      expect(calls.every((message) => typeof message.to === "string")).toBe(true);
      const sentTo = calls.map((message) => message.to);
      expect(sentTo.sort()).toEqual(["testAdmin@nemar.org", "testOwner@nemar.org"]);
    });
  });

  test("an all-suppressed broadcast makes zero binding calls and reports the full count as suppressed", async () => {
    const db = freshDb();
    const sentById = seedSender(db);
    const env: EmailDeliveryEnv = {
      ENVIRONMENT: "development",
      DEV_EMAIL_ALLOWLIST: "@nemar.org",
      EMAIL: CAPTURE_EMAIL,
    };

    const warnings = await captureWarnings(() =>
      withMailCapture(async (calls) => {
        const result = await sendBroadcast(
          realD1(db),
          "NEMAR <noreply@nemar.org>",
          {
            sentById,
            group: "user:broadcastadmin",
            subject: "Test broadcast",
            bodyMarkdown: "Hello",
            recipients: ["real-user-1@gmail.com", "testOwner@nemar.org"],
          },
          undefined,
          false,
          env,
        );

        // "@nemar.org" is a real domain, so it admits testOwner@nemar.org no more than gmail.
        expect(calls.length).toBe(0);
        expect(result.suppressed_count).toBe(2);
        expect(result.recipient_count).toBe(0);
      }),
    );
    // The suppression line carries the same note sendEmail's does.
    const suppression = warnings.filter((w) => w.startsWith("[broadcast] suppressed"));
    expect(suppression).toHaveLength(1);
    expect(suppression[0]).toContain(IGNORED_ENTRY_NOTE);
  });

  test("production sends a broadcast to every recipient, suppressed_count 0", async () => {
    const db = freshDb();
    const sentById = seedSender(db);
    const env: EmailDeliveryEnv = { ENVIRONMENT: "production", EMAIL: CAPTURE_EMAIL };

    await withMailCapture(async (calls) => {
      const result = await sendBroadcast(
        realD1(db),
        "NEMAR <noreply@nemar.org>",
        {
          sentById,
          group: "user:broadcastadmin",
          subject: "Test broadcast",
          bodyMarkdown: "Hello",
          recipients: ["real-user-1@gmail.com", "real-user-2@yahoo.com"],
        },
        undefined,
        false,
        env,
      );

      expect(result.suppressed_count).toBe(0);
      expect(result.recipient_count).toBe(2);
      expect(calls.length).toBe(2);
    });
  });
});

// ---------------------------------------------------------------------------
// isAdminNotificationAllowed -- the pure predicate, exhaustively. Mirrors the
// isEmailDeliveryAllowed block above in shape, but the opt-in is
// DEV_ADMIN_NOTIFICATIONS (exact string "1"), not an allow-list of
// recipients: this fence is about whether admin-notification mail is
// generated at all, not about who it may reach.
// ---------------------------------------------------------------------------

describe("isAdminNotificationAllowed", () => {
  test("production always allows, opt-in or not", () => {
    expect(isAdminNotificationAllowed({ ENVIRONMENT: "production" })).toBe(true);
    expect(
      isAdminNotificationAllowed({ ENVIRONMENT: "PRODUCTION", DEV_ADMIN_NOTIFICATIONS: "0" }),
    ).toBe(true);
  });

  for (const environment of ["development", "staging", "test", "", undefined]) {
    test(`ENVIRONMENT=${JSON.stringify(environment)} requires DEV_ADMIN_NOTIFICATIONS="1"`, () => {
      const env: AdminNotificationEnv = { ENVIRONMENT: environment };
      expect(isAdminNotificationAllowed(env)).toBe(false);
      expect(isAdminNotificationAllowed({ ...env, DEV_ADMIN_NOTIFICATIONS: "1" })).toBe(true);
      // Anything other than the literal "1" stays closed -- "true" is a
      // plausible typo for the same intent and must not accidentally open
      // the fence.
      expect(isAdminNotificationAllowed({ ...env, DEV_ADMIN_NOTIFICATIONS: "true" })).toBe(false);
    });
  }

  test("a wholly unset env (undefined) refuses -- fails toward suppressing, not allowing", () => {
    expect(isAdminNotificationAllowed(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getAdminEmailsForCategory -- the chokepoint every admin-notification call
// site funnels through. Real D1 (freshDb/realD1), so a false positive here
// would mean the actual production query disagrees with the fence, not a
// hand-copied re-implementation of either.
// ---------------------------------------------------------------------------

function seedApprovedAdmin(db: Database): void {
  db.run(
    `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified)
     VALUES ('fenceadmin', 'fenceadmin@nemar.org', 'x', 'fenceadmin-gh', 'approved', 'admin', 1)`,
  );
}

describe("getAdminEmailsForCategory", () => {
  test("production returns the seeded admin addresses", async () => {
    const db = freshDb();
    seedApprovedAdmin(db);
    const emails = await getAdminEmailsForCategory(realD1(db), "user_approval", {
      ENVIRONMENT: "production",
    });
    expect(emails).toEqual(["fenceadmin@nemar.org"]);
  });

  test("development returns [] -- the fence applies before the D1 query runs", async () => {
    const db = freshDb();
    seedApprovedAdmin(db);
    const emails = await getAdminEmailsForCategory(realD1(db), "user_approval", {
      ENVIRONMENT: "development",
    });
    expect(emails).toEqual([]);
  });

  test("an unset ENVIRONMENT returns [] -- fails toward suppressing, not allowing", async () => {
    const db = freshDb();
    seedApprovedAdmin(db);
    const emails = await getAdminEmailsForCategory(realD1(db), "user_approval", {});
    expect(emails).toEqual([]);
  });

  test("development + DEV_ADMIN_NOTIFICATIONS=1 opts back in for a deliberate staging test", async () => {
    const db = freshDb();
    seedApprovedAdmin(db);
    const emails = await getAdminEmailsForCategory(realD1(db), "user_approval", {
      ENVIRONMENT: "development",
      DEV_ADMIN_NOTIFICATIONS: "1",
    });
    expect(emails).toEqual(["fenceadmin@nemar.org"]);
  });
});
