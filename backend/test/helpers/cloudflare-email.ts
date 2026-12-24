// The external boundary for tests of "Email moves to the Cloudflare Email Service".
//
// services/email.ts still builds the message and applies the delivery fence. A recorder
// stands behind `env.EMAIL`, the `send_email` binding. The binding's failures carry a
// Cloudflare `.code` that Miniflare's simulator never raises (email-send-binding.test.ts drives
// the simulator for what it does implement).

import type { CloudflareSendEmail } from "../../src/services/email";

export type BindingMessage = Parameters<CloudflareSendEmail["send"]>[0];

// The Cloudflare Email Service's header rules, restated here on purpose (not imported from
// services/email.ts) so a test cannot pass by sharing a mistake with the code under test.
// https://developers.cloudflare.com/email-service/reference/headers/
const API_FIELD_HEADERS = ["from", "to", "cc", "bcc", "subject", "reply-to"];
const ALLOWED_HEADERS = [
  "in-reply-to",
  "references",
  "thread-index",
  "thread-topic",
  "precedence",
  "auto-submitted",
  "content-language",
  "keywords",
  "comments",
  "importance",
  "priority",
  "sensitivity",
  "organization",
  "require-recipient-valid-since",
  "expires",
  "reply-by",
  "archived-at",
];

/** The error the real service raises for a header, or undefined when it accepts all of them. */
export function headerRefusal(headers: Record<string, string> | undefined): Error | undefined {
  for (const name of Object.keys(headers ?? {})) {
    const lower = name.toLowerCase();
    if (API_FIELD_HEADERS.includes(lower)) {
      return bindingError(
        "E_HEADER_USE_API_FIELD",
        `custom header '${name}' must be set through its API field`,
      );
    }
    const ok =
      ALLOWED_HEADERS.includes(lower) ||
      /^x-[a-z0-9\-_]+$/.test(lower) ||
      /^list-[a-z0-9\-]+$/.test(lower);
    if (!ok) {
      return bindingError(
        "E_HEADER_NOT_ALLOWED",
        `custom header '${name}' is not allowed. Only whitelisted headers and X-* headers are accepted.`,
      );
    }
  }
  return undefined;
}

/**
 * A `send_email` binding that records what it is handed and refuses, as the real service does, a
 * message carrying a header the platform controls (`Message-ID`, `Date`, ...). `failure`, when
 * given, receives each valid message and returns what to throw, or undefined to accept the send.
 * The recorder includes refused attempts. Each accepted send returns a distinct Message-ID.
 */
export function recordingBinding(failure?: (message: BindingMessage) => unknown) {
  const sent: BindingMessage[] = [];
  let counter = 0;
  const binding: CloudflareSendEmail = {
    async send(message) {
      sent.push(message);
      const refused = headerRefusal(message.headers);
      if (refused) throw refused;
      const thrown = failure?.(message);
      if (thrown !== undefined) throw thrown;
      counter += 1;
      return { messageId: `<${counter}.recorded@staging.nemar.test>` };
    },
  };
  return { binding, sent };
}

/** An error the way the binding raises one: an Error with a `code`. */
export function bindingError(code: string | undefined, message = "refused"): Error {
  return Object.assign(new Error(message), code ? { code } : {});
}

export type SentMail = BindingMessage & { to: string };

export interface MailCaptureOptions {
  code?: string;
  hang?: boolean;
}

const captures: CloudflareSendEmail[] = [];

/** Use as EMAIL on a test Worker that sends within withMailCapture. */
export const CAPTURE_EMAIL: CloudflareSendEmail = {
  async send(message) {
    const capture = captures.at(-1);
    if (!capture) {
      throw new Error("mail-capture: a send reached CAPTURE_EMAIL outside withMailCapture");
    }
    if (typeof message.to !== "string") {
      throw new Error("mail-capture: sendEmail sends to one address");
    }
    return capture.send(message);
  },
};

export async function withMailCapture<T>(
  fn: (sent: SentMail[]) => Promise<T>,
  options: MailCaptureOptions = {},
): Promise<T> {
  const { binding, sent } = recordingBinding(() =>
    options.code === undefined ? undefined : bindingError(options.code),
  );
  const capture: CloudflareSendEmail = {
    async send(message) {
      const result = await binding.send(message);
      if (options.hang) return new Promise(() => {});
      return result;
    },
  };
  captures.push(capture);
  try {
    // CAPTURE_EMAIL checks every recipient before this recorder sees it.
    return await fn(sent as SentMail[]);
  } finally {
    captures.splice(captures.indexOf(capture), 1);
  }
}

export function subjects(sent: SentMail[]): string[] {
  return sent.map((message) => message.subject);
}

export function sendsTo(sent: SentMail[], recipient: string): SentMail[] {
  const address = recipient.toLowerCase();
  return sent.filter((message) => message.to.toLowerCase() === address);
}
