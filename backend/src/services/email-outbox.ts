/**
 * Announcement outbox consumer (epic #1893 phase 2, ADR 0110).
 *
 * `nemar admin notify` on the Cloudflare provider enqueues one {@link BroadcastOutboxMessage}
 * per recipient (services/broadcast.ts). This module sends each through `sendEmail`, so the
 * dev fence, the [DEV] wrap and the provider selection apply exactly as for any other mail,
 * and records the outcome on the `broadcast_emails` row.
 *
 * Rules that shape everything:
 * - A send whose outcome is unknown is NEVER retried. A timeout or an internal error may have
 *   been accepted by the provider with only the answer lost, and a retry would deliver the
 *   announcement twice. Only a Cloudflare rate or daily limit, which says nothing was
 *   delivered, is retried, later, with a growing delay.
 * - Retries are bounded. On the final delivery attempt a limit refusal is recorded as a
 *   failure (certainly nothing was sent) instead of retried, so the row can reach `done`. A
 *   message that still ends in the dead-letter queue means something else went wrong
 *   (typically the database): look at the DLQ.
 * - Outcomes are idempotent (services/broadcast-outcomes.ts): a redelivered message whose
 *   outcome is already recorded is acked without a second send or count.
 * - Pacing: `max_concurrency = 1` only serialises BATCHES. Within a batch the sends run one at
 *   a time, and after the first limit refusal the rest of the batch is deferred unsent.
 * - A CATEGORIZED message (epic #2260 phase 3: the row has a category and the message an account
 *   id) is prepared per recipient immediately before it is sent. The account and its preference are
 *   read AGAIN here, so an unsubscribe that lands after the message was queued is honored: the
 *   message is recorded `skipped` and nothing is sent. The footer and the RFC 8058 headers are
 *   built here too, with a link signed for this account, this category and this broadcast. A
 *   recall ignores the preference (nothing can turn it off) and carries no link. A categorized
 *   message is never sent without these checks: if they cannot run it is retried, and on the final
 *   attempt it fails, never goes out unchecked.
 * - Every message retried, given up on, or acknowledged after an error writes one point to the error
 *   record (`middleware/server-errors.ts`, `recordQueueMessageFailure`), after its ack or retry, so a
 *   failed send is countable although production keeps only a fifth of the logs. A limit refusal that
 *   is retried, a skip, a message that already has an outcome (acknowledged and logged by design) and
 *   a delivered send write nothing.
 */

import {
  MAIL_CATEGORY_TABLE,
  type MailCategory,
  RECALL_CATEGORY,
  isCommunityMailCategory,
  isMailCategory,
} from "../../../shared/contract/mail-categories.js";
import {
  type QueueMessageFailureReason,
  recordQueueMessageFailure,
} from "../middleware/server-errors";
import type { Bindings } from "../types/bindings";
import type { BroadcastEnv, BroadcastOutboxMessage } from "./broadcast";
import { buildBroadcastHtml, markdownToEmailHtml } from "./broadcast";
import {
  type BroadcastOutcome,
  hasOutcome,
  recipientHash,
  recordBroadcastOutcome,
} from "./broadcast-outcomes";
import {
  BROADCAST_SEND_TIMEOUT_MS,
  CLOUDFLARE_LIMIT_CODES,
  EmailRejectedError,
  isCertainNonDelivery,
  parseEmailPreferences,
  redactAddressIn,
  redactRecipient,
  resolveEmailConfig,
  sendEmail,
} from "./email";
import { buildCategoryFooter, categoryMailHeaders } from "./mail-footer";
import { mailUnsubscribeUrl, requireMailLinkSecret, signMailLinkToken } from "./mail-links";

/** Must match `max_retries` for the outbox consumer in wrangler-sccn.toml (prod and dev). */
export const OUTBOX_MAX_RETRIES = 10;
/**
 * `Message.attempts` starts at 1 on the first delivery, so with `max_retries` retries the last
 * delivery is attempt `max_retries + 1`; a retry requested on it would go to the DLQ.
 */
export const OUTBOX_FINAL_ATTEMPT = OUTBOX_MAX_RETRIES + 1;
/** A limit refusal is retried after `min(BASE * attempts, MAX)` seconds. */
export const OUTBOX_LIMIT_RETRY_BASE_SECONDS = 300;
export const OUTBOX_LIMIT_RETRY_MAX_SECONDS = 3600;
/** Seconds before a message is retried after the audit row could not be read (nothing was sent). */
const ROW_READ_RETRY_DELAY_SECONDS = 60;

export function limitRetryDelaySeconds(attempts: number): number {
  return Math.min(
    OUTBOX_LIMIT_RETRY_BASE_SECONDS * Math.max(attempts, 1),
    OUTBOX_LIMIT_RETRY_MAX_SECONDS,
  );
}

export function isBroadcastOutboxMessage(body: unknown): body is BroadcastOutboxMessage {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Record<string, unknown>;
  return (
    b.kind === "broadcast" &&
    typeof b.broadcast_id === "number" &&
    Number.isInteger(b.broadcast_id) &&
    typeof b.to === "string" &&
    b.to !== "" &&
    (b.user_id === undefined ||
      (typeof b.user_id === "number" && Number.isInteger(b.user_id) && b.user_id > 0))
  );
}

interface BroadcastRow {
  subject: string;
  body_markdown: string;
  category: string | null;
}

/** What a categorized message is sent as, or why it is not sent. */
type PreparedMessage =
  | { send: true; html: string; headers: Record<string, string> | undefined }
  | {
      send: false;
      reason: "account_gone" | "address_changed" | "no_longer_in_audience" | "category_off";
    };

const sameAddress = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Re-read the recipient and build the message of one categorized send. Throws when the database or
 * the link secret is unavailable (nothing was sent, so the caller retries); returns `send: false`
 * when the person must not receive it any more: the account was deleted, its address is no longer
 * the one the message was queued for, the account is no longer in the category's audience (inbox not
 * verified, or a status or kind the category's table row does not include, such as a revoked account
 * for anything but a recall), or the category is now off. A recall never skips for the last reason: it
 * ignores preferences.
 */
async function prepareCategorizedMessage(
  env: OutboxEnv,
  row: BroadcastRow,
  category: MailCategory,
  broadcastId: number,
  userId: number,
  to: string,
): Promise<PreparedMessage> {
  const user = await env.DB.prepare(
    `SELECT email, email_preferences, status, email_verified, account_kind
       FROM users WHERE id = ? AND deleted_at IS NULL`,
  )
    .bind(userId)
    .first<{
      email: string | null;
      email_preferences: string | null;
      status: string;
      email_verified: number;
      account_kind: string;
    }>();
  if (!user) return { send: false, reason: "account_gone" };
  if (!user.email || !sameAddress(user.email, to)) {
    return { send: false, reason: "address_changed" };
  }
  // The audience is re-checked too, by the same table that chose it: an account revoked (or, for a
  // category that excludes them, demoted), whose inbox is no longer proved, or whose kind changed
  // after queueing no longer receives it. A recall keeps ITS rules: revoked accounts still get one.
  const audience = MAIL_CATEGORY_TABLE[category];
  if (
    user.email_verified !== 1 ||
    !(audience.statuses as readonly string[]).includes(user.status) ||
    !(audience.accountKinds as readonly string[]).includes(user.account_kind)
  ) {
    return { send: false, reason: "no_longer_in_audience" };
  }
  const bodyHtml = markdownToEmailHtml(row.body_markdown);
  if (category === RECALL_CATEGORY) {
    return {
      send: true,
      html: buildBroadcastHtml(
        row.subject,
        bodyHtml,
        buildCategoryFooter({ category, appBaseUrl: env.APP_BASE_URL }),
      ),
      headers: undefined,
    };
  }
  if (
    isCommunityMailCategory(category) &&
    !parseEmailPreferences(user.email_preferences)[category]
  ) {
    return { send: false, reason: "category_off" };
  }
  const token = await signMailLinkToken(
    { userId, category, broadcastId },
    user.email,
    requireMailLinkSecret(env),
  );
  const unsubscribeUrl = mailUnsubscribeUrl(env.API_BASE_URL ?? "", token);
  return {
    send: true,
    html: buildBroadcastHtml(
      row.subject,
      bodyHtml,
      buildCategoryFooter({ category, unsubscribeUrl, appBaseUrl: env.APP_BASE_URL }),
    ),
    headers: categoryMailHeaders(category, unsubscribeUrl),
  };
}

/**
 * What {@link handleOutboxBatch} needs of the Worker env: the bindings that send, the DB, and the
 * error record's dataset.
 */
export type OutboxEnv = BroadcastEnv &
  Pick<Bindings, "ANALYTICS_ERRORS"> & {
    DB: D1Database;
    FROM_EMAIL?: string;
    REPLY_TO?: string;
  };

/**
 * Process one batch of broadcast messages, one at a time. Every message is acked or retried;
 * this function does not throw for a per-message problem. `queue` is the batch's queue name
 * (`batch.queue`), which the error record carries.
 */
export async function handleOutboxBatch(
  messages: ReadonlyArray<Message<BroadcastOutboxMessage>>,
  env: OutboxEnv,
  queue: string,
): Promise<void> {
  const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
  const rows = new Map<number, BroadcastRow | null>();
  /** One error-record point for a message whose ack or retry was already decided; never throws. */
  const recordMessageFailure = (reason: QueueMessageFailureReason) =>
    recordQueueMessageFailure(env, queue, reason);

  /**
   * Record a certain failure for a message that cannot be retried further and ack it. If the
   * outcome cannot be written, the message is retried instead (to the DLQ once exhausted).
   */
  const giveUp = async (message: Message<BroadcastOutboxMessage>, reason: string) => {
    const { broadcast_id: id, to } = message.body;
    try {
      await recordBroadcastOutcome(
        env.DB,
        id,
        to,
        "failed",
        `${redactRecipient(to)} (${reason}, gave up)`,
      );
      message.ack();
      recordMessageFailure("queue-give-up");
    } catch (error) {
      console.error(
        `[email-outbox] could not record give-up for broadcast ${id}:`,
        error instanceof Error ? error.message : String(error),
      );
      message.retry({ delaySeconds: ROW_READ_RETRY_DELAY_SECONDS });
      recordMessageFailure("queue-retry");
    }
  };

  /**
   * A limit refusal: retry later, or give up on the final attempt. The retry is pacing, not a
   * failure, so it writes no error point; the give-up does.
   */
  const deferForLimit = async (message: Message<BroadcastOutboxMessage>) => {
    if (message.attempts >= OUTBOX_FINAL_ATTEMPT) await giveUp(message, "limit");
    else message.retry({ delaySeconds: limitRetryDelaySeconds(message.attempts) });
  };

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const { broadcast_id: id, to } = message.body;
    const who = redactRecipient(to);

    let row = rows.get(id);
    if (row === undefined) {
      try {
        row =
          (await env.DB.prepare(
            "SELECT subject, body_markdown, category FROM broadcast_emails WHERE id = ?",
          )
            .bind(id)
            .first<BroadcastRow>()) ?? null;
      } catch (error) {
        // Nothing was sent, so a retry cannot duplicate.
        console.error(
          `[email-outbox] could not read broadcast ${id} (attempt ${message.attempts}):`,
          error instanceof Error ? error.message : String(error),
        );
        if (message.attempts >= OUTBOX_FINAL_ATTEMPT) await giveUp(message, "row unreadable");
        else {
          message.retry({ delaySeconds: ROW_READ_RETRY_DELAY_SECONDS });
          recordMessageFailure("queue-retry");
        }
        continue;
      }
      rows.set(id, row);
    }
    if (!row) {
      console.error(`[email-outbox] broadcast ${id} not found; dropping message for ${who}`);
      message.ack();
      recordMessageFailure("queue-acked-after-error");
      continue;
    }

    // A redelivered message whose outcome is already recorded must not be sent again.
    try {
      if (await hasOutcome(env.DB, id, await recipientHash(to))) {
        console.warn(`[email-outbox] broadcast ${id} to ${who} already has an outcome; acking`);
        message.ack();
        continue;
      }
    } catch (error) {
      console.error(
        `[email-outbox] could not check outcome for broadcast ${id}:`,
        error instanceof Error ? error.message : String(error),
      );
      // Not knowing whether it was sent, the safe move is to try later, not to send.
      message.retry({ delaySeconds: ROW_READ_RETRY_DELAY_SECONDS });
      recordMessageFailure("queue-retry");
      continue;
    }

    let html = buildBroadcastHtml(row.subject, markdownToEmailHtml(row.body_markdown));
    let headers: Record<string, string> | undefined;
    if (row.category !== null) {
      const userId = message.body.user_id;
      if (userId === undefined || !isMailCategory(row.category)) {
        // A categorized row's message must name its account, or the preference cannot be
        // re-checked and no link can be signed. Never send it unchecked.
        console.error(
          `[email-outbox] broadcast ${id} is categorized but cannot be checked for ${who}`,
        );
        await giveUp(message, "categorized message without an account");
        continue;
      }
      let prepared: PreparedMessage;
      try {
        prepared = await prepareCategorizedMessage(env, row, row.category, id, userId, to);
      } catch (error) {
        // Nothing was sent, so a retry cannot duplicate; the check is the thing that failed.
        console.error(
          `[email-outbox] could not prepare broadcast ${id} (attempt ${message.attempts}):`,
          error instanceof Error ? error.message : String(error),
        );
        if (message.attempts >= OUTBOX_FINAL_ATTEMPT) await giveUp(message, "check unavailable");
        else {
          message.retry({ delaySeconds: ROW_READ_RETRY_DELAY_SECONDS });
          recordMessageFailure("queue-retry");
        }
        continue;
      }
      if (!prepared.send) {
        try {
          await recordBroadcastOutcome(env.DB, id, to, "skipped");
          console.warn(`[email-outbox] broadcast ${id} to ${who} skipped: ${prepared.reason}`);
          message.ack();
        } catch (error) {
          console.error(
            `[email-outbox] could not record skipped for broadcast ${id}:`,
            error instanceof Error ? error.message : String(error),
          );
          // Not sent and not counted: try again rather than leave the row waiting forever.
          message.retry({ delaySeconds: ROW_READ_RETRY_DELAY_SECONDS });
          recordMessageFailure("queue-retry");
        }
        continue;
      }
      html = prepared.html;
      headers = prepared.headers;
    }
    let outcome: BroadcastOutcome;
    // A send that threw or an outcome that could not be written: one error point after the ack.
    let failed = false;
    try {
      await sendEmail(
        to,
        row.subject,
        html,
        fromEmail,
        replyTo,
        isDev,
        env,
        BROADCAST_SEND_TIMEOUT_MS,
        headers,
      );
      outcome = "delivered";
    } catch (error) {
      if (
        error instanceof EmailRejectedError &&
        error.code !== undefined &&
        CLOUDFLARE_LIMIT_CODES.has(error.code)
      ) {
        const delay = limitRetryDelaySeconds(message.attempts);
        console.warn(
          `[email-outbox] ${error.code} for broadcast ${id} (attempt ${message.attempts}); deferring the rest of the batch by ${delay}s`,
        );
        await deferForLimit(message);
        // Pace: nothing else in this batch is sent while the provider is refusing.
        for (const rest of messages.slice(index + 1)) await deferForLimit(rest);
        return;
      }
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[email-outbox] broadcast ${id} to ${who}:`, redactAddressIn(reason, to));
      outcome = isCertainNonDelivery(error) ? "failed" : "unknown";
      failed = true;
    }

    // The outcome is recorded once. If this write fails the mail may already be out, so the
    // message is acked regardless: a retry would send it again.
    try {
      await recordBroadcastOutcome(env.DB, id, to, outcome, who);
    } catch (error) {
      console.error(
        `[email-outbox] could not record ${outcome} for broadcast ${id}:`,
        error instanceof Error ? error.message : String(error),
      );
      failed = true;
    }
    message.ack();
    if (failed) recordMessageFailure("queue-acked-after-error");
  }
}
