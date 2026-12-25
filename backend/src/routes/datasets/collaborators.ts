/**
 * Collaborator and access-request management: request/approve/deny access,
 * invites, and collaborator listing/removal.
 *
 * Moved verbatim from routes/datasets.ts (#906, epic #902); the only
 * intentional changes are import paths, the register-function wrapper, and
 * reattaching grantCollaborator's doc block (it sat stranded above
 * isDatasetCollaborator in the monolith).
 */

import type { Context } from "hono";
import { z } from "zod";
import { accountCopy } from "../../../../shared/contract/account-copy.js";
import {
  COLLABORATOR_ATTESTATION_REQUIRED,
  COLLABORATOR_ATTESTATION_VERSION,
  COLLABORATOR_INVITE_COPY,
  COLLABORATOR_INVITE_REFUSAL_STATUS,
  type CollaboratorAttestation,
  type CollaboratorGithubRoleUpdate,
  collaboratorAccessSchema,
  collaboratorGrantSchema,
} from "../../../../shared/contract/collaborators.js";
import { authMiddleware } from "../../middleware/auth";
import { cliVersionGuard } from "../../middleware/cliVersion";
import { zValidator } from "../../middleware/validator";
import {
  AccessRequestNotPendingError,
  type CollaboratorGrantAnswer,
  GRANT_GITHUB_DEADLINE_MS,
  GrantRecordError,
  ensureCollaboratorGrant,
  readGrantGithubState,
} from "../../services/collaborator-grants";
import {
  LISTING_REFRESH_AFTER_MINUTES,
  refreshGrantsForListing,
} from "../../services/collaborator-reconcile";
import { resolveEmailConfig, sendAccessRequestEmail } from "../../services/email";
import { getDatasetsToken, getDatasetsTokenWithRefresher } from "../../services/github-auth";
import {
  OWNER_REMOVAL_LIMITS,
  type OwedRemovalReason,
  openOwedRemovals,
  owedStatementsForGrant,
  settleOwedRemovals,
} from "../../services/github-removals-owed";
import {
  githubRoleForTier,
  invitationPermission,
  isOrgOwnerRefusal,
  needsCollaboratorRoleChange,
  patchRepoInvitationPermission,
  putCollaborator,
} from "../../services/github/collaborators";
import { errText } from "../../services/github/shared";
import { type Bindings, type Variables, hasRole } from "../../types/bindings";
import { extractRepoName } from "./shared";
import type { DatasetsRouter } from "./shared";

/**
 * The body of an invite or approve answer about a grant: the typed outcome of
 * `ensureCollaboratorGrant`, whose sentence comes from shared/contract/account-copy.ts. A refusal
 * carries that sentence in `error` as well as in `message`, and the word in `code`: a released CLI
 * prints `error`, which held a sentence on these routes before the codes existed.
 */
function grantBody(
  grant: CollaboratorGrantAnswer,
  extra: Record<string, string>,
): Record<string, unknown> {
  return {
    ...(grant.status === 200 ? {} : { error: grant.message }),
    code: grant.code,
    message: grant.message,
    github_state: grant.githubState,
    ...(grant.access ? { access: grant.access } : {}),
    ...(grant.detail ? { detail: grant.detail } : {}),
    ...extra,
  };
}

/**
 * POST /datasets/:id/invite - Invite a user as collaborator (owner/admin only)
 *
 * Works for both public and private repos.
 */
// Invite by username (CLI) or email (dashboard, #578), mutually exclusive.
// Exported for unit testing the mutual-exclusion contract.
export const inviteSchema = collaboratorGrantSchema
  .extend({
    username: z.string().min(1).optional(),
    email: z.string().email().optional(),
  })
  .refine((d) => (d.username ? 1 : 0) + (d.email ? 1 : 0) === 1, {
    message: "Provide exactly one of 'username' or 'email'",
  });

function hasCurrentAttestation(
  attestation: { version: string } | undefined,
): attestation is CollaboratorAttestation {
  return attestation !== undefined && attestation.version === COLLABORATOR_ATTESTATION_VERSION;
}

function attestationRequired() {
  return {
    code: COLLABORATOR_ATTESTATION_REQUIRED,
    error: accountCopy("collaborator.attestation.required"),
  };
}

function ownerAccessFixed() {
  return { code: "owner_access_fixed", error: accountCopy("collaborator.access.owner_fixed") };
}

async function setCollaboratorGithubRole(
  env: Bindings,
  dataset: { id: number; github_repo: string | null },
  datasetId: string,
  target: { id: number; github_username: string | null },
  actorId: number,
  permission: "read" | "read_write",
): Promise<CollaboratorGithubRoleUpdate> {
  if (!dataset.github_repo) return "unchanged";
  const want = githubRoleForTier(permission);
  const db = env.DB;
  const currentGrant = () =>
    db
      .prepare(
        `SELECT dc.github_user_id FROM dataset_collaborators dc
           JOIN user_s3_permissions p ON p.user_id = dc.user_id AND p.s3_prefix = ?
          WHERE dc.dataset_id = ? AND dc.user_id = ? AND p.permission = ?`,
      )
      .bind(datasetId, dataset.id, target.id, permission)
      .first<{ github_user_id: number | null }>();

  const audit = async (action: string, details: Record<string, unknown>) => {
    try {
      await db
        .prepare(
          "INSERT INTO audit_log (user_id, action, resource_type, resource_id, details) VALUES (?, ?, 'dataset', ?, ?)",
        )
        .bind(
          actorId,
          action,
          datasetId,
          JSON.stringify({ grantee_user_id: target.id, ...details }),
        )
        .run();
    } catch (e) {
      console.error(`[collaborator-role] audit ${datasetId} ${action}: ${errText(e)}`);
    }
  };
  let login = target.github_username ?? "";
  const owed = async (status: string | number) => {
    console.warn(`[collaborator-role] owed ${datasetId} ${login} ${want}: ${status}`);
    await audit("collaborator_github_role_owed", { want, status });
    return "owed" as const;
  };
  try {
    const repo = extractRepoName(dataset.github_repo);
    if (!repo) return owed("invalid repository");
    const grant = await currentGrant();
    if (!grant) return "unchanged";
    if (!login && grant.github_user_id === null) return owed("no GitHub identity");
    const deadline = AbortSignal.timeout(GRANT_GITHUB_DEADLINE_MS);
    const auth = await getDatasetsTokenWithRefresher(env);
    const seen = await readGrantGithubState(
      repo,
      { githubUserId: grant.github_user_id, login },
      auth,
      deadline,
    );
    if (!seen.available) return owed(seen.detail);
    login = seen.login ?? login;

    let from: string | null;
    let write: () => ReturnType<typeof putCollaborator>;
    let expectedStatus: number;
    if (seen.state === "accepted") {
      from = seen.roleName;
      if (!needsCollaboratorRoleChange(from, want)) return "unchanged";
      write = () => putCollaborator(repo, login, want, auth, deadline);
      expectedStatus = 204;
    } else if (seen.state === "pending") {
      from = seen.invitation.permission;
      if (from === invitationPermission(want)) return "unchanged";
      write = () => patchRepoInvitationPermission(repo, seen.invitation.id, want, auth, deadline);
      expectedStatus = 200;
    } else {
      return "unchanged";
    }

    // A removal or another tier change may have committed while GitHub was being read.
    if ((await currentGrant())?.github_user_id !== grant.github_user_id) return "unchanged";
    const result = await write();
    if (isOrgOwnerRefusal(result)) return "unchanged";
    if (!result.answered) return owed(result.detail);
    if (result.status !== expectedStatus) return owed(result.status);
    await audit("collaborator_github_role_set", { from, to: want });
    return "updated";
  } catch (e) {
    return owed(errText(e));
  }
}

/**
 * Shared owner/admin guard + dataset/requester/pending-request resolution for
 * the approve and deny endpoints. Returns a typed error response or the
 * resolved rows.
 */
async function resolveAccessRequest(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
): Promise<
  | { error: Response }
  | {
      dataset: {
        id: number;
        dataset_id: string;
        name: string;
        github_repo: string | null;
        owner_user_id: number;
      };
      requester: { id: number; username: string; github_username: string | null; status: string };
    }
> {
  const datasetId = c.req.param("id");
  const username = c.req.param("username");
  const currentUser = c.get("user");
  const db = c.env.DB;

  const dataset = await db
    .prepare(
      "SELECT id, dataset_id, name, github_repo, owner_user_id FROM datasets WHERE dataset_id = ?",
    )
    .bind(datasetId)
    .first<{
      id: number;
      dataset_id: string;
      name: string;
      github_repo: string | null;
      owner_user_id: number;
    }>();

  if (!dataset) {
    return { error: c.json({ error: "Dataset not found" }, 404) };
  }

  if (dataset.owner_user_id !== currentUser.id && !hasRole(currentUser.role, "admin")) {
    return {
      error: c.json({ error: "Only dataset owner or admin can decide access requests" }, 403),
    };
  }

  const requester = await db
    .prepare(
      "SELECT id, username, github_username, status FROM users WHERE username = ? AND deleted_at IS NULL",
    )
    .bind(username)
    .first<{ id: number; username: string; github_username: string | null; status: string }>();

  if (!requester) {
    return { error: c.json({ error: `User '${username}' not found` }, 404) };
  }

  const reqRow = await db
    .prepare("SELECT status FROM access_requests WHERE dataset_id = ? AND user_id = ?")
    .bind(dataset.id, requester.id)
    .first<{ status: string }>();

  if (!reqRow || reqRow.status !== "pending") {
    return { error: c.json({ error: `No pending access request from '${username}'` }, 404) };
  }

  return { dataset, requester };
}

export function registerCollaboratorRoutes(datasetRoutes: DatasetsRouter): void {
  /**
   * POST /datasets/:id/request-access - Request collaborator access to a dataset
   *
   * Publish-gated (epic #713):
   *  - PUBLIC dataset  -> grant nothing; the data is already world-readable.
   *    Contributions go through PRs; write access is granted by the owner via
   *    `invite`. Returns { action: 'none' }.
   *  - PRIVATE dataset -> record a pending access request and notify the owner;
   *    the owner/admin approves or denies. No auto-grant. Returns
   *    { action: 'requested' }.
   */
  datasetRoutes.post("/:id/request-access", authMiddleware, async (c) => {
    const datasetId = c.req.param("id") as string;
    const user = c.get("user");
    const db = c.env.DB;

    // Get dataset info
    const dataset = await db
      .prepare(
        "SELECT id, dataset_id, name, github_repo, owner_user_id, visibility FROM datasets WHERE dataset_id = ?",
      )
      .bind(datasetId)
      .first<{
        id: number;
        dataset_id: string;
        name: string;
        github_repo: string | null;
        owner_user_id: number;
        visibility: string;
      }>();

    if (!dataset) {
      return c.json({ error: "Dataset not found" }, 404);
    }

    if (!dataset.github_repo) {
      return c.json({ error: "Dataset has no GitHub repository" }, 400);
    }

    // Check if already a collaborator
    const existing = await db
      .prepare("SELECT id FROM dataset_collaborators WHERE dataset_id = ? AND user_id = ?")
      .bind(dataset.id, user.id)
      .first();

    if (existing) {
      return c.json({ error: "You already have access to this dataset" }, 409);
    }

    // Check if user is the owner
    if (dataset.owner_user_id === user.id) {
      return c.json({ error: "You are the owner of this dataset" }, 409);
    }

    // PUBLIC: nothing to grant. Public repos are world-readable; write access is
    // granted by the owner via `invite`, and metadata changes go through PRs. The
    // old behavior auto-granted push + S3 to anyone here, which was meaningless on
    // public data and the main authorization hole on private data.
    if (dataset.visibility === "public") {
      return c.json({
        action: "none",
        message: `${dataset.name} is public and already readable by anyone. To contribute, fork and open a pull request, or ask the owner to invite you for write access.`,
        dataset_id: datasetId,
        github_repo: dataset.github_repo,
      });
    }

    // If a request is already pending, do not reset created_at or re-notify the
    // owner on a repeat call; just acknowledge it.
    const priorRequest = await db
      .prepare("SELECT status FROM access_requests WHERE dataset_id = ? AND user_id = ?")
      .bind(dataset.id, user.id)
      .first<{ status: string }>();
    if (priorRequest?.status === "pending") {
      return c.json({
        action: "requested",
        message: `Your access request for ${dataset.name} is already pending the owner's review.`,
        dataset_id: datasetId,
      });
    }

    // PRIVATE (fail-closed for any non-'public' value): queue a request for the
    // owner to approve. Upsert so a re-request after a denial returns to pending.
    try {
      await db
        .prepare(
          `INSERT INTO access_requests (dataset_id, user_id, status)
           VALUES (?, ?, 'pending')
           ON CONFLICT (dataset_id, user_id)
           DO UPDATE SET status = 'pending', created_at = CURRENT_TIMESTAMP, decided_at = NULL, decided_by = NULL`,
        )
        .bind(dataset.id, user.id)
        .run();
    } catch (error) {
      console.error("Failed to record access request:", error);
      return c.json({ error: "Failed to submit access request" }, 500);
    }

    // Notify the owner (best-effort; the request is durable via the CLI either way).
    try {
      const owner = await db
        .prepare("SELECT email FROM users WHERE id = ? AND deleted_at IS NULL")
        .bind(dataset.owner_user_id)
        .first<{ email: string }>();
      if (owner?.email) {
        const { fromEmail, replyTo, isDev } = resolveEmailConfig(c.env);
        await sendAccessRequestEmail(
          owner.email,
          datasetId,
          dataset.name,
          user.username,
          fromEmail,
          replyTo,
          isDev,
          c.env,
        );
      }
    } catch (emailError) {
      console.error("Failed to send access request notification:", emailError);
    }

    // Audit log (non-critical)
    try {
      await db
        .prepare(
          "INSERT INTO audit_log (user_id, action, resource_type, resource_id, details) VALUES (?, 'dataset_access_requested', 'dataset', ?, ?)",
        )
        .bind(user.id, datasetId, JSON.stringify({ status: "pending" }))
        .run();
    } catch (logError) {
      console.error("Failed to write audit log:", logError);
    }

    return c.json({
      action: "requested",
      message: `Access request submitted for ${dataset.name}. The owner will review it.`,
      dataset_id: datasetId,
    });
  });

  const validateInvite = zValidator("json", inviteSchema);
  datasetRoutes.post("/:id/invite", authMiddleware, cliVersionGuard, validateInvite, async (c) => {
    const datasetId = c.req.param("id");
    const { username, email, access = "read", attestation } = c.req.valid("json");
    const currentUser = c.get("user");
    const db = c.env.DB;

    // Get dataset info
    const dataset = await db
      .prepare(
        "SELECT id, dataset_id, name, github_repo, owner_user_id FROM datasets WHERE dataset_id = ?",
      )
      .bind(datasetId)
      .first<{
        id: number;
        dataset_id: string;
        name: string;
        github_repo: string | null;
        owner_user_id: number;
      }>();

    if (!dataset) {
      return c.json({ error: "Dataset not found" }, 404);
    }

    // Only owner or admin can invite
    if (dataset.owner_user_id !== currentUser.id && !hasRole(currentUser.role, "admin")) {
      return c.json({ error: "Only dataset owner or admin can invite collaborators" }, 403);
    }
    if (!hasCurrentAttestation(attestation)) return c.json(attestationRequired(), 400);

    if (!dataset.github_repo) {
      return c.json({ error: "Dataset has no GitHub repository" }, 400);
    }

    // Find the user to invite, by email (#578) or username. The email path uses
    // structured error codes the dashboard maps to UX copy; the username path
    // keeps its original messages for the CLI.
    let invitee: {
      id: number;
      username: string;
      github_username: string | null;
      status: string;
    } | null;
    if (email) {
      invitee = await db
        .prepare(
          "SELECT id, username, github_username, status FROM users WHERE LOWER(email) = LOWER(?) AND deleted_at IS NULL",
        )
        .bind(email)
        .first<{ id: number; username: string; github_username: string; status: string }>();
      if (!invitee) {
        return c.json(
          {
            error: "user_not_found",
            message: "This person doesn't have a NEMAR account yet — ask them to sign up first.",
          },
          404,
        );
      }
      if (invitee.status !== "approved") {
        return c.json(
          {
            error: "user_pending_approval",
            message: "This person has a NEMAR account but is not approved yet.",
          },
          409,
        );
      }
    } else {
      invitee = await db
        .prepare(
          "SELECT id, username, github_username, status FROM users WHERE username = ? AND deleted_at IS NULL",
        )
        .bind(username)
        .first<{ id: number; username: string; github_username: string; status: string }>();
      if (!invitee) {
        return c.json({ error: `User '${username}' not found` }, 404);
      }
      if (invitee.status !== "approved") {
        return c.json({ error: `User '${username}' is not approved yet` }, 400);
      }
    }
    const inviteeLabel = invitee.username;

    // Web-only signups (migration 0026) can have a NULL github_username. There
    // is nothing to invite on GitHub, so this answers before any GitHub request.
    if (!invitee.github_username) {
      return c.json(
        {
          error: "user_no_github",
          code: "user_no_github",
          message: accountCopy(COLLABORATOR_INVITE_COPY.user_no_github),
        },
        COLLABORATOR_INVITE_REFUSAL_STATUS.user_no_github,
      );
    }

    // Check if invitee is the owner
    if (dataset.owner_user_id === invitee.id) {
      return c.json({ error: `User '${inviteeLabel}' is the owner of this dataset` }, 409);
    }

    // Extract repo name with defensive check
    const repoName = extractRepoName(dataset.github_repo);
    if (!repoName) {
      console.error(`Invalid github_repo format: ${dataset.github_repo}`);
      return c.json({ error: "Dataset has invalid GitHub repository configuration" }, 500);
    }

    // An existing collaborator record is not an answer by itself: its GitHub
    // invitation may have expired or been declined (#2196). The grant function
    // reads GitHub, renews what is dead, and records only what GitHub confirmed.
    let grant: CollaboratorGrantAnswer;
    try {
      grant = await ensureCollaboratorGrant(c.env, db, {
        repoName,
        datasetPk: dataset.id,
        datasetId,
        granteeUserId: invitee.id,
        granteeGithubUsername: invitee.github_username,
        grantedBy: currentUser.id,
        accessType: "invited",
        access,
        attestation,
      });
    } catch (error) {
      if (!(error instanceof GrantRecordError)) throw error;
      return c.json(
        {
          error: "Failed to configure access",
          message:
            "GitHub access was granted but the access record or S3 upload permission could not be set. Contact an administrator.",
          dataset_id: datasetId,
        },
        500,
      );
    }

    return c.json(grantBody(grant, { dataset_id: datasetId, invitee: inviteeLabel }), grant.status);
  });

  /**
   * GET /datasets/:id/access-requests - List access requests (owner/admin only)
   *
   * Defaults to pending; pass ?status=approved|denied to see decided ones.
   */
  datasetRoutes.get("/:id/access-requests", authMiddleware, async (c) => {
    const datasetId = c.req.param("id");
    const currentUser = c.get("user");
    const db = c.env.DB;

    const dataset = await db
      .prepare("SELECT id, owner_user_id FROM datasets WHERE dataset_id = ?")
      .bind(datasetId)
      .first<{ id: number; owner_user_id: number }>();

    if (!dataset) {
      return c.json({ error: "Dataset not found" }, 404);
    }

    if (dataset.owner_user_id !== currentUser.id && !hasRole(currentUser.role, "admin")) {
      return c.json({ error: "Only dataset owner or admin can view access requests" }, 403);
    }

    const requested = c.req.query("status");
    const status =
      requested === "approved" || requested === "denied" || requested === "pending"
        ? requested
        : "pending";

    const rows = await db
      .prepare(
        `SELECT u.username, u.github_username, ar.status, ar.created_at, ar.decided_at
         FROM access_requests ar
         JOIN users u ON ar.user_id = u.id
         WHERE ar.dataset_id = ? AND ar.status = ? AND u.deleted_at IS NULL
         ORDER BY ar.created_at ASC`,
      )
      .bind(dataset.id, status)
      .all();

    const requests = rows.results ?? [];
    return c.json({ dataset_id: datasetId, status, requests, count: requests.length });
  });

  /**
   * POST /datasets/:id/access-requests/:username/approve - grant the request
   * (owner/admin only). Creates the collaborator + S3 permission.
   */
  const approvePath = "/:id/access-requests/:username/approve";
  datasetRoutes.post(approvePath, authMiddleware, cliVersionGuard, async (c) => {
    const datasetId = c.req.param("id") as string;
    const username = c.req.param("username") as string;
    const currentUser = c.get("user");
    const db = c.env.DB;

    const resolved = await resolveAccessRequest(c);
    if ("error" in resolved) return resolved.error;
    const { dataset, requester } = resolved;

    // Old clients send no body at all, even when they set Content-Type.
    const text = await c.req.text();
    let body: unknown = {};
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        return c.json(
          { code: "invalid_json", error: "Malformed JSON in collaborator grant body" },
          400,
        );
      }
    }
    const decision = collaboratorGrantSchema.safeParse(body);
    if (!decision.success) {
      return c.json(
        {
          code: "invalid_collaborator_grant",
          error: "Invalid collaborator grant body",
          issues: decision.error.issues,
        },
        400,
      );
    }
    const { access = "read", attestation } = decision.data;
    if (!hasCurrentAttestation(attestation)) return c.json(attestationRequired(), 400);

    if (requester.id === dataset.owner_user_id) return c.json(ownerAccessFixed(), 409);

    // The requester must be a usable grant target: approved + a linked GitHub
    // account. Web-only signups (migration 0026) can have a NULL github_username;
    // granting to an empty username would make a phantom GitHub collaborator that
    // can never be removed. Mirrors the invite endpoint's status guard.
    if (requester.status !== "approved") {
      return c.json({ error: `User '${username}' is not an approved account` }, 400);
    }
    if (!requester.github_username) {
      return c.json({ error: `User '${username}' has no linked GitHub account` }, 400);
    }

    if (!dataset.github_repo) {
      return c.json({ error: "Dataset has no GitHub repository" }, 400);
    }
    const repoName = extractRepoName(dataset.github_repo);
    if (!repoName) {
      console.error(`Invalid github_repo format: ${dataset.github_repo}`);
      return c.json({ error: "Dataset has invalid GitHub repository configuration" }, 500);
    }

    // The same grant function as invite. It resolves the pending request in the
    // batch that records the grant, so a grant GitHub did not confirm leaves the
    // request pending and returns the typed refusal.
    let grant: CollaboratorGrantAnswer;
    try {
      grant = await ensureCollaboratorGrant(c.env, db, {
        repoName,
        datasetPk: dataset.id,
        datasetId,
        granteeUserId: requester.id,
        granteeGithubUsername: requester.github_username,
        grantedBy: currentUser.id,
        accessType: "requested",
        access,
        attestation,
      });
    } catch (error) {
      // Denied (or approved) by someone else while GitHub was being asked: the
      // same answer as a request that was not pending to begin with.
      if (error instanceof AccessRequestNotPendingError) {
        return c.json({ error: `No pending access request from '${username}'` }, 404);
      }
      if (!(error instanceof GrantRecordError)) throw error;
      // GitHub confirmed the grant but the database write failed; the request
      // stays pending and a retry is safe (the grant is idempotent).
      return c.json(
        {
          error: "Failed to configure access",
          message:
            "GitHub access was granted but the access record or S3 upload permission could not be set. Retry this approve once; the grant is idempotent.",
          dataset_id: datasetId,
          username,
        },
        500,
      );
    }

    // A confirmed grant resolved the request, whatever it found on GitHub: a
    // collaborator who already had access is an approved request, not a conflict.
    return c.json(
      grantBody(grant.granted ? { ...grant, status: 200 } : grant, {
        dataset_id: datasetId,
        username,
      }),
      grant.granted ? 200 : grant.status,
    );
  });

  /**
   * POST /datasets/:id/access-requests/:username/deny - reject the request
   * (owner/admin only). No GitHub/S3 grant; the user may request again later.
   */
  datasetRoutes.post("/:id/access-requests/:username/deny", authMiddleware, async (c) => {
    const datasetId = c.req.param("id");
    const username = c.req.param("username");
    const currentUser = c.get("user");
    const db = c.env.DB;

    const resolved = await resolveAccessRequest(c);
    if ("error" in resolved) return resolved.error;
    const { dataset, requester } = resolved;

    await db
      .prepare(
        "UPDATE access_requests SET status = 'denied', decided_at = CURRENT_TIMESTAMP, decided_by = ? WHERE dataset_id = ? AND user_id = ?",
      )
      .bind(currentUser.id, dataset.id, requester.id)
      .run();

    try {
      await db
        .prepare(
          "INSERT INTO audit_log (user_id, action, resource_type, resource_id, details) VALUES (?, 'dataset_access_denied', 'dataset', ?, ?)",
        )
        .bind(currentUser.id, datasetId, JSON.stringify({ requester: username }))
        .run();
    } catch (logError) {
      console.error("Failed to write audit log:", logError);
    }

    return c.json({
      message: `Access denied for '${username}' on ${dataset.name}`,
      dataset_id: datasetId,
      username,
    });
  });

  /**
   * GET /datasets/:id/collaborators - List collaborators for a dataset
   */
  datasetRoutes.get("/:id/collaborators", authMiddleware, async (c) => {
    const datasetId = c.req.param("id");
    const currentUser = c.get("user");
    const db = c.env.DB;

    // Get dataset info
    const dataset = await db
      .prepare("SELECT id, owner_user_id FROM datasets WHERE dataset_id = ?")
      .bind(datasetId)
      .first<{ id: number; owner_user_id: number }>();

    if (!dataset) {
      return c.json({ error: "Dataset not found" }, 404);
    }

    // Only owner or admin can view collaborators
    if (dataset.owner_user_id !== currentUser.id && !hasRole(currentUser.role, "admin")) {
      return c.json({ error: "Only dataset owner or admin can view collaborators" }, 403);
    }

    const listSql = `SELECT u.username, u.github_username, dc.access_type, dc.granted_at,
                CASE p.permission WHEN 'read' THEN 'read'
                  WHEN 'write' THEN 'write' WHEN 'read_write' THEN 'write' END AS access,
                g.username as granted_by_username,
                dc.github_state, dc.github_checked_at, dc.github_invitation_id,
                dc.github_invited_at, dc.github_user_id, dc.github_login
         FROM dataset_collaborators dc
         JOIN users u ON dc.user_id = u.id AND u.deleted_at IS NULL
         LEFT JOIN users g ON dc.granted_by = g.id
         LEFT JOIN user_s3_permissions p ON p.user_id = dc.user_id AND p.s3_prefix = ?
         WHERE dc.dataset_id = ?
         ORDER BY dc.granted_at DESC`;

    // The stamps go stale on their own (an invitation expires, a person accepts). When any row of
    // a person with a GitHub handle was never checked, or was checked more than
    // LISTING_REFRESH_AFTER_MINUTES ago, GitHub is read once for the dataset before the list is
    // served. A person with no handle has nothing to check and never causes a read. The refresh
    // only reads GitHub, is bounded, and cannot fail the listing: when GitHub could not be read
    // the stored values are served with `github_state_stale`.
    const due = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM dataset_collaborators dc
           JOIN users u ON dc.user_id = u.id AND u.deleted_at IS NULL
          WHERE dc.dataset_id = ?
            AND u.github_username IS NOT NULL AND TRIM(u.github_username) <> ''
            AND (dc.github_checked_at IS NULL
                 OR dc.github_checked_at < datetime('now', '-${LISTING_REFRESH_AFTER_MINUTES} minutes'))`,
      )
      .bind(dataset.id)
      .first<{ n: number }>();
    const stale =
      (due?.n ?? 0) > 0 ? (await refreshGrantsForListing(c.env, dataset.id)).stale : false;

    const collaborators = await db.prepare(listSql).bind(datasetId, dataset.id).all();

    return c.json({
      dataset_id: datasetId,
      collaborators: collaborators.results,
      count: collaborators.results.length,
      github_state_stale: stale,
      ...(stale ? { github_state_note: accountCopy("collaborator.github.stale_note") } : {}),
    });
  });

  /** Commit the tier and attestation, then apply the repository role. */
  datasetRoutes.put(
    "/:id/collaborators/:username/access",
    authMiddleware,
    cliVersionGuard,
    zValidator("json", collaboratorAccessSchema),
    async (c) => {
      const datasetId = c.req.param("id");
      const username = c.req.param("username");
      const { access, attestation } = c.req.valid("json");
      const actor = c.get("user");
      const db = c.env.DB;
      const dataset = await db
        .prepare("SELECT id, owner_user_id, github_repo FROM datasets WHERE dataset_id = ?")
        .bind(datasetId)
        .first<{ id: number; owner_user_id: number; github_repo: string | null }>();
      if (!dataset) return c.json({ error: "Dataset not found" }, 404);
      if (dataset.owner_user_id !== actor.id && !hasRole(actor.role, "admin")) {
        return c.json({ error: accountCopy("collaborator.access.change_forbidden") }, 403);
      }
      if (!hasCurrentAttestation(attestation)) return c.json(attestationRequired(), 400);
      const { version } = attestation;
      const permission = access === "write" ? "read_write" : "read";

      const target = await db
        .prepare("SELECT id, github_username FROM users WHERE username = ? AND deleted_at IS NULL")
        .bind(username)
        .first<{ id: number; github_username: string | null }>();
      if (!target) return c.json({ error: "User is not a collaborator on this dataset" }, 404);
      if (target.id === dataset.owner_user_id) return c.json(ownerAccessFixed(), 409);

      // Read the previous tier inside the batch. If removal won the race, all three
      // statements select no collaborator and the request cannot restore permission.
      const [audit] = await db.batch([
        db
          .prepare(
            `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
           SELECT ?, 'dataset_access_changed', 'dataset', ?,
             json_object('grantee_user_id', dc.user_id, 'from',
               CASE p.permission WHEN 'read' THEN 'read'
                 WHEN 'write' THEN 'write' WHEN 'read_write' THEN 'write' END,
               'to', ?, 'attestation_version', ?, 'previous_granted_by', dc.granted_by)
           FROM dataset_collaborators dc
           LEFT JOIN user_s3_permissions p ON p.user_id = dc.user_id AND p.s3_prefix = ?
           WHERE dc.dataset_id = ? AND dc.user_id = ?`,
          )
          .bind(actor.id, datasetId, access, version, datasetId, dataset.id, target.id),
        db
          .prepare(
            `UPDATE dataset_collaborators
              SET granted_by = ?, attested_at = datetime('now'), attestation_version = ?
            WHERE dataset_id = ? AND user_id = ?`,
          )
          .bind(actor.id, version, dataset.id, target.id),
        db
          .prepare(
            `INSERT INTO user_s3_permissions (user_id, s3_prefix, permission, granted_by)
           SELECT user_id, ?, ?, ? FROM dataset_collaborators WHERE dataset_id = ? AND user_id = ?
           ON CONFLICT (user_id, s3_prefix) DO UPDATE SET permission = excluded.permission`,
          )
          .bind(datasetId, permission, actor.id, dataset.id, target.id),
      ]);
      if (!audit?.meta.changes) {
        console.warn(
          `[collaborator-access] dataset=${datasetId} user=${target.id}: no tier-change audit row written`,
        );
        return c.json({ error: "User is not a collaborator on this dataset" }, 404);
      }
      const github = await setCollaboratorGithubRole(
        c.env,
        dataset,
        datasetId,
        target,
        actor.id,
        permission,
      );
      return c.json({ dataset_id: datasetId, user_id: target.id, access, github });
    },
  );

  /**
   * DELETE /datasets/:id/collaborators/:username - Remove a collaborator (#577).
   *
   * Owner or admin only. Removes the dataset_collaborators row + the per-dataset
   * S3 permission (the authoritative upload gate) and revokes GitHub push.
   * 404 if the user is not a collaborator on this dataset; 403 if not owner/admin.
   */
  datasetRoutes.delete("/:id/collaborators/:username", authMiddleware, async (c) => {
    const datasetId = c.req.param("id");
    const targetUsername = c.req.param("username");
    const currentUser = c.get("user");
    const db = c.env.DB;

    const dataset = await db
      .prepare("SELECT id, owner_user_id, github_repo FROM datasets WHERE dataset_id = ?")
      .bind(datasetId)
      .first<{ id: number; owner_user_id: number; github_repo: string | null }>();

    if (!dataset) {
      return c.json({ error: "Dataset not found" }, 404);
    }

    if (dataset.owner_user_id !== currentUser.id && !hasRole(currentUser.role, "admin")) {
      return c.json({ error: "Only dataset owner or admin can remove collaborators" }, 403);
    }

    const target = await db
      .prepare(
        "SELECT id, username, github_username FROM users WHERE username = ? AND deleted_at IS NULL",
      )
      .bind(targetUsername)
      .first<{ id: number; username: string; github_username: string | null }>();

    if (!target) {
      return c.json({ error: "not_found", message: `User '${targetUsername}' not found` }, 404);
    }

    // Removing the owner is out of scope (owner transfer is its own flow).
    if (target.id === dataset.owner_user_id) {
      return c.json(
        { error: "cannot_remove_owner", message: "The dataset owner cannot be removed." },
        400,
      );
    }

    // The dataset_collaborators row is the membership index; 404 if absent.
    const membership = await db
      .prepare("SELECT id FROM dataset_collaborators WHERE dataset_id = ? AND user_id = ?")
      .bind(dataset.id, target.id)
      .first<{ id: number }>();

    if (!membership) {
      return c.json(
        {
          error: "not_found",
          message: `User '${targetUsername}' is not a collaborator on this dataset`,
        },
        404,
      );
    }

    // The NEMAR-side removal first, in one batch with the record of the GitHub work it leaves:
    // the upload permission (the upload gate), the membership row, and one `github_removals_owed`
    // record for the repository (services/github-removals-owed.ts). GitHub is asked only after
    // this commits, so GitHub being down, slow or unreadable can never keep the access, and the
    // record means a failed or interrupted cancellation is still owed afterward. A throw is fatal
    // -> 500 with nothing removed (the batch is atomic), and the retry is clean.
    try {
      const owedStatements = owedStatementsForGrant(
        db,
        dataset.id,
        target.id,
        target.github_username,
      );
      const results = await db.batch([
        // First: they read the row the last statement deletes.
        ...owedStatements,
        db
          .prepare("DELETE FROM user_s3_permissions WHERE user_id = ? AND s3_prefix = ?")
          .bind(target.id, datasetId),
        db
          .prepare("DELETE FROM dataset_collaborators WHERE dataset_id = ? AND user_id = ?")
          .bind(dataset.id, target.id),
      ]);
      // changes=0 on the S3 delete is a benign idempotent case (no row -> no access).
      if ((results[owedStatements.length]?.meta.changes ?? 0) === 0) {
        console.warn(
          `[collaborators] no user_s3_permissions row for user=${target.id} prefix=${datasetId} (already absent)`,
        );
      }
    } catch (err) {
      console.error(`[collaborators] DB removal failed for ${datasetId}/user=${target.id}:`, err);
      return c.json({ error: "Failed to remove collaborator access" }, 500);
    }

    // Now GitHub: the collaborator entry and every invitation of theirs, open or expired, found by
    // a fresh read of this one repository. An open invitation is a grant not yet used, and it ends
    // with the grant. Best-effort for the ANSWER (still 204), never for the work: what GitHub did
    // not confirm stays on the record. `none` means nothing named the person on GitHub (no handle,
    // no recorded id), so there was nothing to ask; `nothing` means GitHub was asked and held
    // nothing of theirs.
    let githubOutcome:
      | "ended"
      | "nothing"
      | "none"
      | "repository_gone"
      | "superseded"
      | OwedRemovalReason = "none";
    try {
      const owed = (await openOwedRemovals(db, target.id)).filter(
        (record) => record.dataset_id === datasetId,
      );
      if (owed.length > 0) {
        const settled = await settleOwedRemovals(c.env, db, owed, {
          limits: OWNER_REMOVAL_LIMITS,
          by: "request",
        });
        githubOutcome =
          settled.owed[0]?.reason ??
          (settled.ended > 0
            ? "ended"
            : settled.repositoryGone > 0
              ? "repository_gone"
              : settled.superseded > 0
                ? "superseded"
                : "nothing");
      }
    } catch (err) {
      githubOutcome = "unavailable";
      console.error(
        `[collaborators] GitHub removal failed for ${datasetId}/user=${target.id}:`,
        err,
      );
    }

    // Audit log (non-fatal).
    try {
      await db
        .prepare(
          "INSERT INTO audit_log (user_id, action, resource_type, resource_id, details) VALUES (?, 'dataset_collaborator_removed', 'dataset', ?, ?)",
        )
        .bind(
          currentUser.id,
          datasetId,
          JSON.stringify({
            removed_user_id: target.id,
            removed_username: target.username,
            // What GitHub confirmed. `unavailable` and `budget` are still owed on the record.
            github: githubOutcome,
          }),
        )
        .run();
    } catch (err) {
      console.error("Failed to write collaborator-removal audit log:", err);
    }

    return c.body(null, 204);
  });
}
