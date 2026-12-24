/**
 * Admin routes: user accounts (list/approve/revoke/role/delete), IAM
 * regeneration, system stats, audit-log view, email notification
 * preferences, broadcast email, and the web-user test fixture.
 *
 * Moved verbatim from routes/admin.ts in #903 (epic #902); the only
 * intentional changes are import paths, `adminRoutes` -> `admin`, and
 * audit-log INSERTs routed through auditLogStatement().
 */

import type { Context } from "hono";
import { z } from "zod";
import {
  COMMUNITY_MAIL_CATEGORIES,
  COMMUNITY_ONLY_REFUSAL,
  RECALL_PREFERENCE,
  communityPreferencesView,
  mailRecallWhy,
} from "../../../../shared/contract/mail-categories.js";
import { orcidIdSchema } from "../../../../shared/contract/publication.js";
import {
  ACCOUNT_KIND_ERROR_MESSAGES,
  ACCOUNT_KIND_VALUES,
  type AccountKind,
  accountKindSchema,
} from "../../../../shared/contract/user.js";
import { isOidcSubject } from "../../../../shared/oidc-subject.js";
import { ownerMiddleware } from "../../middleware/auth";
import { zValidator } from "../../middleware/validator";

import type { MailRecipientGroup } from "../../../../shared/contract/mail-categories.js";
import { auditLogParams, auditLogStatement } from "../../db/audit-log";
import { flag } from "../../db/flag";
import { tombstoneUserCascade } from "../../db/user-tombstone";
import { SYSTEM_USER_ID } from "../../lib/constants";
import { ACCOUNT_CLAIMS_PURGE_SQL } from "../../services/account-claim";
import {
  type RecipientGroupOrUser,
  broadcastRequestSchema,
  getBroadcastRecipientByUsername,
  sendBroadcast,
} from "../../services/broadcast";
import { handleCategorizedNotify } from "../../services/category-broadcast";
import { computeReleaseStatements } from "../../services/compute-release";
import { runnerEndStatements } from "../../services/compute-runners";
import { DOCS_GRANTS_PURGE_SQL, DOCS_REVOKE_ALL_SQL } from "../../services/docs-auth";
import {
  ADMIN_ALERT_CATEGORIES,
  type EmailPreferences,
  isMailConfigured,
  resolveEmailConfig,
  sendRevocationEmail,
  sendUploadAccessGrantedEmail,
  sendWebUploadAccessGrantedEmail,
} from "../../services/email";
import { applyEmailVerification } from "../../services/email-verification";
import { isNonProductionEnv } from "../../services/environment";
import { getDatasetsToken } from "../../services/github-auth";
import {
  ACCOUNT_REMOVAL_LIMITS,
  type SettleResult,
  openOwedRemovals,
  owedStatementsForAccount,
  settleOwedRemovals,
} from "../../services/github-removals-owed";
import { emailFieldSchema, normalizeGithubHandle, normalizeOrcid } from "../../services/identity";
import { loadEmailPreferences, saveEmailPreferences } from "../../services/mail-preferences";
import { oidcEndStatements } from "../../services/oidc-cascade";
import { backgroundOf, deferLogoutDelivery } from "../../services/oidc-logout";
import { holderOfOidcSubject } from "../../services/oidc-subject";
import { PRIVATE_GRANTS_PURGE_SQL } from "../../services/private-auth";
import { errorMessage } from "../../services/repo-metadata";
import { mailReleaseStatements } from "../../services/ticket-assignment";
import {
  FUZZY_COLUMNS,
  type RankableUser,
  classifyStrictMatch,
  closestAccounts,
  exactColumns,
  identityKeys,
  sortByMatchKind,
} from "../../services/user-fuzzy";
import {
  ADMIN_USER_NON_SECRET_SELECT,
  type UserColumn,
  buildExactIdentifierSql,
  buildUserSearchSql,
  parseSearchTerms,
  splitMatchedIn,
} from "../../services/user-search";
import { type Bindings, type Variables, isDemotion, parseRole } from "../../types/bindings";
import {
  type IamCleanupOutcome,
  attemptIamCleanup,
  iamCleanupInsert,
  iamCleanupOpenId,
  iamKeysGone,
} from "./iam-cleanup";
import type { AdminRouter } from "./shared";

/** Row shape shared by both approve routes (username-keyed and id-keyed). */
interface ApprovableUserRow {
  id: number;
  username: string | null;
  email: string;
  status: string;
  signup_source: string | null;
  email_verified: number;
  orcid_verified: number;
  service_access: number;
}

const APPROVABLE_USER_COLUMNS =
  "id, username, email, status, signup_source, email_verified, orcid_verified, service_access";

/**
 * Approval eligibility (#1012, narrowed by ADR 0040 phase 2).
 *
 * **A verified email is required, whatever the signup source.** #1012 let an
 * admin approve a `pending` ORCID-verified web row on the reasoning that
 * ORCID was its identity proof and the collected email was unverified by
 * design. ADR 0040 settles the other half: ORCID proves the PERSON, the email
 * code proves the INBOX, and the base tier needs both — every notification,
 * the sign-in code and the upload-request thread go to that address. Approval
 * sits ABOVE the base tier, so it cannot be the thing that skips it.
 *
 * The practical effect is that `pending` is no longer approvable at all (both
 * roads out of `pending` set `email_verified`), and a `revoked` row whose
 * email was never confirmed has to confirm it before it can be re-approved.
 * The web branch is kept rather than deleted because ORCID verification is
 * still a real requirement for a web row — it is now the second condition,
 * not a substitute for the first.
 */
function isApprovable(user: ApprovableUserRow): boolean {
  if (user.email_verified !== 1) return false;
  if (user.status === "verified" || user.status === "revoked") return true;
  return user.status === "pending" && user.signup_source === "web" && user.orcid_verified === 1;
}

/** The 400 body both approve routes return for an ineligible status. */
function ineligibilityMessage(user: ApprovableUserRow): string {
  // Checked first because it is the one an admin can act on: tell them to ask
  // the user to verify, rather than reporting a status the user can fix
  // themselves in a minute.
  if (user.email_verified !== 1) {
    return "User must verify their email address first; approval cannot skip the inbox check";
  }
  if (user.status !== "pending") return "User status is not eligible for approval";
  return user.signup_source === "web"
    ? "Web signup is not ORCID-verified; not eligible for approval"
    : "User needs to verify their email first";
}

/**
 * The upload grant, on its own, for an account that is already `approved` but
 * carries no `service_access` (ADR 0040). Migration 0075 removed that
 * combination from the catalog, and the approve routes below are the only
 * thing that can create it again, so reaching this is a repair, not a normal
 * path — but a 409 here would leave an admin with no way to fix a row whose
 * status says "approved" while the upload gate says no.
 */
async function regrantUploadAccess(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  user: ApprovableUserRow,
): Promise<Response> {
  const db = c.env.DB;
  const adminUser = c.get("user");

  // Grant + audit in one db.batch(): D1 wraps a batch in a single implicit
  // transaction (same reasoning as the tombstone batch further down), so the
  // repair cannot commit without its audit row. Unbatched, a throwing audit
  // insert would 500 an admin whose grant HAD landed, and the retry would then
  // 409 "already approved" — a dead end for an operation that succeeded.
  // Nothing here talks to the network, so there is no ordering constraint
  // forcing the two apart, unlike finalizeApproval's email step.
  try {
    await db.batch([
      db
        .prepare(
          `
    UPDATE users
    SET service_access = 1,
        service_access_granted_at = datetime('now'),
        service_access_granted_by = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `,
        )
        .bind(adminUser.id, user.id),
      auditLogStatement(db, {
        userId: adminUser.id,
        action: "user_upload_access_granted",
        resourceType: "user",
        resourceId: user.username ?? String(user.id),
        details: JSON.stringify({
          granted_by: adminUser.username,
          granted_by_id: adminUser.id,
          repair: "status was already approved with service_access=0",
        }),
      }),
    ]);
  } catch (error) {
    // The batch rolled back atomically, so nothing was granted: report the
    // failure rather than a success the caller cannot verify. Retrying is safe
    // (the row is still approved-without-grant, so it lands here again).
    console.error(`[approve] upload-access repair batch failed for id=${user.id}:`, error);
    return c.json(
      {
        error: "Upload access was NOT granted; the grant transaction failed. Retry.",
        detail: errorMessage(error),
      },
      500,
    );
  }

  const label = user.username ?? `id ${user.id}`;
  return c.json({
    message: `User ${label} already had status 'approved'; upload access granted`,
    note: "Only the upload grant was written — the account was already approved, so no status change or approval email was needed.",
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      status: "approved",
      service_access: true,
    },
    email_sent: false,
  });
}

/**
 * Shared approval finalizer for POST /admin/approve/:username and
 * POST /admin/approve/by-id/:id (#1012): status flip, upload grant,
 * notification email, audit row, response. Callers have already 404'd on a
 * missing row, 409'd on an `approved` row that already holds the grant, and
 * 400'd on ineligible statuses.
 *
 * The status flip and `service_access` move together (ADR 0040): approval IS
 * the upload decision, and this is the single writer of `service_access = 1`.
 * Splitting them is what #1249 was — an admin approving a user who then could
 * not upload.
 *
 * Web/ORCID accounts have `username = NULL`, so anything username-shaped is
 * conditional: they get a dashboard-flavored upload-access email instead of
 * the CLI one, and the audit resource id falls back to the stable numeric id.
 * Nothing GitHub- or IAM-side happens for either kind of
 * account — approval has been a pure status transition since per-user IAM
 * and auto-collaborator adds were removed.
 */
async function finalizeApproval(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  user: ApprovableUserRow,
): Promise<Response> {
  const db = c.env.DB;
  const adminUser = c.get("user");

  await db
    .prepare(
      `
    UPDATE users
    SET status = 'approved',
        approved_at = datetime('now'),
        service_access = 1,
        service_access_granted_at = datetime('now'),
        service_access_granted_by = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `,
    )
    .bind(adminUser.id, user.id)
    .run();

  // Note: API token is NOT created here, and no longer needs to be announced
  // here either. A CLI account has been able to get one since it
  // verified its email (ADR 0040 phase 2, `nemar auth login`), and web
  // users sign in with an email code and never hold an API key.

  // Send the upload-access notification. This used to be the key-ready mail,
  // which now fires at email verification instead: what an admin grants here
  // is upload access, so that is what the mail announces. Skipped (not
  // failed) when the email service is unconfigured, so approval still
  // completes in dev/test.
  let emailSent = false;
  try {
    if (isMailConfigured(c.env)) {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(c.env);
      if (user.username) {
        await sendUploadAccessGrantedEmail(
          user.email,
          user.username,
          fromEmail,
          replyTo,
          isDev,
          c.env,
        );
      } else {
        await sendWebUploadAccessGrantedEmail(user.email, fromEmail, replyTo, isDev, c.env);
      }
      emailSent = true;
    } else {
      console.error(
        `the EMAIL send_email binding is not configured; upload-access email not sent for user id=${user.id}`,
      );
    }
  } catch (error) {
    console.error("Failed to send upload-access email:", error);
  }

  // Audit log. resource_id is the username where one exists (unchanged for
  // CLI accounts) and the stable numeric id otherwise (web/ORCID accounts).
  //
  // NOT batched with the UPDATE above, unlike regrantUploadAccess: `email_sent`
  // is only known after the notification attempt, and that attempt must follow
  // the commit (never tell a user they are approved before the row says so).
  // So this is the role-change route's shape instead — a failed audit write is
  // logged, never propagated. The approval and its grant have already
  // committed, and 500ing here would tell the admin their completed action
  // failed and send them into a retry that now 409s.
  try {
    await auditLogStatement(db, {
      userId: adminUser.id,
      action: "user_approved",
      resourceType: "user",
      resourceId: user.username ?? String(user.id),
      details: JSON.stringify({
        approved_by: adminUser.username,
        email_sent: emailSent,
        // ADR 0040: the grant is part of the approval, so the audit row says so
        // rather than leaving upload access to be inferred from the status.
        service_access_granted: true,
      }),
    }).run();
  } catch (error) {
    console.error(
      `AUDIT GAP: user_approved row not written for id=${user.id} (approval and upload grant DID commit):`,
      error,
    );
  }

  const label = user.username ?? `id ${user.id}`;
  return c.json({
    message: `User ${label} has been approved`,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      status: "approved",
      service_access: true,
    },
    email_sent: emailSent,
  });
}

/** Row shape shared by both revoke routes (username-keyed and id-keyed). */
interface RevocableUserRow {
  id: number;
  username: string | null;
  email: string;
  github_username: string | null;
  status: string;
  role: string | null;
  aws_iam_username: string | null;
  aws_access_key_id_encrypted: string | null;
}

const REVOCABLE_USER_COLUMNS =
  "id, username, email, github_username, status, role, aws_iam_username, aws_access_key_id_encrypted";

/**
 * The GitHub half of ending an account, after the NEMAR-side rows are gone: do the work of the
 * account's open `github_removals_owed` records under the bounds an administrator can wait for.
 * Never throws: a failure to read the records leaves all of them owed, which is what they are for.
 */
async function endGithubAccess(
  env: Bindings,
  db: D1Database,
  userId: number,
  label: string,
): Promise<SettleResult> {
  try {
    const owed = await openOwedRemovals(db, userId);
    return await settleOwedRemovals(env, db, owed, {
      limits: ACCOUNT_REMOVAL_LIMITS,
      by: "request",
    });
  } catch (error) {
    console.error(`GitHub removals for ${label} not attempted (they stay owed):`, error);
    return { done: 0, ended: 0, nothing: 0, repositoryGone: 0, asked: 0, superseded: 0, owed: [] };
  }
}

/**
 * Shared revocation for POST /admin/revoke/:username and
 * POST /admin/revoke/by-id/:id. Callers have already 404'd on a missing row;
 * everything else (the self-revoke guard, the owner rule, the whole credential
 * cascade, and the repeat of an already revoked account, which finishes what
 * the first revoke left: `finishRevocation`) lives here so the two addressing
 * modes cannot drift apart.
 *
 * The id-keyed route exists for the same reason `approve/by-id/:id` does
 * (#1012): a web/ORCID account has `username = NULL` by design (migration
 * 0026), so the username-keyed route can never address one. Since ADR 0040
 * made approval the single writer of `service_access` and revoke its only
 * eraser, an approve path that reaches an account a revoke path cannot is a
 * grant with no way back.
 *
 * Nothing username-shaped is assumed, exactly as in `finalizeApproval`: the
 * GitHub-collaborator sweep is skipped when there is no handle to remove, the
 * audit resource id falls back to the stable numeric id, and the messages use
 * an `id N` label.
 *
 * The credential cascade is ONE batch: sessions, docs and private grants, the
 * support tickets (`mailReleaseStatements`) and the account's compute
 * (`computeReleaseStatements`, epic #2005 phase A8) and the runners the
 * account registered (`runnerEndStatements`, portable compute D5). Compute has
 * TWO callers, this function and `tombstoneUserCascade`; a role demotion and a
 * key revocation do not end it (`services/compute-release.ts` says why). The
 * runner statements have THREE: these two and the role demotion (an owner's
 * registrations end with their standing; `services/compute-runners.ts`). The
 * Tapis cancels are not made in the batch: the retried sweep makes them.
 */
async function finalizeRevocation(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  user: RevocableUserRow,
): Promise<Response> {
  const db = c.env.DB;
  const adminUser = c.get("user");

  // The system sentinel (migration 0029) is `revoked` by construction and is no account: there is
  // nothing to revoke or finish, and a repeat would write an audit row about it. Answered as the
  // routes answer a missing user.
  if (user.id === SYSTEM_USER_ID) {
    return c.json({ error: "User not found" }, 404);
  }

  // Prevent self-revocation. Keyed on the id rather than the username so it
  // holds for an account that has none, and so the two routes share one guard.
  if (user.id === adminUser.id) {
    return c.json({ error: "Cannot revoke your own access" }, 400);
  }

  // Only owners can revoke other owners, or finish an owner's revocation.
  if (user.role === "owner" && adminUser.role !== "owner") {
    return c.json({ error: "Only owners can revoke other owners" }, 403);
  }

  const label = user.username ?? `id ${user.id}`;

  // Already revoked: an earlier request revoked the API tokens before the cascade batch below, and
  // committed the status with the cascade batch. What can still be left is the work after that batch
  // (#2929): the dataset grants, the upload permissions and the GitHub removals. Run it again and
  // say what was left, rather than refuse: a refusal here is what kept that work from ever running.
  if (user.status === "revoked") {
    return finishRevocation(c, user, label, null, true);
  }

  // Delete the account's IAM user, if it has one (accounts provisioned under the old per-user scheme).
  // A network step, so never in a batch, and it never stops the revocation: whatever it leaves behind
  // becomes one row of `iam_cleanup_pending`, written in the cascade batch below (#1267). The three IAM
  // columns are NOT nulled here; they are nulled in that batch, so they go only with the record.
  const iam = await attemptIamCleanup(c.env, user);
  if (iam.kind === "cleaned") {
    console.log(`IAM revocation succeeded for ${label}:\n${iam.steps.join("\n")}`);
  } else if (iam.kind === "pending") {
    console.error(
      `IAM cleanup pending (${iam.reason}) for ${label}, IAM user ${iam.iamUsername}: ${iam.detail}`,
    );
  }
  // True when no access key can still be live, which includes an account that never had an IAM user
  // (there is nothing left to revoke). False exactly when a key may remain.
  const iamRevoked = iamKeysGone(iam);

  // Revoke all tokens
  await db
    .prepare(
      `
    UPDATE tokens
    SET revoked_at = datetime('now')
    WHERE user_id = ? AND revoked_at IS NULL
  `,
    )
    .bind(user.id)
    .run();

  // Browser credentials go with the API keys, every scope, plus any
  // outstanding docs or private-site grant.
  //
  // This step did not exist before the docs gate did, and its absence was
  // survivable only by accident: `status = 'revoked'` blocks an app session at
  // every reader, so the live row was inert -- until an admin re-approved the
  // account, at which point the browser that still held the cookie was signed
  // in again. Tokens make no such offer, and a credential class that a
  // re-approval silently restores is not the same promise. The docs half is
  // sharper still: a grant is a 60-second licence to mint a fresh eight-hour
  // session, checked against the ACCOUNT rather than the session that
  // authorized it, so an unspent one had to be destroyed rather than left to
  // expire. Not best-effort: a revocation that cannot complete must fail
  // loudly, exactly as the token revoke above does.
  //
  // BEFORE the status write, not after, and the order is load-bearing. If this
  // throws here, the account is still `approved`, so the admin's retry re-enters
  // the route and reaches this cascade again. After the status write, a retry
  // takes the already-revoked path, which finishes only the work after this
  // batch, so the sessions and grants would never be reached at all -- the
  // failure would be unrecoverable through the route. (The retry replays the
  // IAM step too: the IAM columns are nulled in the batch, not before it, so a
  // batch that failed left them on the row, and every IAM call treats an
  // entity that is already gone as done.)

  // Update user status, IN THE SAME BATCH as the cascade (below), and last.
  //
  // It was a separate statement after the batch, and a request already past authentication could land a
  // runner registration between the two: the owner was still `approved`, so the registration's standing
  // guard passed, the row stayed live, and a later re-approval brought it back. Written in the batch, the
  // status and the cascade commit together: a registration is either before it (and ended by it) or after
  // it (and refused by the guard). The batch is atomic, so the retry property below is unchanged: if it
  // throws, the account is still `approved` and the admin's retry re-enters.
  //
  // The status is `revoked`, always: the only revoked status the CHECK on `users.status` allows. A
  // pending IAM cleanup is a record in the same batch, never a status. Two statements sit just ahead of
  // the status write for it: the record (when the IAM step left something behind) and the UPDATE that
  // nulls the three IAM columns. Both are in the batch so that the IAM user name leaves the row only
  // together with the record that keeps it: if the batch fails, the row still names the IAM user, the
  // retry runs the IAM step again and reaches the record.
  //
  // The write is conditional on the account not being `revoked` already, so that exactly one request
  // commits a revocation: two revokes that both read the account as `approved` both run the batch,
  // as they always could, but only the one whose status write changed the row
  // sends the email and writes the `user_revoked` audit row; the other finishes as a repeat does.

  // service_access (migration 0062) gates real (non-sandbox) uploads and
  // compute independently of `status` -- clearing it here closes issue
  // #1069 (a revoked user kept the grant and could still pass
  // realDatasetServiceGate if `status` were ever restored without an
  // explicit re-grant). The two grant stamps go with it (ADR 0040): revoke
  // is the eraser of what approval wrote, so a later listing cannot show a
  // revoked account still carrying "granted by X on Y".
  //
  // The upload-REQUEST stamps go too (ADR 0042). An open request is
  // `upload_access_requested_at` set with no grant, so leaving the stamp on a
  // revoked row would put a former grantee back into the admin review queue
  // the moment their grant was taken away -- the one account an admin has
  // just decided about. Clearing both means a re-instated account asks
  // again, which is the right shape: the review is of a person at a moment,
  // and revocation ends that moment.
  //
  // COMPUTE ACCESS is a grant of its own (epic #2021 phase D1, ADR 0118) and is ended here too: any
  // state but `none` becomes `revoked`, so a former grantee, a suspended account and an open request
  // are all closed (the pools are frozen by the same batch, below). It is NOT cleared like the upload
  // stamps: its stamps are history, never cleared by a decision, and an administrator who puts the
  // account back must grant compute again. `none` stays `none`, because there was nothing to end and
  // marking it `revoked` would close a request the person never made. The stamps and the purpose stay.
  const statusWrite = db
    .prepare(
      `
    UPDATE users
    SET status = 'revoked',
        service_access = 0,
        service_access_granted_at = NULL,
        service_access_granted_by = NULL,
        upload_access_requested_at = NULL,
        upload_access_notified_at = NULL,
        compute_access = CASE WHEN compute_access = 'none' THEN 'none' ELSE 'revoked' END,
        revoked_at = datetime('now'),
        updated_at = datetime('now')
    WHERE id = ? AND status != 'revoked'
  `,
    )
    .bind(user.id);

  // Two statements when the IAM step left something behind: the record (written only if the account
  // has no open one for this IAM user already) and the read of that open record's id.
  const iamRecord = iam.kind === "pending" ? iamCleanupInsert(db, user.id, "revoke", iam) : null;
  const iamRecordId =
    iam.kind === "pending" ? iamCleanupOpenId(db, user.id, iam.iamUsername) : null;
  const cascade = [
    db
      .prepare(
        "UPDATE web_sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL",
      )
      .bind(user.id),
    db.prepare(DOCS_GRANTS_PURGE_SQL).bind(user.id),
    // The private site's grants are a separate table (ADR 0079) and the same
    // kind of licence; the scope-free UPDATE above already ends its sessions.
    db
      .prepare(PRIVATE_GRANTS_PURGE_SQL)
      .bind(user.id),
    // Their support tickets, queue references and away window go in the same batch (phase 3).
    ...mailReleaseStatements(user.id, "all").map((s) => db.prepare(s.sql).bind(...s.binds)),
    // Their compute goes in the same batch (epic #2005 phase A8): every live job records
    // `account_ended`, a job that never reached Tapis is cancelled with its hold released, and
    // every pool is frozen. The Tapis cancels follow from the retried sweep, never from this
    // batch. A role demotion and a key revocation do NOT end compute; compute-release.ts says why.
    ...computeReleaseStatements(user.id).map((s) => db.prepare(s.sql).bind(...s.binds)),
    // The runners the account registered end too (portable compute, D5): their access tokens are
    // deleted, an unstarted claim is released and a started job becomes `unreported` with no lease, then
    // each registration is revoked. One of THREE callers of `runnerEndStatements` (this function,
    // `tombstoneUserCascade`, the role demotion); a key revocation is deliberately not one.
    ...runnerEndStatements(user.id, "account_revoked").map((s) =>
      db.prepare(s.sql).bind(...s.binds),
    ),
    // What the account holds at every OpenID Connect client: its grants, tokens and unused codes end,
    // and each client with a back-channel logout address is queued to be told (ADR 0119 rule 12).
    // In this batch for the same reason as the rest: a revoked account that is approved again must
    // come back with nothing, and a cascade outside the batch could fail alone.
    ...oidcEndStatements(user.id, "account_revoked").map((s) => db.prepare(s.sql).bind(...s.binds)),
    // Any open claim of the account by its listed ORCID iD (#2691): a code that could still attach a
    // sign-in record and sign in. One of TWO callers of the purge (services/account-claim.ts).
    db
      .prepare(ACCOUNT_CLAIMS_PURGE_SQL)
      .bind(user.id),
    // The record of an IAM cleanup that is still owed (#1267), then the IAM columns it was read from.
    ...(iamRecord && iamRecordId ? [iamRecord, iamRecordId] : []),
    db
      .prepare(
        `UPDATE users
         SET aws_iam_username = NULL,
             aws_access_key_id_encrypted = NULL,
             aws_secret_access_key_encrypted = NULL
         WHERE id = ?`,
      )
      .bind(user.id),
    // The status and the service-access stamps, last (see above).
    statusWrite,
  ];
  const cascadeResults = await db.batch(cascade);
  // The record's id, for the response: read back inside the batch, at that read's own position (the
  // insert may have found an open record and written nothing).
  const iamPendingId =
    iamRecordId === null
      ? null
      : ((cascadeResults[cascade.indexOf(iamRecordId)]?.results?.[0] as { id: number } | undefined)
          ?.id ?? null);
  // The logouts are queued; the first attempt is made after the response, so no partner can slow or
  // fail this revocation, and a partner that fails leaves the account revoked (the tick retries).
  deferLogoutDelivery(c.env, user.id, backgroundOf(c));

  // Only the request whose status write changed the row committed the revocation (see above). A
  // request that lost that race to another revoke finishes as a repeat does, and never records the
  // revocation late: the request that won is running now and records it itself.
  const committed = (cascadeResults[cascade.length - 1]?.meta?.changes ?? 0) > 0;
  return committed
    ? finishRevocation(c, user, label, { iam, iamRevoked, iamPendingId }, false)
    : finishRevocation(c, user, label, null, false);
}

/** What the request that committed a revocation knows about it; a repeat has none of this. */
interface CommittedRevocation {
  iam: IamCleanupOutcome;
  iamRevoked: boolean;
  iamPendingId: number | null;
}

/** What of a revoked account's dataset access is still recorded: rows, and GitHub work still owed. */
interface AccessRemaining {
  dataset_collaborators: number;
  s3_permissions: number;
  github_removals_owed: number;
}

async function accessRemaining(db: D1Database, userId: number): Promise<AccessRemaining> {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM dataset_collaborators WHERE user_id = ?) AS dataset_collaborators,
              (SELECT COUNT(*) FROM user_s3_permissions WHERE user_id = ?) AS s3_permissions,
              (SELECT COUNT(*) FROM github_removals_owed WHERE user_id = ? AND done_at IS NULL)
                AS github_removals_owed`,
    )
    .bind(userId, userId, userId)
    .first<AccessRemaining>();
  return row ?? { dataset_collaborators: 0, s3_permissions: 0, github_removals_owed: 0 };
}

/**
 * `user_revoked`, written only when no such row was written for the account since it was revoked.
 * It is the claim on the revocation email: the committing request and every repeat run it, and only
 * the request whose insert wrote the row sends the email. One statement, so of any two requests
 * exactly one writes it. A repeat writes it when the committing request stopped after its commit (a
 * client that hung up cancels the Worker) or could not write it.
 *
 * An existing row counts under either key the account has had: the username, which can be given to
 * a revoked account after its revocation (`backfill-usernames`), and the numeric id, the key of a
 * row written while it had none. Only rows written since `revoked_at` count, so the record of an
 * earlier revocation of a re-approved account does not stand for this one.
 * Binds: the five audit columns, then the account id.
 */
const CLAIM_USER_REVOKED_SQL = `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
  SELECT ?, ?, ?, ?, ?
   WHERE NOT EXISTS (
     SELECT 1 FROM audit_log a, users u
      WHERE u.id = ? AND a.action = 'user_revoked' AND a.resource_type = 'user'
        AND a.resource_id IN (u.username, CAST(u.id AS TEXT))
        AND a.timestamp >= COALESCE(u.revoked_at, ''))`;

/**
 * The IAM half of an answer, when the committing request's IAM step left something behind: the same
 * fields in the 207 and in the 500 of a failed dataset-grant batch, so neither hides the other.
 */
function iamPendingReport(committed: CommittedRevocation | null) {
  if (committed === null || committed.iam.kind !== "pending") return null;
  const { iam, iamRevoked, iamPendingId } = committed;
  const resolveStep = `Then an owner resolves the record: POST /admin/users/iam-cleanup/${iamPendingId}/resolve`;
  return {
    warning: iamRevoked
      ? "User revoked with partial IAM cleanup"
      : "User revoked with IAM cleanup failure",
    message: iamRevoked
      ? "User's API tokens revoked. Some IAM cleanup steps failed but S3 access keys were deleted."
      : "User's API tokens and database access revoked, but S3 credentials may still be active",
    iam_cleanup: {
      success: iamRevoked,
      reason: iam.reason,
      pending_id: iamPendingId,
      errors: iam.detail,
      steps_attempted: iam.steps,
      aws_iam_username: iam.iamUsername,
    },
    action_required: iamRevoked
      ? [
          "Review IAM cleanup steps above",
          `Check AWS console for user '${iam.iamUsername}'`,
          "Verify no orphaned resources remain",
          resolveStep,
        ]
      : [
          `1. Manually delete IAM user '${iam.iamUsername}' in AWS console`,
          "2. Or use AWS CLI: aws iam list-access-keys --user-name <username>",
          "3. Delete each key: aws iam delete-access-key --user-name <username> --access-key-id <key>",
          "4. Delete user: aws iam delete-user --user-name <username>",
          `5. ${resolveStep}`,
        ],
    security_impact: iamRevoked
      ? "Most IAM resources cleaned up. Review steps for any remaining items."
      : "User can still upload/download S3 data until manual cleanup completes",
  };
}

/**
 * The work after the cascade batch, for the request that committed the revocation (`committed`)
 * and for every later revoke of the same account (`committed` null), which is how a revocation
 * that stopped half way is finished (#2929). Every step is safe to repeat:
 *
 * - The dataset grants: one batch writes a `github_removals_owed` record per repository the
 *   account touches and deletes its `dataset_collaborators` and `user_s3_permissions` rows. Its
 *   inserts skip a repository that already has an open record and its deletes find nothing the
 *   second time; a repeat writes a new record only for a repository the account owns whose earlier
 *   record was closed, which asks GitHub once more to remove the account's collaborator entry there.
 * - The GitHub work: the account's open records, each closed only when GitHub answered.
 * - The record of the revocation and the email, once: `user_revoked` is written by a conditional
 *   insert (`CLAIM_USER_REVOKED_SQL`) that the committing request and every repeat run, and only the
 *   request whose insert wrote the row sends the email, whatever happened after the commit. So the
 *   committing request records and sends unless a repeat got there first (it was cut off, or is
 *   still working), and a repeat does so only when nothing has. Every request that did not write
 *   `user_revoked` writes `user_revoke_finished` with what it found and what it did.
 *   `mayRecordLate` is false for a request that lost the commit to a concurrent revoke, which is
 *   still running and records the revocation itself. What remains: an email that fails is not
 *   retried by a repeat (the row is written), and is recorded as `user_revocation_email_failed`.
 *
 * A failure of the dataset-grant batch (tried twice) answers 500 on the revoked account and names
 * what is left; revoking again finishes it. GitHub is then not asked, since the batch that writes
 * its records did not commit.
 */
async function finishRevocation(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  user: RevocableUserRow,
  label: string,
  committed: CommittedRevocation | null,
  mayRecordLate: boolean,
): Promise<Response> {
  const db = c.env.DB;
  const adminUser = c.get("user");
  const revokedUser = { id: user.id, username: user.username, status: "revoked" };
  // Username where there is one (unchanged for CLI accounts), the stable numeric id otherwise: the
  // same fallback the approval audit uses.
  const resourceId = user.username ?? String(user.id);

  // A repeat says what it found before it changed anything.
  const remained = committed === null ? await accessRemaining(db, user.id) : null;

  // What the account holds on datasets ends next, NEMAR-side first: the collaborator rows and the
  // upload permissions are deleted in one batch, together with one `github_removals_owed` record
  // per repository the account touches (its collaborator grants, and the repositories it owns).
  // GitHub is asked only after that commits. The order is load-bearing: the GitHub loop is the
  // slow, fallible part (hundreds of repositories, a subrequest ceiling, a client that may hang
  // up), and it must never be what keeps NEMAR-side access. What it does not finish is on the
  // record and is finished later (services/github-removals-owed.ts).
  const owedStatements = owedStatementsForAccount(db, user.id, user.github_username, "revoke");
  const endNemarSideGrants = async () => {
    const results = await db.batch([
      // First: they read the rows the next statement deletes.
      ...owedStatements,
      db.prepare("DELETE FROM dataset_collaborators WHERE user_id = ?").bind(user.id),
      db.prepare("DELETE FROM user_s3_permissions WHERE user_id = ?").bind(user.id),
    ]);
    const changes = (at: number) => results[owedStatements.length + at]?.meta?.changes ?? 0;
    return { dataset_collaborators: changes(0), s3_permissions: changes(1) };
  };
  let removed: { dataset_collaborators: number; s3_permissions: number } | null = null;
  let removalError: unknown = null;
  try {
    removed = await endNemarSideGrants();
  } catch (error) {
    // Once more, at once: the batch is atomic and safe to repeat.
    console.error(`NEMAR-side grant removal failed for ${label}; trying once more:`, error);
    try {
      removed = await endNemarSideGrants();
    } catch (again) {
      removalError = again;
    }
  }

  // The GitHub work: remove the collaborator and cancel every invitation (an open invitation is a
  // grant not yet used). Bounded, and it never fails a revocation. A web/ORCID account with no
  // handle and no recorded GitHub id wrote no record, so GitHub is not asked at all.
  const github = removed === null ? null : await endGithubAccess(c.env, db, user.id, label);
  const reposRemoved = github?.done ?? 0;
  const owed = github !== null && github.owed.length > 0 ? github.owed : undefined;

  // What is left when the dataset-grant batch failed: read again, and null when even that read fails.
  let left: AccessRemaining | null = null;
  if (removed === null) {
    console.error(
      `NEMAR-side grant removal failed twice for ${label}; the account is revoked and its dataset access stands until a revoke is repeated:`,
      removalError,
    );
    left = await accessRemaining(db, user.id).catch(() => null);
  }

  // What the revocation's own audit row says, whichever request writes it. Mirrors the approval
  // audit row: upload access is a thing that was taken away here, not something to infer from the
  // status (ADR 0040).
  const iamDetails =
    committed !== null
      ? {
          iam_revoked: committed.iamRevoked,
          iam_cleanup_reason: committed.iam.kind === "pending" ? committed.iam.reason : undefined,
          iam_cleanup_pending_id: committed.iamPendingId ?? undefined,
        }
      : {};
  const revocationDetails = {
    revoked_by: adminUser.username,
    repos_removed: reposRemoved,
    owed: github?.owed ?? [],
    dataset_access_removed: removed !== null,
    dataset_access_left: left ?? undefined,
    service_access_cleared: true,
    ...iamDetails,
    ...(committed === null ? { recorded_late: true } : {}),
  };

  // Audit log (non-blocking). By this point tokens, IAM credentials, `status` and `service_access`
  // have all already been changed and cannot be rolled back; a throwing audit insert must not turn
  // that completed revocation into a 500 that reads as "the user still has access". Log the gap
  // loudly instead: an unaudited revocation is a record-keeping problem, a falsely-reported one is
  // a security problem. `user_revoked` is written even when the dataset grants could not be removed,
  // with what is left, so the record of the revocation never waits on them.
  //
  // The claim (see the SQL): its insert decides who sends the email. A request that lost the commit
  // to a concurrent revoke does not claim; the request that won is running and claims itself.
  let recorded = false;
  if (committed !== null || mayRecordLate) {
    try {
      const claim = await db
        .prepare(CLAIM_USER_REVOKED_SQL)
        .bind(
          ...auditLogParams({
            userId: adminUser.id,
            action: "user_revoked",
            resourceType: "user",
            resourceId,
            details: JSON.stringify(revocationDetails),
          }),
          user.id,
        )
        .run();
      recorded = (claim.meta?.changes ?? 0) > 0;
    } catch (error) {
      console.error(
        `AUDIT GAP: user_revoked row not written for ${label} (the account IS revoked; a repeat writes it and sends the email):`,
        error,
      );
    }
  }
  const recordedLate = committed === null && recorded;

  // The revocation email, once: sent by the request whose insert recorded the revocation, whether or
  // not the steps after the commit finished (the account is revoked).
  let emailSent = false;
  if (recorded) {
    try {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(c.env);
      await sendRevocationEmail(user.email, user.username, fromEmail, replyTo, isDev, c.env);
      emailSent = true;
    } catch (error) {
      console.error("Failed to send revocation email:", error);
      // The row is written, so no repeat sends it: the failure is recorded instead.
      try {
        await auditLogStatement(db, {
          userId: adminUser.id,
          action: "user_revocation_email_failed",
          resourceType: "user",
          resourceId,
          // The error's kind only: a provider's message can carry the recipient's address.
          details: JSON.stringify({ error: error instanceof Error ? error.name : "unknown" }),
        }).run();
      } catch (auditError) {
        console.error(
          `AUDIT GAP: user_revocation_email_failed row not written for ${label}:`,
          auditError,
        );
      }
    }
  }

  // Every request that did not record the revocation says what it found and did: a repeat, and a
  // committing request whose claim found the row a repeat had already written (or could not write
  // it), so that its own facts, the IAM outcome included, are kept.
  if (!recorded || committed === null) {
    try {
      await auditLogStatement(db, {
        userId: adminUser.id,
        action: "user_revoke_finished",
        resourceType: "user",
        resourceId,
        details: JSON.stringify({
          finished_by: adminUser.username,
          committed_here: committed !== null,
          remained,
          removed,
          dataset_access_left: left ?? undefined,
          repos_removed: reposRemoved,
          owed: github?.owed ?? [],
          revocation_recorded_late: recordedLate,
          email_sent: emailSent,
          ...iamDetails,
        }),
      }).run();
    } catch (error) {
      console.error(
        `AUDIT GAP: user_revoke_finished row not written for ${label} (the account IS revoked):`,
        error,
      );
    }
  }

  const iamReport = iamPendingReport(committed);

  // The dataset grants could not be removed: the account IS revoked, and what is left is named,
  // the IAM cleanup still owed included.
  if (removed === null) {
    const iamClause = iamReport
      ? ` Its IAM cleanup is pending too (record ${committed?.iamPendingId ?? "unknown"}): ${iamReport.security_impact}`
      : "";
    return c.json(
      {
        error: `User ${label} is revoked, but their dataset access could not be removed and GitHub was not asked. Revoke ${label} again to finish the revocation.${iamClause}`,
        user: revokedUser,
        already_revoked: committed === null,
        left,
        email_sent: emailSent,
        iam_revoked: committed?.iamRevoked,
        ...(iamReport
          ? {
              iam_cleanup: iamReport.iam_cleanup,
              action_required: iamReport.action_required,
              security_impact: iamReport.security_impact,
            }
          : {}),
      },
      500,
    );
  }

  // A repeat: say what is true after it ran, and what it found before.
  if (committed === null) {
    const foundNothing =
      remained !== null &&
      remained.dataset_collaborators + remained.s3_permissions + remained.github_removals_owed ===
        0;
    let message: string;
    if (owed !== undefined) {
      const still =
        owed.length === 1 ? "1 GitHub removal is" : `${owed.length} GitHub removals are`;
      message = `User ${label} was already revoked; the rest of the revocation was run, and ${still} still owed`;
    } else if (foundNothing && reposRemoved === 0) {
      message = `User ${label} was already revoked; nothing of the revocation was left`;
    } else {
      message = `User ${label} was already revoked; the rest of the revocation has been finished`;
    }
    if (recordedLate) {
      message += emailSent
        ? ". The revocation had not been recorded: it is recorded now, and the revocation email was sent"
        : ". The revocation had not been recorded: it is recorded now, but the revocation email could not be sent";
    }
    return c.json({
      message,
      already_revoked: true,
      user: revokedUser,
      remained,
      removed,
      repos_removed: reposRemoved,
      owed,
      revocation_recorded_late: recordedLate,
      email_sent: emailSent,
    });
  }

  // The IAM step left something behind: the account IS revoked, and the record says what is owed.
  if (iamReport) {
    return c.json(
      {
        warning: iamReport.warning,
        message: iamReport.message,
        user: revokedUser,
        iam_cleanup: iamReport.iam_cleanup,
        action_required: iamReport.action_required,
        security_impact: iamReport.security_impact,
        repos_removed: reposRemoved,
        owed,
        email_sent: emailSent,
        iam_revoked: committed.iamRevoked,
      },
      207, // 207 Multi-Status: partial success
    );
  }

  // Full revocation succeeded
  return c.json({
    message: `User ${label} access has been fully revoked`,
    user: revokedUser,
    repos_removed: reposRemoved,
    owed,
    email_sent: emailSent,
    iam_revoked: committed.iamRevoked,
  });
}

/**
 * Resolve whose email preferences a request targets. With no `?user=`, it's the
 * caller (any admin manages their own). With `?user=<username>` it's that user:
 * an owner or an admin may act for another account (ADR 0132, owner decision of
 * 2026-11-20), and what they may change there is the handlers' rule, not this
 * function's -- an admin may set another account's community categories (news,
 * RFCs, maintenance) on or off, while that account's admin alerts stay the
 * owner's to change. Every such change is audited by `saveEmailPreferences`.
 * Pure resolution + a typed error result so the two handlers stay DRY.
 */
export async function resolveEmailPrefsTarget(
  db: D1Database,
  requester: { id: number; username: string; role: string | null },
  requested: string | undefined,
): Promise<{ id: number; username: string } | { error: string; status: 403 | 404 }> {
  if (!requested || requested === requester.username) {
    return { id: requester.id, username: requester.username };
  }
  if (requester.role !== "owner" && requester.role !== "admin") {
    return {
      error: "Only owners and admins can manage other users' email preferences",
      status: 403,
    };
  }
  const target = await db
    .prepare("SELECT id, username FROM users WHERE username = ? AND deleted_at IS NULL")
    .bind(requested)
    .first<{ id: number; username: string }>();
  if (!target) {
    return { error: `User not found: ${requested}`, status: 404 };
  }
  return { id: target.id, username: target.username };
}

/**
 * `POST /admin/users/:username/kind`'s account-kind change, guarded on the
 * FROM kind so a race between two concurrent changes lands
 * `kind_changed_concurrently` rather than one silently overwriting the
 * other (epic #1272 phase 4, #1284 review; ADR 0048). Binds: newKind, id,
 * currentKind.
 *
 * Exported (module scope, not the route closure) so
 * admin-kind-route.test.ts can prove the guard's shape directly -- a
 * matching from-kind updates, a stale one (the row changed underneath it)
 * does not -- without hand-copying the statement (.rules/testing.md) and
 * without needing a real concurrent requester, which bun:sqlite's
 * single-writer test double cannot reliably produce (the same limitation
 * backend/test/device-auth-routes.test.ts's header documents for its own
 * conditional UPDATEs).
 */
export const KIND_CHANGE_GUARDED_UPDATE_SQL =
  "UPDATE users SET account_kind = ?, updated_at = datetime('now') WHERE id = ? AND account_kind = ?";

/**
 * Apply an account-kind change (the guarded update above) and, for a change AWAY FROM `person`, end
 * what the account holds at the OpenID Connect clients that sign people in by `person_proven_orcid`
 * (ADR 0119 rule 12): the account no longer meets that rule, so those grants, their tokens and their
 * unused codes end and each such client with a logout address is queued to be told. The grants of a
 * client that asks only for an active account stay. A change to `person`, or between two other kinds,
 * ends nothing: no rule becomes false.
 *
 * ONE BATCH for a change away from `person`, so the kind and the ending land together. Each ending
 * statement is conditional on the account NOT being a person now, rather than on this request's update
 * having changed a row: a concurrent change that won the race also left the account a non-person, and
 * the cascade it ran is idempotent. Returns whether THIS update changed the row, which is what the
 * route reports as `kind_changed_concurrently` when it did not.
 */
async function applyKindChange(
  db: D1Database,
  target: { id: number; account_kind: AccountKind },
  newKind: AccountKind,
): Promise<boolean> {
  const update = db
    .prepare(KIND_CHANGE_GUARDED_UPDATE_SQL)
    .bind(newKind, target.id, target.account_kind);
  if (target.account_kind !== "person" || newKind === "person") {
    return ((await update.run()).meta?.changes ?? 0) > 0;
  }
  const ending = oidcEndStatements(target.id, "kind_changed", { rule: "person_proven_orcid" }).map(
    (s) =>
      db
        .prepare(
          `${s.sql}\n   AND EXISTS (SELECT 1 FROM users WHERE id = ? AND account_kind <> 'person')`,
        )
        .bind(...s.binds, target.id),
  );
  const results = await db.batch([update, ...ending]);
  return (results[0]?.meta?.changes ?? 0) > 0;
}

/**
 * The columns of one row of the admin listing.
 *
 * service_access is what separates an uploader from a browse-only account now
 * that they no longer track `status` one-for-one (ADR 0040); the identity
 * columns are here because a web/ORCID row has username = NULL and is otherwise
 * unidentifiable in the listing (#1251). upload_access_requested_at is what
 * makes "awaiting approval" a fact rather than an inference (ADR 0042, #1253).
 * account_kind is what this account IS (epic #1272 phase 4, #1284; ADR 0048).
 *
 * A tuple checked against the column classification, and the row type below is
 * derived from it, so a column cannot be dropped from the SELECT while the code
 * that ranks and labels hits still expects it.
 */
const LISTING_COLUMNS = [
  "id",
  "username",
  "email",
  "github_username",
  "status",
  "email_verified",
  "role",
  "created_at",
  "approved_at",
  "revoked_at",
  "signup_source",
  "service_access",
  "service_access_granted_at",
  "given_name",
  "family_name",
  "orcid",
  "upload_access_requested_at",
  "account_kind",
] as const satisfies readonly UserColumn[];

/** A listing row: what ranking needs, typed, plus the other columns as read. */
type ListingRow = RankableUser &
  Record<Exclude<(typeof LISTING_COLUMNS)[number], keyof RankableUser>, unknown> & {
    matched_in?: unknown;
  };

/** Compile-time proof that every column ranking reads is in the SELECT. */
const _listingCoversRankable: keyof RankableUser extends (typeof LISTING_COLUMNS)[number]
  ? true
  : never = true;

/** What the close-match pass reads beyond the listing's columns. They are not
 *  part of the listing's shape, so they are dropped from what it returns. */
const NEAR_MISS_EXTRA_COLUMNS = FUZZY_COLUMNS.filter(
  (column) => !(LISTING_COLUMNS as readonly string[]).includes(column),
);

export function registerUsersRoutes(admin: AdminRouter): void {
  /**
   * GET /admin/users - List users with optional status filter
   */
  admin.get("/users", async (c) => {
    const status = c.req.query("status"); // pending, verified, approved, revoked
    const role = c.req.query("role"); // owner, admin, member
    const kind = c.req.query("kind"); // person, service, test
    const db = c.env.DB;

    if (role && !["owner", "admin", "member"].includes(role)) {
      return c.json({ error: "Invalid role. Must be: owner, admin, or member" }, 400);
    }
    if (kind && !(ACCOUNT_KIND_VALUES as readonly string[]).includes(kind)) {
      return c.json({ error: `Invalid kind. Must be: ${ACCOUNT_KIND_VALUES.join(", ")}` }, 400);
    }

    // Search every text field of an account (ADR 0096). Parsed before anything
    // else so a bad query is refused rather than quietly listing everyone,
    // which is the opposite of what someone looking up one person wants.
    const rawQuery = c.req.query("q");
    let terms: string[] | null = null;
    if (rawQuery !== undefined) {
      const parsed = parseSearchTerms(rawQuery);
      if (!parsed.ok) {
        return c.json({ error: "invalid_search", message: parsed.message }, 400);
      }
      terms = parsed.terms;
    }

    // The status / tier / role / kind filters, on a FRESH parameter list. A
    // statement numbers its parameters from 1 and must be given exactly the
    // ones it uses, so the close-match pass below (a second statement with the
    // same filters and no search words) cannot share the first one's list.
    // Numbered placeholders (`?1`, `?2`, ...) throughout, because a search word
    // is referenced from the WHERE and from the "matched in" column and must be
    // bound once (ADR 0096). Mixing bare `?` in would be a trap: a bare `?` takes
    // the number after the highest so far and silently collides with a numbered
    // one reused later, so every parameter goes through `bind`.
    const filters = () => {
      const conditions: string[] = [];
      const params: string[] = [];
      const bind = (value: string): string => {
        params.push(value);
        return `?${params.length}`;
      };
      return { conditions, params, bind };
    };
    const applyFilters = (f: ReturnType<typeof filters>): void => {
      const { conditions, bind } = f;

      // Hide tombstoned (soft-deleted) users by default; ?include_deleted=true lets
      // an admin audit them (they show as masked deleted+<id>@deleted.invalid rows).
      if (c.req.query("include_deleted") !== "true") {
        conditions.push("deleted_at IS NULL");
      }

      if (status) {
        conditions.push(`status = ${bind(status)}`);
      }

      // An OPEN upload request: asked, and not yet answered (ADR 0042, #1253).
      // Phase 1 could only approximate this as "verified with no grant", which
      // was every base-tier account whether or not anyone wanted to upload. The
      // grant itself is what closes a request, so `service_access = 0` is the
      // "still open" half rather than a second status column.
      //
      // `status = 'verified'` is part of the filter and not left to the caller.
      // Revoke clears the request stamps, so a revoked row should not match
      // anyway -- but that is the CURRENT behaviour of one route, and this
      // predicate is what nemarOrg/website#301 renders as "open requests". A
      // consumer should get that meaning without having to know to add a status
      // param, and a future path that revokes a row some other way must not be
      // able to put a dead account back in an admin's queue. Belt and braces, on
      // purpose.
      //
      // Server-side, unlike the tier filters the CLI applies over the returned
      // rows, because this one cannot be computed from what the listing used to
      // return: the timestamp is new.
      if (c.req.query("awaiting_approval") === "1") {
        conditions.push("upload_access_requested_at IS NOT NULL");
        conditions.push("service_access = 0");
        conditions.push("status = 'verified'");
      }

      if (role) {
        if (role === "member") {
          conditions.push("(role = 'member' OR role IS NULL)");
        } else {
          conditions.push(`role = ${bind(role)}`);
        }
      }

      if (kind) {
        conditions.push(`account_kind = ${bind(kind)}`);
      }
    };

    const main = filters();
    let matchedInSql = "";
    if (terms && rawQuery !== undefined) {
      const search = buildUserSearchSql(terms, main.bind);
      // OR-ed with the substring search: an identifier as people paste it
      // (`@name`, an ORCID URL) is not a substring of anything stored, yet names
      // one account outright.
      const exact = buildExactIdentifierSql(identityKeys(rawQuery), main.bind);
      main.conditions.push(exact ? `((${search.where}) OR ${exact})` : `(${search.where})`);
      matchedInSql = `, ${search.matchedIn} AS matched_in`;
    }
    applyFilters(main);
    const where = main.conditions.length > 0 ? ` WHERE ${main.conditions.join(" AND ")}` : "";
    const found = await db
      .prepare(
        `SELECT ${LISTING_COLUMNS.join(", ")}${matchedInSql} FROM users${where} ORDER BY created_at DESC, id DESC`,
      )
      .bind(...main.params)
      .all<ListingRow>();

    if (!terms || rawQuery === undefined) {
      return c.json({ users: found.results, count: found.results.length });
    }

    // A search. `matched_in` leaves SQL as a space separated string and goes
    // out as an array; each row is classified (exact / name / prefix /
    // substring) and the best come first, newest first among equals.
    if (found.results.length > 0) {
      const ranked = sortByMatchKind(
        found.results.map((row) => {
          const fromSql = splitMatchedIn(row.matched_in);
          return {
            ...row,
            // An exact hit the substring search did not itself see (a pasted
            // `@handle`) still says which identifier it is.
            matched_in: fromSql.length > 0 ? fromSql : exactColumns(rawQuery, row),
            match_kind: classifyStrictMatch(rawQuery, terms, row),
          };
        }),
      );
      return c.json({ users: ranked, count: ranked.length });
    }

    // Nothing matched. Offer the nearest accounts rather than an empty page
    // (typos, accents), from the same filters minus the search words. A second
    // statement over every account that passes the filters (about 600 today),
    // and only on a miss; the closeness itself is scored in code because SQLite
    // has no edit distance. Fields beyond the listing's are read (affiliation,
    // city, country) so a close match there is found, and dropped from the
    // answer.
    const near = filters();
    applyFilters(near);
    const nearWhere = near.conditions.length > 0 ? ` WHERE ${near.conditions.join(" AND ")}` : "";
    const candidates = await db
      .prepare(
        `SELECT ${[...LISTING_COLUMNS, ...NEAR_MISS_EXTRA_COLUMNS].join(", ")} FROM users${nearWhere} ORDER BY created_at DESC, id DESC`,
      )
      .bind(...near.params)
      .all<ListingRow & Record<(typeof NEAR_MISS_EXTRA_COLUMNS)[number], unknown>>();
    const close = closestAccounts(terms, candidates.results).map((row) =>
      Object.fromEntries(
        Object.entries(row).filter(
          ([key]) => !(NEAR_MISS_EXTRA_COLUMNS as readonly string[]).includes(key),
        ),
      ),
    );
    return c.json({ users: close, count: close.length });
  });

  /**
   * GET /admin/users/by-oidc-subject/:sub - the account that holds an OpenID Connect subject.
   * Owner only (ADR 0119, decision 5).
   *
   * The subject is the name a partner stores for an account, so the one thing an owner needs
   * from it is the reverse: a partner reports a `sub`, the owner learns which account it is. It
   * answers an id and whether the account is deleted, and nothing else about the person; the
   * owner follows the id with `GET /admin/users/by-id/:id`. A deleted account still resolves,
   * because its tombstone keeps the subject and a subject is never reused.
   *
   * Every other admin surface leaves the subject out (`USER_COLUMN_ROLES` classifies it `secret`),
   * so this is the only place it is ever an input and no place it is an output. A value that is
   * not the subject format is 400 and never reaches the database.
   */
  admin.get("/users/by-oidc-subject/:sub", ownerMiddleware, async (c) => {
    const sub = c.req.param("sub");
    if (!isOidcSubject(sub)) {
      return c.json(
        {
          error: "invalid_subject",
          message: "That is not an OpenID Connect subject (nmu_ and 32 lowercase hex characters).",
        },
        400,
      );
    }
    const holder = await holderOfOidcSubject(c.env.DB, sub);
    if (!holder) return c.json({ error: "subject_not_found" }, 404);
    return c.json(holder);
  });

  /**
   * GET /admin/users/:username - Get details for a specific user
   *
   * An explicit column list, never the whole row: this route used to select
   * every column and so returned `password_hash`, `verification_token` and the
   * encrypted AWS key pair to any admin (ADR 0096). Which columns are secrets
   * is classified once, in `USER_COLUMN_ROLES`.
   */
  admin.get("/users/:username", async (c) => {
    const username = c.req.param("username");
    const db = c.env.DB;

    const user = await db
      .prepare(
        `
    SELECT
      ${ADMIN_USER_NON_SECRET_SELECT},
      (SELECT COUNT(*) FROM datasets WHERE owner_user_id = u.id) as dataset_count,
      (SELECT COUNT(*) FROM tokens WHERE user_id = u.id AND revoked_at IS NULL) as active_tokens
    FROM users u
    WHERE u.username = ?
      AND u.deleted_at IS NULL
  `,
      )
      .bind(username)
      .first();

    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    return c.json({ user });
  });

  const roleChangeSchema = z.object({
    role: z.enum(["owner", "admin", "member"]),
  });

  /**
   * POST /admin/users/:username/role - Change a user's role (owner-only)
   */
  admin.post(
    "/users/:username/role",
    ownerMiddleware,
    zValidator("json", roleChangeSchema),
    async (c) => {
      const username = c.req.param("username");
      const { role: newRole } = c.req.valid("json");
      const db = c.env.DB;
      const requestingUser = c.get("user");

      // Cannot change own role (prevents owner self-demotion lockout)
      if (requestingUser.username === username) {
        return c.json({ error: "Cannot change your own role" }, 400);
      }

      // Find target user
      const target = await db
        .prepare(
          "SELECT id, username, role, status FROM users WHERE username = ? AND deleted_at IS NULL",
        )
        .bind(username)
        .first<{ id: number; username: string; role: string | null; status: string }>();

      if (!target) {
        return c.json({ error: "User not found" }, 404);
      }

      if (target.status !== "approved") {
        return c.json({ error: "User must be approved before role changes" }, 400);
      }

      const oldRole = parseRole(target.role, target.username);
      if (oldRole === null) {
        return c.json({ error: "Target user has invalid role configuration" }, 500);
      }

      if (oldRole === newRole) {
        return c.json({ error: `User already has role '${newRole}'` }, 409);
      }

      // Protect against removing the last owner
      if (oldRole === "owner" && newRole !== "owner") {
        const ownerCount = await db
          .prepare(
            "SELECT COUNT(*) as count FROM users WHERE role = 'owner' AND status = 'approved' AND deleted_at IS NULL",
          )
          .first<{ count: number }>();
        if (ownerCount && ownerCount.count <= 1) {
          return c.json({ error: "Cannot remove the last owner" }, 400);
        }
      }

      // Update role
      await db
        .prepare("UPDATE users SET role = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(newRole, target.id)
        .run();

      // On demotion, revoke tokens to force re-authentication
      const demoted = isDemotion(oldRole, newRole);
      let tokensRevoked = 0;
      let docsSessionsRevoked = 0;
      let tokenRevocationFailed = false;
      if (demoted) {
        try {
          // The docs credential goes too, and unlike the token revoke this is
          // not about forcing re-authentication. `/auth/docs/verify` re-reads
          // the role on every page view, so a demoted admin is already refused
          // -- what survived was the ROW, and a re-promotion inside the
          // session's eight hours handed the old cookie straight back to
          // whichever browser still held it. Same reasoning for the grant: it
          // is checked against the account, so it becomes spendable again the
          // moment the role does. App sessions are deliberately left alone; a
          // demoted account is still a legitimate user, and `resolveCookieUser`
          // re-reads its role per request. Private-site sessions are left alone
          // for the same reason: `resolvePrincipal` reports the live role on
          // every call (ADR 0079, `PRIVATE_REVOKE_ALL_SQL`). Compute is left alone for the same
          // kind of reason: a demoted person is still an account with a grant, pools and jobs
          // (`computeReleaseStatements` is for the two paths that end the whole account).
          //
          // The runners this person registered DO end (`runnerEndStatements`, portable compute D5):
          // registering one is an owner's act, so what only an owner holds goes with the standing, in
          // this batch. The third caller of that set, after `finalizeRevocation` and
          // `tombstoneUserCascade`; it goes LAST so the results read by position above do not shift.
          //
          // OpenID Connect grants are not ended here (ADR 0119 rule 12): a token carries no role and
          // no OIDC scope confers admin authority, so a demotion leaves nothing of theirs to
          // downgrade. `oidc-cascade-nonmembership.test.ts` holds that the rows survive; a
          // path that ENDS the credential (a revocation, a deletion) is in `OIDC_END_CALLERS`.
          const result = await db.batch([
            db
              .prepare(
                "UPDATE tokens SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL",
              )
              .bind(target.id),
            db.prepare(DOCS_REVOKE_ALL_SQL).bind(target.id),
            db.prepare(DOCS_GRANTS_PURGE_SQL).bind(target.id),
            // Support tickets and queue references go in the same batch (phase 3). An
            // owner demoted to admin still works ordinary tickets, so only the restricted
            // ones are released; any other demotion ends admin standing altogether.
            ...mailReleaseStatements(target.id, newRole === "admin" ? "restricted" : "all").map(
              (s) => db.prepare(s.sql).bind(...s.binds),
            ),
            ...runnerEndStatements(target.id, "role_demoted").map((s) =>
              db.prepare(s.sql).bind(...s.binds),
            ),
          ]);
          tokensRevoked = result[0]?.meta?.changes ?? 0;
          docsSessionsRevoked = result[1]?.meta?.changes ?? 0;
        } catch (error) {
          // The id as well as the handle: a username can be renamed or nulled,
          // and this line is the record of a demoted account that may still
          // hold a live token, docs session or runner registration. The batch is atomic, so a
          // failure here means NONE of its statements landed.
          console.error(
            `SECURITY: Failed to revoke credentials for demoted user ${username} (id=${target.id}):`,
            error,
          );
          tokenRevocationFailed = true;
        }
      }

      // Audit log (non-blocking)
      try {
        await auditLogStatement(db, {
          userId: requestingUser.id,
          action: "role_changed",
          resourceType: "user",
          resourceId: username,
          details: JSON.stringify({
            changed_by: requestingUser.username,
            old_role: oldRole,
            new_role: newRole,
            tokens_revoked: tokensRevoked,
            docs_sessions_revoked: docsSessionsRevoked,
            token_revocation_failed: tokenRevocationFailed,
          }),
        }).run();
      } catch (error) {
        console.error(
          `Failed to write audit log for role change ${username} ${oldRole}->${newRole}:`,
          error,
        );
      }

      const response: Record<string, unknown> = {
        message: `User ${username} role changed from '${oldRole}' to '${newRole}'`,
        user: { username, role: newRole },
      };
      if (demoted) {
        response.tokens_revoked = tokensRevoked;
      }
      if (tokenRevocationFailed) {
        response.warning =
          "Credential revocation failed. User may retain elevated session, tokens and runner registrations. Manually revoke tokens, and revoke runners with `nemar admin compute runners list` and `revoke`.";
      }

      return c.json(response);
    },
  );

  const kindChangeSchema = z.object({
    kind: accountKindSchema,
  });

  /**
   * POST /admin/users/:username/kind - Change a user's account kind
   * (owner only; epic #1272 phase 4, #1284; ADR 0048).
   *
   * Kinds are set only by an owner, never inferred. Mirrors the role route's
   * self-change guard (a demoted/re-kinded owner locking themselves out is
   * the same failure mode either way), but carries none of role's other
   * machinery: a kind change never revokes API keys, and there is no "last
   * owner" analog to protect. It does end one thing, and only when the account
   * moves AWAY FROM `person`: the OpenID Connect grants of the clients that sign
   * people in by `person_proven_orcid`, whose rule the account no longer meets
   * (`applyKindChange`, ADR 0119 rule 12).
   *
   * Every refusal below (except "not found", the generic 404 every
   * username-keyed admin route shares) answers `{ error: <code>, message }`
   * from the closed `accountKindErrorCodeSchema` vocabulary
   * (shared/contract/user.ts) -- `error` carries the code, `message` the
   * sentence a person reads, no separate `code` field (epic #1272 phase 4,
   * #1284 review).
   */
  admin.post(
    "/users/:username/kind",
    ownerMiddleware,
    zValidator("json", kindChangeSchema),
    async (c) => {
      const username = c.req.param("username");
      const { kind: newKind } = c.req.valid("json");
      const db = c.env.DB;
      const requestingUser = c.get("user");

      if (requestingUser.username === username) {
        return c.json(
          { error: "own_account", message: ACCOUNT_KIND_ERROR_MESSAGES.own_account },
          400,
        );
      }

      const target = await db
        .prepare(
          "SELECT id, username, account_kind, orcid_verified FROM users WHERE username = ? AND deleted_at IS NULL",
        )
        .bind(username)
        .first<{
          id: number;
          username: string;
          account_kind: AccountKind;
          orcid_verified: number;
        }>();

      if (!target) {
        return c.json({ error: "User not found" }, 404);
      }

      if (target.account_kind === newKind) {
        return c.json({ error: "same_kind", message: ACCOUNT_KIND_ERROR_MESSAGES.same_kind }, 409);
      }

      // An ORCID iD identifies a person (ADR 0043): a verified record is
      // proof of an individual's identity, and a service/test account has no
      // business holding proof of personhood. A person MAY lend a persona --
      // moving `person` -> `test`/`service` on an account with no verified
      // iD is fine -- but not one whose iD has already been proven.
      if (newKind !== "person" && flag(target.orcid_verified)) {
        return c.json(
          { error: "orcid_linked", message: ACCOUNT_KIND_ERROR_MESSAGES.orcid_linked },
          409,
        );
      }

      const applied = await applyKindChange(db, target, newKind);
      // A change away from person queued logouts in the same batch (a change that ended nothing queued
      // none, and this finds nothing due).
      deferLogoutDelivery(c.env, target.id, backgroundOf(c));

      if (!applied) {
        return c.json(
          {
            error: "kind_changed_concurrently",
            message: ACCOUNT_KIND_ERROR_MESSAGES.kind_changed_concurrently,
          },
          409,
        );
      }

      try {
        await auditLogStatement(db, {
          userId: requestingUser.id,
          action: "account_kind_changed",
          resourceType: "user",
          resourceId: username,
          details: JSON.stringify({
            changed_by: requestingUser.username,
            from: target.account_kind,
            to: newKind,
          }),
        }).run();
      } catch (error) {
        console.error(
          `Failed to write audit log for kind change ${username} ${target.account_kind}->${newKind}:`,
          error,
        );
      }

      return c.json({
        message: `User ${username} account kind changed from '${target.account_kind}' to '${newKind}'`,
        user: { username, account_kind: newKind },
      });
    },
  );

  /**
   * POST /admin/approve/:username - Approve a user (the token is made at sign-in, not here)
   *
   * Only reaches accounts that have a username, i.e. CLI signups. Web/ORCID
   * signups have username = NULL (migration 0026) and are approved via
   * POST /admin/approve/by-id/:id below (#1012).
   */
  admin.post("/approve/:username", async (c) => {
    const username = c.req.param("username");
    const db = c.env.DB;

    // Find user
    const user = await db
      .prepare(
        `SELECT ${APPROVABLE_USER_COLUMNS} FROM users WHERE username = ? AND deleted_at IS NULL`,
      )
      .bind(username)
      .first<ApprovableUserRow>();

    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    if (user.status === "approved") {
      // An approved row that never got the grant is the #1249 shape; repair it
      // instead of 409ing an admin into a dead end (ADR 0040).
      if (!user.service_access) return regrantUploadAccess(c, user);
      return c.json({ error: "User already approved" }, 409);
    }

    if (!isApprovable(user)) {
      return c.json(
        {
          error: "User is not eligible for approval",
          status: user.status,
          message: ineligibilityMessage(user),
        },
        400,
      );
    }

    // Note: Per-user IAM credentials are no longer created. S3 access is now
    // managed through backend-scoped credentials (presigned URLs and STS tokens).
    // The D1 user_s3_permissions table is the sole authorization source.

    return finalizeApproval(c, user);
  });

  /**
   * POST /admin/approve/by-id/:id - Approve a user by their stable numeric id.
   *
   * Exists because web/ORCID signups have username = NULL by design
   * (migration 0026), so the username-keyed route above can never address
   * them (#1012). Mirrors DELETE /admin/users/by-id/:id, which is id-keyed
   * for the same reason. Works for any account kind — a CLI user can be
   * approved by id too — with identical status gating: `verified` and
   * `revoked` always, plus `pending` for ORCID-verified web signups (ORCID
   * is the identity proof; the collected email is deliberately unverified).
   *
   * Since ADR 0040 phase 2 an ORCID sign-up lands at `pending` and reaches
   * `verified` by confirming its email — nothing auto-approves any more — so
   * this route is how EVERY web account gets upload access, not the exception
   * it was under migration 0062's auto-approval.
   */
  admin.post("/approve/by-id/:id", async (c) => {
    const db = c.env.DB;

    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isInteger(id) || id <= 0 || id === SYSTEM_USER_ID) {
      return c.json({ error: "Invalid user id" }, 400);
    }

    const user = await db
      .prepare(`SELECT ${APPROVABLE_USER_COLUMNS} FROM users WHERE id = ? AND deleted_at IS NULL`)
      .bind(id)
      .first<ApprovableUserRow>();

    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    if (user.status === "approved") {
      // Same repair path as the username route above (ADR 0040).
      if (!user.service_access) return regrantUploadAccess(c, user);
      return c.json({ error: "User already approved" }, 409);
    }

    if (!isApprovable(user)) {
      return c.json(
        {
          error: "User is not eligible for approval",
          status: user.status,
          message: ineligibilityMessage(user),
        },
        400,
      );
    }

    return finalizeApproval(c, user);
  });

  /**
   * POST /admin/users/by-id/:id/verify - an owner marks a `pending` account's
   * email as verified and moves it to `verified` (the base tier).
   *
   * The recovery for an account the inbox flow cannot reach, so an owner does
   * not edit the database by hand. It is the SAME transition as the code flow
   * (`applyEmailVerification`), so the status and the flag move together and
   * the migration 0096 guard is satisfied. It grants nothing above the base
   * tier: `service_access` still has one writer, admin approval. Owner only,
   * because it asserts an inbox the person did not prove.
   *
   * Two audit rows, on purpose: `applyEmailVerification` writes the
   * `email_verified` transition (actor = the verified user, `via` says
   * `owner_override`), and the `email_verified_by_owner` row below is the only
   * place the OWNER appears. No admin notification mail: the owner is acting
   * directly, unlike the two flows where the person verified themselves.
   */
  admin.post("/users/by-id/:id/verify", ownerMiddleware, async (c) => {
    const db = c.env.DB;
    const owner = c.get("user");

    const id = Number.parseInt(c.req.param("id") as string, 10);
    if (!Number.isInteger(id) || id <= 0 || id === SYSTEM_USER_ID) {
      return c.json({ error: "Invalid user id" }, 400);
    }

    const user = await db
      .prepare("SELECT id, status FROM users WHERE id = ? AND deleted_at IS NULL")
      .bind(id)
      .first<{ id: number; status: string }>();
    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }
    if (user.status !== "pending") {
      return c.json(
        {
          error: "User is not pending",
          status: user.status,
          message:
            "Only a pending account can be force-verified; approve or revoke handles the other tiers.",
        },
        409,
      );
    }

    const { promoted } = await applyEmailVerification(db, id, "owner_override");
    if (!promoted) {
      // Lost a race with the owner's own verification or a revoke.
      return c.json({ error: "User is not pending" }, 409);
    }

    // Written AFTER the promotion committed, so the failure is logged and never
    // propagated: the same shape as finalizeApproval's user_approved row. A 500
    // here would tell the owner their completed action failed and send them
    // into a retry that now 409s. What a failure costs: the account IS verified
    // and its `email_verified` row (via `owner_override`) still stands, but
    // nothing records WHICH owner did it, which is why the log line carries the
    // owner id for the operator to reconcile by hand.
    try {
      await auditLogStatement(db, {
        userId: owner.id,
        action: "email_verified_by_owner",
        resourceType: "user",
        resourceId: String(id),
        details: JSON.stringify({ from: "pending", to: "verified" }),
      }).run();
    } catch (err) {
      console.error(
        `AUDIT GAP: email_verified_by_owner row not written for id=${id} by owner id=${owner.id} (the verification DID commit):`,
        err,
      );
    }

    return c.json({ message: `User id ${id} verified`, user: { id, status: "verified" } });
  });

  /**
   * POST /admin/revoke/:username - Revoke a user's access.
   *
   * Only reaches accounts that have a username, i.e. CLI signups. Web/ORCID
   * signups have username = NULL (migration 0026) and are revoked via
   * POST /admin/revoke/by-id/:id below.
   */
  admin.post("/revoke/:username", async (c) => {
    const user = await c.env.DB.prepare(
      `SELECT ${REVOCABLE_USER_COLUMNS} FROM users WHERE username = ? AND deleted_at IS NULL`,
    )
      .bind(c.req.param("username"))
      .first<RevocableUserRow>();

    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    return finalizeRevocation(c, user);
  });

  /**
   * POST /admin/revoke/by-id/:id - Revoke a user's access by numeric id.
   *
   * The mirror of POST /admin/approve/by-id/:id, and it exists for the same
   * reason (#1012): a web/ORCID signup has username = NULL by design
   * (migration 0026), so the username-keyed route above can never address one.
   * Approval could therefore grant upload access to an account nothing could
   * take it back from, which ADR 0040 does not allow to stand: approval is the
   * single writer of `service_access` and revoke is its only eraser, so every
   * account the one reaches the other has to reach as well.
   *
   * Works for any account kind, exactly like the approve twin -- a CLI user
   * can be revoked by id too -- and shares its whole implementation, so the
   * two addressing modes cannot come apart.
   */
  admin.post("/revoke/by-id/:id", async (c) => {
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isInteger(id) || id <= 0 || id === SYSTEM_USER_ID) {
      return c.json({ error: "Invalid user id" }, 400);
    }

    const user = await c.env.DB.prepare(
      `SELECT ${REVOCABLE_USER_COLUMNS} FROM users WHERE id = ? AND deleted_at IS NULL`,
    )
      .bind(id)
      .first<RevocableUserRow>();

    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    return finalizeRevocation(c, user);
  });

  /**
   * DELETE /admin/users/by-id/:id - Tombstone (soft-delete) a user. Owner-only.
   *
   * Keyed by integer id because web signups have username = NULL (migration 0026).
   * This is a soft delete, NOT a hard DELETE: the row is kept (so its id is never
   * reused and audit_log / ownership references stay valid), but the PII columns
   * are masked, `deleted_at` is stamped, and all credentials are revoked. The
   * masked email is a collision-safe `deleted+<id>@deleted.invalid` placeholder
   * keyed on the PK, which frees the original email/username/github for a future
   * re-signup while satisfying the UNIQUE constraints. `deleted_at` is the
   * soft-delete discriminator every auth/list query filters on; status is also
   * flipped to 'revoked' so existing status-pinned queries treat the row as dead.
   *
   * Guards: never the system sentinel (id <= 0), never self, never the last owner.
   * Idempotent: re-deleting an already-tombstoned user is a 200 no-op.
   *
   * Keyed `by-id` (not :username) so it can address web signups (NULL username)
   * and so it can never be confused with the username-keyed GET/POST user routes.
   */
  admin.delete("/users/by-id/:id", ownerMiddleware, async (c) => {
    const db = c.env.DB;
    const adminUser = c.get("user");

    const id = Number.parseInt(c.req.param("id") as string, 10);
    // Reject non-positive ids AND the system sentinel in one guard. (id <= 0
    // already covers SYSTEM_USER_ID = -1 today; the explicit term keeps the guard
    // correct if the sentinel is ever made a positive value.)
    if (!Number.isInteger(id) || id <= 0 || id === SYSTEM_USER_ID) {
      return c.json({ error: "Invalid or non-deletable user id" }, 400);
    }
    if (id === adminUser.id) {
      return c.json({ error: "Cannot delete your own account" }, 400);
    }

    const target = await db
      .prepare(
        `SELECT id, username, email, github_username, role, status, deleted_at,
              aws_iam_username, aws_access_key_id_encrypted
       FROM users WHERE id = ?`,
      )
      .bind(id)
      .first<{
        id: number;
        username: string | null;
        email: string | null;
        github_username: string | null;
        role: string | null;
        status: string;
        deleted_at: string | null;
        aws_iam_username: string | null;
        aws_access_key_id_encrypted: string | null;
      }>();

    if (!target) {
      return c.json({ error: "User not found" }, 404);
    }

    // Idempotent: already tombstoned -> 200 no-op (no re-mask, no error).
    if (target.deleted_at) {
      return c.json({ deleted: true, already_deleted: true, id: target.id });
    }

    // Last-owner protection (a deleted owner must not strand the org without one).
    if (target.role === "owner") {
      const owners = await db
        .prepare(
          "SELECT COUNT(*) as count FROM users WHERE role = 'owner' AND status = 'approved' AND deleted_at IS NULL",
        )
        .first<{ count: number }>();
      if (owners && owners.count <= 1) {
        return c.json({ error: "Cannot delete the last owner" }, 400);
      }
    }

    // Capture the github handle + email BEFORE masking (masking nulls/rewrites
    // them). github is needed for collaborator removal; email is used ONLY to
    // expire outstanding login codes (auth_codes is keyed by the original email).
    // Neither is stored anywhere afterward — a tombstone truly erases the PII.
    const originalGithub = target.github_username;
    const originalEmail = target.email;

    // IAM cleanup if (legacy) per-user IAM credentials exist. It never blocks the delete, and what it
    // leaves behind is recorded BEFORE the tombstone (#1267): the mask nulls `aws_iam_username`, so a
    // record written after it could be lost with the only copy of the name. If the record cannot be
    // written the delete stops here with the row intact, and a retry is clean. A retry after a failed
    // tombstone finds the open record for the same IAM user and adds no second one (the insert is
    // conditional, and a partial unique index holds the same rule).
    const iam = await attemptIamCleanup(c.env, target);
    const iamWarning: string | null = iam.kind === "pending" ? iam.detail : null;
    let iamPendingId: number | null = null;
    let iamCleanupNote: string | null = null;
    if (iam.kind === "pending") {
      try {
        await iamCleanupInsert(db, id, "delete", iam).run();
        iamPendingId =
          (await iamCleanupOpenId(db, id, iam.iamUsername).first<{ id: number }>())?.id ?? null;
        if (iamPendingId === null) throw new Error("the record was not found after its insert");
      } catch (error) {
        console.error(`[delete-user] IAM cleanup record not written for id=${id}:`, error);
        return c.json(
          {
            error:
              "The pending IAM cleanup could not be recorded; user was NOT deleted. Retry or contact an operator.",
            detail: errorMessage(error),
          },
          500,
        );
      }
      // The record id, not the IAM user name: the name embeds the username this delete erases.
      console.error(
        `[delete-user] IAM cleanup pending (${iam.reason}) for id=${id}, record ${iamPendingId}: ${iam.detail}`,
      );
    } else if (iam.kind === "cleaned" && target.aws_iam_username) {
      // This run's cleanup completed, but an earlier attempt (a delete whose tombstone failed, or a
      // revoke) may have left an open record for the same IAM user. It is not closed here: closing a
      // record is an owner's statement. Its id is returned so that owner knows to make it. A failed
      // lookup costs the note, never the delete.
      try {
        iamPendingId =
          (await iamCleanupOpenId(db, id, target.aws_iam_username).first<{ id: number }>())?.id ??
          null;
      } catch (error) {
        console.error(`[delete-user] open IAM cleanup record lookup failed for id=${id}:`, error);
      }
      if (iamPendingId !== null) {
        iamCleanupNote =
          "This run's IAM cleanup completed. The record is from an earlier attempt and stays open until an owner resolves it.";
      }
    }

    // The GitHub work this delete leaves is recorded BEFORE the tombstone, for the reason the IAM
    // record is: the tombstone's batch deletes the collaborator rows and masks the handle, so a
    // record written after it would have nothing to read. One `github_removals_owed` record per
    // repository the account touches, with the handle captured above. If the records cannot be
    // written the delete stops here with the row intact, and a retry is clean (an open record is
    // never written twice). The tombstone's own batch is not touched, and stays this route's
    // first batch: the statements run one by one, and a failure withdraws what the first wrote.
    const withdrawOwedRecords = async () => {
      // The account still stands with its grants, so nothing is owed: withdraw the records this
      // call wrote and nothing has worked on. Best-effort. One left behind removes nothing while
      // the grant row or the approved account stands: the owed work closes it as superseded
      // without asking GitHub (services/github-removals-owed.ts). The retry of this delete
      // rewrites it, and writes no second one.
      try {
        await db
          .prepare(
            "DELETE FROM github_removals_owed WHERE user_id = ? AND source = 'delete' AND done_at IS NULL AND attempts = 0",
          )
          .bind(id)
          .run();
      } catch (cleanupError) {
        console.error(
          `[delete-user] owed GitHub records not withdrawn for id=${id}:`,
          cleanupError,
        );
      }
    };
    try {
      for (const statement of owedStatementsForAccount(db, id, originalGithub, "delete")) {
        await statement.run();
      }
    } catch (error) {
      console.error(`[delete-user] GitHub removal records not written for id=${id}:`, error);
      await withdrawOwedRecords();
      return c.json(
        {
          error:
            "The GitHub removals this delete owes could not be recorded; user was NOT deleted. Retry or contact an operator.",
          detail: errorMessage(error),
        },
        500,
      );
    }

    // PII mask + tombstone + credential revocation: one transaction, shared with the scheduled
    // sweep of the live-test accounts through tombstoneUserCascade (db/user-tombstone.ts), which
    // says why it is a single batch and what each statement ends. A failure rolls back
    // atomically and is reported as a clear 500 so the caller knows the user was NOT deleted
    // and can retry (idempotent).
    let tokensRevoked: number;
    let sessionsRevoked: number;
    try {
      ({ tokensRevoked, sessionsRevoked } = await tombstoneUserCascade(db, id, originalEmail));
    } catch (error) {
      console.error(`[delete-user] tombstone batch failed for id=${id}:`, error);
      await withdrawOwedRecords();
      return c.json(
        {
          error:
            "Tombstone transaction failed; user was NOT deleted. Retry or contact an operator.",
          detail: errorMessage(error),
        },
        500,
      );
    }

    // The clients that registered a logout address were queued inside the tombstone's batch; the first
    // attempt is made after the response, and the tick retries what it leaves.
    deferLogoutDelivery(c.env, id, backgroundOf(c));

    // The NEMAR-side grants are gone with the tombstone; now GitHub (mirrors revoke): remove the
    // collaborator and cancel every invitation, bounded, never failing the delete. What is not
    // finished stays on the record.
    const github = await endGithubAccess(c.env, db, id, `id=${id}`);
    const reposRemoved = github.done;

    // Audit log (audit_log.user_id has no cascade, so the row survives). resource_id
    // is the non-PII integer id and details carries NO original username/email —
    // the whole point of the tombstone is to erase that PII (see migration 0037).
    // A failed audit write must NOT 500 the already-committed tombstone (that would
    // mislead the caller into thinking the delete failed); log the gap instead.
    try {
      await auditLogStatement(db, {
        userId: adminUser.id,
        action: "user_deleted",
        resourceType: "user",
        resourceId: String(id),
        details: JSON.stringify({
          // Non-PII actor id (the row's user_id is the same); avoids retaining the
          // admin's username if they are themselves tombstoned later.
          deleted_by_id: adminUser.id,
          tokens_revoked: tokensRevoked,
          sessions_revoked: sessionsRevoked,
          repos_removed: reposRemoved,
          // Repository names and reasons only: never a login.
          owed: github.owed,
          masked: true,
        }),
      }).run();
    } catch (error) {
      console.error(
        `[delete-user] audit_log insert failed for id=${id} (tombstone committed):`,
        error,
      );
    }

    return c.json({
      deleted: true,
      id: target.id,
      steps: {
        tokens_revoked: tokensRevoked,
        sessions_revoked: sessionsRevoked,
        collaborators_cleared: true,
        s3_perms_cleared: true,
        github_repos_removed: reposRemoved,
        owed: github.owed.length > 0 ? github.owed : undefined,
        iam_warning: iamWarning ?? undefined,
        iam_cleanup_pending_id: iamPendingId ?? undefined,
        iam_cleanup_note: iamCleanupNote ?? undefined,
      },
      masked: true,
    });
  });

  /**
   * POST /admin/regenerate-iam/:username - Deprecated
   *
   * Per-user IAM credentials are no longer used. S3 access is managed through
   * backend-scoped credentials (presigned URLs and STS tokens). The D1
   * user_s3_permissions table is the sole authorization source.
   */
  admin.post("/regenerate-iam/:username", async (c) => {
    return c.json(
      {
        message:
          "IAM credential regeneration is no longer needed. S3 access is managed through backend-scoped credentials.",
        status: "deprecated",
      },
      410,
    );
  });

  /**
   * GET /admin/stats - Get system statistics
   */
  admin.get("/stats", async (c) => {
    const db = c.env.DB;

    const stats = await db
      .prepare(
        `
    SELECT
      (SELECT COUNT(*) FROM users WHERE deleted_at IS NULL) as total_users,
      (SELECT COUNT(*) FROM users WHERE status = 'pending' AND deleted_at IS NULL) as pending_users,
      (SELECT COUNT(*) FROM users WHERE status = 'verified' AND deleted_at IS NULL) as verified_users,
      (SELECT COUNT(*) FROM users WHERE status = 'approved' AND deleted_at IS NULL) as approved_users,
      (SELECT COUNT(*) FROM users WHERE status = 'revoked' AND deleted_at IS NULL) as revoked_users,
      -- total_datasets counts real managed datasets only; folded legacy
      -- catalog rows (owner = SYSTEM_USER_ID, #646) are reported separately so
      -- the headline count isn't inflated by the ~180 folded legacy catalog rows.
      (SELECT COUNT(*) FROM datasets WHERE owner_user_id != ${SYSTEM_USER_ID}) as total_datasets,
      (SELECT COUNT(*) FROM datasets WHERE owner_user_id = ${SYSTEM_USER_ID}) as catalog_datasets,
      (SELECT COUNT(*) FROM tokens WHERE revoked_at IS NULL) as active_tokens
  `,
      )
      .first();

    return c.json({ stats });
  });

  /**
   * GET /admin/audit - Get audit log
   */
  admin.get("/audit", async (c) => {
    const limit = Number.parseInt(c.req.query("limit") || "50", 10);
    const offset = Number.parseInt(c.req.query("offset") || "0", 10);
    const db = c.env.DB;

    const logs = await db
      .prepare(
        `
    SELECT
      a.*,
      u.username as actor_username
    FROM audit_log a
    LEFT JOIN users u ON a.user_id = u.id
    ORDER BY a.timestamp DESC
    LIMIT ? OFFSET ?
  `,
      )
      .bind(limit, offset)
      .all();

    return c.json({
      logs: logs.results,
      count: logs.results.length,
    });
  });

  // ============================================================================
  // Email Notification Preferences
  // ============================================================================

  const emailPreferencesSchema = z.object({
    user_approval: z.boolean().optional(),
    publication_request: z.boolean().optional(),
    /** #1409: findings from the anonymity sweep on an anonymous deposit. */
    dataset_anonymity: z.boolean().optional(),
    /** Epic #1610 phase 5 (ADR 0088): the identifier sweep's weekly report. */
    identifier_sweep: z.boolean().optional(),
    /** Epic #1893 phase 3 (ADR 0112): support tickets assigned, unassigned or escalated to you. */
    support_tickets: z.boolean().optional(),
    /** Epic #2021 phase D1 (ADR 0118): a person asked for compute access. */
    compute_requests: z.boolean().optional(),
    /** #2497 (ADR 0145): bucket-policy near-cap, full and incomplete-rollback alerts. */
    storage_alerts: z.boolean().optional(),
    /** The local MeSH mirror is empty, stale, cannot check NLM, or refused NLM's newest file. */
    mesh_alerts: z.boolean().optional(),
    /** Epic #2260 (ADR 0132): the community categories a person may turn off. */
    news: z.boolean().optional(),
    rfcs: z.boolean().optional(),
    maintenance: z.boolean().optional(),
    // Accepted by the schema ONLY so the handler can refuse them by name instead of silently
    // dropping them: `announcements` was split into the three keys above (migration 0146), and a
    // recall has no switch.
    announcements: z.unknown().optional(),
    recall: z.unknown().optional(),
  });

  /** The preferences a caller may see for `target`: all of them, or the community ones only. */
  function preferencesView(prefs: EmailPreferences, communityOnly: boolean) {
    return communityOnly
      ? communityPreferencesView(prefs)
      : { ...prefs, recall: RECALL_PREFERENCE };
  }

  /**
   * GET /admin/email-preferences[?user=<username>] - Get email notification
   * preferences for the caller, or for another user via `?user=` (an owner sees
   * every key; an admin sees another account's community categories only).
   * `recall` is always `{on: true, locked: true}`: it is not stored.
   */
  admin.get("/email-preferences", async (c) => {
    const user = c.get("user");
    const db = c.env.DB;
    const target = await resolveEmailPrefsTarget(db, user, c.req.query("user"));
    if ("error" in target) return c.json({ error: target.error }, target.status);

    const prefs = await loadEmailPreferences(db, target.id);
    if (!prefs) {
      return c.json({ error: "User not found" }, 404);
    }

    const communityOnly = target.id !== user.id && user.role !== "owner";
    return c.json({
      ...preferencesView(prefs, communityOnly),
      username: target.username,
    });
  });

  /**
   * PUT /admin/email-preferences[?user=<username>] - Update email notification
   * preferences for the caller, or for another user via `?user=`.
   *
   * An owner or admin may turn a community category (news, rfcs, maintenance) on or off for
   * another account (ADR 0132); another account's admin alerts are the owner's to change. A
   * recall cannot be set, and `announcements` is retired: both are refused by name. Every change
   * to a community category is audited (`mail_category_changed`), in the same batch as the write.
   */
  admin.put("/email-preferences", zValidator("json", emailPreferencesSchema), async (c) => {
    const user = c.get("user");
    const db = c.env.DB;
    const body = c.req.valid("json");

    if (body.announcements !== undefined) {
      return c.json(
        {
          error: "announcements_retired",
          message:
            "The announcements preference was split into news, rfcs and maintenance. Send those instead.",
        },
        400,
      );
    }
    if (body.recall !== undefined) {
      return c.json({ error: "recall_cannot_be_turned_off", message: mailRecallWhy() }, 400);
    }

    const target = await resolveEmailPrefsTarget(db, user, c.req.query("user"));
    if ("error" in target) return c.json({ error: target.error }, target.status);

    const crossAccount = target.id !== user.id;
    const communityOnly = crossAccount && user.role !== "owner";
    if (communityOnly && ADMIN_ALERT_CATEGORIES.some((key) => body[key] !== undefined)) {
      return c.json({ error: COMMUNITY_ONLY_REFUSAL }, 403);
    }

    // ONLY the keys the request names are written, as a per-key json_set evaluated when the
    // statement runs (saveEmailPreferences): reading the blob here and writing all of it back
    // would revert a concurrent write to any other key, and diff the audit against a stale copy.
    const changes: Partial<EmailPreferences> = {};
    for (const key of [...ADMIN_ALERT_CATEGORIES, ...COMMUNITY_MAIL_CATEGORIES]) {
      const value = body[key];
      if (value !== undefined) changes[key] = value;
    }

    const applied = await saveEmailPreferences(db, {
      targetId: target.id,
      targetUsername: target.username,
      actorId: user.id,
      changes,
      via: crossAccount ? "admin" : "self",
    });
    if (!applied) return c.json({ error: "User not found" }, 404);

    // Answer with what is stored now, which includes any concurrent write, not with a guess.
    const prefs = await loadEmailPreferences(db, target.id);
    if (!prefs) return c.json({ error: "User not found" }, 404);
    return c.json({
      ...preferencesView(prefs, communityOnly),
      username: target.username,
    });
  });

  // ============================================================================
  // Broadcast Emails
  // ============================================================================

  /**
   * POST /admin/notify - Send broadcast email to a user group or single user.
   *
   * Group send: { to: 'all'|'admins'|'members', category: 'news'|'rfcs'|'maintenance'|'recall', ... }
   * Per-user send: { user: '<username>', ... }
   *
   * 'to' and 'user' are mutually exclusive. A group send MUST name a category (epic #2260 phase 3:
   * services/category-broadcast.ts holds the rules, including the owner-only recall); the old
   * uncategorized group send, which keyed off the retired `announcements` preference, is gone.
   * Per-user sends ignore the community mail preferences (these are direct admin transactional
   * messages, not broadcasts) but still require an approved account with an
   * email on file, and take no category. Audit log records the recipient as `user:<username>` so the
   * group/transactional distinction is queryable post-hoc.
   */
  admin.post("/notify", zValidator("json", broadcastRequestSchema), async (c) => {
    const user = c.get("user");
    const db = c.env.DB;
    const body = c.req.valid("json");

    // Per-user transactional path
    if (body.user) {
      // Direct contact carries no category: no footer link, no one-click headers, no recall rules.
      if (
        body.category !== undefined ||
        body.recall_reference !== undefined ||
        body.confirm_recall !== undefined
      ) {
        return c.json(
          {
            error: "category_not_allowed",
            message:
              "A per-user send is direct contact and takes no category, recall reference or confirmation.",
          },
          400,
        );
      }
      const lookup = await getBroadcastRecipientByUsername(db, body.user);
      if (!lookup.ok) {
        switch (lookup.error) {
          case "not_found":
            return c.json({ error: `User not found: ${body.user}` }, 404);
          case "not_approved":
            return c.json({ error: `User '${body.user}' is not approved` }, 400);
          case "no_email":
            return c.json({ error: `User '${body.user}' has no email on file` }, 400);
          default: {
            const _exhaustive: never = lookup.error;
            return c.json({ error: `Cannot send to '${body.user}': ${_exhaustive}` }, 400);
          }
        }
      }

      const auditGroup: RecipientGroupOrUser = `user:${lookup.username}`;

      if (body.dry_run) {
        return c.json({
          dry_run: true,
          recipient_group: auditGroup,
          recipient_count: 1,
          recipients: [lookup.email],
        });
      }

      const { fromEmail, replyTo, isDev } = resolveEmailConfig(c.env);
      const result = await sendBroadcast(
        db,
        fromEmail,
        {
          sentById: user.id,
          group: auditGroup,
          subject: body.subject,
          bodyMarkdown: body.body,
          recipients: [lookup.email],
        },
        replyTo,
        isDev,
        c.env,
      );

      if (result.error === "email_service_unconfigured") {
        return c.json({ error: "email_service_unconfigured" }, 500);
      }
      return c.json(result);
    }

    // Group broadcast path: a category decides the audience, the sender and the footer.
    const answer = await handleCategorizedNotify(db, c.env, user, {
      to: body.to as MailRecipientGroup,
      category: body.category,
      subject: body.subject,
      body: body.body,
      recallReference: body.recall_reference,
      confirmRecall: body.confirm_recall,
      allowRepeat: body.allow_repeat,
      dryRun: body.dry_run,
    });
    return c.json(answer.body, answer.status);
  });

  /**
   * GET /admin/notify/:id - Progress of one announcement.
   *
   * A queued announcement (epic #1893 phase 2) finishes after the POST has answered: the
   * consumer writes one outcome per message to the audit row. `unknown_count` is sends whose
   * outcome the provider never confirmed (a timeout, an internal error); they are not retried
   * because a retry could deliver twice. `skipped_count` is recipients left unsent on purpose
   * (the account went away, its address changed or it switched the category off after the
   * announcement was queued); they are not failures, and they count toward `done`.
   * `failed_recipients` holds the redacted addresses the
   * row stores, never full ones.
   */
  admin.get("/notify/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id < 1) {
      return c.json({ error: "Invalid broadcast id" }, 400);
    }
    const row = await c.env.DB.prepare(
      `SELECT id, status, subject, recipient_group, category, recall_reference, queued_count,
              delivered_count, failure_count, unknown_count, skipped_count, failed_recipients, sent_at
         FROM broadcast_emails WHERE id = ?`,
    )
      .bind(id)
      .first<{
        id: number;
        status: string;
        subject: string;
        recipient_group: string;
        category: string | null;
        recall_reference: string | null;
        queued_count: number;
        delivered_count: number;
        failure_count: number;
        unknown_count: number;
        skipped_count: number;
        failed_recipients: string | null;
        sent_at: string;
      }>();
    if (!row) return c.json({ error: "Broadcast not found" }, 404);

    let failed: unknown = [];
    try {
      failed = JSON.parse(row.failed_recipients ?? "[]");
    } catch {
      failed = [];
    }
    return c.json({
      id: row.id,
      status: row.status,
      subject: row.subject,
      recipient_group: row.recipient_group,
      // null: a send from before the categories (epic #2260); recall_reference only on a recall.
      category: row.category,
      recall_reference: row.recall_reference,
      queued_count: row.queued_count,
      delivered_count: row.delivered_count,
      failure_count: row.failure_count,
      unknown_count: row.unknown_count,
      skipped_count: row.skipped_count,
      failed_recipients: Array.isArray(failed) ? failed : [],
      sent_at: row.sent_at,
    });
  });

  // ---------------------------------------------------------------------------
  // Test-only fixtures
  // ---------------------------------------------------------------------------

  const seedWebUserSchema = z.object({
    // Shared field: normalises BEFORE validating, so a pasted address with
    // surrounding whitespace seeds a row rather than 400ing (ADR 0043).
    email: emailFieldSchema,
    // Optional. Defaults to 'pending' to mirror what the legacy
    // INSERT-OR-IGNORE produced. The cookie-auth tests (#572) seed a
    // signed-in tier directly; since ADR 0040 phase 2 the cookie path in
    // authMiddleware accepts 'verified' as well as 'approved', so either
    // works for a fixture that only needs to authenticate.
    status: z.enum(["pending", "verified", "approved", "revoked"]).optional(),
    // Optional. Defaults to 'person' (the column's own default). Lets route
    // tests seed a service/test fixture directly rather than seeding a
    // person and then calling the kind route (epic #1272 phase 4, #1284;
    // ADR 0048).
    kind: accountKindSchema.optional(),
    // Optional profile columns (#910) so the passwordless suite can
    // assert a populated /auth/me payload, not just the all-null
    // default. Applied via UPDATE after the insert, so they also stick
    // on a pre-existing fixture row.
    profile: z
      .object({
        given_name: z.string().max(200).optional(),
        family_name: z.string().max(200).optional(),
        // Shared iD validator, not a bare length check: `max(19)` accepted
        // any 19-character string as an ORCID, which is how a fixture row
        // could carry an iD the rest of the system would never accept.
        // Canonicalised the same way every real write is (ADR 0043), so a
        // fixture cannot seed a row shape the production paths can no longer
        // produce -- a lowercase `x` check digit or an `@handle`.
        orcid: z
          .preprocess((v) => (typeof v === "string" ? (normalizeOrcid(v) ?? v) : v), orcidIdSchema)
          .optional(),
        orcid_verified: z.boolean().optional(),
        github_username: z
          .preprocess(
            (v) => (typeof v === "string" ? normalizeGithubHandle(v) : v),
            z.string().max(39),
          )
          .optional(),
        city: z.string().max(200).optional(),
        country: z.string().max(200).optional(),
        affiliation: z.string().max(300).optional(),
      })
      .optional(),
  });

  /**
   * POST /admin/test-fixtures/seed-web-user
   *
   * Inserts a minimal users row (`signup_source='web'`, default
   * `status='pending'`) for the passwordless email-code flow tests.
   * Exists because #595 made `/auth/code/request` a no-op for
   * unregistered emails; the live-API test suite for #569 now needs to
   * pre-seed a row before each happy-path case instead of relying on the
   * old INSERT-OR-IGNORE behaviour. The optional `status` field also lets
   * the #572 cookie-auth tests bypass the admin-approval ceremony for a
   * synthetic web-only account.
   *
   * Guarded two ways:
   *   1. Must be a non-production Worker. `isNonProductionEnv` is fail-closed
   *      (an unset/typo'd ENVIRONMENT is treated as production), so
   *      api.nemar.org 403s even if the binding is missing.
   *   2. The route inherits `adminMiddleware`, so only admin/owner tokens
   *      can call it even in dev.
   *
   * Returns `{ user: { id, email, status } }`. Idempotent: a subsequent
   * call for the same email returns the existing row's id and updates
   * the status if requested, instead of 409'ing — saves test teardown.
   */
  admin.post("/test-fixtures/seed-web-user", zValidator("json", seedWebUserSchema), async (c) => {
    if (!isNonProductionEnv(c.env)) {
      return c.json({ error: "Not available in production" }, 403);
    }
    const { email, status, kind, profile } = c.req.valid("json");
    const desiredStatus = status ?? "pending";
    const db = c.env.DB;

    try {
      await db
        .prepare("INSERT OR IGNORE INTO users (email, status, signup_source) VALUES (?, ?, 'web')")
        .bind(email, desiredStatus)
        .run();

      // If the caller asked for a specific status and the row pre-existed
      // with a different value, bring it in line so the fixture is
      // deterministic across reruns. Idempotent for the common case
      // where the row already has the desired status.
      if (status) {
        const upd = await db
          // A pending fixture is unverified (migration 0096 refuses the pair).
          .prepare(
            "UPDATE users SET status = ?, email_verified = CASE WHEN ? = 'pending' THEN 0 ELSE email_verified END WHERE email = ?",
          )
          .bind(desiredStatus, desiredStatus, email)
          .run();
        // Defend against a silent status mismatch: if the UPDATE matched
        // 0 rows (e.g., the email normalised differently between the
        // INSERT and UPDATE), the caller would silently get back a row
        // with the pre-existing status and the dependent tests would
        // 401 with a confusing "user is pending" failure mode rather
        // than a clear seed error. Surface it loudly here.
        if ((upd.meta?.changes ?? 0) === 0) {
          console.error("[seed-web-user] UPDATE matched 0 rows for email", email);
          return c.json({ error: "Failed to set requested status; row missing post-insert" }, 500);
        }
      }

      // Same idempotent-UPDATE shape as `status` above (epic #1272 phase 4,
      // #1284; ADR 0048).
      if (kind) {
        const upd = await db
          .prepare("UPDATE users SET account_kind = ? WHERE email = ?")
          .bind(kind, email)
          .run();
        if ((upd.meta?.changes ?? 0) === 0) {
          console.error("[seed-web-user] kind UPDATE matched 0 rows for email", email);
          return c.json({ error: "Failed to set requested kind; row missing post-insert" }, 500);
        }
      }

      // Profile columns (#910): applied as a separate UPDATE so they land
      // whether the row was just inserted or pre-existed. Only the keys
      // the caller sent are written; omitted keys keep their value.
      if (profile) {
        const sets: string[] = [];
        const binds: (string | number)[] = [];
        for (const key of [
          "given_name",
          "family_name",
          "orcid",
          "github_username",
          "city",
          "country",
          "affiliation",
        ] as const) {
          const v = profile[key];
          if (typeof v === "string") {
            sets.push(`${key} = ?`);
            binds.push(v);
          }
        }
        if (typeof profile.orcid_verified === "boolean") {
          sets.push("orcid_verified = ?");
          binds.push(profile.orcid_verified ? 1 : 0);
        }
        if (sets.length > 0) {
          const upd = await db
            .prepare(`UPDATE users SET ${sets.join(", ")} WHERE email = ?`)
            .bind(...binds, email)
            .run();
          if ((upd.meta?.changes ?? 0) === 0) {
            console.error("[seed-web-user] profile UPDATE matched 0 rows for email", email);
            return c.json({ error: "Failed to set profile; row missing post-insert" }, 500);
          }
        }
      }

      const row = await db
        .prepare("SELECT id, email, status FROM users WHERE email = ? LIMIT 1")
        .bind(email)
        .first<{ id: number; email: string; status: string }>();
      if (!row) {
        // Insert failed and no pre-existing row — schema or constraint issue.
        return c.json({ error: "Failed to seed user" }, 500);
      }
      return c.json({ user: row });
    } catch (err) {
      console.error("[seed-web-user] D1 error", err);
      return c.json({ error: "Failed to seed user" }, 500);
    }
  });
}
