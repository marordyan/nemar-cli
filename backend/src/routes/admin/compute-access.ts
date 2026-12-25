/**
 * The administrator's routes for compute access (epic #2021 phase D1, #2022; ADR 0118, the
 * compute-access addendum; ADR 0040 and 0042: a person's decision, and a grant of its own).
 *
 *   GET  /compute/access?state=&limit=&after=                  admin   a page of accounts with a compute-access state, by id
 *   GET  /compute/access?state=requested&order=requested&cursor=  admin   the open requests, oldest request first
 *   GET  /compute/access/count?state=                          admin   how many accounts that listing pages through
 *   GET  /compute/access/by-id/:id                             admin   one account, in the listing's shape
 *   POST /compute/access/grant/:username                       admin   open compute access (and the default allocation)
 *   POST /compute/access/deny/:username                        admin   decline a request
 *   POST /compute/access/suspend/:username                     admin   pause access; freeze the pools, cancel live jobs
 *   POST /compute/access/revoke/:username                      admin   end access; the same, for good
 *   POST /compute/access/{grant|deny|suspend|revoke}/by-id/:id admin   the same, for an account with no username
 *
 * The by-id twins exist because a web account has `username = NULL` by design (migration 0026), so the
 * username-keyed route can never address one (#1012). Each pair shares ONE implementation
 * ({@link decide}), so the two addressing modes cannot come apart.
 *
 * EVERY DECISION IS ONE BATCH (`db.batch`, a single transaction): the state flip with its from-states in
 * the WHERE, the audit row only if the flip landed, and the rest guarded on the state the flip leaves, so
 * a decision that lost a race to another changes nothing but its own zero-row flip and answers 409
 * `stale_state`. A grant carries the owner's default allocation (Epic A's `GRANT_INSERT_SQL`, one entry
 * per pool word, an idempotency key per account so a re-grant after a suspension adds nothing; a zero
 * default grants nothing and the response says so) and the unfreezing of the account's pools. A
 * suspension and a revocation carry Epic A's release statements for the account and the end of its
 * compute OpenID Connect grants. No network call is made inside a batch: the Tapis cancels of live jobs
 * follow from the retried sweep. The person is mailed AFTER the commit and never inside it; a send that
 * fails leaves the decision standing and the response says `email_sent: false`.
 *
 * TWO TEXTS, NEVER MIXED. The body's `reason` is for the record: it goes on the audit row and is never
 * mailed. Its `notice` is for the person: it goes into the decision mail and is not stored. A suspension
 * and a revocation require a notice, a denial may carry one, and a grant refuses one
 * (`COMPUTE_ACCESS_NOTICE_RULE` in the shared contract, which also bounds it and refuses control
 * characters); a refused notice is a 400 `invalid_body` naming `notice` with the rule's word.
 *
 * THESE ROUTES READ NO COMPUTE SWITCH. A decision is bookkeeping: it spends nothing and calls no Tapis,
 * so it works whether or not compute is on (the switch is read in the one place
 * `compute-source-scan.test.ts` pins). They never read or write `service_access` (ADR 0040).
 *
 * THE READS SHARE ONE FILTER AND ONE ROW. The listing, its count and the single read select through
 * {@link LISTED_WHERE} (deleted accounts and `none` left out), so a badge, a page and a re-read cannot
 * disagree about which accounts exist; and every account they answer with, a decision's answer included,
 * is {@link accountView} over {@link ACCOUNT_COLUMNS}: the person, the request, the account's standing
 * (`inGoodStanding`, the grant's own rule) and the newest decision read back from its audit row (a
 * correlated subquery per row, never a bound list of the page's ids: D1 refuses more than 100 bound
 * parameters and a page is up to 200 accounts).
 *
 * Refusals are `{ error: <sentence>, code: <word> }` with the words of `COMPUTE_ACCESS_ADMIN_ERROR_CODES`;
 * an invalid body or query names the fields and never echoes a value.
 */

import type { Context } from "hono";
import { z } from "zod";
import {
  COMPUTE_ACCESS_DECISIONS,
  COMPUTE_ACCESS_STATES,
  COMPUTE_DECISION_TARGET,
  type ComputeAccessDecision,
  type ComputeAccessState,
} from "../../../../shared/compute-access-state";
import type { ComputePool } from "../../../../shared/contract/compute";
import {
  COMPUTE_ACCESS_ADMIN_ERROR_STATUS,
  COMPUTE_ACCESS_LIST_ORDERS,
  COMPUTE_ACCESS_NOTICE_PROBLEMS,
  COMPUTE_ACCESS_PAGE_MAX,
  type ComputeAccessAccount,
  type ComputeAccessAdminErrorCode,
  type ComputeAccessAllocation,
  type ComputeAccessLastDecision,
  type ComputeAccessNoticeProblem,
  computeAccessDecisionBodyShape,
  computeAccessNoticeRefinement,
} from "../../../../shared/contract/compute-access";
import { SYSTEM_USER_ID } from "../../lib/constants";
import {
  DECISION_AUDIT_ACTION,
  DEFAULT_GRANT_INSERT_SQL,
  DEFAULT_GRANT_REASON,
  POOL_WORDS,
  UNFREEZE_POOLS_SQL,
  asState,
  decisionAllowed,
  decisionAuditStatement,
  decisionFlipStatement,
  defaultGrantKey,
  endComputeStatements,
  inGoodStanding,
} from "../../services/compute-access";
import type { DecisionStatement } from "../../services/compute-access";
import { ensurePool } from "../../services/compute-ledger";
import { ComputePolicyUnreadable, fieldPath, getPolicy } from "../../services/compute-policy";
import {
  type ComputeAccessDecisionMail,
  resolveEmailConfig,
  sendComputeAccessDecisionEmail,
} from "../../services/email";
import { appBase } from "../../services/environment";
import { backgroundOf, deferLogoutDelivery } from "../../services/oidc-logout";
import type { Bindings, Variables } from "../../types/bindings";
import type { AdminRouter } from "./shared";

type Ctx = Context<{ Bindings: Bindings; Variables: Variables }>;

const SENTENCES: Record<ComputeAccessAdminErrorCode, string> = {
  invalid_body: "The request body is not valid.",
  invalid_query: "The query is not valid.",
  account_not_found: "There is no such account.",
  not_requested: "That account has no open compute access request to decide.",
  not_active: "That account does not hold compute access.",
  already_active: "That account already holds compute access.",
  account_not_in_good_standing:
    "That account is deleted, revoked or not verified, so compute access cannot be granted to it.",
  self_decision:
    "An administrator cannot grant their own compute access; ask another administrator or an owner.",
  stale_state: "The account's compute access changed while this was being decided; read it again.",
  policy_unreadable: "The stored policy cannot be read, so nothing was granted.",
  internal: "The compute access routes failed unexpectedly.",
};

function refuse(c: Ctx, code: ComputeAccessAdminErrorCode, error?: string, extra: object = {}) {
  return c.json(
    { error: error ?? SENTENCES[code], code, ...extra },
    COMPUTE_ACCESS_ADMIN_ERROR_STATUS[code],
  );
}

function isNoticeProblem(message: string): message is ComputeAccessNoticeProblem {
  return (COMPUTE_ACCESS_NOTICE_PROBLEMS as readonly string[]).includes(message);
}

/**
 * A 400 that names the fields and what is wrong with each, never what was sent. An issue whose message
 * is a notice rule word (the rule's refinement, and the outer notice bound) reports that word as the
 * field's code, so a padded notice reads `notice_too_long` and never a raw `too_big`.
 */
function invalid(c: Ctx, code: "invalid_body" | "invalid_query", error: z.ZodError) {
  const fields = error.issues.slice(0, 20).map((i) => ({
    path: fieldPath(i.path),
    code: isNoticeProblem(i.message) ? i.message : i.code,
  }));
  const named = fields.slice(0, 5).map((f) => `${f.path || "body"}: ${f.code}`);
  return refuse(c, code, `${SENTENCES[code]} ${named.join("; ")}`, { fields });
}

// --- The account, as the routes read and report it ---------------------------------------------

/** The decision of each audit action, for reading a decision back from its row. */
const DECISION_OF_ACTION: ReadonlyMap<string, ComputeAccessDecision> = new Map(
  COMPUTE_ACCESS_DECISIONS.map((d) => [DECISION_AUDIT_ACTION[d], d]),
);

/**
 * The newest decision on the account of the enclosing `users` row, as one JSON object or NULL: a
 * correlated subquery, so a page reads it with no bound parameter at all. The actions are the fixed words
 * of `DECISION_AUDIT_ACTION`, inlined; the row is the one `decisionAuditStatement` writes (`resource_type`
 * `user`, `resource_id` the account id as text, `user_id` the administrator, `details` JSON with the
 * reason). `json_valid` first, so one malformed `details` reads as no reason instead of failing the page.
 * Newest is the highest row id: the timestamp has whole seconds and two decisions can share one. The
 * search is `idx_audit_resource` (migration 0174, `resource_type, resource_id, id`); without it the
 * planner scans the whole audit log once per row.
 */
const LAST_DECISION_SQL = `(SELECT json_object('action', a.action, 'at', a.timestamp, 'by', a.user_id,
      'reason', CASE WHEN json_valid(a.details) THEN json_extract(a.details, '$.reason') END)
    FROM audit_log a
   WHERE a.action IN (${COMPUTE_ACCESS_DECISIONS.map((d) => `'${DECISION_AUDIT_ACTION[d]}'`).join(", ")})
     AND a.resource_type = 'user' AND a.resource_id = CAST(users.id AS TEXT)
   ORDER BY a.id DESC LIMIT 1) AS last_decision`;

/** The `users` columns an account row reads, named one by one (never a whole row of `users`). */
const ACCOUNT_USER_COLUMNS = `id, username, email, given_name, family_name, affiliation, city, country,
  orcid, account_kind, status, email_verified, orcid_verified, deleted_at, compute_access,
  compute_access_requested_at, compute_access_notified_at, compute_access_granted_at,
  compute_access_granted_by, compute_purpose, compute_terms_version, compute_terms_accepted_at`;

const ACCOUNT_COLUMNS = `${ACCOUNT_USER_COLUMNS},
  ${LAST_DECISION_SQL}`;

export const ACCESS_ACCOUNT_BY_ID_SQL = `SELECT ${ACCOUNT_COLUMNS} FROM users WHERE id = ?1`;
export const ACCESS_ACCOUNT_BY_USERNAME_SQL = `SELECT ${ACCOUNT_COLUMNS} FROM users
  WHERE username = ?1 AND deleted_at IS NULL`;

interface AccountRow {
  id: number;
  username: string | null;
  email: string;
  given_name: string | null;
  family_name: string | null;
  affiliation: string | null;
  city: string | null;
  country: string | null;
  orcid: string | null;
  account_kind: string;
  status: string;
  email_verified: number | null;
  orcid_verified: number | null;
  deleted_at: string | null;
  compute_access: string;
  compute_access_requested_at: string | null;
  compute_access_notified_at: string | null;
  compute_access_granted_at: string | null;
  compute_access_granted_by: number | null;
  compute_purpose: string | null;
  compute_terms_version: string | null;
  compute_terms_accepted_at: string | null;
  /** {@link LAST_DECISION_SQL}: a JSON object, or NULL when no administrator has decided. */
  last_decision: string | null;
}

/** The newest decision, from {@link LAST_DECISION_SQL}'s JSON; null when there is none to read. */
function lastDecision(raw: string | null): ComputeAccessLastDecision | null {
  if (raw === null) return null;
  const o = JSON.parse(raw) as { action?: unknown; at?: unknown; by?: unknown; reason?: unknown };
  const decision = typeof o.action === "string" ? DECISION_OF_ACTION.get(o.action) : undefined;
  if (!decision || typeof o.at !== "string") return null;
  return {
    decision,
    at: o.at,
    by: typeof o.by === "number" ? o.by : null,
    reason: typeof o.reason === "string" ? o.reason : null,
  };
}

function accountView(row: AccountRow): ComputeAccessAccount {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    given_name: row.given_name,
    family_name: row.family_name,
    affiliation: row.affiliation,
    city: row.city,
    country: row.country,
    orcid: row.orcid,
    account_kind: row.account_kind,
    compute_access: row.compute_access,
    compute_access_requested_at: row.compute_access_requested_at,
    compute_access_notified_at: row.compute_access_notified_at,
    compute_access_granted_at: row.compute_access_granted_at,
    compute_access_granted_by: row.compute_access_granted_by,
    compute_purpose: row.compute_purpose,
    compute_terms_version: row.compute_terms_version,
    compute_terms_accepted_at: row.compute_terms_accepted_at,
    status: row.status,
    email_verified: row.email_verified === 1,
    orcid_verified: row.orcid_verified === 1,
    in_good_standing: inGoodStanding(row),
    last_decision: lastDecision(row.last_decision),
  };
}

// --- The listing, its count and the single read ------------------------------------------------

/** `none` is every account that never asked, so it is not a listing state. */
const LISTED_STATES = COMPUTE_ACCESS_STATES.filter((s) => s !== "none") as [
  ComputeAccessState,
  ...ComputeAccessState[],
];

/**
 * The ONE filter of every read here: a real account (a positive id, so never the catalog's sentinel
 * owner, `SYSTEM_USER_ID`) with a compute-access state (not `none`) that is not deleted, of the state in
 * `?1` or of every listed state when `?1` is NULL. The listing, the count and the single read all say it
 * through this text, so the count is the number of rows the listing pages.
 */
const LISTED_WHERE = `id > 0 AND compute_access <> 'none' AND deleted_at IS NULL
    AND (?1 IS NULL OR compute_access = ?1)`;

/**
 * The opaque cursor of the request order: base64url of `<requested_at>|<id>`, the last row's sort key.
 * A missing request time sorts as the empty text (first), so the key is never NULL. The decoded text must
 * match {@link CURSOR_KEY}, so a cursor this Worker did not make is refused, never run, and never echoed.
 */
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{4,96}$/;
const CURSOR_KEY = /^([0-9 :.TZ+-]{0,40})\|([1-9][0-9]{0,14})$/;

function encodeCursor(requestedAt: string, id: number): string {
  return btoa(`${requestedAt}|${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { at: string; id: number } | null {
  if (!CURSOR_PATTERN.test(cursor)) return null;
  let text: string;
  try {
    text = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const m = CURSOR_KEY.exec(text);
  if (!m) return null;
  const id = Number(m[2]);
  return Number.isSafeInteger(id) ? { at: m[1] ?? "", id } : null;
}

const listQuery = z
  .object({
    state: z.enum(LISTED_STATES).optional(),
    order: z.enum(COMPUTE_ACCESS_LIST_ORDERS).default("id"),
    after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    cursor: z
      .string()
      .refine((v) => decodeCursor(v) !== null, { message: "not a cursor this listing made" })
      .optional(),
    limit: z.coerce.number().int().min(1).max(COMPUTE_ACCESS_PAGE_MAX).default(50),
  })
  .strict()
  .superRefine((q, ctx) => {
    // The request order is the queue of OPEN requests; every other state has no request time to sort by.
    if (q.order === "requested" && q.state !== "requested") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["order"],
        message: "needs state=requested",
      });
    }
    // Each order has its own cursor; the other one's would page the wrong sequence.
    if (q.order === "requested" && q.after !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["after"], message: "use cursor" });
    }
    if (q.order === "id" && q.cursor !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cursor"], message: "use after" });
    }
  });

const countQuery = z.object({ state: z.enum(LISTED_STATES).optional() }).strict();

/**
 * One page by account id (a stable cursor; an account asks once, so the order is the order the accounts
 * were made, not the order they asked in). `?1` the state or NULL for every listed state, `?2` the
 * cursor, `?3` one more than the page so the next page's start is known.
 */
export const ACCESS_LIST_SQL = `SELECT ${ACCOUNT_COLUMNS} FROM users
  WHERE ${LISTED_WHERE}
    AND id > ?2
  ORDER BY id LIMIT ?3`;

/**
 * One page of the open requests, the oldest request first and ties by id (#2085), keyset-paged on that
 * pair. `?1` the state (always `requested`; the query refuses this order for any other), `?2` and `?3` the
 * cursor's request time and id (`''` and 0 for the first page, which every key follows), `?4` one more
 * than the page.
 *
 * THE PAGE IS PICKED FIRST, in a derived table, and only its rows are read in full: this order needs a
 * sort, and a flat query would run the newest-decision subquery for every open request before sorting
 * them. The derived table selects {@link ACCOUNT_USER_COLUMNS} and is named `users` so
 * {@link ACCOUNT_COLUMNS} (whose subquery says `users.id`) reads it unchanged; the outer ORDER BY restates the order, which a derived table does not promise.
 */
export const ACCESS_LIST_BY_REQUEST_SQL = `SELECT ${ACCOUNT_COLUMNS} FROM (
    SELECT ${ACCOUNT_USER_COLUMNS} FROM users
     WHERE ${LISTED_WHERE}
       AND (COALESCE(compute_access_requested_at, ''), id) > (?2, ?3)
     ORDER BY COALESCE(compute_access_requested_at, ''), id LIMIT ?4
  ) AS users
  ORDER BY COALESCE(compute_access_requested_at, ''), id`;

/** How many accounts the listing pages through: `?1` as {@link LISTED_WHERE}. */
export const ACCESS_COUNT_SQL = `SELECT COUNT(*) AS n FROM users WHERE ${LISTED_WHERE}`;

/** One account the listing would show: `?1` NULL (every listed state), `?2` the id. */
export const ACCESS_LISTED_BY_ID_SQL = `SELECT ${ACCOUNT_COLUMNS} FROM users
  WHERE ${LISTED_WHERE} AND id = ?2`;

/** An account id from a path: a whole number from 1, not the system account; null otherwise. */
function accountIdParam(raw: string): number | null {
  const id = /^[1-9][0-9]{0,14}$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(id) && id > 0 && id !== SYSTEM_USER_ID ? id : null;
}

function readFailed(c: Ctx, what: string, err: unknown) {
  console.error(
    `[admin/compute-access] ${what} failed:`,
    err instanceof Error ? `${err.name}: ${err.message}` : String(err),
  );
  return refuse(c, "internal");
}

// --- The decision ------------------------------------------------------------------------------

/**
 * One CLOSED body schema per decision, the shared contract's shape and notice rule
 * (`COMPUTE_ACCESS_NOTICE_RULE`) with `.strict()` added here: the contract's schemas stay open for old
 * clients, and the Worker is where a misspelled field is refused.
 */
const closedBody = (d: ComputeAccessDecision) =>
  z.object(computeAccessDecisionBodyShape).strict().superRefine(computeAccessNoticeRefinement(d));
const DECISION_BODY = Object.fromEntries(
  COMPUTE_ACCESS_DECISIONS.map((d) => [d, closedBody(d)]),
) as Record<ComputeAccessDecision, ReturnType<typeof closedBody>>;

/** The body as JSON; `{}` for an empty body, null for something that is not JSON. */
async function readBody(c: Ctx): Promise<unknown | null> {
  const text = await c.req.text();
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The refusal a decision gets from the state it finds, or null when the state may take it. */
function stateRefusal(
  decision: ComputeAccessDecision,
  from: ComputeAccessState,
): ComputeAccessAdminErrorCode | null {
  if (decisionAllowed(decision, from)) return null;
  if (decision === "grant") return from === "active" ? "already_active" : "not_requested";
  if (decision === "deny") return "not_requested";
  return "not_active";
}

const MAIL_KIND: Record<ComputeAccessDecision, ComputeAccessDecisionMail> = {
  grant: "granted",
  deny: "denied",
  suspend: "suspended",
  revoke: "revoked",
};

/**
 * Mail the person what was decided, after the commit, with the administrator's notice when there is one
 * (never the audit reason). Never throws; false when nothing went.
 */
async function mailDecision(
  c: Ctx,
  decision: ComputeAccessDecision,
  row: AccountRow,
  notice: string | null,
): Promise<boolean> {
  try {
    // A service account has no inbox a person reads, as for a job's results.
    if (row.account_kind === "service" || !row.email) return false;
    const { fromEmail, replyTo, isDev } = resolveEmailConfig(c.env);
    await sendComputeAccessDecisionEmail(
      MAIL_KIND[decision],
      row.email,
      row.given_name,
      `${appBase(c.env)}/compute`,
      notice,
      fromEmail,
      replyTo,
      isDev,
      c.env,
    );
    return true;
  } catch (err) {
    console.error(
      `[compute-access] the ${decision} mail for id=${row.id} was not sent:`,
      err instanceof Error ? err.name : "unknown error",
    );
    return false;
  }
}

/**
 * The shared implementation of the four decisions, for either addressing mode. `lookup` reads the account
 * (the route already answered 400 for a malformed id); everything else is the same for both.
 */
async function decide(
  c: Ctx,
  decision: ComputeAccessDecision,
  lookup: () => Promise<AccountRow | null>,
): Promise<Response> {
  const db = c.env.DB;
  const actor = c.get("user");
  try {
    const parsed = DECISION_BODY[decision].safeParse(await readBody(c));
    if (!parsed.success) return invalid(c, "invalid_body", parsed.error);
    const reason = parsed.data.reason?.trim() || null;
    // For the person, never the record: it goes into the mail and nowhere else.
    const notice = parsed.data.notice?.trim() || null;

    const account = await lookup();
    if (!account) return refuse(c, "account_not_found");
    const from = asState(account.compute_access);

    const refusal = stateRefusal(decision, from);
    if (refusal) return refuse(c, refusal);

    // An administrator does not grant THEMSELVES compute access (an owner may). Deny, suspend and
    // revoke of oneself stay allowed: they only take access away.
    if (decision === "grant" && account.id === actor.id && actor.role !== "owner") {
      return refuse(c, "self_decision");
    }

    const via = c.get("authMethod") === "cookie" ? "web" : "cli";
    const to = COMPUTE_DECISION_TARGET[decision];
    const statements: DecisionStatement[] = [
      decisionFlipStatement(decision, actor.id, account.id, from),
      decisionAuditStatement({
        decision,
        from,
        actorId: actor.id,
        userId: account.id,
        reason,
        via,
      }),
    ];
    // The pools a grant writes into, with the amounts the owner's policy opens (milli-SU).
    const opened: Array<{ word: ComputePool; amount: number }> = [];
    let policyVersion: number | null = null;

    if (decision === "grant") {
      if (!inGoodStanding(account)) return refuse(c, "account_not_in_good_standing");
      // Read BEFORE the batch: an unreadable policy fails closed and nothing is granted.
      const view = await getPolicy(db);
      policyVersion = view.version;
      for (const word of POOL_WORDS) {
        const amount = view.policy.defaultGrantMilli[word];
        if (amount > 0) {
          // A pool is made if it is not there (an idempotent insert of zero totals), so the entry has
          // a pool to name. A decision that then loses its race leaves a pool of zeros, which is nothing.
          const pool = await ensurePool(db, "account", String(account.id), word);
          opened.push({ word, amount });
          statements.push({
            sql: DEFAULT_GRANT_INSERT_SQL,
            binds: [
              pool.id,
              amount,
              actor.id,
              DEFAULT_GRANT_REASON,
              defaultGrantKey(account.id, word),
              account.id,
            ],
          });
        }
      }
      statements.push({ sql: UNFREEZE_POOLS_SQL, binds: [String(account.id), account.id] });
    } else if (decision === "suspend" || decision === "revoke") {
      statements.push(
        ...endComputeStatements(account.id, decision === "suspend" ? "suspended" : "revoked"),
      );
    }

    const results = await db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.binds)));

    if ((results[0]?.meta?.changes ?? 0) === 0) {
      // The flip matched nothing: the state, or the account's standing, changed since it was read.
      const now = await db.prepare(ACCESS_ACCOUNT_BY_ID_SQL).bind(account.id).first<AccountRow>();
      if (now && decision === "grant" && asState(now.compute_access) !== "active") {
        if (!inGoodStanding(now)) return refuse(c, "account_not_in_good_standing");
      }
      return refuse(c, "stale_state");
    }

    if (decision === "suspend" || decision === "revoke") {
      // The logouts the batch queued for the compute clients are tried once now, after the response, so
      // no partner can slow or fail the decision; a partner that fails leaves it standing (the tick retries).
      deferLogoutDelivery(c.env, account.id, backgroundOf(c));
    }

    const after = await db.prepare(ACCESS_ACCOUNT_BY_ID_SQL).bind(account.id).first<AccountRow>();
    const emailSent = await mailDecision(c, decision, account, notice);

    let allocation: ComputeAccessAllocation | undefined;
    if (decision === "grant") {
      const written = (word: ComputePool) => {
        const at = opened.findIndex((o) => o.word === word);
        // The grant statements follow the flip and its audit row, in `opened` order.
        return at >= 0 && (results[2 + at]?.meta?.changes ?? 0) > 0;
      };
      const milli = (word: ComputePool) =>
        written(word) ? (opened.find((o) => o.word === word)?.amount ?? 0) : 0;
      const wrote = POOL_WORDS.some(written);
      allocation = {
        granted: wrote,
        cpu_milli: milli("cpu"),
        gpu_milli: milli("gpu"),
        reason: wrote ? null : opened.length === 0 ? "policy_default_zero" : "already_granted",
        policy_version: policyVersion,
      };
    }

    return c.json({
      decision,
      from,
      to,
      account: accountView(after ?? account),
      ...(allocation ? { allocation } : {}),
      email_sent: emailSent,
    });
  } catch (err) {
    if (err instanceof ComputePolicyUnreadable) return refuse(c, "policy_unreadable");
    console.error(
      `[admin/compute-access] ${decision} failed:`,
      err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    );
    return refuse(c, "internal");
  }
}

// --- Registration ------------------------------------------------------------------------------

export function registerComputeAccessAdminRoutes(admin: AdminRouter): void {
  admin.get("/compute/access", async (c) => {
    const parsed = listQuery.safeParse(c.req.query());
    if (!parsed.success) return invalid(c, "invalid_query", parsed.error);
    const { state, order, after, cursor, limit } = parsed.data;
    try {
      if (order === "requested") {
        // The query already refused a cursor that does not decode.
        const from = cursor ? decodeCursor(cursor) : null;
        const { results } = await c.env.DB.prepare(ACCESS_LIST_BY_REQUEST_SQL)
          .bind(state ?? null, from?.at ?? "", from?.id ?? 0, limit + 1)
          .all<AccountRow>();
        const page = results.slice(0, limit);
        const last = page[page.length - 1];
        return c.json({
          accounts: page.map(accountView),
          next_cursor:
            results.length > limit && last
              ? encodeCursor(last.compute_access_requested_at ?? "", last.id)
              : null,
        });
      }
      const { results } = await c.env.DB.prepare(ACCESS_LIST_SQL)
        .bind(state ?? null, after ?? 0, limit + 1)
        .all<AccountRow>();
      const page = results.slice(0, limit);
      return c.json({
        accounts: page.map(accountView),
        next_after: results.length > limit ? (page[page.length - 1]?.id ?? null) : null,
      });
    } catch (err) {
      return readFailed(c, "list", err);
    }
  });

  admin.get("/compute/access/count", async (c) => {
    const parsed = countQuery.safeParse(c.req.query());
    if (!parsed.success) return invalid(c, "invalid_query", parsed.error);
    const state = parsed.data.state ?? null;
    try {
      const row = await c.env.DB.prepare(ACCESS_COUNT_SQL).bind(state).first<{ n: number }>();
      return c.json({ state, count: row?.n ?? 0 });
    } catch (err) {
      return readFailed(c, "count", err);
    }
  });

  admin.get("/compute/access/by-id/:id", async (c) => {
    // A malformed id, the system account, no such account, a deleted one and one at `none` are the same
    // 404: the listing shows none of them, and the answer says nothing about which it was.
    const id = accountIdParam(c.req.param("id"));
    if (id === null) return refuse(c, "account_not_found");
    try {
      const row = await c.env.DB.prepare(ACCESS_LISTED_BY_ID_SQL)
        .bind(null, id)
        .first<AccountRow>();
      if (!row) return refuse(c, "account_not_found");
      return c.json({ account: accountView(row) });
    } catch (err) {
      return readFailed(c, "read", err);
    }
  });

  for (const decision of COMPUTE_ACCESS_DECISIONS) {
    admin.post(`/compute/access/${decision}/:username`, (c) =>
      decide(c, decision, () =>
        c.env.DB.prepare(ACCESS_ACCOUNT_BY_USERNAME_SQL)
          .bind(c.req.param("username"))
          .first<AccountRow>(),
      ),
    );

    admin.post(`/compute/access/${decision}/by-id/:id`, async (c) => {
      const id = accountIdParam(c.req.param("id"));
      if (id === null) {
        return refuse(c, "invalid_query", "That is not an account id (a whole number from 1).");
      }
      return decide(c, decision, async () => {
        const row = await c.env.DB.prepare(ACCESS_ACCOUNT_BY_ID_SQL).bind(id).first<AccountRow>();
        return row && row.deleted_at === null ? row : null;
      });
    });
  }
}
