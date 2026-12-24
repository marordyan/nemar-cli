/**
 * D1 glue for `ensureRepoToSpec` (epic #713, phase #717).
 *
 * The services/github/* modules are intentionally D1-free: `ensureRepoToSpec`
 * (github/branch-protection.ts) and `reconcileCollaborators`
 * (github/collaborators.ts) take the resolved owner + writer GitHub logins.
 * This helper resolves those from the D1 ledger so the routes don't duplicate
 * the query.
 */

import { isGrantAccount, stampStatement } from "./collaborator-grants";
import {
  type CollaboratorReconcileResult,
  type CollaboratorRepoRole,
  githubRoleForTier,
} from "./github/collaborators";

export interface RepoCollaborators {
  /** Repo owner's GitHub login (from datasets.owner_user_id), or null. */
  ownerLogin: string | null;
  /**
   * Approved writers (from dataset_collaborators): the handle on each person's profile and, when
   * the grant was once confirmed on GitHub, the account id it was confirmed for.
   */
  approvedWriters: Array<{
    login: string;
    githubUserId: number | null;
    role: CollaboratorRepoRole | null;
  }>;
}

/**
 * Resolve the owner + approved writers for a dataset. Owner comes from
 * datasets.owner_user_id; writers from dataset_collaborators. Tombstoned
 * users and rows without a github_username are excluded.
 *
 * A writer carries the account id recorded on its row (#2928; ADR "A collaborator grant records
 * what GitHub confirmed"). The reconcile matches such a writer by that id and only by it: found
 * under any login it is kept, and found nowhere it is NOT invited by the profile's handle, which
 * may belong to another account by now. That covers the row the invite route stamped `absent`
 * after refusing a changed handle, without leaving the row out of the list: left out, the same
 * person back on the repository under their own account would be removed as a stranger. A writer
 * with a tier but no recorded id (every row from before the columns existed) is still invited by handle.
 */
export async function resolveRepoCollaborators(
  db: D1Database,
  datasetId: string,
): Promise<RepoCollaborators> {
  // Exclude a revoked/tombstoned owner: their account is gone, so reconcile must
  // not re-grant them maintain. (owner_user_id persists even after revoke; the
  // revoke/delete flow removes the GitHub grant, and a null owner here lets the
  // reconcile drop the stale grant instead of re-asserting it.)
  const owner = await db
    .prepare(
      `SELECT u.github_username AS gh
         FROM datasets d JOIN users u ON d.owner_user_id = u.id
        WHERE d.dataset_id = ?
          AND u.deleted_at IS NULL
          AND u.status <> 'revoked'`,
    )
    .bind(datasetId)
    .first<{ gh: string | null }>();

  return {
    ownerLogin: owner?.gh ?? null,
    approvedWriters: await resolveApprovedWriters(db, datasetId),
  };
}

export async function resolveApprovedWriters(
  db: D1Database,
  datasetId: string,
  adminScope?: { userId: number | null },
): Promise<RepoCollaborators["approvedWriters"]> {
  const writers = await db
    .prepare(
      `SELECT u.github_username AS gh, dc.github_user_id AS gh_id, p.permission
         FROM dataset_collaborators dc
         JOIN datasets d ON dc.dataset_id = d.id
         JOIN users u ON dc.user_id = u.id
         LEFT JOIN user_s3_permissions p ON p.user_id = dc.user_id AND p.s3_prefix = d.dataset_id
        WHERE d.dataset_id = ? AND u.deleted_at IS NULL AND u.github_username IS NOT NULL
          ${adminScope ? "AND u.status = 'approved' AND dc.user_id IS NOT d.owner_user_id" : ""}
          ${adminScope?.userId != null ? "AND dc.user_id = ?" : ""}`,
    )
    .bind(datasetId, ...(adminScope?.userId != null ? [adminScope.userId] : []))
    .all<{ gh: string; gh_id: number | null; permission: string | null }>();

  return (writers.results ?? [])
    .filter((r) => Boolean(r.gh))
    .map((r) => ({
      login: r.gh,
      githubUserId: r.gh_id ?? null,
      role: r.permission === null ? null : githubRoleForTier(r.permission),
    }));
}

/**
 * Mirror a reconcile into D1. Two things, each in its own statement and its own try/catch:
 *
 * 1. Its GitHub grant-removals, by deleting the matching `dataset_collaborators` rows. MUST be
 *    called in its own try/catch separate from the `ensureRepoToSpec` run: at this point the
 *    GitHub grants are already gone, so a D1 failure here is a real D1-vs-GitHub divergence that
 *    has to be flagged loudly, not folded into the (non-fatal) spec-enforcement catch.
 *    `github_username` is matched COLLATE NOCASE (GitHub logins are case-insensitive; the column's
 *    stored case may differ from what the API returned). A row with a recorded account id is
 *    deleted only when the account removed IS that account: a stranger who held the person's old
 *    handle being removed does not delete the person's grant (#2928).
 * 2. What its own read showed: a live writer who is among the repository's direct collaborators
 *    (by the recorded id, or by handle where none is recorded) is stamped `accepted` with the id
 *    and login GitHub showed. NOTHING else is stamped. The reconcile reads no invitations, so it
 *    cannot tell `pending` from `expired` from `absent`, and by the ADR's rule only a complete read
 *    yields those; the daily collaborator reconcile and the listing do that.
 *
 * Pass the reconcile's whole result. A bare list of removed logins (the older call form) mirrors
 * the removals only.
 */
export async function mirrorReconcileRemovals(
  db: D1Database,
  datasetId: string,
  reconcile: CollaboratorReconcileResult | string[] | undefined,
): Promise<void> {
  const result = Array.isArray(reconcile) ? undefined : reconcile;
  const logins = (Array.isArray(reconcile) ? reconcile : reconcile?.removed) ?? [];
  const removedIds = result?.removedIds ?? [];
  if (logins.length > 0) {
    try {
      const placeholders = logins.map(() => "?").join(",");
      const sameAccount =
        removedIds.length > 0
          ? `OR github_user_id IN (${removedIds.map(() => "?").join(",")})`
          : "";
      await db
        .prepare(
          `DELETE FROM dataset_collaborators
             WHERE dataset_id = (SELECT id FROM datasets WHERE dataset_id = ?)
               AND user_id IN (SELECT id FROM users WHERE github_username IN (${placeholders}) COLLATE NOCASE)
               AND (github_user_id IS NULL ${sameAccount})`,
        )
        .bind(datasetId, ...logins, ...removedIds)
        .run();
    } catch (e) {
      console.error(
        `CRITICAL: reconcile removed GitHub grants [${logins.join(", ")}] on ${datasetId} but the D1 dataset_collaborators delete failed - D1 and GitHub are now diverged:`,
        e,
      );
    }
  }

  const present = result?.present ?? [];
  if (present.length === 0) return;
  try {
    const rows = await db
      .prepare(
        `SELECT dc.dataset_id AS pk, dc.user_id, dc.github_user_id AS gh_id, u.github_username AS gh
           FROM dataset_collaborators dc
           JOIN datasets d ON dc.dataset_id = d.id
           JOIN users u ON dc.user_id = u.id
          WHERE d.dataset_id = ? AND u.deleted_at IS NULL AND u.github_username IS NOT NULL`,
      )
      .bind(datasetId)
      .all<{ pk: number; user_id: number; gh_id: number | null; gh: string }>();
    const stamps: D1PreparedStatement[] = [];
    for (const row of rows.results ?? []) {
      const who = { githubUserId: row.gh_id, login: row.gh };
      const there = present.find((c) => isGrantAccount(who, c));
      if (!there) continue;
      stamps.push(
        stampStatement(
          db,
          { datasetPk: row.pk, granteeUserId: row.user_id },
          {
            state: "accepted",
            invitation: null,
            userId: there.id,
            login: there.login,
          },
        ),
      );
    }
    if (stamps.length > 0) await db.batch(stamps);
  } catch (e) {
    // The stamp is a record of what was seen; the daily collaborator reconcile writes it again.
    console.error(`[repo-spec] could not stamp the collaborators seen on ${datasetId}:`, e);
  }
}
