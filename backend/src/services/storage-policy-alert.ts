/**
 * Admin alerts about the shared S3 bucket policy (#2497, ADR 0145).
 *
 * Eighteen conditions, each logged with a stable tag every time and mailed to
 * the admins at most once a day:
 *
 *  - `near_cap`: a policy write left it above 80% of AWS's 20,480-byte cap,
 *    escalated under its own stamp above 95%, so each level mails once a day;
 *  - `full`: a dataset creation was refused because one more carve-out would
 *    not fit;
 *  - `publication_full`: a publication approval was refused because making the
 *    dataset public would exceed the cap (#3187);
 *  - `direct_publication_full`: a publication without an approval (the administrator's
 *    direct publish, a withdrawn dataset put back) was refused because the policy has no
 *    room for it, or none to take it back (#3318);
 *  - `rollback_incomplete`: a creation whose carve-out failed could not be
 *    rolled back completely (keyed per dataset, so each leftover is mailed);
 *  - `derivatives_closed`: a write put the closed derivative entry in place
 *    of the exact ones, because they did not fit beside the dataset
 *    carve-outs (ADR 0145, amendment of 2026-12-10);
 *  - `derivatives_full`: a rewrite of the derivative carve-outs alone (after a
 *    license-tier change, or the administrator's) was refused because even
 *    the closed entry does not fit beside the dataset carve-outs;
 *  - `derivatives_rewrite_failed`: the rewrite after a license-tier change
 *    failed for another reason (S3, D1, a lost update), naming the first
 *    dataset of the day, one daily stamp;
 *  - `prepublish_exposed`: a credential or URL for unpublished data was refused
 *    because `prepublish/` was shown not to be private (ADR 0194). A proof that
 *    got no answer is not this;
 *  - `promotion_late_failed`: the look at a promoted dataset's staged storage, for a
 *    file that arrived after its promotion had listed it, failed (keyed per dataset);
 *  - `promotion_late_kept`: that look found a staged file whose public one has other bytes,
 *    or an older one that has none, and left both as they are (keyed per dataset). `promotion.ts` sends it once for the same files;
 *  - `staged_copy_kept`: the job that deletes a promoted dataset's staged copy left files whose public
 *    counterpart does not answer for them (keyed per dataset), sent once for the same files as well;
 *  - `staged_copy_moved_back`: that job found the staged place on a dataset's git-annex branch again, and
 *    recorded the public one (keyed per dataset);
 *  - `staged_copy_failed`: it could not go through a dataset's staged copy (keyed per dataset);
 *  - `old_storage_open`: private files of a dataset that moves, or moved, to `prepublish/` were at its public
 *    root without a policy entry, and whether the entry could be put back (keyed per dataset and outcome);
 *  - `entries_lost`: a write of the policy met another writer's, stopped, and left private datasets without
 *    their entries, and which could be put back; or it could not be read back, so that nobody knows whether it
 *    did (keyed by the datasets and the outcome);
 *  - `old_place_recorded`: the git-annex branch of a dataset that moved to `prepublish/` names its old place
 *    again (keyed per dataset). Nothing repairs it but the administrator's command;
 *  - `dataset_entry_missing`: upload access to a private dataset at its public root was refused because the
 *    policy has no entry for it (keyed per dataset). A policy that could not be read is not this.
 *
 * Each condition has its own daily key, so one never silences another.
 *
 * The once-a-day stamp is an `audit_log` row (action `storage_policy_alert`,
 * `resource_id` the condition key), claimed by one conditional INSERT before
 * anything is sent, so concurrent requests do not both mail; a claim that
 * reached nobody (no recipients, or every send failed) is released so the
 * next occurrence tries again. Recipients come
 * from `getAdminEmailsForCategory`, which is production-only, under the
 * `storage_alerts` category. A failure here never fails the caller.
 */

import type { Bindings } from "../types/bindings.js";
import {
  BucketPolicyFullError,
  MAX_BUCKET_POLICY_BYTES,
  POLICY_FULL_TAG,
  type PolicyWriteContext,
  isPolicyNearCap,
} from "./bucket-policy.js";
import {
  type AdminAlertCategory,
  getAdminEmailsForCategory,
  isAdminNotificationAllowed,
  resolveEmailConfig,
  sendStoragePolicyAlertEmail,
} from "./email.js";

export const STORAGE_POLICY_ALERT_ACTION = "storage_policy_alert";

/** The admin category the alert is mailed under. */
export const STORAGE_POLICY_ALERT_CATEGORY: AdminAlertCategory = "storage_alerts";

/** Fraction of the cap above which `near_cap` escalates to its own stamp. */
export const POLICY_ESCALATE_FRACTION = 0.95;

function isEscalated(bytes: number, capBytes: number): boolean {
  return bytes > capBytes * POLICY_ESCALATE_FRACTION;
}

export type StoragePolicyAlert =
  | { condition: "near_cap"; bytes: number; capBytes: number }
  | { condition: "full"; bytes: number; capBytes: number }
  | { condition: "publication_full"; bytes: number; capBytes: number }
  | { condition: "direct_publication_full"; bytes: number; capBytes: number }
  | { condition: "rollback_incomplete"; datasetId: string; leftovers: string[] }
  | { condition: "derivatives_closed"; bytes: number; exactBytes: number; capBytes: number }
  | { condition: "derivatives_full"; bytes: number; capBytes: number }
  | { condition: "derivatives_rewrite_failed"; datasetId: string; reason: string }
  | { condition: "prepublish_exposed"; reason: string }
  | { condition: "promotion_late_failed"; datasetId: string; reason: string }
  | {
      condition: "promotion_late_kept";
      datasetId: string;
      count: number;
      files: ReadonlyArray<{
        key: string;
        public: "differs" | "missing" | "unaddressable" | "unexpected";
      }>;
    }
  | {
      condition: "staged_copy_kept";
      datasetId: string;
      count: number;
      files: ReadonlyArray<{
        key: string;
        public: "missing" | "differs" | "unlocked" | "unverified" | "unaddressable" | "unexpected";
      }>;
    }
  | { condition: "staged_copy_moved_back"; datasetId: string }
  | { condition: "staged_copy_failed"; datasetId: string; reason: string }
  | { condition: "old_storage_open"; datasetId: string; reason: string; restored: boolean }
  | { condition: "entries_lost"; restored: string[]; open: string[]; unverified: boolean }
  | { condition: "old_place_recorded"; datasetId: string }
  | { condition: "dataset_entry_missing"; datasetId: string };

/** The conditions that are about one dataset, each mailed for each. */
const PER_DATASET: ReadonlySet<StoragePolicyAlert["condition"]> = new Set([
  "rollback_incomplete",
  "promotion_late_failed",
  "promotion_late_kept",
  "staged_copy_kept",
  "staged_copy_moved_back",
  "staged_copy_failed",
  "old_storage_open",
  "old_place_recorded",
  "dataset_entry_missing",
]);

/** Why a staged file stays, as the mail says it. */
const KEPT_WORDS = {
  missing: "The public file is missing",
  differs: "The public file has other content",
  unlocked: "The public file does not carry the archival lock",
  unverified: "Nothing Amazon states shows that the public file is the right one",
  unaddressable:
    "No request can name this file, because its git-annex key has . or .. in place of a folder. It may be a data file of the dataset: do not remove it",
  unexpected: "NEMAR stores no file under such a name, so nothing was asked or done about it",
} as const;

function alertKey(alert: StoragePolicyAlert): string {
  // An entry that could not be put back must be heard of, also on a day when one was.
  if (alert.condition === "old_storage_open" && !alert.restored) {
    return `${alert.condition}:open:${alert.datasetId}`;
  }
  if (alert.condition === "entries_lost") {
    const outcome =
      alert.open.length > 0 ? `open:${alert.open.join(",")}` : alert.restored.join(",");
    return `${alert.condition}:${alert.unverified ? "unverified:" : ""}${outcome}`;
  }
  if (PER_DATASET.has(alert.condition) && "datasetId" in alert) {
    return `${alert.condition}:${alert.datasetId}`;
  }
  if (alert.condition === "near_cap" && isEscalated(alert.bytes, alert.capBytes)) {
    return "near_cap_95";
  }
  return alert.condition;
}

function describe(alert: StoragePolicyAlert): {
  subject: string;
  headline: string;
  lines: string[];
} {
  switch (alert.condition) {
    case "near_cap":
      return {
        subject: isEscalated(alert.bytes, alert.capBytes)
          ? "[NEMAR] ALERT: bucket policy above 95% of its size cap"
          : "[NEMAR] Bucket policy above 80% of its size cap",
        headline: "The S3 bucket policy is nearly full",
        lines: [
          `The policy is ${alert.bytes} of ${alert.capBytes} bytes (${Math.round((alert.bytes / alert.capBytes) * 100)}%).`,
          "At the cap, every new dataset is refused with 503 until space is freed.",
        ],
      };
    case "full":
      return {
        subject: "[NEMAR] ALERT: bucket policy full, dataset creation refused",
        headline: "Dataset creation is refused: the S3 bucket policy is full",
        lines: [
          `One more private carve-out would make the policy ${alert.bytes} of ${alert.capBytes} bytes.`,
          "No dataset was created; creations keep being refused until space is freed.",
        ],
      };
    case "publication_full":
      return {
        subject: "[NEMAR] ALERT: bucket policy full, publication refused",
        headline: "Publication is refused: the S3 bucket policy is full",
        lines: [
          `Making this dataset public would make the policy ${alert.bytes} of ${alert.capBytes} bytes.`,
          "Nothing was written to the bucket policy and the dataset is still private; free policy space, then resume the approval with --resume.",
        ],
      };
    case "direct_publication_full":
      return {
        subject: "[NEMAR] ALERT: bucket policy full, direct publish or restore refused",
        headline: "A direct publish or a restore is refused: the S3 bucket policy is full",
        lines: [
          `Making the dataset public, or private again if a later step failed, would make the policy ${alert.bytes} of ${alert.capBytes} bytes.`,
          "The bucket policy was not written, and the dataset's files are still private. The answer of the command says whether its GitHub repository was changed and put back. Free space in the bucket policy, then run the same command again.",
        ],
      };
    case "derivatives_closed":
      return {
        subject: "[NEMAR] ALERT: bucket policy full, every derivative folder closed",
        headline: "Every derivative folder is private: the exact derivative carve-outs do not fit",
        lines: [
          `With an entry per NoDerivatives or unknown-license dataset the policy would be ${alert.exactBytes} of ${alert.capBytes} bytes, so one closed entry keeps every nemar-derivatives folder private (${alert.bytes} bytes written).`,
          "No derivative is public until a policy write fits the exact entries again; free space in the bucket policy.",
        ],
      };
    case "derivatives_full":
      return {
        subject: "[NEMAR] ALERT: bucket policy full, derivative carve-outs not rewritten",
        headline: "The derivative carve-outs could not be rewritten: the S3 bucket policy is full",
        lines: [
          `The dataset carve-outs with the closed derivative entry would make the policy ${alert.bytes} of ${alert.capBytes} bytes.`,
          "Nothing was written: the policy keeps its previous derivative entries, so a dataset whose license tier just changed may not have its derivative folder carved out (or still has it). Free space in the bucket policy, then run nemar admin storage policy rewrite.",
        ],
      };
    case "derivatives_rewrite_failed":
      return {
        subject: "[NEMAR] ALERT: derivative carve-out rewrite failed",
        headline: `The bucket policy was not rewritten after the license-tier change of ${alert.datasetId}`,
        lines: [
          `The rewrite failed: ${alert.reason}.`,
          "The tier is stored; the policy keeps its previous derivative entries until the next policy write. Run nemar admin storage policy rewrite once the cause is fixed.",
          "This alert is sent at most once a day: license-tier changes of other datasets may also have failed since then without a mail (search the logs for `[bucket-policy:derivatives]`). `nemar admin storage policy rewrite` rebuilds every dataset's derivative entries from D1, so one run corrects them all. It does not rebuild the entry of a private dataset itself; when one was lost, a mail of its own names it.",
        ],
      };
    case "prepublish_exposed":
      return {
        subject: "[NEMAR] ALERT: the storage of unpublished data is not private",
        headline: "The storage of unpublished data is not private, so uploads of it are refused",
        lines: [
          `What the check found: ${alert.reason}.`,
          "NEMAR issues no credentials or upload URLs for data under prepublish/ until this is corrected; data stored there already may be readable by anyone.",
          "Run nemar admin storage policy rewrite, which puts the prepublish/* entry back, then read the bucket policy for any other statement that allows public reads.",
        ],
      };
    case "promotion_late_failed":
      return {
        subject: `[NEMAR] ALERT: a late file of ${alert.datasetId} may not be in public storage`,
        headline: `The staged storage of ${alert.datasetId} could not be checked after its publication`,
        lines: [
          `What stopped the check: ${alert.reason}.`,
          "It looks for a file uploaded while the dataset was being published, and copies it to public storage. Nothing was deleted, and it runs again tomorrow.",
          "Until it succeeds the staged copy must not be deleted: it may be the only one of that file.",
        ],
      };
    case "promotion_late_kept": {
      const named = (which: "differs" | "missing" | "unaddressable" | "unexpected") =>
        alert.files.filter((file) => file.public === which).map((file) => file.key);
      const [differs, missing] = [named("differs"), named("missing")];
      const misnamed = (["unaddressable", "unexpected"] as const).flatMap((why) => {
        const keys = named(why);
        return keys.length === 0 ? [] : [`${KEPT_WORDS[why]}: ${keys.join(", ")}.`];
      });
      return {
        subject: `[NEMAR] ALERT: staged files of ${alert.datasetId} need a decision after its publication`,
        headline: `${alert.count} staged file(s) of ${alert.datasetId} do not agree with its public files`,
        lines: [
          ...(differs.length === 0
            ? []
            : [
                `The public file has other content: ${differs.join(", ")}. If the public file is right, delete the staged one; if the staged one is, copy it over the public one.`,
              ]),
          ...(missing.length === 0
            ? []
            : [
                `The public file is missing: ${missing.join(", ")}. If it was deleted on purpose, delete the staged one too; if not, the staged one landed too late to be published, and has to be copied to the public place.`,
              ]),
          ...misnamed,
          ...(alert.count > alert.files.length
            ? [`${alert.count - alert.files.length} more are not named here.`]
            : []),
          "Nothing was changed or deleted. The staged copy is kept until each of these is settled; the next daily look then finishes by itself. Section 10 of .context/sts-policy-canary-runbook.md has the commands.",
          "This mail is sent once for these files.",
        ],
      };
    }
    case "staged_copy_kept":
      return {
        subject: `[NEMAR] ALERT: staged files of ${alert.datasetId} are kept after its grace period`,
        headline: `${alert.count} staged file(s) of ${alert.datasetId} have no public file that answers for them`,
        lines: [
          ...(
            ["missing", "differs", "unlocked", "unverified", "unaddressable", "unexpected"] as const
          ).flatMap((why) => {
            const keys = alert.files.filter((f) => f.public === why).map((f) => f.key);
            return keys.length === 0 ? [] : [`${KEPT_WORDS[why]}: ${keys.join(", ")}.`];
          }),
          ...(alert.count > alert.files.length
            ? [`${alert.count - alert.files.length} more are not named here.`]
            : []),
          "These files were not deleted; the rest of the staged copy was. The job looks at them again every day and goes on by itself once each is settled. Section 13 of .context/sts-policy-canary-runbook.md says how.",
          "This mail is sent once for these files.",
        ],
      };
    case "staged_copy_moved_back":
      return {
        subject: `[NEMAR] The git-annex branch of ${alert.datasetId} named its staged storage again`,
        headline: `A push sent clones of ${alert.datasetId} back to its staged storage, and it was corrected`,
        lines: [
          "An older CLI, or git-annex by hand, had written the place from before the publication to the dataset's git-annex branch. The public place is recorded there again.",
          "Its staged copy was not deleted today; the next daily run goes on. If this mail comes again, somebody still pushes from such a clone: they have to update the CLI and run nemar dataset get in it once.",
        ],
      };
    case "staged_copy_failed":
      return {
        subject: `[NEMAR] ALERT: the staged copy of ${alert.datasetId} could not be cleaned up`,
        headline: `The delete of the staged copy of ${alert.datasetId} stopped`,
        lines: [
          `What stopped it: ${alert.reason}.`,
          "Every file deleted before that had a public file that answers for it. The job tries again tomorrow.",
        ],
      };
    case "old_storage_open":
      return {
        subject: alert.restored
          ? `[NEMAR] ALERT: the old storage of ${alert.datasetId} was open for a time`
          : `[NEMAR] ALERT: files of the unpublished dataset ${alert.datasetId} may be readable by anyone`,
        headline: alert.restored
          ? `The policy entry of ${alert.datasetId} was missing, and was put back`
          : `The policy entry of ${alert.datasetId} is missing, and could not be put back`,
        lines: [
          `What was found: ${alert.reason}. The dataset is not published and moves, or moved, to prepublish/.`,
          alert.restored
            ? "Its public place is private again. Whatever was stored there may have been readable by a stranger who knew its name, since the entry went."
            : "Until the entry is written, whatever is stored at its public place can be read by a stranger who knows its name. Free space in the bucket policy if it is full, then run the command below.",
          `Go on with: nemar admin storage migrate ${alert.datasetId} --apply --confirm ${alert.datasetId}. It puts the entry back if it is missing, copies what arrived, and deletes nothing it has not compared. Section 16 of .context/sts-policy-canary-runbook.md.`,
        ],
      };
    case "entries_lost":
      return {
        subject:
          alert.open.length > 0
            ? "[NEMAR] ALERT: private datasets may be readable by anyone"
            : alert.unverified
              ? "[NEMAR] ALERT: a write of the bucket policy could not be verified"
              : "[NEMAR] ALERT: private datasets lost their bucket-policy entries for a time",
        headline:
          alert.open.length + alert.restored.length > 0
            ? "Two writes of the bucket policy met, and entries of private datasets were lost"
            : "The bucket policy was written, and could not be read back",
        lines: [
          ...(alert.unverified
            ? [
                'It is not known whether every private dataset has its entry still. Compare the live policy with the private datasets now: nemar admin storage migrate --remaining names each one that should have its own and has none, and section 16 of .context/sts-policy-canary-runbook.md, "A private dataset without its entry", says how to add one by hand.',
              ]
            : []),
          ...(alert.open.length === 0
            ? []
            : [
                `Their entries could NOT be put back, so their files can be read by a stranger who knows their names: ${alert.open.join(", ")}. Section 16 of .context/sts-policy-canary-runbook.md, "A private dataset without its entry", says how to add one by hand. Do it now.`,
              ]),
          ...(alert.restored.length === 0
            ? []
            : [
                `Their entries were put back: ${alert.restored.join(", ")}. Their files could be read for some seconds.`,
              ]),
        ],
      };
    case "old_place_recorded":
      return {
        subject: `[NEMAR] The git-annex branch of ${alert.datasetId} names its old storage again`,
        headline: `A push sent clones of ${alert.datasetId} back to the place its files were moved from`,
        lines: [
          "A clone from before the move, with an older CLI or with git-annex by hand, had written the old place to the dataset's git-annex branch. Nothing is stored there any more, so a new clone finds no files. Nothing is lost, and nothing was changed.",
          `Record the right place with: nemar admin storage migrate ${alert.datasetId} --apply --confirm ${alert.datasetId}. If it comes again, somebody still pushes from such a clone: they have to update the CLI and run nemar dataset get in it once.`,
        ],
      };
    case "dataset_entry_missing":
      return {
        subject: `[NEMAR] ALERT: the private dataset ${alert.datasetId} has no bucket-policy entry`,
        headline: `Uploads to ${alert.datasetId} are refused: its storage is not private`,
        lines: [
          "The dataset is private and stored at its public place, and the bucket policy has no entry for it, so whatever is stored there can be read by a stranger who knows its name.",
          "NEMAR issues no upload credentials or upload URLs for it until the entry is written, and does not write it by itself.",
          "If its publication is under way, the entry was taken out on purpose: finish the publication, and do not add the entry.",
          'Otherwise add it now: section 16 of .context/sts-policy-canary-runbook.md, "A private dataset without its entry", says how.',
        ],
      };
    case "rollback_incomplete":
      return {
        subject: `[NEMAR] ALERT: incomplete rollback of ${alert.datasetId}`,
        headline: `A refused creation of ${alert.datasetId} left something behind`,
        lines: [
          `Could not remove: ${alert.leftovers.join(", ")}.`,
          "The dataset row is kept with its repository name when the repository could not be deleted; delete the dataset once the cause is fixed.",
        ],
      };
  }
}

/**
 * Claim today's stamp for this alert: the new `audit_log` row id for the first
 * claim in 24 hours, null otherwise.
 */
async function claimDailyStamp(
  db: D1Database,
  key: string,
  details: string,
): Promise<number | null> {
  const result = await db
    .prepare(
      `INSERT INTO audit_log (action, resource_type, resource_id, details)
       SELECT ?, 'bucket_policy', ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM audit_log
         WHERE action = ? AND resource_id = ? AND timestamp > datetime('now', '-1 day')
       )`,
    )
    .bind(STORAGE_POLICY_ALERT_ACTION, key, details, STORAGE_POLICY_ALERT_ACTION, key)
    .run();
  if ((result.meta?.changes ?? 0) === 0) return null;
  return Number(result.meta?.last_row_id);
}

/** Give a claim back, so the next occurrence of the alert tries again. */
async function releaseStamp(db: D1Database, stampId: number): Promise<void> {
  try {
    await db
      .prepare("DELETE FROM audit_log WHERE id = ? AND action = ?")
      .bind(stampId, STORAGE_POLICY_ALERT_ACTION)
      .run();
  } catch (err) {
    console.error(
      `[bucket-policy:alert] could not release stamp ${stampId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Mail the admins about `alert`, at most once a day per condition. Returns the
 * number of admins reached (0 when suppressed, already sent today, or failed).
 */
export async function notifyStoragePolicyAlert(
  env: Bindings,
  alert: StoragePolicyAlert,
): Promise<number> {
  let stampId: number | null = null;
  let delivered = 0;
  try {
    if (!isAdminNotificationAllowed(env)) return 0;
    const text = describe(alert);
    stampId = await claimDailyStamp(env.DB, alertKey(alert), JSON.stringify(alert));
    if (stampId === null) return 0;
    const adminEmails = await getAdminEmailsForCategory(env.DB, STORAGE_POLICY_ALERT_CATEGORY, env);
    if (adminEmails.length === 0) {
      console.error(`[bucket-policy:alert] no admin recipients for ${alertKey(alert)}`);
    } else {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
      delivered = await sendStoragePolicyAlertEmail(
        adminEmails,
        text,
        fromEmail,
        replyTo,
        isDev,
        env,
      );
    }
  } catch (err) {
    console.error(
      `[bucket-policy:alert] could not notify admins of ${alertKey(alert)}:`,
      err instanceof Error ? err.message : err,
    );
  }
  if (stampId !== null && delivered === 0) await releaseStamp(env.DB, stampId);
  return delivered;
}

/**
 * After a carve-out write, alert when the written policy (`bytes`, null when
 * nothing was written) is above 80% of the cap. The stable log line is
 * written by `putBucketPolicy` itself; this adds the once-a-day mail.
 */
export async function notifyIfPolicyNearCap(env: Bindings, bytes: number | null): Promise<void> {
  if (bytes === null || !isPolicyNearCap(bytes)) return;
  await notifyStoragePolicyAlert(env, {
    condition: "near_cap",
    bytes,
    capBytes: MAX_BUCKET_POLICY_BYTES,
  });
}

/**
 * When `err` is a write refused at the cap, log it with the stable tag and send
 * the alert of its source: `full` for a dataset visibility transition,
 * `publication_full` for an approval, `direct_publication_full` for a publication
 * without one, `derivatives_full` for a rewrite of the derivative carve-outs alone. Callers
 * still handle (or rethrow) the error themselves; this only makes sure the
 * admins hear of it.
 */
export async function alertIfPolicyFull(env: Bindings, err: unknown): Promise<void> {
  if (!(err instanceof BucketPolicyFullError)) return;
  console.error(`${POLICY_FULL_TAG} ${err.message}`);
  const condition =
    err.source === "derivatives"
      ? "derivatives_full"
      : err.source === "publication"
        ? "publication_full"
        : err.source === "direct_publication"
          ? "direct_publication_full"
          : "full";
  await notifyStoragePolicyAlert(env, {
    condition,
    bytes: err.bytes,
    capBytes: MAX_BUCKET_POLICY_BYTES,
  });
}

/**
 * The context every policy writer of s3.ts takes: the env it rebuilds the
 * derivative carve-outs from, and a sink that mails `derivatives_closed` when a
 * write put the closed entry. Built here, not in s3.ts, so that s3.ts (which
 * modules with no business sending mail import) never loads the mailer.
 */
export function policyWriteContext(env: Bindings): PolicyWriteContext {
  return {
    env,
    onDerivativesClosed: async ({ bytes, exactBytes }) => {
      await notifyStoragePolicyAlert(env, {
        condition: "derivatives_closed",
        bytes,
        exactBytes,
        capBytes: MAX_BUCKET_POLICY_BYTES,
      });
    },
    onEntriesLost: async (lost) => {
      await notifyStoragePolicyAlert(env, { condition: "entries_lost", ...lost });
    },
  };
}
