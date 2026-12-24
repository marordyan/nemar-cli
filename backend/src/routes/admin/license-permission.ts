/**
 * Admin route: record license permission evidence against a publication request (epic #2182, card
 * B6; ADR 0139 decision 7 and its amendment of 2026-11-25).
 *
 *   POST /admin/publish/:id/license-permission
 *   { "ticket_id": <n>, "evidence": "<summary>", "request_id"?: <n>, "apply"?: true }
 *
 * The depositor sent evidence from the original authors (or, for `redistribution_prohibited`, from
 * the source repository) to support@nemar.org, where it became a support ticket (ADR 0112). The
 * administrator records it here, against the dataset's active request when it has one, and
 * otherwise against the dataset itself (the send-first flow, ADR 0139 decision 7, amendment of
 * 2026-11-28: evidence arrives BEFORE the request):
 *
 *  - With no open request, the dataset's lineage is computed now, over the inputs its next review
 *    will be served (`currentDatasetLineage`), and its basis is what the permission names. It must
 *    need action (`no_evidence_needed` otherwise), be computable (`lineage_unavailable`), and not
 *    rest on the dataset's own files. The row's `request_id` is the dataset's latest request id, or
 *    0 when it has none, so it covers the next request (whose id is larger) and never reaches back.
 *    `request_id` and `review_id` answer null; the depositor told is the dataset's owner, and no
 *    administrators' mail is due.
 *
 * Against an open request:
 *
 *  - The request's review in force must report a lineage that needs action, and must have stored
 *    the lineage it was served (its basis, migration 0154), whose outcome is the report's.
 *  - The ticket must exist and be visible to the administrator (ADR 0112's one predicate; a
 *    ticket they may not see is "not found").
 *  - Without `apply` it is a dry run: it answers what would be recorded (the request, the outcome,
 *    the target license and the sources) and the ticket's subject and sender, with a warning when
 *    the sender is not the depositor, and writes nothing. The audit row records the same two.
 *  - One permission per request, outcome and target license (a unique index): of two applies at
 *    once, one writes and mails, and the other answers `already_covered`.
 *  - With `apply`, the permission and its audit row (`license_permission_recorded`) are written in
 *    one batch. The permission names exactly the sources behind the review's outcome. Then the
 *    verdict is derived again: a `pass` with a clear screen mails the administrators the existing
 *    "Ready to approve" mail, and the depositor is always told the evidence was recorded
 *    (`afterPermissionRecorded`, both through the mail fences; the answer's `mail` says what went).
 *
 * The evidence (1 to 1,000 characters, the administrator's own summary of what was received) is
 * stored and never echoed: not in the answer, not in the audit row, not in a log, and never sent to
 * a model. A refusal answers `{ error: <sentence>, code: <word> }`:
 *   400 invalid_dataset_id
 *   404 no_active_request (an active request whose review context is gone), dataset_not_found,
 *       ticket_not_found
 *   409 request_mismatch, no_lineage_reason, basis_unrecorded, basis_mismatch,
 *       dataset_files_unreadable, already_covered, no_evidence_needed
 *   502 lineage_unavailable (no open request, and the lineage could not be computed now)
 */

import { z } from "zod";
import { INVALID_DATASET_ID_MESSAGE } from "../../../../shared/contract/publication.js";
import {
  DATASET_OWN_FILE_IDS,
  LICENSE_PERMISSION_AUDIT_ACTION,
  LICENSE_PERMISSION_DRY_RUN,
  LICENSE_PERMISSION_EVIDENCE_MAX,
  LICENSE_PERMISSION_RECORDED,
  LICENSE_PERMISSION_RECORDED_FOR_DATASET,
  LICENSE_PERMISSION_RECORDED_FOR_OPEN_REQUEST,
  LICENSE_PERMISSION_REFUSAL_TEXT,
  type LicensePermissionRefusal,
  type PermissionBasis,
  TICKET_SENDER_WARNING,
  coverageSourcesOf,
  isActionRequiredOutcome,
  licensePermissionRecordedLine,
  licensePermissionRequest,
  parsePermissionBasis,
  permissionBasisOf,
} from "../../../../shared/license-permission.js";
import { AUDIT_IF_PREVIOUS_CHANGED_SQL, auditLogParams } from "../../db/audit-log";
import { zValidator } from "../../middleware/validator";
import { ACTIVE_REQUEST_TAIL_SQL } from "../../services/approval-dispatch";
import { isValidDatasetId } from "../../services/datasetId";
import { currentDatasetLineage } from "../../services/license-evidence";
import {
  afterPermissionRecorded,
  afterPermissionRecordedForDataset,
} from "../../services/license-notice";
import { coveringPermission } from "../../services/license-permission";
import { loadVisibleTicket } from "../../services/mail-admin";
import {
  derivePublicationReview,
  readReviewContext,
  reportOf,
} from "../../services/publication-review-view";
import { plainLine } from "../../services/ticket-notify";
import type { AdminRouter } from "./shared";

const bodySchema = z
  .object({
    ticket_id: z.number().int().positive(),
    evidence: z.string().trim().min(1).max(LICENSE_PERMISSION_EVIDENCE_MAX),
    request_id: z.number().int().positive().optional(),
    apply: z.boolean().optional(),
  })
  .strict();

/** A ticket's text field on one line, as the mail code shows it (`plainLine`). */
function oneLine(text: string | null | undefined): string {
  return plainLine(text ?? "", 200);
}

const STATUS: Record<LicensePermissionRefusal, 404 | 409 | 502> = {
  no_active_request: 404,
  dataset_not_found: 404,
  lineage_unavailable: 502,
  no_evidence_needed: 409,
  request_mismatch: 409,
  no_lineage_reason: 409,
  basis_unrecorded: 409,
  basis_mismatch: 409,
  dataset_files_unreadable: 409,
  ticket_not_found: 404,
  already_covered: 409,
};

export function registerLicensePermissionRoutes(admin: AdminRouter): void {
  admin.post("/publish/:id/license-permission", zValidator("json", bodySchema), async (c) => {
    const datasetId = c.req.param("id");
    if (!isValidDatasetId(datasetId)) {
      return c.json({ error: "invalid_dataset_id", message: INVALID_DATASET_ID_MESSAGE }, 400);
    }
    const body = c.req.valid("json");
    const admin = c.get("user");
    const db = c.env.DB;
    const refuse = (code: LicensePermissionRefusal, extra: Record<string, unknown> = {}) =>
      c.json(
        {
          error: LICENSE_PERMISSION_REFUSAL_TEXT[code].replaceAll("<dataset>", datasetId),
          code,
          ...extra,
        },
        STATUS[code],
      );

    /** The ticket checks both paths make, and what the dry run shows of it. */
    const ticketView = async (depositorEmail: string | null) => {
      const ticket = await loadVisibleTicket(
        db,
        { id: admin.id, role: admin.role },
        body.ticket_id,
      );
      if (!ticket) return null;
      // Trust the administrator, visibly: the ticket's subject and sender are shown and audited,
      // and a sender that is not the depositor is warned about (forwarded evidence is fine, but
      // the administrator confirms the ticket holds it).
      const sender = oneLine(ticket.requester_email);
      const isDepositor =
        depositorEmail != null && sender.toLowerCase() === depositorEmail.trim().toLowerCase();
      return {
        ticket_id: body.ticket_id,
        ticket_subject: oneLine(ticket.subject),
        ticket_sender: sender,
        ticket_sender_is_depositor: isDepositor,
        ticket_warning: isDepositor ? null : TICKET_SENDER_WARNING,
      };
    };

    /** Write the permission and its audit row in one batch; false when another apply won. */
    const write = async (
      requestId: number,
      outcome: string,
      basis: PermissionBasis,
      auditDetails: Record<string, unknown>,
    ): Promise<{ written: false } | { written: true; permissionId: number }> => {
      const [userId, action, resourceType, resourceId, details] = auditLogParams({
        userId: admin.id,
        action: LICENSE_PERMISSION_AUDIT_ACTION,
        resourceType: "dataset",
        resourceId: datasetId,
        // Ids, closed words and the ticket; never the evidence.
        details: JSON.stringify(auditDetails),
      });
      const results = await db.batch([
        db
          .prepare(
            `INSERT INTO license_permissions
               (dataset_id, request_id, outcome, target_license, source_ids, ticket_id, evidence,
                recorded_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT DO NOTHING`,
          )
          .bind(
            datasetId,
            requestId,
            outcome,
            basis.target_license,
            JSON.stringify(coverageSourcesOf(basis).map((s) => s.id)),
            body.ticket_id,
            body.evidence,
            admin.id,
          ),
        db
          .prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL)
          .bind(userId, action, resourceType, resourceId, details),
      ]);
      // Another administrator's apply landed first: one row, one audit row (the audit insert
      // needs `changes()`), and only that apply sends the mails.
      if ((results[0]?.meta?.changes ?? 0) !== 1) return { written: false };
      return { written: true, permissionId: Number(results[0]?.meta?.last_row_id) };
    };

    /** No open request: record against the dataset, with its basis computed now. */
    const recordForDataset = async (openRequestId: number | null = null) => {
      const dataset = await db
        .prepare(
          `SELECT u.email FROM datasets d LEFT JOIN users u ON u.id = d.owner_user_id
            WHERE d.dataset_id = ?`,
        )
        .bind(datasetId)
        .first<{ email: string | null }>();
      if (!dataset) return refuse("dataset_not_found");
      const lineage = await currentDatasetLineage(c.env, datasetId);
      if (lineage.kind !== "ok") return refuse("lineage_unavailable");
      const basis = permissionBasisOf(lineage.result);
      const outcome = basis.outcome;
      if (!isActionRequiredOutcome(outcome)) return refuse("no_evidence_needed");
      if (
        basis.sources.length === 0 ||
        basis.sources.some((s) => DATASET_OWN_FILE_IDS.includes(s.id))
      ) {
        return refuse("dataset_files_unreadable");
      }
      const covering = await coveringPermission(db, datasetId, Number.MAX_SAFE_INTEGER, basis);
      if (covering !== null) {
        return refuse("already_covered", { line: licensePermissionRecordedLine(covering) });
      }
      const t = await ticketView(dataset.email);
      if (t === null) return refuse("ticket_not_found");
      const latest = await db
        .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM publication_requests WHERE dataset_id = ?")
        .bind(datasetId)
        .first<{ id: number }>();
      const againstRequestId = Number(latest?.id ?? 0);
      const preview = {
        dataset_id: datasetId,
        against: "dataset" as const,
        request_id: null,
        review_id: null,
        outcome,
        target_license: basis.target_license,
        // What the permission names: the sources behind the outcome, less an unresolved co-source.
        sources: coverageSourcesOf(basis),
        open_request_id: openRequestId,
        ...t,
        request_line: licensePermissionRequest(datasetId, outcome, basis),
      };
      if (body.apply !== true) {
        return c.json({ applied: false, message: LICENSE_PERMISSION_DRY_RUN, ...preview });
      }
      const written = await write(againstRequestId, outcome, basis, {
        request_id: null,
        latest_request_id: againstRequestId === 0 ? null : againstRequestId,
        review_id: null,
        outcome,
        target_license: basis.target_license,
        source_ids: coverageSourcesOf(basis).map((s) => s.id),
        open_request_id: openRequestId,
        ticket_id: body.ticket_id,
        ticket_sender: t.ticket_sender,
        ticket_subject: t.ticket_subject,
      });
      if (!written.written) return refuse("already_covered");
      const recorded = await coveringPermission(db, datasetId, Number.MAX_SAFE_INTEGER, basis);
      // An open request continues (its review is covered); with none, the owner requests again.
      const mail =
        openRequestId === null
          ? await afterPermissionRecordedForDataset(c.env, datasetId)
          : await afterPermissionRecorded(c.env, openRequestId);
      return c.json({
        applied: true,
        message:
          openRequestId === null
            ? LICENSE_PERMISSION_RECORDED_FOR_DATASET
            : LICENSE_PERMISSION_RECORDED_FOR_OPEN_REQUEST,
        permission_id: written.permissionId,
        line: recorded === null ? null : licensePermissionRecordedLine(recorded),
        mail,
        ...preview,
      });
    };

    const active = await db
      .prepare(`SELECT id ${ACTIVE_REQUEST_TAIL_SQL}`)
      .bind(datasetId)
      .first<{ id: number }>();
    if (!active) {
      // A request named where none is open is not the dataset's active request.
      if (body.request_id !== undefined) return refuse("request_mismatch");
      return recordForDataset();
    }
    if (body.request_id !== undefined && body.request_id !== active.id) {
      return refuse("request_mismatch");
    }
    const ctx = await readReviewContext(c.env, active.id);
    if (!ctx) return refuse("no_active_request");
    const d = await derivePublicationReview({ env: c.env, nowMs: Date.now(), ...ctx });

    const report = reportOf(d.rowView);
    // An open request with no reviewed lineage yet (blocked, or waiting for its first review) is
    // recorded against the dataset with the basis computed now, as with none open, so the
    // send-first flow never dead-ends on it (review of #2523); its review is then covered.
    if (d.row === null || report === null || report.evidence.lineage == null) {
      return recordForDataset(active.id);
    }
    const outcome = report.evidence.lineage.outcome ?? null;
    if (!isActionRequiredOutcome(outcome)) return refuse("no_lineage_reason");
    if (d.permission !== null) {
      return refuse("already_covered", { line: licensePermissionRecordedLine(d.permission) });
    }
    const basis = parsePermissionBasis(d.row.lineageBasis);
    if (basis === null) return refuse("basis_unrecorded");
    if (basis.outcome !== outcome) return refuse("basis_mismatch");
    if (
      basis.sources.length === 0 ||
      basis.sources.some((s) => DATASET_OWN_FILE_IDS.includes(s.id))
    ) {
      return refuse("dataset_files_unreadable");
    }

    const depositor = await db
      .prepare(
        `SELECT u.email FROM publication_requests pr JOIN users u ON u.id = pr.requested_by
          WHERE pr.id = ?`,
      )
      .bind(active.id)
      .first<{ email: string | null }>();
    const t = await ticketView(depositor?.email ?? null);
    if (t === null) return refuse("ticket_not_found");

    const sourceIds = coverageSourcesOf(basis).map((s) => s.id);
    const preview = {
      dataset_id: datasetId,
      against: "request" as const,
      request_id: active.id,
      review_id: d.row.id,
      outcome,
      target_license: basis.target_license,
      sources: coverageSourcesOf(basis),
      ...t,
      // What the depositor was asked for, so the administrator checks the evidence against it.
      request_line: licensePermissionRequest(datasetId, outcome, basis),
    };
    if (body.apply !== true) {
      return c.json({ applied: false, message: LICENSE_PERMISSION_DRY_RUN, ...preview });
    }

    const written = await write(active.id, outcome, basis, {
      request_id: active.id,
      review_id: d.row.id,
      outcome,
      target_license: basis.target_license,
      source_ids: sourceIds,
      ticket_id: body.ticket_id,
      ticket_sender: t.ticket_sender,
      ticket_subject: t.ticket_subject,
    });
    if (!written.written) return refuse("already_covered");
    const permissionId = written.permissionId;
    const recorded = await coveringPermission(db, datasetId, active.id, basis);
    // Close the loop: the verdict is derived again, the administrators get "Ready to approve" when
    // it is now a pass with a clear screen, and the depositor is told; both through the mail fences.
    const mail = await afterPermissionRecorded(c.env, active.id);
    return c.json({
      applied: true,
      message: LICENSE_PERMISSION_RECORDED,
      permission_id: permissionId,
      line: recorded === null ? null : licensePermissionRecordedLine(recorded),
      mail,
      ...preview,
    });
  });
}
