/**
 * The files a private dataset left at `<id>/` when it moved to `prepublish/<id>/` (ADR 0194, #3323), and the one
 * function that deletes them. NOTHING ELSE IN THE WORKER DELETES THERE FILE BY FILE, and this never deletes
 * anything of a dataset that was ever published.
 *
 * It takes a dataset id and a group of listed files, and asks everything itself, anew for each group but for
 * GitHub, which a call asks once, before its first delete:
 *
 *  - of the dataset: its row says `prepublish`; the record of its move is open and not being taken back; it is
 *    private and was never published; the sessions and signed URLs from before are over; and origin's git-annex
 *    branch sends its clones to `prepublish/<id>/`;
 *  - of each file: the one under `prepublish/` is there and has the same size and the same bytes, or was written
 *    over those bytes, which the record of the move names (`dataset_migration_copies`); and the old one carries no
 *    lock. No date answers for a file. `judgeStaged` of `staged-copy.ts` asks, as for a promotion's cleanup.
 *    A dataset's archive zip needs no counterpart, because it is built again and not copied.
 *
 * A plain delete, of the object that was listed: its version stays in the bucket's history. Messages carry no key.
 */

import {
  type StorageRoot,
  annexMarkerKey,
  assertUnderOldRoot,
  migrationRoots,
  parseStorageLocation,
} from "../../../shared/storage-location.js";
import { type AnnexedDataset, checkRecordedPlace } from "./annex-repoint.js";
import { EVER_PUBLISHED_SQL, SESSION_WAIT, copiesOf } from "./migration-record.js";
import { type OldCopy, hasDataFiles } from "./promotion-copy.js";
import {
  type ListedObject,
  type S3Io,
  headObject,
  hideObject,
  readSmallObject,
} from "./s3-object-copy.js";
import { type ForEachFile, type KeptBecause, judgeStaged } from "./staged-copy.js";

/** Why an old file stays. `locked`: it carries a lock itself, which only published data does. */
export type OldKeptBecause = KeptBecause | "locked";

/** What became of an old file: `deleted`, a reason when it stays, and `gone` when it is not the listed one now. */
export type OldVerdict = OldKeptBecause | "deleted" | "gone";

/** The conditions of the dataset do not hold. `moved-back`: its git-annex branch names the old place again. */
export class OldFilesStay extends Error {
  constructor(
    readonly how: "refused" | "moved-back",
    why: string,
  ) {
    super(why);
    this.name = "OldFilesStay";
  }
}

interface Standing {
  storage_location: string;
  visibility: string;
  ever_published: number;
  github_repo: string | null;
  migrated_at: string | null;
  sessions_over: number | null;
  entry_dropped_at: string | null;
  rollback_at: string | null;
  rolled_back_at: string | null;
}

const STANDING_SQL = `SELECT d.storage_location, d.visibility, ${EVER_PUBLISHED_SQL} AS ever_published,
    d.github_repo, m.migrated_at, datetime(m.migrated_at, '${SESSION_WAIT}') <= datetime('now') AS sessions_over,
    m.entry_dropped_at, m.rollback_at, m.rolled_back_at
  FROM datasets d JOIN dataset_migrations m ON m.dataset_id = d.dataset_id WHERE d.dataset_id = ?`;

function whyTheyStay(standing: Standing | null): string | null {
  if (standing === null) return "it has no record of a move";
  const location = parseStorageLocation(standing.storage_location);
  if (location !== "prepublish") {
    return `its row says that it is stored at "${location}", so the files there may be the dataset itself`;
  }
  if (standing.visibility !== "private" || standing.ever_published) return "it was published";
  if (standing.rolled_back_at !== null || standing.rollback_at !== null) {
    return "its move is being taken back";
  }
  if (standing.entry_dropped_at !== null) return "its move is recorded as over";
  if (standing.migrated_at === null) return "its files are not recorded as moved";
  if (standing.sessions_over !== 1) return "sessions from before the move may still read them";
  return null;
}

const fileOf = (root: StorageRoot, { key, etag }: ListedObject): OldCopy => ({
  name: key.slice(root.length),
  etag,
});

/** The dataset as origin's git-annex branch has to know it, by the marker at `root`, where its files are now. */
export async function annexedAt(io: S3Io, root: StorageRoot): Promise<AnnexedDataset> {
  return {
    uuid: (await readSmallObject(io, annexMarkerKey(root)))?.trim() ?? null,
    hasObjects: await hasDataFiles(io, root),
  };
}

/** What one call deletes with, group after group. A call makes its own and does not keep it. */
export interface OldFilesCall {
  readonly db: D1Database;
  readonly io: S3Io;
  readonly pat: string;
  /**
   * The place that origin's git-annex branch was seen to name in this call, set by {@link deleteOldFiles}. GitHub
   * allows an App some thousand requests an hour for all datasets together, and asked for every 50 files a dozen
   * large ones used that up in minutes. A call begins no group after about twenty seconds.
   */
  recorded?: StorageRoot;
}

/**
 * Delete those of a group of old files, in key order, that the files under `prepublish/` answer for; `after` is the
 * old key before the first. Throws an {@link OldFilesStay} before any delete unless the dataset's own conditions
 * hold, and for any request that fails.
 */
export async function deleteOldFiles(
  call: OldFilesCall,
  datasetId: string,
  group: readonly ListedObject[],
  after: string | null,
  forEachFile: ForEachFile,
): Promise<OldVerdict[]> {
  const { db, io, pat } = call;
  const { source, destination } = migrationRoots(datasetId);
  const standing = await db.prepare(STANDING_SQL).bind(datasetId).first<Standing>();
  const why = whyTheyStay(standing);
  if (why !== null || standing === null) throw new OldFilesStay("refused", `${why}`);
  const repo = standing.github_repo?.split("/")[1];
  if (!repo) throw new OldFilesStay("refused", "its row names no repository");
  if (call.recorded !== destination) {
    const dataset = await annexedAt(io, destination);
    if ((await checkRecordedPlace(repo, pat, dataset, destination)) === "elsewhere") {
      throw new OldFilesStay("moved-back", "its git-annex branch names the old place again");
    }
    call.recorded = destination;
  }

  // The end of the move, in milliseconds. D1 records whole seconds.
  const movedAt = Date.parse(`${(standing.migrated_at as string).replace(" ", "T")}Z`);
  if (Number.isNaN(movedAt)) throw new Error("the end of the move could not be read");
  const roots = { source, destination };
  const copies = copiesOf(db, datasetId);
  const verdicts = await judgeStaged(
    io,
    roots,
    movedAt,
    group,
    after,
    forEachFile,
    // Nothing under `prepublish/` is ever locked.
    { locked: false, knownBytes: (file) => copies.knows(fileOf(source, file)) },
  );
  const answered = new Set(group.filter((_, i) => verdicts[i] === null));
  const went = await forEachFile(group, async (file): Promise<OldVerdict | null> => {
    if (!answered.has(file)) return null;
    assertUnderOldRoot(source, file.key);
    const now = await headObject(io, file.key);
    if (now?.etag !== file.etag) return "gone";
    if (now.lockMode !== null) return "locked";
    return (await hideObject(io, file.key, file.etag)) ? "deleted" : "gone";
  });
  return group.map((_, i) => went[i] ?? (verdicts[i] as OldKeptBecause | "gone"));
}
