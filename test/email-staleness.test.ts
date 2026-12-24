/** Message shape and delivery counts for staleness notifications (#662). */

import { beforeEach, describe, expect, test } from "bun:test";
import {
  sendStalenessAdminReviewEmail,
  sendStalenessWarningEmail,
} from "../backend/src/services/email";

import { bindingError, recordingBinding } from "../backend/test/helpers/cloudflare-email";

let recorder = recordingBinding();
const PROD_ENV = { ENVIRONMENT: "production", EMAIL: recorder.binding };

describe("staleness emails reach the binding with the expected message", () => {
  beforeEach(() => {
    recorder = recordingBinding();
    PROD_ENV.EMAIL = recorder.binding;
  });

  test("owner warning is addressed to the owner with the dataset + days in the subject", async () => {
    await sendStalenessWarningEmail(
      "owner@example.org",
      "nm000111",
      "ISRUC-Sleep",
      7,
      "2026-04-01",
      "NEMAR <nemar@nemar.org>",
      undefined,
      undefined,
      PROD_ENV,
    );

    expect(recorder.sent).toHaveLength(1);
    const mail = recorder.sent[0];
    expect(PROD_ENV.EMAIL).toBe(recorder.binding);
    expect(mail.from).toEqual({ email: "nemar@nemar.org", name: "NEMAR" });
    expect(mail.to).toBe("owner@example.org");
    expect(String(mail.subject)).toContain("nm000111");
    expect(String(mail.subject)).toContain("7 days");
    expect(String(mail.html)).toContain("ISRUC-Sleep");
    expect(String(mail.html)).toContain("2026-04-01");
  });

  test("final (1-day) warning uses the urgent 'Final notice' subject", async () => {
    await sendStalenessWarningEmail(
      "owner@example.org",
      "nm000111",
      "ISRUC-Sleep",
      1,
      "2026-04-01",
      "NEMAR <nemar@nemar.org>",
      undefined,
      undefined,
      PROD_ENV,
    );
    expect(String(recorder.sent[0].subject)).toContain("Final notice");
    expect(String(recorder.sent[0].subject)).toContain("1 day");
  });

  test("admin review email fans out to every admin once and reports delivery count", async () => {
    const delivered = await sendStalenessAdminReviewEmail(
      ["admin1@nemar.org", "admin2@nemar.org"],
      "nm000111",
      "ISRUC-Sleep",
      "owner@example.org",
      1,
      "NEMAR <nemar@nemar.org>",
      undefined,
      undefined,
      PROD_ENV,
    );

    expect(delivered).toBe(2);
    expect(recorder.sent).toHaveLength(2);
    expect(recorder.sent.map((c) => c.to)).toEqual(["admin1@nemar.org", "admin2@nemar.org"]);
    // The dataset id is in the subject so the admin knows what to act on.
    expect(String(recorder.sent[0].subject)).toContain("nm000111");
    // The action the admin must take is in the body.
    expect(String(recorder.sent[0].html)).toContain("nemar admin dataset delete");
  });

  test("admin review email reports zero delivered when every send fails", async () => {
    const { binding } = recordingBinding(() => bindingError("E_INTERNAL_SERVER_ERROR", "boom"));
    const delivered = await sendStalenessAdminReviewEmail(
      ["admin1@nemar.org"],
      "nm000111",
      "ISRUC-Sleep",
      null,
      null,
      "NEMAR <nemar@nemar.org>",
      undefined,
      undefined,
      { ...PROD_ENV, EMAIL: binding },
    );
    expect(delivered).toBe(0);
  });
});
