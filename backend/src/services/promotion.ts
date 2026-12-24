/**
 * The promotion of a dataset from `prepublish/<id>/` to `<id>/`, which a publication begins with (ADR 0194,
 * #3322). `promotion-copy.ts` copies and verifies; this decides when, keeps the record, and makes the
 * change visible: the policy entry, the git-annex branch, the row.
 *
 * THE ROW IS THE LOCK. `datasets.storage_location` goes from `prepublish` to `promoting` in one conditional
 * update, and from then on nothing is let into the source (`refuseWhilePromoting`), while every reader goes
 * on reading it. It becomes `public` in another, last of all. Two approvals at once are harmless: each
 * write is idempotent, and one of the two finds the row already changed.
 *
 * THE ORDER, and why:
 *  1. {@link problemBeforeStart} and `checkStagedFiles`: nothing is changed until the source is known to
 *     be private, the destination to be free, the policy to have room, the git-annex branch to be one the
 *     new place can be recorded on, and every data file to be as long as its key says and verifiable. From
 *     step 2 on a request cannot be denied any more, so whatever can be known before is asked before, in
 *     several calls when the dataset is large.
 *  2. The row to `promoting`.
 *  3. The entry that keeps `<id>/nemar-derivatives/` private, for a dataset whose license asks for it.
 *  4. The git-annex marker, then the files, until a pass over the source finds nothing new. With a queue bound
 *     that is done in lanes, many at a time, by calls of their own (`copy-lanes.ts`, ADR 0195), as is the look at
 *     every file in step 1; without one, by the approval's own calls. What is done to a file is the same code.
 *  5. The new place on origin's git-annex branch, before the row says so: a client that reads the row finds
 *     the branch agreeing with it.
 *  6. The row to `public`.
 *
 * A failure after that leaves the row `promoting` and the source complete, and the same approval run again
 * goes on; when what stopped it does not pass by itself (a staged file whose bytes are not its key's, which
 * only the copy shows), a person repairs it first, by the runbook. NOTHING HERE DELETES ANYTHING UNDER
 * `prepublish/`; `staged-cleanup.ts` deletes the staged copy, 14 days later.
 *
 * WHERE A KEY MAY BE SAID. A web approval runs in a public repository's workflow, which prints the answer's
 * words and the request's `last_error`. So those never name a key; it is in the promotion's own row, and
 * from there in `publish status`, for those who may see the dataset.
 */

import { z } from "zod";
import {
  type StorageRoot,
  archivesPrefix,
  parseStorageLocation,
  promotionRoots,
} from "../../../shared/storage-location.js";
import { AUDIT_IF_PREVIOUS_CHANGED_SQL, auditLogParams } from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import {
  AnnexRepointRefused,
  type AnnexedDataset,
  checkRecordedPlace,
  recordPlace,
} from "./annex-repoint.js";
import {
  BucketPolicyFullError,
  MAX_BUCKET_POLICY_BYTES,
  isDerivativeCarveOutTier,
} from "./bucket-policy.js";
import { forgetRun, forgetRunStatements, readRun } from "./copy-lanes-record.js";
import {
  type CallBudget,
  type StageCall,
  type StageOutcome,
  callBudget,
  driveStage,
} from "./copy-lanes.js";
import { isNonProductionEnv, testS3EndpointOverride } from "./environment.js";
import {
  PrepublishNotPrivateError,
  assertPrepublishPrivate,
  refuseWhileMigrating,
} from "./prepublish.js";
import {
  COPY_LIMITS,
  type CheckCursor,
  type CopyCursor,
  type CopyLimits,
  CopyRun,
  FIRST_CURSOR,
  type KeptBecause,
  type KeptFiles,
  type KeptPublic,
  type MultipartCopy,
  type MultipartLedger,
  PROMOTED_FOLDERS,
  PromotionStop,
  checkStagedFiles,
  copyStagedFiles,
  countStagedFiles,
  hasDataFiles,
  listRange,
  promoteMarker,
  readMarkers,
} from "./promotion-copy.js";
import { ENTRY_MUST_STAY_SQL, MIGRATION_LEASED_SQL } from "./public-root-entry.js";
import { type S3Io, listObjectsAfter } from "./s3-object-copy.js";
import {
  listObjectsWithDelimiter,
  markDatasetPublic,
  preflightDatasetPublicPolicy,
  s3OptionsFromEnv,
} from "./s3.js";
import {
  type StoragePolicyAlert,
  alertIfPolicyFull,
  notifyStoragePolicyAlert,
  policyWriteContext,
} from "./storage-policy-alert.js";

/** Stable log tag of everything this module logs. */
const TAG = "[promotion]";

/** What a continuation carries: the cursor, the run it belongs to, and the totals counted once. */
interface Continuation {
  run: string;
  cursor: CopyCursor;
  total: { objects: number; bytes: number } | null;
}

/** What one carries while the files are checked: no promotion has begun, so it names the dataset. */
interface CheckContinuation {
  checking: string;
  cursor: CheckCursor;
  run?: string;
}

const count = z.number().int().nonnegative();
const continuationSchema = z.object({
  run: z.string(),
  cursor: z.object({
    pass: z.number().int().positive(),
    folder: z.number().int().min(0).max(PROMOTED_FOLDERS.length),
    after: z.string().nullable(),
    changed: count,
    objects: count,
    bytes: count,
  }),
  total: z.object({ objects: count, bytes: count }).nullable(),
});

export const checkContinuationSchema = z.object({
  checking: z.string(),
  cursor: z.object({ after: z.string().nullable(), objects: count, bytes: count }),
  /** The run of the check, when it is done in lanes. */
  run: z.string().optional(),
});

export const encodeContinuation = (value: Continuation | CheckContinuation): string =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))));

export function decoded<T>(token: string | undefined, schema: z.ZodType<T>): T | null {
  if (token === undefined) return null;
  try {
    const bytes = Uint8Array.from(atob(token), (char) => char.charCodeAt(0));
    return schema.parse(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}

/** The continuation of this very run, or null: a lost, damaged or foreign one starts the passes over. */
function decodeContinuation(token: string | undefined, run: string): Continuation | null {
  const value = decoded(token, continuationSchema);
  return value?.run === run ? value : null;
}

/** What an approval is told. `key` is never in a message; see the module comment. */
export type PromotionOutcome =
  | { kind: "done" }
  /** The call is spent. `continuation` goes back in the next one. `pass` 0 is the check before the first. */
  | {
      kind: "more";
      continuation: string;
      pass: number;
      done: { objects: number; bytes: number };
      total: { objects: number; bytes: number } | null;
    }
  /** Refused before anything was changed; the row is still `prepublish`. */
  | { kind: "refused"; status: 409 | 503; error: string; code: string; key: string | null }
  /** Stopped under way; the row is `promoting` and the same approval goes on from here. */
  | {
      kind: "stopped";
      status: 409 | 500;
      error: string;
      code: "promotion_stopped";
      phase: string;
      key: string | null;
    };

export interface PromotionArgs {
  env: Bindings;
  datasetId: string;
  repoName: string;
  /** The token origin's git-annex branch is read and written with. */
  pat: string;
  /** Who the promotion is recorded as approved by. */
  approverId: number;
  /** The publication request that is approved: when it is denied, the look at its files ends. */
  requestId: number;
  continuation: string | undefined;
  /** Called when nothing stands in the way, before the first change. */
  onStart: () => Promise<void>;
}

/** A dataset's promotion: `dataset_promotions` (migration 0213). */
interface PromotionRow {
  run_id: string;
  stopped_phase: string | null;
  stopped_key: string | null;
  stopped_reason: string | null;
}

/** The one unfinished multipart copy, kept in the record of the promotion or of the move it belongs to. */
export function d1Ledger(
  db: D1Database,
  table: "dataset_promotions" | "dataset_migrations",
  datasetId: string,
): MultipartLedger {
  return {
    async load() {
      const row = await db
        .prepare(`SELECT multipart FROM ${table} WHERE dataset_id = ?`)
        .bind(datasetId)
        .first<{ multipart: string | null }>();
      return row?.multipart ? (JSON.parse(row.multipart) as MultipartCopy) : null;
    },
    async save(copy) {
      await db
        .prepare(`UPDATE ${table} SET multipart = ? WHERE dataset_id = ?`)
        .bind(copy === null ? null : JSON.stringify(copy), datasetId)
        .run();
    },
  };
}

/**
 * {@link COPY_LIMITS}, unless a test shortens them. Honored only beside a test's own S3 endpoint, which no
 * deployment has and production ignores.
 */
export function copyLimits(env: Bindings): CopyLimits {
  if (testS3EndpointOverride(env) === undefined || !env.PROMOTION_TEST_LIMITS) return COPY_LIMITS;
  return { ...COPY_LIMITS, ...(JSON.parse(env.PROMOTION_TEST_LIMITS) as Partial<CopyLimits>) };
}

function copyRun(env: Bindings, datasetId: string, limits: Partial<CopyLimits> = {}): CopyRun {
  const { source, destination } = promotionRoots(datasetId);
  return new CopyRun(
    s3OptionsFromEnv(env),
    source,
    destination,
    d1Ledger(env.DB, "dataset_promotions", datasetId),
    { ...copyLimits(env), ...limits },
    async () => (await readPlace(env.DB, datasetId))?.location === "promoting",
  );
}

// --- Before the row changes -----------------------------------------------------------------------

/** Pages of the destination that are compared with the source; more than that is not a leftover. */
const LEFTOVER_PAGES = 20;

/** A key at the destination that the source does not have in the same size, or null when there is none. */
export async function foreignAtDestination(
  io: S3Io,
  source: StorageRoot,
  destination: StorageRoot,
): Promise<string | null> {
  let after: string | null = null;
  for (let page = 0; ; page++) {
    const there = await listObjectsAfter(io, destination, after);
    const last = there.objects.at(-1);
    if (last === undefined) return null;
    if (page === LEFTOVER_PAGES) return last.key;
    const name = (key: string) => key.slice(destination.length);
    const staged = await listRange(
      io,
      source,
      after === null ? null : name(after),
      name(last.key),
      "",
    );
    const foreign = there.objects.find(
      (object) => staged.get(name(object.key))?.size !== object.size,
    );
    if (foreign) return foreign.key;
    if (!there.more) return null;
    after = last.key;
  }
}

/** Something under the source that no folder of a promotion covers: it would be left behind. */
export async function uncoveredAtSource(
  env: Bindings,
  source: StorageRoot,
): Promise<string | null> {
  const listed = await listObjectsWithDelimiter(s3OptionsFromEnv(env), source);
  const covered = [archivesPrefix(source), ...PROMOTED_FOLDERS.map((f) => f.prefix(source))];
  return (
    listed.contents[0]?.key ??
    listed.commonPrefixes.find((prefix) => !covered.includes(prefix)) ??
    null
  );
}

type Refused = Extract<PromotionOutcome, { kind: "refused" }>;

const refusal = (
  datasetId: string,
  status: 409 | 503,
  code: string,
  why: string,
  key: string | null = null,
): Refused => ({
  kind: "refused",
  status,
  code,
  key,
  error: `${datasetId} was not moved to public storage, and nothing was changed: ${why}${key === null ? "" : " Approving with --resume at a terminal shows which file."}`,
});

/** What the dataset's git-annex branch is held against. */
export async function annexedDataset(run: CopyRun, uuid: string | null): Promise<AnnexedDataset> {
  return { uuid, hasObjects: await hasDataFiles(run.io, run.source) };
}

/** Why the promotion may not begin, or null; the files themselves are looked at after this. Reads only. */
async function problemBeforeStart(
  { env, datasetId, repoName, pat }: PromotionArgs,
  licenseTier: string | null,
  run: CopyRun,
): Promise<Refused | null> {
  const refuse = (status: 409 | 503, code: string, why: string, key?: string | null) =>
    refusal(datasetId, status, code, why, key);
  try {
    await assertPrepublishPrivate(run.options);
  } catch (err) {
    if (!(err instanceof PrepublishNotPrivateError)) throw err;
    if (err.exposed) {
      await notifyStoragePolicyAlert(env, { condition: "prepublish_exposed", reason: err.reason });
    }
    return refuse(err.exposed ? 409 : 503, "prepublish_not_private", `${err.message}.`);
  }
  const uncovered = await uncoveredAtSource(env, run.source);
  if (uncovered !== null) {
    return refuse(
      409,
      "promotion_unknown_files",
      "its staged storage holds something a publication does not know how to move.",
      uncovered,
    );
  }
  const foreign = await foreignAtDestination(run.io, run.source, run.destination);
  if (foreign !== null) {
    return refuse(
      409,
      "promotion_destination_not_empty",
      "its public storage already holds files that are not copies of the staged ones.",
      foreign,
    );
  }
  if (isDerivativeCarveOutTier(licenseTier)) {
    const policy = await preflightDatasetPublicPolicy(run.options, datasetId, env.DB);
    if (!policy.ok) {
      const why = `the bucket policy has no room for the entry that keeps its derivatives private (${policy.bytes} of ${policy.capBytes} bytes). Free space in the bucket policy first (ADR 0145).`;
      await alertIfPolicyFull(env, new BucketPolicyFullError(why, policy.bytes, "publication"));
      return refuse(409, "bucket_policy_full", why);
    }
  }
  try {
    const { staged } = await readMarkers(run);
    const dataset = await annexedDataset(run, staged?.trim() ?? null);
    await checkRecordedPlace(repoName, pat, dataset, run.destination);
  } catch (err) {
    if (err instanceof PromotionStop) {
      return refuse(409, "promotion_destination_not_empty", `${err.reason}.`, err.key);
    }
    if (!(err instanceof AnnexRepointRefused)) throw err;
    const why = `${err.message}. An administrator has to correct that branch first.`;
    return refuse(409, "promotion_git_annex", why);
  }
  return null;
}

// --- The record ------------------------------------------------------------------------------------

/** Begin the record of a promotion. Binds: the dataset, and 1 to do it whatever the statement before did. */
const BEGIN_RECORD_SQL = `INSERT OR REPLACE INTO dataset_promotions (dataset_id, run_id, started_at)
   SELECT ?, lower(hex(randomblob(8))), datetime('now') WHERE changes() > 0 OR ? = 1`;

/**
 * Take `prepublish` to `promoting`, and begin its record, if nobody has, and no move from its old public root is
 * under way: old private files there would be published with it, or the move would delete what is copied there.
 */
async function beginPromotion(db: D1Database, datasetId: string): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE datasets AS d SET storage_location = 'promoting', updated_at = datetime('now')
          WHERE d.dataset_id = ? AND d.storage_location = 'prepublish'
            AND NOT ${ENTRY_MUST_STAY_SQL} AND NOT ${MIGRATION_LEASED_SQL}`,
      )
      .bind(datasetId),
    db.prepare(BEGIN_RECORD_SQL).bind(datasetId, 0),
    // The look at its files has been used; the copying begins a run of its own.
    ...forgetRunStatements(db, datasetId, {
      kind: "promotion",
      stage: "check",
      now: "promoting",
    }),
  ]);
}

/** The id of the promotion under way, which its continuations carry. */
async function promotionRunId(db: D1Database, datasetId: string): Promise<string> {
  const read = () =>
    db
      .prepare("SELECT run_id FROM dataset_promotions WHERE dataset_id = ?")
      .bind(datasetId)
      .first<{ run_id: string }>();
  let row = await read();
  if (row === null) {
    // The row was put to `promoting` by hand: the copying needs the record all the same.
    await db.prepare(BEGIN_RECORD_SQL).bind(datasetId, 1).run();
    row = await read();
  }
  if (row === null) throw new Error("the promotion's record could not be made");
  return row.run_id;
}

/**
 * What a row that says where its files are now says of its archive: nothing. No copy is made of the zip, so a row
 * that said `ready` would offer one that is not there. As terms of the SET that changes the location.
 */
export const NO_ARCHIVE_SQL = `archive_status = NULL, archive_size = NULL, archive_retry_count = 0,
                archive_skip_reason = NULL, archive_complete = NULL,
                archive_absent_files = NULL, archive_declared_files = NULL,
                sweep_stamps = json_remove(sweep_stamps, '$.archive_checked_at')`;

/**
 * Take `promoting` to `public`, the end of the promotion. The archive's state goes with it: the zip is not
 * copied, so a row that said `ready` would offer one that is not there, until the publication's tag has
 * built it again. The rest of the batch happens only if the row changed.
 */
async function finishPromotion(
  db: D1Database,
  datasetId: string,
  approverId: number,
): Promise<boolean> {
  const [changed] = await db.batch([
    db
      .prepare(
        `UPDATE datasets
            SET storage_location = 'public',
                ${NO_ARCHIVE_SQL},
                updated_at = datetime('now')
          WHERE dataset_id = ? AND storage_location = 'promoting'`,
      )
      .bind(datasetId),
    db.prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL).bind(
      ...auditLogParams({
        userId: approverId,
        action: "dataset_promoted",
        resourceType: "dataset",
        resourceId: datasetId,
      }),
    ),
    db
      .prepare(
        `UPDATE dataset_promotions
            SET finished_at = datetime('now'), multipart = NULL,
                copy_seconds = COALESCE(copy_seconds, strftime('%s', 'now') - strftime('%s', started_at)),
                stopped_at = NULL, stopped_phase = NULL, stopped_key = NULL, stopped_reason = NULL
          WHERE dataset_id = ? AND finished_at IS NULL AND changes() > 0`,
      )
      .bind(datasetId),
    ...forgetRunStatements(db, datasetId, { kind: "promotion", stage: "copy", now: "public" }),
  ]);
  if ((changed?.meta.changes ?? 0) > 0) return true;
  return (await readPlace(db, datasetId))?.location === "public";
}

async function readPlace(db: D1Database, datasetId: string) {
  const row = await db
    .prepare("SELECT storage_location, license_tier FROM datasets WHERE dataset_id = ?")
    .bind(datasetId)
    .first<{ storage_location: string; license_tier: string | null }>();
  return row === null
    ? null
    : { location: parseStorageLocation(row.storage_location), licenseTier: row.license_tier };
}

async function recordStop(
  db: D1Database,
  datasetId: string,
  stop: { phase: string; key: string | null; reason: string } | null,
): Promise<void> {
  try {
    await db
      .prepare(
        `UPDATE dataset_promotions
            SET stopped_at = CASE WHEN ?2 IS NULL THEN NULL ELSE datetime('now') END,
                stopped_phase = ?2, stopped_key = ?3, stopped_reason = ?4
          WHERE dataset_id = ?1`,
      )
      .bind(datasetId, stop?.phase ?? null, stop?.key ?? null, stop?.reason ?? null)
      .run();
  } catch (err) {
    console.error(`${TAG} ${datasetId}: could not record where it stopped:`, err);
  }
}

/** What `publish status` says of a promotion under way: where it stands, and what stopped it. */
export interface PromotionStatus {
  state: "running" | "stopped";
  phase: string | null;
  key: string | null;
  reason: string | null;
  /** How far it is, when its files are copied in lanes: the pass, what is done, and of how much once that is known. */
  pass: number | null;
  done: { objects: number; bytes: number } | null;
  total: { objects: number; bytes: number } | null;
  /** Whether nobody has worked on its lanes for some minutes: then it waits for an approval. */
  quiet: boolean;
}

/**
 * The promotion of a dataset that is being moved, or null for any other. The lanes may have stopped, or gone on,
 * since an approval last said how it stands, so what their run says comes first.
 */
export async function promotionStatus(
  db: D1Database,
  datasetId: string,
): Promise<PromotionStatus | null> {
  const row = await db
    .prepare(
      `SELECT p.run_id, p.stopped_phase, p.stopped_key, p.stopped_reason
         FROM dataset_promotions p JOIN datasets d ON d.dataset_id = p.dataset_id
        WHERE p.dataset_id = ? AND d.storage_location = 'promoting'`,
    )
    .bind(datasetId)
    .first<PromotionRow>();
  if (row === null) return null;
  const run = await readRun(db, datasetId);
  const lanes = run?.run_id === row.run_id ? run : null;
  const stopped = lanes !== null && lanes.done_at === null ? lanes : row;
  return {
    state: stopped.stopped_phase === null ? "running" : "stopped",
    phase: stopped.stopped_phase,
    key: stopped.stopped_key,
    reason: stopped.stopped_reason,
    pass: lanes?.pass ?? null,
    done: lanes && { objects: lanes.objects, bytes: lanes.bytes },
    total:
      lanes?.planned === 1 ? { objects: lanes.planned_objects, bytes: lanes.planned_bytes } : null,
    quiet: lanes?.quiet === 1,
  };
}

// --- The step ----------------------------------------------------------------------------------------

/** What the message says it was doing. */
const PHASE_WORDS: Record<string, string> = {
  policy: "writing the entry that keeps its derivatives private",
  marker: "copying its git-annex marker",
  counting: "counting the staged files",
  "git-annex": "recording the new place on its git-annex branch",
  finish: "recording that it is done",
};

/**
 * The lanes stopped at something that may pass by itself, and has not in `MAX_STOPS` stops in a row. It is answered
 * with a status that no CLI asks again after: 0.10.80 begins its count of failures anew with every answer between two
 * stops, and would never end.
 */
class LanesGaveUp extends Error {
  constructor(readonly stop: PromotionStop) {
    super(stop.reason);
    this.name = "LanesGaveUp";
  }
}

/** The error that a run of lanes was stopped by, as the approval's own copying would have thrown it. */
function stopOfLanes({
  stop,
  gaveUp,
}: Extract<StageOutcome, { kind: "stopped" }>): PromotionStop | LanesGaveUp {
  const thrown = new PromotionStop(
    stop.phase as PromotionStop["phase"],
    stop.key,
    stop.reason,
    stop.retry,
    undefined,
    stop.needs as PromotionStop["needs"],
  );
  return gaveUp ? new LanesGaveUp(thrown) : thrown;
}

const GAVE_UP_WORDS =
  "It was tried again and again without getting any further, and is not tried by itself any more.";

/** {@link checkStagedFiles} in lanes: the same answers, and the run's id for the continuation. */
async function checkInLanes(
  { env, datasetId, requestId }: PromotionArgs,
  from: CheckContinuation | null,
  budget: CallBudget,
): Promise<{ done: boolean; cursor: CheckCursor; run?: string }> {
  const checked = await driveStage({
    env,
    datasetId,
    kind: "promotion",
    stage: "check",
    requestId,
    follows: from?.run ?? null,
    budget,
  });
  // Denied or withdrawn meanwhile: the next call finds no request, and says so.
  if (checked.kind === "gone") {
    return { done: false, cursor: { after: null, objects: 0, bytes: 0 } };
  }
  if (checked.kind === "stopped") {
    // One that may pass by itself says nothing about a file.
    throw checked.stop.retry && !checked.gaveUp
      ? new Error(checked.stop.reason)
      : stopOfLanes(checked);
  }
  return {
    done: checked.kind === "done",
    cursor: { after: null, ...checked.done },
    run: checked.runId,
  };
}

/**
 * One call's worth of the promotion of a dataset under approval. `public` is done at once, with one read of
 * the row and no request to S3.
 */
export async function promoteForApproval(args: PromotionArgs): Promise<PromotionOutcome> {
  const { env, datasetId } = args;
  const db = env.DB;
  let place = await readPlace(db, datasetId);
  if (place === null) throw new Error(`no dataset row for ${datasetId}`);
  if (place.location === "public") return { kind: "done" };
  const moving = await refuseWhileMigrating(db, datasetId);
  if (moving) return { kind: "refused", status: 409, key: null, ...moving };

  const run = copyRun(env, datasetId);
  // Null without the queue: then this call does the work of the lanes itself, and the next one goes on.
  const lanes = env.COPY_LANES ? callBudget(env) : null;
  if (place.location === "prepublish") {
    try {
      const problem = await problemBeforeStart(args, place.licenseTier, run);
      if (problem) return problem;
      const from = decoded(args.continuation, checkContinuationSchema);
      const mine = from?.checking === datasetId ? from : null;
      const {
        done,
        cursor,
        run: checkRun,
      } = lanes
        ? await checkInLanes(args, mine, lanes)
        : {
            ...(await checkStagedFiles(run, mine?.cursor ?? { after: null, objects: 0, bytes: 0 })),
            run: undefined,
          };
      if (!done) {
        // Not begun: the row and the request stay as they are, and it can be denied.
        return {
          kind: "more",
          continuation: encodeContinuation({ checking: datasetId, cursor, run: checkRun }),
          pass: 0,
          done: { objects: cursor.objects, bytes: cursor.bytes },
          total: null,
        };
      }
    } catch (err) {
      if (err instanceof PromotionStop) {
        // A push goes by sizes: it sends a file again that has the wrong one, and finds nothing to do for
        // one that has the right one.
        if (err.needs === "unaddressable") {
          const why = `${err.reason}. Nothing is lost. Its depositor gives it a key made from its content: git annex migrate --backend=SHA256E on that file, git commit, and nemar dataset push. A NEMAR administrator then finishes it (section 9 of .context/sts-policy-canary-runbook.md).`;
          return refusal(datasetId, 409, "promotion_file_address", why, err.key);
        }
        if (err.needs === "unexpected") {
          const why = `${err.reason}. A NEMAR administrator has to find out first what it is (section 9 of .context/sts-policy-canary-runbook.md).`;
          return refusal(datasetId, 409, "promotion_file_name", why, err.key);
        }
        const first =
          err.needs === "checksum"
            ? "Sending it again with nemar dataset push does not help, because it is there in full: a NEMAR administrator has to store it again with a CRC64NVME checksum (section 9 of .context/sts-policy-canary-runbook.md)."
            : "It has to be sent again first: nemar dataset push, from a clone that has the file.";
        const why = `${err.reason}. ${first}`;
        return refusal(datasetId, 409, "promotion_file_not_right", why, err.key);
      }
      const why = err instanceof Error ? err.message : String(err);
      if (err instanceof LanesGaveUp) {
        const said = `what has to be checked first could not be read (${why}). ${GAVE_UP_WORDS} When the cause is gone, approving again with --resume looks at the files again.`;
        return refusal(datasetId, 409, "promotion_not_checked", said, err.stop.key);
      }
      return refusal(
        datasetId,
        503,
        "promotion_not_checked",
        `what has to be checked first could not be read (${why}). Approve again with --resume.`,
      );
    }
    await args.onStart();
    await beginPromotion(db, datasetId);
    place = await readPlace(db, datasetId);
    // Another approval began it, or has finished it since.
    if (place?.location === "public") return { kind: "done" };
    if (place?.location !== "promoting")
      throw new Error(`the promotion of ${datasetId} did not begin`);
  } else {
    await args.onStart();
  }

  let phase = "policy";
  try {
    if (isDerivativeCarveOutTier(place.licenseTier)) {
      // Asked every call and written only when it is missing; it reads back what it wrote.
      await markDatasetPublic(run.options, datasetId, policyWriteContext(env), "publication");
    }
    phase = "marker";
    const uuid = await promoteMarker(run);

    phase = "counting";
    const runId = await promotionRunId(db, datasetId);
    const given = decodeContinuation(args.continuation, runId);
    let copied: { objects: number; pass: number };
    if (lanes) {
      phase = "objects";
      const moved = await driveStage({
        env,
        datasetId,
        kind: "promotion",
        stage: "copy",
        runId,
        requestId: null,
        follows: given === null ? null : runId,
        budget: lanes,
      });
      if (moved.kind === "gone") {
        // Another approval has ended the promotion.
        if ((await readPlace(db, datasetId))?.location === "public") return { kind: "done" };
        throw new Error("the dataset's row is not being promoted any more");
      }
      if (moved.kind === "stopped") throw stopOfLanes(moved);
      await recordStop(db, datasetId, null);
      if (moved.kind === "more") {
        const { pass, done, total } = moved;
        // The cursor is for a Worker without the queue, which would begin its passes from the first file.
        const continuation = encodeContinuation({ run: runId, cursor: FIRST_CURSOR, total });
        return { kind: "more", continuation, pass, done, total };
      }
      copied = { objects: moved.done.objects, pass: moved.pass };
    } else {
      const from = given ?? {
        run: runId,
        cursor: FIRST_CURSOR,
        total: await countStagedFiles(run),
      };

      phase = "objects";
      const { done, cursor } = await copyStagedFiles(run, from.cursor);
      await recordStop(db, datasetId, null);
      if (!done) {
        return {
          kind: "more",
          continuation: encodeContinuation({ ...from, cursor }),
          pass: cursor.pass,
          done: { objects: cursor.objects, bytes: cursor.bytes },
          total: from.total,
        };
      }
      copied = cursor;
    }

    phase = "git-annex";
    const uncovered = await uncoveredAtSource(env, run.source);
    if (uncovered !== null) {
      // Whoever puts it in its place may put it among the files: they are all looked at again then.
      if (lanes) await forgetRun(db, { run_id: runId });
      throw new PromotionStop(
        "objects",
        uncovered,
        "the staged storage holds something a publication does not know how to move",
        false,
      );
    }
    const dataset = await annexedDataset(run, uuid);
    await recordPlace(args.repoName, args.pat, dataset, run.destination);

    phase = "finish";
    if (!(await finishPromotion(db, datasetId, args.approverId))) {
      throw new Error("the dataset's row is not being promoted any more");
    }
    console.log(`${TAG} ${datasetId}: promoted, ${copied.objects} objects, ${copied.pass} passes`);
    return { kind: "done" };
  } catch (err) {
    await alertIfPolicyFull(env, err);
    const gaveUp = err instanceof LanesGaveUp;
    const stop = gaveUp ? err.stop : err instanceof PromotionStop ? err : null;
    const at = stop?.phase ?? phase;
    const reason = stop?.reason ?? (err instanceof Error ? err.message : String(err));
    const retry = stop
      ? stop.retry
      : !(err instanceof AnnexRepointRefused || err instanceof BucketPolicyFullError);
    console.error(`${TAG} ${datasetId}: stopped at ${at}: ${reason}`, stop?.cause ?? "");
    await recordStop(db, datasetId, { phase: at, key: stop?.key ?? null, reason });
    const next = retry
      ? `${gaveUp ? `${GAVE_UP_WORDS} ` : ""}The staged data is complete, and approving again with --resume goes on from here.`
      : "The staged data is complete, but this does not pass by itself: a NEMAR administrator has to repair it first (section 9 of .context/sts-policy-canary-runbook.md), and approve again with --resume after that.";
    return {
      kind: "stopped",
      status: retry && !gaveUp ? 500 : 409,
      code: "promotion_stopped",
      phase: at,
      key: stop?.key ?? null,
      error: `Moving ${datasetId} to public storage stopped while ${PHASE_WORDS[at] ?? `copying ${at}/`}: ${reason}. ${next}${stop?.key ? ` The file is named by: nemar dataset publish status ${datasetId}` : ""}`,
    };
  }
}

// --- The lock step after a promotion -------------------------------------------------------------------

/** How the `s3_lock` step of a publication that promoted its dataset stands, in the numbers the step answers with. */
export interface LockInLanes {
  done: boolean;
  /** Objects locked since the caller's last answer, and in all once they were counted. */
  batch: number;
  total: number | undefined;
  continuation: string;
  stop: { key: string | null; reason: string } | null;
}

/** What the lock step's continuation says when it is done in lanes: the run, and how many the caller knows of. */
const LOCK_TOKEN = /^lanes:([0-9a-f-]{36}):(\d{1,15})$/;

/**
 * The lock step's continuation as S3 may be asked with it. One of the lanes means nothing there: the queue was taken
 * away between two calls, and the step begins with the first object.
 */
export const withoutLanesToken = (continuation: string | undefined): string | undefined =>
  continuation !== undefined && LOCK_TOKEN.test(continuation) ? undefined : continuation;

/**
 * Lock every object of a dataset that this very request has promoted, in lanes; or null for any other dataset, and
 * without the queue, where the step does it itself. The promotion has locked each data file it verified; this is the
 * step's own look at everything under `<id>/objects/`, which counts 100 objects a call otherwise.
 */
export async function lockAfterPromotion({
  env,
  datasetId,
  requestId,
  continuation,
}: Pick<
  PromotionArgs,
  "env" | "datasetId" | "requestId" | "continuation"
>): Promise<LockInLanes | null> {
  if (!env.COPY_LANES) return null;
  const promoted = await env.DB.prepare(
    `SELECT 1 AS yes FROM dataset_promotions p
       JOIN publication_requests q ON q.dataset_id = p.dataset_id AND q.id = ?2
      WHERE p.dataset_id = ?1 AND p.finished_at >= datetime(q.requested_at)`,
  )
    .bind(datasetId, requestId)
    .first<{ yes: number }>();
  if (promoted === null) return null;
  const [, follows = null, known = "0"] = LOCK_TOKEN.exec(continuation ?? "") ?? [];
  const call: StageCall = {
    env,
    datasetId,
    kind: "promotion",
    stage: "lock",
    requestId,
    follows,
    budget: callBudget(env),
  };
  const locked = await driveStage(call);
  if (locked.kind === "gone") throw new Error("the dataset is not at its public place any more");
  const total = locked.kind === "done" ? locked.done.objects : locked.total?.objects;
  return {
    done: locked.kind === "done",
    batch: Math.max(0, locked.done.objects - (locked.runId === follows ? Number(known) : 0)),
    total,
    continuation: `lanes:${locked.runId}:${locked.done.objects}`,
    stop: locked.kind === "stopped" ? locked.stop : null,
  };
}

// --- The look afterwards ------------------------------------------------------------------------------

/**
 * How long after a promotion the source is looked at once more. An upload session issued just before the
 * row changed lives for at most two hours and can still write; ten minutes on top for one that was being
 * issued then.
 */
const LATE_AFTER = "-130 minutes";

/** Promotions looked at in one run, and what a run may do in all: the daily tick is shared. */
const LATE_ROWS = 10;
const LATE_MS = 120_000;
const LATE_REQUESTS = 1000;

export interface LateCheckResult {
  skipped: boolean;
  checked: number;
  /** Datasets for which something had arrived, all of it copied now. */
  copied: number;
  unfinished: number;
  /** Datasets with a staged file that a person has to settle ({@link KeptPublic}). */
  kept: number;
  failed: number;
}

const nothingYet = (): LateCheckResult => ({
  skipped: false,
  checked: 0,
  copied: 0,
  unfinished: 0,
  kept: 0,
  failed: 0,
});

/** What `late_cursor` holds: how far the look got, and what its last pass has kept so far. */
interface LateProgress {
  cursor: CopyCursor;
  kept: KeptPublic;
}

/** What the record of kept files holds (`late_kept`, `cleanup_kept`). */
export interface KeptRecord<Because extends string> extends KeptFiles<Because> {
  /** Whether a mail about exactly these files was delivered. */
  told: boolean;
}

/**
 * Look once at the source of each dataset promoted more than two hours ago and copy, by the promotion's own
 * rules, what arrived after its last listing: the staged copy is deleted later, and with it a file nobody
 * copied. It deletes nothing, and replaces nothing the publication has written since. A dataset it cannot
 * finish is taken up again the next day, and the administrators are told when something is wrong. Production
 * only.
 *
 * A LATE FILE WHOSE PUBLIC ONE HAS OTHER BYTES is left where it is, and so is an older one that has no public
 * one (deleted since, or landed late under the date its upload began). `late_checked_at` then stays NULL, which
 * keeps the staged copy from being deleted. The administrators are told once about the same files (again
 * when they change, or when the mail did not go out). They settle it in the bucket, and that is the
 * acknowledgment: with the staged file deleted (a plain delete, the version stays), or the public one made
 * the same, the next look finds nothing to report and finishes. Until then the job is not failing.
 *
 * Listings, plus the promotion's requests for each object written since it began: at most
 * {@link LATE_REQUESTS} requests to S3 a run, and four D1 statements a dataset, more only for one with a
 * late object of several parts. It rejects when a dataset could not be checked, after the others were.
 */
export async function runPromotionLateCheck(env: Bindings): Promise<LateCheckResult> {
  const result = nothingYet();
  if (isNonProductionEnv(env)) return { ...result, skipped: true };
  await checkLatePromotions(env, result);
  if (result.failed > 0) throw new Error(`${result.failed} dataset(s) could not be checked`);
  return result;
}

/**
 * Tell the administrators, by the mail `alert` makes, of staged files that need a person, unless they were
 * told of these already (`recorded`). What to record.
 */
export async function reportKept<Because extends string>(
  env: Bindings,
  { count, files }: KeptFiles<Because>,
  recorded: string | null,
  alert: StoragePolicyAlert,
): Promise<KeptRecord<Because>> {
  const before = recorded === null ? null : (JSON.parse(recorded) as KeptRecord<Because>);
  const same = before?.count === count && JSON.stringify(before.files) === JSON.stringify(files);
  if (same && before.told) return before;
  const delivered = await notifyStoragePolicyAlert(env, alert);
  return { count, files, told: delivered > 0 };
}

/** {@link runPromotionLateCheck} without its fence. */
export async function checkLatePromotions(
  env: Bindings,
  result: LateCheckResult = nothingYet(),
): Promise<LateCheckResult> {
  const { results } = await env.DB.prepare(
    `SELECT p.dataset_id, p.started_at, p.late_cursor, p.late_kept
       FROM dataset_promotions p JOIN datasets d ON d.dataset_id = p.dataset_id
      WHERE d.storage_location = 'public' AND p.late_checked_at IS NULL
        AND p.finished_at <= datetime('now', ?)
      ORDER BY p.late_tried_at IS NOT NULL, p.late_tried_at, p.finished_at LIMIT ?`,
  )
    .bind(LATE_AFTER, LATE_ROWS)
    .all<{
      dataset_id: string;
      started_at: string;
      late_cursor: string | null;
      late_kept: string | null;
    }>();
  const until = Date.now() + LATE_MS;
  let requests = LATE_REQUESTS;
  for (const row of results) {
    const callMs = until - Date.now();
    if (callMs <= 0 || requests <= 0) break;
    const run = copyRun(env, row.dataset_id, { callMs, requests });
    try {
      // Before the work: one that cannot be finished must not take the turn of the others every day.
      await env.DB.prepare(
        "UPDATE dataset_promotions SET late_tried_at = datetime('now') WHERE dataset_id = ?",
      )
        .bind(row.dataset_id)
        .run();
      const from: LateProgress = row.late_cursor
        ? JSON.parse(row.late_cursor)
        : { cursor: FIRST_CURSOR, kept: { count: 0, files: [] } };
      // A minute of margin: the row's clock is D1's and an object's date is S3's.
      const since = Date.parse(`${row.started_at.replace(" ", "T")}Z`) - 60_000;
      const { done, cursor } = await copyStagedFiles(run, from.cursor, { since, kept: from.kept });
      let kept: KeptRecord<KeptBecause> | null = null;
      if (done && from.kept.count > 0) {
        const { count, files } = from.kept;
        console.warn(
          `${TAG} late check of ${row.dataset_id}: ${count} staged file(s) not settled yet`,
        );
        kept = await reportKept(env, from.kept, row.late_kept, {
          condition: "promotion_late_kept",
          datasetId: row.dataset_id,
          count,
          files,
        });
      }
      const checked = done && kept === null;
      await env.DB.prepare(
        `UPDATE dataset_promotions
            SET late_cursor = ?1, late_checked_at = CASE WHEN ?2 THEN datetime('now') END,
                late_kept = CASE WHEN ?3 THEN ?4 ELSE late_kept END
          WHERE dataset_id = ?5`,
      )
        .bind(
          done ? null : JSON.stringify({ cursor, kept: from.kept } satisfies LateProgress),
          checked ? 1 : 0,
          done ? 1 : 0,
          kept === null ? null : JSON.stringify(kept),
          row.dataset_id,
        )
        .run();
      if (!done) result.unfinished += 1;
      else if (kept !== null) result.kept += 1;
      else result.checked += 1;
      if (done && cursor.pass > 1) result.copied += 1;
    } catch (err) {
      result.failed += 1;
      const reason = err instanceof Error ? err.message : String(err);
      const key = err instanceof PromotionStop ? err.key : null;
      console.error(`${TAG} late check of ${row.dataset_id} failed: ${reason}`);
      await notifyStoragePolicyAlert(env, {
        condition: "promotion_late_failed",
        datasetId: row.dataset_id,
        reason: key ? `${reason} (${key})` : reason,
      });
    }
    requests -= run.requests;
  }
  return result;
}
