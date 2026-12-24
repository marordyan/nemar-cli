/**
 * What D1 knows of files that are worked through in lanes (`copy_runs` and `copy_lanes`, migration 0215; ADR 0195,
 * #3343): how a run is divided, who works on which lane, and how a pass ends. `copy-lanes.ts` does the work.
 *
 * EVERY CHANGE IS ONE CONDITIONAL STATEMENT, or a batch whose first one is, because any number of calls work on a
 * run at a time and a message may come twice, late, or after its run was over. A time is compared by D1's own
 * clock, in the statement that uses it.
 */

import type { StorageLocation } from "../../../shared/storage-location.js";
import { OPEN_REQUEST_STATUSES_SQL } from "./approval-dispatch.js";
import {
  MAX_PASSES,
  MOVE,
  type MultipartCopy,
  type MultipartLedger,
  PROMOTION,
} from "./promotion-copy.js";

/**
 * How long a lane is held by a call that says nothing more. A call renews it while it works, also while it waits
 * for one large copy, so a lane whose lease ran out belongs to a call that is dead and not to one that is slow.
 */
export const LEASE_SECONDS = 120;

/** How old the proof of a lease may be, in milliseconds, for one more write: well under the lease. */
const SURE_MS = 60_000;

/** Turns of a lane that may fail in a row, or be cut off, before a person has to know. */
export const LANE_TRIES = 8;

/**
 * Stops in a row without progress after which an approval that only asks again is refused. The CLI calls again by
 * itself after a stop that may pass, and every answer in between lets it begin its own count anew.
 */
export const MAX_STOPS = 3;

/** How long nothing may move before the unfinished lanes are put on the queue again. */
const QUIET = "-2 minutes";

/** How long the look before a promotion counts once it is done: files can still be uploaded after it. */
const CHECK_HOLDS = "-15 minutes";

/**
 * How long the end of the copying counts. An upload session from before the promotion lives for up to two hours and
 * can still write, so an approval that comes later than this has every file looked at once more.
 */
const COPY_HOLDS = "-10 minutes";

/** The lane that lists the files and makes the others. */
export const PLAN_LANE = 0;

export type LaneStage = "check" | "copy" | "lock";

/** What a run is for: a publication, or the move of a private dataset to `prepublish/`. */
export type RunKind = "promotion" | "move";

/**
 * Over a `copy_runs r`: what it is for is still wanted. The row of the dataset is where the stage needs it, and the
 * publication request a check is for has not been denied or withdrawn. A move's run is the one that its record names,
 * and nobody has asked to take the move back.
 */
const WANTED_SQL = `EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = r.dataset_id AND CASE r.kind || ' ' || r.stage
    WHEN 'promotion check' THEN d.storage_location = 'prepublish' AND EXISTS (SELECT 1 FROM publication_requests q
      WHERE q.id = r.request_id AND q.status IN ${OPEN_REQUEST_STATUSES_SQL})
    WHEN 'promotion copy' THEN d.storage_location = 'promoting'
    WHEN 'promotion lock' THEN d.storage_location = 'public'
    WHEN 'move copy' THEN r.called_off_at IS NULL AND d.storage_location = 'migrating' AND d.visibility = 'private'
      AND EXISTS (SELECT 1 FROM dataset_migrations m WHERE m.dataset_id = r.dataset_id AND m.run_id = r.run_id)
    ELSE 0 END)`;

/** Over an unfinished `copy_runs` with run `?1`: every lane of it is done. */
const ALL_DONE_SQL = `EXISTS (SELECT 1 FROM copy_lanes l WHERE l.run_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM copy_lanes l WHERE l.run_id = ?1 AND l.done_at IS NULL)`;

const CHANGED_SQL = `EXISTS (SELECT 1 FROM copy_lanes l WHERE l.run_id = ?1 AND l.lane > ${PLAN_LANE} AND l.changed > 0)`;

const NOT_STOPPED_SQL = `stopped_at = NULL, stopped_phase = NULL, stopped_key = NULL, stopped_reason = NULL,
  stopped_retry = NULL, stopped_needs = NULL, stopped_told = 0`;

/** One lane, as the call that took it reads it. */
export interface Lane {
  run_id: string;
  lane: number;
  dataset_id: string;
  /** Its run's. */
  kind: RunKind;
  stage: LaneStage;
  pass: number;
  folder: string;
  after_key: string | null;
  until_key: string | null;
  cursor: string | null;
  objects: number;
  bytes: number;
  changed: number;
  retries: number;
  tries: number;
  multipart: string | null;
  lease: string;
}

/** What names a lane: all that a message says. */
export type LaneRef = Pick<Lane, "dataset_id" | "run_id" | "pass" | "lane">;

/** Why a run does not go on by itself. */
export interface LaneStop {
  phase: string;
  key: string | null;
  reason: string;
  /** Whether trying again may be enough. */
  retry: boolean;
  needs: string | null;
}

/** A run with what its lanes add up to. */
export interface LaneRun {
  dataset_id: string;
  run_id: string;
  kind: RunKind;
  stage: LaneStage;
  request_id: number | null;
  pass: number;
  sent_at: string | null;
  done_at: string | null;
  stopped_at: string | null;
  stopped_phase: string | null;
  stopped_key: string | null;
  stopped_reason: string | null;
  stopped_retry: number | null;
  stopped_needs: string | null;
  stopped_told: number;
  /** Stops in a row without progress, this one included; see {@link MAX_STOPS}. */
  stops: number;
  /** 1 while what it is for is still wanted. */
  wanted: number;
  /** 1 for a finished check that was done too long ago to count. */
  stale: number;
  /** 1 for a finished copy whose last pass ended too long ago to publish by ({@link lookAgain}). */
  aged: number;
  /** 1 once every file was listed, and then `planned_*` are the totals. */
  planned: number;
  planned_objects: number;
  planned_bytes: number;
  /** Lanes besides the listing's, and how many of all of them are not done, and are held by a live call. */
  lanes: number;
  undone: number;
  held: number;
  objects: number;
  bytes: number;
  changed: number;
  retries: number;
  seconds: number;
  /** 1 when nobody works on it and nothing has moved for {@link QUIET}. */
  quiet: number;
}

const RUN_SQL = `SELECT r.*, ${WANTED_SQL} AS wanted,
    r.stage = 'check' AND r.done_at IS NOT NULL AND r.done_at <= datetime('now', '${CHECK_HOLDS}') AS stale,
    r.stage = 'copy' AND r.done_at IS NOT NULL AND r.done_at <= datetime('now', '${COPY_HOLDS}') AS aged,
    COALESCE(p.done_at IS NOT NULL, 0) AS planned,
    COALESCE(p.objects, 0) AS planned_objects, COALESCE(p.bytes, 0) AS planned_bytes,
    COALESCE(s.lanes, 0) AS lanes, COALESCE(s.undone, 0) AS undone, COALESCE(s.held, 0) AS held,
    COALESCE(s.objects, 0) AS objects, COALESCE(s.bytes, 0) AS bytes,
    COALESCE(s.changed, 0) AS changed, COALESCE(s.retries, 0) AS retries,
    strftime('%s', 'now') - strftime('%s', r.pass_started_at) AS seconds,
    r.done_at IS NULL AND r.stopped_at IS NULL AND COALESCE(s.held, 0) = 0
      AND MAX(r.pass_started_at, COALESCE(r.sent_at, ''), COALESCE(s.moved_at, '')) <= datetime('now', '${QUIET}')
      AS quiet
  FROM copy_runs r
  LEFT JOIN copy_lanes p ON p.run_id = r.run_id AND p.lane = ${PLAN_LANE}
  LEFT JOIN (SELECT run_id, SUM(lane > ${PLAN_LANE}) AS lanes, SUM(done_at IS NULL) AS undone,
                    SUM(lease IS NOT NULL AND lease_until > datetime('now')) AS held,
                    SUM(CASE WHEN lane > ${PLAN_LANE} THEN objects END) AS objects,
                    SUM(CASE WHEN lane > ${PLAN_LANE} THEN bytes END) AS bytes,
                    SUM(CASE WHEN lane > ${PLAN_LANE} THEN changed END) AS changed,
                    SUM(retries) AS retries, MAX(moved_at) AS moved_at
               FROM copy_lanes WHERE dataset_id = ?1 GROUP BY run_id) s ON s.run_id = r.run_id
 WHERE r.dataset_id = ?1`;

/** The run of a dataset, or null when there is none. */
export const readRun = (db: D1Database, datasetId: string): Promise<LaneRun | null> =>
  db.prepare(RUN_SQL).bind(datasetId).first<LaneRun>();

export const stopOf = (run: LaneRun): LaneStop | null =>
  run.stopped_at === null
    ? null
    : {
        phase: run.stopped_phase ?? "objects",
        key: run.stopped_key,
        reason: run.stopped_reason ?? "it stopped",
        retry: run.stopped_retry === 1,
        needs: run.stopped_needs,
      };

/**
 * Begin a run, with the lane that lists its files, in the place of `replacing` (the run that was read, or null for
 * none). Of two calls that do so at a time one begins it, and the other finds that one's. `stops` is what it takes
 * over from the run in whose place it begins.
 *
 * A move's run is begun only by the call that holds the move, by its `lease`: one that was slower than that must not
 * put lanes to work behind a rollback that has just seen that there are none.
 */
export async function beginRun(
  db: D1Database,
  run: {
    datasetId: string;
    runId: string;
    kind: RunKind;
    stage: LaneStage;
    requestId: number | null;
    stops: number;
    lease: string | null;
  },
  replacing: string | null,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO copy_runs (dataset_id, run_id, kind, stage, request_id, started_at, pass_started_at, stops)
         SELECT ?1, ?2, ?7, ?3, ?4, datetime('now'), datetime('now'), ?6
          WHERE ?7 <> 'move' OR EXISTS (SELECT 1 FROM dataset_migrations m
                 WHERE m.dataset_id = ?1 AND m.run_id = ?2 AND m.lease = ?8)
         ON CONFLICT (dataset_id) DO UPDATE SET run_id = excluded.run_id, kind = excluded.kind,
           stage = excluded.stage, request_id = excluded.request_id, pass = 1,
           started_at = excluded.started_at, pass_started_at = excluded.pass_started_at,
           sent_at = NULL, done_at = NULL, called_off_at = NULL, stops = excluded.stops,
           ${NOT_STOPPED_SQL}
          WHERE copy_runs.run_id = ?5 AND copy_runs.run_id <> excluded.run_id`,
      )
      .bind(
        run.datasetId,
        run.runId,
        run.stage,
        run.requestId,
        replacing ?? "",
        run.stops,
        run.kind,
        run.lease,
      ),
    db
      .prepare(
        `DELETE FROM copy_lanes WHERE dataset_id = ?1
            AND run_id <> (SELECT run_id FROM copy_runs WHERE dataset_id = ?1)`,
      )
      .bind(run.datasetId),
    db
      .prepare(
        `INSERT OR IGNORE INTO copy_lanes (run_id, lane, dataset_id, stage, folder)
         SELECT run_id, ${PLAN_LANE}, dataset_id, stage, '' FROM copy_runs WHERE dataset_id = ?1 AND run_id = ?2`,
      )
      .bind(run.datasetId, run.runId),
  ]);
}

/**
 * The statements that forget a dataset's run: the last ones of a batch that deletes the dataset, or of one that uses
 * the run's result. For the second, `used` says of which kind and stage, and what the dataset's row says after it.
 */
export function forgetRunStatements(
  db: D1Database,
  datasetId: string,
  used?: { kind: RunKind; stage: LaneStage; now: StorageLocation },
): D1PreparedStatement[] {
  const when = used
    ? `EXISTS (SELECT 1 FROM copy_runs r JOIN datasets d ON d.dataset_id = r.dataset_id
        WHERE r.dataset_id = ?1 AND r.kind = '${used.kind}' AND r.stage = '${used.stage}'
          AND d.storage_location = '${used.now}')`
    : "1";
  return ["copy_lanes", "copy_runs"].map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE dataset_id = ?1 AND ${when}`).bind(datasetId),
  );
}

/** Forget one run, and no later one. */
export async function forgetRun(db: D1Database, run: Pick<LaneRun, "run_id">): Promise<void> {
  await db.batch(
    ["copy_lanes", "copy_runs"].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).bind(run.run_id),
    ),
  );
}

/**
 * Forget a run that is not wanted any more, and say whether it was. Not that of a move while a lane of it is held:
 * whoever takes the move back waits for that one, and has to see it. Both are asked by the statement that deletes,
 * because a move whose copying was begun anew since the caller read it has a run of the same id.
 */
export async function forgetUnwanted(
  db: D1Database,
  { run_id }: Pick<LaneRun, "run_id">,
): Promise<boolean> {
  const [forgotten] = await db.batch([
    db
      .prepare(
        `DELETE FROM copy_runs AS r WHERE r.run_id = ? AND NOT ${WANTED_SQL}
            AND (r.kind <> 'move' OR NOT EXISTS (SELECT 1 FROM copy_lanes l WHERE l.run_id = r.run_id
                  AND l.lease IS NOT NULL AND l.lease_until > datetime('now')))`,
      )
      .bind(run_id),
    db
      .prepare(
        `DELETE FROM copy_lanes WHERE run_id = ?1
            AND NOT EXISTS (SELECT 1 FROM copy_runs r WHERE r.run_id = ?1)`,
      )
      .bind(run_id),
  ]);
  return (forgotten?.meta.changes ?? 0) > 0;
}

/** Call off the run of a dataset's move, if there is one: no lane of it is taken or renewed after this. */
export async function callOffMove(db: D1Database, datasetId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE copy_runs SET called_off_at = datetime('now')
        WHERE dataset_id = ? AND kind = 'move' AND called_off_at IS NULL`,
    )
    .bind(datasetId)
    .run();
}

// --- One lane, by the call that holds it ------------------------------------------------------------

/** Another call has the lane by now, or its run is over or not wanted any more. Nothing more is written by this one. */
export class LaneLost extends Error {
  constructor() {
    super("another call works on these files by now, or nobody wants it done any more");
    this.name = "LaneLost";
  }
}

/** Over a `copy_lanes`: its run goes on, in the pass of this lane, and is still wanted. */
const RUNNING_SQL = `EXISTS (SELECT 1 FROM copy_runs r WHERE r.run_id = copy_lanes.run_id
    AND r.pass = copy_lanes.pass AND r.done_at IS NULL AND ${WANTED_SQL})`;

/** Over `copy_lanes`: lane `?2` of run `?1`, by the call that has lease `?3`. */
const HELD_SQL = "run_id = ?1 AND lane = ?2 AND lease = ?3";

/** As terms of a SET: how far the lane is. */
const PROGRESS_SQL = `moved_at = CASE WHEN cursor IS NOT ?4 THEN datetime('now') ELSE moved_at END,
  cursor = ?4, objects = ?5, bytes = ?6, changed = ?7, retries = ?8`;

const LEASE_SQL = `datetime('now', '+${LEASE_SECONDS} seconds')`;

/**
 * Take a lane for one turn, or null when it is done, held, of another pass, or its run is over, stopped or not
 * wanted. One whose lease ran out was cut off: that is a try, and what it had copied and not yet recorded makes
 * this pass one that copied something, so another has to follow it.
 */
export async function takeLane(db: D1Database, ref: LaneRef): Promise<Lane | null> {
  return db
    .prepare(
      `UPDATE copy_lanes SET lease = ?4, lease_until = ${LEASE_SQL},
              tries = tries + (lease IS NOT NULL), changed = changed + (lease IS NOT NULL)
        WHERE run_id = ?1 AND lane = ?2 AND pass = ?3 AND done_at IS NULL
          AND (lease IS NULL OR lease_until <= datetime('now'))
          AND ${RUNNING_SQL}
          AND NOT EXISTS (SELECT 1 FROM copy_runs r WHERE r.run_id = ?1 AND r.stopped_at IS NOT NULL)
        RETURNING *, (SELECT r.kind FROM copy_runs r WHERE r.run_id = ?1) AS kind`,
    )
    .bind(ref.run_id, ref.lane, ref.pass, crypto.randomUUID())
    .first<Lane>();
}

/** How far a lane is: what a turn moves along, and its row is brought up to. */
export interface LaneProgress {
  after: string | null;
  objects: number;
  bytes: number;
  changed: number;
  retries: number;
}

/** What a call has while it works on a lane. */
export class LaneHold {
  private sureSince = Date.now();
  private lost = false;
  private parts = false;
  private readonly from: string | null;

  constructor(
    private readonly db: D1Database,
    readonly lane: Lane,
    /** Moved along by the work; read here whenever the row is written. */
    readonly at: LaneProgress,
    /** Records what was done to the files, for a run that keeps that: before its row says how far the lane is. */
    private readonly first: (() => Promise<void>) | null = null,
  ) {
    this.from = at.after;
  }

  /** Whether this turn has got anywhere: a key further, or a part of a large copy. */
  private get moved(): boolean {
    return this.parts || this.at.after !== this.from;
  }

  /** The first binds of a statement that sets {@link PROGRESS_SQL} of this lane. */
  private binds(at: LaneProgress = this.at) {
    const { run_id, lane, lease } = this.lane;
    const { after, objects, bytes, changed, retries } = at;
    return [run_id, lane, lease, after, objects, bytes, changed, retries];
  }

  /** Renew the lease and record how far the work is, if the lane is still this call's; {@link LaneLost} if not. */
  async check(): Promise<void> {
    const now = Date.now();
    // As it is now: what is settled while `first` is waited for is not recorded by it.
    const binds = this.binds();
    if (this.first) await this.first();
    await this.own(
      this.db
        .prepare(
          `UPDATE copy_lanes SET lease_until = ${LEASE_SQL}, ${PROGRESS_SQL} WHERE ${HELD_SQL} AND ${RUNNING_SQL}`,
        )
        .bind(...binds),
    );
    this.sureSince = now;
  }

  /** {@link check}, unless that was done within the last minute: before each of many writes. */
  async still(): Promise<void> {
    if (this.lost) throw new LaneLost();
    if (Date.now() - this.sureSince >= SURE_MS) await this.check();
  }

  /** Run a statement that changes this lane's row only while it is this call's. */
  private async own(statement: D1PreparedStatement): Promise<void> {
    const { meta } = await statement.run();
    if ((meta.changes ?? 0) > 0) return;
    this.lost = true;
    throw new LaneLost();
  }

  /** The lane's unfinished multipart copy, kept in its own row. */
  ledger(): MultipartLedger {
    let kept = this.lane.multipart;
    let had = kept === null ? 0 : Object.keys((JSON.parse(kept) as MultipartCopy).parts).length;
    return {
      load: async () => (kept === null ? null : (JSON.parse(kept) as MultipartCopy)),
      save: async (copy) => {
        kept = copy === null ? null : JSON.stringify(copy);
        await this.own(
          this.db
            .prepare(
              `UPDATE copy_lanes SET multipart = ?4, moved_at = datetime('now'), lease_until = ${LEASE_SQL}
                WHERE ${HELD_SQL} AND ${RUNNING_SQL}`,
            )
            .bind(this.lane.run_id, this.lane.lane, this.lane.lease, kept),
        );
        const parts = copy === null ? 0 : Object.keys(copy.parts).length;
        if (parts > had) this.parts = true;
        had = parts;
      },
    };
  }

  /**
   * Record that the listing is at `next`, with the lanes it has closed on the way there, whose numbers begin with
   * `first`. Together, and {@link at} is moved only when that was answered: nothing else that writes this row may
   * say that the listing is past keys whose lane is not there. When an answer was lost the lanes may be there, and
   * the listing makes them again from where it was.
   */
  async addLanes(
    next: LaneProgress,
    first: number,
    lanes: ReadonlyArray<Pick<Lane, "lane" | "folder" | "after_key" | "until_key">>,
  ): Promise<void> {
    const { run_id, lane, lease, dataset_id, stage } = this.lane;
    const held =
      "EXISTS (SELECT 1 FROM copy_lanes h WHERE h.run_id = ?1 AND h.lane = ?2 AND h.lease = ?3)";
    const [moved] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE copy_lanes SET lease_until = ${LEASE_SQL}, ${PROGRESS_SQL} WHERE ${HELD_SQL} AND ${RUNNING_SQL}`,
        )
        .bind(...this.binds(next)),
      this.db
        .prepare(`DELETE FROM copy_lanes WHERE run_id = ?1 AND lane >= ?4 AND ${held}`)
        .bind(run_id, lane, lease, first),
      this.db
        .prepare(
          `INSERT INTO copy_lanes (run_id, lane, dataset_id, stage, folder, after_key, until_key)
           SELECT ?1, json_extract(value, '$.lane'), ?4, ?5, json_extract(value, '$.folder'),
                  json_extract(value, '$.after_key'), json_extract(value, '$.until_key')
             FROM json_each(?6) WHERE ${held}`,
        )
        .bind(run_id, lane, lease, dataset_id, stage, JSON.stringify(lanes)),
    ]);
    if ((moved?.meta.changes ?? 0) === 0) {
      this.lost = true;
      throw new LaneLost();
    }
    Object.assign(this.at, next);
  }

  /**
   * End the turn: record how far it got and let the lane go. `failed` stops the run too when it does not pass by
   * itself, or when it was the last of {@link LANE_TRIES} in a row, once: of several the one with the lowest key is
   * kept. `tries` is how many have failed in a row by now. They are counted in the row, and not from what this call
   * read when it took the lane: the run may have been let go on since, and then the lane has all of them anew.
   *
   * A turn that got anywhere ends the row of stops without progress. Not in the look before a promotion: that begins
   * again with the first file after a stop, so the way to where it stopped is no progress.
   *
   * What the run's state is AFTER the lane was let go is the answer, so that nobody has to send this lane for it:
   * a call that lets the run go on again sends every lane that is free, and this one is.
   */
  async release(
    how: "done" | "more" | { failed: LaneStop },
  ): Promise<{ stopped: boolean; tries: number }> {
    if (this.first) await this.first();
    const stop = typeof how === "object" ? how.failed : undefined;
    const failed = stop ? 1 : 0;
    const moved = this.moved ? 1 : 0;
    // It may have copied a file and failed after that: then its pass is not one that found nothing to copy.
    this.at.changed += failed;
    const { run_id, lane, lease } = this.lane;
    const mine =
      "EXISTS (SELECT 1 FROM copy_lanes l WHERE l.run_id = ?1 AND l.lane = ?2 AND l.lease = ?3)";
    const [, , letGo, state] = await this.db.batch<{ stopped: number; tries: number }>([
      this.db
        .prepare(
          `UPDATE copy_runs SET stops = 0
            WHERE ?4 = 1 AND run_id = ?1 AND stage <> 'check' AND stops > 0 AND ${mine}`,
        )
        .bind(run_id, lane, lease, moved),
      this.db
        .prepare(
          `UPDATE copy_runs AS r SET stopped_at = datetime('now'), stopped_phase = ?4, stopped_key = ?5,
                  stopped_reason = ?6, stopped_retry = ?7, stopped_needs = ?8,
                  stops = r.stops + (r.stopped_at IS NULL)
            WHERE ?9 = 1 AND r.run_id = ?1 AND r.done_at IS NULL
              AND ${mine}
              AND (?7 = 0 OR (SELECT l.tries * (?10 = 0) + 1 FROM copy_lanes l
                               WHERE l.run_id = ?1 AND l.lane = ?2) >= ${LANE_TRIES})
              AND (r.stopped_at IS NULL OR (?5 IS NOT NULL AND (r.stopped_key IS NULL OR r.stopped_key > ?5)))`,
        )
        .bind(
          run_id,
          lane,
          lease,
          stop?.phase ?? null,
          stop?.key ?? null,
          stop?.reason ?? null,
          stop?.retry ? 1 : 0,
          stop?.needs ?? null,
          failed,
          moved,
        ),
      this.db
        .prepare(
          `UPDATE copy_lanes SET lease = NULL, lease_until = NULL, ${PROGRESS_SQL},
                  tries = CASE WHEN ?9 = 1 THEN tries * (?11 = 0) + 1 ELSE 0 END,
                  done_at = CASE WHEN ?10 = 1 THEN datetime('now') END
            WHERE ${HELD_SQL}`,
        )
        .bind(...this.binds(), failed, how === "done" ? 1 : 0, moved),
      this.db
        .prepare(
          `SELECT COUNT(*) = 0 AS stopped,
                  (SELECT tries FROM copy_lanes WHERE run_id = ?1 AND lane = ?2) AS tries
             FROM copy_runs WHERE run_id = ?1 AND stopped_at IS NULL`,
        )
        .bind(run_id, lane),
    ]);
    if ((letGo?.meta.changes ?? 0) === 0) throw new LaneLost();
    const after = state?.results[0];
    return { stopped: after?.stopped === 1, tries: after?.tries ?? 0 };
  }

  /**
   * Let go of a lane that is lost, if it is not another call's by now, when the last write of this one has ended.
   * What it copied and did not record counts as it does for a call that was cut off.
   */
  async letGo(): Promise<void> {
    await this.db
      .prepare(
        `UPDATE copy_lanes SET lease = NULL, lease_until = NULL, changed = changed + 1 WHERE ${HELD_SQL}`,
      )
      .bind(this.lane.run_id, this.lane.lane, this.lane.lease)
      .run();
  }
}

// --- The run ----------------------------------------------------------------------------------------

/** The lanes of a run that somebody has to work on: not done, and held by no live call. */
export async function freeLanes(
  db: D1Database,
  run: Pick<LaneRun, "dataset_id" | "run_id">,
  from = PLAN_LANE,
): Promise<LaneRef[]> {
  const { results } = await db
    .prepare(
      `SELECT dataset_id, run_id, pass, lane FROM copy_lanes
        WHERE run_id = ? AND lane >= ? AND done_at IS NULL
          AND (lease IS NULL OR lease_until <= datetime('now'))
        ORDER BY lane`,
    )
    .bind(run.run_id, from)
    .all<LaneRef>();
  return results;
}

/** What a message finds of its lane, in the pass it is of; null when that pass is over, or the lane is done in it. */
export async function laneState(
  db: D1Database,
  { run_id, pass, lane }: LaneRef,
): Promise<"held" | "free" | null> {
  const row = await db
    .prepare(
      `SELECT COALESCE(lease_until > datetime('now'), 0) AS held FROM copy_lanes
        WHERE run_id = ? AND pass = ? AND lane = ? AND done_at IS NULL`,
    )
    .bind(run_id, pass, lane)
    .first<{ held: number }>();
  return row && (row.held === 1 ? "held" : "free");
}

export async function markSent(db: D1Database, { run_id, pass }: LaneRef): Promise<void> {
  await db
    .prepare("UPDATE copy_runs SET sent_at = datetime('now') WHERE run_id = ? AND pass = ?")
    .bind(run_id, pass)
    .run();
}

/** Whether this call is the one to send the lanes of a {@link LaneRun.quiet} run again. */
export async function claimResend(db: D1Database, run: LaneRun): Promise<boolean> {
  const claimed = await db
    .prepare(
      "UPDATE copy_runs SET sent_at = datetime('now') WHERE run_id = ? AND pass = ? AND sent_at IS ?",
    )
    .bind(run.run_id, run.pass, run.sent_at)
    .run();
  return (claimed.meta.changes ?? 0) > 0;
}

/**
 * When every lane of `run`'s pass is done: end the run, if nothing was copied in it, or begin the next pass. Each is
 * one conditional update, so of the calls that finish the last lanes at the same moment one does it (`ended`,
 * `next`), and the others find nothing to do (null). A run that was still copying in its last pass allowed has been
 * tried often enough: that one stop counts for all of {@link MAX_STOPS}.
 */
export async function endPass(db: D1Database, run: LaneRun): Promise<"ended" | "next" | null> {
  const open = `run_id = ?1 AND pass = ?2 AND done_at IS NULL AND stopped_at IS NULL AND ${ALL_DONE_SQL}`;
  const copied = `stage = 'copy' AND ${CHANGED_SQL}`;
  const [ended] = await db.batch([
    db
      .prepare(`UPDATE copy_runs SET done_at = datetime('now') WHERE ${open} AND NOT (${copied})`)
      .bind(run.run_id, run.pass),
    ...(run.kind === "promotion"
      ? [
          db
            .prepare(
              `UPDATE dataset_promotions SET copy_seconds =
                (SELECT strftime('%s', r.done_at) - strftime('%s', r.started_at) FROM copy_runs r WHERE r.run_id = ?1)
          WHERE run_id = ?1 AND copy_seconds IS NULL AND changes() > 0`,
            )
            .bind(run.run_id),
        ]
      : []),
  ]);
  if ((ended?.meta.changes ?? 0) > 0) return "ended";
  if (run.pass >= MAX_PASSES) {
    const { which } = run.kind === "move" ? MOVE : PROMOTION;
    await db
      .prepare(
        `UPDATE copy_runs SET stopped_at = datetime('now'), stopped_phase = 'objects', stopped_retry = 1,
                stopped_reason = 'the ${which} files keep changing', stops = ${MAX_STOPS}
          WHERE ${open} AND ${copied}`,
      )
      .bind(run.run_id, run.pass)
      .run();
    return null;
  }
  const [next] = await db.batch([
    db
      .prepare(
        `UPDATE copy_runs SET pass = pass + 1, pass_started_at = datetime('now'), sent_at = NULL
          WHERE ${open} AND ${copied}`,
      )
      .bind(run.run_id, run.pass),
    db.prepare(`${AGAIN_SQL} AND changes() > 0`).bind(run.run_id),
  ]);
  return (next?.meta.changes ?? 0) > 0 ? "next" : null;
}

/** Every lane of run `?1` but the listing's is to be done again, in the pass its run is in. */
const AGAIN_SQL = `UPDATE copy_lanes
    SET pass = (SELECT r.pass FROM copy_runs r WHERE r.run_id = ?1), changed = 0, retries = 0, tries = 0,
        cursor = CASE WHEN lane = ${PLAN_LANE} THEN cursor END,
        done_at = CASE WHEN lane = ${PLAN_LANE} THEN done_at END
  WHERE run_id = ?1`;

/**
 * Have every file of an {@link LaneRun.aged} copy looked at once more before it is published by: the same run and the
 * same lanes, not done any more. It ends when a whole pass has copied nothing, as before. The pass is the second and
 * not the first, in which files are counted, and has all but one of {@link MAX_PASSES} before it.
 */
export async function lookAgain(db: D1Database, run: LaneRun): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE copy_runs SET done_at = NULL, sent_at = NULL, pass = 2, pass_started_at = datetime('now')
          WHERE run_id = ? AND done_at = ?`,
      )
      .bind(run.run_id, run.done_at),
    db.prepare(`${AGAIN_SQL} AND changes() > 0`).bind(run.run_id),
  ]);
}

/**
 * Let a stopped run go on, from where each lane is. One that had come to the end of its last pass begins its
 * passes again. `anew` when a person starts again: then its stops are counted from the first.
 */
export async function goOn(db: D1Database, run: LaneRun, anew: boolean): Promise<void> {
  const over = run.undone === 0;
  await db.batch([
    db
      .prepare(
        `UPDATE copy_runs SET ${NOT_STOPPED_SQL}, sent_at = NULL, pass_started_at = datetime('now'),
                pass = CASE WHEN ?2 = 1 THEN 1 ELSE pass END, stops = CASE WHEN ?3 = 1 THEN 0 ELSE stops END
          WHERE run_id = ?1 AND stopped_at IS NOT NULL`,
      )
      .bind(run.run_id, over ? 1 : 0, anew ? 1 : 0),
    over
      ? db.prepare(`${AGAIN_SQL} AND changes() > 0`).bind(run.run_id)
      : db
          .prepare("UPDATE copy_lanes SET tries = 0 WHERE run_id = ? AND changes() > 0")
          .bind(run.run_id),
    ...(over
      ? [
          db
            .prepare(
              `UPDATE copy_lanes SET objects = 0, bytes = 0 WHERE run_id = ? AND lane > ${PLAN_LANE} AND changes() > 0`,
            )
            .bind(run.run_id),
        ]
      : []),
  ]);
}

/** Record that an approval said what stopped the run. */
export async function markTold(db: D1Database, run: LaneRun): Promise<void> {
  await db
    .prepare("UPDATE copy_runs SET stopped_told = 1 WHERE run_id = ? AND stopped_at IS NOT NULL")
    .bind(run.run_id)
    .run();
}
