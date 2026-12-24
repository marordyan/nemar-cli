/**
 * Dataset collaborators: what GitHub confirmed about a grant, and what an invite did (#2196).
 *
 * A collaborator record is the dataset owner's decision and the NEMAR-side grant. Beside it NEMAR
 * stores what GitHub showed for the repository invitation behind it, as one of the four states
 * below. The backend's one writer of those columns, the invite and approve routes, the CLI and the
 * website all read the vocabulary from here; the sentences shown for each live in
 * ./account-copy.ts under `collaborator.github.*` and `collaborator.invite.*`.
 *
 * The schemas of the administrator's reconcile (`POST /admin/collaborators/reconcile`) are at the
 * foot of the file.
 *
 * Kept out of ./index.ts, like ./admin-user.ts: a dataset owner's surface, not a catalog one.
 *
 * Zero deps beyond zod (extraction-ready for @nemar/contract).
 */

import { z } from "zod";
import type { AccountCopyKey } from "./account-copy.js";
import { DATASET_ID_RE } from "./zarr-index.js";

export const COLLABORATOR_ATTESTATION_VERSION = "2026-12-1";
export const COLLABORATOR_ATTESTATION_REQUIRED = "attestation_required";
export const COLLABORATOR_ACCESS = ["read", "write"] as const;
export type CollaboratorAccess = (typeof COLLABORATOR_ACCESS)[number];
export type CollaboratorGithubRoleUpdate = "updated" | "unchanged" | "owed";

export const collaboratorGrantSchema = z.object({
  access: z.enum(COLLABORATOR_ACCESS).optional(),
  attestation: z.object({ version: z.string() }).optional(),
});
export const collaboratorAccessSchema = collaboratorGrantSchema.extend({
  access: z.enum(COLLABORATOR_ACCESS),
});
export type CollaboratorAttestation = { version: typeof COLLABORATOR_ATTESTATION_VERSION };
export type CollaboratorGrantDecision = {
  access: CollaboratorAccess;
  attestation: CollaboratorAttestation;
};

/**
 * What GitHub shows for one grant: `accepted` (a direct collaborator of the repository),
 * `pending` (an open invitation), `expired` (an invitation GitHub marks expired; it does so after
 * 7 days), `absent` (neither, which is also what a declined invitation leaves).
 *
 * There is deliberately no fifth value for "GitHub could not be read". That is not something
 * GitHub said, so it is never stored: the stored state is NULL (never checked) or the last state a
 * complete read showed.
 */
export const COLLABORATOR_GITHUB_STATES = ["accepted", "pending", "expired", "absent"] as const;
export type CollaboratorGithubState = (typeof COLLABORATOR_GITHUB_STATES)[number];
export const collaboratorGithubStateSchema = z.enum(COLLABORATOR_GITHUB_STATES);

/**
 * Every answer `POST /datasets/:id/invite` and the access-request approve route give about the
 * GitHub side of a grant, as the response's `code`.
 */
export const COLLABORATOR_INVITE_CODES = [
  "sent",
  "resent",
  "still_pending",
  "already_accepted",
  "github_unavailable",
  "github_refused",
  "github_handle_not_found",
  "github_handle_changed",
  "user_no_github",
  "collaborator_access_differs",
  "grant_removed",
] as const;
export type CollaboratorInviteCode = (typeof COLLABORATOR_INVITE_CODES)[number];
export const collaboratorInviteCodeSchema = z.enum(COLLABORATOR_INVITE_CODES);

/** The one sentence for each code. `still_pending` carries a `{date}` to fill. */
export const COLLABORATOR_INVITE_COPY: Record<CollaboratorInviteCode, AccountCopyKey> = {
  sent: "collaborator.invite.sent",
  resent: "collaborator.invite.resent",
  still_pending: "collaborator.invite.still_pending",
  already_accepted: "collaborator.invite.already_accepted",
  github_unavailable: "collaborator.invite.github_unavailable",
  github_refused: "collaborator.invite.github_refused",
  github_handle_not_found: "collaborator.invite.handle_not_found",
  github_handle_changed: "collaborator.invite.handle_changed",
  user_no_github: "collaborator.invite.no_handle",
  collaborator_access_differs: "collaborator.access.differs",
  grant_removed: "collaborator.invite.grant_removed",
};

/**
 * The status of a refusal. A code that is absent here is not a refusal: `sent`, `resent` and
 * `still_pending` are always 200, and `already_accepted` is 409 only when the collaborator record
 * already existed and GitHub already showed access (the one true "already has access").
 *
 * `github_unavailable` (GitHub could not be asked, or did not answer in time) is the only one
 * worth an immediate retry, which is why it is a 503 and `github_refused` a 502.
 */
export const COLLABORATOR_INVITE_REFUSAL_STATUS = {
  github_unavailable: 503,
  github_refused: 502,
  github_handle_not_found: 409,
  github_handle_changed: 409,
  user_no_github: 409,
  collaborator_access_differs: 409,
  grant_removed: 409,
} as const satisfies Partial<Record<CollaboratorInviteCode, number>>;

/**
 * The machine detail on a `github_unavailable` answer when GitHub refused to list the repository's
 * invitations (403): the installation lacks the permission, which no retry fixes.
 */
export const INVITATIONS_LIST_FORBIDDEN = "invitations_list_forbidden";

/**
 * The machine detail on a `github_unavailable` answer when the repository's collaborators or
 * invitations run past the pages NEMAR reads: nobody can be invited to that repository until
 * entries are removed on GitHub, and no retry changes that either.
 */
export const COLLABORATOR_LIST_TOO_LONG = "collaborator_list_too_long";

/**
 * The codes a non-2xx answer can carry (`already_accepted` only as the 409). On these the body's
 * `error` holds the SENTENCE, as it did before the codes existed, because a released CLI prints
 * `error`; the word is in `code`. The one exception is `user_no_github`, whose `error` has always
 * been that word.
 */
export const COLLABORATOR_INVITE_REFUSAL_CODES: readonly string[] = [
  "already_accepted",
  "github_unavailable",
  "github_refused",
  "github_handle_not_found",
  "github_handle_changed",
  "user_no_github",
  "collaborator_access_differs",
  "grant_removed",
] satisfies readonly CollaboratorInviteCode[];

/** The body of an invite or approve answer about a grant. */
export const collaboratorInviteResponseSchema = z
  .object({
    code: collaboratorInviteCodeSchema,
    message: z.string(),
    /** What the last complete read of GitHub showed; null when none completed. */
    github_state: collaboratorGithubStateSchema.nullable(),
    dataset_id: z.string(),
    /** Set on a refusal: the sentence again (the word, for `user_no_github`), for a client that reads `error`. */
    error: z.string().optional(),
    detail: z.string().optional(),
    access: z.enum(COLLABORATOR_ACCESS).optional(),
  })
  .passthrough();
export type CollaboratorInviteResponse = z.infer<typeof collaboratorInviteResponseSchema>;

/** One row of `GET /datasets/:id/collaborators`. The `github_*` fields are returned as stored. */
export const collaboratorListItemSchema = z.object({
  username: z.string(),
  github_username: z.string().nullable(),
  access_type: z.string(),
  // An older API does not send the tier. A current API returns null if the permission is missing.
  access: z.enum(COLLABORATOR_ACCESS).nullish(),
  granted_at: z.string(),
  granted_by_username: z.string().nullable(),
  /**
   * NULL: never checked against GitHub. Since the listing checks a row before serving it, a NULL
   * in a listing that is not stale means the person has no GitHub handle on their profile (there
   * is nothing to check); in a stale one it can also be a row GitHub could not be read for yet.
   */
  github_state: collaboratorGithubStateSchema.nullable(),
  github_checked_at: z.string().nullable(),
  github_invitation_id: z.number().int().nullable(),
  github_invited_at: z.string().nullable(),
  github_user_id: z.number().int().nullable(),
  github_login: z.string().nullable(),
});
export type CollaboratorListItem = z.infer<typeof collaboratorListItemSchema>;

export const collaboratorListResponseSchema = z.object({
  dataset_id: z.string(),
  collaborators: z.array(collaboratorListItemSchema),
  count: z.number().int(),
  /**
   * True when GitHub could not be read for this listing, in whole or for some of its rows: the
   * `github_*` fields are then the stored ones, from the last check that completed. The list
   * itself is never refused over GitHub. Optional, read as false: a backend from before the field
   * existed does not send it.
   */
  github_state_stale: z.boolean().optional().default(false),
  /** The sentence for a stale listing (`collaborator.github.stale_note`); absent otherwise. */
  github_state_note: z.string().optional(),
});
export type CollaboratorListResponse = z.infer<typeof collaboratorListResponseSchema>;

// ---------------------------------------------------------------------------
// POST /admin/collaborators/reconcile
// ---------------------------------------------------------------------------

/** The most datasets one reconcile call reads, and the number it reads when none is given. */
export const COLLABORATOR_RECONCILE_MAX_LIMIT = 100;
export const COLLABORATOR_RECONCILE_DEFAULT_LIMIT = 50;
/** The most renewals one call attempts: each one can make GitHub mail a person. */
export const COLLABORATOR_RECONCILE_MAX_RENEWALS = 50;

/**
 * An administrator's reconcile of one account's or one dataset's grants. There is no "everything":
 * at least one of `username` and `dataset_id` is required. Without `apply` it is a dry run that
 * reads GitHub and writes nothing; `reinvite` renews a grant GitHub shows as `expired` or `absent`
 * and acts only together with `apply`.
 *
 * The matching datasets are read in dataset id order, at most `limit` per call, starting after
 * `after` (a dataset id; the start when absent). The answer's `next_after` is the `after` of the
 * next call, so a pass over many datasets advances whether or not the calls write anything.
 */
export const collaboratorReconcileRequestFields = z.object({
  username: z.string().min(1).max(64).optional(),
  dataset_id: z.string().min(1).max(32).optional(),
  reinvite: z.boolean().optional(),
  apply: z.boolean().optional(),
  limit: z.number().int().min(1).max(COLLABORATOR_RECONCILE_MAX_LIMIT).optional(),
  after: z.string().regex(DATASET_ID_RE, "a NEMAR dataset id").optional(),
});

/** The rule the fields alone cannot say: a scope is required. */
export const collaboratorReconcileScopeRule = {
  check: (body: { username?: string; dataset_id?: string }) =>
    body.username !== undefined || body.dataset_id !== undefined,
  message: "Give a username, a dataset_id, or both",
} as const;

/**
 * The request as a client builds it. Open to unknown keys, like every schema of the contract, so
 * an older client is never broken by a newer one; the route itself refuses a field it does not
 * know (routes/admin/collaborators.ts), because a misspelled `apply` must not pass for a dry run.
 */
export const collaboratorReconcileRequestSchema = collaboratorReconcileRequestFields.refine(
  collaboratorReconcileScopeRule.check,
  { message: collaboratorReconcileScopeRule.message },
);
export type CollaboratorReconcileRequest = z.infer<typeof collaboratorReconcileRequestSchema>;

/**
 * What happened to one grant: `read` (a dry run saw it), `stamped`, `would_renew` (a dry run with
 * `reinvite`), `no_handle` (the person has no GitHub handle, so nothing was asked),
 * `undetermined` (the grant may be an organization owner's and the owners could not be read),
 * `not_reached` (the call stopped before this grant's renewal), `account_not_active` (a renewal
 * was asked for and the account is not `approved`: nothing is sent and no permission is written
 * for it), `record_failed` (GitHub confirmed
 * a renewal and the database write failed; the same call again records it), or the invite code a
 * renewal answered with (`resent`, `github_unavailable`, `github_handle_changed`, ...).
 */
export const COLLABORATOR_RECONCILE_OUTCOMES = [
  "read",
  "stamped",
  "would_renew",
  "no_handle",
  "undetermined",
  "not_reached",
  "record_failed",
  "account_not_active",
  ...COLLABORATOR_INVITE_CODES,
] as const;
export type CollaboratorReconcileOutcome = (typeof COLLABORATOR_RECONCILE_OUTCOMES)[number];

/**
 * The outcomes that leave a grant settled: read or recorded as GitHub shows it, or renewed, or an
 * invitation already open or accepted. A batch is clean only when every grant it reported has one
 * of these, so a clean batch leaves nothing to send. `would_renew` is therefore unsettled: a dry run
 * with `reinvite` that finds work to do is not clean.
 */
export const COLLABORATOR_RECONCILE_SETTLED_OUTCOMES = [
  "read",
  "stamped",
  "sent",
  "resent",
  "still_pending",
  "already_accepted",
] as const satisfies readonly CollaboratorReconcileOutcome[];

/**
 * Every other outcome: nothing could be said or done for the grant, or the attempt failed. Each
 * outcome is in exactly one of the two lists; a test holds that.
 */
export const COLLABORATOR_RECONCILE_UNSETTLED_OUTCOMES = [
  "would_renew",
  "no_handle",
  "undetermined",
  "not_reached",
  "record_failed",
  "account_not_active",
  "github_unavailable",
  "github_refused",
  "github_handle_not_found",
  "github_handle_changed",
  "user_no_github",
  "collaborator_access_differs",
  "grant_removed",
] as const satisfies readonly CollaboratorReconcileOutcome[];

/**
 * The one statement of the reconcile's paging rule, used by the route and by the tests that stand in
 * for it. The matching dataset ids are taken in ascending order (JavaScript string order, which is
 * SQLite's BINARY order for these ids); the batch is the first `limit` of them after `after`. Once
 * the call has worked, `finished` names the datasets of the batch it finished: only the unbroken
 * prefix of finished datasets counts, so the cursor never passes a dataset the call did not finish.
 * `remaining` is the number of matching datasets after that prefix, and `next_after` the last id of
 * the prefix (or `after` when the prefix is empty), null when nothing remains.
 */
export function collaboratorReconcilePage(
  ids: readonly string[],
  after: string | undefined,
  limit: number,
  finished: ReadonlySet<string> = new Set(),
): { batch: string[]; remaining: number; next_after: string | null } {
  const ordered = [...ids].sort();
  const matching = after === undefined ? ordered : ordered.filter((id) => id > after);
  const batch = matching.slice(0, limit);
  let passed = 0;
  while (passed < batch.length && finished.has(batch[passed] as string)) passed++;
  const remaining = matching.length - passed;
  const last = passed > 0 ? batch[passed - 1] : after;
  return { batch, remaining, next_after: remaining > 0 ? (last ?? null) : null };
}

export const collaboratorReconcileGrantSchema = z.object({
  dataset_id: z.string(),
  /** The NEMAR username of the collaborator. */
  username: z.string(),
  /** What a complete read of GitHub showed; null when none completed or nothing can be said. */
  github_state: collaboratorGithubStateSchema.nullable(),
  outcome: z.enum(COLLABORATOR_RECONCILE_OUTCOMES),
});
export type CollaboratorReconcileGrant = z.infer<typeof collaboratorReconcileGrantSchema>;

export const collaboratorReconcileResponseSchema = z.object({
  apply: z.boolean(),
  reinvite: z.boolean(),
  /** One entry per matching grant of every dataset the call read. */
  grants: z.array(collaboratorReconcileGrantSchema),
  /** Grants by the state GitHub showed. */
  states: z.partialRecord(collaboratorGithubStateSchema, z.number().int()),
  /** Invitations sent by this call. Zero without `apply` and `reinvite`. */
  renewed: z.number().int(),
  /**
   * Renewals this call attempted, whatever each came to. This is what the cap of
   * COLLABORATOR_RECONCILE_MAX_RENEWALS counts, because an attempt can send GitHub a request that
   * mails a person and still end as a refusal.
   */
  renewals_attempted: z.number().int(),
  /** Grants a dry run with `reinvite` found `expired` or `absent`. */
  would_renew: z.number().int(),
  /**
   * Matching datasets after the last one this call finished (or after `after`, when it finished
   * none): past the limit, or after it stopped.
   */
  remaining: z.number().int(),
  /**
   * The `after` of the next call: the id of the last dataset this call finished, or the call's own
   * `after` when it finished none. Null when nothing remains, and also when something remains but
   * the call finished nothing and had no `after` (the next call starts at the beginning).
   */
  next_after: z.string().nullable(),
  /** Why the call ended before the limit, when it did. */
  stopped: z
    .enum(["github_unavailable", "renewal_cap", "role_cap", "deadline", "record_failed"])
    .nullable(),
  /** Datasets whose repository could not be read; nothing was stamped on them. */
  unavailable: z.array(z.string()),
  /** Repository read failures that need repair before a scoped retry, keyed by dataset id. */
  unavailable_reasons: z.record(z.string(), z.string()).optional(),
  /** Datasets with a direct collaborator whose GitHub role was below their recorded tier. */
  accepted_below_tier: z
    .object({ count: z.number().int(), dataset_ids: z.array(z.string()) })
    .optional(),
  /** Kept for older CLIs; the server reports the same below-tier datasets. */
  accepted_without_push: z
    .object({ count: z.number().int(), dataset_ids: z.array(z.string()) })
    .optional(),
  /** Role fields are absent on servers released before tier-aware reconcile. */
  demoted: z.number().int().optional(),
  promoted: z.number().int().optional(),
  untouched: z.number().int().optional(),
  role_errors: z.number().int().optional(),
  /** Planned logins on a dry run, updated logins on apply. */
  role_changes: z
    .array(
      z.object({
        dataset_id: z.string(),
        demoted: z.array(z.string()),
        promoted: z.array(z.string()),
      }),
    )
    .optional(),
  /** Invitations on the repositories read that match no collaborator row. Never deleted. */
  stray_invitations: z.number().int(),
});
export type CollaboratorReconcileResponse = z.infer<typeof collaboratorReconcileResponseSchema>;
