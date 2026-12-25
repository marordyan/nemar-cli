/**
 * The daily job that deletes the staged copy of a promoted dataset, 14 days after its promotion (ADR 0194,
 * #3323). `staged-copy.ts` says what has to hold and holds the one delete; this decides whose turn it is,
 * keeps the record, and tells the administrators.
 *
 * It deletes one file at a time, never a prefix: each file only once its public counterpart answers for it,
 * and only if it is still the one that was listed. What it deletes is a current version by a plain delete, so
 * the bytes stay in the bucket's history until the lifecycle rule on `prepublish/` expires them. Everything
 * else (another root, a version, the policy) is out of its reach by its code, and most of it by the Worker's
 * permissions.
 *
 * THE SWITCH. `PREPUBLISH_CLEANUP_ENABLED` is the owner's. Unless it is exactly "1" the job makes the same
 * checks and writes nothing outside its own record, where `cleanup_counted` says what it would have deleted.
 *
 * THE END is `source_deleted_at`: a listing of the staged root that was answered and names nothing, while
 * origin's git-annex branch names the public root.
 *
 * Log lines carry no key. The files that stay are named in `cleanup_kept` and in the administrators' mail.
 */

import { type StagedRoot, promotionRoots } from "../../../shared/storage-location.js";
import type { Bindings } from "../types/bindings.js";
import { recordPlace } from "./annex-repoint.js";
import { getDatasetsToken } from "./github-auth.js";
import { BoundedRun, type CopyLimits, type KeptFiles, keep } from "./promotion-copy.js";
import { type KeptRecord, reportKept } from "./promotion.js";
import { isExactProduction } from "./repull-switches.js";
import { type ListedObject, listObjectsAfter } from "./s3-object-copy.js";
import { s3OptionsFromEnv } from "./s3.js";
import {
  FILES_AT_ONCE,
  GRACE_PERIOD,
  type KeptBecause,
  type PromotedRoots,
  StagedFileError,
  type Standing,
  type Verdict,
  atMostAtOnce,
  deleteStagedFile,
  finishedAtMs,
  judgeStaged,
  promotedDataset,
  recordedPlace,
  standingSql,
  whyNotDeletable,
} from "./staged-copy.js";
import { notifyStoragePolicyAlert } from "./storage-policy-alert.js";

/** Stable log tag of everything this module logs. */
const TAG = "[staged-cleanup]";

/** Datasets taken up in one run. */
const CLEANUP_ROWS = 10;

/** What a run may do in all, as the look for late files does: the daily tick is shared. */
export const CLEANUP_LIMITS: Pick<CopyLimits, "callMs" | "requests" | "inFlight"> = {
  callMs: 120_000,
  requests: 1000,
  inFlight: 6,
};

/** Whether the job deletes. Only for exactly "1". */
export function stagedCleanupEnabled(env: Pick<Bindings, "PREPUBLISH_CLEANUP_ENABLED">): boolean {
  return env.PREPUBLISH_CLEANUP_ENABLED === "1";
}

export interface StagedCleanupResult {
  skipped: boolean;
  /** Whether the switch was on. When it was off, `files` and `bytes` are what would have been deleted. */
  deleting: boolean;
  files: number;
  bytes: number;
  /** Datasets of whose staged copy nothing is left, recorded in this run. */
  ended: number;
  /** Datasets gone through to the end with the switch off. */
  counted: number;
  unfinished: number;
  /** Datasets with a staged file that a person has to settle. */
  kept: number;
  /** Datasets whose git-annex branch named the staged place again; left for the next run. */
  movedBack: number;
  failed: number;
}

/** What `cleanup_progress` holds: how far a pass over the staged copy got, and what it has found. */
interface Progress {
  /** A pass that only counted must not be continued by one that deletes: it has deleted nothing. */
  deleting: boolean;
  after: string | null;
  files: number;
  bytes: number;
  kept: KeptFiles<KeptBecause>;
}

/** The dataset's own conditions stopped holding. `moved-back`: the branch names the staged place. */
class NotDeletable extends Error {
  constructor(
    readonly how: "moved-back" | "refused",
    why: string,
  ) {
    super(why);
    this.name = "NotDeletable";
  }
}

/** One dataset's turn: what it is about, and how much of the run is left for it. */
interface Turn {
  env: Bindings;
  datasetId: string;
  pat: string;
  roots: PromotedRoots;
  run: BoundedRun;
  inFlight: number;
  deleting: boolean;
}

/**
 * The daily run. It refuses outside exact production, and rejects when a dataset could not be gone through,
 * after the others were.
 *
 * At most {@link CLEANUP_LIMITS} in all, a little over when a last group of {@link FILES_AT_ONCE} files is
 * begun near the end: two or three requests to S3 a data file, one to three any other. For D1 one select, four
 * statements for each of {@link CLEANUP_ROWS} datasets and one for each group of files deleted, so about 60;
 * for GitHub two requests each time the conditions are read, about 80. A dataset of many thousand files takes
 * many days: that costs its storage, and nothing else.
 */
export async function runStagedCleanup(env: Bindings): Promise<StagedCleanupResult> {
  if (!isExactProduction(env)) return { ...nothingYet(stagedCleanupEnabled(env)), skipped: true };
  const result = await cleanStagedCopies(env);
  if (result.failed > 0)
    throw new Error(`${result.failed} staged copies could not be gone through`);
  return result;
}

const nothingYet = (deleting: boolean): StagedCleanupResult => ({
  skipped: false,
  deleting,
  files: 0,
  bytes: 0,
  ended: 0,
  counted: 0,
  unfinished: 0,
  kept: 0,
  movedBack: 0,
  failed: 0,
});

/** {@link runStagedCleanup} without its fence. */
export async function cleanStagedCopies(
  env: Bindings,
  limits = CLEANUP_LIMITS,
): Promise<StagedCleanupResult> {
  const deleting = stagedCleanupEnabled(env);
  const result = nothingYet(deleting);
  const { results } = await env.DB.prepare(
    `SELECT p.dataset_id, p.cleanup_progress, p.cleanup_kept
       FROM dataset_promotions p JOIN datasets d ON d.dataset_id = p.dataset_id
      WHERE d.storage_location = 'public' AND p.source_deleted_at IS NULL
        AND p.finished_at <= datetime('now', '${GRACE_PERIOD}')
        AND p.late_checked_at IS NOT NULL AND p.late_kept IS NULL
      ORDER BY p.cleanup_tried_at IS NOT NULL, p.cleanup_tried_at, p.finished_at LIMIT ?`,
  )
    .bind(CLEANUP_ROWS)
    .all<{ dataset_id: string; cleanup_progress: string | null; cleanup_kept: string | null }>();
  if (results.length === 0) return result;

  const pat = await getDatasetsToken(env);
  const until = Date.now() + limits.callMs;
  let requests = limits.requests;
  for (const row of results) {
    const callMs = until - Date.now();
    if (callMs <= 0 || requests <= 0) break;
    const run = new BoundedRun(s3OptionsFromEnv(env), { callMs, requests });
    const datasetId = row.dataset_id;
    try {
      // Before the work: one that cannot be finished must not take the turn of the others every day.
      await env.DB.prepare(
        "UPDATE dataset_promotions SET cleanup_tried_at = datetime('now') WHERE dataset_id = ?",
      )
        .bind(datasetId)
        .run();
      const roots = promotionRoots(datasetId);
      const turn = { env, datasetId, pat, roots, run, inFlight: limits.inFlight, deleting };
      await goThrough(turn, row, result);
    } catch (err) {
      if (err instanceof NotDeletable && err.how === "moved-back") {
        result.movedBack += 1;
        console.warn(`${TAG} ${datasetId}: ${err.message}`);
      } else {
        result.failed += 1;
        const reason = err instanceof Error ? err.message : String(err);
        console.error(`${TAG} ${datasetId} failed: ${reason}`);
        if (deleting) {
          await notifyStoragePolicyAlert(env, {
            condition: "staged_copy_failed",
            datasetId,
            reason: err instanceof StagedFileError ? `${reason} (${err.key})` : reason,
          });
        }
      }
    }
    requests -= run.requests;
  }
  return result;
}

/**
 * Read the dataset's own conditions as they are now, and throw a {@link NotDeletable} unless all of them
 * hold. When origin's branch names the staged place, the public one is recorded again and the administrators
 * are told; the dataset waits for the next run all the same.
 */
async function assertDeletable(turn: Turn): Promise<Standing> {
  const { env, datasetId, pat, roots, run } = turn;
  const standing = await env.DB.prepare(standingSql("?")).bind(datasetId).first<Standing>();
  const why = whyNotDeletable(standing);
  if (why !== null || standing === null) {
    throw new NotDeletable("refused", `nothing more was deleted: ${why}`);
  }
  const repo = standing.github_repo?.split("/")[1];
  if (!repo) throw new Error("its row names no repository, so its git-annex branch cannot be read");
  const dataset = await promotedDataset(run.io, roots);
  if ((await recordedPlace(repo, pat, dataset, roots)) === "staged") {
    if (turn.deleting) {
      await recordPlace(repo, pat, dataset, roots.destination);
      await notifyStoragePolicyAlert(env, { condition: "staged_copy_moved_back", datasetId });
    }
    throw new NotDeletable(
      "moved-back",
      `its git-annex branch named the staged place${turn.deleting ? "; the public one is recorded again" : ""}`,
    );
  }
  return standing;
}

/** Go on through one dataset's staged copy until all of it is seen or the run is spent. */
async function goThrough(
  turn: Turn,
  recorded: { cleanup_progress: string | null; cleanup_kept: string | null },
  result: StagedCleanupResult,
): Promise<void> {
  const { env, datasetId, deleting, roots, run } = turn;
  const finishedAt = finishedAtMs(await assertDeletable(turn));

  const before = recorded.cleanup_progress
    ? (JSON.parse(recorded.cleanup_progress) as Progress)
    : null;
  const at: Progress =
    before?.deleting === deleting
      ? before
      : { deleting, after: null, files: 0, bytes: 0, kept: { count: 0, files: [] } };

  let done = false;
  while (!done && !run.spent) {
    const page = await listObjectsAfter(run.io, roots.source, at.after);
    let next = 0;
    while (next < page.objects.length && !run.spent) {
      run.moved = true;
      const group = page.objects.slice(next, next + FILES_AT_ONCE);
      const verdicts = await judgeStaged(
        run.io,
        roots,
        finishedAt,
        group,
        at.after,
        atMostAtOnce(turn.inFlight),
      );
      const answered: ListedObject[] = [];
      group.forEach((file, i) => {
        const verdict = verdicts[i] as Verdict;
        if (verdict === null) answered.push(file);
        else if (verdict !== "gone") keep(at.kept, file, verdict);
      });
      const gone = deleting ? await deleteAnswered(turn, answered) : answered;
      const bytes = gone.reduce((sum, file) => sum + file.size, 0);
      at.files += gone.length;
      at.bytes += bytes;
      result.files += gone.length;
      result.bytes += bytes;
      next += group.length;
      at.after = (group.at(-1) as ListedObject).key;
    }
    done = !page.more && next >= page.objects.length;
  }

  if (!done) {
    result.unfinished += 1;
    await saveTurn(env.DB, datasetId, { progress: at, kept: recorded.cleanup_kept });
    return;
  }
  if (await nothingStaged(turn, roots.source)) {
    // Once more, and last: the end is recorded only while clones are sent to the public root.
    await assertDeletable(turn);
    await env.DB.prepare(
      `UPDATE dataset_promotions
          SET source_deleted_at = datetime('now'), cleanup_progress = NULL, cleanup_kept = NULL
        WHERE dataset_id = ? AND source_deleted_at IS NULL`,
    )
      .bind(datasetId)
      .run();
    result.ended += 1;
    console.log(`${TAG} ${datasetId}: nothing is left of its staged copy`);
    return;
  }
  if (!deleting) {
    result.counted += 1;
    if (at.kept.count > 0) result.kept += 1;
    console.log(
      `${TAG} ${datasetId}: the switch is off; ${at.files} files (${at.bytes} bytes) would be deleted, ${at.kept.count} kept`,
    );
    await saveTurn(env.DB, datasetId, { progress: null, kept: recorded.cleanup_kept, counted: at });
    return;
  }
  if (at.kept.count === 0) {
    // Written, or written again, since it was listed, or gone: the next run begins at the start.
    result.unfinished += 1;
    await saveTurn(env.DB, datasetId, { progress: null, kept: null });
    return;
  }
  result.kept += 1;
  const { count, files } = at.kept;
  console.warn(`${TAG} ${datasetId}: ${count} staged file(s) stay, not answered for`);
  const kept: KeptRecord<KeptBecause> = await reportKept(env, at.kept, recorded.cleanup_kept, {
    condition: "staged_copy_kept",
    datasetId,
    count,
    files,
  });
  await saveTurn(env.DB, datasetId, { progress: null, kept: JSON.stringify(kept) });
}

/**
 * Delete files whose counterparts were just checked, once the dataset's own conditions are found to hold
 * still. The ones that went; a file that was written again since it was listed is not among them.
 */
async function deleteAnswered(turn: Turn, files: ListedObject[]): Promise<ListedObject[]> {
  if (files.length === 0) return [];
  await assertDeletable(turn);
  const went = await atMostAtOnce(turn.inFlight)(files, (file) =>
    deleteStagedFile(turn.run.io, turn.roots.source, file),
  );
  return files.filter((_, i) => went[i]);
}

/** Whether S3 answers that nothing is stored under the root. An error throws. */
async function nothingStaged({ run }: Turn, root: StagedRoot): Promise<boolean> {
  return (await listObjectsAfter(run.io, root, null, 1)).objects.length === 0;
}

/** Record where a turn ended. `counted` is a whole pass with the switch off. */
async function saveTurn(
  db: D1Database,
  datasetId: string,
  {
    progress,
    kept,
    counted,
  }: { progress: Progress | null; kept: string | null; counted?: Progress },
): Promise<void> {
  const count = counted && {
    files: counted.files,
    bytes: counted.bytes,
    kept: counted.kept,
  };
  await db
    .prepare(
      `UPDATE dataset_promotions
          SET cleanup_progress = ?1, cleanup_kept = ?2, cleanup_counted = COALESCE(?3, cleanup_counted)
        WHERE dataset_id = ?4`,
    )
    .bind(
      progress === null ? null : JSON.stringify(progress),
      kept,
      count === undefined ? null : JSON.stringify(count),
      datasetId,
    )
    .run();
}
