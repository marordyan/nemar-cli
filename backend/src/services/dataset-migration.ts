/**
 * The move of ONE private dataset from `<id>/` to `prepublish/<id>/`, and the way back (ADR 0194, #3323). An
 * administrator runs it with `nemar admin storage migrate <id>`; each call does a bounded piece and says what
 * comes next. `migration-record.ts` holds the record, `migration-entry.ts` the bucket-policy entry, `old-files.ts`
 * the one delete, and the copying is a promotion's (`promotion-copy.ts`), with the roots the other way around.
 *
 * THE ORDER, and why:
 *  1. *Check.* Nothing is changed until everything that can be known is known: the dataset was never published and
 *     is not about to be, both places are private, the new one is free, every file has a name a request can
 *     carry, a size its key agrees with and a checksum, none is locked, and origin's git-annex branch can take
 *     the new place. It takes several calls for a large dataset.
 *  2. *The row to `migrating`*, and the record. Nothing is let into the source from here on, and nothing of a
 *     publication begins; every reader goes on reading `<id>/`.
 *  3. *Wait* until sessions from before are over.
 *  4. *Copy*, comparing each file, until a pass over the source finds nothing new; record the new place on the
 *     git-annex branch; then the row to `prepublish`. With a queue bound the copying is done in lanes, many at a
 *     time, by calls of their own (`copy-lanes.ts`, ADR 0195), and the command waits and reports; without one, by
 *     the command's own calls. What is done to a file is the same code.
 *  5. *Wait* again, for downloads signed for the old place.
 *  6. *Clear.* Copy what arrived at the old place meanwhile, then delete each old file that the new one answers
 *     for, until a listing of `<id>/` names nothing.
 *  7. *Drop the entry*, seven hours after step 4 at the earliest, after one more listing.
 *
 * THE ENTRY IN THE BUCKET POLICY OUTLIVES THE OLD FILES. The bucket is public but for what the policy names, and
 * after step 4 the row alone no longer says that private files are at `<id>/`. The record does.
 *
 * THE WAY BACK. Before step 4 ends only the row and the branch go back, because `<id>/` is complete, once no lane
 * is at work any more. After it, files
 * may have been added to `prepublish/<id>/` or deleted at `<id>/`, so it is a copy again: the entry is recorded and
 * written first and `<id>/` is proven private, then the row goes to `returning`, which lets nothing in, and only
 * then is anything copied. The copy under `prepublish/` stays for a person to delete.
 *
 * A file's key is in the administrator's answer and in the record, and never in a message or a log line.
 */

import type {
  StorageMigrationRefusal,
  StorageMigrationRequest,
  StorageMigrationResponse,
} from "../../../shared/contract/storage-migration.js";
import { archivesPrefix, migrationRoots } from "../../../shared/storage-location.js";
import type { Bindings } from "../types/bindings.js";
import { AnnexRepointRefused, checkRecordedPlace, recordPlace } from "./annex-repoint.js";
import { BucketPolicyFullError, isDatasetPrivate } from "./bucket-policy.js";
import { forgetRun, forgetRunStatements } from "./copy-lanes-record.js";
import { type CallBudget, callBudget, driveStage, endMoveLanes } from "./copy-lanes.js";
import { getDatasetsToken } from "./github-auth.js";
import {
  TAG,
  assertRoomForEntry,
  dropEntries,
  holdEntry,
  isOldPlaceOccupied,
  proveOldPlacePrivate,
  reopenIfOccupied,
  writeEntry,
} from "./migration-entry.js";
import {
  type Actor,
  HELD_SQL,
  Hold,
  LANES_LEASE,
  LEASE,
  LeaseLost,
  type Move,
  NOT_STOPPED_SQL,
  beginMove,
  copiesOf,
  forgetCopies,
  leaseMove,
  phaseOf,
  readCandidate,
  readMove,
  recordStop,
  releaseMove,
  saveProgress,
  step,
  whyNotMovable,
} from "./migration-record.js";
import {
  type OldFilesCall,
  OldFilesStay,
  type OldKeptBecause,
  annexedAt,
  deleteOldFiles,
} from "./old-files.js";
import { PrepublishNotPrivateError, assertPrepublishPrivate } from "./prepublish.js";
import {
  BoundedRun,
  type CopyCursor,
  CopyRun,
  FIRST_CURSOR,
  type KeptFiles,
  type KeptPublic,
  MOVE,
  PromotionStop,
  checkStagedFiles,
  copyStagedFiles,
  keep,
  promoteMarker,
  readMarkers,
} from "./promotion-copy.js";
import {
  NO_ARCHIVE_SQL,
  annexedDataset,
  checkContinuationSchema,
  copyLimits,
  d1Ledger,
  decoded,
  encodeContinuation,
  foreignAtDestination,
  uncoveredAtSource,
} from "./promotion.js";
import { type ListedObject, type S3Io, listObjectsAfter } from "./s3-object-copy.js";
import { EntriesAtRiskError, getBucketPolicy, s3OptionsFromEnv } from "./s3.js";
import {
  FILES_AT_ONCE,
  type KeptBecause,
  StagedFileError,
  atMostAtOnce,
  judgeStaged,
} from "./staged-copy.js";
import { loadStorageRoot } from "./storage-root.js";

const RUNBOOK = "section 16 of .context/sts-policy-canary-runbook.md";

export interface MigrationCall {
  env: Bindings;
  actor: Actor;
  datasetId: string;
  request: StorageMigrationRequest;
}

export type MigrationResult =
  | { status: 200; body: StorageMigrationResponse }
  | { status: 404 | 409 | 500 | 503; body: StorageMigrationRefusal };

/** Refused, with nothing changed by this call. */
class Refused extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 404 | 409 | 503 = 409,
    readonly key: string | null = null,
  ) {
    super(message);
    this.name = "Refused";
  }
}

const NOT_ANSWERED = "at the old place are not answered for by the new one, and stay";

/** Files that only a person can settle. */
class FilesKept extends Error {
  constructor(
    readonly kept: KeptFiles<OldKeptBecause>,
    what = NOT_ANSWERED,
  ) {
    super(`${kept.count} file(s) ${what}. Nothing goes on before each is settled`);
    this.name = "FilesKept";
  }
}

type Said = Pick<StorageMigrationResponse, "state" | "step" | "message"> &
  Partial<Pick<StorageMigrationResponse, "wait_until" | "continuation" | "progress" | "archives">>;

/** One call: what the request asks for, or what it would do. */
export async function migrationCall(call: MigrationCall): Promise<MigrationResult> {
  const { env, datasetId, request } = call;
  const execute = request.execute === true && request.confirm === datasetId;
  try {
    const said = await answer(call, execute);
    return {
      status: 200,
      body: {
        dataset_id: datasetId,
        action: request.action,
        executed: execute,
        wait_until: null,
        continuation: null,
        progress: null,
        archives: null,
        ...said,
      },
    };
  } catch (err) {
    if (err instanceof Refused) {
      return {
        status: err.status,
        body: {
          error: `${datasetId}: ${err.message}`,
          code: err.code,
          ...(err.key === null ? {} : { key: err.key }),
        },
      };
    }
    // A copy's or a delete's error carries it as its cause. The record is the other call's now.
    const lost = err instanceof LeaseLost ? err : err instanceof Error ? err.cause : null;
    if (lost instanceof LeaseLost) {
      // Datasets that a write of the policy left open are named in the outer one.
      const error = err instanceof EntriesAtRiskError ? err.message : lost.message;
      console.error(`${TAG} ${error}`);
      return { status: 409, body: { error, code: "migration_taken_over" } };
    }
    return stopped(call, execute, err);
  }
}

/** A failure under way, recorded when the move has a record: what was done stands, and the same call goes on. */
async function stopped(
  { env, datasetId }: MigrationCall,
  execute: boolean,
  err: unknown,
): Promise<MigrationResult> {
  const stop = err instanceof PromotionStop ? err : null;
  const key = stop?.key ?? (err instanceof StagedFileError ? err.key : null);
  const reason = stop?.reason ?? (err instanceof Error ? err.message : String(err));
  const byItself = stop
    ? stop.retry
    : !(
        err instanceof AnnexRepointRefused ||
        err instanceof BucketPolicyFullError ||
        err instanceof FilesKept ||
        err instanceof OldFilesStay ||
        (err instanceof PrepublishNotPrivateError && err.exposed)
      );
  const move = await readMove(env.DB, datasetId).catch(() => null);
  const phase = move === null ? "public" : phaseOf(move);
  const at = phase === "public" ? "check" : phase;
  console.error(`${TAG} ${datasetId}: stopped at ${at}: ${reason}`);
  if (execute && phase !== "public") {
    const first = err instanceof FilesKept ? (err.kept.files[0]?.key ?? null) : key;
    await recordStop(env.DB, datasetId, { step: at, key: first, reason });
  }
  const next = byItself
    ? "Nothing is lost; run the same command again."
    : `Nothing is lost, but this does not pass by itself: ${RUNBOOK}.`;
  return {
    status: byItself ? 500 : 409,
    body: {
      error: `${datasetId}: stopped (${at}): ${reason}. ${next}`,
      code: "migration_stopped",
      step: at,
      ...(key === null ? {} : { key }),
      ...(err instanceof FilesKept
        ? { files: err.kept.files.map((f) => ({ key: f.key, because: f.public })) }
        : {}),
    },
  };
}

async function answer(call: MigrationCall, execute: boolean): Promise<Said> {
  const { env, datasetId, request } = call;
  const move = await readMove(env.DB, datasetId);
  if (move === null) throw new Refused("not_found", "there is no such dataset", 404);
  const phase = phaseOf(move);
  if (phase === "publishing") {
    throw new Refused("being_published", "it is being published, and is not moved any more");
  }
  if (phase === "deposited") {
    throw new Refused("nothing_to_move", "it was stored under prepublish/ from the beginning");
  }
  switch (request.action) {
    case "move":
      return goOn(call, move, execute);
    case "rollback":
      return takeBack(call, move, execute);
    case "drop_entries":
      return dropDecade(call, move, execute);
  }
}

// --- What a call works with ------------------------------------------------------------------------

interface Work {
  call: MigrationCall;
  move: Move;
  repo: string;
  pat: string;
  hold: Hold;
}

/**
 * Do `work` while no other call and no publication works on the dataset. The move is read again under the
 * lease, and the call ends without doing anything when it is at another point by then.
 */
async function leased(
  call: MigrationCall,
  seen: Move,
  work: (work: Work) => Promise<Said>,
  length = LEASE,
): Promise<Said> {
  const { env, datasetId } = call;
  const lease = await leaseMove(env.DB, datasetId, length);
  if (lease === null) {
    throw new Refused("migration_busy", "another call is working on it; try again in some minutes");
  }
  try {
    const move = await readMove(env.DB, datasetId);
    if (move === null || phaseOf(move) !== phaseOf(seen) || move.run_id !== seen.run_id) {
      throw new Refused(
        "changed_meanwhile",
        "it is at another point by now; run the command again",
      );
    }
    assertStillPrivate(move);
    const repo = move.github_repo?.split("/")[1];
    if (!repo) throw new Refused("not_movable", "it has no repository");
    const hold = new Hold(env.DB, datasetId, lease, move.storage_location, length);
    return await work({ call, move, repo, pat: await getDatasetsToken(env), hold });
  } finally {
    await releaseMove(env.DB, datasetId, lease);
  }
}

/**
 * No step works on a dataset that is public: its first act could be to write the policy entry of a published one.
 * Nothing makes a dataset public while it moves (`MAY_TURN_PUBLIC_SQL`), so only a change by hand leads here.
 */
function assertStillPrivate(move: Move): void {
  if (move.visibility === "private") return;
  throw new Refused(
    "not_private",
    `its row says that it is ${move.visibility}, which nothing does while it is being moved. Nothing was changed; find out who made it so, and see ${RUNBOOK}`,
  );
}

/**
 * The copying of one call, `from` one root `to` the other, while the row says `location`. Every write it makes asks
 * `hold` first; a run without one is for reading.
 */
function moveRun(
  env: Bindings,
  datasetId: string,
  way: "there" | "back",
  location: "migrating" | "returning",
  hold: Hold | null,
): CopyRun {
  const roots = migrationRoots(datasetId);
  const [from, to] =
    way === "there" ? [roots.source, roots.destination] : [roots.destination, roots.source];
  const ledger = d1Ledger(env.DB, "dataset_migrations", datasetId);
  const run = new CopyRun(
    s3OptionsFromEnv(env),
    from,
    to,
    {
      load: () => ledger.load(),
      save: async (copy) => {
        await hold?.still();
        await ledger.save(copy);
      },
    },
    copyLimits(env),
    async () => {
      const move = await readMove(env.DB, datasetId);
      return move?.storage_location === location && move.visibility === "private";
    },
    MOVE,
    { copies: copiesOf(env.DB, datasetId), back: way === "back", kept: { count: 0, files: [] } },
  );
  run.io.beforeWrite = async () => {
    if (hold === null) throw new Error("this call only reads");
    await hold.still();
  };
  return run;
}

/**
 * Record `root` on origin's git-annex branch, and then change the row to it: in this order, so that a client that
 * reads the row finds the branch agreeing with it. No command repairs a branch that names a place the files have
 * left, so this asks first, not trusting a proof a minute old; and when the row does not change after all, the
 * branch is put to the place the row names.
 */
async function recordAndTurn(
  { call, repo, pat, hold }: Work,
  dataset: Parameters<typeof recordPlace>[2],
  root: Parameters<typeof recordPlace>[3],
  turn: () => Promise<boolean>,
): Promise<void> {
  await hold.check();
  await recordPlace(repo, pat, dataset, root);
  try {
    if (!(await turn())) throw new LeaseLost(call.datasetId);
  } catch (err) {
    await recordPlaceOfRow(call, repo, pat);
    throw err;
  }
}

/** Best effort: the error that led here is the one to answer with. */
async function recordPlaceOfRow({ env, datasetId }: MigrationCall, repo: string, pat: string) {
  try {
    // A promotion records the place itself when it is done.
    if ((await readMove(env.DB, datasetId))?.storage_location === "promoting") return;
    const root = await loadStorageRoot(env.DB, datasetId);
    await recordPlace(repo, pat, await annexedAt(ioOf(env), root), root);
  } catch (err) {
    console.error(
      `${TAG} ${datasetId}: could not put its git-annex branch back to the place its row names:`,
      err,
    );
  }
}

/** What `progress` holds, tagged with what it belongs to, so that one step never goes on from another's. */
type Progress =
  | { at: "copy"; cursor: CopyCursor }
  | { at: "return"; cursor: CopyCursor }
  | {
      at: "late";
      round: number;
      cursor: CopyCursor;
      kept: KeptPublic;
      files: number;
      bytes: number;
    }
  | {
      at: "delete";
      round: number;
      after: string | null;
      files: number;
      bytes: number;
      kept: KeptFiles<OldKeptBecause>;
    };

function progressOf<At extends Progress["at"]>(
  move: Move,
  ...at: At[]
): Extract<Progress, { at: At }> | null {
  if (move.progress === null) return null;
  const progress = JSON.parse(move.progress) as Progress;
  return (at as string[]).includes(progress.at)
    ? (progress as Extract<Progress, { at: At }>)
    : null;
}

const iso = (at: string | null): string | null => at && `${at.replace(" ", "T")}Z`;
const copied = (cursor: Pick<CopyCursor, "objects" | "bytes">) => ({
  files: cursor.objects,
  bytes: cursor.bytes,
});

const waiting = (step: string, until: string | null, why: string): Said => ({
  state: "waiting",
  step,
  message: `${why} Come back after ${iso(until)} and run the same command again.`,
  wait_until: iso(until),
});
const wouldBe = (step: string, message: string): Said => ({ state: "ready", step, message });

const SESSIONS =
  "Upload sessions and signed URLs from before can be used for two hours, and nothing goes on until they are over.";

// --- The move ------------------------------------------------------------------------------------------

async function goOn(call: MigrationCall, move: Move, execute: boolean): Promise<Said> {
  const phase = phaseOf(move);
  switch (phase) {
    case "public":
      return begin(call, execute);
    case "copy":
      if (!move.copy_now) return waiting("copy", move.copy_from, SESSIONS);
      if (!execute) {
        return wouldBe(
          "copy",
          "Its files would be copied to prepublish/ and compared, its new place recorded on its git-annex branch, and its row changed.",
        );
      }
      return leased(call, move, copyThere, call.env.COPY_LANES ? LANES_LEASE : LEASE);
    case "clear":
      if (!move.clear_now) return waiting("clear", move.clear_from, SESSIONS);
      if (!execute) {
        return wouldBe(
          "clear",
          "Files that arrived at its public place meanwhile would be copied, and each old file deleted that the one under prepublish/ answers for.",
        );
      }
      return leased(call, move, clear);
    case "drop":
      if (!move.drop_now) {
        return waiting(
          "drop",
          move.drop_from,
          "Its public place is empty. A job that began before the move may still write there, so the policy entry stays until none can.",
        );
      }
      return execute ? leased(call, move, drop) : priceDrop(call);
    case "done":
      return execute ? leased(call, move, lookAgain) : lookAgain({ call, move });
    default:
      throw new Refused(
        "being_taken_back",
        "its move is being taken back; go on with --rollback, and begin again when that is done",
      );
  }
}

/** Steps 1 and 2: check everything, and take the row to `migrating`. */
async function begin(call: MigrationCall, execute: boolean): Promise<Said> {
  const { env, datasetId, actor, request } = call;
  const candidate = await readCandidate(env.DB, datasetId);
  const why = candidate === null ? "there is no such dataset" : whyNotMovable(candidate, env);
  if (candidate === null || why !== null) throw new Refused("not_movable", `${why}`);
  const intended = request.publication_intended ?? null;
  const undeclared = candidate.request === null && intended === null;
  if (execute && undeclared) {
    throw new Refused(
      "publication_not_intended",
      "it has no open publication request, and prepublish/ is only for data that will be published. Say with --publication-intended how its depositor said so; without that it stays where it is",
    );
  }

  const run = moveRun(env, datasetId, "there", "migrating", null);
  const repo = candidate.github_repo?.split("/")[1] as string;
  await checkPlaces(call, run, repo);
  const from = decoded(request.continuation, checkContinuationSchema);
  let checked: Awaited<ReturnType<typeof checkStagedFiles>>;
  try {
    checked = await checkStagedFiles(
      run,
      from?.checking === datasetId ? from.cursor : { after: null, objects: 0, bytes: 0 },
    );
  } catch (err) {
    if (!(err instanceof PromotionStop)) throw err;
    throw new Refused("file_not_right", `${err.reason}. See ${RUNBOOK}`, 409, err.key);
  }
  const progress = { files: checked.cursor.objects, bytes: checked.cursor.bytes };
  if (!checked.done) {
    return {
      state: "more",
      step: "check",
      message: `Checking its files: ${progress.files} data files done.`,
      continuation: encodeContinuation({ checking: datasetId, cursor: checked.cursor }),
      progress,
    };
  }
  const archives = await archivesOf(run.io, datasetId);
  if (!execute) {
    return {
      ...wouldBe(
        "check",
        `It can be moved: ${progress.files} data files, all of them right${undeclared ? ". It has no open publication request, so --apply needs --publication-intended" : ""}. The first step closes it for uploads and for publication until its files are copied, two hours or more.`,
      ),
      progress,
      archives,
    };
  }
  if (!(await beginMove(env.DB, actor, datasetId, candidate.request === null ? intended : null))) {
    throw new Refused(
      "changed_meanwhile",
      "it changed while it was checked; run the command again",
    );
  }
  console.log(`${TAG} ${datasetId}: begun`);
  const begun = (await readMove(env.DB, datasetId)) as Move;
  return { ...waiting("copy", begun.copy_from, `It takes no uploads now. ${SESSIONS}`), archives };
}

/** What has to be true of the two places before anything is changed. It reads; the probe object may be written. */
async function checkPlaces({ env, datasetId }: MigrationCall, run: CopyRun, repo: string) {
  const policy = await getBucketPolicy(run.options);
  if (!isDatasetPrivate(policy, run.options.bucket, datasetId)) {
    throw new Refused(
      "old_place_open",
      "the bucket policy does not keep its public place private, which has to be put right first, whatever else is done",
    );
  }
  try {
    await assertPrepublishPrivate(run.options);
  } catch (err) {
    if (!(err instanceof PrepublishNotPrivateError)) throw err;
    throw new Refused("prepublish_not_private", err.message, err.exposed ? 409 : 503);
  }
  const uncovered = await uncoveredAtSource(env, run.source);
  if (uncovered !== null) {
    throw new Refused(
      "unknown_files",
      "its storage holds something the move does not know, so it would be left behind or lost",
      409,
      uncovered,
    );
  }
  const foreign = await foreignAtDestination(run.io, run.source, run.destination);
  if (foreign !== null) {
    throw new Refused(
      "destination_not_empty",
      "its new place under prepublish/ already holds files that are not copies of its own",
      409,
      foreign,
    );
  }
  try {
    const { staged } = await readMarkers(run);
    const dataset = await annexedDataset(run, staged?.trim() ?? null);
    await checkRecordedPlace(repo, await getDatasetsToken(env), dataset, run.destination);
  } catch (err) {
    if (err instanceof PromotionStop) {
      throw new Refused("destination_not_empty", err.reason, 409, err.key);
    }
    if (!(err instanceof AnnexRepointRefused)) throw err;
    throw new Refused("git_annex", `${err.message}. That branch has to be corrected first`);
  }
}

/** Pages of `archives/` that are counted: a dataset has two zips a version at most. */
const ARCHIVE_PAGES = 5;

async function archivesOf(
  io: S3Io,
  datasetId: string,
): Promise<NonNullable<StorageMigrationResponse["archives"]>> {
  const total = { files: 0, bytes: 0 };
  let after: string | null = null;
  for (let page = 0; page < ARCHIVE_PAGES; page++) {
    const listed = await listObjectsAfter(
      io,
      archivesPrefix(migrationRoots(datasetId).source),
      after,
    );
    for (const { size } of listed.objects) {
      total.files += 1;
      total.bytes += size;
    }
    if (!listed.more) break;
    after = listed.objects.at(-1)?.key ?? null;
  }
  return total;
}

/** Whatever no folder of the move covers. It arrived since the check, and is never deleted unseen. */
async function assertAllCovered(env: Bindings, run: CopyRun): Promise<void> {
  const uncovered = await uncoveredAtSource(env, run.source);
  if (uncovered === null) return;
  const why = "the storage holds something the move does not know";
  throw new PromotionStop("objects", uncovered, why, false);
}

/** How far the copying of step 4 is. `done` when a whole pass found nothing to copy. */
type Copying = Pick<CopyCursor, "pass" | "objects" | "bytes"> & { done: boolean };

/** One call's worth of the copying, by this call itself. */
async function copyHere({ call: { env }, move, hold }: Work, run: CopyRun): Promise<Copying> {
  const from = progressOf(move, "copy")?.cursor ?? FIRST_CURSOR;
  const { done, cursor } = await copyStagedFiles(run, from);
  // At the end from the start again: when what follows fails, the next call looks at the source once more.
  await saveProgress(env.DB, hold, { at: "copy", cursor: done ? FIRST_CURSOR : cursor });
  return { ...cursor, done };
}

/**
 * The copying in lanes: see to it that they are at work, and wait a little. They go on without this call, and the
 * next one joins them, because their run has the id of the move.
 */
async function copyInLanes({ call, move, hold }: Work, budget: CallBudget): Promise<Copying> {
  const { env, datasetId } = call;
  const runId = move.run_id;
  if (runId === null) throw new Error("the record of its move has no id");
  const lanes = await driveStage({
    env,
    datasetId,
    kind: "move",
    stage: "copy",
    runId,
    lease: hold.lease,
    requestId: null,
    // Whoever runs the command is told once of what stopped the lanes, also when nobody was waiting then.
    follows: runId,
    budget,
  });
  if (lanes.kind === "stopped") {
    const { phase, key, reason, retry, needs } = lanes.stop;
    throw new PromotionStop(
      phase as PromotionStop["phase"],
      key,
      reason,
      retry,
      undefined,
      needs as PromotionStop["needs"],
    );
  }
  // Another call may have taken the move while this one waited. What follows is this one's own work again.
  if (lanes.kind === "done") await hold.keep();
  else await hold.check();
  // Nothing of a cursor: a Worker without the queue begins with the first file.
  await saveProgress(env.DB, hold, null);
  // Called off by a rollback that was not gone on with: the next call begins them anew.
  if (lanes.kind === "gone") return { done: false, pass: 1, objects: 0, bytes: 0 };
  return { done: lanes.kind === "done", pass: lanes.pass, ...lanes.done };
}

/** Step 4: copy until nothing is new, record the new place, and take the row to `prepublish`. */
async function copyThere(work: Work): Promise<Said> {
  const { call, move, hold } = work;
  const { env, datasetId, actor } = call;
  const db = env.DB;
  const budget = callBudget(env);
  const run = moveRun(env, datasetId, "there", "migrating", hold);
  await assertPrepublishPrivate(run.options);
  await holdEntry(env, datasetId);
  const uuid = await promoteMarker(run);
  const { done, ...cursor } = env.COPY_LANES
    ? await copyInLanes(work, budget)
    : await copyHere(work, run);
  if (!done) {
    return {
      state: "more",
      step: "copy",
      message: `Copying to prepublish/ and comparing, pass ${cursor.pass}: ${cursor.objects} files done.`,
      progress: copied(cursor),
    };
  }
  try {
    await assertAllCovered(env, run);
  } catch (err) {
    // Whoever puts it in its place may put it among the files: they are all looked at again then.
    if (env.COPY_LANES && move.run_id !== null) await forgetRun(db, { run_id: move.run_id });
    throw err;
  }
  const turn = () =>
    step(
      db,
      actor,
      "moved",
      datasetId,
      db
        .prepare(
          `UPDATE datasets SET storage_location = 'prepublish', ${NO_ARCHIVE_SQL}, updated_at = datetime('now')
            WHERE dataset_id = ?1 AND storage_location = 'migrating' AND visibility = 'private' AND ${HELD_SQL}`,
        )
        .bind(datasetId, hold.lease),
      [
        db
          .prepare(
            `UPDATE dataset_migrations SET migrated_at = datetime('now'), progress = NULL, multipart = NULL
              WHERE dataset_id = ? AND changes() > 0`,
          )
          .bind(datasetId),
        ...forgetRunStatements(db, datasetId, { kind: "move", stage: "copy", now: "prepublish" }),
      ],
      copied(cursor),
    );
  await recordAndTurn(work, await annexedDataset(run, uuid), run.destination, turn);
  console.log(`${TAG} ${datasetId}: moved, ${cursor.objects} files, ${cursor.pass} passes`);
  const now = (await readMove(db, datasetId)) as Move;
  return {
    ...waiting(
      "clear",
      now.clear_from,
      `It is stored under prepublish/ now, and takes uploads again. ${SESSIONS} The old files are still at its public place, which the policy keeps private.`,
    ),
    progress: copied(cursor),
  };
}

/** Step 6: copy what came late, delete what is answered for, and record that `<id>/` is empty. */
async function clear(work: Work): Promise<Said> {
  const { call, move, repo, pat, hold } = work;
  const { env, datasetId, actor } = call;
  const db = env.DB;
  await holdEntry(env, datasetId);
  const run = moveRun(env, datasetId, "there", "migrating", hold);
  const save = (progress: Progress | null) => saveProgress(db, hold, progress);
  let at = progressOf(move, "late", "delete") ?? {
    at: "late" as const,
    round: 1,
    cursor: FIRST_CURSOR,
    kept: { count: 0, files: [] },
    files: 0,
    bytes: 0,
  };

  if (at.at === "late") {
    await assertPrepublishPrivate(run.options);
    // A minute of margin: the row's clock is D1's and an object's date is S3's.
    const since = Date.parse(iso(move.started_at) ?? "") - 60_000;
    if (Number.isNaN(since)) throw new Error("the beginning of the move could not be read");
    const { done, cursor } = await copyStagedFiles(run, at.cursor, { since, kept: at.kept });
    if (!done) {
      await save({ ...at, cursor });
      return {
        state: "more",
        step: "clear",
        message: `Looking for files that arrived late: ${cursor.objects} files done.`,
        progress: copied(cursor),
      };
    }
    if (at.kept.count > 0) {
      await save(null);
      throw new FilesKept(at.kept);
    }
    await assertAllCovered(env, run);
    const { round, files, bytes } = at;
    at = { at: "delete", round, after: null, files, bytes, kept: { count: 0, files: [] } };
    await save(at);
  }

  await step(
    db,
    actor,
    "clearing",
    datasetId,
    db
      .prepare(
        "UPDATE dataset_migrations SET clearing_at = datetime('now') WHERE dataset_id = ? AND clearing_at IS NULL",
      )
      .bind(datasetId),
  );
  const forEachFile = atMostAtOnce(run.limits.inFlight);
  const deleting: OldFilesCall = { db, io: run.io, pat };
  let done = false;
  while (!done && !run.spent) {
    const page = await listObjectsAfter(run.io, run.source, at.after);
    let next = 0;
    while (next < page.objects.length && !run.spent) {
      run.moved = true;
      const group: ListedObject[] = page.objects.slice(next, next + FILES_AT_ONCE);
      let verdicts: Awaited<ReturnType<typeof deleteOldFiles>>;
      await hold.check();
      try {
        verdicts = await deleteOldFiles(deleting, datasetId, group, at.after, forEachFile);
      } catch (err) {
        if (!(err instanceof OldFilesStay) || err.how !== "moved-back") throw err;
        return recordAgain(work, run);
      }
      const progress = at;
      group.forEach((file, i) => {
        const verdict = verdicts[i];
        if (verdict === "deleted") {
          progress.files += 1;
          progress.bytes += file.size;
        } else if (verdict !== "gone") keep(progress.kept, file, verdict as OldKeptBecause);
      });
      next += group.length;
      at.after = (group.at(-1) as ListedObject).key;
      await save(at);
    }
    done = !page.more && next >= page.objects.length;
  }
  const deleted = { files: at.files, bytes: at.bytes };
  const more = (message: string): Said => ({
    state: "more",
    step: "clear",
    message,
    progress: deleted,
  });
  if (!done) return more(`Deleting old files that the new ones answer for: ${at.files} done.`);
  if (at.kept.count > 0) {
    if (at.round > 1) {
      await save(null);
      throw new FilesKept(at.kept);
    }
    // One that arrived after the look for late files has no counterpart yet: look, and judge, once more.
    const kept = { count: 0, files: [] };
    await save({ at: "late", round: 2, cursor: FIRST_CURSOR, kept, ...deleted });
    return more(`${at.kept.count} old file(s) were not answered for; looking at them once more.`);
  }
  if (await isOldPlaceOccupied(run.io, datasetId)) {
    await save(null);
    return more("Something was written at its public place meanwhile; going through it again.");
  }
  // Once more, and last: the end is recorded only while clones are sent to the new place.
  const dataset = await annexedAt(run.io, run.destination);
  if ((await checkRecordedPlace(repo, pat, dataset, run.destination)) === "elsewhere") {
    return recordAgain(work, run);
  }
  const emptied = await step(
    db,
    actor,
    "emptied",
    datasetId,
    db
      .prepare(
        `UPDATE dataset_migrations SET emptied_at = datetime('now'), progress = NULL, ${NOT_STOPPED_SQL}
          WHERE dataset_id = ?1 AND lease = ?2 AND emptied_at IS NULL AND entry_dropped_at IS NULL`,
      )
      .bind(datasetId, hold.lease),
    [forgetCopies(db, datasetId)],
    deleted,
  );
  if (!emptied) throw new LeaseLost(datasetId);
  console.log(`${TAG} ${datasetId}: its public place is empty, ${at.files} files deleted`);
  return more("Its public place is empty. The policy entry is what is left.");
}

/** An older CLI, or git-annex by hand, had written the old place back to origin's git-annex branch. */
async function recordAgain({ repo, pat, hold }: Work, run: CopyRun): Promise<Said> {
  const dataset = await annexedAt(run.io, run.destination);
  await hold.check();
  await recordPlace(repo, pat, dataset, run.destination);
  return {
    state: "more",
    step: "clear",
    message:
      "Its git-annex branch named the old place again, from a clone that is older than the move. The new one is recorded there once more.",
  };
}

/**
 * After the move: whether anything was stored at the public place since, where anyone can read it, and whether
 * origin's git-annex branch still sends clones to the new place, which a push from a clone that is older than the
 * move can undo at any time. With `hold` the entry is put back and the move opened again, or the place recorded.
 */
async function lookAgain({
  call,
  move,
  hold,
}: Pick<Work, "call" | "move"> & Partial<Pick<Work, "hold">>): Promise<Said> {
  const { env, datasetId } = call;
  if (hold === undefined) {
    if (await isOldPlaceOccupied(ioOf(env), datasetId)) {
      return wouldBe(
        "clear",
        "Something was stored at its public place after its move, where anyone who knows its name may read it. Its policy entry would be put back at once, and its move would go on from there.",
      );
    }
  } else if (await reopenIfOccupied(env, ioOf(env), datasetId)) return arrivedAgain(datasetId);
  const { destination } = migrationRoots(datasetId);
  const repo = move.github_repo?.split("/")[1];
  if (!repo) throw new Refused("not_movable", "it has no repository");
  const pat = await getDatasetsToken(env);
  const dataset = await annexedAt(ioOf(env), destination);
  const over =
    "It is stored under prepublish/, nothing is left at its public place, and its policy entry is gone.";
  if ((await checkRecordedPlace(repo, pat, dataset, destination)) !== "elsewhere") {
    return { state: "done", step: "over", message: over };
  }
  if (hold === undefined) {
    return wouldBe(
      "record",
      `${over} But its git-annex branch names the old place again, from a clone that is older than the move, so a new clone finds no files. The new place would be recorded there once more.`,
    );
  }
  await hold.check();
  await recordPlace(repo, pat, dataset, destination);
  console.log(`${TAG} ${datasetId}: its new place is recorded once more`);
  return {
    state: "done",
    step: "over",
    message: `${over} Its git-annex branch named the old place again, from a clone that is older than the move, and the new one is recorded there once more.`,
  };
}

/** Step 7, for this dataset alone. */
async function drop({ call, hold }: Work): Promise<Said> {
  return saidOfDrop(call, false, () => hold.check());
}
const priceDrop = (call: MigrationCall): Promise<Said> => saidOfDrop(call, true, async () => {});

async function saidOfDrop(
  { env, datasetId, actor }: MigrationCall,
  dryRun: boolean,
  stillOurs: () => Promise<void>,
): Promise<Said> {
  const opts = { mayGrow: false, dryRun, stillOurs };
  const result = await dropEntries(env, ioOf(env), actor, [datasetId], opts);
  if (result.kind === "occupied") return arrivedAgain(result.datasetId);
  const { bytesBefore, bytesAfter } = result;
  const sizes = `${bytesBefore} bytes with it, ${bytesAfter} without`;
  if (result.kind === "grows") {
    return {
      state: "entry_waits",
      step: "drop",
      message: `Everything is done but the policy entry, which stays: it is part of a wildcard, and without it the others would be spelled out (${sizes}). It does no harm, and the dataset can be published as it is. When the others of its decade are moved, --drop-entries drops them in one write.`,
    };
  }
  if (result.kind === "planned") {
    return wouldBe("drop", `Its policy entry would be dropped: ${sizes}.`);
  }
  return {
    state: "done",
    step: "over",
    message: `Done. It is stored under prepublish/, nothing is left at its public place, and its policy entry is gone (${sizes}).`,
  };
}

const arrivedAgain = (datasetId: string): Said => ({
  state: "more",
  step: "clear",
  message: `Something was stored at the public place of ${datasetId} again, so its policy entry is kept, or was put back, and its move goes on from there.`,
});

/** The datasets of this one's decade that wait for nothing but their entries. */
async function dropDecade(call: MigrationCall, move: Move, execute: boolean): Promise<Said> {
  const { env, datasetId, actor } = call;
  assertStillPrivate(move);
  if (phaseOf(move) !== "drop" || !move.drop_now) {
    throw new Refused(
      "not_ready",
      "--drop-entries is for a dataset whose move is complete but for its policy entry; run it without that option first",
    );
  }
  const decade = `${datasetId.slice(0, -1)}_`;
  const { results } = await env.DB.prepare(
    `SELECT d.dataset_id FROM datasets d JOIN dataset_migrations m ON m.dataset_id = d.dataset_id
      WHERE d.dataset_id LIKE ? AND d.storage_location = 'prepublish' ORDER BY d.dataset_id`,
  )
    .bind(decade)
    .all<{ dataset_id: string }>();
  const ready: string[] = [];
  for (const { dataset_id } of results) {
    const other = await readMove(env.DB, dataset_id);
    if (other === null || phaseOf(other) !== "drop" || !other.drop_now) continue;
    if (other.visibility === "private") ready.push(dataset_id);
  }

  const held: Hold[] = [];
  try {
    if (execute) {
      for (const id of ready) {
        const lease = await leaseMove(env.DB, id);
        if (lease === null) {
          throw new Refused("migration_busy", `another call is working on ${id}; try again later`);
        }
        held.push(new Hold(env.DB, id, lease, "prepublish"));
      }
    }
    // Only a whole decade may make the policy larger, once, when it is taken out of a hundred.
    const mayGrow = ready.length === 10;
    const stillOurs = async () => {
      for (const hold of held) await hold.check();
    };
    const opts = { mayGrow, dryRun: !execute, stillOurs };
    const result = await dropEntries(env, ioOf(env), actor, ready, opts);
    if (result.kind === "occupied") return arrivedAgain(result.datasetId);
    const sizes = `${result.bytesBefore} bytes with them, ${result.bytesAfter} without`;
    const named = `${ready.length} of its decade: ${ready.join(", ")}`;
    if (result.kind === "grows") {
      return {
        state: "entry_waits",
        step: "drop",
        message: `Nothing was dropped: the policy would be larger (${sizes}), and the decade is not complete. Ready are ${named}.`,
      };
    }
    if (result.kind === "planned") {
      return wouldBe("drop", `The policy entries of ${named} would be dropped (${sizes}).`);
    }
    return {
      state: "done",
      step: "over",
      message: `The policy entries of ${named} are gone (${sizes}).`,
    };
  } finally {
    for (const { datasetId: id, lease } of held) await releaseMove(env.DB, id, lease);
  }
}

// --- The way back ----------------------------------------------------------------------------------------

async function takeBack(call: MigrationCall, move: Move, execute: boolean): Promise<Said> {
  switch (phaseOf(move)) {
    case "public":
      if (move.rolled_back_at !== null) return leftover(call, move, execute);
      throw new Refused("nothing_to_take_back", "it is at its public root, and not being moved");
    case "copy":
      if (!execute) {
        return wouldBe(
          "rollback",
          "Its files are complete at its public place, so only its git-annex branch and its row would go back. What was copied to prepublish/ stays for a person to delete.",
        );
      }
      return leased(call, move, abandon);
    case "return":
      if (!move.return_now) return waiting("return", move.return_from, SESSIONS);
      if (!execute) {
        return wouldBe(
          "return",
          "Its files would be copied back to its public place and compared.",
        );
      }
      return leased(call, move, copyBack);
    default:
      if (!execute) {
        await assertRoomForEntry(call.env, call.datasetId);
        return wouldBe(
          "rollback",
          "Its policy entry would be made sure of, its public place proven private, and the dataset closed for uploads and for publication. Two hours later its files would be copied back.",
        );
      }
      return leased(call, move, closeForReturn);
  }
}

/** Before the row said `prepublish`: nothing was written there but copies. */
async function abandon(work: Work): Promise<Said> {
  const { env, datasetId } = work.call;
  const atWork = await endMoveLanes(env, datasetId);
  if (atWork > 0) {
    return {
      state: "more",
      step: "rollback",
      message: `Ending the copying to prepublish/ first: ${atWork} part(s) of it are still at work, for about two minutes at the most.`,
    };
  }
  await holdEntry(env, datasetId);
  const { source } = migrationRoots(datasetId);
  const turn = () => rowToPublic(work, "migrating", "");
  await recordAndTurn(work, await annexedAt(ioOf(env), source), source, turn);
  return takenBack();
}

const takenBack = (): Said => ({
  state: "done",
  step: "over",
  message:
    "Taken back: it is at its public root again, private by its policy entry, and takes uploads. The copy under prepublish/ stays: run this once more, seven hours from now, to see whether a person may delete it.",
});

/** The row to `public` from `location`, with `also` set beside it, and the end of the record. */
async function rowToPublic(
  { call: { env, datasetId, actor }, hold }: Work,
  location: "migrating" | "returning",
  also: string,
): Promise<boolean> {
  const db = env.DB;
  const back = await step(
    db,
    actor,
    "rolled_back",
    datasetId,
    db
      .prepare(
        `UPDATE datasets SET storage_location = 'public', ${also} updated_at = datetime('now')
          WHERE dataset_id = ?1 AND storage_location = ?3 AND visibility = 'private' AND ${HELD_SQL}`,
      )
      .bind(datasetId, hold.lease, location),
    [
      db
        .prepare(
          `UPDATE dataset_migrations SET rolled_back_at = datetime('now'), progress = NULL, multipart = NULL, ${NOT_STOPPED_SQL}
            WHERE dataset_id = ? AND changes() > 0`,
        )
        .bind(datasetId),
      forgetCopies(db, datasetId),
    ],
  );
  if (back) console.log(`${TAG} ${datasetId}: taken back`);
  return back;
}

/** The entry first, then the proof, and only then the row to `returning`. Nothing is copied yet. */
async function closeForReturn({ call, hold }: Work): Promise<Said> {
  const { env, datasetId, actor } = call;
  const db = env.DB;
  await assertRoomForEntry(env, datasetId);
  await hold.check();
  // The record asks for the entry from here on, before it is written: see `migration-entry.ts`.
  await step(
    db,
    actor,
    "rollback_begun",
    datasetId,
    db
      .prepare(
        `UPDATE dataset_migrations
            SET rollback_at = datetime('now'), emptied_at = NULL, entry_dropped_at = NULL,
                progress = NULL, multipart = NULL
          WHERE dataset_id = ?1 AND rollback_at IS NULL AND rolled_back_at IS NULL
            AND EXISTS (SELECT 1 FROM datasets d
                         WHERE d.dataset_id = ?1 AND d.storage_location = 'prepublish')`,
      )
      .bind(datasetId),
  );
  await writeEntry(env, datasetId);
  await proveOldPlacePrivate(env, ioOf(env), datasetId);
  await hold.check();
  const closed = await step(
    db,
    actor,
    "returning",
    datasetId,
    db
      .prepare(
        `UPDATE datasets SET storage_location = 'returning', updated_at = datetime('now')
          WHERE dataset_id = ?1 AND storage_location = 'prepublish' AND visibility = 'private' AND ${HELD_SQL}
            AND EXISTS (SELECT 1 FROM dataset_migrations m
                         WHERE m.dataset_id = ?1 AND m.rollback_at IS NOT NULL AND m.rolled_back_at IS NULL)`,
      )
      .bind(datasetId, hold.lease),
    [
      db
        .prepare(
          `UPDATE dataset_migrations SET returning_at = datetime('now'), ${NOT_STOPPED_SQL}
            WHERE dataset_id = ? AND changes() > 0`,
        )
        .bind(datasetId),
    ],
  );
  if (!closed) throw new Error("its row changed meanwhile");
  const now = (await readMove(db, datasetId)) as Move;
  return waiting(
    "return",
    now.return_from,
    `Its public place is private again, and it takes no uploads now. ${SESSIONS}`,
  );
}

/** Copy back until nothing is new, record the public place, and take the row to `public`. */
async function copyBack(work: Work): Promise<Said> {
  const { call, move, hold } = work;
  const { env, datasetId } = call;
  const db = env.DB;
  const run = moveRun(env, datasetId, "back", "returning", hold);
  // Private files are about to be copied to a place that only this entry closes.
  if (await holdEntry(env, datasetId)) await proveOldPlacePrivate(env, run.io, datasetId);
  const uuid = await promoteMarker(run);
  const from = progressOf(move, "return")?.cursor ?? FIRST_CURSOR;
  const { done, cursor } = await copyStagedFiles(run, from);
  const kept = run.old?.kept;
  if (kept !== undefined && kept.count > 0) {
    // From the start again: a pass that is over does not come back to them.
    await saveProgress(db, hold, { at: "return", cursor: FIRST_CURSOR });
    throw new FilesKept(
      kept,
      "were stored at its public place after they had been copied from there, and are not what prepublish/ has. They were not replaced",
    );
  }
  await saveProgress(db, hold, { at: "return", cursor: done ? FIRST_CURSOR : cursor });
  if (!done) {
    return {
      state: "more",
      step: "return",
      message: `Copying back and comparing, pass ${cursor.pass}: ${cursor.objects} files done.`,
      progress: copied(cursor),
    };
  }
  await assertAllCovered(env, run);
  const turn = () => rowToPublic(work, "returning", `${NO_ARCHIVE_SQL},`);
  await recordAndTurn(work, await annexedDataset(run, uuid), run.destination, turn);
  return { ...takenBack(), progress: copied(cursor) };
}

const JOBS =
  "A job that began before it was taken back may still write under prepublish/ for some hours, so the copy there has to stay.";

/**
 * After the move was taken back: whether a person may delete what stayed under `prepublish/`. Not before every job
 * is over that may have asked for that place, and not while a file there has other bytes than its counterpart, or
 * none: it may be the only one of its kind; and not while origin's git-annex branch sends clones there, which a
 * push from a clone made during the move can bring back. With `execute` the public place is recorded again. It
 * changes nothing else, and deletes nothing.
 */
async function leftover(call: MigrationCall, move: Move, execute: boolean): Promise<Said> {
  const { env, datasetId, request } = call;
  if (!move.leftover_now) return waiting("leftover", move.leftover_from, JOBS);
  const { source, destination } = migrationRoots(datasetId);
  const run = new BoundedRun(s3OptionsFromEnv(env), copyLimits(env));
  const from = decoded(request.continuation, checkContinuationSchema);
  const cursor =
    from?.checking === `leftover ${datasetId}`
      ? from.cursor
      : { after: null, objects: 0, bytes: 0 };
  const kept: KeptFiles<KeptBecause> = { count: 0, files: [] };
  const forEachFile = atMostAtOnce(copyLimits(env).inFlight);
  for (let more = true; more && !run.spent; ) {
    const page = await listObjectsAfter(run.io, destination, cursor.after, FILES_AT_ONCE);
    run.moved = true;
    const verdicts = await judgeStaged(
      run.io,
      { source: destination, destination: source },
      0,
      page.objects,
      cursor.after,
      forEachFile,
      { locked: false, knownBytes: async () => false },
    );
    page.objects.forEach((file, i) => {
      cursor.after = file.key;
      cursor.objects += 1;
      cursor.bytes += file.size;
      const verdict = verdicts[i];
      // One that changed while it was looked at is still being written.
      if (verdict) keep(kept, file, verdict === "gone" ? "differs" : verdict);
    });
    more = page.more;
    if (!more && kept.count === 0) {
      const repo = move.github_repo?.split("/")[1];
      if (!repo) throw new Refused("not_movable", "it has no repository");
      const dataset = await annexedAt(run.io, source);
      const pat = await getDatasetsToken(env);
      if ((await checkRecordedPlace(repo, pat, dataset, source)) === "elsewhere") {
        if (!execute) {
          return wouldBe(
            "record",
            "Its git-annex branch names prepublish/ again, from a clone made during the move, so do not delete the copy there. The public place would be recorded once more.",
          );
        }
        await leased(call, move, async ({ hold }) => {
          await hold.check();
          await recordPlace(repo, pat, dataset, source);
          return takenBack();
        });
      }
      return {
        state: "done",
        step: "leftover",
        message: `Every file under prepublish/ has one with the same bytes at its public place (${cursor.objects} looked at), so a person may delete that copy: ${RUNBOOK}.`,
        progress: { files: cursor.objects, bytes: cursor.bytes },
      };
    }
  }
  if (kept.count > 0) {
    throw new FilesKept(
      kept,
      "under prepublish/ are not at its public place with the same bytes. Do not delete that copy",
    );
  }
  return {
    state: "more",
    step: "leftover",
    message: `Comparing what stayed under prepublish/: ${cursor.objects} files done.`,
    continuation: encodeContinuation({ checking: `leftover ${datasetId}`, cursor }),
    progress: { files: cursor.objects, bytes: cursor.bytes },
  };
}

const ioOf = (env: Bindings): S3Io => ({ options: s3OptionsFromEnv(env), onRequest: () => {} });
