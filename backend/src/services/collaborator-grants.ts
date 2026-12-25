/**
 * A collaborator grant is recorded after GitHub is read back (#2196; ADR "A collaborator grant
 * records what GitHub confirmed").
 *
 * A `dataset_collaborators` row is the dataset owner's decision and the NEMAR-side grant: the
 * private listing, manifests and the upload permission read it. Its `github_*` columns say what
 * GitHub showed for the repository invitation behind it and when. This module holds the two things
 * that keep those true:
 *
 * - {@link readGrantGithubState}: what GitHub shows for one person on one repository. Four states,
 *   or `available: false`. A failed read is never a state. Its two halves are exported for the
 *   reconcile, which reads a repository once for every grant on it: {@link readRepoGrantLists} and
 *   {@link matchGrant}.
 * - {@link ensureCollaboratorGrant}: the one function the invite and approve routes call. It
 *   reads, acts, and reads again, and it records a grant only on what a COMPLETE read showed.
 *   GitHub's answer to the request itself (a 201, a 204) records nothing, with the single
 *   exception of the organization-owner refusal, which is the only evidence such a person's access
 *   ever gives.
 *
 * Nothing here runs outside a dataset owner's (or an admin's) invite or approve call: the batch
 * that writes a grant is that person's decision, and a sweep may only stamp.
 *
 * Logs name logins and ids. Never a token, a header or an address.
 */

import { accountCopy, fillCopy } from "../../../shared/contract/account-copy.js";
import {
  COLLABORATOR_INVITE_COPY,
  COLLABORATOR_INVITE_REFUSAL_STATUS,
  COLLABORATOR_LIST_TOO_LONG,
  type CollaboratorAccess,
  type CollaboratorAttestation,
  type CollaboratorGithubState,
  type CollaboratorInviteCode,
  INVITATIONS_LIST_FORBIDDEN,
} from "../../../shared/contract/collaborators.js";
import type { Bindings } from "../types/bindings";
import { getDatasetsTokenWithRefresher } from "./github-auth";
import { supersedeOnGrantStatement } from "./github-removals-owed";
import {
  type CollaboratorRepoRole,
  type DirectCollaborator,
  type GrantAuth,
  type GrantWriteOutcome,
  type RepoInvitation,
  deleteRepoInvitation,
  githubRoleForTier,
  invitationPermission,
  isOrgOwnerRefusal,
  listRepoInvitations,
  lookupGitHubUserId,
  needsCollaboratorRoleChange,
  patchRepoInvitationPermission,
  putCollaborator,
  readDirectCollaborators,
  roleRank,
} from "./github/collaborators";
import { errText } from "./github/shared";

/**
 * One deadline over the whole GitHub conversation of a call, kept below the 15 s the website's
 * invite form waits, so the owner is never shown a timeout while a PUT is still being sent and
 * recorded behind it.
 *
 * The arithmetic: the steps run in turn and each is one request bounded at
 * `GRANT_REQUEST_TIMEOUT_MS` (2.5 s, a read's one retry and the sleep before it included): the
 * first read (both lists at once), then the account lookup or the invitation delete (never both),
 * the PUT, and the second read. Four steps are 10 s, and 12 leaves 2 s for minting the token and
 * for a list that runs to a second page. Past the deadline every request aborts, which a read
 * reports as unavailable, so nothing is recorded that a completed read did not show.
 */
export const GRANT_GITHUB_DEADLINE_MS = 12_000;

/** Why a read could not be used, when the reason is one no retry changes. */
export type UnavailableReason =
  | typeof INVITATIONS_LIST_FORBIDDEN
  | typeof COLLABORATOR_LIST_TOO_LONG;

/** What a complete read of GitHub showed for one grant. */
export type GrantGithubSeen = {
  /** The account GitHub showed, when it showed one. */
  userId: number | null;
  login: string | null;
} & (
  | {
      state: "accepted";
      invitation: null;
      /** The listed role, or admin for an organization owner recognized outside the lists. */
      roleName: string;
    }
  | { state: "pending" | "expired"; invitation: RepoInvitation }
  | { state: "absent"; invitation: null }
);

/** What GitHub shows for one grant, or that it could not be read. */
export type GrantGithubRead =
  | ({ available: true } & GrantGithubSeen)
  | { available: false; detail: string; reason: UnavailableReason | null };

/** True when GitHub confirms the grant exists at the requested level or is on its way. */
function confirms(seen: GrantGithubSeen, desired: CollaboratorRepoRole): boolean {
  return (
    seen.state === "pending" ||
    (seen.state === "accepted" && roleRank(seen.roleName) >= roleRank(desired))
  );
}

function needsRoleCorrection(seen: GrantGithubSeen, desired: CollaboratorRepoRole): boolean {
  if (seen.state === "pending") return seen.invitation.permission !== invitationPermission(desired);
  return seen.state === "accepted" && needsCollaboratorRoleChange(seen.roleName, desired);
}

/**
 * A repository's direct collaborators and its invitations, each read to its last page, or the
 * reason they were not. `pages` is what the read cost in requests, complete or not.
 */
export type RepoGrantLists = (
  | {
      available: true;
      collaborators: Array<DirectCollaborator & { id: number }>;
      invitations: RepoInvitation[];
    }
  | { available: false; detail: string; reason: UnavailableReason | null; retryable: boolean }
) & { pages: number };

/**
 * Read the two lists every grant state is decided from. A list that answered non-2xx, threw, timed
 * out, would not parse, held a malformed entry or did not reach its last page makes the WHOLE read
 * unavailable; it is never read as "not there". Two requests when each list fits one page.
 */
export async function readRepoGrantLists(
  repo: string,
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<RepoGrantLists> {
  const [collaborators, invitations] = await Promise.all([
    readDirectCollaborators(repo, auth, deadline),
    listRepoInvitations(repo, auth, deadline),
  ]);
  const pages = collaborators.pages + invitations.pages;
  if (!collaborators.complete || !invitations.complete) {
    const details: string[] = [];
    let tooLong = false;
    let retryable = false;
    for (const list of [collaborators, invitations]) {
      if (list.complete) continue;
      details.push(list.detail);
      tooLong ||= list.tooLong === true;
      retryable ||=
        !list.tooLong && (list.rateLimited || (list.status !== 403 && list.status !== 404));
    }
    const forbidden =
      !invitations.complete && invitations.status === 403 && !invitations.rateLimited;
    return {
      available: false,
      detail: details.join("; "),
      reason: forbidden ? INVITATIONS_LIST_FORBIDDEN : tooLong ? COLLABORATOR_LIST_TOO_LONG : null,
      retryable,
      pages,
    };
  }
  return {
    available: true,
    collaborators: collaborators.items,
    invitations: invitations.items,
    pages,
  };
}

/** True when a list entry is the account of `who`: by the recorded id when there is one, and then ONLY by it. */
export function isGrantAccount(
  who: { githubUserId: number | null; login: string },
  entry: { id: number; login: string },
): boolean {
  return who.githubUserId !== null
    ? entry.id === who.githubUserId
    : entry.login.toLowerCase() === who.login.toLowerCase();
}

/**
 * What two COMPLETE lists show for one person. Matching is by `githubUserId` when the grant has one
 * recorded, and then ONLY by it: a login that matches under another id is another account. Without
 * one it is by login, ignoring case.
 */
export function matchGrant(
  lists: Extract<RepoGrantLists, { available: true }>,
  who: { githubUserId: number | null; login: string },
): GrantGithubSeen {
  const collaborator = lists.collaborators.find((c) => isGrantAccount(who, c));
  if (collaborator) {
    return {
      state: "accepted",
      roleName: collaborator.role_name,
      invitation: null,
      userId: collaborator.id,
      login: collaborator.login,
    };
  }
  const theirs = lists.invitations.filter((i) =>
    isGrantAccount(who, { id: i.userId, login: i.login }),
  );
  // An open invitation beside an expired one is still an open invitation.
  const invitation = theirs.find((i) => !i.expired) ?? theirs[0];
  if (invitation) {
    return {
      state: invitation.expired ? "expired" : "pending",
      invitation,
      userId: invitation.userId,
      login: invitation.login,
    };
  }
  return { state: "absent", invitation: null, userId: null, login: null };
}

/**
 * Read one grant's state from GitHub: {@link readRepoGrantLists}, then {@link matchGrant}. An
 * unavailable read is never a state.
 */
export async function readGrantGithubState(
  repo: string,
  who: { githubUserId: number | null; login: string },
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<GrantGithubRead> {
  const lists = await readRepoGrantLists(repo, auth, deadline);
  if (!lists.available) {
    return { available: false, detail: lists.detail, reason: lists.reason };
  }
  return { available: true, ...matchGrant(lists, who) };
}

export type CollaboratorGrantRequest = {
  repoName: string;
  datasetPk: number;
  datasetId: string;
  granteeUserId: number;
  /** The GitHub handle on the grantee's profile. */
  granteeGithubUsername: string;
  grantedBy: number;
  /**
   * `requested` is an approval of an access request: the grant is then recorded only while that
   * request is still pending, in the same batch that resolves it.
   */
} & (
  | {
      accessType: "requested" | "invited";
      access: CollaboratorAccess;
      attestation: CollaboratorAttestation;
    }
  | { accessType: "invited"; access?: undefined; attestation: null }
);

/** The typed answer of an invite or approve about the GitHub side of a grant. */
export interface CollaboratorGrantAnswer {
  code: CollaboratorInviteCode;
  /** The status the invite route answers with. */
  status: 200 | 409 | 502 | 503;
  message: string;
  /** What the last complete read showed; null when none completed. */
  githubState: CollaboratorGithubState | null;
  /** True when GitHub confirmed the grant and it is recorded. */
  granted: boolean;
  access?: CollaboratorAccess | null;
  detail?: string;
}

/** GitHub confirmed the grant and the database write that records it failed. */
export class GrantRecordError extends Error {
  constructor(cause: unknown) {
    super(`collaborator grant could not be recorded: ${errText(cause)}`);
    this.name = "GrantRecordError";
  }
}

/**
 * An approval found its access request no longer pending when it came to record (it was denied or
 * approved while GitHub was being asked). Nothing was recorded.
 */
export class AccessRequestNotPendingError extends Error {
  constructor() {
    super("the access request is no longer pending");
    this.name = "AccessRequestNotPendingError";
  }
}

const TAG = "[collaborator-grant]";

/** GitHub's ISO 8601 time as SQLite writes one (`YYYY-MM-DD HH:MM:SS`, UTC). */
function sqliteTime(iso: string): string {
  return new Date(iso).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * The one statement that writes the `github_*` columns, for this module and for the reconcile
 * (services/collaborator-reconcile.ts, services/repo-spec.ts). `state` is typed to the four
 * states, so "could not be read" has no way in. A read that showed no account keeps the recorded
 * id and login: they say who the grant was confirmed for.
 */
export function stampStatement(
  db: D1Database,
  req: Pick<CollaboratorGrantRequest, "datasetPk" | "granteeUserId">,
  seen: Pick<GrantGithubSeen, "state" | "invitation" | "userId" | "login">,
  afterDecision = false,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE dataset_collaborators
          SET github_state = ?, github_checked_at = datetime('now'),
              github_invitation_id = ?, github_invited_at = ?,
              github_user_id = COALESCE(?, github_user_id),
              github_login = COALESCE(?, github_login)
        WHERE dataset_id = ? AND user_id = ?${afterDecision ? " AND changes() > 0" : ""}`,
    )
    .bind(
      seen.state,
      seen.invitation?.id ?? null,
      seen.invitation ? sqliteTime(seen.invitation.createdAt) : null,
      seen.userId,
      seen.login,
      req.datasetPk,
      req.granteeUserId,
    );
}

function answer(
  code: CollaboratorInviteCode,
  githubState: CollaboratorGithubState | null,
  opts: { status?: 200 | 409; detail?: string } = {},
): CollaboratorGrantAnswer {
  const refusal = (COLLABORATOR_INVITE_REFUSAL_STATUS as Partial<Record<string, 409 | 502 | 503>>)[
    code
  ];
  return {
    code,
    status: refusal ?? opts.status ?? 200,
    message: accountCopy(COLLABORATOR_INVITE_COPY[code]),
    githubState,
    granted: false,
    ...(opts.detail ? { detail: opts.detail } : {}),
  };
}

function accessConflict(
  githubState: CollaboratorGithubState | null,
  access: CollaboratorAccess | null,
): CollaboratorGrantAnswer {
  const refusal = answer("collaborator_access_differs", githubState);
  if (access === null) refusal.message = accountCopy("collaborator.access.missing");
  return { ...refusal, access };
}

function unavailable(
  reason: UnavailableReason | null,
  githubState: CollaboratorGithubState | null = null,
): CollaboratorGrantAnswer {
  return answer("github_unavailable", githubState, { detail: reason ?? undefined });
}

/**
 * Make sure `granteeGithubUsername` is a collaborator of the dataset's repository, and record
 * exactly what GitHub confirmed. Shared by `POST /datasets/:id/invite` and the access-request
 * approve route; the caller has already established that the grantor may grant and that the
 * grantee has a GitHub handle.
 *
 * In order:
 *  1. Read GitHub. Unavailable: 503, nothing written, an existing row untouched.
 *  2. GitHub shows the requested access: record the grant, its stamp, the upload permission and
 *     the resolution of a pending access request. This also recovers a call that died before the
 *     database write or adopts an invitation someone made on GitHub.
 *  3. A recorded account id that GitHub shows nowhere: look the profile's handle up. Gone (404) or
 *     held by another id: 409, the row stamped `absent`, no invitation sent.
 *  4. `expired`: delete that invitation.
 *  5. Re-read the stored tier before writing. PUT the collaborator or PATCH the open invitation
 *     at the requested tier once. Read GitHub again to confirm the access.
 *  6. If the read does not confirm the access, keep the existing NEMAR decision and record
 *     nothing new. The write's answer picks the refusal: 404 is the handle; 401, 403, 429, 5xx and
 *     no answer are `github_unavailable`; anything else is `github_refused`.
 *
 * GitHub requests, with each list on one page: 2 when nothing is sent, 5 for a first invitation
 * (two reads, the PUT, two reads), and 6 for a renewal (the delete) or a takeover check that passes
 * (the lookup), which is the most; the budget is 8. Each read may be retried once, so the ceiling
 * with every read retried is 11, and each list stops at `GRANT_LIST_MAX_PAGES`. All of it runs
 * under {@link GRANT_GITHUB_DEADLINE_MS}.
 *
 * Concurrent invites can both ask GitHub to send mail. The recording batch lets the first grant set
 * the tier and accepts a later attestation only for that same tier.
 *
 * @throws GrantRecordError when GitHub confirmed the grant and the database write failed. The
 *   same call again finds GitHub's state at step 2 and records it.
 * @throws AccessRequestNotPendingError when an approval's request stopped being pending before
 *   the grant was recorded. Nothing was recorded, and an invitation this call's PUT created is
 *   withdrawn (best effort, logged). If the person had already accepted it, that is logged as
 *   CRITICAL for an admin: GitHub access without a NEMAR record.
 */
export async function ensureCollaboratorGrant(
  env: Bindings,
  db: D1Database,
  req: CollaboratorGrantRequest,
  /**
   * For a test of the deadline only. No route passes it: the deadline of a real call is
   * {@link GRANT_GITHUB_DEADLINE_MS} and nothing in a request can change it.
   */
  opts: { deadlineMs?: number } = {},
): Promise<CollaboratorGrantAnswer> {
  const readGrant = () =>
    db
      .prepare(
        `SELECT dc.github_user_id, p.permission FROM dataset_collaborators dc
         LEFT JOIN user_s3_permissions p ON p.user_id = dc.user_id AND p.s3_prefix = ?
         WHERE dc.dataset_id = ? AND dc.user_id = ?`,
      )
      .bind(req.datasetId, req.datasetPk, req.granteeUserId)
      .first<{ github_user_id: number | null; permission: string | null }>();
  const row = await readGrant();
  const hadRow = row !== null;
  const tier = (permission: string | null | undefined): CollaboratorAccess | null => {
    if (permission === "read") return "read";
    return permission === "write" || permission === "read_write" ? "write" : null;
  };
  if (req.attestation === null && !hadRow) return answer("grant_removed", null);
  if (req.attestation !== null && row && tier(row.permission) !== req.access) {
    return accessConflict(null, tier(row.permission));
  }
  const desired = githubRoleForTier(req.access ?? row?.permission ?? "read");
  const who = { githubUserId: row?.github_user_id ?? null, login: req.granteeGithubUsername };
  const where = `${req.repoName} login=${req.granteeGithubUsername} user=${req.granteeUserId}`;

  const deadline = AbortSignal.timeout(opts.deadlineMs ?? GRANT_GITHUB_DEADLINE_MS);
  let auth: GrantAuth;
  try {
    auth = await getDatasetsTokenWithRefresher(env);
  } catch (e) {
    console.error(`${TAG} ${where}: no GitHub token: ${errText(e)}`);
    return unavailable(null);
  }

  const logUnavailable = (step: string, read: Extract<GrantGithubRead, { available: false }>) => {
    const why =
      read.reason === INVITATIONS_LIST_FORBIDDEN
        ? `${INVITATIONS_LIST_FORBIDDEN}: the installation lacks repository Administration`
        : read.reason === COLLABORATOR_LIST_TOO_LONG
          ? `${COLLABORATOR_LIST_TOO_LONG}: remove entries on GitHub before inviting`
          : "GitHub unavailable";
    console.error(`${TAG} ${where}: ${why} at ${step}; nothing recorded (${read.detail})`);
  };

  const needsPendingRequest = req.accessType === "requested";
  const pending = `SELECT 1 FROM access_requests
                    WHERE dataset_id = ?1 AND user_id = ?2 AND status = 'pending'`;
  const eligible = needsPendingRequest ? `AND EXISTS (${pending})` : "";
  const nonOwner = "AND NOT EXISTS (SELECT 1 FROM datasets WHERE id = ?1 AND owner_user_id = ?2)";

  /** Record a confirmed grant, or withdraw an invitation that lost its NEMAR-side grant. */
  const record = async (
    seen: GrantGithubSeen,
    renewed: boolean,
  ): Promise<CollaboratorGrantAnswer | undefined> => {
    let removed = false;
    let noPendingRequest = false;
    let approvalStillPending = false;
    try {
      const supersede = supersedeOnGrantStatement(db, {
        datasetPk: req.datasetPk,
        datasetId: req.datasetId,
        userId: req.granteeUserId,
        githubUserId: seen.userId,
        login: seen.login ?? req.granteeGithubUsername,
      });
      if (req.attestation === null) {
        // A reconcile renews GitHub access only. It cannot create a grant or an S3 permission.
        const [stamp] = await db.batch([stampStatement(db, req, seen), supersede]);
        removed = !stamp?.meta.changes || !(await readGrant());
      } else {
        // The permission for a first grant is set even if a stale permission row exists. An
        // existing grant's permission is immutable here, including when the tier changed after
        // the preflight read. The next two statements are gated by the preceding row count.
        const [, decision, , resolved, , stillPending] = await db.batch([
          db
            .prepare(
              `INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by)
               SELECT ?2, ?3, ?4, ?5 WHERE NOT EXISTS (
                 SELECT 1 FROM dataset_collaborators WHERE dataset_id = ?1 AND user_id = ?2
               ) ${nonOwner} ${eligible}
               ON CONFLICT (user_id, s3_prefix) DO UPDATE SET
                 permission = excluded.permission, granted_by = excluded.granted_by, granted_at = datetime('now')`,
            )
            .bind(
              req.datasetPk,
              req.granteeUserId,
              req.datasetId,
              req.access === "write" ? "read_write" : "read",
              req.grantedBy,
            ),
          db
            .prepare(
              `INSERT INTO dataset_collaborators
                 (dataset_id, user_id, granted_by, access_type, attested_at, attestation_version)
               SELECT ?1, ?2, ?3, ?4, datetime('now'), ?5
               WHERE EXISTS (
                 SELECT 1 FROM user_s3_permissions WHERE user_id = ?2 AND s3_prefix = ?6
                   AND CASE permission WHEN 'read' THEN 'read' ELSE 'write' END = ?7
               ) ${nonOwner} ${eligible}
               ON CONFLICT (dataset_id, user_id) DO UPDATE SET
                 granted_by = excluded.granted_by, attested_at = excluded.attested_at,
                 attestation_version = excluded.attestation_version`,
            )
            .bind(
              req.datasetPk,
              req.granteeUserId,
              req.grantedBy,
              req.accessType,
              req.attestation.version,
              req.datasetId,
              req.access,
            ),
          stampStatement(db, req, seen, true),
          db
            .prepare(
              `UPDATE access_requests SET status = 'approved', decided_at = CURRENT_TIMESTAMP, decided_by = ?
               WHERE dataset_id = ? AND user_id = ? AND status = 'pending' AND changes() > 0`,
            )
            .bind(req.grantedBy, req.datasetPk, req.granteeUserId),
          supersede,
          ...(needsPendingRequest
            ? [db.prepare(pending).bind(req.datasetPk, req.granteeUserId)]
            : []),
        ]);
        if (!decision?.meta.changes) {
          noPendingRequest = needsPendingRequest && !stillPending?.results.length;
          if (!noPendingRequest) {
            return accessConflict(seen.state, tier((await readGrant())?.permission));
          }
        } else if (needsPendingRequest && !resolved?.meta.changes) {
          approvalStillPending = true;
        }
      }
    } catch (e) {
      console.error(
        `${TAG} CRITICAL ${where}: GitHub shows ${seen.state} but the grant could not be recorded: ${errText(e)}`,
      );
      throw new GrantRecordError(e);
    }
    if (approvalStillPending) {
      console.error(`${TAG} CRITICAL ${where}: grant recorded, request still pending`);
      throw new GrantRecordError("the confirmed grant did not resolve its pending request");
    }
    if (removed || noPendingRequest) {
      const reason = removed ? "the grant was removed" : "the access request stopped being pending";
      console.warn(
        `${TAG} ${where}: ${reason} while GitHub was asked (GitHub shows ${seen.state})`,
      );
      // An invitation this call created must not outlive the refusal. A preexisting invitation
      // belongs to an earlier call, so leave it for normal removal and reconciliation.
      if (renewed && seen.state === "pending") {
        const withdrawn = await deleteRepoInvitation(
          req.repoName,
          seen.invitation.id,
          auth,
          deadline,
        );
        if (withdrawn.answered && (withdrawn.status === 204 || withdrawn.status === 404)) {
          console.warn(
            `${TAG} ${where}: withdrew invitation ${seen.invitation.id}, sent by this call`,
          );
        } else {
          console.error(
            `${TAG} CRITICAL ${where} dataset=${req.datasetId}: ${reason} and invitation ${seen.invitation.id} for account ${seen.userId} could NOT be withdrawn (${withdrawn.answered ? `HTTP ${withdrawn.status}` : withdrawn.detail}); delete it on GitHub`,
          );
        }
      } else if (renewed && seen.state === "accepted") {
        console.error(
          `${TAG} CRITICAL ${where} dataset=${req.datasetId}: ${reason} and account ${seen.userId ?? "unknown"} (${seen.login ?? req.granteeGithubUsername}) holds access on GitHub; remove the collaborator on GitHub or invite them`,
        );
      }
      if (removed) return answer("grant_removed", seen.state);
      throw new AccessRequestNotPendingError();
    }
    if (req.attestation === null && !renewed) return;
    try {
      const audit = await db
        .prepare(
          `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
           SELECT ?, 'dataset_access_granted', 'dataset', ?, ?
           WHERE EXISTS (SELECT 1 FROM dataset_collaborators WHERE dataset_id = ? AND user_id = ?)`,
        )
        .bind(
          req.grantedBy,
          req.datasetId,
          JSON.stringify({
            grantee_user_id: req.granteeUserId,
            access_type: req.accessType,
            access: req.access ?? null,
            attestation_version: req.attestation?.version ?? null,
            github_state: seen.state,
            renewed: hadRow,
          }),
          req.datasetPk,
          req.granteeUserId,
        )
        .run();
      if (!audit.meta.changes) console.error(`${TAG} ${where}: no grant audit row written`);
    } catch (e) {
      console.error(`${TAG} ${where}: audit log write failed: ${errText(e)}`);
    }
  };

  const recorded = { granted: true, access: req.access };

  /** Stamp a row that is kept without a confirmed grant. Never creates one. */
  const stampKept = async (seen: GrantGithubSeen): Promise<void> => {
    if (!hadRow) return;
    try {
      await stampStatement(db, req, seen).run();
    } catch (e) {
      console.error(`${TAG} ${where}: could not stamp ${seen.state}: ${errText(e)}`);
    }
  };

  // 1. What does GitHub show now?
  const first = await readGrantGithubState(req.repoName, who, auth, deadline);
  if (!first.available) {
    logUnavailable("the first read", first);
    return unavailable(first.reason);
  }

  // 2. Already there at the requested role, or on its way: record, send nothing.
  const roleMatches = !needsRoleCorrection(first, desired);
  if (first.state === "accepted" && roleMatches && confirms(first, desired)) {
    const refusal = await record(first, false);
    return (
      refusal ?? {
        ...answer("already_accepted", "accepted", { status: hadRow ? 409 : 200 }),
        ...recorded,
      }
    );
  }
  const recordPending = async (seen: GrantGithubSeen & { invitation: RepoInvitation }) => {
    const refusal = await record(seen, false);
    if (refusal) return refusal;
    const sent = answer("still_pending", "pending");
    return {
      ...sent,
      ...recorded,
      message: fillCopy(sent.message, {
        date: sqliteTime(seen.invitation.createdAt).slice(0, 10),
      }),
    };
  };
  if (first.state === "pending" && roleMatches) return recordPending(first);

  // 3. The account this grant was confirmed for is nowhere on the repository. Before inviting the
  //    handle on the profile, make sure it still names that account.
  if (first.state === "absent" && who.githubUserId !== null) {
    const lookup = await lookupGitHubUserId(req.granteeGithubUsername, auth, deadline);
    if (lookup.status === "unavailable") {
      console.error(`${TAG} ${where}: account lookup unavailable (${lookup.detail})`);
      return unavailable(null, "absent");
    }
    if (lookup.status === "not_found" || lookup.id !== who.githubUserId) {
      console.warn(
        `${TAG} ${where}: the profile's handle ${lookup.status === "not_found" ? "names no account" : `is account ${lookup.id}`}, the grant was confirmed for account ${who.githubUserId}; nothing sent`,
      );
      await stampKept(first);
      return answer(
        lookup.status === "not_found" ? "github_handle_not_found" : "github_handle_changed",
        "absent",
      );
    }
  }

  // 4. An expired invitation is replaced. The login is the one GitHub shows for the account, which
  //    after a rename is not the one on the profile; the same holds for a collaborator whose role
  //    is to be corrected.
  const target = first.login ?? req.granteeGithubUsername;
  if (first.state === "expired") {
    const deleted = await deleteRepoInvitation(req.repoName, first.invitation.id, auth, deadline);
    if (!deleted.answered || (deleted.status !== 204 && deleted.status !== 404)) {
      console.error(
        `${TAG} ${where}: could not delete expired invitation ${first.invitation.id} (${deleted.answered ? `HTTP ${deleted.status}` : deleted.detail}); nothing recorded`,
      );
      return unavailable(null, "expired");
    }
  }

  // 5. A tier change may have committed during the GitHub reads. Check before writing.
  const current = await readGrant();
  if (hadRow && !current) return answer("grant_removed", first.state);
  if (
    current &&
    (row ? current.permission !== row.permission : tier(current.permission) !== req.access)
  ) {
    return accessConflict(first.state, tier(current.permission));
  }
  const correctingInvitation = first.state === "pending";
  let write: GrantWriteOutcome;
  try {
    write = correctingInvitation
      ? await patchRepoInvitationPermission(
          req.repoName,
          first.invitation.id,
          desired,
          auth,
          deadline,
        )
      : await putCollaborator(req.repoName, target, desired, auth, deadline);
  } catch (e) {
    // Only a handle that cannot be a login throws, before any request.
    console.error(`${TAG} ${where}: ${errText(e)}`);
    return answer("github_handle_not_found", null);
  }
  const writeSaid = write.answered ? `HTTP ${write.status}` : `no answer (${write.detail})`;

  if (isOrgOwnerRefusal(write)) {
    const refusal = await record(
      { state: "accepted", roleName: "admin", invitation: null, userId: null, login: target },
      true,
    );
    return refusal ?? { ...answer("already_accepted", "accepted"), ...recorded };
  }

  const notFound = !correctingInvitation && write.answered && write.status === 404;
  if (notFound && !hadRow) {
    console.warn(`${TAG} ${where}: GitHub has no account ${target}; nothing recorded`);
    return answer("github_handle_not_found", null);
  }

  const second = await readGrantGithubState(req.repoName, who, auth, deadline);
  if (!second.available) {
    logUnavailable(`the read after the GitHub write (${writeSaid})`, second);
    return notFound ? answer("github_handle_not_found", null) : unavailable(second.reason);
  }
  if (confirms(second, desired) && !needsRoleCorrection(second, desired)) {
    if (correctingInvitation && second.state === "pending") return recordPending(second);
    const refusal = await record(second, !correctingInvitation);
    if (refusal) return refusal;
    const code = second.state === "accepted" ? "already_accepted" : hadRow ? "resent" : "sent";
    return { ...answer(code, second.state), ...recorded };
  }

  // 6. GitHub shows no grant. Nothing new is recorded; a kept row says what was seen.
  console.error(
    `${TAG} ${where}: the write for ${target} answered ${writeSaid} and GitHub shows ${second.state} without confirming ${desired}; nothing new recorded`,
  );
  if (second.state !== "accepted") await stampKept(second);
  if (notFound) return answer("github_handle_not_found", second.state);
  const transient =
    !write.answered ||
    write.status === 401 ||
    write.status === 403 ||
    write.status === 429 ||
    write.status >= 500;
  return answer(transient ? "github_unavailable" : "github_refused", second.state);
}
