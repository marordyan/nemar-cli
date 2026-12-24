/**
 * The files of a dataset, worked through in many lanes at once (ADR 0195, #3343). A lane is a range of keys of one
 * folder; the lanes of a folder cover every key there can be, so a file that arrives while they are worked on is in
 * one of them. What is done to a file is `promotion-copy.ts`'s, and what D1 knows of a run is
 * `copy-lanes-record.ts`'s. This is who does it, and when.
 *
 * ONE MESSAGE ON THE QUEUE IS ONE TURN OF ONE LANE ({@link handleCopyLaneMessage}): take its lease, work for a
 * bounded time, record how far it got, and send it again when it is not done. The call that finishes the last lane
 * of a pass begins the next pass. So once the first messages are sent nobody has to wait for a run, and it goes on
 * when the approval that began it has gone away.
 *
 * AN APPROVAL WAITS AND REPORTS ({@link driveStage}). It begins the run, lists the files as far as one call can,
 * and sends the lanes; or, for a dataset that is no more than one lane's work, does them itself. It sends them
 * again when nobody has worked on the run for two minutes: a call that is only slow renews its lease, one that is
 * dead does not.
 *
 * A message that comes twice, late or for a run that is over does no harm: it finds the lane done, held, or gone.
 *
 * THE MOVE OF A PRIVATE DATASET (`dataset-migration.ts`) copies its files in the same way, as a run of another
 * kind: {@link runOf} is what differs. The command that an administrator repeats is to it what an approval is to a
 * publication, and "approval" below means either.
 *
 * WHAT A PASS PROVES IS UNCHANGED. The run of a copy is over when every lane of one pass has found nothing to copy.
 *
 * Words that are logged or answered never hold a key; a {@link LaneStop} has it as a field.
 */

import {
  annexMarkerKey,
  migrationRoots,
  objectsPrefix,
  promotionRoots,
} from "../../../shared/storage-location.js";
import { SUBREQUESTS_PER_INVOCATION } from "../lib/invocation-budget.js";
import { recordQueueMessageFailure } from "../middleware/server-errors.js";
import type { Bindings } from "../types/bindings.js";
import {
  LANE_TRIES,
  LEASE_SECONDS,
  type Lane,
  LaneHold,
  LaneLost,
  type LaneProgress,
  type LaneRef,
  type LaneRun,
  type LaneStage,
  type LaneStop,
  MAX_STOPS,
  PLAN_LANE,
  type RunKind,
  beginRun,
  callOffMove,
  claimResend,
  endPass,
  forgetUnwanted,
  freeLanes,
  goOn,
  laneState,
  lookAgain,
  markSent,
  markTold,
  readRun,
  stopOf,
  takeLane,
} from "./copy-lanes-record.js";
import { testS3EndpointOverride } from "./environment.js";
import { copiesOf } from "./migration-record.js";
import { PrepublishNotPrivateError, assertPrepublishPrivate } from "./prepublish.js";
import {
  COPY_LIMITS,
  type CopyLimits,
  CopyRun,
  MOVE,
  PROMOTED_FOLDERS,
  PROMOTION,
  type PromotedFolder,
  PromotionStop,
  checkRange,
  copyRange,
  lockAt,
  upTo,
} from "./promotion-copy.js";
import { type Patience, listObjectsAfter } from "./s3-object-copy.js";
import { s3OptionsFromEnv } from "./s3.js";
import { notifyStoragePolicyAlert } from "./storage-policy-alert.js";

/** Stable log tag of everything this module logs. */
const TAG = "[copy-lanes]";

/** How the work is divided, and how long anybody waits. */
export interface LaneLimits {
  /** A lane is closed after this many files, or this many bytes, whichever is first. */
  files: number;
  bytes: number;
  /** What one turn on the queue may take: no new work is begun after either. */
  turnMs: number;
  turnRequests: number;
  /** How often a call that works on a lane says so. */
  beatMs: number;
  /** How long an approval waits for progress, and how often it looks. */
  waitMs: number;
  pollMs: number;
  /** The first wait after S3 said 503, and after a turn that failed; each later one is longer. */
  retryMs: number;
}

/**
 * A lane is about a minute's work: 1,000 files at 27 a second, or 100 GB in a few turns. A turn has a whole
 * invocation to itself, and its limit on requests keeps it inside both allowances of one. The one on D1 queries is
 * the nearer: a file that is replaced costs one query and as few as three requests (`invocation-budget.ts`).
 */
export const LANE_LIMITS: LaneLimits = {
  files: 1000,
  bytes: 100 * 1000 ** 3,
  turnMs: 45_000,
  turnRequests: SUBREQUESTS_PER_INVOCATION / 4,
  beatMs: 30_000,
  waitMs: 10_000,
  pollMs: 1000,
  retryMs: 500,
};

/**
 * Files or parts under way at once in a lane. A Worker may hold six connections, and it is not established whether a
 * D1 query waits behind them: the sixth is left free, so that the lease can always be renewed.
 */
export const LANE_IN_FLIGHT = 5;

/** {@link COPY_LIMITS} and {@link LANE_LIMITS}, or what a test puts in their place: only beside its own S3. */
function limitsOf(env: Bindings): { copy: CopyLimits; lanes: LaneLimits } {
  const given =
    testS3EndpointOverride(env) === undefined || !env.PROMOTION_TEST_LIMITS
      ? {}
      : (JSON.parse(env.PROMOTION_TEST_LIMITS) as Partial<CopyLimits> & {
          lanes?: Partial<LaneLimits>;
        });
  const { lanes, ...copy } = given;
  const inLane = { ...COPY_LIMITS, inFlight: LANE_IN_FLIGHT };
  return { copy: { ...inLane, ...copy }, lanes: { ...LANE_LIMITS, ...lanes } };
}

/** Requests to S3 are asked again up to 8 times, for about a minute in all. */
const S3_TRIES = 8;
const S3_LONGEST_PAUSE_MS = 15_000;
/** The first and the longest wait of a lane whose turn failed. Shorter than the wait for a quiet run. */
const TURN_PAUSE_SECONDS = 5;
const TURN_LONGEST_PAUSE_SECONDS = 60;

/** Between half of a time and all of it, so that calls refused together do not come back together. */
const about = (value: number): number => value * (0.5 + Math.random() / 2);

const patience = (at: LaneProgress, firstMs: number): Patience => ({
  tries: S3_TRIES,
  pauseMs: (attempt) => about(Math.min(firstMs * 2 ** (attempt - 1), S3_LONGEST_PAUSE_MS)),
  onRetry: () => {
    at.retries += 1;
  },
});

// --- The work of one lane ---------------------------------------------------------------------------

/** What a stage works through: for each folder its name in a lane's row and the prefix of its keys. */
function foldersOf(stage: LaneStage, run: CopyRun): Array<{ name: string; prefix: string }> {
  switch (stage) {
    case "check":
      // Every file of the staged storage, in a folder that a promotion knows or not.
      return [{ name: "", prefix: run.source }];
    case "copy":
      return PROMOTED_FOLDERS.map(({ name, prefix }) => ({ name, prefix: prefix(run.source) }));
    case "lock":
      return [{ name: "objects", prefix: objectsPrefix(run.destination) }];
  }
}

/** How far the listing that makes the lanes is, and the lane it has open. Kept as that lane's cursor. */
interface PlanCursor {
  folder: number;
  /** The last key that was listed. */
  listed: string | null;
  /** The lane that is open: what it begins after, and what is in it. */
  from: string | null;
  files: number;
  bytes: number;
  /** The number of the last lane that was closed. */
  closed: number;
}

const FIRST_PLAN: PlanCursor = {
  folder: 0,
  listed: null,
  from: null,
  files: 0,
  bytes: 0,
  closed: PLAN_LANE,
};

const planOf = (cursor: string | null): PlanCursor =>
  cursor === null ? FIRST_PLAN : (JSON.parse(cursor) as PlanCursor);

/**
 * List the files and close a lane whenever one is full. The bounds are keys that were listed, because keys sort by
 * backend and size and cannot be divided by reckoning. The first lane of a folder has no beginning and the last no
 * end, and a lane is closed only when a key follows it, so every folder has a last one, an empty folder too.
 */
async function listLanes(run: CopyRun, hold: LaneHold, limits: LaneLimits): Promise<boolean> {
  const folders = foldersOf(hold.lane.stage, run);
  const uncounted = hold.lane.stage === "lock" ? null : annexMarkerKey(run.source);
  const plan = { ...planOf(hold.at.after) };
  while (plan.folder < folders.length) {
    if (run.spent) return false;
    const { name, prefix } = folders[plan.folder] as { name: string; prefix: string };
    const page = await listObjectsAfter(run.io, prefix, plan.listed);
    const next = { ...hold.at };
    const first = plan.closed + 1;
    const closed: Array<Pick<Lane, "lane" | "folder" | "after_key" | "until_key">> = [];
    const close = (until: string | null) => {
      plan.closed += 1;
      closed.push({ lane: plan.closed, folder: name, after_key: plan.from, until_key: until });
      Object.assign(plan, { from: until, files: 0, bytes: 0 });
    };
    for (const { key, size } of page.objects) {
      if (plan.files >= limits.files || plan.bytes >= limits.bytes) close(plan.listed);
      plan.listed = key;
      plan.files += 1;
      plan.bytes += size;
      if (key === uncounted) continue;
      next.objects += 1;
      next.bytes += size;
    }
    if (!page.more) {
      close(null);
      plan.folder += 1;
      plan.listed = null;
    }
    next.after = JSON.stringify(plan);
    await hold.addLanes(next, first, closed);
    run.moved = true;
  }
  return true;
}

/** Lock every object of a lane's range that is there now, as `applyObjectLockBatch` does it for a page. */
async function lockRange(run: CopyRun, at: LaneProgress, until: string | null): Promise<boolean> {
  for (;;) {
    if (run.spent) return false;
    const page = upTo(
      until,
      await listObjectsAfter(run.io, objectsPrefix(run.destination), at.after),
    );
    for (let next = 0; next < page.objects.length; next += run.limits.inFlight) {
      if (run.spent) return false;
      run.moved = true;
      const group = page.objects.slice(next, next + run.limits.inFlight);
      const refused = await Promise.all(group.map(({ key }) => lockAt(run, key, null)));
      refused.forEach((status, i) => {
        if (status === null) return;
        const key = group[i]?.key ?? null;
        throw new PromotionStop("objects", key, `an object was not locked (${status})`, true);
      });
      at.after = group.at(-1)?.key ?? at.after;
      at.objects += group.length;
      at.bytes += group.reduce((sum, { size }) => sum + size, 0);
    }
    if (!page.more) return true;
  }
}

/** Work on a lane until it is done or the call is spent. False for the second. */
async function work(run: CopyRun, hold: LaneHold, limits: LaneLimits): Promise<boolean> {
  const { lane, at } = hold;
  if (lane.lane === PLAN_LANE) return listLanes(run, hold, limits);
  switch (lane.stage) {
    case "check":
      return checkRange(run, at, lane.until_key);
    case "copy":
      return copyRange(
        run,
        lane.folder as PromotedFolder,
        Object.assign(at, { pass: lane.pass }),
        lane.until_key,
      );
    case "lock":
      return lockRange(run, at, lane.until_key);
  }
}

// --- One turn ---------------------------------------------------------------------------------------

/** What a call may still spend. */
export interface CallBudget {
  until: number;
  requests: number;
}

/** `made` is the first lane that a turn of the listing has made, if it made any. */
type Turn =
  /** Nobody may work on it now: done, held, of another pass, or its run is over, stopped or not wanted. */
  | { kind: "not-taken" }
  | { kind: "done" | "more"; stopped: boolean; made: number }
  /** It failed, and is worth another try after `delaySeconds`. */
  | { kind: "again"; stopped: boolean; made: number; delaySeconds: number }
  | { kind: "stopped" };

/** What a failed turn is told as, by the run that it stops. */
function stopFor(lane: Lane, err: unknown): LaneStop {
  const stop = err instanceof PromotionStop ? err : null;
  return {
    phase: stop?.phase ?? (lane.lane === PLAN_LANE ? "counting" : lane.folder || "objects"),
    key: stop?.key ?? null,
    reason: stop?.reason ?? (err instanceof Error ? err.message : String(err)),
    retry: stop?.retry ?? true,
    needs: stop?.needs ?? null,
  };
}

/**
 * The copying of a lane's turn, by what its run is for: which way the files go, what a copy has to show, and what the
 * dataset's row says for as long as a file at the destination may be replaced.
 */
function runOf(
  env: Bindings,
  { kind, dataset_id, run_id }: Lane,
  hold: LaneHold,
  limits: CopyLimits,
): CopyRun {
  const move = kind === "move";
  const { source, destination } = move ? migrationRoots(dataset_id) : promotionRoots(dataset_id);
  const location = move ? "migrating" : "promoting";
  return new CopyRun(
    s3OptionsFromEnv(env),
    source,
    destination,
    hold.ledger(),
    limits,
    async () => {
      const row = await env.DB.prepare(
        "SELECT storage_location, visibility FROM datasets WHERE dataset_id = ?",
      )
        .bind(dataset_id)
        .first<{ storage_location: string; visibility: string }>();
      return row?.storage_location === location && (!move || row.visibility === "private");
    },
    move ? MOVE : PROMOTION,
    move
      ? {
          copies: copiesOf(env.DB, dataset_id, run_id),
          back: false,
          kept: { count: 0, files: [] },
        }
      : null,
  );
}

/**
 * Private files are about to be written under `prepublish/`, by a call that nobody waits for and that may come long
 * after the command that began the run: so it is proven private anew, as each call of the command does it. When it is
 * shown to be open the administrators are told, because nobody may be waiting.
 */
async function provePrivate(env: Bindings, run: CopyRun): Promise<void> {
  try {
    await assertPrepublishPrivate(run.options);
  } catch (err) {
    if (!(err instanceof PrepublishNotPrivateError)) throw err;
    if (err.exposed) {
      await notifyStoragePolicyAlert(env, { condition: "prepublish_exposed", reason: err.reason });
    }
    throw new PromotionStop("objects", null, err.message, !err.exposed, err);
  }
}

/**
 * Take a lane for one turn and work on it as long as `budget` allows. `proven` when this call has just shown that the
 * destination of a move is private.
 */
async function takeTurn(
  env: Bindings,
  ref: LaneRef,
  budget: CallBudget,
  proven: boolean,
): Promise<Turn> {
  const { copy, lanes: limits } = limitsOf(env);
  const lane = await takeLane(env.DB, ref);
  if (lane === null) return { kind: "not-taken" };
  const isMove = lane.kind === "move";
  const hold = new LaneHold(
    env.DB,
    lane,
    {
      after: lane.cursor ?? lane.after_key,
      objects: lane.objects,
      bytes: lane.bytes,
      changed: lane.changed,
      retries: lane.retries,
    },
    isMove ? () => run.rememberCompared() : null,
  );
  const run = runOf(env, lane, hold, {
    ...copy,
    callMs: Math.max(0, budget.until - Date.now()),
    requests: budget.requests,
  });
  const made = lane.lane === PLAN_LANE ? planOf(lane.cursor).closed + 1 : 0;
  const fail = async (stop: LaneStop): Promise<Turn> => {
    let how = "failed";
    try {
      const { stopped, tries } = await hold.release({ failed: stop });
      if (!stop.retry || tries >= LANE_TRIES) {
        how = "stopped";
        return { kind: "stopped" };
      }
      const pause = TURN_PAUSE_SECONDS * 2 ** (tries - 1);
      const delaySeconds = Math.ceil(about(Math.min(pause, TURN_LONGEST_PAUSE_SECONDS)));
      return { kind: "again", stopped, made, delaySeconds };
    } finally {
      console.error(
        `${TAG} ${lane.dataset_id}: ${lane.stage} lane ${lane.lane}, pass ${lane.pass}, ${how} at ${stop.phase}: ${stop.reason}`,
      );
    }
  };
  if (lane.tries >= LANE_TRIES) {
    const reason = `its copying was cut off or failed ${lane.tries} times in a row`;
    return fail(stopFor(lane, new Error(reason)));
  }

  run.io.beforeWrite = () => hold.still();
  run.io.patience = patience(hold.at, limits.retryMs);

  // Also while one copy of 5 GiB is waited for: that is slow, and not dead.
  const beat = setInterval(() => {
    hold.check().catch((err) => {
      // Lost, which the next write finds; or D1 did not answer, and the lease has time for more beats.
      if (!(err instanceof LaneLost))
        console.warn(`${TAG} ${lane.dataset_id}: a beat failed:`, err);
    });
  }, limits.beatMs);
  // A lane that is lost: whoever calls a move off waits until each has ended, and by now nothing is under way here.
  const lostIt = async (): Promise<Turn> => {
    if (isMove) {
      await hold.letGo().catch((err) => {
        console.warn(`${TAG} ${lane.dataset_id}: a lost lane keeps its lease until it ends:`, err);
      });
    }
    return { kind: "not-taken" };
  };
  try {
    if (isMove && !proven) await provePrivate(env, run);
    const done = await work(run, hold, limits);
    clearInterval(beat);
    const kind = done ? "done" : "more";
    return { kind, made, ...(await hold.release(kind)) };
  } catch (err) {
    clearInterval(beat);
    const lost = err instanceof LaneLost || (err instanceof Error && err.cause instanceof LaneLost);
    if (lost) return lostIt();
    try {
      return await fail(stopFor(lane, err));
    } catch (gone) {
      if (gone instanceof LaneLost) return lostIt();
      throw gone;
    }
  } finally {
    clearInterval(beat);
    budget.requests -= run.requests;
  }
}

// --- The queue --------------------------------------------------------------------------------------

/** What is on the queue: which lane to take a turn of. */
export interface CopyLaneMessage extends LaneRef {
  kind: "copy-lane";
}

export function isCopyLaneMessage(body: unknown): body is CopyLaneMessage {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Record<string, unknown>;
  return (
    b.kind === "copy-lane" &&
    typeof b.dataset_id === "string" &&
    typeof b.run_id === "string" &&
    Number.isSafeInteger(b.pass) &&
    Number.isSafeInteger(b.lane)
  );
}

const messageOf = ({ dataset_id, run_id, pass, lane }: LaneRef): CopyLaneMessage => ({
  kind: "copy-lane",
  dataset_id,
  run_id,
  pass,
  lane,
});

/** Messages in one `sendBatch`, as Cloudflare allows. */
const SEND_AT_ONCE = 100;

function queueOf(env: Bindings): Queue {
  if (!env.COPY_LANES) throw new Error("the queue for copying is not bound");
  return env.COPY_LANES;
}

/** Put the free lanes of a run on the queue, from lane `from` on. */
async function sendLanes(
  env: Bindings,
  run: Pick<LaneRun, "dataset_id" | "run_id">,
  from = PLAN_LANE,
): Promise<void> {
  const lanes = await freeLanes(env.DB, run, from);
  for (let i = 0; i < lanes.length; i += SEND_AT_ONCE) {
    await queueOf(env).sendBatch(
      lanes.slice(i, i + SEND_AT_ONCE).map((lane) => ({ body: messageOf(lane) })),
    );
  }
  if (lanes[0]) await markSent(env.DB, lanes[0]);
}

/** {@link endPass}, with the one line of a pass that is over. */
async function endPassOf(env: Bindings, run: LaneRun): Promise<"ended" | "next" | null> {
  const how = await endPass(env.DB, run);
  if (how !== null) {
    console.log(
      `${TAG} ${run.dataset_id}: ${run.kind === "move" ? "move " : ""}${run.stage} pass ${run.pass} over: ${run.objects} files, ${run.bytes} bytes, ${run.changed} copied or changed, ${run.seconds} s, ${run.lanes} lanes, ${run.retries} retries${how === "ended" ? "; the last one" : ""}`,
    );
  }
  return how;
}

/**
 * Do what a run needs after a lane of it was done: end its pass when that was the last one, and send the lanes of a
 * new pass. Also when the call that should have done so was cut off, so every message that finds its lane done
 * asks. It may be asked any number of times.
 *
 * `gaveBack` when this call had a lane that is not done and that no message names, or made lanes: another call may
 * have sent the free lanes while it did, and not those. Then the free ones are sent again.
 */
async function carryOn(
  env: Bindings,
  datasetId: string,
  runId: string,
  gaveBack = false,
): Promise<LaneRun | null> {
  let run = await readRun(env.DB, datasetId);
  if (run?.run_id === runId && run.undone === 0 && (await endPassOf(env, run)) !== null) {
    run = await readRun(env.DB, datasetId);
  }
  if (run?.run_id !== runId) return null;
  if (run.wanted === 0) {
    // Denied, withdrawn, taken back, or published by another way: nobody will ask for the result.
    await forgetUnwanted(env.DB, run);
    return null;
  }
  const going = run.done_at === null && run.stopped_at === null;
  if (going && run.undone > 0 && (run.sent_at === null || gaveBack)) await sendLanes(env, run);
  return run;
}

/** Wait before a message is delivered again after an error that is not the lane's, such as D1 being away. */
const ERROR_RETRY_SECONDS = 30;

/**
 * Must match `max_retries` of the consumer in wrangler-sccn.toml (production and dev). `attempts` is 1 on the first
 * delivery, so a retry that is asked for on the one after these goes to the dead-letter queue.
 */
export const LANE_MESSAGE_RETRIES = 20;

/**
 * One turn of the lane a message names. Every message is acknowledged or retried here.
 *
 * Retried is only what may otherwise be lost with nobody waiting for the run: a message whose handling threw, one
 * that did not get its lane and finds it free, and one delivered AGAIN that finds its lane held. The first delivery of that one was cut off, and the lease it
 * finds can be its own, which ends by itself. On a first delivery a held lane has another message at work, and
 * this one is a duplicate.
 *
 * On its last delivery a retry puts it on the dead-letter queue, which nothing reads. That is said once, by one line
 * and one point of the error record (ADR 0151), and the lane waits for an approval to send it again.
 */
export async function handleCopyLaneMessage(
  message: Message<CopyLaneMessage>,
  env: Bindings,
  queue: string,
): Promise<void> {
  const ref = message.body;
  const last = message.attempts > LANE_MESSAGE_RETRIES;
  const retry = (delaySeconds: number) => {
    message.retry({ delaySeconds });
    if (!last) return;
    // Stable tag: alert on "[copy-lanes] message given up".
    console.error(
      `${TAG} message given up: ${ref.dataset_id}, lane ${ref.lane} of pass ${ref.pass}, after ${message.attempts} deliveries`,
    );
    recordQueueMessageFailure(env, queue, "queue-give-up");
  };
  try {
    const { lanes: limits } = limitsOf(env);
    const budget = { until: Date.now() + limits.turnMs, requests: limits.turnRequests };
    const turn = await takeTurn(env, ref, budget, false);
    if (ref.lane === PLAN_LANE) {
      // The lanes a listing has made are sent after each turn of it, and not when it ends. All of them when a turn
      // may have ended without that: this message was delivered before, or it finds the listing done.
      if (message.attempts > 1 || turn.kind === "not-taken") {
        await sendLanes(env, ref, PLAN_LANE + 1);
      } else if ("made" in turn && !turn.stopped) {
        await sendLanes(env, ref, turn.made);
      }
    }
    if (turn.kind === "more" && !turn.stopped) await queueOf(env).send(messageOf(ref));
    if (turn.kind === "again" && !turn.stopped) {
      await queueOf(env).send(messageOf(ref), { delaySeconds: turn.delaySeconds });
    }
    if (turn.kind === "done" || turn.kind === "not-taken") {
      const run = await carryOn(env, ref.dataset_id, ref.run_id);
      if (turn.kind === "not-taken" && run !== null) {
        const lane = await laneState(env.DB, ref);
        if (lane === "held" && message.attempts > 1) {
          return retry(LEASE_SECONDS);
        }
        // Let go by this very call, whose answer from D1 was lost, or by another a moment ago: it may be that nobody
        // sends it.
        const going = run.done_at === null && run.stopped_at === null;
        if (lane === "free" && going) return retry(TURN_PAUSE_SECONDS);
      }
    }
    message.ack();
  } catch (err) {
    console.error(
      `${TAG} ${ref.dataset_id}: lane ${ref.lane} of pass ${ref.pass} (attempt ${message.attempts}):`,
      err,
    );
    retry(ERROR_RETRY_SECONDS);
    if (!last) recordQueueMessageFailure(env, queue, "queue-retry");
  }
}

// --- An approval -------------------------------------------------------------------------------------

/** What an approval asks for. */
export interface StageCall {
  env: Bindings;
  datasetId: string;
  /** For a move, this call has proven that `prepublish/` is private. */
  kind: RunKind;
  stage: LaneStage;
  /** The run's id, for a stage whose run has a record of its own; without it a new one is made up. */
  runId?: string;
  /** For a move, the lease by which this call holds it: without it no run is begun. */
  lease?: string;
  /** The publication request it is for, when only that one's run will do. */
  requestId: number | null;
  /**
   * The run that this caller was told of before, or null for one who starts anew. What stopped it is new to them if
   * nobody has said it yet. To anybody else it is not: they approve again because they know, or to find out, and the
   * run goes on.
   */
  follows: string | null;
  /** What this call may do itself, shared by the stages it goes through. */
  budget: CallBudget;
}

interface Amount {
  objects: number;
  bytes: number;
}

export type StageOutcome =
  | { kind: "done"; runId: string; pass: number; done: Amount }
  | { kind: "more"; runId: string; pass: number; done: Amount; total: Amount | null }
  /** `gaveUp` after {@link MAX_STOPS} stops in a row without progress: then nobody is to ask again by itself. */
  | {
      kind: "stopped";
      runId: string;
      stop: LaneStop;
      gaveUp: boolean;
      done: Amount;
      total: Amount | null;
    }
  /** The run is over by another call, or not wanted any more: the dataset's row says which. */
  | { kind: "gone" };

/** What one approval may do of the copying itself. */
export const callBudget = (env: Bindings): CallBudget => {
  const { copy } = limitsOf(env);
  return { until: Date.now() + copy.callMs, requests: copy.requests };
};

const spent = (budget: CallBudget) => budget.requests <= 0 || Date.now() >= budget.until;

/** Whether a whole run is no more than one lane's work, so that one call may do it. */
const isSmall = (run: LaneRun, { files, bytes }: LaneLimits, folders: number): boolean =>
  run.planned === 1 &&
  run.lanes <= folders &&
  run.planned_objects <= files &&
  run.planned_bytes <= bytes;

/**
 * Work on the lanes of a run in this call, pass after pass, until it is over, stopped, or the call is spent. Whether
 * it let one go that is not done.
 */
async function workHere(
  env: Bindings,
  runId: string,
  datasetId: string,
  budget: CallBudget,
): Promise<boolean> {
  for (;;) {
    const lanes = await freeLanes(env.DB, { dataset_id: datasetId, run_id: runId });
    if (lanes.length === 0) {
      const run = await readRun(env.DB, datasetId);
      if (run?.run_id !== runId || (await endPassOf(env, run)) !== "next") return false;
      continue;
    }
    for (const lane of lanes) {
      if (spent(budget)) return false;
      const turn = await takeTurn(env, lane, budget, true);
      if (turn.kind === "more" || turn.kind === "again") return true;
      if (turn.kind !== "done" || turn.stopped) return false;
    }
  }
}

/**
 * Go on with one stage of a dataset's publication, or with the copying of its move, and say how it stands: begin its
 * run or join the one that is under way, see to it that somebody works on every lane, and wait a little for news.
 */
export async function driveStage(call: StageCall): Promise<StageOutcome> {
  const { env, datasetId, kind, stage, budget } = call;
  const { lanes: limits } = limitsOf(env);
  const db = env.DB;
  const read = () => readRun(db, datasetId);

  let run = await read();
  const joins = (r: LaneRun | null): r is LaneRun =>
    r !== null &&
    r.kind === kind &&
    r.stage === stage &&
    r.stale === 0 &&
    r.request_id === call.requestId &&
    (call.runId === undefined || r.run_id === call.runId);
  const tell = async (r: LaneRun, stop: LaneStop): Promise<StageOutcome> => {
    await markTold(db, r);
    const gaveUp = stop.retry && r.stops >= MAX_STOPS;
    return { kind: "stopped", runId: r.run_id, stop, gaveUp, ...amounts(r) };
  };

  const stop = joins(run) ? stopOf(run) : null;
  // One who starts anew has every try again; one who follows the run has those that are left.
  const anew = call.follows === null;
  let resumed = false;
  if (joins(run) && stop !== null) {
    if (run.run_id === call.follows && run.stopped_told === 0) return tell(run, stop);
    if (stage !== "check") {
      await goOn(db, run, anew);
      resumed = true;
    }
  }
  if (!joins(run) || (stop !== null && stage === "check")) {
    // A check that found something begins again: what it stopped at has been sent again since, or something else.
    const runId = call.runId ?? crypto.randomUUID();
    const stops = joins(run) && !anew ? run.stops : 0;
    const { requestId, lease = null } = call;
    const next = { datasetId, runId, kind, stage, requestId, stops, lease };
    await beginRun(db, next, run?.run_id ?? null);
  }
  run = await read();
  if (joins(run) && run.aged === 1) {
    await lookAgain(db, run);
    run = await read();
  }
  if (!joins(run)) return { kind: "gone" };
  const { run_id: runId } = run;

  if (run.done_at === null && run.sent_at === null && (run.held === 0 || resumed)) {
    // Nobody was asked to work on it yet: this call lists the files, and does them too when they are few. After a
    // stop a lane may still be held, by a call that has not come to its end; the others have to be sent.
    let gaveBack = false;
    if (run.planned === 0 && !spent(budget)) {
      const plan = { dataset_id: datasetId, run_id: runId, pass: run.pass, lane: PLAN_LANE };
      const turn = await takeTurn(env, plan, budget, true);
      gaveBack = turn.kind !== "not-taken";
      run = await read();
    }
    const folders = stage === "copy" ? PROMOTED_FOLDERS.length : 1;
    if (run !== null && isSmall(run, limits, folders)) {
      gaveBack = (await workHere(env, runId, datasetId, budget)) || gaveBack;
    }
    run = await carryOn(env, datasetId, runId, gaveBack);
  }

  for (const until = Date.now() + limits.waitMs; ; ) {
    run = await read();
    if (run?.run_id !== runId) return { kind: "gone" };
    if (run.wanted === 0) {
      // While lanes of a move that was called off are still at work, no other run of it is begun.
      if ((await forgetUnwanted(db, run)) || Date.now() >= until) return { kind: "gone" };
    } else {
      const why = stopOf(run);
      if (why !== null) return tell(run, why);
      if (run.done_at !== null) {
        return { kind: "done", runId, pass: run.pass, done: amounts(run).done };
      }
      // Every lane is done, and the call that did the last one was cut off before it could say so.
      if (run.undone === 0) await carryOn(env, datasetId, runId);
      else if (run.quiet === 1 && (await claimResend(db, run))) await sendLanes(env, run);
      if (Date.now() >= until) return { kind: "more", runId, pass: run.pass, ...amounts(run) };
    }
    await new Promise((resolve) => setTimeout(resolve, limits.pollMs));
  }
}

/**
 * End the copying of a dataset's move, because it is to be taken back: call its run off, and wait a little until no
 * lane is at work. How many still are; when it is none the run is forgotten. A lane finds out at its next beat, or
 * with its next record, and writes nothing after that; one whose call is dead counts until its lease has run out.
 */
export async function endMoveLanes(env: Bindings, datasetId: string): Promise<number> {
  const { lanes: limits } = limitsOf(env);
  await callOffMove(env.DB, datasetId);
  for (const until = Date.now() + limits.waitMs; ; ) {
    const run = await readRun(env.DB, datasetId);
    if (run === null || run.kind !== "move" || (await forgetUnwanted(env.DB, run))) return 0;
    if (Date.now() >= until) return Math.max(run.held, 1);
    await new Promise((resolve) => setTimeout(resolve, limits.pollMs));
  }
}

const amounts = (run: LaneRun): { done: Amount; total: Amount | null } => ({
  done: { objects: run.objects, bytes: run.bytes },
  total: run.planned === 1 ? { objects: run.planned_objects, bytes: run.planned_bytes } : null,
});
