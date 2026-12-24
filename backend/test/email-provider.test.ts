/**
 * Drives the real senders through the binding, delivery fence and dev wrapping
 * from "Email moves to the Cloudflare Email Service".
 */
import { describe, expect, test } from "bun:test";
import {
  type CloudflareSendEmail,
  DevEmailFenceError,
  type EmailDeliveryEnv,
  EmailProviderConfigError,
  EmailRejectedError,
  MailHeaderError,
  assertCloudflareHeaders,
  isCertainNonDelivery,
  isCloudflareAllowedHeader,
  isMailConfigured,
  normalizeMessageId,
  parseMailbox,
  redactAddressIn,
  requireMailBinding,
  sendAdminNotificationEmail,
  sendEmail,
  sendPasswordlessCodeEmail,
  sendRevocationEmail,
  validateMailHeaders,
} from "../src/services/email";
import { bindingError, recordingBinding } from "./helpers/cloudflare-email";

const FROM = "NEMAR Staging <noreply@staging.nemar.test>";
const REPLY_TO = "support@staging.nemar.test";
const ALLOWED = "tester@nemar.test";

function stagingEnv(binding: CloudflareSendEmail | undefined): EmailDeliveryEnv {
  return {
    ENVIRONMENT: "development",
    DEV_EMAIL_ALLOWLIST: "@nemar.test",
    EMAIL: binding,
  };
}

const revoke = (env: EmailDeliveryEnv, to = ALLOWED) =>
  sendRevocationEmail(to, "tester", FROM, REPLY_TO, true, env);

describe("isMailConfigured and requireMailBinding", () => {
  test("a callable binding is configured and returned", () => {
    const { binding } = recordingBinding();
    const env = { EMAIL: binding };
    expect(isMailConfigured(env)).toBe(true);
    expect(requireMailBinding(env)).toBe(binding);
  });

  test.each([undefined, {}, { EMAIL: undefined }, { EMAIL: {} as CloudflareSendEmail }])(
    "a missing or unusable binding (%j) is refused",
    (env) => {
      expect(isMailConfigured(env)).toBe(false);
      expect(() => requireMailBinding(env)).toThrow(EmailProviderConfigError);
      expect(() => requireMailBinding(env)).toThrow(
        "the EMAIL send_email binding is not configured",
      );
    },
  );
});

async function withFetchRecorder(fn: (requests: string[]) => Promise<void>): Promise<void> {
  const requests: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    requests.push(input instanceof Request ? input.url : String(input));
    return Promise.reject(new Error("unexpected fetch during mail send"));
  }) as typeof fetch;
  try {
    await fn(requests);
  } finally {
    globalThis.fetch = original;
  }
}

describe("parseMailbox", () => {
  test("a display name and an address", () => {
    expect(parseMailbox("NEMAR Staging <noreply@test.nemar.org>")).toEqual({
      email: "noreply@test.nemar.org",
      name: "NEMAR Staging",
    });
  });

  // The runtime refuses `{ email }` without a string `name` (staging, 2026-10-23), so a
  // bare address must reach the binding as a string, never as an object.
  test("a bare address is passed as a string", () => {
    expect(parseMailbox("support@test.nemar.org")).toBe("support@test.nemar.org");
    expect(parseMailbox("  support@test.nemar.org  ")).toBe("support@test.nemar.org");
    expect(parseMailbox("<support@test.nemar.org>")).toBe("support@test.nemar.org");
    expect(parseMailbox("  <support@test.nemar.org>")).toBe("support@test.nemar.org");
  });

  test("a quoted name loses its quotes and keeps a comma", () => {
    expect(parseMailbox('"NEMAR, Archive" <noreply@nemar.test>')).toEqual({
      email: "noreply@nemar.test",
      name: "NEMAR, Archive",
    });
  });
});

describe("a send through the Cloudflare binding", () => {
  test("reaches the binding with the parsed sender, the parsed reply-to and the [DEV] wrap", async () => {
    const { binding, sent } = recordingBinding();
    await withFetchRecorder(async (calls) => {
      await revoke(stagingEnv(binding));
      expect(calls.length).toBe(0);
    });
    expect(sent.length).toBe(1);
    const message = sent[0];
    expect(message.from).toEqual({ email: "noreply@staging.nemar.test", name: "NEMAR Staging" });
    expect(message.to).toBe(ALLOWED);
    expect(message.replyTo).toBe(REPLY_TO);
    expect(message.subject.startsWith("[DEV] ")).toBe(true);
    expect(message.html).toContain("DEV BACKEND - NOT PRODUCTION");
  });

  test("no reply-to configured means none is sent", async () => {
    const { binding, sent } = recordingBinding();
    await sendRevocationEmail(ALLOWED, "tester", FROM, undefined, true, stagingEnv(binding));
    expect(sent.length).toBe(1);
    expect("replyTo" in sent[0]).toBe(false);
  });

  test("the fence still refuses a recipient off the allow-list before the binding is called", async () => {
    const { binding, sent } = recordingBinding();
    await withFetchRecorder(async (calls) => {
      await expect(revoke(stagingEnv(binding), "someone@example.org")).rejects.toBeInstanceOf(
        DevEmailFenceError,
      );
      expect(calls.length).toBe(0);
    });
    expect(sent.length).toBe(0);
  });

  test("a missing binding throws a configuration error without a request", async () => {
    await withFetchRecorder(async (calls) => {
      const error = await revoke(stagingEnv(undefined)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(EmailProviderConfigError);
      // Nothing was sent, so a caller that reports to a person may say so.
      expect(isCertainNonDelivery(error)).toBe(true);
      expect(calls.length).toBe(0);
    });
  });

  test("production with the binding and no provider setting sends through the binding", async () => {
    const { binding, sent } = recordingBinding();
    await withFetchRecorder(async (calls) => {
      await sendRevocationEmail("real@example.org", "u", FROM, REPLY_TO, false, {
        ENVIRONMENT: "production",
        EMAIL: binding,
      });
      expect(calls.length).toBe(0);
    });
    expect(sent.length).toBe(1);
  });
});

describe("a binding failure", () => {
  const DEFINITE = [
    "E_VALIDATION_ERROR",
    "E_FIELD_MISSING",
    "E_TOO_MANY_RECIPIENTS",
    "E_TOO_MANY_ATTACHMENTS",
    "E_SENDER_NOT_VERIFIED",
    "E_RECIPIENT_NOT_ALLOWED",
    "E_RECIPIENT_SUPPRESSED",
    "E_ACCOUNT_SUSPENDED",
    "E_SENDER_DOMAIN_NOT_AVAILABLE",
    "E_CONTENT_TOO_LARGE",
    "E_DELIVERY_FAILED",
    "E_RATE_LIMIT_EXCEEDED",
    "E_DAILY_LIMIT_EXCEEDED",
    "E_HEADER_NAME_INVALID",
    "E_HEADER_VALUE_INVALID",
    "E_HEADERS_TOO_LARGE",
  ];

  for (const code of DEFINITE) {
    test(`${code} is a certain non-delivery`, async () => {
      const { binding } = recordingBinding(() => bindingError(code));
      const error = await revoke(stagingEnv(binding)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(EmailRejectedError);
      const rejected = error as EmailRejectedError;
      expect(rejected.code).toBe(code);
      expect(rejected.httpStatus).toBe(code.endsWith("_LIMIT_EXCEEDED") ? 429 : 422);
      expect(isCertainNonDelivery(error)).toBe(true);
    });
  }

  const UNCERTAIN: Array<[string, () => unknown]> = [
    ["E_INTERNAL_SERVER_ERROR", () => bindingError("E_INTERNAL_SERVER_ERROR")],
    ["an unknown code", () => bindingError("E_SOMETHING_NEW")],
    ["no code", () => bindingError(undefined)],
    ["a thrown string", () => "boom"],
  ];

  for (const [label, failure] of UNCERTAIN) {
    test(`${label} stays a plain Error, since the message may have been accepted`, async () => {
      const { binding } = recordingBinding(failure);
      const error = await revoke(stagingEnv(binding)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(EmailRejectedError);
      expect(isCertainNonDelivery(error)).toBe(false);
    });
  }

  test("the message names the sender and recipient and carries the binding's words", async () => {
    const { binding } = recordingBinding(() =>
      bindingError("E_SENDER_NOT_VERIFIED", "not verified"),
    );
    const error = (await revoke(stagingEnv(binding)).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe(`Failed to send email from ${FROM} to ${ALLOWED}: not verified`);
    // The existing redaction applies to it unchanged.
    expect(redactAddressIn(error.message, ALLOWED).toLowerCase()).not.toContain(ALLOWED);
  });

  test("a failed admin notice logs no address in full", async () => {
    const { binding } = recordingBinding(() => bindingError("E_RECIPIENT_NOT_ALLOWED", "refused"));
    const lines: string[] = [];
    const real = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(
        args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(" "),
      );
    };
    try {
      await sendAdminNotificationEmail(
        [ALLOWED],
        { username: "u", email: "u@example.org", github_username: null, description: "d" },
        FROM,
        REPLY_TO,
        true,
        stagingEnv(binding),
      );
    } finally {
      console.error = real;
    }
    const text = lines.join("\n");
    expect(text).toContain("Failed to send admin notification to t***@nemar.test");
    expect(text.toLowerCase()).not.toContain(ALLOWED);
  });
});

describe("the bound on a Cloudflare send (timeoutMs)", () => {
  const env = { ...stagingEnv(undefined), EMAIL: undefined } as EmailDeliveryEnv;

  test("a binding that never answers ends in a plain Error at the bound", async () => {
    const hung: CloudflareSendEmail = { send: () => new Promise(() => {}) };
    const error = await sendEmail(
      ALLOWED,
      "s",
      "<p>h</p>",
      FROM,
      undefined,
      true,
      { ...env, EMAIL: hung },
      25,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(EmailRejectedError);
    expect((error as Error).message).toContain("timed out after 25ms");
    expect(isCertainNonDelivery(error)).toBe(false);
  });

  test("a binding that answers in time is not timed out", async () => {
    const { binding, sent } = recordingBinding();
    await sendEmail(
      ALLOWED,
      "s",
      "<p>h</p>",
      FROM,
      undefined,
      true,
      { ...env, EMAIL: binding },
      5_000,
    );
    expect(sent.length).toBe(1);
  });
});

const LEFTOVER_RESEND_SETTINGS = {
  EMAIL_FALLBACK: "resend",
  RESEND_API_KEY: "re_leftover_settings",
};

describe("a refusal is final", () => {
  test.each([
    "E_RATE_LIMIT_EXCEEDED",
    "E_DAILY_LIMIT_EXCEEDED",
    "E_ACCOUNT_SUSPENDED",
    "E_SENDER_DOMAIN_NOT_AVAILABLE",
  ])("%s causes one attempt and no HTTP request", async (code) => {
    const { binding, sent } = recordingBinding(() => bindingError(code));
    const env = {
      ENVIRONMENT: "production",
      EMAIL: binding,
      ...LEFTOVER_RESEND_SETTINGS,
    } as EmailDeliveryEnv;
    await withFetchRecorder(async (requests) => {
      const error = await sendPasswordlessCodeEmail(
        ALLOWED,
        "483920",
        FROM,
        REPLY_TO,
        false,
        env,
      ).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(EmailRejectedError);
      expect((error as EmailRejectedError).code).toBe(code);
      expect(sent).toHaveLength(1);
      expect(requests).toEqual([]);
    });
  });

  test("a timeout causes one attempt and no HTTP request", async () => {
    const { binding, sent } = recordingBinding();
    const hung: CloudflareSendEmail = {
      async send(message) {
        await binding.send(message);
        return new Promise(() => {});
      },
    };
    const env = {
      ENVIRONMENT: "production",
      EMAIL: hung,
      ...LEFTOVER_RESEND_SETTINGS,
    } as EmailDeliveryEnv;
    await withFetchRecorder(async (requests) => {
      const error = await sendEmail(ALLOWED, "s", "<p>h</p>", FROM, REPLY_TO, false, env, 50).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(EmailRejectedError);
      expect(sent).toHaveLength(1);
      expect(requests).toEqual([]);
    });
  });
});

describe("Cloudflare header allowlist and the returned id", () => {
  const sendWith = (env: EmailDeliveryEnv) =>
    sendEmail(ALLOWED, "s", "<p>h</p>", FROM, REPLY_TO, true, env);

  test("the allowlist matches the documented set", () => {
    for (const ok of [
      "In-Reply-To",
      "references",
      "X-Anything_1",
      "List-Unsubscribe",
      "Precedence",
    ]) {
      expect(isCloudflareAllowedHeader(ok)).toBe(true);
    }
    for (const bad of [
      "Message-ID",
      "Date",
      "MIME-Version",
      "Content-Type",
      "Reply-To",
      "X-",
      "X Bad",
    ]) {
      expect(isCloudflareAllowedHeader(bad)).toBe(false);
    }
    expect(() => assertCloudflareHeaders({ Date: "x" })).toThrow(MailHeaderError);
  });

  test("a valid provider id comes back normalized; anything else is null", async () => {
    expect(normalizeMessageId("<a.b@mail.example>")).toBe("<a.b@mail.example>");
    expect(normalizeMessageId("a.b@mail.example")).toBe("<a.b@mail.example>");
    for (const bad of ["", "5b2f1d0e-uuid", "<no-at>", "a b@c.example", "<a@b>c>", undefined, 7]) {
      expect(normalizeMessageId(bad)).toBeNull();
    }
    const { binding } = recordingBinding();
    expect((await sendWith(stagingEnv(binding))).messageId).toBe("<1.recorded@staging.nemar.test>");
    const bare = { send: async () => ({ messageId: "bare@mail.example" }) };
    expect((await sendWith(stagingEnv(bare))).messageId).toBe("<bare@mail.example>");
    const opaque = { send: async () => ({ messageId: "0192-opaque-id" }) };
    expect((await sendWith(stagingEnv(opaque))).messageId).toBeNull();
  });

  test("a platform-controlled header is refused before the binding is called", async () => {
    const { binding, sent } = recordingBinding();
    const error = await sendEmail(
      ALLOWED,
      "s",
      "<p>h</p>",
      FROM,
      REPLY_TO,
      true,
      stagingEnv(binding),
      undefined,
      { "Message-ID": "<x@y.example>" },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailHeaderError);
    expect(sent.length).toBe(0);
  });
});

describe("threading headers on sendEmail", () => {
  const HEADERS = {
    "In-Reply-To": "<in1@sender.example>",
    REFERENCES: "<in0@sender.example> <in1@sender.example>",
  };
  const canonical = {
    "In-Reply-To": "<in1@sender.example>",
    References: "<in0@sender.example> <in1@sender.example>",
  };
  const run = (env: EmailDeliveryEnv, headers?: Record<string, string>) =>
    sendEmail(ALLOWED, "s", "<p>h</p>", FROM, REPLY_TO, true, env, undefined, headers);

  test("the Cloudflare binding receives them under canonical names", async () => {
    const { binding, sent } = recordingBinding();
    await run(stagingEnv(binding), HEADERS);
    expect(sent[0].headers).toEqual(canonical);
  });

  test("no headers leaves the message without a headers key", async () => {
    const { binding, sent } = recordingBinding();
    await run(stagingEnv(binding));
    expect("headers" in sent[0]).toBe(false);
  });

  test("a name outside the allowlist or a value with a line break is refused before any send", async () => {
    const { binding, sent } = recordingBinding();
    await expect(run(stagingEnv(binding), { Bcc: "x@example.org" })).rejects.toThrow("not allowed");
    // Message-ID is platform-controlled on Cloudflare: refused here, before the binding sees it.
    await expect(run(stagingEnv(binding), { "Message-ID": "<a@b.example>" })).rejects.toThrow(
      "not allowed",
    );
    await expect(
      run(stagingEnv(binding), { "In-Reply-To": "<a@b>\r\nBcc: x@example.org" }),
    ).rejects.toThrow("control character");
    await expect(run(stagingEnv(binding), { References: "" })).rejects.toThrow("1 to");
    expect(sent.length).toBe(0);
    expect(validateMailHeaders({})).toBeUndefined();
  });
});
