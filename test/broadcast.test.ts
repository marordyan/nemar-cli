/**
 * Broadcast service unit tests
 *
 * Tests for markdownToEmailHtml(), buildBroadcastHtml(), and sendBroadcast()
 * precondition checks.
 */

import { describe, expect, test } from "bun:test";
import {
  broadcastRequestSchema,
  buildBroadcastHtml,
  markdownToEmailHtml,
  sendBroadcast,
} from "../backend/src/services/broadcast";
import { CAPTURE_EMAIL, withMailCapture } from "../backend/test/helpers/cloudflare-email";

// ---------------------------------------------------------------------------
// Minimal D1Database stub. The precondition check in sendBroadcast returns
// before any DB call, so this stub is only reached on the happy-path test.
// ---------------------------------------------------------------------------

interface StubD1Result {
  results: unknown[];
  success: boolean;
  meta: object;
}

function makeD1Stub(overrides: Partial<D1Database> = {}): D1Database {
  const stub = {
    prepare: () => ({
      bind: () => ({
        first: () => Promise.resolve({ id: 1 }),
        all: () => Promise.resolve({ results: [], success: true, meta: {} } as StubD1Result),
        run: () => Promise.resolve({ success: true, meta: {} }),
      }),
      first: () => Promise.resolve({ id: 1 }),
      all: () => Promise.resolve({ results: [], success: true, meta: {} } as StubD1Result),
      run: () => Promise.resolve({ success: true, meta: {} }),
    }),
    batch: () => Promise.resolve([]),
    dump: () => Promise.resolve(new ArrayBuffer(0)),
    exec: () => Promise.resolve({ count: 0, duration: 0 }),
    ...overrides,
  } as unknown as D1Database;
  return stub;
}

describe("markdownToEmailHtml", () => {
  test("converts paragraph text", () => {
    const result = markdownToEmailHtml("Hello world");
    expect(result).toContain("<p");
    expect(result).toContain("Hello world");
  });

  test("converts headings", () => {
    const result = markdownToEmailHtml("# Title\n\n## Subtitle\n\n### Small");
    expect(result).toContain("<h1");
    expect(result).toContain("Title");
    expect(result).toContain("<h2");
    expect(result).toContain("Subtitle");
    expect(result).toContain("<h3");
    expect(result).toContain("Small");
  });

  test("converts bold and italic", () => {
    const result = markdownToEmailHtml("This is **bold** and *italic*");
    expect(result).toContain("<strong>bold</strong>");
    expect(result).toContain("<em>italic</em>");
  });

  test("converts inline code", () => {
    const result = markdownToEmailHtml("Use `nemar upload`");
    expect(result).toContain("<code");
    expect(result).toContain("nemar upload");
  });

  test("converts links with http/https", () => {
    const result = markdownToEmailHtml("Visit [NEMAR](https://nemar.org)");
    expect(result).toContain('<a href="https://nemar.org"');
    expect(result).toContain("NEMAR</a>");
  });

  test("rejects non-http links", () => {
    const result = markdownToEmailHtml("Click [here](javascript:alert(1))");
    expect(result).not.toContain("javascript:");
    expect(result).toContain("here");
  });

  test("converts unordered lists", () => {
    const result = markdownToEmailHtml("- Item one\n- Item two\n- Item three");
    expect(result).toContain("<ul");
    expect(result).toContain("<li");
    expect(result).toContain("Item one");
    expect(result).toContain("Item two");
  });

  test("converts horizontal rules", () => {
    const result = markdownToEmailHtml("Above\n\n---\n\nBelow");
    expect(result).toContain("<hr");
    expect(result).toContain("Above");
    expect(result).toContain("Below");
  });

  test("escapes HTML entities", () => {
    const result = markdownToEmailHtml('Use <script> & "quotes"');
    expect(result).toContain("&lt;script&gt;");
    expect(result).toContain("&amp;");
    expect(result).toContain("&quot;quotes&quot;");
    expect(result).not.toContain("<script>");
  });

  test("handles single-line breaks as <br>", () => {
    const result = markdownToEmailHtml("Line one\nLine two");
    expect(result).toContain("Line one<br>");
    expect(result).toContain("Line two");
  });

  test("handles empty input", () => {
    const result = markdownToEmailHtml("");
    expect(result).toBe("");
  });

  test("handles asterisk list markers", () => {
    const result = markdownToEmailHtml("* First\n* Second");
    expect(result).toContain("<ul");
    expect(result).toContain("First");
    expect(result).toContain("Second");
  });
});

describe("buildBroadcastHtml", () => {
  test("wraps content in email template", () => {
    const result = buildBroadcastHtml("Test Subject", "<p>Body</p>");
    expect(result).toContain("<!DOCTYPE html>");
    expect(result).toContain("Test Subject");
    expect(result).toContain("<p>Body</p>");
    expect(result).toContain("NEMAR");
    expect(result).toContain("nemar.org");
  });

  test("escapes subject HTML", () => {
    const result = buildBroadcastHtml("<script>alert(1)</script>", "<p>Safe</p>");
    expect(result).toContain("&lt;script&gt;");
    expect(result).not.toContain("<script>alert");
  });
});

describe("broadcastRequestSchema (issue #381)", () => {
  test("accepts group-only request", () => {
    const result = broadcastRequestSchema.safeParse({
      to: "admins",
      subject: "Hello",
      body: "Body",
    });
    expect(result.success).toBe(true);
  });

  test("accepts user-only request", () => {
    const result = broadcastRequestSchema.safeParse({
      user: "alice",
      subject: "Hi Alice",
      body: "Body",
    });
    expect(result.success).toBe(true);
  });

  test("rejects when both 'to' and 'user' are provided", () => {
    const result = broadcastRequestSchema.safeParse({
      to: "admins",
      user: "alice",
      subject: "Hi",
      body: "Body",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => /mutually|exactly one/i.test(i.message))).toBe(true);
    }
  });

  test("rejects when neither 'to' nor 'user' is provided", () => {
    const result = broadcastRequestSchema.safeParse({
      subject: "Subj",
      body: "Body",
    });
    expect(result.success).toBe(false);
  });

  test("rejects invalid group value", () => {
    const result = broadcastRequestSchema.safeParse({
      to: "nobody",
      subject: "Subj",
      body: "Body",
    });
    expect(result.success).toBe(false);
  });

  test("rejects empty username", () => {
    const result = broadcastRequestSchema.safeParse({
      user: "",
      subject: "Subj",
      body: "Body",
    });
    expect(result.success).toBe(false);
  });

  test("propagates dry_run flag", () => {
    const result = broadcastRequestSchema.safeParse({
      user: "bob",
      subject: "Subj",
      body: "Body",
      dry_run: true,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.dry_run).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// sendBroadcast binding precondition (issue #478)
// ---------------------------------------------------------------------------

describe("sendBroadcast binding precondition", () => {
  const baseParams = {
    sentById: 1,
    group: "user:broadcastadmin" as const,
    subject: "Test",
    bodyMarkdown: "Hello",
    recipients: ["user@example.com"],
  };

  test("no binding returns email_service_unconfigured", async () => {
    await withMailCapture(async (mail) => {
      const result = await sendBroadcast(makeD1Stub(), "from@nemar.org", baseParams);
      expect(result.error).toBe("email_service_unconfigured");
      expect(result.broadcast_id).toBe(-1);
      expect(result.recipient_count).toBe(0);
      expect(result.failure_count).toBe(0);
      expect(mail).toHaveLength(0);
    });
  });

  test("a binding proceeds and returns broadcast_id", async () => {
    await withMailCapture(async (mail) => {
      const result = await sendBroadcast(
        makeD1Stub(),
        "from@nemar.org",
        baseParams,
        undefined,
        undefined,
        { ENVIRONMENT: "production", EMAIL: CAPTURE_EMAIL },
      );
      expect(result.error).toBeUndefined();
      expect(result.broadcast_id).toBe(1);
      expect(result.recipient_count).toBe(1);
      expect(mail).toHaveLength(1);
    });
  });
});
