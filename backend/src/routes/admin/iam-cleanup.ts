/**
 * Deferred Identity and Access Management (IAM) cleanup: the record and its two admin routes (#1267).
 *
 *   GET  /admin/users/iam-cleanup              admin: open records (`?all=1` for every record)
 *   POST /admin/users/iam-cleanup/:id/resolve  owner: record that the cleanup was done by hand
 *
 * Accounts provisioned under the old per-user IAM scheme carry `users.aws_iam_username`. Revoking or
 * deleting one tries to delete the IAM user (`services/iam.ts`). When that fails the account is
 * revoked or deleted all the same, its IAM columns are nulled, and one row of `iam_cleanup_pending`
 * (migration `iam_cleanup_pending`) names the IAM user that still exists. A pending cleanup is a record, never a
 * status: `revoked` is the only revoked status the CHECK on `users.status` allows.
 *
 * RETENTION. An IAM user name embeds the account's username. A record keeps it only while the cleanup
 * is open: resolving a record written by a delete, or one whose account has been deleted since,
 * replaces it with a fixed placeholder, and the audit row of a resolve never carries it.
 *
 * NEITHER ROUTE CALLS AWS. The cleanup is retried by a person (the four `aws iam` calls in the 207
 * body of a revoke, each safe to repeat), and a resolve is that person's statement, recorded and
 * audited, verified by nobody. The account the record is about can never resolve it.
 *
 * The helpers the revoke and the delete share live here too, so the two writers classify and store
 * one way: {@link attemptIamCleanup} and {@link iamCleanupInsert}.
 *
 * Registered BEFORE registerUsersRoutes, like the duplicate report: `GET /users/:username` matches
 * `/users/iam-cleanup` too and the router takes the first handler in registration order. No account
 * can hold the name: `iam-cleanup` is a reserved username (`RESERVED_USERNAMES`, services/username.ts).
 *
 * SAFETY (the shared dev/prod users table, AGENTS.md): the list is read-only, the resolve writes two
 * columns of one row plus an audit entry, and neither emails anyone or touches GitHub, S3 or a DOI.
 */

import {
  IAM_CLEANUP_ATTESTATION,
  IAM_CLEANUP_DETAIL_MAX,
  IAM_CLEANUP_NAME_REMOVED,
  type IamCleanupListResponse,
  type IamCleanupReason,
  type IamCleanupRecord,
  type IamCleanupResolveError,
  type IamCleanupResolveResponse,
  type IamCleanupSource,
} from "../../../../shared/contract/iam-cleanup.js";
import { applyEditWithAudit } from "../../db/audit-log";
import { ownerMiddleware } from "../../middleware/auth";
import { decrypt } from "../../services/encryption";
import { revokeUserIamAccess } from "../../services/iam";
import type { Bindings } from "../../types/bindings";
import type { AdminRouter } from "./shared";

/** What the IAM step of a revoke or a delete came to. */
export type IamCleanupOutcome =
  /** The account has no IAM user: nothing to do, nothing to record. */
  | { kind: "none" }
  /** Every step succeeded: the IAM user and its keys are gone. */
  | { kind: "cleaned"; steps: string[] }
  /** The IAM user (or part of it) still exists: one record is owed. */
  | {
      kind: "pending";
      reason: IamCleanupReason;
      iamUsername: string;
      /** Which steps failed, safe to store, return and log (see {@link summarizeIamError}). */
      detail: string;
      steps: string[];
    };

/**
 * True when no access key can still be live: the account never had an IAM user, the IAM user is gone,
 * or every one of its keys was deleted and only a later step failed. False exactly when a key may
 * remain (`failed`, `not_attempted`, `threw`).
 */
export function iamKeysGone(outcome: IamCleanupOutcome): boolean {
  return outcome.kind !== "pending" || outcome.reason === "partial";
}

/** The step labels `revokeUserIamAccess` puts ahead of each error, one of them with the key id. */
const STEP_LABEL =
  /^(Failed to list access keys|Failed to delete access key [A-Za-z0-9]{1,128}|Failed to delete user policy|Failed to delete IAM user): /;

/**
 * The labels the IAM client puts ahead of the BODY of an HTTP answer it did not accept. An error that
 * carries one of them after its step label is an answer from the far end; one that does not is a
 * request that threw (no connection, a refused endpoint).
 */
const ANSWER_LABELS = [
  "Failed to list access keys: ",
  "Failed to delete access key: ",
  "Failed to delete user policy: ",
  "Failed to delete IAM user: ",
];

/**
 * One error of `revokeUserIamAccess`, reduced to what is safe to keep. Decided by the error's
 * STRUCTURE, never by what its text looks like:
 *
 *   - the step label is kept (which step, and for a key deletion which access key ID);
 *   - an HTTP answer keeps only the error code of an IAM error document, or the words "unreadable
 *     response" when the body holds none (plain text or JSON from something in between, say);
 *   - a request that threw keeps only the words "request failed";
 *   - anything that does not start with a step label keeps nothing of itself.
 *
 * So no body and no error text, whatever AWS or anything between here and AWS put in it, reaches a
 * stored column, a response or a log.
 */
export function summarizeIamError(error: string): string {
  const step = STEP_LABEL.exec(error);
  if (!step) return "IAM cleanup step failed: unrecognized error";
  const rest = error.slice(step[0].length);
  if (!ANSWER_LABELS.some((label) => rest.startsWith(label))) return `${step[1]}: request failed`;
  const code = /<Code>([A-Za-z0-9.]{1,64})<\/Code>/.exec(rest)?.[1];
  return `${step[1]}: ${code ?? "unreadable response"}`;
}

/**
 * The reason for a cleanup that reported errors. A key that could not be deleted, or a listing that
 * failed (the account may hold keys nobody saw), is `failed` whatever else succeeded: a response must
 * never say the keys are gone while one may remain. Only then is anything else `partial`.
 */
export function classifyIamErrors(errors: readonly string[]): "failed" | "partial" {
  const keyMayRemain = errors.some(
    (e) =>
      e.startsWith("Failed to delete access key") || e.startsWith("Failed to list access keys"),
  );
  return keyMayRemain ? "failed" : "partial";
}

function pendingDetail(parts: readonly string[]): string {
  return parts.join("; ").slice(0, IAM_CLEANUP_DETAIL_MAX);
}

/**
 * Try to delete an account's IAM user, and say what is left. Never throws and never writes: the
 * caller stores the record ({@link iamCleanupInsert}) with the statements that end the account.
 * Safe to repeat: every IAM call treats "no such entity" as done.
 */
export async function attemptIamCleanup(
  env: Bindings,
  account: { aws_iam_username: string | null; aws_access_key_id_encrypted: string | null },
): Promise<IamCleanupOutcome> {
  const iamUsername = account.aws_iam_username;
  if (!iamUsername) return { kind: "none" };
  const notAttempted = (detail: string): IamCleanupOutcome => ({
    kind: "pending",
    reason: "not_attempted",
    iamUsername,
    detail,
    steps: [],
  });
  if (!account.aws_access_key_id_encrypted) {
    return notAttempted(
      "The account has an IAM user and no stored access key id; AWS was not called",
    );
  }
  if (!env.ENCRYPTION_KEY) {
    return notAttempted("ENCRYPTION_KEY is not configured; AWS was not called");
  }
  let accessKeyId: string;
  try {
    accessKeyId = await decrypt(account.aws_access_key_id_encrypted, env.ENCRYPTION_KEY);
  } catch {
    // The decryption error is not kept: it describes ciphertext, and says nothing an operator needs.
    return notAttempted("The stored access key id could not be decrypted; AWS was not called");
  }
  try {
    const result = await revokeUserIamAccess(
      {
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
        region: env.AWS_REGION,
      },
      iamUsername,
      accessKeyId,
    );
    if (result.errors.length === 0) return { kind: "cleaned", steps: result.steps };
    return {
      kind: "pending",
      reason: classifyIamErrors(result.errors),
      iamUsername,
      detail: pendingDetail(result.errors.map(summarizeIamError)),
      steps: result.steps,
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown error";
    return {
      kind: "pending",
      reason: "threw",
      iamUsername,
      detail: `The IAM cleanup threw (${name}) before reporting a step`,
      steps: [],
    };
  }
}

/**
 * The record of a pending cleanup, as a bound statement for the caller's batch (or to run alone).
 * It inserts only when the account has no OPEN record for this IAM user (the partial unique index
 * holds the same rule), so two revokes racing, or a revoke after a delete whose tombstone failed,
 * leave one. The id is therefore read back with {@link iamCleanupOpenId}, never taken from the insert.
 */
export function iamCleanupInsert(
  db: D1Database,
  userId: number,
  source: IamCleanupSource,
  outcome: Extract<IamCleanupOutcome, { kind: "pending" }>,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO iam_cleanup_pending (user_id, iam_username, source, reason, detail)
       SELECT ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM iam_cleanup_pending
         WHERE user_id = ? AND iam_username = ? AND resolved_at IS NULL
       )`,
    )
    .bind(
      userId,
      outcome.iamUsername,
      source,
      outcome.reason,
      outcome.detail,
      userId,
      outcome.iamUsername,
    );
}

/** The id of the account's open record for an IAM user, as a bound statement (one row or none). */
export function iamCleanupOpenId(
  db: D1Database,
  userId: number,
  iamUsername: string,
): D1PreparedStatement {
  return db
    .prepare(
      "SELECT id FROM iam_cleanup_pending WHERE user_id = ? AND iam_username = ? AND resolved_at IS NULL",
    )
    .bind(userId, iamUsername);
}

const RECORD_COLUMNS =
  "id, user_id, iam_username, source, reason, detail, created_at, resolved_at, resolved_by";

export function registerIamCleanupRoutes(admin: AdminRouter) {
  admin.get("/users/iam-cleanup", async (c) => {
    const db = c.env.DB;
    const all = c.req.query("all") === "1";
    const rows = await db
      .prepare(
        `SELECT ${RECORD_COLUMNS} FROM iam_cleanup_pending
         ${all ? "" : "WHERE resolved_at IS NULL"}
         ORDER BY created_at, id`,
      )
      .all<IamCleanupRecord>();
    const open = await db
      .prepare("SELECT COUNT(*) AS n FROM iam_cleanup_pending WHERE resolved_at IS NULL")
      .first<{ n: number }>();
    const body: IamCleanupListResponse = { records: rows.results ?? [], open: open?.n ?? 0 };
    return c.json(body);
  });

  admin.post("/users/iam-cleanup/:id/resolve", ownerMiddleware, async (c) => {
    const db = c.env.DB;
    const owner = c.get("user");
    const refuse = (
      error: IamCleanupResolveError,
      message: string,
      status: 400 | 403 | 404 | 409,
    ) => c.json({ error, message }, status);

    const raw = c.req.param("id") as string;
    const id = /^[1-9][0-9]{0,14}$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
    if (!Number.isInteger(id)) return refuse("invalid_id", "Invalid record id", 400);

    const select = `SELECT ${RECORD_COLUMNS} FROM iam_cleanup_pending WHERE id = ?`;
    const record = await db.prepare(select).bind(id).first<IamCleanupRecord>();
    if (!record) return refuse("not_found", "No such IAM cleanup record", 404);
    // A resolve is a statement that someone's leftover AWS access is gone. The person it is about
    // is the one person who must not be the one to say so.
    if (record.user_id === owner.id) {
      return refuse(
        "own_record",
        "This record is about your own account; another owner has to resolve it",
        403,
      );
    }
    if (record.resolved_at !== null) {
      return refuse("already_resolved", "This IAM cleanup record is already resolved", 409);
    }

    // The guard is in the statement, not only in the read above: of two resolves that both read an
    // open record, one changes the row and the other changes nothing, writes no audit row and is 409.
    const applied = await applyEditWithAudit(
      db,
      db
        .prepare(
          // The IAM user name embeds the account's username. It was needed while the cleanup was open;
          // once resolved, a record written by a delete, or one whose account has been deleted since,
          // gives it up in this same statement.
          `UPDATE iam_cleanup_pending
           SET resolved_at = datetime('now'),
               resolved_by = ?,
               iam_username = CASE
                 WHEN source = 'delete' OR NOT EXISTS (
                   SELECT 1 FROM users u
                   WHERE u.id = iam_cleanup_pending.user_id AND u.deleted_at IS NULL
                 ) THEN ?
                 ELSE iam_username
               END
           WHERE id = ? AND resolved_at IS NULL`,
        )
        .bind(owner.id, IAM_CLEANUP_NAME_REMOVED, id),
      {
        userId: owner.id,
        action: "iam_cleanup_resolved",
        resourceType: "iam_cleanup",
        resourceId: String(id),
        details: JSON.stringify({
          attested_by_id: owner.id,
          // The record's id is the resource; the IAM user name is not repeated here, because an
          // audit row is kept for good and the name embeds a username.
          account_id: record.user_id,
          source: record.source,
          reason: record.reason,
          attestation: IAM_CLEANUP_ATTESTATION,
          verified_in_aws: false,
        }),
      },
    );
    if (!applied) {
      return refuse("already_resolved", "This IAM cleanup record is already resolved", 409);
    }
    const resolved = await db.prepare(select).bind(id).first<IamCleanupRecord>();
    if (!resolved) return refuse("not_found", "No such IAM cleanup record", 404);
    const body: IamCleanupResolveResponse = {
      resolved: true,
      record: resolved,
      attestation: IAM_CLEANUP_ATTESTATION,
      verified_in_aws: false,
    };
    return c.json(body);
  });
}
