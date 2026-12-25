/**
 * Admin route: give the username-less accounts a username (ADR 0042, #1253).
 *
 * 19 live rows have `username IS NULL`. Every one is a web/ORCID sign-up,
 * where the column has been NULL by design since migration 0026 and nothing
 * has ever filled it. That is now load-bearing rather than cosmetic: an upload
 * request needs a username (it is what the admin review card names and what
 * `nemar admin users approve <username>` addresses), the admin listing falls back to
 * printing an email and a numeric id, and the person has no handle to be known
 * by anywhere in the product.
 *
 * Sibling of user-names.ts (#1255), deliberately a SEPARATE endpoint rather
 * than a mode of it: that one fills `given_name`/`family_name` from ORCID and
 * is a precondition of this one, which then derives a handle from those names.
 * Running them as one command would hide which half failed.
 *
 * DRY RUN BY DEFAULT, and the dry run reports the exact usernames `--apply`
 * would assign, collision suffixes included, so an operator reads the plan
 * before executing it.
 *
 * SAFETY (the shared dev/prod users table, AGENTS.md). One external effect:
 * a credential-free GET against ORCID's PUBLIC record API, only for rows whose
 * own name columns are empty. The route sends no mail, to anyone, with or
 * without `apply` (ADR "No admin sweep mails an account"). No GitHub work is
 * dispatched and no DOI is touched. With `apply`, the only writes are the
 * username claim on a row that had none (`users.username`,
 * `users.username_auto_assigned` and `users.updated_at`, through
 * `CLAIM_USERNAME_SQL`), one `username_auto_assigned` audit row per claim, and
 * one `usernames_backfilled` audit row per batch that assigned anything.
 */

import { z } from "zod";
import type { BackfillUsernameOutcome } from "../../../../shared/contract/user.js";
import { auditLogStatement } from "../../db/audit-log";
import { zValidator } from "../../middleware/validator";
import { fetchOrcidName, orcidPubBase } from "../../services/orcid-auth";
import { suggestUsername } from "../../services/username";
import {
  pickUsernameForName,
  recordUsernameAssignment,
  usernameClaimStatement,
} from "../../services/username-assignment";
import type { AdminRouter } from "./shared";

export interface BackfillUsernameResult {
  id: number;
  email: string;
  orcid: string | null;
  outcome: BackfillUsernameOutcome;
  /** The handle assigned, or the one `--apply` would assign. */
  username?: string | null;
  given_name?: string | null;
  family_name?: string | null;
  error?: string;
}

const backfillSchema = z.object({
  /** Write the usernames. Omitted or false = report what WOULD happen. */
  apply: z.boolean().optional().default(false),
  /** Users per batch. Each one can cost an ORCID request, so the batch stays
   *  well inside the Worker's subrequest budget. */
  limit: z.number().int().min(1).max(100).optional().default(25),
});

/** Candidates: live accounts with no username. Whitespace counts as absent,
 *  matching every other "is this column filled" predicate in this codebase. */
const CANDIDATES_SQL = `SELECT id, email, orcid, given_name, family_name
   FROM users
   WHERE deleted_at IS NULL
     AND (username IS NULL OR TRIM(username) = '')
   ORDER BY id
   LIMIT ?`;

/** Same predicate, counted, so the response can say how much is left. */
const REMAINING_SQL = `SELECT COUNT(*) as n
   FROM users
   WHERE deleted_at IS NULL
     AND (username IS NULL OR TRIM(username) = '')`;

export function registerUserUsernameRoutes(admin: AdminRouter): void {
  /**
   * POST /admin/users/backfill-usernames - give username-less accounts one
   *
   * Body: `{ apply?: boolean, limit?: number }`. Idempotent: a row that gains
   * a username stops matching the candidate predicate, so re-running walks
   * forward rather than re-doing work. Sends no mail (see the file header).
   */
  admin.post("/users/backfill-usernames", zValidator("json", backfillSchema), async (c) => {
    const { apply, limit } = c.req.valid("json");
    const db = c.env.DB;
    const adminUser = c.get("user");

    const candidates = await db.prepare(CANDIDATES_SQL).bind(limit).all<{
      id: number;
      email: string;
      orcid: string | null;
      given_name: string | null;
      family_name: string | null;
    }>();

    const pubBase = orcidPubBase(c.env);
    const results: BackfillUsernameResult[] = [];

    /**
     * Usernames this batch has already handed out.
     *
     * Load-bearing for the DRY RUN specifically: two rows with the same
     * suggested handle are in the same batch, nothing is written, so the second
     * row's DB scan cannot see what the first was promised -- and the report
     * would name the same username twice, which is not what `--apply` would
     * then do. An apply run does not need it (the loop is sequential, so the
     * first row's write is already visible to the second row's scan); it is
     * kept there as one behaviour rather than two.
     */
    const reserved = new Set<string>();

    for (const user of candidates.results ?? []) {
      let given = (user.given_name ?? "").trim() || null;
      let family = (user.family_name ?? "").trim() || null;

      // The account's own columns win: #1255's backfill already fills them
      // from ORCID, and re-reading the record for a row that has a name is a
      // request spent to learn what we know. ORCID is consulted only for the
      // gap -- a missing FAMILY name, since that is what a username needs.
      if (!family && user.orcid) {
        try {
          const name = await fetchOrcidName(user.orcid, pubBase);
          given = given ?? name.given;
          family = name.family;
        } catch (err) {
          // Transport or HTTP failure. NOT "this record has no name": the row
          // stays a candidate and the next run retries it.
          results.push({
            id: user.id,
            email: user.email,
            orcid: user.orcid,
            outcome: "lookup_failed",
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
      }

      // The scan-and-pick is `pickUsernameForName`, shared with the sign-in path
      // (#1268, ADR 0045) so both routes suffix collisions the same way. The
      // suggestion is recomputed here only to tell `single_name` from `no_name`,
      // which is a distinction this report makes and that one has no use for.
      const base = suggestUsername(given, family);
      if (!base) {
        // Two different facts, kept apart because they ask different things of
        // the operator: a one-part name needs a human to pick a handle, no
        // name at all needs the person to add one (ORCID or Settings) first. NEITHER is
        // guessed at from the email local part (ADR 0042) -- the production
        // data has 3 single-name rows, and inventing `jsmith` for someone
        // recorded as "Prince" is a handle they never chose.
        results.push({
          id: user.id,
          email: user.email,
          orcid: user.orcid,
          outcome: given || family ? "single_name" : "no_name",
          given_name: given,
          family_name: family,
        });
        continue;
      }

      const pick = await pickUsernameForName(db, given, family, reserved);
      if (pick.status !== "ok") {
        // `no_base` is unreachable here -- the `if (!base)` arm above returned
        // for exactly that -- so this is `exhausted`, and it is reported as
        // `exhausted` rather than as `conflict`. The two used to be one value
        // and they ask opposite things: a conflict is retry-safe by definition
        // (the next run picks the next suffix), while a saturated base gives
        // the same answer every run forever and needs a human to choose a
        // handle, like `single_name`.
        results.push({
          id: user.id,
          email: user.email,
          orcid: user.orcid,
          outcome: "exhausted",
          given_name: given,
          family_name: family,
          error: `No free variant of '${base}' within the suffix limit`,
        });
        continue;
      }
      const username = pick.username;
      reserved.add(username.toLowerCase());

      if (!apply) {
        results.push({
          id: user.id,
          email: user.email,
          orcid: user.orcid,
          outcome: "would_assign",
          username,
          given_name: given,
          family_name: family,
        });
        continue;
      }

      // The claim and its audit row are WRAPPED (#1274). `conflict` below is
      // the claim landing on zero rows -- a normal race with a normal answer --
      // and this is the other thing: the write itself throwing. Unwrapped, it
      // took the whole request with it, answering a bare 500 and discarding the
      // summary of every username the batch had already assigned. One row's
      // storage failure is one row's outcome, like `lookup_failed` above.
      let claimed: Awaited<ReturnType<ReturnType<typeof usernameClaimStatement>["run"]>>;
      try {
        claimed = await usernameClaimStatement(db, user.id, username).run();
      } catch (writeErr) {
        console.error(`[backfill-usernames] claim failed for user id=${user.id}:`, writeErr);
        results.push({
          id: user.id,
          email: user.email,
          orcid: user.orcid,
          outcome: "write_failed",
          username,
          given_name: given,
          family_name: family,
          error: writeErr instanceof Error ? writeErr.message : String(writeErr),
        });
        continue;
      }
      if ((claimed.meta?.changes ?? 0) === 0) {
        results.push({
          id: user.id,
          email: user.email,
          orcid: user.orcid,
          outcome: "conflict",
          username,
          given_name: given,
          family_name: family,
          error: "Row or username changed between the scan and the write",
        });
        continue;
      }

      // The per-row audit row, so the sweep's assignments and the
      // sign-in path's carry the same `username_auto_assigned` action and are
      // told apart by `details.source` rather than by which endpoint ran (the
      // batch summary below is a separate, coarser record).
      //
      // Non-fatal, and NOT a `write_failed`: the username is already claimed,
      // so the row is finished and reporting it as failed would send an
      // operator to re-run something that succeeded. An audit gap is a
      // record-keeping problem; losing the whole batch's summary over one is a
      // bigger one.
      try {
        await recordUsernameAssignment(db, user.id, username, "admin_backfill");
      } catch (auditErr) {
        console.error(
          `AUDIT GAP: username_auto_assigned row not written for user id=${user.id} (the username '${username}' WAS claimed):`,
          auditErr,
        );
      }

      results.push({
        id: user.id,
        email: user.email,
        orcid: user.orcid,
        outcome: "assigned",
        username,
        given_name: given,
        family_name: family,
      });
    }

    const assigned = results.filter((r) => r.outcome === "assigned");

    if (apply && assigned.length > 0) {
      try {
        await auditLogStatement(db, {
          userId: adminUser.id,
          action: "usernames_backfilled",
          resourceType: "user",
          // A batch has no single subject; the ids are in the details.
          resourceId: null,
          details: JSON.stringify({
            assigned: assigned.length,
            user_ids: assigned.map((r) => r.id),
          }),
        }).run();
      } catch (auditErr) {
        // Non-fatal, but loud: the usernames are already written.
        console.error("[backfill-usernames] audit log write failed:", auditErr);
      }
    }

    // Counted AFTER the writes, and deliberately non-fatal, for the reason
    // user-names.ts records: a batch that assigned 25 usernames and then failed
    // to COUNT the rest is a success with an unknown remainder, not a failure.
    let remaining: number | null = null;
    let remainingWarning: string | undefined;
    try {
      const row = await db.prepare(REMAINING_SQL).first<{ n: number }>();
      remaining = row?.n ?? 0;
    } catch (countErr) {
      remainingWarning = `Could not count remaining candidates: ${
        countErr instanceof Error ? countErr.message : String(countErr)
      }`;
      console.error("[backfill-usernames] remaining count failed:", countErr);
    }

    return c.json({
      apply,
      scanned: results.length,
      assigned: assigned.length,
      would_assign: results.filter((r) => r.outcome === "would_assign").length,
      single_name: results.filter((r) => r.outcome === "single_name").length,
      no_name: results.filter((r) => r.outcome === "no_name").length,
      lookup_failed: results.filter((r) => r.outcome === "lookup_failed").length,
      conflict: results.filter((r) => r.outcome === "conflict").length,
      // Counted apart from `conflict` because it is the one outcome in this
      // report that retrying cannot change.
      exhausted: results.filter((r) => r.outcome === "exhausted").length,
      // And apart from BOTH: a conflict is somebody else holding the handle, a
      // write failure is the storage layer refusing ours. Retryable like a
      // conflict, but what it points an operator at is D1.
      write_failed: results.filter((r) => r.outcome === "write_failed").length,
      // What is left after this batch; a dry run's value includes everything it
      // just listed. `null` means the count itself failed -- never confuse that
      // with "nothing left".
      remaining,
      ...(remainingWarning ? { warning: remainingWarning } : {}),
      results,
    });
  });
}
