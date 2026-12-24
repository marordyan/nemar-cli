/**
 * The record of a private dataset's move to `prepublish/` (`dataset_migrations`, migration 0214; ADR 0194,
 * #3323): which dataset may move, how far a move got, and who is working on it. `dataset-migration.ts` does
 * the work.
 *
 * D1 only. A time is compared by D1's own clock, in the query that reads it.
 */

import { NO_PUBLISHING_STARTED_SQL } from "../../../shared/publication-steps.js";
import { type StorageLocation, parseStorageLocation } from "../../../shared/storage-location.js";
import { AUDIT_IF_PREVIOUS_CHANGED_SQL, auditLogParams } from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import { approvalInFlightSql } from "./approval-dispatch.js";
import { DIRECT_PUBLICATION_SQL } from "./direct-publication.js";
import type { OldCopies } from "./promotion-copy.js";
import { isExactProduction } from "./repull-switches.js";

/**
 * How long after the row changed a session, or a signed URL, from before it can still be used: two hours at
 * most, and ten minutes for one that was being issued then.
 */
export const SESSION_WAIT = "+130 minutes";

/**
 * How long after `migrated_at` the entry stays at the least. A job outside the Worker asks where the dataset is
 * stored when it starts, and writes with credentials of its own: GitHub ends one after 6 hours, and none of
 * ours is allowed as long. After this no job from before can still write to `<id>/`.
 */
export const JOB_WAIT = "+7 hours";

/**
 * How long a dataset is held by a call that says nothing more: then another may take it up. A {@link Hold} renews it.
 * A single copy is given up after 10 minutes, so one that began while the hold was sure ends within this.
 */
export const LEASE = "+15 minutes";

/**
 * The same for a call that has the files copied in lanes (ADR 0195). They go on without it and each has a lease of its
 * own, so what this one guards is short: one that was cut off must not keep the next from joining them.
 */
export const LANES_LEASE = "+2 minutes";

/** How old the proof of a hold may be, in milliseconds, for one more write of a file. */
const SURE_MS = 60_000;

/**
 * Whether the dataset, or any version of it, was ever published, by everything that would show it. Its files
 * at `<id>/` are then locked and part of a DOI, and never leave. `+pr.status` keeps SQLite on the dataset's
 * index: by status it reads every published request for each dataset.
 */
export const EVER_PUBLISHED_SQL = `(d.first_published_at IS NOT NULL OR d.withdrawn_at IS NOT NULL
  OR d.concept_doi IS NOT NULL OR d.latest_version_doi IS NOT NULL
  OR EXISTS (SELECT 1 FROM dataset_versions v WHERE v.dataset_id = d.dataset_id)
  OR EXISTS (SELECT 1 FROM dataset_promotions p WHERE p.dataset_id = d.dataset_id)
  OR EXISTS (SELECT 1 FROM publication_requests pr
              WHERE pr.dataset_id = d.dataset_id AND +pr.status = 'published'))`;

/**
 * Whether an approval is running, was just sent to its workflow, or has changed something and stopped, or a direct
 * publication is running.
 */
const BEING_PUBLISHED_SQL = `(EXISTS (SELECT 1 FROM publication_requests pr
    WHERE pr.dataset_id = d.dataset_id AND (pr.status = 'approving' OR ${approvalInFlightSql("pr.")}
      OR NOT ${NO_PUBLISHING_STARTED_SQL}))
  OR ${DIRECT_PUBLICATION_SQL})`;

const EXCEPTED_SQL =
  "EXISTS (SELECT 1 FROM storage_exceptions e WHERE e.dataset_id = d.dataset_id)";

/** What {@link whyNotMovable} reads of a dataset. */
export interface Candidate {
  dataset_id: string;
  status: string;
  visibility: string;
  storage_location: string;
  github_repo: string | null;
  source: string | null;
  is_sandbox: number | null;
  is_exemplar: number | null;
  file_size: number | null;
  total_files: number | null;
  ever_published: number;
  being_published: number;
  excepted: number;
  /** The status of its open publication request, or null. */
  request: string | null;
}

const CANDIDATE_COLUMNS = `d.dataset_id, d.status, d.visibility, d.storage_location, d.github_repo, d.source,
  d.is_sandbox, d.is_exemplar, d.file_size, d.total_files,
  ${EVER_PUBLISHED_SQL} AS ever_published, ${BEING_PUBLISHED_SQL} AS being_published,
  ${EXCEPTED_SQL} AS excepted,
  (SELECT pr.status FROM publication_requests pr
    WHERE pr.dataset_id = d.dataset_id AND pr.status IN ('requested', 'approving', 'blocked')
    ORDER BY pr.id DESC LIMIT 1) AS request`;

/** Why a dataset at its public root cannot be moved to `prepublish/`, by its rows, or null. */
export function whyNotMovable(row: Candidate, env: Pick<Bindings, "ENVIRONMENT">): string | null {
  if (row.visibility !== "private") return "it is public";
  if (row.ever_published) {
    return "it was published before, or a version or a DOI of it is recorded, so its files stay where they are";
  }
  if (row.status !== "active") return `its status is "${row.status}"`;
  if (row.excepted)
    return "it is on the list of datasets that stay where they are (storage_exceptions)";
  if (row.source === "openneuro" || row.is_exemplar) {
    return "a mirror or an exemplar is stored at its public root from the beginning";
  }
  if (row.is_sandbox && isExactProduction(env)) return "a sandbox dataset is never published";
  if (row.being_published) return "its publication is under way; let it finish";
  if (!row.github_repo?.split("/")[1]) return "it has no repository";
  return null;
}

export async function readCandidate(db: D1Database, datasetId: string): Promise<Candidate | null> {
  return db
    .prepare(`SELECT ${CANDIDATE_COLUMNS} FROM datasets d WHERE d.dataset_id = ?`)
    .bind(datasetId)
    .first<Candidate>();
}

// --- One move -----------------------------------------------------------------------------------

/** A dataset's row with its move's. All of the record's columns are null when it has none. */
export interface Move {
  dataset_id: string;
  storage_location: StorageLocation;
  github_repo: string | null;
  visibility: string;
  run_id: string | null;
  started_at: string | null;
  migrated_at: string | null;
  clearing_at: string | null;
  emptied_at: string | null;
  entry_dropped_at: string | null;
  rollback_at: string | null;
  returning_at: string | null;
  rolled_back_at: string | null;
  progress: string | null;
  stopped_at: string | null;
  stopped_step: string | null;
  stopped_key: string | null;
  stopped_reason: string | null;
  /** When what waits may go on, and whether that is now (1), for each wait that has begun. */
  copy_from: string | null;
  copy_now: number | null;
  clear_from: string | null;
  clear_now: number | null;
  drop_from: string | null;
  drop_now: number | null;
  return_from: string | null;
  return_now: number | null;
  leftover_from: string | null;
  leftover_now: number | null;
}

const wait = (name: string, since: string, length: string) =>
  `datetime(m.${since}, '${length}') AS ${name}_from, datetime(m.${since}, '${length}') <= datetime('now') AS ${name}_now`;

const MOVE_COLUMNS = `d.dataset_id, d.storage_location, d.github_repo, d.visibility,
  m.run_id, m.started_at, m.migrated_at, m.clearing_at, m.emptied_at, m.entry_dropped_at, m.rollback_at,
  m.returning_at, m.rolled_back_at, m.progress, m.stopped_at, m.stopped_step, m.stopped_key, m.stopped_reason,
  ${wait("copy", "started_at", SESSION_WAIT)}, ${wait("clear", "migrated_at", SESSION_WAIT)},
  ${wait("drop", "migrated_at", JOB_WAIT)}, ${wait("return", "returning_at", SESSION_WAIT)},
  ${wait("leftover", "rolled_back_at", JOB_WAIT)}`;

export async function readMove(db: D1Database, datasetId: string): Promise<Move | null> {
  const row = await db
    .prepare(
      `SELECT ${MOVE_COLUMNS} FROM datasets d
         LEFT JOIN dataset_migrations m ON m.dataset_id = d.dataset_id WHERE d.dataset_id = ?`,
    )
    .bind(datasetId)
    .first<Omit<Move, "storage_location"> & { storage_location: string }>();
  return row && { ...row, storage_location: parseStorageLocation(row.storage_location) };
}

/** Where a dataset is on its way. */
export type Phase =
  /** At its public root, and not on any way. */
  | "public"
  /** `migrating`: wait for old sessions, then copy. */
  | "copy"
  /** At `prepublish/`, old files at `<id>/`: wait, copy what came late, delete what is answered for. */
  | "clear"
  /** `<id>/` is empty, the entry is still in the policy. */
  | "drop"
  | "done"
  /** To be taken back: the entry, and the proof that `<id>/` is private, come first. */
  | "rollback"
  /** `returning`: wait, then copy back. */
  | "return"
  /** `promoting`. */
  | "publishing"
  /** At `prepublish/` and never moved there: a new deposit. */
  | "deposited";

export function phaseOf(move: Move): Phase {
  switch (move.storage_location) {
    case "public":
      return "public";
    case "migrating":
      return "copy";
    case "returning":
      return "return";
    case "promoting":
      return "publishing";
    case "prepublish":
      if (move.run_id === null || move.rolled_back_at !== null) return "deposited";
      if (move.rollback_at !== null) return "rollback";
      if (move.entry_dropped_at !== null) return "done";
      return move.emptied_at === null ? "clear" : "drop";
  }
}

// --- The changes ----------------------------------------------------------------------------------

/** Who did it, for the audit log; null for the daily job. */
export interface Actor {
  userId: number | null;
}

const audit = (db: D1Database, actor: Actor, step: string, datasetId: string, details?: object) =>
  db.prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL).bind(
    ...auditLogParams({
      userId: actor.userId,
      action: `storage.migration.${step}`,
      resourceType: "dataset",
      resourceId: datasetId,
      details: details === undefined ? null : JSON.stringify(details),
    }),
  );

/**
 * One step of a move: `change`, its audit row, and then `rest`, each only if the one before it changed a row.
 * In one batch, so a step is never recorded without its audit row or the other way around. `before` runs ahead of
 * them in that batch, whether or not `change` then changes a row.
 */
export async function step(
  db: D1Database,
  actor: Actor,
  name: string,
  datasetId: string,
  change: D1PreparedStatement,
  rest: D1PreparedStatement[] = [],
  details?: object,
  before: D1PreparedStatement[] = [],
): Promise<boolean> {
  const results = await db.batch([
    ...before,
    change,
    audit(db, actor, name, datasetId, details),
    ...rest,
  ]);
  return (results[before.length]?.meta.changes ?? 0) > 0;
}

/**
 * Take a dataset from `public` to `migrating` and begin its record. The conditions of {@link whyNotMovable} are
 * asked again in the statement that changes the row, so a publication that began meanwhile wins.
 */
export async function beginMove(
  db: D1Database,
  actor: Actor,
  datasetId: string,
  intended: string | null,
): Promise<boolean> {
  return step(
    db,
    actor,
    "begun",
    datasetId,
    db
      .prepare(
        `UPDATE datasets AS d SET storage_location = 'migrating', updated_at = datetime('now')
          WHERE d.dataset_id = ? AND d.storage_location = 'public' AND d.visibility = 'private'
            AND d.status = 'active' AND NOT ${EVER_PUBLISHED_SQL} AND NOT ${BEING_PUBLISHED_SQL}
            AND NOT ${EXCEPTED_SQL}`,
      )
      .bind(datasetId),
    [
      db
        .prepare(
          `INSERT OR REPLACE INTO dataset_migrations
             (dataset_id, run_id, started_at, started_by, publication_intended)
           SELECT ?, lower(hex(randomblob(8))), datetime('now'), ?, ? WHERE changes() > 0`,
        )
        .bind(datasetId, actor.userId, intended),
    ],
    { publication_intended: intended },
    // A call cut off from an earlier move, now taken back, may have named files after that one was forgotten.
    // Its `run_id` is about to be replaced, and nothing would find them afterwards.
    [
      db
        .prepare(
          `DELETE FROM dataset_migration_copies
            WHERE run_id = (SELECT run_id FROM dataset_migrations
                             WHERE dataset_id = ? AND rolled_back_at IS NOT NULL)`,
        )
        .bind(datasetId),
    ],
  );
}

/**
 * Hold a dataset's move for one call: a second call, or a publication, must not work on it at the same time. Null
 * when another call holds it, or it is being published. The lease ends by itself, for a call that was cut off.
 */
export async function leaseMove(
  db: D1Database,
  datasetId: string,
  length = LEASE,
): Promise<string | null> {
  const lease = crypto.randomUUID();
  const taken = await db
    .prepare(
      `UPDATE dataset_migrations SET lease = ?1, lease_until = datetime('now', ?3)
        WHERE dataset_id = ?2 AND (lease_until IS NULL OR lease_until <= datetime('now'))
          AND EXISTS (SELECT 1 FROM datasets d
                       WHERE d.dataset_id = ?2 AND d.storage_location <> 'promoting')`,
    )
    .bind(lease, datasetId, length)
    .run();
  return (taken.meta.changes ?? 0) > 0 ? lease : null;
}

export async function releaseMove(db: D1Database, datasetId: string, lease: string): Promise<void> {
  try {
    await db
      .prepare(
        "UPDATE dataset_migrations SET lease = NULL, lease_until = NULL WHERE dataset_id = ? AND lease = ?",
      )
      .bind(datasetId, lease)
      .run();
  } catch (err) {
    // It ends by itself, and what the call did is recorded already.
    console.error(`[storage-migration] ${datasetId}: could not release its lease:`, err);
  }
}

/** Another call holds the dataset by now, or its row is at another place. Nothing more is written by this one. */
export class LeaseLost extends Error {
  constructor(datasetId: string) {
    super(
      `another call took the move of ${datasetId} over, because this one was slower than its lease; run the command again`,
    );
    this.name = "LeaseLost";
  }
}

/** Over a statement about dataset `?1`: the call that has lease `?2` holds its move. */
export const HELD_SQL =
  "EXISTS (SELECT 1 FROM dataset_migrations h WHERE h.dataset_id = ?1 AND h.lease = ?2)";

/**
 * What a call has while it works on a dataset's move. It must stop when another call took over, or it would undo
 * what that one did: put the git-annex branch at a place the files have left, or replace and delete files of a
 * dataset that is back at its public root.
 */
export class Hold {
  private sureSince = Date.now();

  constructor(
    private readonly db: D1Database,
    readonly datasetId: string,
    readonly lease: string,
    /** Where the row says the dataset is, for as long as this call works on it. */
    private readonly location: StorageLocation,
    private length = LEASE,
  ) {}

  /** {@link check}, and hold it for the whole {@link LEASE} from now on: the call does the work itself again. */
  async keep(): Promise<void> {
    this.length = LEASE;
    await this.check();
  }

  /** Renew the lease if it is this call's still and the row is where it was; {@link LeaseLost} if not. */
  async check(): Promise<void> {
    const now = Date.now();
    const renewed = await this.db
      .prepare(
        `UPDATE dataset_migrations SET lease_until = datetime('now', ?4)
          WHERE dataset_id = ?1 AND lease = ?2
            AND EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = ?1 AND d.storage_location = ?3
                         AND d.visibility = 'private')`,
      )
      .bind(this.datasetId, this.lease, this.location, this.length)
      .run();
    if ((renewed.meta.changes ?? 0) === 0) throw new LeaseLost(this.datasetId);
    this.sureSince = now;
  }

  /** {@link check}, unless it was done within the last minute: for each of many files. */
  async still(): Promise<void> {
    if (Date.now() - this.sureSince >= SURE_MS) await this.check();
  }
}

/** As terms of a SET: what the last call stopped at is history once something went on. */
export const NOT_STOPPED_SQL =
  "stopped_at = NULL, stopped_step = NULL, stopped_key = NULL, stopped_reason = NULL";

export async function saveProgress(
  db: D1Database,
  { datasetId, lease }: Hold,
  progress: unknown,
): Promise<void> {
  const saved = await db
    .prepare(
      `UPDATE dataset_migrations
          SET progress = ?, ${NOT_STOPPED_SQL}
        WHERE dataset_id = ? AND lease = ?`,
    )
    .bind(progress === null ? null : JSON.stringify(progress), datasetId, lease)
    .run();
  if ((saved.meta.changes ?? 0) === 0) throw new LeaseLost(datasetId);
}

// --- Which old bytes the new place has had ----------------------------------------------------------

/** Names in one statement: a parameter holds 2 MB, and a key 1 KB. */
const NAMES_AT_ONCE = 500;

/**
 * `dataset_migration_copies` for the one move of a dataset that is under way: see migration 0214. With `runId` only
 * while that is the one, for a call that may have outlived its move.
 */
export function copiesOf(
  db: D1Database,
  datasetId: string,
  runId: string | null = null,
): OldCopies {
  const ofRun = "(SELECT run_id FROM dataset_migrations WHERE dataset_id = ?1)";
  return {
    async remember(files) {
      for (let i = 0; i < files.length; i += NAMES_AT_ONCE) {
        await db
          .prepare(
            `INSERT OR IGNORE INTO dataset_migration_copies (run_id, name, etag, dataset_id)
             SELECT ${ofRun}, json_extract(value, '$.name'), json_extract(value, '$.etag'), ?1
               FROM json_each(?2)
              WHERE ?3 IS NULL OR ?3 = ${ofRun}`,
          )
          .bind(datasetId, JSON.stringify(files.slice(i, i + NAMES_AT_ONCE)), runId)
          .run();
      }
    },
    async knows({ name, etag }) {
      const row = await db
        .prepare(
          `SELECT 1 AS known FROM dataset_migration_copies
            WHERE run_id = ${ofRun} AND name = ?2 AND etag = ?3`,
        )
        .bind(datasetId, name, etag)
        .first<{ known: number }>();
      return row !== null;
    },
  };
}

/**
 * Forget them, as the last statement of a batch whose first changed a row. By the run, which the primary key
 * begins with: by `dataset_id` it reads the whole table. {@link beginMove} forgets those of an earlier run.
 */
export const forgetCopies = (db: D1Database, datasetId: string): D1PreparedStatement =>
  db
    .prepare(
      `DELETE FROM dataset_migration_copies
        WHERE run_id = (SELECT run_id FROM dataset_migrations WHERE dataset_id = ?) AND changes() > 0`,
    )
    .bind(datasetId);

export async function recordStop(
  db: D1Database,
  datasetId: string,
  stop: { step: string; key: string | null; reason: string },
): Promise<void> {
  try {
    await db
      .prepare(
        `UPDATE dataset_migrations
            SET stopped_at = datetime('now'), stopped_step = ?, stopped_key = ?, stopped_reason = ?
          WHERE dataset_id = ?`,
      )
      .bind(stop.step, stop.key, stop.reason, datasetId)
      .run();
  } catch (err) {
    console.error(`[storage-migration] ${datasetId}: could not record where it stopped:`, err);
  }
}

// --- The list -------------------------------------------------------------------------------------

/** One dataset of the list: a private one that is not, or not yet wholly, under `prepublish/`. */
export type Listed = Candidate & Omit<Move, "storage_location">;

/**
 * Every active private dataset that does not conform to ADR 0194: at its public root, or on its way. One that
 * only waits for its entry to be dropped is among them.
 */
export async function listUnmoved(db: D1Database): Promise<Listed[]> {
  const { results } = await db
    .prepare(
      `SELECT ${CANDIDATE_COLUMNS}, ${MOVE_COLUMNS} FROM datasets d
         LEFT JOIN dataset_migrations m ON m.dataset_id = d.dataset_id
        WHERE d.visibility = 'private' AND d.status = 'active'
          AND (d.storage_location IN ('public', 'migrating', 'returning')
               OR (d.storage_location = 'prepublish' AND m.run_id IS NOT NULL
                   AND m.entry_dropped_at IS NULL AND m.rolled_back_at IS NULL))
        ORDER BY d.dataset_id`,
    )
    .all<Listed>();
  return results;
}
