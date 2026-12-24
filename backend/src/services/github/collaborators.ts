/**
 * Collaborator management: direct grants/removals, org-wide propagation, and
 * the pure ledger-vs-GitHub reconciliation used by repo-to-spec enforcement.
 *
 * Moved verbatim from services/github.ts (#906, epic #902); the only
 * intentional changes are import paths.
 */

import { HttpError } from "../retry";
import { GITHUB_LOGIN_CHARS_RE, listOrgRepos } from "./repos";
import { GITHUB_API, ORG_NAME, errText, ghHeaders } from "./shared";
import { githubFetchWithRetry } from "./transport";

/** Refuse a handle that cannot be a GitHub login before any request is built from it. */
function assertGitHubLogin(username: string): void {
  if (!GITHUB_LOGIN_CHARS_RE.test(username)) {
    throw new Error("Invalid GitHub username");
  }
}

/**
 * Add a user as collaborator to a repository
 */
export async function addCollaborator(
  repo: string,
  username: string,
  permission: "pull" | "push" | "maintain" | "admin",
  pat: string,
): Promise<boolean> {
  assertGitHubLogin(username);
  const response = await fetch(
    `${GITHUB_API()}/repos/${ORG_NAME}/${repo}/collaborators/${encodeURIComponent(username)}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${pat}`,
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "NEMAR-API",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ permission }),
    },
  );

  if (response.ok || response.status === 204) return true;
  // GitHub 422s when the target already holds a HIGHER permission via org
  // membership (an org owner/admin cannot be assigned the lower `maintain`/
  // `push`): "Cannot assign <user> permission of <role>". The post-condition
  // ("user has at least `permission`") is already satisfied, so treat it as a
  // benign no-op rather than a failure. The reconcile normally excludes org
  // admins up front (see listOrgAdmins); this guards the path where that
  // lookup failed.
  if (response.status === 422) {
    const body = await response.text().catch(() => "");
    if (/Cannot assign .+ permission of/i.test(body)) return true;
  }
  return false;
}

/**
 * Remove a user as collaborator from a repository
 */
export async function removeCollaborator(
  repo: string,
  username: string,
  pat: string,
): Promise<boolean> {
  assertGitHubLogin(username);
  const response = await fetch(
    `${GITHUB_API()}/repos/${ORG_NAME}/${repo}/collaborators/${encodeURIComponent(username)}`,
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${pat}`,
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "NEMAR-API",
      },
    },
  );

  return response.ok || response.status === 204;
}

/**
 * Add user as collaborator to ALL org repositories
 */
export async function addCollaboratorToAllRepos(
  username: string,
  pat: string,
): Promise<{ count: number; errors: string[] }> {
  assertGitHubLogin(username);
  const repos = await listOrgRepos(pat);
  const errors: string[] = [];
  let count = 0;

  for (const repo of repos) {
    // Skip special repos
    if (repo.name === ".github") continue;

    const success = await addCollaborator(repo.name, username, "push", pat);
    if (success) {
      count++;
    } else {
      errors.push(repo.name);
    }
  }

  return { count, errors };
}

/**
 * Remove user as collaborator from ALL org repositories
 */
export async function removeCollaboratorFromAllRepos(
  username: string,
  pat: string,
): Promise<{ count: number; errors: string[] }> {
  assertGitHubLogin(username);
  const repos = await listOrgRepos(pat);
  const errors: string[] = [];
  let count = 0;

  for (const repo of repos) {
    const success = await removeCollaborator(repo.name, username, pat);
    if (success) {
      count++;
    } else {
      errors.push(repo.name);
    }
  }

  return { count, errors };
}

/** GitHub collaborator role ranks, low to high. */
const ROLE_RANK: Record<string, number> = {
  pull: 1,
  read: 1,
  triage: 2,
  push: 3,
  write: 3,
  maintain: 4,
  admin: 5,
};
export function roleRank(role: string): number {
  return ROLE_RANK[role] ?? 1;
}

export type CollaboratorRepoRole = "pull" | "push";

export function githubRoleForTier(permission: string): CollaboratorRepoRole {
  return permission === "read" ? "pull" : "push";
}

/** Lower only push/write, and raise roles that rank below the requested tier. */
export function needsCollaboratorRoleChange(
  current: string,
  desired: DesiredCollaboratorRole,
): boolean {
  return (
    roleRank(current) < roleRank(desired) ||
    (desired === "pull" && (current === "push" || current === "write"))
  );
}

function isProtectedCollaboratorRole(role: string): boolean {
  return role === "maintain" || role === "admin";
}

export interface DirectCollaborator {
  login: string;
  role_name: string;
  /**
   * GitHub's numeric account id. A login can be renamed or taken by someone else; the id cannot.
   * Optional because the ledger reconcile compares logins and builds these without one.
   */
  id?: number;
}

/**
 * One approved writer from the ledger. A bare string is a profile handle with no recorded account.
 * `githubUserId` is the account id GitHub showed when the grant was confirmed (ADR "A collaborator
 * grant records what GitHub confirmed"): with one, the writer is matched by that id and ONLY by it.
 * A null role means the ledger showed no tier.
 */
export type ApprovedWriter =
  | string
  | { login: string; githubUserId?: number | null; role: CollaboratorRepoRole | null };

type DesiredCollaboratorRole = CollaboratorRepoRole | "maintain";

export interface CollaboratorActions {
  toAdd: Array<{ login: string; role: DesiredCollaboratorRole }>;
  toPromote: Array<{ login: string; role: DesiredCollaboratorRole }>;
  toDemote: Array<{ login: string; role: "pull" }>;
  untouched: string[];
  toRemove: string[];
}

/**
 * Pure diff of a repo's CURRENT direct collaborators against the desired set
 * derived from the D1 ledger: maintain for the owner, pull or push for collaborators.
 * A collaborator without a recorded tier keeps their current access.
 *
 * - Owner always retained (never removed/demoted).
 * - Collaborators below their tier are promoted. Only push is lowered to pull.
 * - Collaborators with maintain or admin keep their role and are reported.
 * - Any other direct grant (a stray read, a manual non-ledger add) is removed,
 *   unless its login is in `skipLogins`. On a public repo this includes the
 *   meaningless direct `read` grants.
 *
 * Comparison is case-insensitive on login; the original-case login is used for
 * the removal list so the GitHub API call matches.
 */
export function computeCollaboratorActions(opts: {
  current: DirectCollaborator[];
  visibility: "public" | "private";
  ownerLogin: string | null;
  approvedWriters: ApprovedWriter[];
  skipLogins?: string[];
  /**
   * Lowercased logins of nemarDatasets org owners/admins. They already hold
   * admin on every repo via org membership, so we never grant, promote, or
   * strip a direct collaborator entry for them: GitHub 422s any attempt to
   * assign them a permission LOWER than admin ("Cannot assign X permission of
   * maintain"), and the grant would be redundant anyway.
   */
  orgAdmins?: string[];
}): CollaboratorActions {
  const ownerLogin = opts.ownerLogin ? opts.ownerLogin.toLowerCase() : null;
  const skip = new Set((opts.skipLogins ?? []).map((s) => s.toLowerCase()));
  const orgAdmins = new Set((opts.orgAdmins ?? []).map((s) => s.toLowerCase()));

  // Keyed by lowercased login for case-insensitive matching, but carrying the
  // ORIGINAL-case login so grants/output use the canonical GitHub username.
  // Org owners/admins are excluded outright: they already have admin via org
  // membership, so a collaborator grant is both redundant and rejected by
  // GitHub with a 422.
  const desired = new Map<string, { login: string; role: DesiredCollaboratorRole | null }>();
  if (opts.ownerLogin && ownerLogin && !orgAdmins.has(ownerLogin))
    desired.set(ownerLogin, { login: opts.ownerLogin, role: "maintain" });
  // The account ids the listing carries. An entry without one (never GitHub's own answer, only a
  // caller that built the list by hand) cannot be matched by id.
  const currentById = new Map<number, DirectCollaborator>();
  for (const c of opts.current) if (typeof c.id === "number") currentById.set(c.id, c);
  for (const w of opts.approvedWriters) {
    const handle = typeof w === "string" ? w : w.login;
    const recordedId = typeof w === "string" ? null : (w.githubUserId ?? null);
    const role = typeof w === "string" ? "push" : w.role;
    if (recordedId !== null) {
      // A grant confirmed for an account follows that account. On the repository: keep it under
      // the login GitHub shows now (a rename), raising the role if needed. Nowhere on it: send
      // NOTHING. The handle on the profile may be another account's by now, and an invitation is
      // the owner's or an administrator's act, never this reconcile's (#2928).
      const there = currentById.get(recordedId);
      if (!there) continue;
      const l = there.login.toLowerCase();
      if (l !== ownerLogin && !orgAdmins.has(l)) desired.set(l, { login: there.login, role });
      continue;
    }
    const l = handle.toLowerCase();
    if (l && l !== ownerLogin && !orgAdmins.has(l)) desired.set(l, { login: handle, role });
  }

  const currentByLogin = new Map(opts.current.map((c) => [c.login.toLowerCase(), c]));
  const toAdd: CollaboratorActions["toAdd"] = [];
  const toPromote: CollaboratorActions["toPromote"] = [];
  const toDemote: CollaboratorActions["toDemote"] = [];
  const untouched: string[] = [];
  for (const [key, { login, role }] of desired) {
    const cur = currentByLogin.get(key);
    if (role === null) {
      untouched.push(login);
    } else if (!cur) {
      toAdd.push({ login, role });
    } else if (needsCollaboratorRoleChange(cur.role_name, role)) {
      if (role === "pull") toDemote.push({ login, role });
      else toPromote.push({ login, role });
    } else if (role !== "maintain" && isProtectedCollaboratorRole(cur.role_name)) {
      untouched.push(login);
    }
  }

  const toRemove: string[] = [];
  for (const c of opts.current) {
    const login = c.login.toLowerCase();
    if (desired.has(login) || skip.has(login) || login === ownerLogin || orgAdmins.has(login))
      continue;
    toRemove.push(c.login);
  }

  return { toAdd, toPromote, toDemote, untouched, toRemove };
}

/**
 * List a repo's DIRECT collaborators (affiliation=direct). Never uses the
 * `/collaborators/{user}/permission` endpoint, which returns a baseline `read`
 * for ANY user on a public repo and would make every reconcile a false diff.
 */
export async function listDirectCollaborators(
  repo: string,
  pat: string,
): Promise<DirectCollaborator[]> {
  const out: DirectCollaborator[] = [];
  const headers = ghHeaders(pat);
  let page = 1;
  while (true) {
    const r = await githubFetchWithRetry(
      `${GITHUB_API()}/repos/${ORG_NAME}/${repo}/collaborators?affiliation=direct&per_page=100&page=${page}`,
      { headers },
      { retryOn404: true },
    );
    if (!r.ok) {
      const b = await r.text().catch(() => "<failed to read body>");
      throw new HttpError(
        `List collaborators failed for ${repo}: HTTP ${r.status}: ${b.slice(0, 200)}`,
        r.status,
        b.slice(0, 200),
      );
    }
    const items = (await r.json()) as Array<{ login: string; role_name?: string; id?: number }>;
    if (items.length === 0) break;
    out.push(...items.map((c) => ({ login: c.login, role_name: c.role_name ?? "read", id: c.id })));
    if (items.length < 100) break;
    page++;
  }
  return out;
}

/**
 * List the lowercased logins of nemarDatasets org Owners. GitHub's members API
 * spells the Owner role `role=admin` (the historical name), and Owners are
 * exactly the accounts that inherit `admin` on every repo in the org. The
 * collaborator reconcile uses this to avoid pointlessly (and unsuccessfully)
 * trying to grant them a direct collaborator role — GitHub 422s any attempt to
 * assign a permission lower than the admin they already hold. Best-effort: a
 * single page covers the handful of NEMAR org Owners; callers treat a throw as
 * "unknown" and lean on `addCollaborator`'s benign-422 handling instead.
 */
export async function listOrgAdmins(pat: string): Promise<Set<string>> {
  const out = new Set<string>();
  const headers = ghHeaders(pat);
  let page = 1;
  while (true) {
    const r = await githubFetchWithRetry(
      `${GITHUB_API()}/orgs/${ORG_NAME}/members?role=admin&per_page=100&page=${page}`,
      { headers },
    );
    if (!r.ok) {
      const b = await r.text().catch(() => "<failed to read body>");
      throw new HttpError(
        `List org admins failed for ${ORG_NAME}: HTTP ${r.status}: ${b.slice(0, 200)}`,
        r.status,
        b.slice(0, 200),
      );
    }
    const items = (await r.json()) as Array<{ login: string }>;
    if (items.length === 0) break;
    for (const m of items) out.add(m.login.toLowerCase());
    if (items.length < 100) break;
    page++;
  }
  return out;
}

export interface CollaboratorReconcileResult {
  added: string[];
  promoted: string[];
  demoted: string[];
  untouched: string[];
  removed: string[];
  errors: string[];
  /**
   * The direct collaborators this reconcile read and did not remove, with their account ids: the
   * people GitHub showed on the repository. Absent when the list could not be read. The ledger
   * glue stamps `accepted` from it and from nothing else (`mirrorReconcileRemovals`).
   */
  present?: Array<{ login: string; id: number }>;
  /** The account ids of `removed`, where the listing carried one. */
  removedIds?: number[];
}

/**
 * Reconcile a repo's direct collaborators to the ledger-derived desired set.
 * Never throws; collects per-action errors. See `computeCollaboratorActions`.
 */
export async function reconcileCollaborators(
  opts: {
    repo: string;
    visibility: "public" | "private";
    ownerLogin: string | null;
    approvedWriters: ApprovedWriter[];
    skipLogins?: string[];
  },
  pat: string,
): Promise<CollaboratorReconcileResult> {
  const result: CollaboratorReconcileResult = {
    added: [],
    promoted: [],
    demoted: [],
    untouched: [],
    removed: [],
    errors: [],
  };
  let current: DirectCollaborator[];
  try {
    current = await listDirectCollaborators(opts.repo, pat);
  } catch (e) {
    result.errors.push(`list: ${errText(e)}`);
    return result;
  }
  // Org owners/admins already hold admin via org membership; never try to add
  // them as collaborators. Best-effort — on failure we fall back to
  // addCollaborator's benign-422 handling.
  let orgAdmins: string[] = [];
  try {
    orgAdmins = [...(await listOrgAdmins(pat))];
  } catch (e) {
    console.error(`[reconcile] listOrgAdmins failed for ${opts.repo}: ${errText(e)}`);
  }
  const actions = computeCollaboratorActions({
    current,
    visibility: opts.visibility,
    ownerLogin: opts.ownerLogin,
    approvedWriters: opts.approvedWriters,
    skipLogins: opts.skipLogins,
    orgAdmins,
  });

  for (const a of actions.toAdd) {
    try {
      (await addCollaborator(opts.repo, a.login, a.role, pat))
        ? result.added.push(a.login)
        : result.errors.push(`add ${a.login}`);
    } catch (e) {
      result.errors.push(`add ${a.login}: ${errText(e)}`);
    }
  }
  for (const a of actions.toPromote) {
    try {
      (await addCollaborator(opts.repo, a.login, a.role, pat))
        ? result.promoted.push(a.login)
        : result.errors.push(`promote ${a.login}`);
    } catch (e) {
      result.errors.push(`promote ${a.login}: ${errText(e)}`);
    }
  }
  result.untouched = actions.untouched;
  for (const a of actions.toDemote) {
    try {
      (await addCollaborator(opts.repo, a.login, a.role, pat))
        ? result.demoted.push(a.login)
        : result.errors.push(`demote ${a.login}`);
    } catch (e) {
      result.errors.push(`demote ${a.login}: ${errText(e)}`);
    }
  }
  for (const login of actions.toRemove) {
    try {
      (await removeCollaborator(opts.repo, login, pat))
        ? result.removed.push(login)
        : result.errors.push(`remove ${login}`);
    } catch (e) {
      result.errors.push(`remove ${login}: ${errText(e)}`);
    }
  }
  const gone = new Set(result.removed);
  result.removedIds = [];
  result.present = [];
  for (const c of current) {
    if (typeof c.id !== "number") continue;
    if (gone.has(c.login)) result.removedIds.push(c.id);
    else result.present.push({ login: c.login, id: c.id });
  }
  if (result.errors.length > 0) {
    console.error(`[reconcile-collaborators] ${opts.repo}: ${result.errors.join("; ")}`);
  }
  return result;
}

// ============================================================================
// Reads and writes for one grant (#2196)
//
// Everything below serves services/collaborator-grants.ts, where a person is
// waiting on an invite. Each call is bounded (two attempts for a read, one for
// a write, one abort signal over the call) and reports what happened as a
// value: none of them throws, and none of them turns "GitHub could not be
// asked" into an answer about the repository.
// ============================================================================

/** A read is tried twice, with a short sleep between; both attempts and the sleep share one bound. */
const GRANT_READ_ATTEMPTS = 2;
const GRANT_READ_RETRY_DELAY_MS = 250;
const GRANT_READ_MAX_WAIT_MS = 1_000;
/**
 * One request (a read with its one retry and the sleep between, or a write) may take this long.
 * The abort signal is made once per request and the transport reuses it across attempts, so this
 * is a bound on the whole request, not on each attempt.
 */
export const GRANT_REQUEST_TIMEOUT_MS = 2_500;

/**
 * The most pages of one list that are read: 500 entries. A dataset repository has a handful of
 * direct collaborators and invitations, so a list this long is not one this code was written for,
 * and reading on would spend an invite's subrequests on it. Reaching the cap is reported as an
 * incomplete read, never as the whole list.
 */
export const GRANT_LIST_MAX_PAGES = 5;
const GRANT_LIST_PAGE_SIZE = 100;

/**
 * The token a grant's GitHub conversation runs under. `refresh` mints a new one after a 401 (a
 * stale installation token); the new token replaces `token` for every later request.
 */
export interface GrantAuth {
  token: string;
  refresh?: () => Promise<string>;
}

function refresher(auth: GrantAuth): (() => Promise<string>) | undefined {
  const refresh = auth.refresh;
  if (!refresh) return undefined;
  return async () => {
    auth.token = await refresh();
    return auth.token;
  };
}

/**
 * A list read to its last page, or the reason it was not. `status` is the HTTP status that stopped
 * it, or null when no answer arrived (a network error, a timeout, a body that would not parse, a
 * malformed entry, the page cap). `tooLong` marks the page cap.
 */
export type ListRead<T> = (
  | { complete: true; items: T[] }
  | {
      complete: false;
      status: number | null;
      detail: string;
      tooLong?: true;
      /** GitHub refused this read for its rate limit (see {@link isRateLimitAnswer}). */
      rateLimited?: true;
    }
) & {
  /** Pages asked for, whatever each answered: what a caller with a request budget counts. */
  pages: number;
};

/**
 * True for an answer that is GitHub's rate limit speaking: a 403 or a 429 that carries
 * `retry-after`, or whose `x-ratelimit-remaining` is 0. The next request would meet the same
 * answer, so a caller working through many repositories stops instead of spending them.
 */
export function isRateLimitAnswer(response: Response): boolean {
  if (response.status !== 403 && response.status !== 429) return false;
  return (
    response.headers.get("retry-after") !== null ||
    response.headers.get("x-ratelimit-remaining") === "0"
  );
}

/** A repository invitation, as `GET /repos/ORG/REPO/invitations` lists it. */
export interface RepoInvitation {
  id: number;
  login: string;
  userId: number;
  /** GitHub's ISO 8601 creation time; always one `Date.parse` reads. */
  createdAt: string;
  expired: boolean;
  permission: string | null;
}

function grantSignal(deadline: AbortSignal | undefined): AbortSignal {
  const perRequest = AbortSignal.timeout(GRANT_REQUEST_TIMEOUT_MS);
  return deadline ? AbortSignal.any([perRequest, deadline]) : perRequest;
}

/** What `pick` says about an entry that is well formed and concerns no account. */
const SKIP = Symbol("skip");

/**
 * Read every page of a list. Complete means: every page answered 2xx with a JSON array of
 * well-formed entries, and the last one read held fewer than a full page. Anything else is
 * incomplete, whatever was read before it: half a list would show a person as absent who is on the
 * page that failed. A 401 is answered once with a fresh token when the caller can mint one.
 */
async function readWholeList<Raw, T>(
  what: string,
  path: string,
  auth: GrantAuth,
  pick: (raw: Raw) => T | typeof SKIP | null,
  deadline: AbortSignal | undefined,
): Promise<ListRead<T>> {
  const out: T[] = [];
  const separator = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= GRANT_LIST_MAX_PAGES; page++) {
    let response: Response;
    try {
      response = await githubFetchWithRetry(
        `${GITHUB_API()}${path}${separator}per_page=${GRANT_LIST_PAGE_SIZE}&page=${page}`,
        { headers: ghHeaders(auth.token), signal: grantSignal(deadline) },
        {
          kind: "interactive",
          maxAttempts: GRANT_READ_ATTEMPTS,
          delayMs: GRANT_READ_RETRY_DELAY_MS,
          maxThrottleMs: GRANT_READ_MAX_WAIT_MS,
          refreshTokenOn401: refresher(auth),
        },
      );
    } catch (e) {
      return {
        complete: false,
        status: null,
        detail: `${what} page ${page}: ${errText(e)}`,
        pages: page,
      };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return {
        complete: false,
        status: response.status,
        detail: `${what} page ${page}: HTTP ${response.status}`,
        ...(isRateLimitAnswer(response) ? { rateLimited: true as const } : {}),
        pages: page,
      };
    }
    let items: unknown;
    try {
      items = await response.json();
    } catch (e) {
      return {
        complete: false,
        status: null,
        detail: `${what} page ${page}: ${errText(e)}`,
        pages: page,
      };
    }
    if (!Array.isArray(items)) {
      return {
        complete: false,
        status: null,
        detail: `${what} page ${page}: not a list`,
        pages: page,
      };
    }
    for (const raw of items) {
      const item = pick(raw as Raw);
      // An entry without the fields a match needs cannot be passed over: it may be the person
      // asked about, and guessing a missing field would invent a state.
      if (item === null) {
        return {
          complete: false,
          status: null,
          detail: `${what} page ${page}: malformed entry`,
          pages: page,
        };
      }
      if (item !== SKIP) out.push(item);
    }
    if (items.length < GRANT_LIST_PAGE_SIZE) return { complete: true, items: out, pages: page };
  }
  return {
    complete: false,
    status: null,
    detail: `${what}: more than ${GRANT_LIST_MAX_PAGES} pages`,
    tooLong: true,
    pages: GRANT_LIST_MAX_PAGES,
  };
}

/** A repository's direct collaborators with their account ids, read to the last page or not at all. */
export function readDirectCollaborators(
  repo: string,
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<ListRead<DirectCollaborator & { id: number }>> {
  return readWholeList(
    "collaborators",
    `/repos/${ORG_NAME}/${encodeURIComponent(repo)}/collaborators?affiliation=direct`,
    auth,
    (c: { login?: unknown; id?: unknown; role_name?: unknown } | null) =>
      typeof c?.login === "string" && typeof c.id === "number"
        ? {
            login: c.login,
            id: c.id,
            // As `listDirectCollaborators` reads a missing role: the lowest one.
            role_name: typeof c.role_name === "string" ? c.role_name : "read",
          }
        : null,
    deadline,
  );
}

/**
 * A repository's invitations, open and expired, read to the last page or not at all. Needs the
 * installation's repository Administration permission; without it GitHub answers 403, which comes
 * back as `{ complete: false, status: 403 }`.
 *
 * An entry must say who it is for, when it was made and whether it expired: `expired` that is not
 * a boolean or a `created_at` that is not a time makes the read incomplete, because reading either
 * as a default would report an expired invitation as open. The one entry that is passed over is an
 * invitation whose `invitee` is null, which is what GitHub shows for a deleted account: it is
 * nobody's invitation.
 */
export function listRepoInvitations(
  repo: string,
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<ListRead<RepoInvitation>> {
  return readWholeList(
    "invitations",
    `/repos/${ORG_NAME}/${encodeURIComponent(repo)}/invitations`,
    auth,
    (
      i: {
        id?: unknown;
        invitee?: { login?: unknown; id?: unknown } | null;
        created_at?: unknown;
        expired?: unknown;
        permissions?: unknown;
      } | null,
    ) => {
      if (i === null || typeof i !== "object" || typeof i.id !== "number") return null;
      if (i.invitee === null) return SKIP;
      if (typeof i.invitee?.login !== "string" || typeof i.invitee.id !== "number") return null;
      if (typeof i.expired !== "boolean") return null;
      if (typeof i.created_at !== "string" || Number.isNaN(Date.parse(i.created_at))) return null;
      return {
        id: i.id,
        login: i.invitee.login,
        userId: i.invitee.id,
        createdAt: i.created_at,
        expired: i.expired,
        permission: typeof i.permissions === "string" ? i.permissions : null,
      };
    },
    deadline,
  );
}

/**
 * The organization's owners, read to the last page or not at all. GitHub's members API spells the
 * owner role `role=admin`.
 *
 * An owner holds admin on every repository through the organization and never appears among a
 * repository's direct collaborators or its invitations, so the two lists alone would show an
 * owner's grant as `absent`. A reader of grant states needs this third list to tell the two apart,
 * and an incomplete read of it is no evidence that somebody is not an owner. The bounded
 * counterpart of `listOrgAdmins`, which throws and has no deadline.
 */
export function readOrgOwners(
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<ListRead<{ login: string; id: number }>> {
  return readWholeList(
    "organization owners",
    `/orgs/${ORG_NAME}/members?role=admin`,
    auth,
    (m: { login?: unknown; id?: unknown } | null) =>
      typeof m?.login === "string" && typeof m.id === "number"
        ? { login: m.login, id: m.id }
        : null,
    deadline,
  );
}

/** What one write came to: the status GitHub answered, or that no answer arrived. */
export type GrantWriteOutcome =
  | { answered: true; status: number; body: string; rateLimited?: boolean }
  | { answered: false; detail: string };

async function grantWrite(
  method: "PUT" | "PATCH" | "DELETE",
  path: string,
  auth: GrantAuth,
  body: unknown,
  deadline: AbortSignal | undefined,
): Promise<GrantWriteOutcome> {
  try {
    // One attempt, never the retrying transport: a repeated PUT may mail the invitee twice, and
    // the caller reads GitHub back after any outcome, which is what decides.
    const response = await fetch(`${GITHUB_API()}${path}`, {
      method,
      headers: { ...ghHeaders(auth.token), "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: grantSignal(deadline),
    });
    const text = await response.text().catch(() => "");
    return {
      answered: true,
      status: response.status,
      body: text.slice(0, 500),
      ...(isRateLimitAnswer(response) ? { rateLimited: true } : {}),
    };
  } catch (e) {
    return { answered: false, detail: errText(e) };
  }
}

/** Delete one repository invitation. 204 is done; 404 means it was already gone. */
export function deleteRepoInvitation(
  repo: string,
  invitationId: number,
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<GrantWriteOutcome> {
  return grantWrite(
    "DELETE",
    `/repos/${ORG_NAME}/${encodeURIComponent(repo)}/invitations/${invitationId}`,
    auth,
    undefined,
    deadline,
  );
}

/**
 * Set `login`'s requested collaborator role once and report what GitHub answered.
 *
 * The answer is NOT whether the person was invited: a 201 says a request was accepted, and only a
 * read of the repository says what it left. The one answer that speaks for itself is
 * {@link isOrgOwnerRefusal}.
 */
export function putCollaborator(
  repo: string,
  login: string,
  permission: CollaboratorRepoRole,
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<GrantWriteOutcome> {
  assertGitHubLogin(login);
  return grantWrite(
    "PUT",
    `/repos/${ORG_NAME}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}`,
    auth,
    { permission },
    deadline,
  );
}

export function invitationPermission(role: CollaboratorRepoRole): "read" | "write" {
  return role === "pull" ? "read" : "write";
}

export function patchRepoInvitationPermission(
  repo: string,
  invitationId: number,
  role: CollaboratorRepoRole,
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<GrantWriteOutcome> {
  return grantWrite(
    "PATCH",
    `/repos/${ORG_NAME}/${encodeURIComponent(repo)}/invitations/${invitationId}`,
    auth,
    { permissions: invitationPermission(role) },
    deadline,
  );
}

/**
 * GitHub's 422 for an organization owner: "Cannot assign <user> permission of <role>". The person
 * already holds more than was asked through the organization, so they have access, and no list of
 * direct collaborators or invitations will ever show it (see `addCollaborator`).
 */
export function isOrgOwnerRefusal(outcome: GrantWriteOutcome): boolean {
  return (
    outcome.answered &&
    outcome.status === 422 &&
    /Cannot assign .+ permission of/i.test(outcome.body)
  );
}

/** The account id behind a login: found, not found (404 and only 404), or GitHub could not say. */
export type GitHubUserIdLookup =
  | { status: "found"; id: number; login: string }
  | { status: "not_found" }
  | { status: "unavailable"; detail: string };

/**
 * `GET /users/LOGIN`, for its numeric id, under the caller's deadline. Like
 * `validateGitHubUsername`, 404 is the only not-found: a 401, a 403, a 429, a 5xx or a thrown error
 * is no evidence about the account.
 */
export async function lookupGitHubUserId(
  login: string,
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<GitHubUserIdLookup> {
  if (!GITHUB_LOGIN_CHARS_RE.test(login)) return { status: "not_found" };
  let response: Response;
  try {
    response = await githubFetchWithRetry(
      `${GITHUB_API()}/users/${encodeURIComponent(login)}`,
      { headers: ghHeaders(auth.token), signal: grantSignal(deadline) },
      {
        kind: "interactive",
        maxAttempts: GRANT_READ_ATTEMPTS,
        delayMs: GRANT_READ_RETRY_DELAY_MS,
        maxThrottleMs: GRANT_READ_MAX_WAIT_MS,
        refreshTokenOn401: refresher(auth),
      },
    );
  } catch (e) {
    return { status: "unavailable", detail: errText(e) };
  }
  if (response.status === 404) return { status: "not_found" };
  if (!response.ok) return { status: "unavailable", detail: `HTTP ${response.status}` };
  try {
    const user = (await response.json()) as { id?: unknown; login?: unknown };
    if (typeof user?.id !== "number" || typeof user.login !== "string") {
      return { status: "unavailable", detail: "user body without id or login" };
    }
    return { status: "found", id: user.id, login: user.login };
  } catch (e) {
    return { status: "unavailable", detail: errText(e) };
  }
}

// ============================================================================
// Ending one person's access to one repository (#2196)
//
// A removal, a revocation and a deletion end the NEMAR-side grant and then come here. An open
// invitation is a grant that has not been used yet, so it ends with the collaborator entry.
// ============================================================================

/** Who the access belongs to. Every field may be missing; what is there decides what can be done. */
export interface RepoAccessTarget {
  /**
   * The profile's handle (or the login GitHub last showed). Used to remove the collaborator ONLY
   * when no GitHub id is recorded: with an id, a handle may by now belong to someone else.
   */
  login: string | null;
  /** GitHub's numeric id for the grant. When set, an account is theirs by this id and only by it. */
  githubUserId: number | null;
  /** The invitation recorded for the grant, from a complete read matched to the person. */
  invitationId: number | null;
}

/**
 * How much of GitHub is asked. A read counts as two requests for each page it asked for, because
 * a page is retried once; a dataset repository's lists fit one page (100 entries), and the
 * figures below assume that.
 *
 * - `collaborator`: remove the collaborator. One request by handle; three with a recorded id (the
 *   account is read by id first, and removed under the login GitHub answers).
 * - `invitation_by_id`: that, then DELETE the recorded invitation. One more request.
 * - `invitation_by_list`: that, then list the invitations and DELETE the person's. Two more, and
 *   one for each invitation found.
 * - `resolve`: read the direct collaborators and then the invitations, each to the last page, find
 *   the person by id (by login without one), DELETE the collaborator under the login GITHUB showed
 *   and every invitation of theirs, open or expired. Four requests and one for each thing found.
 */
export type RepoAccessWork = "collaborator" | "invitation_by_id" | "invitation_by_list" | "resolve";

/**
 * What ending the access came to. `requests` counts what was spent.
 *
 * - `ended` / `nothing`: every request was answered, and what was asked to go is gone.
 * - `repository_gone`: GitHub answered 404 for the repository itself. That is GitHub's answer and
 *   not yet a fact: a token gets the same for a repository it cannot see, so the caller closes a
 *   record on it only when no dataset names the repository any more.
 * - `unavailable`: a request was not answered or was refused, or a read was not complete. Nothing
 *   is known about what remains. `rateLimited` says GitHub refused for its rate limit, which the
 *   next request would meet too.
 */
export type RepoAccessEnd =
  | { outcome: "ended" | "nothing" | "repository_gone"; requests: number }
  | { outcome: "unavailable"; requests: number; detail: string; rateLimited: boolean };

/** A DELETE that was answered with 204 (done) or 404 (it was not there). Nothing else is success. */
function deleteSettled(outcome: GrantWriteOutcome): outcome is GrantWriteOutcome & {
  answered: true;
} {
  return outcome.answered && (outcome.status === 204 || outcome.status === 404);
}

function describeWrite(what: string, outcome: GrantWriteOutcome): string {
  return outcome.answered ? `${what}: HTTP ${outcome.status}` : `${what}: ${outcome.detail}`;
}

/** One bounded read of a single object: its parsed body, that GitHub has none (404), or no answer. */
type ObjectRead =
  | { status: "found"; body: unknown }
  | { status: "not_found" }
  | { status: "unavailable"; detail: string; rateLimited: boolean };

async function readObject(
  what: string,
  path: string,
  auth: GrantAuth,
  deadline: AbortSignal | undefined,
): Promise<ObjectRead> {
  let response: Response;
  try {
    response = await githubFetchWithRetry(
      `${GITHUB_API()}${path}`,
      { headers: ghHeaders(auth.token), signal: grantSignal(deadline) },
      {
        kind: "interactive",
        maxAttempts: GRANT_READ_ATTEMPTS,
        delayMs: GRANT_READ_RETRY_DELAY_MS,
        maxThrottleMs: GRANT_READ_MAX_WAIT_MS,
        refreshTokenOn401: refresher(auth),
      },
    );
  } catch (e) {
    return { status: "unavailable", detail: `${what}: ${errText(e)}`, rateLimited: false };
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return { status: "not_found" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return {
      status: "unavailable",
      detail: `${what}: HTTP ${response.status}`,
      rateLimited: isRateLimitAnswer(response),
    };
  }
  try {
    return { status: "found", body: await response.json() };
  } catch (e) {
    return { status: "unavailable", detail: `${what}: ${errText(e)}`, rateLimited: false };
  }
}

/**
 * End one person's GitHub access to one repository: the collaborator entry and their invitations.
 *
 * Never throws and never reads "GitHub could not be asked" as "nothing was there". Every request
 * is bounded and under `deadline` (a DELETE is one attempt, sent once more with a fresh token when
 * answered 401; a read is retried once).
 *
 * WITH A RECORDED GITHUB ID NOTHING IS DELETED BY HANDLE. A handle can be renamed away and
 * registered by a stranger, so a DELETE of the handle could miss the person and remove someone
 * else. The account is read by id (`GET /user/ID`) and the collaborator removed under the login
 * GitHub answers; if that read is unavailable the collaborator work is not done, and a 404 there
 * proves nothing by itself: the repository's lists are read instead and matched by the id. An invitation is deleted only by an id
 * that came from a complete read matched to the person: the one recorded on the grant (safe to
 * send blind: an invitation id names one invitation on this repository), or one this call listed.
 *
 * Everything that can be asked is asked even after a step fails, so one unreadable list does not
 * keep a known invitation open. No detail returned here holds a login, a token or an address.
 */
export async function endRepoAccess(
  repo: string,
  who: RepoAccessTarget,
  work: RepoAccessWork,
  auth: GrantAuth,
  deadline?: AbortSignal,
): Promise<RepoAccessEnd> {
  let requests = 0;
  let rateLimited = false;
  let ended = false;
  /** A 404 that the repository's absence would explain; settled by one read of the repository. */
  let repoMayBeGone = false;
  const problems: string[] = [];
  const repoPath = `/repos/${ORG_NAME}/${encodeURIComponent(repo)}`;

  const send = async (path: string): Promise<GrantWriteOutcome> => {
    requests++;
    let outcome = await grantWrite("DELETE", path, auth, undefined, deadline);
    const refresh = refresher(auth);
    if (outcome.answered && outcome.status === 401 && refresh) {
      try {
        await refresh();
      } catch (e) {
        return { answered: false, detail: `token refresh: ${errText(e)}` };
      }
      requests++;
      outcome = await grantWrite("DELETE", path, auth, undefined, deadline);
    }
    if (outcome.answered && outcome.rateLimited) rateLimited = true;
    return outcome;
  };
  /** DELETE and say whether it settled; a failure is noted and the caller goes on. */
  const drop = async (what: string, path: string): Promise<number | null> => {
    const outcome = await send(path);
    if (!deleteSettled(outcome)) {
      problems.push(describeWrite(what, outcome));
      return null;
    }
    if (outcome.status === 204) ended = true;
    return outcome.status;
  };
  const dropCollaborator = (login: string) =>
    drop("collaborator", `${repoPath}/collaborators/${encodeURIComponent(login)}`);
  const dropInvitation = (id: number) => drop("invitation", `${repoPath}/invitations/${id}`);
  const noteList = (list: Extract<ListRead<unknown>, { complete: false }>) => {
    problems.push(list.detail);
    if (list.status === 404) repoMayBeGone = true;
    if (list.rateLimited) rateLimited = true;
  };

  const handle = who.login !== null && GITHUB_LOGIN_CHARS_RE.test(who.login) ? who.login : null;
  const lower = handle?.toLowerCase() ?? null;
  const isThem = (entry: { id: number; login: string }) =>
    who.githubUserId !== null ? entry.id === who.githubUserId : entry.login.toLowerCase() === lower;
  const canMatch = who.githubUserId !== null || lower !== null;

  /** Read both lists to the last page and remove what is theirs. */
  const resolveByLists = async (): Promise<void> => {
    // One after the other, not together: a pool of callers each holding two connections would pass
    // the six simultaneous outgoing connections a Worker invocation is documented to have (not
    // measured here).
    const collaborators = await readDirectCollaborators(repo, auth, deadline);
    requests += 2 * collaborators.pages;
    const invitations = await listRepoInvitations(repo, auth, deadline);
    requests += 2 * invitations.pages;
    if (collaborators.complete) {
      const collaborator = canMatch ? collaborators.items.find(isThem) : undefined;
      if (collaborator) await dropCollaborator(collaborator.login);
    } else {
      noteList(collaborators);
      // Nobody can be matched. Without a recorded id the handle is all there ever was, so it is
      // asked blind, as before; with one it is not (see above).
      if (who.githubUserId === null && handle) await dropCollaborator(handle);
    }
    if (invitations.complete) {
      for (const invitation of invitations.items) {
        const theirs = canMatch
          ? isThem({ id: invitation.userId, login: invitation.login })
          : invitation.id === who.invitationId;
        if (theirs) await dropInvitation(invitation.id);
      }
    } else {
      noteList(invitations);
      if (who.invitationId !== null) await dropInvitation(who.invitationId);
    }
  };

  /** True when the lists were read instead, which also covers the invitations. */
  let resolved = false;
  if (work === "resolve") {
    await resolveByLists();
  } else {
    if (who.githubUserId !== null) {
      requests += 2;
      const account = await readObject("account", `/user/${who.githubUserId}`, auth, deadline);
      if (account.status === "unavailable") {
        problems.push(account.detail);
        rateLimited ||= account.rateLimited;
      } else if (account.status === "found") {
        const login = (account.body as { login?: unknown } | null)?.login;
        if (typeof login !== "string" || !GITHUB_LOGIN_CHARS_RE.test(login)) {
          problems.push("account: body without a login");
        } else if ((await dropCollaborator(login)) === 404) {
          // GitHub just named this login, so the 404 is not about the account.
          repoMayBeGone = true;
        }
      } else {
        // GitHub answers 404 for the id. That alone settles nothing (a 404 is also what a token
        // gets for something it may not see): the repository's own lists decide, matched by the
        // recorded id, and only a complete read that does not show the account settles it.
        await resolveByLists();
        resolved = true;
      }
    } else if (handle) {
      // No such login, or no such repository: only the second leaves anything to learn.
      if ((await dropCollaborator(handle)) === 404) repoMayBeGone = true;
    }

    if (resolved) {
      // The lists were read, and the invitations with them.
    } else if (work === "invitation_by_id" && who.invitationId !== null) {
      await dropInvitation(who.invitationId);
    } else if (work !== "collaborator" && canMatch) {
      const invitations = await listRepoInvitations(repo, auth, deadline);
      requests += 2 * invitations.pages;
      if (!invitations.complete) noteList(invitations);
      else {
        for (const invitation of invitations.items) {
          if (isThem({ id: invitation.userId, login: invitation.login })) {
            await dropInvitation(invitation.id);
          }
        }
      }
    }
  }

  if (repoMayBeGone) {
    requests += 2;
    const repository = await readObject("repository", repoPath, auth, deadline);
    if (repository.status === "not_found") return { outcome: "repository_gone", requests };
    if (repository.status === "unavailable") {
      problems.push(repository.detail);
      rateLimited ||= repository.rateLimited;
    }
  }
  if (problems.length > 0) {
    return { outcome: "unavailable", requests, detail: problems.join("; "), rateLimited };
  }
  return { outcome: ended ? "ended" : "nothing", requests };
}
