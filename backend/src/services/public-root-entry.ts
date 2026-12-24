/**
 * Which datasets need their own entry `<id>/*` in the bucket policy, in SQL (ADR 0194, #3323). The bucket is
 * public by default, so a private file at `<id>/` without that entry can be read by anyone.
 *
 * THE LOCATION ALONE DOES NOT ANSWER IT. A private dataset that moves to `prepublish/` has its row say
 * `prepublish` while its old files are still at `<id>/`, for hours at the least. So does one whose old place
 * was found to hold a file again. The record of the move answers for both: until `entry_dropped_at` is set,
 * the entry stays. Every query that derives the private datasets of the public root is built from here;
 * `backend/test/public-root-entry.test.ts` finds one that is not.
 *
 * Pure SQL, over `datasets d`. No fragment binds a parameter.
 */

/** Whether the dataset has a move that is not over: `<id>/` is not known to be done with. */
export const MIGRATION_OPEN_SQL = `EXISTS (
  SELECT 1 FROM dataset_migrations m
   WHERE m.dataset_id = d.dataset_id AND m.entry_dropped_at IS NULL AND m.rolled_back_at IS NULL)`;

/** Whether a private dataset has, or can still have, files at `<id>/`, so that it needs its own entry. */
export const NEEDS_OWN_ENTRY_SQL = `(d.visibility = 'private'
  AND (d.storage_location IN ('public', 'migrating', 'returning') OR ${MIGRATION_OPEN_SQL}))`;

/**
 * Whether the entry must not be taken out now, whoever asks: the files are being copied, or `<id>/` has not
 * been shown to be empty. A dataset whose old place is empty and whose entry was only left there, because
 * dropping it alone would grow the policy, is not among them: its publication takes the entry out.
 */
export const ENTRY_MUST_STAY_SQL = `(d.storage_location IN ('migrating', 'returning') OR EXISTS (
  SELECT 1 FROM dataset_migrations m
   WHERE m.dataset_id = d.dataset_id AND m.entry_dropped_at IS NULL AND m.rolled_back_at IS NULL
     AND m.emptied_at IS NULL))`;

/**
 * Whether the row may be made public where it is: its files are at the public root, and no move of them is under
 * way. Part of the statement that changes the row, because a move can begin after anything that was read before.
 */
export const MAY_TURN_PUBLIC_SQL = `(d.storage_location = 'public' AND NOT ${ENTRY_MUST_STAY_SQL})`;

/**
 * Whether the approval of a publication may have taken the entry out before the row says `public`: it is running, or
 * it did so and has not finished. A request that is `published` is over, also when the dataset was taken back
 * since. A publication without an approval is `DIRECT_PUBLICATION_SQL` (`direct-publication.ts`).
 */
export const APPROVAL_TAKES_ENTRY_SQL = `EXISTS (
  SELECT 1 FROM publication_requests pr
   WHERE pr.dataset_id = d.dataset_id AND pr.status <> 'published'
     AND (pr.status = 'approving' OR pr.steps_completed LIKE '%"s3_public_read"%'
          OR pr.steps_completed LIKE '%"s3_promote"%'))`;

/**
 * Whether an unfinished approval has reached the steps that take the entry out. Narrower than
 * {@link APPROVAL_TAKES_ENTRY_SQL}: an approval that only checked something, or stopped at a check, did not take
 * it out, and is no reason for a missing entry. A step is in `current_step` before it changes anything.
 */
export const APPROVAL_REACHED_ENTRY_SQL = `EXISTS (
  SELECT 1 FROM publication_requests pr
   WHERE pr.dataset_id = d.dataset_id AND pr.status <> 'published'
     AND (pr.current_step IN ('s3_promote', 's3_public_read')
          OR pr.steps_completed LIKE '%"s3_public_read"%'
          OR pr.steps_completed LIKE '%"s3_promote"%'))`;

/** A call that is working on the dataset's move at this moment. */
export const MIGRATION_LEASED_SQL = `EXISTS (
  SELECT 1 FROM dataset_migrations m
   WHERE m.dataset_id = d.dataset_id AND m.lease_until > datetime('now'))`;

/** Of `ids`, those whose entry must not be taken out now ({@link ENTRY_MUST_STAY_SQL}). */
export async function entriesThatMustStay(
  db: D1Database,
  ids: readonly string[],
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT d.dataset_id FROM datasets d
        WHERE d.dataset_id IN (SELECT value FROM json_each(?)) AND ${ENTRY_MUST_STAY_SQL}
        ORDER BY d.dataset_id`,
    )
    .bind(JSON.stringify(ids))
    .all<{ dataset_id: string }>();
  return results.map((row) => row.dataset_id);
}

/** Refused before the policy was written: private files may still be at `<id>/`. */
export class EntryMustStayError extends Error {
  constructor(readonly datasetIds: readonly string[]) {
    super(
      `the bucket-policy entry of ${datasetIds.join(", ")} stays: its files are being moved to or from prepublish/, and its public place is not known to be empty`,
    );
    this.name = "EntryMustStayError";
  }
}
