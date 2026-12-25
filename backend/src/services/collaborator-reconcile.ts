/**
 * The collaborator reconcile: re-read what GitHub shows for every grant of a dataset and stamp it
 * (#2196; ADR "A collaborator grant records what GitHub confirmed").
 *
 * A `dataset_collaborators` row carries what GitHub showed for it and when (`github_*`). Those
 * columns go stale on their own: GitHub expires an invitation after 7 days, a person accepts or
 * declines one, an account is renamed. Three callers bring them back to what GitHub shows now, and
 * all three go through {@link reconcileGrantRows}:
 *
 *  - {@link runCollaboratorReconcile}, the daily job, production only;
 *  - {@link refreshGrantsForListing}, for `GET /datasets/:id/collaborators`, in every environment;
 *  - `POST /admin/collaborators/reconcile` (routes/admin/collaborators.ts).
 *
 * THIS MODULE ONLY READS GITHUB. It makes GET requests for a repository's direct collaborators, its
 * invitations and, at most once per session, the organization's owners. It never sends, renews or
 * deletes an invitation and never removes a collaborator: an invitation makes GitHub mail a person
 * and a removal changes access, and both are a person's command. In the database it writes the six
 * `github_*` columns and nothing else: no row is created or deleted, no upload permission is
 * touched, nothing is mailed. `cron-sweep-wiring.test.ts` scans this file for a writer.
 *
 * A READ IS COMPLETE OR IT IS UNAVAILABLE. Both lists of a repository must be read to their last
 * page (`readRepoGrantLists`); anything less stamps NOTHING for that dataset, the time of the check
 * included. An unreadable repository is never read as "nobody is there".
 *
 * ORGANIZATION OWNERS. An owner has access through the organization and is in neither list, so the
 * two lists alone would show an owner's grant as `absent`. A row that would be stamped `absent` is
 * therefore checked against the organization's owners first (by the recorded account id when the
 * row has one, by handle otherwise): an owner is stamped `accepted`. When that third list cannot be
 * read, NO row is stamped `absent` for the rest of the session, with or without a recorded id: the
 * row is left as it is, because `absent` would be a verdict that a failed read contributed to.
 *
 * ANONYMOUS DEPOSITS. No statement here reads a dataset's owner. The rows are selected by dataset
 * with no account joined, and the collaborators' accounts are then read by id; nothing this module
 * returns or logs says who owns a dataset.
 *
 * Logs carry counts and dataset ids. Never a login, an account id, a token or an address.
 */

import type { CollaboratorGithubState } from "../../../shared/contract/collaborators.js";
import type { Bindings } from "../types/bindings";
import {
  type GrantGithubSeen,
  type RepoGrantLists,
  isGrantAccount,
  matchGrant,
  readRepoGrantLists,
  stampStatement,
} from "./collaborator-grants";
import { getDatasetsTokenWithRefresher } from "./github-auth";
import {
  type DirectCollaborator,
  GRANT_LIST_MAX_PAGES,
  type GrantAuth,
  githubRoleForTier,
  readOrgOwners,
  roleRank,
} from "./github/collaborators";
import { errText } from "./github/shared";
import { isExactProduction } from "./repull-switches";

const TAG = "[collaborator-reconcile]";

/** Datasets one daily run reads at most. */
export const RECONCILE_MAX_DATASETS = 100;
/**
 * Pages of repository lists one daily run asks GitHub for at most.
 *
 * The arithmetic. A dataset costs 2 pages when each of its two lists fits one page, which is the
 * case for every dataset repository known, so 100 datasets are 200. The worst case for one dataset
 * is `DATASET_WORST_CASE_PAGES` (each list to the page cap), and the run stops BEFORE a dataset
 * when fewer than that remain, so the bound is never passed. The one read of the organization's
 * owners (at most 5 pages) is on top: 255 pages at the very most. Each page may be retried once by
 * the transport, so the ceiling in requests is 510, of the 10,000 subrequests
 * (SUBREQUESTS_PER_INVOCATION in lib/invocation-budget.ts) the daily tick's jobs share.
 *
 * D1: two candidate selects, the rows of the chosen datasets in chunks of 50 (two selects for 100
 * datasets), the collaborators' accounts in chunks of 90 (one select per 90 distinct people, at
 * most 4 for the 300 rows a run stamps, usually 1), and one batch per dataset that had something
 * to stamp: 105 queries for a run with up to 90 people and 108 at most, of the
 * 1,000 D1 queries (D1_QUERIES_PER_INVOCATION in lib/invocation-budget.ts) the tick shares. In
 * statements, which the heartbeat ledger also counts: those selects and one per stamped row, at
 * most `RECONCILE_MAX_ROWS`.
 */
export const RECONCILE_MAX_GITHUB_PAGES = 250;
/**
 * Collaborator rows one daily run stamps at most. Each stamped row is one D1 statement of its
 * dataset's batch, so a run is at most 8 statements of selects plus at most this many, plus the
 * heartbeat's upsert: under the 800 statements a tick may reach before the daily check reports it
 * (D1_TICK_STATEMENT_THRESHOLD in services/heartbeat-check.ts), with room for the other daily jobs.
 * Only rows actually stamped count: a dataset that could not be read wrote nothing. The run stops
 * before a dataset whose rows, all stamped, would pass the bound. The one exception is a dataset
 * reached with nothing stamped yet: it is done whatever its size (a dataset with more rows than
 * this would otherwise never be done), and then the bound is that dataset's own row count.
 */
export const RECONCILE_MAX_ROWS = 300;
/** Both lists of one repository, each read to the page cap. */
const DATASET_WORST_CASE_PAGES = 2 * GRANT_LIST_MAX_PAGES;
/** The daily run stops starting datasets after this long. Each request has its own 2.5 s bound. */
const RUN_DEADLINE_MS = 120_000;
/** This many unreadable datasets in a row means GitHub is down: stop spending the budget. */
const CONSECUTIVE_UNAVAILABLE_STOP = 5;
/** Datasets whose rows are selected in one statement, under D1's 100 bound parameters. */
const ROW_SELECT_CHUNK = 50;

/** One collaborator row of a live account, as the reconcile needs it. */
export interface GrantRow {
  userId: number;
  username: string;
  /** The GitHub handle on the person's profile; null or empty when they have none. */
  handle: string | null;
  /** The account id GitHub showed when the grant was last confirmed. */
  githubUserId: number | null;
  permission: string | null;
  /** `users.status`. The reads do not look at it; a renewal is only for an `approved` account. */
  status: string;
}

/** One dataset and where its repository is. */
export interface ReconcileTarget {
  pk: number;
  datasetId: string;
  /** The repository's name in the datasets organization. */
  repo: string;
}

/** What the reconcile found for one row. */
export interface GrantFinding {
  userId: number;
  username: string;
  /**
   * What GitHub shows, or null when nothing can be said: the person has no handle, or the row may
   * be an organization owner's and the owners could not be read.
   */
  state: CollaboratorGithubState | null;
  /** Why `state` is null. */
  undetermined: "no_handle" | "owners_unavailable" | null;
  /** True for a direct collaborator whose repository role ranks below their stored tier. */
  belowTier: boolean;
}

/** What one dataset's reconcile came to. */
export type DatasetReconcile =
  | {
      available: true;
      findings: GrantFinding[];
      collaborators: DirectCollaborator[];
      /**
       * Invitations on the repository that match no collaborator row. Counted, never deleted. An
       * invitation for the dataset's owner counts too: the owner has no collaborator row, and the
       * reconcile does not read who the owner is.
       */
      strayInvitations: number;
      /** Rows whose columns were written. Zero on a dry run. */
      stamped: number;
    }
  | Extract<RepoGrantLists, { available: false }>;

/**
 * One conversation with GitHub: a token, one deadline, the pages spent, and the organization's
 * owners once they have been asked for.
 */
export interface ReconcileSession {
  auth: GrantAuth;
  deadline: AbortSignal;
  /** Pages asked of GitHub so far in this session. */
  pages: number;
  owners?: { ids: Set<number>; logins: Set<string> } | "unavailable";
}

/**
 * Open a session: mint the token under the same deadline as everything after it.
 * @throws when the token cannot be minted in time. No GitHub read has happened.
 */
export async function openReconcileSession(
  env: Bindings,
  deadlineMs: number,
): Promise<ReconcileSession> {
  const deadline = AbortSignal.timeout(deadlineMs);
  const auth = await new Promise<GrantAuth>((resolve, reject) => {
    const onAbort = () => reject(new Error("no GitHub token before the deadline"));
    deadline.addEventListener("abort", onAbort, { once: true });
    getDatasetsTokenWithRefresher(env)
      .then(resolve, reject)
      .finally(() => deadline.removeEventListener("abort", onAbort));
  });
  return { auth, deadline, pages: 0 };
}

export async function ownersOf(
  session: ReconcileSession,
): Promise<NonNullable<ReconcileSession["owners"]>> {
  if (session.owners !== undefined) return session.owners;
  const read = await readOrgOwners(session.auth, session.deadline);
  session.pages += read.pages;
  if (!read.complete) {
    console.error(`${TAG} the organization's owners could not be read (${read.detail})`);
    session.owners = "unavailable";
  } else {
    session.owners = {
      ids: new Set(read.items.map((o) => o.id)),
      logins: new Set(read.items.map((o) => o.login.toLowerCase())),
    };
  }
  return session.owners;
}

const hasHandle = (row: GrantRow): row is GrantRow & { handle: string } =>
  typeof row.handle === "string" && row.handle.trim() !== "";

/**
 * Read one repository's two lists once and decide every row of the dataset from them. With `apply`
 * the rows that have a state are stamped in ONE batch; without it nothing is written.
 *
 * Rows of a person with no GitHub handle are passed over and keep their columns. An unavailable
 * read writes nothing at all.
 *
 * @throws when the stamping batch fails. GitHub was only read, so nothing is half-done.
 */
export async function reconcileGrantRows(
  db: D1Database,
  session: ReconcileSession,
  target: ReconcileTarget,
  rows: GrantRow[],
  opts: { apply: boolean },
): Promise<DatasetReconcile> {
  const lists = await readRepoGrantLists(target.repo, session.auth, session.deadline);
  session.pages += lists.pages;
  if (!lists.available) return lists;

  const findings: GrantFinding[] = [];
  const stamps: D1PreparedStatement[] = [];
  for (const row of rows) {
    const base = { userId: row.userId, username: row.username };
    if (!hasHandle(row)) {
      findings.push({ ...base, state: null, undetermined: "no_handle", belowTier: false });
      continue;
    }
    let seen: GrantGithubSeen = matchGrant(lists, {
      githubUserId: row.githubUserId,
      login: row.handle,
    });
    if (seen.state === "absent") {
      const owners = await ownersOf(session);
      if (owners === "unavailable") {
        // `absent` needs all three lists. With the owners unread it would be a verdict an error
        // contributed to, for a row with a recorded account id as much as for one without: an
        // account that was a collaborator can have become an owner since.
        findings.push({
          ...base,
          state: null,
          undetermined: "owners_unavailable",
          belowTier: false,
        });
        continue;
      }
      if (
        row.githubUserId !== null
          ? owners.ids.has(row.githubUserId)
          : owners.logins.has(row.handle.toLowerCase())
      ) {
        // As the invite records an owner: `accepted`, and no account id, because an owner is never
        // in the lists an id is matched against.
        seen = {
          state: "accepted",
          roleName: "admin",
          invitation: null,
          userId: null,
          login: null,
        };
      }
    }
    findings.push({
      ...base,
      state: seen.state,
      undetermined: null,
      belowTier:
        seen.state === "accepted" &&
        row.permission !== null &&
        roleRank(seen.roleName) < roleRank(githubRoleForTier(row.permission)),
    });
    stamps.push(stampStatement(db, { datasetPk: target.pk, granteeUserId: row.userId }, seen));
  }

  const people = rows.filter(hasHandle);
  const strayInvitations = lists.invitations.filter(
    (i) =>
      !people.some((row) =>
        isGrantAccount(
          { githubUserId: row.githubUserId, login: row.handle },
          { id: i.userId, login: i.login },
        ),
      ),
  ).length;

  if (opts.apply && stamps.length > 0) await db.batch(stamps);
  return {
    available: true,
    findings,
    collaborators: lists.collaborators,
    strayInvitations,
    stamped: opts.apply ? stamps.length : 0,
  };
}

interface GrantRecord {
  pk: number;
  dataset_id: string;
  github_repo: string | null;
  user_id: number;
  github_user_id: number | null;
  permission: string | null;
}

interface AccountRecord {
  id: number;
  username: string;
  handle: string | null;
  status: string;
}

/**
 * The collaborator rows of some datasets, with no account read off them. The dataset's OWNER is
 * not selected here or anywhere in this module: the reconcile is about collaborators, and an
 * anonymous deposit's owner must never be reachable through a query written by hand.
 */
const GRANT_RECORDS_SQL = `SELECT d.id AS pk, d.dataset_id, d.github_repo, dc.user_id, dc.github_user_id, p.permission
   FROM dataset_collaborators dc
   JOIN datasets d ON d.id = dc.dataset_id
   LEFT JOIN user_s3_permissions p ON p.user_id = dc.user_id AND p.s3_prefix = d.dataset_id`;

/** Accounts looked up in one statement, under D1's 100 bound parameters. */
const ACCOUNT_SELECT_CHUNK = 90;

/** The repository's name from `datasets.github_repo` (`ORG/NAME`), or null when there is none. */
function repoNameOf(githubRepo: string | null): string | null {
  const name = githubRepo?.split("/")[1];
  return name ? name : null;
}

/**
 * The collaborator rows of some datasets (live accounts only), grouped by dataset, in the order
 * given. A dataset with no repository or no row is absent from the result.
 *
 * Two kinds of statement: the rows, keyed by dataset, and then the collaborators' accounts, keyed
 * by id. The handle and the username of a collaborator come from the second, which reads no
 * dataset.
 */
export async function loadGrantRows(
  db: D1Database,
  datasetPks: number[],
): Promise<Array<{ target: ReconcileTarget; rows: GrantRow[] }>> {
  const records: GrantRecord[] = [];
  for (let at = 0; at < datasetPks.length; at += ROW_SELECT_CHUNK) {
    const chunk = datasetPks.slice(at, at + ROW_SELECT_CHUNK);
    const found = await db
      .prepare(
        `${GRANT_RECORDS_SQL} WHERE dc.dataset_id IN (${chunk.map(() => "?").join(",")}) ORDER BY dc.user_id`,
      )
      .bind(...chunk)
      .all<GrantRecord>();
    records.push(...(found.results ?? []));
  }

  const accounts = new Map<number, AccountRecord>();
  const ids = [...new Set(records.map((r) => r.user_id))];
  for (let at = 0; at < ids.length; at += ACCOUNT_SELECT_CHUNK) {
    const chunk = ids.slice(at, at + ACCOUNT_SELECT_CHUNK);
    const found = await db
      .prepare(
        `SELECT id, username, github_username AS handle, status FROM users
          WHERE deleted_at IS NULL AND id IN (${chunk.map(() => "?").join(",")})`,
      )
      .bind(...chunk)
      .all<AccountRecord>();
    for (const account of found.results ?? []) accounts.set(account.id, account);
  }

  const grouped = new Map<number, { target: ReconcileTarget; rows: GrantRow[] }>();
  for (const r of records) {
    const repo = repoNameOf(r.github_repo);
    const account = accounts.get(r.user_id);
    if (!repo || !account) continue;
    let entry = grouped.get(r.pk);
    if (!entry) {
      entry = { target: { pk: r.pk, datasetId: r.dataset_id, repo }, rows: [] };
      grouped.set(r.pk, entry);
    }
    entry.rows.push({
      userId: r.user_id,
      username: account.username,
      handle: account.handle,
      githubUserId: r.github_user_id,
      permission: r.permission,
      status: account.status,
    });
  }
  const out: Array<{ target: ReconcileTarget; rows: GrantRow[] }> = [];
  for (const pk of datasetPks) {
    const entry = grouped.get(pk);
    if (entry) out.push(entry);
  }
  return out;
}

/** A person the reconcile can check: a live account with a GitHub handle. */
const CHECKABLE =
  "u.deleted_at IS NULL AND u.github_username IS NOT NULL AND TRIM(u.github_username) <> ''";
/** A dataset the daily run reads: active, with a repository. */
const READABLE_DATASET = "d.status = 'active' AND d.github_repo IS NOT NULL";

/** Datasets with a checkable row that has never been checked, lowest id first. Binds: limit. */
export const NEVER_CHECKED_DATASETS_SQL = `SELECT d.id AS pk FROM datasets d
  WHERE ${READABLE_DATASET}
    AND EXISTS (SELECT 1 FROM dataset_collaborators dc JOIN users u ON u.id = dc.user_id
                 WHERE dc.dataset_id = d.id AND ${CHECKABLE} AND dc.github_checked_at IS NULL)
  ORDER BY d.id LIMIT ?`;

/** Datasets whose every checkable row has been checked, the oldest check first. Binds: limit. */
export const CHECKED_DATASETS_SQL = `SELECT d.id AS pk FROM datasets d
   JOIN dataset_collaborators dc ON dc.dataset_id = d.id
   JOIN users u ON u.id = dc.user_id
  WHERE ${READABLE_DATASET} AND ${CHECKABLE}
  GROUP BY d.id
 HAVING SUM(dc.github_checked_at IS NULL) = 0
  ORDER BY MIN(dc.github_checked_at), d.id LIMIT ?`;

/** Every dataset the run tried was unreadable: GitHub, the token or the installation's permission. */
export class CollaboratorReconcileUnavailableError extends Error {
  constructor(tried: number) {
    super(`GitHub could not be read for any of the ${tried} datasets tried`);
    this.name = "CollaboratorReconcileUnavailableError";
  }
}

export type CollaboratorReconcileRun =
  | { status: "skipped" }
  | {
      status: "ok";
      /** Datasets read, readable or not. */
      datasets: number;
      /** Of those, the ones GitHub could not be read for: nothing was stamped on them. */
      unavailable: number;
      states: Record<CollaboratorGithubState, number>;
      accepted_below_tier: number;
      /** Rows left as they were because the organization's owners could not be read. */
      undetermined: number;
      stray_invitations: number;
      /** Pages asked of GitHub. */
      github_requests: number;
      /** Why the run ended: every candidate done, or a bound. */
      stopped: "done" | "request_budget" | "row_budget" | "deadline" | "github_down";
    };

/**
 * The daily job: re-read GitHub for the datasets whose collaborator rows were checked longest ago
 * and stamp what it shows.
 *
 * PRODUCTION ONLY, on its own account: outside exact production it returns `skipped` before any
 * database or network use. The datasets organization is shared with development, and the
 * development database holds real people's rows.
 *
 * Order: datasets with a never-checked row, then the oldest check first. An unreadable repository
 * stamps nothing and so stays first in line; to keep such repositories from holding the whole run,
 * at most half of a run goes to never-checked datasets while checked ones are waiting. The same
 * unreadable repository is still retried every night, and the log line counts it.
 *
 * Bounds: {@link RECONCILE_MAX_DATASETS} datasets, {@link RECONCILE_MAX_GITHUB_PAGES} pages,
 * {@link RECONCILE_MAX_ROWS} rows, a deadline, and a stop when GitHub is plainly down. A run that ends on a bound resolves with what
 * it did; each dataset's stamp is one batch, so nothing is half-written, and the rest are the
 * oldest tomorrow.
 *
 * @throws CollaboratorReconcileUnavailableError when every dataset tried was unreadable, so the
 *   heartbeat ledger records a failure. Also rejects when the token cannot be minted or a database
 *   statement fails.
 */
export async function runCollaboratorReconcile(
  env: Bindings,
  /** For tests of the bounds. `scheduled()` passes none. */
  options: { maxDatasets?: number; maxGithubRequests?: number; maxRows?: number } = {},
): Promise<CollaboratorReconcileRun> {
  if (!isExactProduction(env)) return { status: "skipped" };
  const db = env.DB;
  const maxDatasets = Math.min(
    options.maxDatasets ?? RECONCILE_MAX_DATASETS,
    RECONCILE_MAX_DATASETS,
  );
  const maxPages = Math.min(
    options.maxGithubRequests ?? RECONCILE_MAX_GITHUB_PAGES,
    RECONCILE_MAX_GITHUB_PAGES,
  );

  const never = (
    await db.prepare(NEVER_CHECKED_DATASETS_SQL).bind(maxDatasets).all<{ pk: number }>()
  ).results.map((r) => r.pk);
  const checked = (
    await db.prepare(CHECKED_DATASETS_SQL).bind(maxDatasets).all<{ pk: number }>()
  ).results.map((r) => r.pk);
  let takeNever =
    checked.length > 0 ? Math.min(never.length, Math.ceil(maxDatasets / 2)) : never.length;
  const takeChecked = Math.min(checked.length, maxDatasets - takeNever);
  takeNever = Math.min(never.length, maxDatasets - takeChecked);
  const chosen = [...never.slice(0, takeNever), ...checked.slice(0, takeChecked)];

  const run: Extract<CollaboratorReconcileRun, { status: "ok" }> = {
    status: "ok",
    datasets: 0,
    unavailable: 0,
    states: { accepted: 0, pending: 0, expired: 0, absent: 0 },
    accepted_below_tier: 0,
    undetermined: 0,
    stray_invitations: 0,
    github_requests: 0,
    stopped: "done",
  };
  if (chosen.length === 0) {
    console.log(`${TAG} datasets=0 nothing to check`);
    return run;
  }

  const work = await loadGrantRows(db, chosen);
  const session = await openReconcileSession(env, RUN_DEADLINE_MS);
  const maxRows = Math.min(options.maxRows ?? RECONCILE_MAX_ROWS, RECONCILE_MAX_ROWS);
  let rowsStamped = 0;
  let unavailableInARow = 0;
  for (const { target, rows } of work) {
    if (session.deadline.aborted) {
      run.stopped = "deadline";
      break;
    }
    if (maxPages - session.pages < DATASET_WORST_CASE_PAGES) {
      run.stopped = "request_budget";
      break;
    }
    if (unavailableInARow >= CONSECUTIVE_UNAVAILABLE_STOP) {
      run.stopped = "github_down";
      break;
    }
    // Against what this run has WRITTEN so far. An unreadable dataset, or rows left undetermined,
    // wrote nothing and so cost nothing: a standing set of unreadable repositories at the head of
    // the queue cannot use up the night's rows.
    if (rowsStamped > 0 && rowsStamped + rows.length > maxRows) {
      run.stopped = "row_budget";
      break;
    }
    const result = await reconcileGrantRows(db, session, target, rows, { apply: true });
    run.datasets++;
    if (!result.available) {
      run.unavailable++;
      unavailableInARow++;
      console.error(`${TAG} ${target.datasetId} unavailable, nothing stamped (${result.detail})`);
      continue;
    }
    unavailableInARow = 0;
    rowsStamped += result.stamped;
    run.stray_invitations += result.strayInvitations;
    for (const finding of result.findings) {
      if (finding.state) run.states[finding.state]++;
      if (finding.belowTier) run.accepted_below_tier++;
      if (finding.undetermined === "owners_unavailable") run.undetermined++;
    }
  }
  run.github_requests = session.pages;

  const line =
    `${TAG} datasets=${run.datasets} unavailable=${run.unavailable} ` +
    `accepted=${run.states.accepted} pending=${run.states.pending} expired=${run.states.expired} ` +
    `absent=${run.states.absent} accepted_below_tier=${run.accepted_below_tier} ` +
    `undetermined=${run.undetermined} stray_invitations=${run.stray_invitations} ` +
    `github_requests=${run.github_requests} waiting=${work.length - run.datasets} stopped=${run.stopped}`;
  // An unreadable repository, a bound, or rows left undetermined (the organization's owners could
  // not be read, which no other line of the run shows) go where someone reading errors sees them.
  if (run.unavailable > 0 || run.undetermined > 0 || run.stopped !== "done") console.error(line);
  else console.log(line);

  if (run.datasets > 0 && run.unavailable === run.datasets) {
    throw new CollaboratorReconcileUnavailableError(run.datasets);
  }
  return run;
}

/** A stamp older than this is refreshed when the dataset's collaborators are listed. */
export const LISTING_REFRESH_AFTER_MINUTES = 10;
/** The whole refresh of a listing, token included, may take this long. */
export const LISTING_REFRESH_DEADLINE_MS = 5_000;
/**
 * After a refresh that could not read GitHub, the same dataset is not tried again for this long:
 * a list opened repeatedly while GitHub is down costs one attempt a minute, not one per request.
 * Kept in memory per isolate, which is enough to stop a burst; another isolate tries once itself.
 */
export const LISTING_RETRY_AFTER_MS = 60_000;
const listingRetryAt = new Map<string, number>();
const LISTING_GUARD_MAX = 500;

/**
 * Bring one dataset's stamps up to date before its collaborators are listed. Reads GitHub only,
 * for one dataset the caller owns or administers, so it runs in every environment.
 *
 * Never throws and never takes longer than {@link LISTING_REFRESH_DEADLINE_MS}: whatever goes
 * wrong, the answer is `stale: true` and the list is served from what is stored.
 */
export async function refreshGrantsForListing(
  env: Bindings,
  datasetPk: number,
): Promise<{ stale: boolean }> {
  const db = env.DB;
  let key: string | undefined;
  const wait = () => {
    if (key === undefined) return;
    if (listingRetryAt.size >= LISTING_GUARD_MAX) listingRetryAt.clear();
    listingRetryAt.set(key, Date.now() + LISTING_RETRY_AFTER_MS);
  };
  try {
    const [entry] = await loadGrantRows(db, [datasetPk]);
    if (!entry) return { stale: false };
    key = entry.target.datasetId;
    const retryAt = listingRetryAt.get(key);
    if (retryAt !== undefined && Date.now() < retryAt) return { stale: true };

    const session = await openReconcileSession(env, LISTING_REFRESH_DEADLINE_MS);
    const result = await reconcileGrantRows(db, session, entry.target, entry.rows, { apply: true });
    if (!result.available) {
      console.error(
        `${TAG} listing ${key}: GitHub unavailable, stored states served (${result.detail})`,
      );
      wait();
      return { stale: true };
    }
    // A row left undetermined (the organization's owners could not be read) was not refreshed:
    // what is served for it is the stored value, so the listing is stale and is not re-read on
    // every request.
    if (result.findings.some((f) => f.undetermined === "owners_unavailable")) {
      wait();
      return { stale: true };
    }
    listingRetryAt.delete(key);
    return { stale: false };
  } catch (e) {
    // A token that could not be minted, a deadline, a database error: the same answer, and the
    // same wait before this dataset is tried again.
    console.error(`${TAG} listing refresh failed, stored states served: ${errText(e)}`);
    wait();
    return { stale: true };
  }
}
