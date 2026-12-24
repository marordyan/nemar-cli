/**
 * The GitHub removals still owed after a collaborator's access ended (#2196):
 *
 *   GET  /admin/github-removals            admin and owner: open records (`?all=1` for every record)
 *   POST /admin/github-removals/:id/close  owner: record that a person did the work by hand
 *
 * A record is written when a collaborator is removed, or an account revoked or deleted, and is
 * closed by the work itself, by being superseded, or by a terminal rule
 * (services/github-removals-owed.ts). The listing never shows a login, and a closed record holds no
 * GitHub identifier at all, so `?all=1` cannot be used to find out who a deleted account was on
 * GitHub.
 *
 * A record with `needs_person_at` set is still open and is no longer retried: someone has to do
 * its work on GitHub (the repository, and the GitHub id or invitation id, are what it keeps for
 * that). Only such a record can be closed by hand, and the close is an owner's statement that
 * nothing here verifies. Any other open record is closed by doing its work, never by a statement.
 *
 * The path is its own first segment under the admin router, where no pattern takes a username, so
 * it shadows no account and needs no reserved name.
 */

import {
  GITHUB_REMOVAL_ATTESTATION,
  type GithubRemovalCloseError,
  type GithubRemovalCloseResponse,
  type GithubRemovalListResponse,
  type GithubRemovalRecord,
} from "../../../../shared/contract/github-removals.js";
import { applyEditWithAudit } from "../../db/audit-log";
import { ownerMiddleware } from "../../middleware/auth";
import { OWED_LISTING_COLUMNS } from "../../services/github-removals-owed";
import type { AdminRouter } from "./shared";

/** The most records one listing returns, by id; `open` is the whole count. */
const LISTING_LIMIT = 500;

export function registerGithubRemovalRoutes(admin: AdminRouter) {
  admin.get("/github-removals", async (c) => {
    const db = c.env.DB;
    const all = c.req.query("all") === "1";
    const rows = await db
      .prepare(
        `SELECT ${OWED_LISTING_COLUMNS} FROM github_removals_owed
         ${all ? "" : "WHERE done_at IS NULL"}
         ORDER BY id LIMIT ?`,
      )
      .bind(LISTING_LIMIT)
      .all<GithubRemovalRecord>();
    const open = await db
      .prepare("SELECT COUNT(*) AS n FROM github_removals_owed WHERE done_at IS NULL")
      .first<{ n: number }>();
    const needsPerson = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM github_removals_owed WHERE done_at IS NULL AND needs_person_at IS NOT NULL",
      )
      .first<{ n: number }>();
    const body: GithubRemovalListResponse = {
      records: rows.results ?? [],
      open: open?.n ?? 0,
      needs_person: needsPerson?.n ?? 0,
      limit: LISTING_LIMIT,
    };
    return c.json(body);
  });

  admin.post("/github-removals/:id/close", ownerMiddleware, async (c) => {
    const db = c.env.DB;
    const owner = c.get("user");
    const refuse = (
      error: GithubRemovalCloseError,
      message: string,
      status: 400 | 403 | 404 | 409,
    ) => c.json({ error, message }, status);

    const raw = c.req.param("id") as string;
    const id = /^[1-9][0-9]{0,14}$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
    if (!Number.isInteger(id)) return refuse("invalid_id", "Invalid record id", 400);

    const select = `SELECT ${OWED_LISTING_COLUMNS} FROM github_removals_owed WHERE id = ?`;
    const record = await db.prepare(select).bind(id).first<GithubRemovalRecord>();
    if (!record) return refuse("not_found", "No such GitHub removal record", 404);
    // A close is a statement that someone's leftover GitHub access is gone. The person it is about
    // is the one person who must not be the one to say so.
    if (record.user_id === owner.id) {
      return refuse(
        "own_record",
        "This record is about your own account; another owner has to close it",
        403,
      );
    }
    const alreadyClosed = () =>
      refuse("already_closed", "This GitHub removal record is already closed", 409);
    if (record.done_at !== null) return alreadyClosed();
    if (record.needs_person_at === null) {
      return refuse(
        "not_needing_person",
        "This record is still being worked automatically; it closes when its GitHub work is done",
        409,
      );
    }

    // The guard is in the statement, not only in the reads above: of two closes that both read an
    // open record, one changes the row and the other changes nothing, writes no audit row and is
    // 409. Like every close, it takes the GitHub identifiers with it.
    const applied = await applyEditWithAudit(
      db,
      db
        .prepare(
          `UPDATE github_removals_owed
              SET done_at = datetime('now'), done_by_kind = 'attested', reason = NULL,
                  github_login = NULL, github_user_id = NULL, github_invitation_id = NULL
            WHERE id = ? AND done_at IS NULL AND needs_person_at IS NOT NULL`,
        )
        .bind(id),
      {
        userId: owner.id,
        action: "github_removal_closed",
        resourceType: "github_removal",
        resourceId: String(id),
        details: JSON.stringify({
          attested_by_id: owner.id,
          // Ids and the repository only: an audit row is kept for good, and no login belongs in it.
          account_id: record.user_id,
          repo: record.repo,
          source: record.source,
          reason: record.reason,
          attempts: record.attempts,
          attestation: GITHUB_REMOVAL_ATTESTATION,
          verified_on_github: false,
        }),
      },
    );
    if (!applied) return alreadyClosed();
    const closed = await db.prepare(select).bind(id).first<GithubRemovalRecord>();
    if (!closed) return refuse("not_found", "No such GitHub removal record", 404);
    const body: GithubRemovalCloseResponse = {
      closed: true,
      record: closed,
      attestation: GITHUB_REMOVAL_ATTESTATION,
      verified_on_github: false,
    };
    return c.json(body);
  });
}
