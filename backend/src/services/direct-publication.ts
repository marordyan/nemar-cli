/**
 * A publication without an approval: an administrator's direct publish, or a withdrawn dataset put back (#3323).
 * Such a call changes GitHub and the bucket policy for some seconds before a row says that the dataset is public,
 * so it says in `direct_publications` that it is under way. `beginMove` asks for that in the statement that
 * begins a move to `prepublish/`, and {@link claimDirectPublication} asks for a move in the statement that claims.
 *
 * A claim that ran out, because its call took too long or was cut off, does not keep a move away any more. The
 * call's last write has `MAY_TURN_PUBLIC_SQL` among its conditions for that, and takes everything back.
 */

import { MAY_TURN_PUBLIC_SQL } from "./public-root-entry.js";

/** How long a claim counts. Such a call takes seconds; its last write does not depend on this. */
const CLAIM = "+15 minutes";

/** Over `datasets d`: a direct publication of it is under way. */
export const DIRECT_PUBLICATION_SQL = `EXISTS (
  SELECT 1 FROM direct_publications dp
   WHERE dp.dataset_id = d.dataset_id AND dp.until > datetime('now'))`;

/** What a call answers when its dataset's files are being moved, or its row is gone. */
export const NOT_TURNED_PUBLIC =
  "its row was not changed: the dataset is gone, or its files began to be moved meanwhile";

/** Say that a direct publication of the dataset is under way. Null when its files are not at rest at `<id>/`. */
export async function claimDirectPublication(
  db: D1Database,
  datasetId: string,
): Promise<string | null> {
  const claim = crypto.randomUUID();
  const [, claimed] = await db.batch([
    db.prepare("DELETE FROM direct_publications WHERE until <= datetime('now')"),
    db
      .prepare(
        `INSERT INTO direct_publications (claim, dataset_id, until)
         SELECT ?, d.dataset_id, datetime('now', '${CLAIM}') FROM datasets d
          WHERE d.dataset_id = ? AND ${MAY_TURN_PUBLIC_SQL}`,
      )
      .bind(claim, datasetId),
  ]);
  return (claimed?.meta.changes ?? 0) > 0 ? claim : null;
}

/** The publication is over, however it ended. Never throws: the claim runs out by itself. */
export async function releaseDirectPublication(db: D1Database, claim: string): Promise<void> {
  try {
    await db.prepare("DELETE FROM direct_publications WHERE claim = ?").bind(claim).run();
  } catch (err) {
    console.error("[direct-publication] could not release a claim; it runs out by itself:", err);
  }
}
