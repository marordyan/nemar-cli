/**
 * Broadcast email service
 *
 * Sends admin announcements via the Cloudflare binding, one message per recipient.
 * Supports markdown body converted to styled HTML matching NEMAR email templates.
 */

import { z } from "zod";
import {
  MAIL_CATEGORIES,
  type MailCategory,
  RECALL_CATEGORY,
  emailHeadingBlock,
  emailMarkdownBlocks,
} from "../../../shared/contract/mail-categories.js";
import { escapeHtml } from "../lib/escape";
import { recordBroadcastOutcome } from "./broadcast-outcomes";
import {
  BROADCAST_SEND_TIMEOUT_MS,
  type EmailDeliveryEnv,
  MailHeaderError,
  ignoredDomainEntrySuffix,
  isEmailDeliveryAllowed,
  isMailConfigured,
  redactAddressIn,
  redactRecipient,
  sendEmail,
  validateMailHeaders,
} from "./email";
import { categoryMailHeaders } from "./mail-footer";
import { MailLinkSecretUnsetError, mailUnsubscribeUrl, requireMailLinkSecret } from "./mail-links";

const QUEUE_BATCH_SIZE = 100;

export type RecipientGroup = "all" | "admins" | "members";

/**
 * Value stored in `broadcast_emails.recipient_group`. Either a named group
 * or a per-user target encoded as `user:<username>`.
 */
export type RecipientGroupOrUser = RecipientGroup | `user:${string}`;

/**
 * Zod schema for POST /admin/notify request bodies.
 *
 * Exactly one of `to` (group broadcast) or `user` (per-user transactional)
 * must be present. Exposed from the service module so unit tests can
 * exercise the mutual-exclusion refinement directly without spinning up
 * a Hono test app.
 *
 * A group send also names a `category` (epic #2260 phase 3); the route, not this schema, refuses a
 * group send without one and a per-user send with one, so each refusal carries its own code
 * (`category_required`, `category_not_allowed`) that an old CLI can show. `recall_reference` and
 * `confirm_recall` belong to a recall alone; `allow_repeat` lifts the same-subject guard.
 */
export const broadcastRequestSchema = z
  .object({
    to: z.enum(["all", "admins", "members"]).optional(),
    user: z.string().min(3).max(30).optional(),
    category: z.enum(MAIL_CATEGORIES).optional(),
    recall_reference: z.string().min(1).max(300).optional(),
    confirm_recall: z.string().max(300).optional(),
    allow_repeat: z.boolean().optional().default(false),
    subject: z.string().min(1).max(200),
    body: z.string().min(1).max(10000),
    dry_run: z.boolean().optional().default(false),
  })
  .refine((value) => Boolean(value.to) !== Boolean(value.user), {
    message: "Provide exactly one of 'to' (group) or 'user' (username)",
    path: ["to"],
  });

export type SingleUserLookupError = "not_found" | "no_email" | "not_approved";

export type SingleUserLookupResult =
  | { ok: true; email: string; user_id: number; username: string }
  | { ok: false; error: SingleUserLookupError; user_id?: number; username?: string };

/**
 * Env for a broadcast: the delivery fence's fields plus the optional announcement outbox, and what a
 * categorized send needs to mint each recipient's unsubscribe link (epic #2260 phase 3).
 */
export interface BroadcastEnv extends EmailDeliveryEnv {
  /** Queue the announcement consumer drains (epic #1893 phase 2). Unbound: sends run inline. */
  EMAIL_OUTBOX?: Queue;
  /** HMAC key of the unsubscribe links (`services/mail-links.ts`). Unusable: no categorized send. */
  MAIL_LINK_SECRET?: string;
  MAIL_LINK_SECRET_PREVIOUS?: string;
  /** Origin of the unsubscribe URLs. Must be https for a categorized send. */
  API_BASE_URL?: string;
  /** Origin of the website, for the footer's link to the preferences page. */
  APP_BASE_URL?: string;
}

/**
 * One queued announcement message. The body is NOT in it: the consumer renders it from the
 * `broadcast_emails` row's `subject` and `body_markdown`, so a message stays small and the
 * announcement text lives in one place.
 */
export interface BroadcastOutboxMessage {
  kind: "broadcast";
  broadcast_id: number;
  to: string;
  /**
   * The account the message is for (epic #2260 phase 3). Present on a categorized message, so the
   * consumer can re-read the account and its preference before sending and mint the link for it;
   * absent on a message queued before this field existed and on a per-user send, both of which are
   * sent as they always were.
   */
  user_id?: number;
}

export type BroadcastStatus = "sent" | "queued" | "done";

export interface BroadcastResult {
  broadcast_id: number;
  /** `sent`: finished inline. `queued`: handed to the outbox, outcomes arrive per message
   *  (`GET /admin/notify/:id`). `recipient_count` is then the number queued. */
  status: BroadcastStatus;
  recipient_count: number;
  failure_count: number;
  failed_recipients: string[];
  /** Recipients withheld by the non-production delivery fence (issue #957) --
   *  never attempted, distinct from a binding failure in failure_count.
   *  0 in production, where the fence never engages. */
  suppressed_count: number;
  /** Set when the send was aborted before reaching the EMAIL binding. */
  error?: string;
}

interface SingleUserRow {
  id: number;
  username: string;
  email: string | null;
  status: string;
  email_preferences: string | null;
}

/** Hours within which the same category, subject and group is refused without `allow_repeat`. */
export const DUPLICATE_SEND_WINDOW_HOURS = 24;

/**
 * The rows that block a repeat: the same category, subject and group, sent inside the window, that
 * reached at least one recipient. `recipient_count > 0` is what a fully failed enqueue is not (it
 * is rewritten to the number actually queued, so 0), so a send that never went out never blocks the
 * retry. The group is in the key so a canary to `admins` does not block the real send to `all`.
 */
const DUPLICATE_PREDICATE = `category = ? AND subject_key = ? AND recipient_group = ?
  AND recipient_count > 0 AND sent_at > datetime('now', '-${DUPLICATE_SEND_WINDOW_HOURS} hours')`;

/**
 * The key the repeat guard compares subjects by: NFKC, trimmed, internal whitespace collapsed to one
 * space, lowercased. The stored subject is untouched; only this copy is normalized.
 */
export function subjectKey(subject: string): string {
  return subject.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** The id of a recent send this one would repeat, or null. Read-only: the dry run reports it. */
export async function findRecentDuplicate(
  db: D1Database,
  category: MailCategory,
  subject: string,
  group: RecipientGroupOrUser,
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT id FROM broadcast_emails WHERE ${DUPLICATE_PREDICATE} ORDER BY id DESC LIMIT 1`,
    )
    .bind(category, subjectKey(subject), group)
    .first<{ id: number }>();
  return row?.id ?? null;
}

/** What stops a categorized send before anything is written or queued; each is a refusal code. */
export type CategorizedSendBlocker =
  | "outbox_required"
  | "mail_link_secret_unset"
  | "mail_link_base_unusable";

/**
 * The reasons a categorized send cannot go out now, in the order they are reported (epic #2260
 * phase 3). Empty means it can. A categorized message is never sent inline (one path is one thing
 * to test, and only the outbox consumer re-checks each recipient's preference at send time), so
 * the Cloudflare provider and the bound queue are required. Every message but a recall carries a
 * link that lets its reader stop receiving it, so an unusable `MAIL_LINK_SECRET`, or an
 * `API_BASE_URL` that is not https (RFC 8058 and the Cloudflare service both refuse plain HTTP),
 * stops the send. A RECALL has no link, so neither condition can hold back a safety notice.
 */
export function categorizedSendBlockers(
  env: BroadcastEnv | undefined,
  category: MailCategory,
): CategorizedSendBlocker[] {
  const blockers: CategorizedSendBlocker[] = [];
  if (!isMailConfigured(env) || !env?.EMAIL_OUTBOX) blockers.push("outbox_required");
  if (category !== RECALL_CATEGORY) {
    try {
      requireMailLinkSecret(env ?? {});
    } catch (error) {
      if (!(error instanceof MailLinkSecretUnsetError)) throw error;
      blockers.push("mail_link_secret_unset");
    }
    // Build a sample link the way the consumer will and run it through the header validator the
    // sender will use, so a bad API_BASE_URL (http, a path, a query) is refused here, before the
    // row is written, and not as one failed send per recipient.
    try {
      const sample = mailUnsubscribeUrl(env?.API_BASE_URL ?? "", `v1.1.news.1.${"A".repeat(43)}`);
      validateMailHeaders(categoryMailHeaders("news", sample), env?.API_BASE_URL);
    } catch (error) {
      if (!(error instanceof MailHeaderError)) throw error;
      blockers.push("mail_link_base_unusable");
    }
  }
  return blockers;
}

/**
 * Resolve a single user recipient by username.
 *
 * Returns either the resolved recipient (id, email, username) or a structured
 * error describing why the user can't receive a transactional email. Callers
 * map these errors to HTTP responses. Per-user transactional sends ignore the
 * community mail preferences (this is direct admin contact, not a broadcast).
 */
export async function getBroadcastRecipientByUsername(
  db: D1Database,
  username: string,
): Promise<SingleUserLookupResult> {
  const row = await db
    .prepare(
      "SELECT id, username, email, status, email_preferences FROM users WHERE username = ? AND deleted_at IS NULL",
    )
    .bind(username)
    .first<SingleUserRow>();

  if (!row) {
    return { ok: false, error: "not_found" };
  }

  if (row.status !== "approved") {
    return { ok: false, error: "not_approved", user_id: row.id, username: row.username };
  }

  if (!row.email || !row.email.trim()) {
    return { ok: false, error: "no_email", user_id: row.id, username: row.username };
  }

  return {
    ok: true,
    email: row.email,
    user_id: row.id,
    username: row.username,
  };
}

/**
 * Convert simple markdown to inline-styled HTML for email.
 *
 * Handles: headings, bold, italic, links, inline code, unordered lists,
 * horizontal rules, and paragraphs. Designed for admin-written announcements.
 */
export function markdownToEmailHtml(markdown: string): string {
  // The block rule is shared with the recall heading check (shared/contract/mail-categories.ts),
  // so a heading that check accepts is a heading rendered here.
  const blocks = emailMarkdownBlocks(markdown);
  const htmlBlocks: string[] = [];

  for (const trimmed of blocks) {
    // Horizontal rule
    if (/^---+$/.test(trimmed)) {
      htmlBlocks.push('<hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;">');
      continue;
    }

    // ATX headings
    const heading = emailHeadingBlock(trimmed);
    if (heading) {
      const { level } = heading;
      const sizes = ["24px", "20px", "18px"];
      const text = inlineMarkdown(heading.text);
      htmlBlocks.push(
        `<h${level} style="color: #333; font-size: ${sizes[level - 1]}; margin: 24px 0 8px 0;">${text}</h${level}>`,
      );
      continue;
    }

    // Unordered list
    const lines = trimmed.split("\n");
    if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
      const items = lines
        .map(
          (l) => `<li style="margin: 4px 0;">${inlineMarkdown(l.replace(/^\s*[-*]\s+/, ""))}</li>`,
        )
        .join("\n");
      htmlBlocks.push(`<ul style="margin: 12px 0; padding-left: 24px;">\n${items}\n</ul>`);
      continue;
    }

    // Paragraph (with single newlines as <br>)
    const paraHtml = lines.map((l) => inlineMarkdown(l)).join("<br>\n");
    htmlBlocks.push(`<p style="margin: 12px 0; line-height: 1.6;">${paraHtml}</p>`);
  }

  return htmlBlocks.join("\n\n");
}

/**
 * Process inline markdown: bold, italic, links, code spans.
 */
function inlineMarkdown(text: string): string {
  let result = escapeHtml(text);
  // Code spans (before bold/italic to avoid conflicts)
  result = result.replace(
    /`([^`]+)`/g,
    '<code style="background: #f4f4f5; padding: 2px 6px; border-radius: 4px; font-size: 13px;">$1</code>',
  );
  // Bold
  result = result.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  // Italic
  result = result.replace(/\*(.+?)\*/g, "<em>$1</em>");
  // Links (only allow http/https schemes)
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label, href) => {
    if (!/^https?:\/\//i.test(href)) return label;
    return `<a href="${href}" style="color: #2563eb;">${label}</a>`;
  });
  return result;
}

/**
 * Wrap converted markdown HTML in the standard NEMAR email template.
 */
export function buildBroadcastHtml(
  subject: string,
  bodyHtml: string,
  categoryFooterHtml = "",
): string {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <h1 style="color: #2563eb;">${escapeHtml(subject)}</h1>

  ${bodyHtml}

  <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">

  <p style="color: #999; font-size: 12px; margin-top: 30px;">
    <a href="https://nemar.org" style="color: #999;">NEMAR</a> - Neuroelectromagnetic Data Archive and Tools Resource
  </p>${categoryFooterHtml}
</body>
</html>
  `;
}

/**
 * The queued path: record the audit row as `queued` with the allowed count, then enqueue one
 * {@link BroadcastOutboxMessage} per allowed recipient (the consumer, services/email-outbox.ts,
 * sends each and writes the outcome back to the row). The row is written FIRST so a message can
 * never reach the consumer before its row exists.
 *
 * If `sendBatch` throws midway, the messages already enqueued still run. The unqueued remainder
 * is recorded as `unqueued` outcomes and counted in `failure_count` (no addresses stored), and
 * the result carries `error: "queue_enqueue_failed"` with `recipient_count` the number that WERE
 * queued. The route answers 200 with that body so the CLI can show the ID and counts. The row
 * turns `done` as soon as its outcomes add up to `queued_count`.
 */
async function enqueueBroadcast(
  db: D1Database,
  queue: Queue,
  params: {
    sentById: number;
    group: RecipientGroupOrUser;
    subject: string;
    bodyMarkdown: string;
    category?: MailCategory;
    recallReference?: string;
    userIds?: ReadonlyMap<string, number>;
    allowRepeat?: boolean;
  },
  allRecipients: string[],
  suppressedCount: number,
): Promise<BroadcastResult> {
  // Outcomes are keyed by the hash of the trimmed, lowercased address, so two spellings of one
  // recipient would share an outcome row and leave the row waiting for a count that never
  // comes. Keep the first spelling of each.
  const seen = new Set<string>();
  const allowedRecipients = allRecipients.filter((to) => {
    const key = to.trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // A categorized send is refused when the same category, subject and group went out inside the
  // window unless `allowRepeat`. The check and the insert are ONE statement, so two requests that
  // arrive together cannot both pass it: the second finds the first's row.
  const guard = Boolean(params.category) && !params.allowRepeat;
  const audit = await db
    .prepare(
      `INSERT INTO broadcast_emails
         (sent_by, recipient_group, subject, body_markdown, recipient_count, failure_count,
          failed_recipients, status, queued_count, category, recall_reference, subject_key)
       SELECT ?, ?, ?, ?, ?, 0, '[]', 'queued', ?, ?, ?, ?
        WHERE ${guard ? `NOT EXISTS (SELECT 1 FROM broadcast_emails WHERE ${DUPLICATE_PREDICATE})` : "1"}
       RETURNING id`,
    )
    .bind(
      params.sentById,
      params.group,
      params.subject,
      params.bodyMarkdown,
      allowedRecipients.length,
      allowedRecipients.length,
      params.category ?? null,
      params.recallReference ?? null,
      params.category ? subjectKey(params.subject) : null,
      ...(guard ? [params.category, subjectKey(params.subject), params.group] : []),
    )
    .first<{ id: number }>();
  if (!audit?.id && guard && params.category) {
    const earlier = await findRecentDuplicate(db, params.category, params.subject, params.group);
    if (earlier !== null) {
      return {
        broadcast_id: earlier,
        status: "sent",
        recipient_count: 0,
        failure_count: 0,
        failed_recipients: [],
        suppressed_count: suppressedCount,
        error: "duplicate_send",
      };
    }
  }
  if (!audit?.id) {
    // Nothing was enqueued, so nothing can be reported against a row.
    console.error("[broadcast] Audit record not created; nothing was queued", {
      group: params.group,
      subject: params.subject,
    });
    return {
      broadcast_id: 0,
      status: "sent",
      recipient_count: 0,
      failure_count: 0,
      failed_recipients: [],
      suppressed_count: suppressedCount,
      error: "queue_enqueue_failed",
    };
  }
  const broadcastId = audit.id;

  let queued = 0;
  try {
    for (let i = 0; i < allowedRecipients.length; i += QUEUE_BATCH_SIZE) {
      const chunk = allowedRecipients.slice(i, i + QUEUE_BATCH_SIZE);
      await queue.sendBatch(
        chunk.map((to) => {
          const userId = params.category ? params.userIds?.get(to.trim().toLowerCase()) : undefined;
          return {
            body: {
              kind: "broadcast",
              broadcast_id: broadcastId,
              to,
              ...(userId === undefined ? {} : { user_id: userId }),
            } satisfies BroadcastOutboxMessage,
          };
        }),
      );
      queued += chunk.length;
    }
  } catch (error) {
    const unqueued = allowedRecipients.slice(queued);
    console.error(
      `[broadcast] enqueue failed for broadcast ${broadcastId} after ${queued} of ${allowedRecipients.length}:`,
      error instanceof Error ? error.message : String(error),
    );
    // recipient_count on a queued row is the number actually enqueued; queued_count stays the
    // number the row expects outcomes for. Each unqueued recipient gets an 'unqueued' outcome,
    // so if the failed sendBatch had in fact enqueued some of them, a later delivery of one is
    // ignored by the outcome table and counts once.
    let counted = 0;
    try {
      await db
        .prepare("UPDATE broadcast_emails SET recipient_count = ? WHERE id = ?")
        .bind(queued, broadcastId)
        .run();
      for (const to of unqueued) {
        if (await recordBroadcastOutcome(db, broadcastId, to, "unqueued")) counted++;
      }
    } catch (recordError) {
      console.error(
        `[broadcast] could not record the unqueued remainder for broadcast ${broadcastId}:`,
        recordError instanceof Error ? recordError.message : String(recordError),
      );
    }
    return {
      broadcast_id: broadcastId,
      status: queued === 0 && counted === unqueued.length ? "done" : "queued",
      recipient_count: queued,
      failure_count: counted,
      failed_recipients: [],
      suppressed_count: suppressedCount,
      error: "queue_enqueue_failed",
    };
  }

  return {
    broadcast_id: broadcastId,
    status: "queued",
    recipient_count: queued,
    failure_count: 0,
    failed_recipients: [],
    suppressed_count: suppressedCount,
  };
}

/**
 * Queue broadcast emails when the outbox is available. Otherwise send one bounded call per
 * allowed recipient through the same Cloudflare binding as transactional mail.
 * Records result in the broadcast_emails audit table.
 *
 * `env` (issue #957) is the SAME delivery-level fence services/email.ts's
 * sendEmail applies, reused here via isEmailDeliveryAllowed rather than a
 * second hand-copied check -- `nemar admin notify` is the highest-blast-
 * radius manual email flow (a whole recipient group, up to all ~609 real
 * dev-D1 addresses, in one call), so this is exactly the path #957 named.
 * Fenced recipients are filtered before any send, counted as suppressed, and never logged
 * with a full address.
 */
export async function sendBroadcast(
  db: D1Database,
  fromEmail: string,
  params: {
    sentById: number;
    group: RecipientGroupOrUser;
    subject: string;
    bodyMarkdown: string;
    recipients: string[];
    /**
     * The category of a group send (epic #2260 phase 3). Set, the send is categorized: it needs the
     * outbox and, unless it is a recall, a usable link secret, and each message carries the account
     * id from `userIds` (keyed by the trimmed, lowercased address) so the consumer can sign the link
     * and re-check the preference. Unset, the send is a per-user message sent as it always was.
     */
    category?: MailCategory;
    /** What a recall is about; stored on the audit row. */
    recallReference?: string;
    userIds?: ReadonlyMap<string, number>;
    /** Lifts the duplicate guard (same category, subject and group within 24 hours). */
    allowRepeat?: boolean;
  },
  replyTo?: string,
  isDev?: boolean,
  env?: BroadcastEnv,
  sendTimeoutMs: number = BROADCAST_SEND_TIMEOUT_MS,
): Promise<BroadcastResult> {
  // Defense in depth: the route refuses a group send without a category, but this is the one send
  // path, and an uncategorized group message would carry no footer, no unsubscribe link and no
  // preference check. Only a per-user send (`user:<username>`) is direct contact without one.
  if (!params.category && !params.group.startsWith("user:")) {
    throw new Error(`sendBroadcast: a group send ("${params.group}") must name a category`);
  }
  // Refuse missing configuration before recording any recipient outcomes.
  const unconfigured = (reason: string): BroadcastResult => {
    console.error(`[broadcast] ${reason}; aborting send`, {
      group: params.group,
      subject: params.subject,
      recipientCount: params.recipients.length,
    });
    return {
      broadcast_id: -1,
      status: "sent",
      recipient_count: 0,
      failure_count: 0,
      failed_recipients: [],
      suppressed_count: 0,
      error: "email_service_unconfigured",
    };
  };
  if (!isMailConfigured(env)) {
    return unconfigured("the EMAIL send_email binding is not configured");
  }

  if (params.category) {
    const [blocker] = categorizedSendBlockers(env, params.category);
    if (blocker) {
      console.error(`[broadcast] categorized send refused: ${blocker}`, {
        category: params.category,
        group: params.group,
      });
      return {
        broadcast_id: -1,
        status: "sent",
        recipient_count: 0,
        failure_count: 0,
        failed_recipients: [],
        suppressed_count: 0,
        error: blocker,
      };
    }
  }

  const allowedRecipients = params.recipients.filter((to) => isEmailDeliveryAllowed(to, env));
  const suppressedRecipients = params.recipients.filter((to) => !isEmailDeliveryAllowed(to, env));
  if (suppressedRecipients.length > 0) {
    console.warn(
      `[broadcast] suppressed ${suppressedRecipients.length} of ${params.recipients.length} ` +
        `recipient(s) for group "${params.group}" (subject: "${params.subject}"): ` +
        `ENVIRONMENT=${env?.ENVIRONMENT ?? "unset"} is not production and they are not on ` +
        `DEV_EMAIL_ALLOWLIST. Sample: ${suppressedRecipients.slice(0, 3).map(redactRecipient).join(", ")}` +
        `${ignoredDomainEntrySuffix(env?.DEV_EMAIL_ALLOWLIST)}`,
    );
  }

  // A categorized send with every recipient fenced (a dev worker, nobody on the allow-list) is not
  // a send: nothing is queued and no audit row is written as if it had been, and the caller must
  // not publish a recall's site notice for it.
  if (params.category && allowedRecipients.length === 0) {
    return {
      broadcast_id: 0,
      status: "sent",
      recipient_count: 0,
      failure_count: 0,
      failed_recipients: [],
      suppressed_count: suppressedRecipients.length,
      error: "all_recipients_fenced",
    };
  }

  // With nothing allowed there is nothing to queue; the inline path records the empty send.
  if (env?.EMAIL_OUTBOX && allowedRecipients.length > 0) {
    return enqueueBroadcast(
      db,
      env.EMAIL_OUTBOX,
      params,
      allowedRecipients,
      suppressedRecipients.length,
    );
  }

  const bodyHtml = markdownToEmailHtml(params.bodyMarkdown);
  const html = buildBroadcastHtml(params.subject, bodyHtml);
  const failedRecipients: string[] = [];
  let totalSent = 0;

  // sendEmail applies the fence and the [DEV] wrap itself, so it is handed the unwrapped
  // subject and body.
  for (const to of allowedRecipients) {
    try {
      await sendEmail(to, params.subject, html, fromEmail, replyTo, isDev, env, sendTimeoutMs);
      totalSent++;
    } catch (error) {
      failedRecipients.push(to);
      const reason = error instanceof Error ? error.message : String(error);
      console.error("Broadcast send error:", redactAddressIn(reason, to));
    }
  }

  // Record in audit table
  const auditResult = await db
    .prepare(
      `INSERT INTO broadcast_emails (sent_by, recipient_group, subject, body_markdown, recipient_count, failure_count, failed_recipients, category, recall_reference)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
    )
    .bind(
      params.sentById,
      params.group,
      params.subject,
      params.bodyMarkdown,
      totalSent,
      failedRecipients.length,
      JSON.stringify(failedRecipients),
      params.category ?? null,
      params.recallReference ?? null,
    )
    .first<{ id: number }>();

  if (!auditResult?.id) {
    console.error("[broadcast] Audit record not created; emails were sent but not logged", {
      group: params.group,
      subject: params.subject,
      recipientCount: totalSent,
    });
  }

  return {
    broadcast_id: auditResult?.id ?? 0,
    status: "sent",
    recipient_count: totalSent,
    failure_count: failedRecipients.length,
    failed_recipients: failedRecipients,
    suppressed_count: suppressedRecipients.length,
  };
}
