/**
 * The bucket-policy entry `<id>/*` of a private dataset that moves to `prepublish/` (ADR 0194, #3323): kept while
 * anything private can be at `<id>/`, dropped last of all, and put back when something turns up there after all.
 *
 * THE RECORD GOES FIRST when the entry has to be there, and LAST when it goes. `dataset_migrations` says that the
 * entry is needed before it is written, and says that it is not only after the policy was read back without it.
 * So a call that is cut off in between leaves a record that asks for too much and never for too little, and
 * every rewrite of the policy goes by that record (`public-root-entry.ts`).
 *
 * WHAT CAN STILL ARRIVE at `<id>/`: every session and signed URL is over two hours after the row changed, and a
 * job outside the Worker with credentials of its own asks for the place when it starts and lives for six hours at
 * most, so the entry waits for seven. A person with keys to the bucket can write there at any time.
 * {@link lookAtMovedDatasets} looks at every moved dataset once a day, puts the entry back and tells the
 * administrators.
 */

import {
  PREPUBLISH_SEGMENT,
  accessProbeKey,
  migrationRoots,
  publicStorageRoot,
} from "../../../shared/storage-location.js";
import type { Bindings } from "../types/bindings.js";
import { checkRecordedPlace } from "./annex-repoint.js";
import {
  MAX_BUCKET_POLICY_BYTES,
  isDatasetPrivate,
  planVisibilityTransition,
} from "./bucket-policy.js";
import { getDatasetsToken } from "./github-auth.js";
import {
  type Actor,
  NOT_STOPPED_SQL,
  leaseMove,
  phaseOf,
  readMove,
  releaseMove,
  step,
} from "./migration-record.js";
import { annexedAt } from "./old-files.js";
import { assertPublicRootPrivate } from "./prepublish.js";
import {
  ENTRY_MUST_STAY_SQL,
  EntryMustStayError,
  NEEDS_OWN_ENTRY_SQL,
  entriesThatMustStay,
} from "./public-root-entry.js";
import { isExactProduction } from "./repull-switches.js";
import {
  type S3Io,
  headObject,
  hideObject,
  listObjectsAfter,
  listTopFolders,
} from "./s3-object-copy.js";
import {
  BucketPolicyFullError,
  NoBucketPolicyError,
  dropMovedEntries,
  getBucketPolicy,
  listDerivativeCarveOutCandidates,
  markDatasetPrivate,
  s3OptionsFromEnv,
} from "./s3.js";
import {
  notifyIfPolicyNearCap,
  notifyStoragePolicyAlert,
  policyWriteContext,
} from "./storage-policy-alert.js";

/** Stable log tag of everything about these moves. */
export const TAG = "[storage-migration]";

/** Whether S3 answers that something is stored under the dataset's public root. An error throws. */
export async function isOldPlaceOccupied(io: S3Io, datasetId: string): Promise<boolean> {
  const listed = await listObjectsAfter(io, migrationRoots(datasetId).source, null, 1);
  return listed.objects.length > 0;
}

/** Write the dataset's own entry, if it is not there, and read it back. */
export async function writeEntry(env: Bindings, datasetId: string): Promise<void> {
  const written = await markDatasetPrivate(
    s3OptionsFromEnv(env),
    datasetId,
    policyWriteContext(env),
  );
  await notifyIfPolicyNearCap(env, written);
}

/** Write the entry again, and tell the administrators why, whether or not it could be written. */
async function putEntryBack(env: Bindings, datasetId: string, reason: string): Promise<void> {
  let restored = false;
  try {
    await writeEntry(env, datasetId);
    restored = true;
  } finally {
    console.error(
      `${TAG} ${datasetId}: ${reason}; its policy entry ${restored ? "was" : "COULD NOT BE"} put back`,
    );
    await notifyStoragePolicyAlert(env, {
      condition: "old_storage_open",
      datasetId,
      reason,
      restored,
    });
  }
}

/**
 * Make sure that the live policy keeps `<id>/` private, before anything else is done with the dataset. True when
 * the entry was missing and is there again now.
 */
export async function holdEntry(
  env: Bindings,
  datasetId: string,
  reason = "the bucket policy had lost the entry of its public place",
): Promise<boolean> {
  const options = s3OptionsFromEnv(env);
  const policy = await getBucketPolicy(options);
  if (policy === null) throw new NoBucketPolicyError(options.bucket);
  if (isDatasetPrivate(policy, options.bucket, datasetId)) return false;
  await putEntryBack(env, datasetId, reason);
  return true;
}

/** Throw a {@link BucketPolicyFullError} when the policy has no room for the dataset's entry. Reads only. */
export async function assertRoomForEntry(env: Bindings, datasetId: string): Promise<void> {
  const options = s3OptionsFromEnv(env);
  const policy = await getBucketPolicy(options);
  if (policy === null) throw new NoBucketPolicyError(options.bucket);
  const derivativeIds = await listDerivativeCarveOutCandidates(env.DB);
  const plan = planVisibilityTransition(policy, options.bucket, datasetId, true, derivativeIds);
  if (!plan.noWriteNeeded && plan.bytes > MAX_BUCKET_POLICY_BYTES) {
    throw new BucketPolicyFullError(
      `Bucket policy full: the entry of ${datasetId} would make it ${plan.bytes} of ${MAX_BUCKET_POLICY_BYTES} bytes; free space in the bucket policy first (ADR 0145)`,
      plan.bytes,
    );
  }
}

/**
 * Prove that `<id>/` is private before private files are copied back there: its entry is in the policy, and a
 * stranger is refused an object that exists. That object is made for it and taken away again.
 */
export async function proveOldPlacePrivate(
  env: Bindings,
  io: S3Io,
  datasetId: string,
): Promise<void> {
  const root = publicStorageRoot(datasetId);
  try {
    await assertPublicRootPrivate(s3OptionsFromEnv(env), root);
  } finally {
    const probe = await headObject(io, accessProbeKey(root));
    if (probe !== null) await hideObject(io, accessProbeKey(root), probe.etag);
  }
}

/** What the administrators are told of an entry that had gone when a file was found. */
const ARRIVED = "a file was stored at its public place after its move";

/**
 * When something is stored at `<id>/` of a dataset that is at `prepublish`: open its move again, put the entry
 * back if it had gone, and tell the administrators. The next `--apply` copies what arrived and goes on from there.
 * False only when nothing is there, or when the dataset is not at `prepublish` any more: it is being published,
 * and the files are its own.
 *
 * The entry is looked at also when the move was open already. Another call may have opened it, and may have seen
 * the entry in the policy, a moment before a write that took it out.
 */
export async function reopenIfOccupied(
  env: Bindings,
  io: S3Io,
  datasetId: string,
): Promise<boolean> {
  if (!(await isOldPlaceOccupied(io, datasetId))) return false;
  const reopened = await step(
    env.DB,
    { userId: null },
    "reopened",
    datasetId,
    env.DB.prepare(
      `UPDATE dataset_migrations SET emptied_at = NULL, entry_dropped_at = NULL, progress = NULL
        WHERE dataset_id = ?1 AND emptied_at IS NOT NULL AND rollback_at IS NULL
          AND EXISTS (SELECT 1 FROM datasets d
                       WHERE d.dataset_id = ?1 AND d.storage_location = 'prepublish')`,
    ).bind(datasetId),
  );
  if (reopened) {
    console.warn(
      `${TAG} ${datasetId}: something is stored at its public place again; its move goes on`,
    );
  } else if ((await readMove(env.DB, datasetId))?.storage_location !== "prepublish") {
    return false;
  }
  await holdEntry(env, datasetId, ARRIVED);
  return true;
}

/**
 * Whether the entry of a dataset is needed after all, now that the policy was written without it: something is
 * stored at its old place, or its record asks for the entry, because another call found something there. It is in
 * the policy again then.
 */
async function neededAfterAll(env: Bindings, io: S3Io, datasetId: string): Promise<boolean> {
  if (await reopenIfOccupied(env, io, datasetId)) return true;
  if ((await entriesThatMustStay(env.DB, [datasetId])).length === 0) return false;
  await holdEntry(env, datasetId, ARRIVED);
  return true;
}

/** The first of `datasetIds` whose entry is needed after all. Every one is looked at, whatever the others say. */
async function firstNeeded(
  env: Bindings,
  io: S3Io,
  datasetIds: readonly string[],
): Promise<string | null> {
  let first: string | null = null;
  const failures: unknown[] = [];
  for (const id of datasetIds) {
    try {
      if (await neededAfterAll(env, io, id)) first ??= id;
    } catch (err) {
      failures.push(err);
      console.error(`${TAG} ${id}: could not look at its public place after the write:`, err);
    }
  }
  if (failures.length > 0) throw failures[0];
  return first;
}

/** Something is at the old place of this dataset, so no entry was dropped. */
class OldPlaceOccupied extends Error {
  constructor(readonly datasetId: string) {
    super(`something is stored at the public place of ${datasetId} again`);
    this.name = "OldPlaceOccupied";
  }
}

export type EntriesDropped =
  | { kind: "dropped" | "grows" | "planned"; bytesBefore: number; bytesAfter: number }
  | { kind: "occupied"; datasetId: string };

/**
 * Drop the policy entries of datasets whose old place was found empty: each is listed once more right before the
 * write, the policy is read back, the end is recorded, and each is listed once again after that, for what
 * arrived in between. An entry that is gone already, of a call that was cut off, is recorded the same way.
 *
 * `dropped` is answered only when, after the write, each old place was listed as empty and then each record said
 * that its move is over. A daily look, or a call after this one's lease ended, can have opened a record again.
 */
export async function dropEntries(
  env: Bindings,
  io: S3Io,
  actor: Actor,
  datasetIds: readonly string[],
  opts: { mayGrow: boolean; dryRun: boolean; stillOurs: () => Promise<void> },
): Promise<EntriesDropped> {
  let result: Awaited<ReturnType<typeof dropMovedEntries>>;
  try {
    result = await dropMovedEntries(s3OptionsFromEnv(env), policyWriteContext(env), datasetIds, {
      mayGrow: opts.mayGrow,
      dryRun: opts.dryRun,
      beforeWrite: async () => {
        for (const id of datasetIds) {
          if (await isOldPlaceOccupied(io, id)) throw new OldPlaceOccupied(id);
        }
        await opts.stillOurs();
      },
    });
  } catch (err) {
    if (opts.dryRun) throw err;
    // An attempt before the one that failed may have written the policy without them.
    const needed = await firstNeeded(env, io, datasetIds).catch(() => null);
    // When it is an `EntriesAtRiskError`, what it says of other datasets has to be read, and the next call goes on.
    const stays = err instanceof OldPlaceOccupied || err instanceof EntryMustStayError;
    if (stays && needed !== null) return { kind: "occupied", datasetId: needed };
    throw err;
  }
  const { outcome, bytesBefore, bytesAfter } = result;
  if (outcome === "grows") return { kind: "grows", bytesBefore, bytesAfter };
  if (opts.dryRun) return { kind: "planned", bytesBefore, bytesAfter };
  for (const id of datasetIds) {
    // No row is changed when the record was opened again meanwhile: what follows sees that.
    await step(
      env.DB,
      actor,
      "entry_dropped",
      id,
      env.DB.prepare(
        `UPDATE dataset_migrations SET entry_dropped_at = datetime('now'), progress = NULL, ${NOT_STOPPED_SQL}
          WHERE dataset_id = ? AND emptied_at IS NOT NULL AND entry_dropped_at IS NULL`,
      ).bind(id),
      [],
      { bytes_before: bytesBefore, bytes_after: bytesAfter },
    );
  }
  const needed = await firstNeeded(env, io, datasetIds);
  if (needed !== null) return { kind: "occupied", datasetId: needed };
  for (const id of datasetIds) {
    const move = await readMove(env.DB, id);
    if (move === null || phaseOf(move) !== "done") {
      throw new Error(`the policy has no entry of ${id} any more, and its record does not say so`);
    }
  }
  return { kind: "dropped", bytesBefore, bytesAfter };
}

/** git-annex branches read in one run: two requests to GitHub and two to S3 each. */
const LOOK_BRANCHES = 25;

export interface MovedLookResult {
  skipped: boolean;
  looked: number;
  /** Datasets whose move was opened again, because something is at their old place. */
  reopened: number;
  /** Datasets whose entry the policy had lost, put back. */
  restored: number;
  /** Datasets whose git-annex branch names the old place again. Told, and not corrected. */
  misplaced: number;
  /** Datasets whose files at the old place, or whose entry, could not be looked at: something may be open. */
  failed: number;
  /** git-annex branches that could not be read. No file is shown to anybody by that. */
  unread: number;
}

/**
 * The daily look at every dataset that moved to `prepublish/`. Production only. It never deletes and never copies;
 * it writes to the policy only to make something private again.
 *
 * One read of the policy, a listing of the bucket's top-level folders (a request for each 1,000 of them, however
 * many datasets moved), the git-annex branches of {@link LOOK_BRANCHES} datasets, those not looked at for the
 * longest, five D1 statements, and more only for a dataset where something is wrong. It rejects when the folders
 * could not be listed to the end, or one of these datasets or branches could not be looked at, and says which.
 */
export async function runMovedDatasetsLook(env: Bindings): Promise<MovedLookResult> {
  const nothing = { looked: 0, reopened: 0, restored: 0, misplaced: 0, failed: 0, unread: 0 };
  if (!isExactProduction(env)) return { skipped: true, ...nothing };
  const result = await lookAtMovedDatasets(env);
  const problem = lookProblem(result);
  if (problem !== null) throw problem;
  return result;
}

/** What the job ends with when something could not be looked at. An open file and an unread branch are told apart. */
export function lookProblem(result: Pick<MovedLookResult, "failed" | "unread">): Error | null {
  const problems = [
    ...(result.failed > 0
      ? [`${result.failed} moved dataset(s) could not be looked at, and may have open files`]
      : []),
    ...(result.unread > 0
      ? [`${result.unread} git-annex branch(es) could not be read, which opens no file`]
      : []),
  ];
  if (problems.length === 0) return null;
  const err = new Error(problems.join("; "));
  // The heartbeat ledger keeps this word and no message, so it has to say which of the two it is.
  err.name = result.failed > 0 ? "MovedDatasetsNotSeen" : "BranchesNotRead";
  return err;
}

/** {@link runMovedDatasetsLook} without its fence. */
export async function lookAtMovedDatasets(env: Bindings): Promise<MovedLookResult> {
  const result = {
    skipped: false,
    looked: 0,
    reopened: 0,
    restored: 0,
    misplaced: 0,
    failed: 0,
    unread: 0,
  };
  const options = s3OptionsFromEnv(env);
  const io: S3Io = { options, onRequest: () => {} };
  const failed = (id: string, err: unknown) => {
    result.failed += 1;
    console.error(`${TAG} look at ${id} failed: ${err instanceof Error ? err.message : err}`);
  };

  const { results: held } = await env.DB.prepare(
    `SELECT d.dataset_id FROM datasets d WHERE ${NEEDS_OWN_ENTRY_SQL} AND ${ENTRY_MUST_STAY_SQL}`,
  ).all<{ dataset_id: string }>();
  if (held.length > 0) {
    const policy = await getBucketPolicy(options);
    if (policy === null) throw new NoBucketPolicyError(options.bucket);
    for (const { dataset_id } of held) {
      if (isDatasetPrivate(policy, options.bucket, dataset_id)) continue;
      try {
        // Asked again: the policy was read after the list, and a move may have ended in between.
        if ((await entriesThatMustStay(env.DB, [dataset_id])).length === 0) continue;
        if (await holdEntry(env, dataset_id)) result.restored += 1;
      } catch (err) {
        failed(dataset_id, err);
      }
    }
  }

  // A folder is named when an object is stored in it now: old versions and delete markers do not count.
  const anyMoved = await env.DB.prepare(
    "SELECT 1 FROM dataset_migrations WHERE emptied_at IS NOT NULL AND rollback_at IS NULL LIMIT 1",
  ).first();
  const folders = anyMoved === null ? new Set<string>() : await listTopFolders(io);
  const { results: moved } = await env.DB.prepare(
    `SELECT m.dataset_id FROM dataset_migrations m JOIN datasets d ON d.dataset_id = m.dataset_id
      WHERE d.storage_location = 'prepublish' AND m.emptied_at IS NOT NULL AND m.rollback_at IS NULL
      ORDER BY m.dataset_id`,
  ).all<{ dataset_id: string }>();
  // The files of every one of them are there, so a listing without it is not one of this bucket's content.
  if (anyMoved !== null && moved.length > 0 && !folders.has(`${PREPUBLISH_SEGMENT}/`)) {
    throw new Error(
      `the listing of the bucket names no ${PREPUBLISH_SEGMENT}/ and is not believed`,
    );
  }
  // One that emptied its old place since the question above is looked at tomorrow; its own last step lists it too.
  for (const { dataset_id } of anyMoved === null ? [] : moved) {
    result.looked += 1;
    if (!folders.has(migrationRoots(dataset_id).source)) continue;
    try {
      if (await reopenUnderLease(env, io, dataset_id)) result.reopened += 1;
    } catch (err) {
      failed(dataset_id, err);
    }
  }
  try {
    await lookAtBranches(env, io, result);
  } catch (err) {
    result.unread += 1;
    console.error(`${TAG} could not look at the git-annex branches:`, err);
  }
  return result;
}

/**
 * Whether the git-annex branches of moved datasets still name the new place. Every clone from before the move
 * records the old one, and an older CLI may push that at any time. No file is lost or shown by it, so it is told
 * and left to the administrator's command. A dataset whose move is under way is read by the move itself.
 */
async function lookAtBranches(env: Bindings, io: S3Io, result: MovedLookResult): Promise<void> {
  const { results: due } = await env.DB.prepare(
    `SELECT d.dataset_id, d.github_repo FROM dataset_migrations m JOIN datasets d ON d.dataset_id = m.dataset_id
      WHERE d.storage_location = 'prepublish' AND m.entry_dropped_at IS NOT NULL AND m.rolled_back_at IS NULL
      ORDER BY m.branch_looked_at IS NOT NULL, m.branch_looked_at, m.dataset_id LIMIT ?`,
  )
    .bind(LOOK_BRANCHES)
    .all<{ dataset_id: string; github_repo: string | null }>();
  if (due.length === 0) return;
  // First, so that one that fails every time does not keep the others from their turn.
  await env.DB.prepare(
    "UPDATE dataset_migrations SET branch_looked_at = datetime('now') WHERE dataset_id IN (SELECT value FROM json_each(?))",
  )
    .bind(JSON.stringify(due.map((row) => row.dataset_id)))
    .run();
  const pat = await getDatasetsToken(env);
  for (const { dataset_id, github_repo } of due) {
    try {
      const repo = github_repo?.split("/")[1];
      if (!repo) throw new Error("its row names no repository");
      const { destination } = migrationRoots(dataset_id);
      const dataset = await annexedAt(io, destination);
      if ((await checkRecordedPlace(repo, pat, dataset, destination)) !== "elsewhere") continue;
      result.misplaced += 1;
      console.error(`${TAG} ${dataset_id}: its git-annex branch names its old place again`);
      await notifyStoragePolicyAlert(env, {
        condition: "old_place_recorded",
        datasetId: dataset_id,
      });
    } catch (err) {
      result.unread += 1;
      console.error(`${TAG} ${dataset_id}: could not read its git-annex branch:`, err);
    }
  }
}

/** {@link reopenIfOccupied}, while no call of the move works on the dataset. */
async function reopenUnderLease(env: Bindings, io: S3Io, datasetId: string): Promise<boolean> {
  const lease = await leaseMove(env.DB, datasetId);
  if (lease === null) {
    if ((await readMove(env.DB, datasetId))?.storage_location !== "prepublish") return false;
    // The record is that call's, so only the entry is made sure of. A call that was cut off holds its lease for
    // some minutes and looks at nothing, so the next look is a day away.
    if (!(await isOldPlaceOccupied(io, datasetId))) return false;
    await holdEntry(env, datasetId, ARRIVED);
    throw new Error("something is stored at its public place while a call of its move is at work");
  }
  try {
    return await reopenIfOccupied(env, io, datasetId);
  } finally {
    await releaseMove(env.DB, datasetId, lease);
  }
}
