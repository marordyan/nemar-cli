/**
 * Admin route: backfill missing researcher names from ORCID (#1255, epic #1250).
 *
 * DOIs cite the uploader by real name, and publishing is blocked for an
 * account whose `given_name`/`family_name` are missing. Most existing
 * accounts predate the signup-time ORCID name lookup, so they carry an ORCID
 * but no name -- which this closes without asking anyone to retype something
 * ORCID already publishes.
 *
 * Lives in its own domain file rather than in users.ts: it is one endpoint
 * with one concern, and keeping it separate keeps it out of the way of the
 * account-listing work happening in that file.
 *
 * DRY RUN BY DEFAULT. `apply: true` is the only thing that writes, and the
 * dry run reports exactly the rows the write would touch, so an operator can
 * read the plan before executing it.
 *
 * SAFETY (the shared dev/prod users table, AGENTS.md): the only external call
 * is a credential-free GET against ORCID's PUBLIC record API. Nothing is
 * emailed, no GitHub work is dispatched, no DOI is touched. The only write is
 * to two name columns, and only for rows that have none.
 */

import { z } from "zod";
import type { BackfillNameOutcome } from "../../../../shared/contract/publication.js";
import { auditLogStatement } from "../../db/audit-log";
import { zValidator } from "../../middleware/validator";
import { fetchOrcidName, orcidPubBase } from "../../services/orcid-auth";
import type { AdminRouter } from "./shared";

export interface BackfillUserResult {
  id: number;
  username: string | null;
  email: string;
  orcid: string;
  /** Shared vocabulary; `lookup_failed` never aborts the batch, so one
   *  unreadable record cannot stop the other 600 from being filled. */
  outcome: BackfillNameOutcome;
  given_name?: string | null;
  family_name?: string | null;
  error?: string;
}

const backfillSchema = z.object({
  /** Write the names. Omitted or false = report what WOULD be written. */
  apply: z.boolean().optional().default(false),
  /** Users per batch. Each one costs an ORCID request, so the batch is
   *  bounded well inside the Worker's subrequest budget. */
  limit: z.number().int().min(1).max(100).optional().default(25),
});

/** Candidates: live accounts with an ORCID and no citable name. Whitespace
 *  counts as absent, matching `resolveUploaderIdentity`'s trim. */
const CANDIDATES_SQL = `SELECT id, username, email, orcid
   FROM users
   WHERE deleted_at IS NULL
     AND orcid IS NOT NULL AND TRIM(orcid) != ''
     AND (given_name IS NULL OR TRIM(given_name) = ''
          OR family_name IS NULL OR TRIM(family_name) = '')
   ORDER BY id
   LIMIT ?`;

/** Same predicate, counted, so the response can say how much is left. */
const REMAINING_SQL = `SELECT COUNT(*) as n
   FROM users
   WHERE deleted_at IS NULL
     AND orcid IS NOT NULL AND TRIM(orcid) != ''
     AND (given_name IS NULL OR TRIM(given_name) = ''
          OR family_name IS NULL OR TRIM(family_name) = '')`;

export function registerUserNameRoutes(admin: AdminRouter): void {
  /**
   * POST /admin/users/backfill-names - fill NULL researcher names from ORCID
   *
   * Body: `{ apply?: boolean, limit?: number }`. Idempotent: a filled row
   * stops matching the candidate predicate, so re-running walks forward.
   */
  admin.post("/users/backfill-names", zValidator("json", backfillSchema), async (c) => {
    const { apply, limit } = c.req.valid("json");
    const db = c.env.DB;
    const adminUser = c.get("user");

    const candidates = await db
      .prepare(CANDIDATES_SQL)
      .bind(limit)
      .all<{ id: number; username: string | null; email: string; orcid: string }>();

    const pubBase = orcidPubBase(c.env);
    const results: BackfillUserResult[] = [];

    for (const user of candidates.results ?? []) {
      let given: string | null;
      let family: string | null;
      try {
        const name = await fetchOrcidName(user.orcid, pubBase);
        given = name.given;
        family = name.family;
      } catch (err) {
        // A transport or HTTP failure is NOT "this record has no name": the
        // row stays a candidate and the next run retries it.
        results.push({
          id: user.id,
          username: user.username,
          email: user.email,
          orcid: user.orcid,
          outcome: "lookup_failed",
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (!given || !family) {
        // Half a name is not citable, so it is not written: a row with
        // given_name set and family_name NULL still blocks publishing, and
        // would look filled to the next operator reading the table.
        results.push({
          id: user.id,
          username: user.username,
          email: user.email,
          orcid: user.orcid,
          outcome: "no_public_name",
          given_name: given,
          family_name: family,
        });
        continue;
      }

      if (apply) {
        // The WHERE re-states the candidate predicate so a name written
        // between the SELECT and here (a concurrent ORCID re-link, another
        // operator's run) is never overwritten by this batch's older read.
        //
        // WRAPPED for the same reason the ORCID read above is (#1274): this is
        // per-row work in a batch loop, and an unhandled throw here took the
        // whole request with it -- a bare 500, and the report of every row
        // already filled thrown away with it. One row's storage failure is one
        // row's outcome.
        try {
          await db
            .prepare(
              `UPDATE users
               SET given_name = ?, family_name = ?
             WHERE id = ?
               AND deleted_at IS NULL
               AND (given_name IS NULL OR TRIM(given_name) = ''
                    OR family_name IS NULL OR TRIM(family_name) = '')`,
            )
            .bind(given, family, user.id)
            .run();
        } catch (writeErr) {
          console.error(`[backfill-names] write failed for user id=${user.id}:`, writeErr);
          results.push({
            id: user.id,
            username: user.username,
            email: user.email,
            orcid: user.orcid,
            outcome: "write_failed",
            given_name: given,
            family_name: family,
            error: writeErr instanceof Error ? writeErr.message : String(writeErr),
          });
          continue;
        }
      }

      results.push({
        id: user.id,
        username: user.username,
        email: user.email,
        orcid: user.orcid,
        outcome: apply ? "filled" : "would_fill",
        given_name: given,
        family_name: family,
      });
    }

    const filled = results.filter((r) => r.outcome === "filled").length;

    if (apply && filled > 0) {
      try {
        await auditLogStatement(db, {
          userId: adminUser.id,
          action: "user_names_backfilled",
          resourceType: "user",
          // A batch has no single subject; the ids are in the details.
          resourceId: null,
          details: JSON.stringify({
            filled,
            user_ids: results.filter((r) => r.outcome === "filled").map((r) => r.id),
          }),
        }).run();
      } catch (auditErr) {
        // Non-fatal, but loud: the names are already written.
        console.error("[backfill-names] audit log write failed:", auditErr);
      }
    }

    // Counted AFTER the writes, and deliberately non-fatal: an --apply batch
    // that filled 25 names and then failed to COUNT the rest is a success
    // with an unknown remainder, not a failure. Throwing here would report
    // the whole batch as failed and invite a re-run of work already done.
    let remaining: number | null = null;
    let remainingWarning: string | undefined;
    try {
      const row = await db.prepare(REMAINING_SQL).first<{ n: number }>();
      remaining = row?.n ?? 0;
    } catch (countErr) {
      remainingWarning = `Could not count remaining candidates: ${
        countErr instanceof Error ? countErr.message : String(countErr)
      }`;
      console.error("[backfill-names] remaining count failed:", countErr);
    }

    return c.json({
      apply,
      scanned: results.length,
      filled,
      would_fill: results.filter((r) => r.outcome === "would_fill").length,
      no_public_name: results.filter((r) => r.outcome === "no_public_name").length,
      lookup_failed: results.filter((r) => r.outcome === "lookup_failed").length,
      // Counted apart from `lookup_failed`: both are retryable, but one is
      // ORCID being unreachable and the other is our own write failing, and an
      // operator seeing a run of these needs to look at D1, not at orcid.org.
      write_failed: results.filter((r) => r.outcome === "write_failed").length,
      // What is left to do after this batch; a dry run's value includes
      // everything it just listed. `null` means the count itself failed --
      // never confuse that with "nothing left".
      remaining,
      ...(remainingWarning ? { warning: remainingWarning } : {}),
      results,
    });
  });
}
