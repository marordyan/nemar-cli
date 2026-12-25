/**
 * The depositor's license notice (ADR 0139, decision 7, amendments of 2026-11-25 and 2026-11-28;
 * epic #2182, card B6): after a first run's result is stored, a request whose lineage needs the
 * depositor's evidence, which no recorded permission covers, is closed as `license_evidence_needed`
 * and the requester mailed once, through the dev mail fence; and after a permission is recorded,
 * the mails that follow. Apart from `license-permission.ts` so that the review's view, which reads
 * permissions, never imports the mail code.
 */

import { LICENSE_EVIDENCE_ADDRESS } from "../../../shared/license-lineage.js";
import {
  DATASET_OWN_FILE_IDS,
  LICENSE_EVIDENCE_NEEDED,
  type LicenseNoticeMailState,
  type ReadyMailOutcome,
  type RecordedMail,
  isActionRequiredOutcome,
  isDepositorNoticeOutcome,
  licenseEvidenceGateOn,
  licensePermissionRequest,
  licenseRecordedNotice,
  parsePermissionBasis,
} from "../../../shared/license-permission.js";
import { READY_TO_APPROVE_HEADLINE } from "../../../shared/publication-auto-deny.js";
import { AUDIT_IF_PREVIOUS_CHANGED_SQL, auditLogParams } from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import { OWNER_USERNAME_SQL } from "./anonymity.js";
import {
  DevEmailFenceError,
  resolveEmailConfig,
  sendLicenseNoticeEmail,
  sendLicenseRecordedEmail,
} from "./email.js";
import { isNonProductionEnv } from "./environment.js";
import { mailPublicationRequest, screenEmailSection } from "./identifier-screen.js";
import { coveringPermission, licenseNoticeLines, permissionFactOf } from "./license-permission.js";
import { SERVICE_ACCOUNT_USERNAME } from "./publication-auto-deny.js";
import { denyPublicationRequest } from "./publication-deny.js";
import { errorWords } from "./publication-review-log.js";
import { readReview, rowViewOf, screenedHeadSql } from "./publication-review-rows.js";
import { publicationReviewEmailSection } from "./publication-review-view.js";

export type LicenseNoticeOutcome =
  | "no_row"
  | "not_needed"
  | "unresolved_not_mailed"
  | "not_waiting"
  | "covered"
  | "already_sent"
  | "not_closed"
  | "no_service_account"
  | LicenseNoticeMailState;

/** The audit action of a request closed for license evidence, written with the close. */
export const LICENSE_EVIDENCE_CLOSE_AUDIT_ACTION = "publication_closed_license_evidence";

/**
 * After a review's result is stored (ADR 0139, decision 7, amendments of 2026-11-27 and
 * 2026-11-28): when a first run was served a lineage the depositor can act on
 * ({@link isDepositorNoticeOutcome}: every outcome that needs action except `unresolved`, which is
 * NEMAR's failure to read a registry and is neither closed nor mailed), its request is still
 * waiting for its decision on the reviewed commit, and no recorded permission covers that lineage,
 * the request is CLOSED as `license_evidence_needed` and the requester is mailed the outcome's
 * message once, for that close.
 *
 * Only the deterministic lineage fact decides: the basis the Worker itself stored when it served
 * the review its inputs (`publication_reviews.lineage_basis`), never the report, which a model
 * wrote. The close is the shared deny path (`denyPublicationRequest`) as the nemarAdmin service
 * account, with `closed_outcome = 'license_evidence_needed'` and `auto_denied` left 0, and its audit
 * row in the same batch: not a quality denial, never counted toward the automatic denial's cap or
 * the dataset's two automatic denials, and restorable like a denial. The notice row is recorded with
 * the mail, so what became of the one mail is on record. Never throws: a fault is logged with ids
 * and an error class only, and the mail it would have sent is not retried.
 */
export async function licenseNoticeAfterStore(
  env: Bindings,
  reviewId: number,
): Promise<LicenseNoticeOutcome> {
  try {
    // The owner's switch: on, the send-first close; off, the notice as it was before.
    return licenseEvidenceGateOn(env.LICENSE_EVIDENCE_GATE)
      ? await closeForEvidence(env, reviewId)
      : await openNotice(env, reviewId);
  } catch (err) {
    console.error(`[license-notice] review ${reviewId}: not closed (${errorWords(err)})`);
    return "failed";
  }
}

async function closeForEvidence(env: Bindings, reviewId: number): Promise<LicenseNoticeOutcome> {
  const db = env.DB;
  const row = await readReview(db, reviewId);
  if (!row || row.confirmOf !== null) return "no_row";
  const basis = parsePermissionBasis(row.lineageBasis);
  const outcome = basis?.outcome ?? null;
  if (basis === null || !isActionRequiredOutcome(outcome)) return "not_needed";
  if (!isDepositorNoticeOutcome(outcome)) {
    // `unresolved` is NEMAR's failure to read a registry, not the depositor's to fix: no close and
    // no mail. The administrators still see the outcome on the review card and in publish show.
    console.log(
      `[license-notice] review ${reviewId}: lineage ${outcome}, no depositor mail (NEMAR could not read an upstream record)`,
    );
    return "unresolved_not_mailed";
  }
  if (
    basis.sources.length === 0 ||
    basis.sources.some((s) => DATASET_OWN_FILE_IDS.includes(s.id))
  ) {
    return "not_needed";
  }
  const request = await db
    .prepare("SELECT id, dataset_id, status, requested_by FROM publication_requests WHERE id = ?")
    .bind(row.requestId)
    .first<{ id: number; dataset_id: string; status: string; requested_by: number }>();
  if (!request || request.dataset_id !== row.datasetId || request.status !== "requested") {
    return "not_waiting";
  }
  // The newest permission of the dataset when coverage is read: the close below is guarded on no
  // permission newer than it, in its own statement, so one recorded between this read and the write
  // prevents the close (it fails open: any new permission of the dataset, covering or not, leaves
  // the request to its next review or a person).
  const seen = await db
    .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM license_permissions WHERE dataset_id = ?")
    .bind(request.dataset_id)
    .first<{ id: number }>();
  const seenPermissionId = Number(seen?.id ?? 0);
  if ((await coveringPermission(db, request.dataset_id, request.id, basis)) !== null) {
    return "covered";
  }
  const service = await db
    .prepare("SELECT id FROM users WHERE username = ? AND deleted_at IS NULL")
    .bind(SERVICE_ACCOUNT_USERNAME)
    .first<{ id: number }>();
  if (!service) {
    // Nobody to close as: a configuration fault, which leaves the request to a person.
    console.error(
      `[license-notice] review ${reviewId}: the service account is missing; not closed`,
    );
    return "no_service_account";
  }

  const message = licensePermissionRequest(row.datasetId, outcome, basis);
  const [userId, action, resourceType, resourceId, details] = auditLogParams({
    userId: service.id,
    action: LICENSE_EVIDENCE_CLOSE_AUDIT_ACTION,
    resourceType: "dataset",
    resourceId: row.datasetId,
    // Ids and closed words only.
    details: JSON.stringify({
      request_id: request.id,
      review_id: row.id,
      head: row.headSha,
      outcome,
      target_license: basis.target_license,
      source_ids: basis.sources.map((s) => s.id),
    }),
  });
  const closed = await denyPublicationRequest(db, {
    datasetId: row.datasetId,
    requestId: request.id,
    deniedBy: service.id,
    reason: message,
    set: `closed_outcome = '${LICENSE_EVIDENCE_NEEDED}'`,
    // Still waiting, on the reviewed commit and release kind: a request that moved since the
    // review was served is not closed on a lineage of another commit.
    guard: {
      sql: `status = 'requested' AND anonymous = ? AND ${screenedHeadSql("publication_requests")} = ?
        AND NOT EXISTS (SELECT 1 FROM license_permissions AS lp
                         WHERE lp.dataset_id = publication_requests.dataset_id AND lp.id > ?)`,
      binds: [row.anonymous ? 1 : 0, row.headSha, seenPermissionId],
    },
    after: () => [
      db
        .prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL)
        .bind(userId, action, resourceType, resourceId, details),
    ],
  });
  if (closed.kind !== "denied") {
    console.log(`[license-notice] review ${reviewId}: request ${request.id} not closed (it moved)`);
    return "not_closed";
  }
  console.log(
    `[license-notice] review ${reviewId}: request ${request.id} closed (${LICENSE_EVIDENCE_NEEDED}, ${outcome})`,
  );

  // One mail per close: only the write that closed the request reaches here. The notice row says
  // what became of it (a request restored and closed again replaces its row).
  await db
    .prepare(
      `INSERT INTO license_permission_notices (request_id, outcome, review_id) VALUES (?, ?, ?)
       ON CONFLICT (request_id, outcome) DO UPDATE
         SET review_id = excluded.review_id, mail_state = NULL, created_at = datetime('now')`,
    )
    .bind(request.id, outcome, row.id)
    .run();

  let state: LicenseNoticeMailState = "failed";
  try {
    const user = await db
      .prepare(
        "SELECT email, username FROM users WHERE id = ? AND deleted_at IS NULL AND email IS NOT NULL",
      )
      .bind(request.requested_by)
      .first<{ email: string; username: string }>();
    if (user) {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
      // In production a reply reaches support, where it becomes the ticket the evidence is recorded
      // against. Elsewhere the Worker's own reply-to stays: a staging reply to support@ would open a
      // production ticket.
      const reply = isNonProductionEnv(env) ? replyTo : LICENSE_EVIDENCE_ADDRESS;
      try {
        await sendLicenseNoticeEmail(
          user.email,
          user.username,
          row.datasetId,
          [message],
          "closed",
          fromEmail,
          reply,
          isDev,
          env,
        );
        state = "sent";
      } catch (err) {
        state = err instanceof DevEmailFenceError ? "fenced" : "failed";
        console.error(`[license-notice] request ${request.id}: mail not sent (${errorWords(err)})`);
      }
    } else {
      state = "no_recipient";
      console.warn(
        `[license-notice] request ${request.id}: requester ${request.requested_by} has no address to mail`,
      );
    }
  } finally {
    await db
      .prepare(
        "UPDATE license_permission_notices SET mail_state = ? WHERE request_id = ? AND outcome = ?",
      )
      .bind(state, request.id, outcome)
      .run();
  }
  return state;
}

/**
 * The switch off (`LICENSE_EVIDENCE_GATE` not `on`): exactly the notice before 2026-11-28. When a
 * first run reported a lineage the depositor can act on, and its request is still waiting and not
 * covered, the requester is mailed once per request and outcome that the review continues once the
 * evidence is recorded; nothing is closed. Read after the automatic denial's step, as before.
 */
async function openNotice(env: Bindings, reviewId: number): Promise<LicenseNoticeOutcome> {
  const db = env.DB;
  const row = await readReview(db, reviewId);
  if (!row || row.confirmOf !== null) return "no_row";
  const view = rowViewOf(row, Date.now());
  const report = view.kind === "reported" ? view.report : null;
  const outcome = report?.evidence.lineage?.outcome ?? null;
  if (report === null || !isActionRequiredOutcome(outcome)) return "not_needed";
  if (!isDepositorNoticeOutcome(outcome)) {
    // `unresolved` is NEMAR's failure to read a registry, not the depositor's to fix: no mail.
    // The administrators still see the outcome on the review card and in publish show.
    console.log(
      `[license-notice] review ${reviewId}: lineage ${outcome}, no depositor mail (NEMAR could not read an upstream record)`,
    );
    return "unresolved_not_mailed";
  }
  const request = await db
    .prepare("SELECT id, dataset_id, status, requested_by FROM publication_requests WHERE id = ?")
    .bind(row.requestId)
    .first<{ id: number; dataset_id: string; status: string; requested_by: number }>();
  if (!request || request.dataset_id !== row.datasetId || request.status !== "requested") {
    return "not_waiting";
  }
  if ((await permissionFactOf(db, request, row, report)) !== null) return "covered";

  const claimed = await db
    .prepare(
      `INSERT INTO license_permission_notices (request_id, outcome, review_id) VALUES (?, ?, ?)
       ON CONFLICT (request_id, outcome) DO NOTHING`,
    )
    .bind(request.id, outcome, row.id)
    .run();
  if ((claimed.meta.changes ?? 0) !== 1) return "already_sent";

  let state: LicenseNoticeMailState = "failed";
  try {
    const user = await db
      .prepare(
        "SELECT email, username FROM users WHERE id = ? AND deleted_at IS NULL AND email IS NOT NULL",
      )
      .bind(request.requested_by)
      .first<{ email: string; username: string }>();
    if (user) {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
      // In production a reply reaches support, where it becomes the ticket the evidence is recorded
      // against. Elsewhere the Worker's own reply-to stays: a staging reply to support@ would open a
      // production ticket.
      const reply = isNonProductionEnv(env) ? replyTo : LICENSE_EVIDENCE_ADDRESS;
      try {
        await sendLicenseNoticeEmail(
          user.email,
          user.username,
          row.datasetId,
          licenseNoticeLines(row.datasetId, row, report, "review_continues"),
          "open",
          fromEmail,
          reply,
          isDev,
          env,
        );
        state = "sent";
      } catch (err) {
        state = err instanceof DevEmailFenceError ? "fenced" : "failed";
        console.error(`[license-notice] request ${request.id}: mail not sent (${errorWords(err)})`);
      }
    } else {
      state = "no_recipient";
      console.warn(
        `[license-notice] request ${request.id}: requester ${request.requested_by} has no address to mail`,
      );
    }
  } finally {
    await db
      .prepare(
        "UPDATE license_permission_notices SET mail_state = ? WHERE request_id = ? AND outcome = ?",
      )
      .bind(state, request.id, outcome)
      .run();
  }
  return state;
}

// ---------------------------------------------------------------------------------------------
// After a permission is recorded
// ---------------------------------------------------------------------------------------------

/**
 * What a recorded permission sends (lead ruling on PR #2393): the request's verdict is derived
 * again, and when it is now a pass with a clear screen (the review section's "Ready to approve"
 * headline, which `passedSection` gives only then) the administrators get the existing
 * publication-request mail with that section, through the admin fence
 * (`getAdminEmailsForCategory`, production only unless `DEV_ADMIN_NOTIFICATIONS`). The requester
 * is always told, in one fixed sentence, through the delivery fence. Never throws: a fault is
 * logged with ids and an error class only.
 */
export async function afterPermissionRecorded(
  env: Bindings,
  requestId: number,
): Promise<RecordedMail> {
  let administrators: ReadyMailOutcome = "undelivered";
  let depositor: LicenseNoticeMailState = "failed";
  try {
    const request = await env.DB.prepare(
      `SELECT pr.dataset_id, pr.requested_by, pr.anonymous, pr.identifier_screen_status,
              pr.identifier_screen_report, u.email, u.username
         FROM publication_requests pr
         LEFT JOIN users u ON u.id = pr.requested_by AND u.deleted_at IS NULL
        WHERE pr.id = ?`,
    )
      .bind(requestId)
      .first<{
        dataset_id: string;
        requested_by: number;
        anonymous: number | null;
        identifier_screen_status: string | null;
        identifier_screen_report: string | null;
        email: string | null;
        username: string | null;
      }>();
    if (!request) return { administrators, depositor };
    const screen = screenEmailSection(
      request.dataset_id,
      request.identifier_screen_status,
      request.identifier_screen_report,
    );
    const review = await publicationReviewEmailSection(env, requestId, Date.now(), {
      screenStatusLine: screen.headline,
    });
    // A review that could not be read is said so, never taken for one that is not ready.
    if (review?.unreadable === true) {
      administrators = "review_unreadable";
    } else if (review?.headline !== READY_TO_APPROVE_HEADLINE) {
      administrators = "not_ready";
    } else {
      try {
        const out = await mailPublicationRequest(env, {
          requestId,
          datasetId: request.dataset_id,
          username: request.username ?? `user ${request.requested_by}`,
          anonymous: request.anonymous === 1,
          screen,
          review,
        });
        administrators = out.delivered > 0 ? "sent" : "undelivered";
      } catch (err) {
        console.error(
          `[license-permission] request ${requestId}: ready mail not sent (${errorWords(err)})`,
        );
      }
    }
    if (request.email !== null && request.username !== null) {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
      try {
        await sendLicenseRecordedEmail(
          request.email,
          request.username,
          request.dataset_id,
          licenseRecordedNotice(request.dataset_id, true),
          fromEmail,
          isNonProductionEnv(env) ? replyTo : LICENSE_EVIDENCE_ADDRESS,
          isDev,
          env,
        );
        depositor = "sent";
      } catch (err) {
        depositor = err instanceof DevEmailFenceError ? "fenced" : "failed";
        console.error(
          `[license-permission] request ${requestId}: depositor mail not sent (${errorWords(err)})`,
        );
      }
    } else {
      depositor = "no_recipient";
      console.warn(
        `[license-permission] request ${requestId}: requester ${request.requested_by} has no address to mail`,
      );
    }
  } catch (err) {
    console.error(
      `[license-permission] request ${requestId}: mail step failed (${errorWords(err)})`,
    );
  }
  return { administrators, depositor };
}

/**
 * What a permission recorded with no open request sends (the send-first flow, ADR 0139 decision 7,
 * amendment of 2026-11-28): no administrators' mail, as there is no request to approve, and the
 * dataset's owner, who requests publication, is told the evidence was recorded and to request
 * again, in one fixed sentence, through the delivery fence. Never throws.
 */
export async function afterPermissionRecordedForDataset(
  env: Bindings,
  datasetId: string,
): Promise<RecordedMail> {
  let depositor: LicenseNoticeMailState = "failed";
  try {
    // The owner's name through the one projection rule (`OWNER_USERNAME_SQL`): an anonymous
    // deposit's owner is greeted without it; the address is the owner's own, for the mail only.
    const owner = await env.DB.prepare(
      `SELECT u.email, ${OWNER_USERNAME_SQL} FROM datasets d
         JOIN users u ON u.id = d.owner_user_id AND u.deleted_at IS NULL AND u.email IS NOT NULL
        WHERE d.dataset_id = ?`,
    )
      .bind(datasetId)
      .first<{ email: string; owner_username: string | null }>();
    if (!owner) {
      depositor = "no_recipient";
      console.warn(`[license-permission] ${datasetId}: the owner has no address to mail`);
    } else {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
      try {
        await sendLicenseRecordedEmail(
          owner.email,
          owner.owner_username ?? "depositor",
          datasetId,
          licenseRecordedNotice(datasetId, false),
          fromEmail,
          isNonProductionEnv(env) ? replyTo : LICENSE_EVIDENCE_ADDRESS,
          isDev,
          env,
        );
        depositor = "sent";
      } catch (err) {
        depositor = err instanceof DevEmailFenceError ? "fenced" : "failed";
        console.error(
          `[license-permission] ${datasetId}: depositor mail not sent (${errorWords(err)})`,
        );
      }
    }
  } catch (err) {
    console.error(`[license-permission] ${datasetId}: mail step failed (${errorWords(err)})`);
  }
  return { administrators: "not_ready", depositor };
}
