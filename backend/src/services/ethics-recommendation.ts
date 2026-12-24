/**
 * The ethics statement as a recommendation, at approval (the owner's ruling of 2026-11-28, ADR 0139
 * as amended that day).
 *
 * An ethics statement that exists but is incomplete (`ethics_statement_inadequate`) no longer fails
 * a review. When a request whose review in force carries it is approved, the approval's
 * `notify_user` step calls {@link recommendEthicsAtApproval}, which mails the dataset's owner and
 * opens one issue, "Complete the ethics statement", on the dataset's repository. At approval, not
 * when the review reports, so a request reviewed again and again mails nobody until it is decided.
 *
 * - **Once per dataset.** The claim is the insert of the dataset's `ethics_recommendations` row
 *   (migration 0166); a second approval, or two at once, finds it and does nothing. When neither the
 *   mail nor the issue went out, the row is deleted again so the next approval tries again; a
 *   claim that recorded nothing at all (its run stopped in between) is taken over once it is stale
 *   ({@link ETHICS_CLAIM_SQL}), and the issue is looked up by its label and title before one is
 *   opened, so the retry opens no second issue.
 * - **Never in the way.** Every failure is logged and recorded, and nothing here throws: the
 *   dataset is already published when this runs.
 * - **The review in force decides**, read through the same derivation the approval gate reads
 *   (`derivePublicationReview`), so a recommendation on a superseded review sends nothing.
 */

import {
  ETHICS_ISSUE_LABEL,
  ETHICS_ISSUE_TITLE,
  ethicsIssueBody,
} from "../../../shared/ethics-recommendation.js";
import { recommendationsOf } from "../../../shared/publication-review.js";
import { auditLogStatement } from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import { DevEmailFenceError, resolveEmailConfig, sendEthicsRecommendationEmail } from "./email.js";
import { createIssue, listOpenIssuesByLabel } from "./github/issues.js";
import { ORG_NAME } from "./github/shared.js";
import { errorWords } from "./publication-review-log.js";
import { derivePublicationReview, readReviewContext, reportOf } from "./publication-review-view.js";

/** The audit action of a recommendation that was sent (or tried). */
export const ETHICS_RECOMMENDATION_AUDIT_ACTION = "ethics_recommendation";

export interface EthicsRecommendationArgs {
  requestId: number;
  datasetId: string;
  /** The repository's name in {@link ORG_NAME}. */
  repoName: string;
  /** A token that may open an issue on the repository. */
  pat: string;
  /** Where the mail goes; nothing else of the owner is sent. */
  owner: { email: string };
  /** The approver, for the audit row. */
  approverId: number;
}

/** Transport only, so a test can point the issue at a stand-in; the rule runs for real. */
export interface EthicsRecommendationDeps {
  createIssue?: typeof createIssue;
  listOpenIssues?: typeof listOpenIssuesByLabel;
}

/** How old a claim with nothing recorded must be before another approval takes it over. */
export const ETHICS_CLAIM_STALE_MINUTES = 15;

/**
 * The claim: the dataset's row is inserted, or, when a claim recorded nothing (no mail state and no
 * issue: the run that made it stopped between the claim and the record) and is older than
 * {@link ETHICS_CLAIM_STALE_MINUTES}, taken over. A run still sending holds a fresh claim, so two
 * approvals at once still send once. `changes` is 1 exactly when this call holds the claim.
 */
export const ETHICS_CLAIM_SQL = `INSERT INTO ethics_recommendations (dataset_id, request_id) VALUES (?, ?)
  ON CONFLICT (dataset_id) DO UPDATE SET claimed_at = datetime('now'), request_id = excluded.request_id
  WHERE ethics_recommendations.mail_state IS NULL AND ethics_recommendations.issue_url IS NULL
    AND ethics_recommendations.claimed_at < datetime('now', '-${ETHICS_CLAIM_STALE_MINUTES} minutes')`;

export type EthicsRecommendationOutcome =
  /** The review in force carries no recommendation, or none could be read. */
  | { kind: "none" }
  /** The dataset was told before. */
  | { kind: "already" }
  | {
      kind: "sent";
      mail: "sent" | "failed" | "fenced";
      /** The issue's URL, or null when it could not be opened. */
      issueUrl: string | null;
    };

async function recommendationOf(env: Bindings, requestId: number): Promise<boolean> {
  const ctx = await readReviewContext(env, requestId);
  if (ctx === null) return false;
  const derived = await derivePublicationReview({
    env,
    nowMs: Date.now(),
    request: ctx.request,
    dataset: ctx.dataset,
  });
  const report = reportOf(derived.rowView);
  return report !== null && recommendationsOf(report.findings).length > 0;
}

/**
 * Mail the owner and open the issue when the review in force recommends completing the ethics
 * statement and the dataset was not told before. Never throws.
 */
export async function recommendEthicsAtApproval(
  env: Bindings,
  args: EthicsRecommendationArgs,
  deps: EthicsRecommendationDeps = {},
): Promise<EthicsRecommendationOutcome> {
  const create = deps.createIssue ?? createIssue;
  const list = deps.listOpenIssues ?? listOpenIssuesByLabel;
  const db = env.DB;
  const tag = `[ethics-recommendation] ${args.datasetId}`;
  try {
    if (!(await recommendationOf(env, args.requestId))) return { kind: "none" };
  } catch (err) {
    console.error(`${tag}: the review in force could not be read (${errorWords(err)})`);
    return { kind: "none" };
  }

  let claimed = false;
  try {
    const r = await db.prepare(ETHICS_CLAIM_SQL).bind(args.datasetId, args.requestId).run();
    claimed = (r.meta?.changes ?? 0) === 1;
  } catch (err) {
    console.error(`${tag}: the recommendation could not be claimed (${errorWords(err)})`);
    return { kind: "none" };
  }
  if (!claimed) return { kind: "already" };

  let mail: "sent" | "failed" | "fenced" = "failed";
  try {
    const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
    await sendEthicsRecommendationEmail(
      args.owner.email,
      args.datasetId,
      fromEmail,
      replyTo,
      isDev,
      env,
    );
    mail = "sent";
  } catch (err) {
    mail = err instanceof DevEmailFenceError ? "fenced" : "failed";
    console.error(`${tag}: mail not sent (${errorWords(err)})`);
  }

  let issueUrl: string | null = null;
  try {
    // Idempotent: an open issue of this title under the label (one a claim retried after a crash
    // may already have opened) is the issue, and none is opened beside it.
    const repo = `${ORG_NAME}/${args.repoName}`;
    const open = await list(repo, ETHICS_ISSUE_LABEL, args.pat);
    const existing = open.find((i) => i.title === ETHICS_ISSUE_TITLE);
    const issue =
      existing ??
      (await create(
        repo,
        ETHICS_ISSUE_TITLE,
        ethicsIssueBody(args.datasetId),
        [ETHICS_ISSUE_LABEL],
        args.pat,
      ));
    issueUrl = typeof issue.html_url === "string" ? issue.html_url : null;
  } catch (err) {
    console.error(`${tag}: issue not opened (${errorWords(err)})`);
  }

  try {
    if (mail !== "sent" && issueUrl === null) {
      // Nothing reached the depositor: give the claim back, so the next approval tries again.
      await db
        .prepare("DELETE FROM ethics_recommendations WHERE dataset_id = ?")
        .bind(args.datasetId)
        .run();
    } else {
      await db
        .prepare(
          "UPDATE ethics_recommendations SET mail_state = ?, issue_url = ? WHERE dataset_id = ?",
        )
        .bind(mail, issueUrl, args.datasetId)
        .run();
    }
    await auditLogStatement(db, {
      userId: args.approverId,
      action: ETHICS_RECOMMENDATION_AUDIT_ACTION,
      resourceType: "dataset",
      resourceId: args.datasetId,
      details: JSON.stringify({ request_id: args.requestId, mail, issue_url: issueUrl }),
    }).run();
  } catch (err) {
    console.error(`${tag}: the outcome could not be recorded (${errorWords(err)})`);
  }
  return { kind: "sent", mail, issueUrl };
}
