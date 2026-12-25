/**
 * OpenNeuro import state callback: POST /import-state, called by the
 * onboard-openneuro.yml workflow (issue #754). Bearer-token authed.
 *
 * Moved verbatim from routes/webhooks.ts (#905, epic #902); the only
 * intentional changes are import paths and the register-function wrapper.
 */

import { KEY_SET_DIGEST_RE, keySetDigestWeb } from "../../../../shared/content-recovery-report.js";
import {
  type ScrubUncheckedRecording,
  validateScrubUnchecked,
} from "../../../../shared/import-scrub-unchecked.js";
import { applyEditWithAudit } from "../../db/audit-log.js";
import { timingSafeEqual } from "../../lib/constant-time.js";
import { isValidDatasetId } from "../../services/datasetId.js";
import {
  isCascadingFinalizeError,
  isGenericImportError,
  lastErrorAssignmentSql,
} from "../../services/import-error.js";
import { fileImportFailureIssueIfNeeded } from "../../services/import-failure-issue.js";
import { refusalQuarantineCheckStands } from "../../services/import-gap.js";
import {
  ATTEMPT_START_SET_SQL,
  IMPORT_STATUSES,
  type ImportStatus,
  OPENNEURO_UPSTREAM_MARKER,
  attemptStartedAfterFailureSql,
  runImportRecovery,
} from "../../services/import-recovery.js";
import { DATA_UNVERIFIED, partialDataCheckAllowed } from "../../services/import-release.js";
import { scheduleNeurobagelSync } from "../../services/neurobagel-hooks.js";
import { deferFromContext } from "../../services/public-gate.js";
import type { WebhookRouter } from "../webhooks/shared.js";

// ============================================================================
// Import state callback (issue #754)
// ============================================================================

export interface ImportStateBody {
  dataset_id: string;
  source: string;
  source_id: string;
  stage: string; // prepare | copy | finalize
  status: string; // one of IMPORT_STATUSES
  error_message?: string;
  workflow_run_url?: string;
  shards_total?: number;
  scrub_unchecked?: ScrubUncheckedRecording[];
  scrub_unchecked_total?: number;
  scrub_unchecked_keys?: number;
  scrub_unchecked_digest?: string;
  /**
   * Finalize's size-checked tree check (ADR 0156): the commit whose tree it read and how many
   * annexed keys it proved present in the bucket. Sent together or not at all. A Worker that
   * predates them ignores both, so the workflow and the CLI may ship before this Worker does.
   */
  data_verified_commit?: string;
  data_verified_keys?: number;
  /**
   * The availability the check found (ADR 0164): how many annexed keys the tree names that the
   * bucket cannot back, and the digest of their set. Sent together, only with the check, and only
   * when keys are missing; the route records them only for an OpenNeuro mirror whose recorded
   * content-recovery report covers exactly that set, and refuses the post otherwise.
   */
  data_keys_missing?: number;
  data_missing_digest?: string;
  /** Digest of the whole tree's annexed key set the check read: a report covers one tree. */
  data_tree_digest?: string;
}

/**
 * The audit action of the one transition this callback makes out of a quarantine (ADR 0164): a
 * mirror quarantined because OpenNeuro refused its objects, left `complete` by a finalize whose
 * data check stands.
 */
export const REFUSAL_QUARANTINE_LIFTED_AUDIT_ACTION = "import_refusal_quarantine_lifted";

/** A full commit id, lower-case hex, as git and GitHub name it. */
const COMMIT_RE = /^[0-9a-f]{40}$/;

/** Validate the onboard-openneuro.yml import-state callback body. */
export function validateImportStateBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return "Body must be a JSON object";
  const b = body as Record<string, unknown>;
  if (typeof b.dataset_id !== "string" || !b.dataset_id) {
    return "dataset_id must be a non-empty string";
  }
  if (typeof b.source !== "string" || !b.source) return "source must be a non-empty string";
  if (typeof b.source_id !== "string" || !b.source_id)
    return "source_id must be a non-empty string";
  if (typeof b.stage !== "string" || !b.stage) return "stage must be a non-empty string";
  if (typeof b.status !== "string" || !IMPORT_STATUSES.includes(b.status as ImportStatus)) {
    return `status must be one of: ${IMPORT_STATUSES.join(", ")}`;
  }
  if (b.error_message !== undefined && typeof b.error_message !== "string") {
    return "error_message must be a string";
  }
  if (b.workflow_run_url !== undefined && typeof b.workflow_run_url !== "string") {
    return "workflow_run_url must be a string";
  }
  if (
    b.shards_total !== undefined &&
    (typeof b.shards_total !== "number" || !Number.isInteger(b.shards_total))
  ) {
    return "shards_total must be an integer";
  }
  const hasCommit = b.data_verified_commit !== undefined;
  const hasKeys = b.data_verified_keys !== undefined;
  if (hasCommit !== hasKeys) {
    return "data_verified_commit and data_verified_keys are sent together";
  }
  if (
    hasCommit &&
    (typeof b.data_verified_commit !== "string" || !COMMIT_RE.test(b.data_verified_commit))
  ) {
    return "data_verified_commit must be a full commit id (40 lower-case hex digits)";
  }
  if (
    hasKeys &&
    (typeof b.data_verified_keys !== "number" ||
      !Number.isSafeInteger(b.data_verified_keys) ||
      b.data_verified_keys < 0)
  ) {
    return "data_verified_keys must be a non-negative integer";
  }
  const hasMissing = b.data_keys_missing !== undefined;
  const hasDigest = b.data_missing_digest !== undefined;
  const hasTree = b.data_tree_digest !== undefined;
  if (hasMissing !== hasDigest || hasMissing !== hasTree) {
    return "data_keys_missing, data_missing_digest and data_tree_digest are sent together";
  }
  if (hasMissing && !hasCommit) {
    return "data_keys_missing is sent only with the data check (data_verified_commit)";
  }
  if (
    hasMissing &&
    (typeof b.data_keys_missing !== "number" ||
      !Number.isSafeInteger(b.data_keys_missing) ||
      b.data_keys_missing < 1)
  ) {
    return "data_keys_missing must be a positive integer (leave it out when nothing is missing)";
  }
  if (
    hasDigest &&
    (typeof b.data_missing_digest !== "string" || !KEY_SET_DIGEST_RE.test(b.data_missing_digest))
  ) {
    return "data_missing_digest must be a SHA-256 in lower-case hex";
  }
  if (
    hasTree &&
    (typeof b.data_tree_digest !== "string" || !KEY_SET_DIGEST_RE.test(b.data_tree_digest))
  ) {
    return "data_tree_digest must be a SHA-256 in lower-case hex";
  }
  return validateScrubUnchecked(b);
}

export function registerImportStateRoutes(webhooks: WebhookRouter): void {
  /**
   * Import-state callback from onboard-openneuro.yml (#754). Bearer-authed with
   * NEMAR_WEBHOOK_TOKEN. Upserts the single import_jobs row per dataset_id. A
   * `preparing` POST unconditionally (re)seeds the row so a re-import after
   * rollback self-heals; every other transition is monotonic and never regresses
   * past a terminal state. On a landed terminal `failed`, the rollback-or-
   * quarantine decision runs in the background (waitUntil) so the callback
   * returns promptly.
   */
  webhooks.post("/import-state", async (c) => {
    const token = c.req.header("X-Webhook-Token");
    // Same secret-untangle as /llm-enrich: prefer NEMAR_WEBHOOK_TOKEN, fall back
    // to the historically-shared GITHUB_WEBHOOK_SECRET.
    const expectedToken = c.env.NEMAR_WEBHOOK_TOKEN ?? c.env.GITHUB_WEBHOOK_SECRET;
    if (!expectedToken) {
      console.error(
        "[import-state] no webhook secret configured (NEMAR_WEBHOOK_TOKEN/GITHUB_WEBHOOK_SECRET both unset)",
      );
      return c.json({ error: "Invalid webhook token" }, 401);
    }
    if (!token || !timingSafeEqual(token, expectedToken)) {
      return c.json({ error: "Invalid webhook token" }, 401);
    }

    let body: ImportStateBody;
    try {
      body = (await c.req.json()) as ImportStateBody;
    } catch {
      return c.json({ error: "Invalid JSON in request body" }, 400);
    }

    const validationError = validateImportStateBody(body);
    if (validationError) return c.json({ error: validationError }, 400);
    if (!isValidDatasetId(body.dataset_id)) {
      return c.json({ error: `Invalid dataset_id: ${body.dataset_id}` }, 400);
    }

    if (body.scrub_unchecked !== undefined && body.scrub_unchecked_total !== undefined) {
      // The attestation belongs to the running prepare attempt. An ordinary preparing callback
      // starts an attempt, which would reset this record and the job's other fields.
      try {
        const keys = body.scrub_unchecked.map(({ key }) => key);
        if (
          body.scrub_unchecked_keys !== undefined &&
          keys.length === body.scrub_unchecked_total &&
          keys.every((key) => key !== null) &&
          (body.scrub_unchecked_keys !== new Set(keys).size ||
            body.scrub_unchecked_digest !== (await keySetDigestWeb(keys)))
        ) {
          return c.json({ error: "scrub_unchecked_digest does not match the listed keys" }, 400);
        }
        const result = await c.env.DB.prepare(
          `UPDATE import_jobs SET scrub_unchecked = ?, scrub_unchecked_total = ?,
                                  scrub_unchecked_keys = ?, scrub_unchecked_digest = ?
           WHERE dataset_id = ? AND source = 'openneuro' AND attempt_started_at IS NOT NULL
             AND (status = 'preparing' OR (status IN ('failed', 'incomplete')
               AND (completed_at IS NULL OR attempt_started_at > completed_at)))`,
        )
          .bind(
            JSON.stringify(body.scrub_unchecked),
            body.scrub_unchecked_total,
            body.scrub_unchecked_keys ?? null,
            body.scrub_unchecked_digest ?? null,
            body.dataset_id,
          )
          .run();
        if (result.meta.changes === 0) {
          return c.json({ error: "No running OpenNeuro import attempt for this dataset" }, 409);
        }
        return c.json({ scrub_unchecked_recorded: true });
      } catch {
        return c.json({ error: "Could not record the scrub attestation" }, 500);
      }
    }

    const status = body.status as ImportStatus;
    const stage = body.stage;

    // A check that found keys missing (ADR 0164) is decided BEFORE anything is written: it stands
    // only for an OpenNeuro mirror whose recorded content-recovery report covers exactly those
    // keys. Refused otherwise, and nothing of the post is recorded, so a gap the source was never
    // asked about cannot become a recorded check that the approval or the release then trusts.
    if (
      status !== "preparing" &&
      body.data_keys_missing !== undefined &&
      body.data_missing_digest !== undefined &&
      body.data_tree_digest !== undefined &&
      body.data_verified_keys !== undefined
    ) {
      let allowed: boolean;
      try {
        allowed =
          body.source === "openneuro" &&
          (await partialDataCheckAllowed(
            c.env.DB,
            body.dataset_id,
            { count: body.data_keys_missing, digest: body.data_missing_digest },
            {
              count: body.data_verified_keys + body.data_keys_missing,
              digest: body.data_tree_digest,
            },
          ));
      } catch (err) {
        console.error(`[import-state] recovery-report read failed for ${body.dataset_id}:`, err);
        return c.json({ error: "Failed to record import state" }, 500);
      }
      if (!allowed) {
        return c.json(
          {
            error: `The data check of ${body.dataset_id} names ${body.data_keys_missing} missing key(s) that no content-recovery report on record covers. Only an OpenNeuro mirror may register with missing keys, and only the keys an applied recovery run of the same tree reported unrecoverable (ADR 0164): run nemar admin rework annex content-recovery ${body.dataset_id} --apply, then finalize again.`,
            code: DATA_UNVERIFIED,
          },
          409,
        );
      }
    }
    // `complete` is accepted over `quarantined` in exactly one case (ADR 0164, #2897): the dataset
    // is an OpenNeuro mirror, the quarantine is the upstream refusal (the job's error carries the
    // upstream marker, which is what `classifyRecovery` reads to quarantine it as
    // `upstream_inaccessible`), and finalize's data check of this attempt stands: it found nothing
    // missing, or the recovery report covers its gap (`refusalQuarantineCheckStands`). The check is
    // the one this post carries, or else the one the job recorded: finalize posts its check as
    // `finalizing`, which is recorded over a quarantine, and the workflow's `complete` post that
    // follows carries none. Without this the job can never complete: nothing else writes over a
    // quarantine, the release answers `job-not-complete`, and the retry engine re-dispatches a
    // copy only OpenNeuro can change. The mirror and the check are decided here; the cause is
    // decided by the UPDATE's own WHERE, in the statement that writes the status.
    let liftsRefusalQuarantine = false;
    if (status === "complete") {
      try {
        const before = await c.env.DB.prepare("SELECT status FROM import_jobs WHERE dataset_id = ?")
          .bind(body.dataset_id)
          .first<{ status: string }>();
        if (before?.status === "quarantined") {
          const carried =
            body.data_verified_commit !== undefined && body.data_verified_keys !== undefined
              ? {
                  gap:
                    body.data_keys_missing !== undefined
                      ? {
                          missing: {
                            count: body.data_keys_missing,
                            digest: body.data_missing_digest ?? "",
                          },
                          tree: {
                            count: body.data_verified_keys + body.data_keys_missing,
                            digest: body.data_tree_digest ?? "",
                          },
                        }
                      : null,
                }
              : null;
          liftsRefusalQuarantine = await refusalQuarantineCheckStands(
            c.env.DB,
            body.dataset_id,
            carried,
          );
        }
      } catch (err) {
        console.error(`[import-state] quarantine read failed for ${body.dataset_id}:`, err);
        return c.json({ error: "Failed to record import state" }, 500);
      }
    }
    let liftedRefusalQuarantine = false;
    const runUrl = body.workflow_run_url ?? null;
    const shardsTotal = body.shards_total ?? null;
    const errorMsg = body.error_message ?? null;
    const incomingIsGeneric = isGenericImportError(errorMsg);
    // Finalize's missing-objects line yields to a stored specific error only of the CURRENT
    // attempt (ADR 0158, amendment of 2026-12-05); a plain generic message keeps ADR 0051's rule.
    const incomingIsCascade = !incomingIsGeneric && isCascadingFinalizeError(stage, errorMsg);

    try {
      if (status === "preparing") {
        // A fresh import attempt: unconditionally (re)seed the row, clearing any
        // prior terminal state so a re-import after rollback/quarantine heals.
        // The attempt is stamped (ADR 0156): recovery reads it to tell this attempt's
        // publication request from an older one, and the approval's data gate applies to
        // the jobs that carry it. The previous attempt's data check is cleared with it: it
        // proved another run's copy.
        await c.env.DB.prepare(
          `INSERT INTO import_jobs
             (dataset_id, source, source_id, stage, status, shards_total, workflow_run_url,
              last_error, completed_at, created_at, updated_at, attempt_started_at)
           VALUES (?, ?, ?, ?, 'preparing', ?, ?, NULL, NULL, datetime('now'), datetime('now'),
                   datetime('now'))
           ON CONFLICT(dataset_id) DO UPDATE SET
             source = excluded.source, source_id = excluded.source_id,
             stage = excluded.stage, status = 'preparing',
             shards_total = COALESCE(excluded.shards_total, import_jobs.shards_total),
             workflow_run_url = COALESCE(excluded.workflow_run_url, import_jobs.workflow_run_url),
             last_error = NULL, completed_at = NULL, updated_at = datetime('now'),
             ${ATTEMPT_START_SET_SQL}`,
        )
          .bind(body.dataset_id, body.source, body.source_id, stage, shardsTotal, runUrl)
          .run();
      } else {
        // Monotonic: `failed` may upgrade an in-flight row; complete/rolled_back/
        // quarantined are sticky (the WHERE refuses a regressing update), but for the one
        // lift of an upstream-refusal quarantine decided above. The 9th bind feeds the
        // completed_at CASE on a fresh insert; the 10th and 11th are the lift's.
        //
        // A row this callback CREATES is an attempt nothing stamped yet (the workflow never posts
        // `preparing`), so the insert stamps `attempt_started_at` (ADR 0156). Only the insert: an
        // existing row's attempt began where it was stamped, and a later stage does not restart it.
        const upsert = c.env.DB.prepare(
          `INSERT INTO import_jobs
             (dataset_id, source, source_id, stage, status, shards_total, workflow_run_url,
              last_error, completed_at, created_at, updated_at, attempt_started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?,
                   CASE WHEN ? IN ('complete','failed','quarantined','rolled_back')
                        THEN datetime('now') ELSE NULL END,
                   datetime('now'), datetime('now'), datetime('now'))
           ON CONFLICT(dataset_id) DO UPDATE SET
             stage = excluded.stage, status = excluded.status,
             shards_total = COALESCE(excluded.shards_total, import_jobs.shards_total),
             workflow_run_url = COALESCE(excluded.workflow_run_url, import_jobs.workflow_run_url),
             -- A specific error is never overwritten by a generic one (ADR 0051).
             -- Originally this protected only the OpenNeuro-inaccessible marker
             -- (#808); the rule is broader. The doomed copy/finalize legs that still
             -- run under \`if: !cancelled()\`, and the report job that runs after all
             -- of them, can only post the stage roll-up (or the finalizing POST's
             -- NULL) -- so without this the least informative message would always
             -- be the one that survives. classifyRecovery reads last_error, so
             -- keeping the specific message also keeps an upstream failure
             -- classified \`upstream_inaccessible\` regardless of POST ordering vs
             -- the async waitUntil recovery. A fresh attempt clears it via the
             -- 'preparing' branch above; a retry dispatch posts no 'preparing', so
             -- finalize's cascading line is held back only by an error of the
             -- attempt that is running (its failure is not older than its stamp).
             last_error = ${lastErrorAssignmentSql(
               incomingIsGeneric || incomingIsCascade,
               "import_jobs.last_error",
               "excluded.last_error",
               incomingIsCascade
                 ? `NOT ${attemptStartedAfterFailureSql("import_jobs.")}`
                 : undefined,
             )},
             completed_at = CASE WHEN excluded.status IN ('complete','failed','quarantined','rolled_back')
                                 THEN datetime('now') ELSE import_jobs.completed_at END,
             updated_at = datetime('now')
           WHERE import_jobs.status NOT IN ('complete','rolled_back','quarantined')
              OR (? = 1 AND import_jobs.status = 'quarantined'
                  AND instr(COALESCE(import_jobs.last_error, ''), ?) > 0)`,
        ).bind(
          body.dataset_id,
          body.source,
          body.source_id,
          stage,
          status,
          shardsTotal,
          runUrl,
          errorMsg,
          status,
          liftsRefusalQuarantine ? 1 : 0,
          OPENNEURO_UPSTREAM_MARKER,
        );
        if (liftsRefusalQuarantine) {
          // The lift and its audit row are one batch: the row is written only if the upsert
          // changed the job, by the system, where recovery records its own transitions.
          liftedRefusalQuarantine = await applyEditWithAudit(c.env.DB, upsert, {
            userId: null,
            action: REFUSAL_QUARANTINE_LIFTED_AUDIT_ACTION,
            resourceId: body.dataset_id,
            details: JSON.stringify({
              from: "quarantined",
              to: "complete",
              cause: "upstream_inaccessible",
              data_verified_commit: body.data_verified_commit,
              data_verified_keys: body.data_verified_keys,
              data_keys_missing: body.data_keys_missing,
              workflow_run_url: runUrl,
            }),
          });
        } else {
          await upsert.run();
        }
      }
      // Finalize's tree check (ADR 0156), recorded whatever the status did: it is a fact about
      // the bucket at a commit, and the monotonic guard above may have refused a status that
      // regresses (a re-run of finalize on a job already complete). Only a rolled-back job,
      // whose data is gone, is not given one, and a `preparing` post, which starts an attempt
      // that has copied nothing yet, records none. The availability it found (ADR 0164) is written
      // with it, NULL for a check that found nothing missing, so a full check replaces an earlier
      // partial one.
      if (
        status !== "preparing" &&
        body.data_verified_commit !== undefined &&
        body.data_verified_keys !== undefined
      ) {
        await c.env.DB.prepare(
          `UPDATE import_jobs
              SET data_verified_at = datetime('now'), data_verified_commit = ?,
                  data_verified_keys = ?, data_keys_missing = ?, data_missing_digest = ?,
                  data_tree_digest = ?, updated_at = datetime('now')
            WHERE dataset_id = ? AND status != 'rolled_back'`,
        )
          .bind(
            body.data_verified_commit,
            body.data_verified_keys,
            body.data_keys_missing ?? null,
            body.data_missing_digest ?? null,
            body.data_tree_digest ?? null,
            body.dataset_id,
          )
          .run();
      }
    } catch (err) {
      console.error(`[import-state] upsert failed for ${body.dataset_id}:`, err);
      return c.json({ error: "Failed to record import state" }, 500);
    }

    if (liftedRefusalQuarantine) {
      console.log(
        `[import-state] ${body.dataset_id}: upstream-refusal quarantine lifted by a finalize whose data check stands`,
      );
    }

    // On a landed terminal failure, run the rollback-or-quarantine decision. Only
    // when the row is actually `failed` now (the monotonic guard may have refused
    // to regress a row that already reached complete).
    if (status === "failed") {
      const cur = await c.env.DB.prepare("SELECT status FROM import_jobs WHERE dataset_id = ?")
        .bind(body.dataset_id)
        .first<{ status: string }>();
      if (cur?.status === "failed") {
        // Recovery first, then the triage issue (epic #967 follow-up), in one task: a job recovery
        // leaves `complete` awaiting publication (ADR 0156) did not fail, and must not open a public
        // failure issue. fileImportFailureIssueIfNeeded re-checks its own gate (genuine failure /
        // prod / non-sandbox / non-exemplar) against the status it is given. Best-effort: never
        // fails the webhook, which onboard-openneuro.yml needs to succeed.
        c.executionCtx.waitUntil(
          (async () => {
            let landed: Awaited<ReturnType<typeof runImportRecovery>> | null = null;
            try {
              landed = await runImportRecovery(c.env.DB, c.env, body.dataset_id, {
                defer: deferFromContext(c),
              });
            } catch (err) {
              console.error(`[import-state] recovery failed for ${body.dataset_id}:`, err);
            }
            if (landed === "awaiting_publication") return;
            try {
              await fileImportFailureIssueIfNeeded(c.env.DB, c.env, {
                datasetId: body.dataset_id,
                sourceId: body.source_id,
                stage,
                errorMessage: errorMsg,
                workflowRunUrl: runUrl,
                resultingStatus: cur.status,
              });
            } catch (err) {
              console.error(`[import-state] issue-filing failed for ${body.dataset_id}:`, err);
            }
          })(),
        );
      }
    }

    // Neurobagel federation (epic #1586 phase 4, ADR 0084): an import that completed
    // is a dataset that may now be federated (OpenNeuro mirrors are included). A hook:
    // off unless the writer is enabled, run in `waitUntil`, never awaited, every
    // failure caught, so it cannot fail or delay this callback, which the import
    // workflow needs to succeed. A dataset not yet eligible (no published version yet)
    // is left to the version hook and the daily reconcile.
    if (status === "complete") {
      scheduleNeurobagelSync(
        c.env,
        (work) => c.executionCtx.waitUntil(work),
        body.dataset_id,
        "hook:import",
      );
    }

    console.log(
      `[import-state] dataset=${body.dataset_id} stage=${stage} status=${status}${errorMsg ? ` error=${errorMsg}` : ""}`,
    );
    return c.json({ ok: true, dataset_id: body.dataset_id, status });
  });
}
