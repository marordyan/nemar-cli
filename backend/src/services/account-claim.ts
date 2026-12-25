/**
 * Recovering an existing account by the ORCID iD it lists (#2691, part of #833; the ADR "An
 * existing account is recovered by proving the iD it lists").
 *
 * The loop this ends: a person signs in with ORCID, no `oauth_identities` row names the iD, so the
 * callback offered a sign-up, and the sign-up then refused because an existing account lists the
 * iD in `users.orcid` ("sign in to that account", which ORCID was the only way to do). Such an
 * account is now reached by the proven iD and a second proof:
 *
 *   - an iD an owner attested (the ADR "An owner may attest an ORCID iD on an account, marked
 *     verified with no sign-in record behind it"): the ORCID sign-in alone completes it;
 *   - any other listed iD: a code mailed to the account's address on record, redeemed through the
 *     claim routes in routes/auth-orcid.ts.
 *
 * The account is selected by the proven iD and nothing else: no route here reads an account or an
 * address from a request. An account that lists no iD has no route here at all.
 *
 * Three things live here so the callback and the two claim routes cannot disagree: the selection
 * and the eligibility decision ({@link decideClaim}, one pure function), the statements that issue
 * and redeem a code (every write of the redemption carries {@link CLAIM_GUARD_SQL}), and the purge a
 * revocation or a deletion runs ({@link ACCOUNT_CLAIMS_PURGE_SQL}).
 */

import {
  ACCOUNT_CLAIM_CODE_TTL_MINUTES,
  ACCOUNT_CLAIM_LOCK_HOURS,
  ACCOUNT_CLAIM_MAX_ATTEMPTS,
  ACCOUNT_CLAIM_PER_HOUR,
  ACCOUNT_CLAIM_PER_MINUTE,
  ACCOUNT_CLAIM_WRONG_GUESSES_PER_DAY,
} from "../../../shared/contract/account-claim.js";
import type { Bindings } from "../types/bindings";
import { generateAuthCode, hashAuthCode, maskEmail, nonProdCodeEchoAllowed } from "./auth-code";
import { resolveEmailConfig, sendAccountClaimCodeEmail } from "./email";
import { isOrcidIdentityUniqueViolation, isUniqueViolationOn } from "./identity";

// ---------------------------------------------------------------------------------------------
// Who may be claimed (the owner's answer of 2026-12-06 to "which accounts may be claimed")
// ---------------------------------------------------------------------------------------------

/** Only a person's account is claimed; a `service` or `test` account never is. */
export const CLAIMABLE_ACCOUNT_KINDS: readonly string[] = ["person"];
/** Members and admins; an owner account is never claimed by a sign-in and a code. A NULL role is
 *  the column's default, `member`. */
export const CLAIMABLE_ROLES: readonly string[] = ["member", "admin"];

/** A constant word list as SQL literals; the lists above are fixed words, never input. */
const sqlWords = (words: readonly string[]): string =>
  words.map((w) => `'${w.replace(/'/g, "''")}'`).join(", ");

/** One live account that lists the proven iD, as {@link CLAIM_CANDIDATES_SQL} reads it. */
export interface ClaimCandidate {
  id: number;
  email: string;
  role: string | null;
  status: string;
  account_kind: string;
  orcid_verified: number;
  /** 1 when the account lost a claim on an identifier to another live account (migration 0077). */
  identity_conflict: number;
  /** 1 when the account has an ORCID sign-in record (for any iD). */
  has_orcid_identity: number;
  /** The iD the newest owner attestation of this account vouched for, or null when none did. */
  attested_orcid: string | null;
}

/**
 * Every live (not soft-deleted) account whose `users.orcid` is the proven iD, revoked ones
 * included so a revoked holder is told so, at most TWO: one is the answer, two means ambiguous and
 * nothing more needs reading. `LIMIT 1` would hide the second holder and hand the iD to the first.
 *
 * `attested_orcid` reads the newest `admin_user_edited` audit row for the account whose details
 * say `orcid_attested: true`, and the iD it carried (`orcid_attested_value`, written by the admin
 * edit route). A details value that is not JSON reads as no attestation.
 *
 * Bind: the proven iD.
 */
export const CLAIM_CANDIDATES_SQL = `SELECT u.id, u.email, u.role, u.status, u.account_kind, u.orcid_verified,
       u.identity_conflict,
       EXISTS (SELECT 1 FROM oauth_identities oi
                WHERE oi.user_id = u.id AND oi.provider = 'orcid') AS has_orcid_identity,
       (SELECT json_extract(a.details, '$.orcid_attested_value')
          FROM audit_log a
         WHERE a.resource_type = 'user'
           AND a.resource_id = CAST(u.id AS TEXT)
           AND a.action = 'admin_user_edited'
           AND json_extract(CASE WHEN json_valid(a.details) THEN a.details ELSE '{}' END,
                            '$.orcid_attested') = 1
         ORDER BY a.id DESC
         LIMIT 1) AS attested_orcid
  FROM users u
 WHERE u.orcid = ?
   AND u.deleted_at IS NULL
 ORDER BY u.id
 LIMIT 2`;

/** What a sign-in with an iD no ORCID sign-in record names leads to. */
export type ClaimDecision =
  /** No live account lists the iD: a sign-up, as before. */
  | { kind: "none" }
  /** More than one does: nothing is decided here (`orcid_claim_ambiguous`). */
  | { kind: "ambiguous" }
  /** The one account is revoked: refused as a revoked identity holder is (`orcid_account`). */
  | { kind: "revoked"; account: ClaimCandidate }
  /** The one account may not be claimed here (`orcid_claim_unavailable`). */
  | { kind: "unavailable"; account: ClaimCandidate }
  /** An owner attested this very iD: the ORCID sign-in completes it, with no code. */
  | { kind: "attested"; account: ClaimCandidate }
  /** Any other listed iD: a code to the account's address completes it. */
  | { kind: "claim"; account: ClaimCandidate };

/**
 * The eligibility decision, over the rows {@link CLAIM_CANDIDATES_SQL} selected for `orcid`.
 *
 * Attested means the flag AND the newest attestation row naming this same iD: the flag alone is
 * also what an unlink used to leave behind (the one-person-one-account ADR), and it proves nothing.
 * An account that already holds an ORCID sign-in record (for another iD) is not claimed: it signs in
 * with that iD, and a second record would give one account two iDs. Nor is an account flagged
 * `identity_conflict` (the one-person-one-account ADR): it is the duplicate that lost a claim on an
 * identifier to another live account, and which of the two is the person's is a question for
 * support, not for a code.
 */
export function decideClaim(orcid: string, candidates: readonly ClaimCandidate[]): ClaimDecision {
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length > 1) return { kind: "ambiguous" };
  const account = candidates[0] as ClaimCandidate;
  if (account.status === "revoked") return { kind: "revoked", account };
  if (
    !CLAIMABLE_ACCOUNT_KINDS.includes(account.account_kind) ||
    !CLAIMABLE_ROLES.includes(account.role ?? "member") ||
    account.identity_conflict === 1 ||
    account.has_orcid_identity === 1
  ) {
    return { kind: "unavailable", account };
  }
  if (account.orcid_verified === 1 && account.attested_orcid === orcid) {
    return { kind: "attested", account };
  }
  return { kind: "claim", account };
}

/** Read the candidates for `orcid` and decide. */
export async function decideClaimFor(db: D1Database, orcid: string): Promise<ClaimDecision> {
  const { results } = await db.prepare(CLAIM_CANDIDATES_SQL).bind(orcid).all<ClaimCandidate>();
  return decideClaim(orcid, results ?? []);
}

// ---------------------------------------------------------------------------------------------
// The guard every write of a redemption carries
// ---------------------------------------------------------------------------------------------

/**
 * True while the account the code was issued for is still the account it was issued for, and still
 * one that may be claimed: live, not revoked, still listing the claim's iD, its address still the
 * one the code went to (compared without regard to case), still without an ORCID sign-in record,
 * and still a claimable kind and role with no identity conflict (the same rules as
 * {@link decideClaim}, written from the same constants). A change that lands between the read and a
 * write makes that write a no-op. One fragment, used by every statement below, so the consume and
 * the batch cannot check different things.
 *
 * Binds, in order: the account id, the claim's iD, the address the code was mailed to.
 */
export const CLAIM_GUARD_SQL = `EXISTS (SELECT 1 FROM users g
          WHERE g.id = ?
            AND g.deleted_at IS NULL
            AND g.status != 'revoked'
            AND g.orcid = ?
            AND lower(g.email) = lower(?)
            AND g.account_kind IN (${sqlWords(CLAIMABLE_ACCOUNT_KINDS)})
            AND COALESCE(g.role, 'member') IN (${sqlWords(CLAIMABLE_ROLES)})
            AND g.identity_conflict = 0
            AND NOT EXISTS (SELECT 1 FROM oauth_identities gi
                             WHERE gi.user_id = g.id AND gi.provider = 'orcid'))`;

/** The claim a redemption works on. */
export interface ClaimRow {
  id: number;
  user_id: number;
  orcid: string;
  email: string;
  code_hash: string;
  attempts: number;
}

/**
 * Insert a claim code, unless the account was sent one in the last minute or five in the last
 * hour: one statement, so two concurrent requests cannot both pass the count. `expires_at` is
 * written by SQL in SQLite's format, so it compares with `datetime('now')`.
 *
 * Binds: user_id, orcid, email, code_hash, user_id, per-minute limit, user_id, per-hour limit.
 */
export const CLAIM_ISSUE_SQL = `INSERT INTO account_claims (user_id, orcid, email, code_hash, expires_at)
  SELECT ?, ?, ?, ?, datetime('now', '+${ACCOUNT_CLAIM_CODE_TTL_MINUTES} minutes')
   WHERE (SELECT COUNT(*) FROM account_claims
           WHERE user_id = ? AND created_at > datetime('now', '-1 minute')) < ?
     AND (SELECT COUNT(*) FROM account_claims
           WHERE user_id = ? AND created_at > datetime('now', '-1 hour')) < ?`;

/** Retire the account's earlier live codes once a new one has been delivered. Binds: user_id, new
 *  id. */
export const CLAIM_RETIRE_EARLIER_SQL = `UPDATE account_claims SET used_at = datetime('now')
  WHERE user_id = ? AND used_at IS NULL AND id != ?`;

/** The newest live claim for the account and the iD. Binds: user_id, orcid, max attempts. */
export const CLAIM_LOOKUP_SQL = `SELECT id, user_id, orcid, email, code_hash, attempts
  FROM account_claims
 WHERE user_id = ? AND orcid = ?
   AND used_at IS NULL
   AND expires_at > datetime('now')
   AND attempts < ?
 ORDER BY id DESC
 LIMIT 1`;

/**
 * Take one guess from the claim BEFORE the code is compared, in one conditional statement, so two
 * guesses in parallel can never take more than the claim has: the statement that would take the
 * sixth changes no row and returns nothing. Returns the hash to compare and the guesses now taken.
 * Binds: claim id, max attempts.
 */
export const CLAIM_TAKE_GUESS_SQL = `UPDATE account_claims SET attempts = attempts + 1
 WHERE id = ? AND used_at IS NULL AND expires_at > datetime('now') AND attempts < ?
 RETURNING code_hash, attempts`;

/**
 * Spend the code, once, and only while the guard holds. The guess that matched is handed back
 * (`attempts - 1`), so `attempts` counts wrong guesses only, which is what {@link CLAIM_LOCK_SQL}
 * adds up. Binds: claim id, max attempts, guard.
 */
export const CLAIM_CONSUME_SQL = `UPDATE account_claims SET used_at = datetime('now'), attempts = MAX(attempts - 1, 0)
 WHERE id = ? AND used_at IS NULL AND expires_at > datetime('now') AND attempts <= ?
   AND ${CLAIM_GUARD_SQL}`;

/**
 * The wrong guesses the account's codes took, in total, in the last
 * {@link ACCOUNT_CLAIM_LOCK_HOURS} hours, whether or not any one code ran out. At
 * {@link ACCOUNT_CLAIM_WRONG_GUESSES_PER_DAY} the account is locked out of claims until the window
 * passes. Binds: user_id.
 */
export const CLAIM_LOCK_SQL = `SELECT COALESCE(SUM(attempts), 0) AS n FROM account_claims
 WHERE user_id = ?
   AND created_at > datetime('now', '-${ACCOUNT_CLAIM_LOCK_HOURS} hours')`;

/** Whether the account's codes took too many wrong guesses to be sent or redeem another. */
export async function claimLocked(db: D1Database, userId: number): Promise<boolean> {
  const row = await db.prepare(CLAIM_LOCK_SQL).bind(userId).first<{ n: number }>();
  return (row?.n ?? 0) >= ACCOUNT_CLAIM_WRONG_GUESSES_PER_DAY;
}

/** Put a spent code back after the batch it was spent for failed. Binds: claim id. */
const CLAIM_RESTORE_SQL = "UPDATE account_claims SET used_at = NULL WHERE id = ?";

/** The account's status before the batch writes it, read inside the batch. Binds: id, guard. */
export const CLAIM_STATUS_BEFORE_SQL = `SELECT status FROM users WHERE id = ? AND ${CLAIM_GUARD_SQL}`;

/**
 * The one write to `users`: the iD is proven (`orcid_verified`), the inbox is proven
 * (`email_verified`), and a `pending` account becomes `verified` in the SAME statement (the ADR "A
 * pending account cannot hold a verified email" allows a writer that sets both at once). Its
 * `changes` decides the answer. Binds: id, guard.
 */
export const CLAIM_COMPLETE_USER_SQL = `UPDATE users
   SET orcid_verified = 1,
       email_verified = 1,
       status = CASE WHEN status = 'pending' THEN 'verified' ELSE status END,
       updated_at = datetime('now')
 WHERE id = ? AND ${CLAIM_GUARD_SQL}`;

/**
 * The sign-in record. After {@link CLAIM_COMPLETE_USER_SQL} in the batch, because the guard
 * requires the account to have none yet. Binds: user_id, orcid, display name, guard.
 */
export const CLAIM_INSERT_IDENTITY_SQL = `INSERT INTO oauth_identities
  (user_id, provider, provider_subject, provider_email, display_name, last_login_at)
  SELECT ?, 'orcid', ?, NULL, ?, datetime('now')
   WHERE ${CLAIM_GUARD_SQL}`;

/**
 * The attested rung's write: the sign-in record for an iD an owner attested, written only while
 * the account is still the one {@link decideClaim} chose (the guard, at the address it was read
 * with) and still carries the verified flag. The UPDATE is the decision (its `changes`), and the
 * INSERT follows it because the guard requires that no sign-in record exists yet. Both statements
 * check the flag, so a flag cleared in between writes neither: the INSERT is not left to trust the
 * UPDATE's answer, which the batch does not pass from one statement to the next.
 * Binds: id, guard (UPDATE); user_id, orcid, display name, guard, id (INSERT).
 */
export const ATTESTED_CONFIRM_USER_SQL = `UPDATE users SET orcid_verified = 1, updated_at = datetime('now')
 WHERE id = ? AND orcid_verified = 1 AND ${CLAIM_GUARD_SQL}`;

/** {@link CLAIM_INSERT_IDENTITY_SQL}, also conditional on the verified flag the attestation set. */
export const ATTESTED_INSERT_IDENTITY_SQL = `${CLAIM_INSERT_IDENTITY_SQL}
     AND EXISTS (SELECT 1 FROM users v WHERE v.id = ? AND v.orcid_verified = 1)`;

/** Complete an attested iD on the ORCID sign-in alone. */
export async function completeAttested(
  db: D1Database,
  account: { id: number; email: string },
  orcid: string,
  displayName: string | null,
): Promise<"completed" | "changed" | "in_use"> {
  const guard = [account.id, orcid, account.email];
  let results: D1Result[];
  try {
    results = await db.batch([
      db.prepare(ATTESTED_CONFIRM_USER_SQL).bind(account.id, ...guard),
      db
        .prepare(ATTESTED_INSERT_IDENTITY_SQL)
        .bind(account.id, orcid, displayName, ...guard, account.id),
    ]);
  } catch (err) {
    if (isOrcidIdentityUniqueViolation(err) || isUniqueViolationOn(err, "orcid")) return "in_use";
    throw err;
  }
  return (results[0]?.meta?.changes ?? 0) > 0 ? "completed" : "changed";
}

// ---------------------------------------------------------------------------------------------
// Revocation and deletion
// ---------------------------------------------------------------------------------------------

/**
 * Delete every claim of an account. A claim is a live chance to attach a sign-in record to the
 * account and sign in, so a path that ends the account for good ends its claims in the same batch.
 *
 * TWO CALLERS, listed in {@link ACCOUNT_CLAIMS_PURGE_CALLERS} and held to the code by
 * `backend/test/account-claim-callers.test.ts`: `finalizeRevocation` (routes/admin/users.ts, the
 * admin revoke by username and by id) and `tombstoneUserCascade` (db/user-tombstone.ts, which the
 * owner's soft delete and the sweep of the live tests' accounts both run, so it counts once). A new
 * path that ends an account for good needs this line too.
 *
 * Not callers, deliberately: a key revocation and a role demotion. A claim is not minted from a
 * key or a role, it is minted from an ORCID sign-in and is redeemed only while the account stands
 * (the guard), so neither leaves anything usable behind. For the same reason the caller counts in
 * the docblocks of services/docs-auth.ts and services/private-auth.ts are unchanged: a claim is not
 * a credential those statements end.
 *
 * Bind: user_id.
 */
export const ACCOUNT_CLAIMS_PURGE_SQL = "DELETE FROM account_claims WHERE user_id = ?";

/** The paths that run {@link ACCOUNT_CLAIMS_PURGE_SQL}. */
export const ACCOUNT_CLAIMS_PURGE_CALLERS = [
  { file: "routes/admin/users.ts", site: "finalizeRevocation" },
  { file: "db/user-tombstone.ts", site: "tombstoneUserCascade" },
] as const;

// ---------------------------------------------------------------------------------------------
// Issuing a code
// ---------------------------------------------------------------------------------------------

export type ClaimCodeIssue =
  /** A code exists. `devCode` is set only outside production, for a synthetic address. */
  | { ok: true; devCode: string | null; skipped: false }
  /** Outside production, any other address: nothing was written and nothing was sent. */
  | { ok: true; devCode: null; skipped: true }
  /** The account's limits are full; nothing was written. */
  | { ok: false; error: "rate_limited" }
  /** The mail was refused; the row was removed again so the limit does not punish the retry. */
  | { ok: false; error: "send_failed" };

/**
 * Mint, store and mail a claim code to the account's address on record.
 *
 * Fenced like `issueEmailVerificationCode` (services/email-verification.ts), because the dev D1
 * holds real addresses and the dev Worker a live mail key: outside production a code is issued
 * only for a synthetic address (`nonProdCodeEchoAllowed`) and echoed instead of mailed, and for any
 * other address nothing is written or sent. Stricter in one respect: every ENVIRONMENT other than
 * exactly `production` is fenced, not only `development` and `test`.
 */
export async function issueClaimCode(
  env: Bindings,
  account: { id: number; email: string },
  orcid: string,
): Promise<ClaimCodeIssue> {
  const db = env.DB;
  const email = account.email;
  const production = env.ENVIRONMENT === "production";
  const echoOnly = !production && nonProdCodeEchoAllowed(email.toLowerCase());
  if (!production && !echoOnly) return { ok: true, devCode: null, skipped: true };

  const code = generateAuthCode();
  const codeHash = await hashAuthCode(code, env);
  const inserted = await db
    .prepare(CLAIM_ISSUE_SQL)
    .bind(
      account.id,
      orcid,
      email,
      codeHash,
      account.id,
      ACCOUNT_CLAIM_PER_MINUTE,
      account.id,
      ACCOUNT_CLAIM_PER_HOUR,
    )
    .run();
  if ((inserted.meta?.changes ?? 0) === 0) return { ok: false, error: "rate_limited" };
  const claimId = inserted.meta?.last_row_id ?? 0;

  if (!echoOnly) {
    try {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
      await sendAccountClaimCodeEmail(email, code, fromEmail, replyTo, isDev, env);
    } catch (err) {
      console.error(
        `[account-claim] claim code not sent to ${maskEmail(email)} (user id=${account.id})`,
        err,
      );
      await db
        .prepare("DELETE FROM account_claims WHERE id = ?")
        .bind(claimId)
        .run()
        .catch((cleanupErr) =>
          console.error(
            `[account-claim] could not remove unsent claim id=${claimId} (user id=${account.id}); it expires on its own`,
            cleanupErr,
          ),
        );
      return { ok: false, error: "send_failed" };
    }
  }
  // Only once the new code is out: a failed send leaves the person the code they already hold.
  await db.prepare(CLAIM_RETIRE_EARLIER_SQL).bind(account.id, claimId).run();
  return { ok: true, devCode: echoOnly ? code : null, skipped: false };
}

// ---------------------------------------------------------------------------------------------
// Redeeming a code
// ---------------------------------------------------------------------------------------------

export type ClaimGuess =
  | { kind: "match"; claim: ClaimRow }
  | { kind: "wrong"; attemptsLeft: number }
  /** No live claim: none issued, used, expired, or out of attempts. */
  | { kind: "none" };

/** Compare `code` with the newest live claim for the account and the iD, counting a wrong guess. */
export async function checkClaimCode(
  env: Bindings,
  userId: number,
  orcid: string,
  code: string,
  equal: (a: string, b: string) => boolean,
): Promise<ClaimGuess> {
  const db = env.DB;
  const claim = await db
    .prepare(CLAIM_LOOKUP_SQL)
    .bind(userId, orcid, ACCOUNT_CLAIM_MAX_ATTEMPTS)
    .first<ClaimRow>();
  if (!claim) return { kind: "none" };
  // The guess is taken before the compare, atomically; no guess left means no claim.
  const taken = await db
    .prepare(CLAIM_TAKE_GUESS_SQL)
    .bind(claim.id, ACCOUNT_CLAIM_MAX_ATTEMPTS)
    .first<{ code_hash: string; attempts: number }>();
  if (!taken) return { kind: "none" };
  const submitted = await hashAuthCode(code, env);
  if (equal(submitted, taken.code_hash)) {
    return { kind: "match", claim: { ...claim, attempts: taken.attempts } };
  }
  return { kind: "wrong", attemptsLeft: Math.max(0, ACCOUNT_CLAIM_MAX_ATTEMPTS - taken.attempts) };
}

export type ClaimCompletion =
  | { kind: "completed"; promoted: boolean; status: string }
  /** The code was spent elsewhere, or the account changed: nothing was written. */
  | { kind: "expired" }
  /** Another account took the iD in the meantime: nothing was written. */
  | { kind: "in_use" };

/**
 * Spend the code and complete the claim.
 *
 * The consume is its own conditional statement, the mutual exclusion between two redemptions of
 * one code, and it carries the guard. The batch then reads the status before, writes `users` and
 * inserts the sign-in record, every statement guarded too, so a change that lands between the
 * consume and the batch makes every one of them a no-op; the UPDATE's `changes` decides the answer.
 */
export async function completeClaim(
  db: D1Database,
  claim: ClaimRow,
  displayName: string | null,
): Promise<ClaimCompletion> {
  const guard = [claim.user_id, claim.orcid, claim.email];
  const consumed = await db
    .prepare(CLAIM_CONSUME_SQL)
    .bind(claim.id, ACCOUNT_CLAIM_MAX_ATTEMPTS, ...guard)
    .run();
  if ((consumed.meta?.changes ?? 0) === 0) return { kind: "expired" };

  let results: D1Result[];
  try {
    results = await db.batch([
      db.prepare(CLAIM_STATUS_BEFORE_SQL).bind(claim.user_id, ...guard),
      db.prepare(CLAIM_COMPLETE_USER_SQL).bind(claim.user_id, ...guard),
      db.prepare(CLAIM_INSERT_IDENTITY_SQL).bind(claim.user_id, claim.orcid, displayName, ...guard),
    ]);
  } catch (err) {
    if (isOrcidIdentityUniqueViolation(err) || isUniqueViolationOn(err, "orcid")) {
      return { kind: "in_use" };
    }
    // Nothing in the batch landed; put the code back so the person can retry it.
    await db
      .prepare(CLAIM_RESTORE_SQL)
      .bind(claim.id)
      .run()
      .catch((restoreErr) =>
        console.error(`[account-claim] could not restore claim id=${claim.id}`, restoreErr),
      );
    throw err;
  }
  const changed = (results[1]?.meta?.changes ?? 0) > 0;
  if (!changed) return { kind: "expired" };
  const before = (results[0]?.results?.[0] as { status?: string } | undefined)?.status ?? null;
  const promoted = before === "pending";
  return { kind: "completed", promoted, status: promoted ? "verified" : (before ?? "verified") };
}
