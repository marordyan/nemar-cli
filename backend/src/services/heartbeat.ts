/**
 * The Worker half of the heartbeat ledger (the ADR "Every scheduled job reports to one heartbeat
 * ledger"; migration 0184 holds the tables and says what each column means).
 *
 * `heartbeatHandlers(handlers)` wraps `scheduled` only (queue, email and fetch pass through) and sits
 * INSIDE `guardD1Handlers`, so the D1 guard's per-invocation state and counts are in place:
 *  1. at the start, one `batch` writes the tick's row in `scheduled_tick_runs` and, when the registry
 *     knows the trigger, the trigger's own heartbeat (`tick-30m`, `tick-daily`, `tick-mesh`,
 *     `tick-import-release`, `tick-runner-feed`, `tick-availability-report`) as `ok`.
 *     It is sent and NOT awaited: a slow or hung ledger write never delays the jobs;
 *  2. the handler runs at once, inside the tick's `AsyncLocalStorage` (env, clock, the beats it starts);
 *  3. after the handler returns (or throws), one `ctx.waitUntil` waits for the start's write and every
 *     beat to settle, beats started meanwhile included, and completes the tick row with `finished_at`,
 *     `jobs`, `jobs_failed` and the invocation's D1 totals (the ledger's own statements among them, all
 *     but this last one).
 * A handler's throw is rethrown unchanged even if registering the ledger's `waitUntil` fails.
 * A cron the ledger's CHECK would refuse (empty, over 64 characters, or a character other than a digit,
 * a letter, a space or one of `*`, `/`, `,`, `#`, `?`, `-`) is stored as `unknown`, so one odd trigger
 * cannot fail the start's whole batch.
 *
 * `beat(id, work)` is how a job reports. It returns `work()`'s own promise, so it settles exactly as the
 * job does: the same value, the same rejection object, and every `.then` and `.catch` a caller chains
 * runs as before. A synchronous throw in `work` becomes a rejection. Inside a tick it runs `work` in a D1
 * counting scope and, when the job settles, upserts the job's row in ONE statement: `ok` on a value
 * (`last_ok_at`, `consecutive_failures` back to 0), `failed` on a rejection (`last_failed_at`, one more
 * consecutive failure, `last_error` the error's class name cut to 64 characters, never its message).
 * Outside a tick (an admin route, a test) `beat` runs the work and writes nothing.
 *
 * ONLY A REJECTION IS A FAILURE. The daily check can return `BEAT_SKIPPED` to leave its ledger row
 * untouched when it did not run. A job that catches its own failure and resolves is recorded `ok`. So a
 * call site wraps the RAW job call and chains its own handlers after it:
 * `beat("<id>", () => job(env)).then(...).catch(...)`, never `beat("<id>", () => job(env).catch(...))`,
 * whose `.catch` would turn every failure into `ok`.
 *
 * MAINTENANCE. While MAINTENANCE_MODE is on, a job that is not in `MAINTENANCE_JOBS` does not run: `beat`
 * logs one line and rejects with `MaintenanceSkip`, which the call site's own `.catch` logs as well, and
 * the job's ledger row keeps its last real run. A site with no `.catch` hands the skip to `waitUntil`,
 * which drops it, so a skip never makes the invocation an exception.
 *
 * HANDLED. `beat` chains the ledger write onto the job's promise, which marks that promise handled: a
 * beat-wrapped job with no `.catch` of its own no longer raises an unhandled rejection, and its failure
 * is seen only in the ledger (`failed`, its class name) and the tick's `jobs_failed`.
 *
 * A ledger write that fails is logged once, with the job id (or the tick's cron) and the error's class
 * name, and changes no job's outcome and no handler's. Inside the guard's invocation a write refused for
 * a transient D1 reason is also logged by the guard as `[d1-guard] unavailable ...`; that line is the
 * ledger's, not a job failure. A job that never settles writes no row and leaves its tick row
 * unfinished; read against the registry it becomes late, which is the point. A tick-start write that
 * never settles also leaves the tick row unfinished (its jobs' own rows are still written).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { currentD1Counts, trackD1 } from "../lib/d1-guard";
import { toSqlDatetime } from "../lib/sql-time";
import { maintenanceRefuses } from "../middleware/maintenance";
import type { NonFetchHandlers } from "../middleware/server-errors";
import type { Bindings } from "../types/bindings";
import { MAINTENANCE_JOBS } from "./cron-safety";
import { type HeartbeatSource, triggerEntryFor } from "./heartbeat-registry";

/**
 * One run's outcome into `job_heartbeats`, in one statement. Binds: job id, source, started, finished,
 * outcome, error word (NULL for `ok`), D1 calls, D1 statements. Every outcome but `ok` counts as a failure;
 * `last_ok_at`, `last_failed_at` and `last_error` keep their values through runs of the other kind.
 */
export const UPSERT_HEARTBEAT_SQL = `INSERT INTO job_heartbeats (
    job_id, source, first_seen_at, last_started_at, last_finished_at, last_outcome,
    last_ok_at, last_failed_at, consecutive_failures, last_error,
    last_d1_calls, last_d1_statements, updated_at)
  VALUES (?1, ?2, ?3, ?3, ?4, ?5,
    CASE WHEN ?5 = 'ok' THEN ?4 END, CASE WHEN ?5 <> 'ok' THEN ?4 END,
    CASE WHEN ?5 = 'ok' THEN 0 ELSE 1 END, ?6, ?7, ?8, ?4)
  ON CONFLICT (job_id) DO UPDATE SET
    last_started_at = excluded.last_started_at,
    last_finished_at = excluded.last_finished_at,
    last_outcome = excluded.last_outcome,
    last_ok_at = COALESCE(excluded.last_ok_at, job_heartbeats.last_ok_at),
    last_failed_at = COALESCE(excluded.last_failed_at, job_heartbeats.last_failed_at),
    consecutive_failures = CASE WHEN excluded.last_outcome = 'ok' THEN 0
      ELSE job_heartbeats.consecutive_failures + 1 END,
    last_error = COALESCE(excluded.last_error, job_heartbeats.last_error),
    last_d1_calls = excluded.last_d1_calls,
    last_d1_statements = excluded.last_d1_statements,
    updated_at = excluded.updated_at`;

/** A tick's row at its start. Binds: cron, started. */
export const INSERT_TICK_RUN_SQL =
  "INSERT INTO scheduled_tick_runs (cron, started_at) VALUES (?1, ?2) RETURNING id";

/** A tick's row at its end. Binds: finished, jobs, failed jobs, D1 calls, D1 statements, row id. */
export const FINISH_TICK_RUN_SQL = `UPDATE scheduled_tick_runs
  SET finished_at = ?1, jobs = ?2, jobs_failed = ?3, d1_calls = ?4, d1_statements = ?5
  WHERE id = ?6`;

/** What the ledger stores for a cron it cannot store as given (none: a test's event, or a bad value). */
const UNKNOWN_CRON = "unknown";

/** A cron the `scheduled_tick_runs.cron` CHECK accepts: 1 to 64 digits, letters, spaces, `*`, `/`, `,`, `#`, `?` or `-`. */
const STORABLE_CRON = /^[0-9A-Za-z */,#?-]{1,64}$/;

/** Every outcome `job_heartbeats.last_outcome` holds; all but `ok` are failures. */
export type HeartbeatOutcome = "ok" | "failed" | "cancelled" | "timed_out" | "disabled";

/** A `job_heartbeats` row, as migration 0184 declares it. */
export interface JobHeartbeatRow {
  job_id: string;
  source: HeartbeatSource;
  first_seen_at: string;
  last_started_at: string | null;
  last_finished_at: string | null;
  last_outcome: HeartbeatOutcome | null;
  last_ok_at: string | null;
  last_failed_at: string | null;
  consecutive_failures: number;
  last_error: string | null;
  last_run_url: string | null;
  last_d1_calls: number | null;
  last_d1_statements: number | null;
  updated_at: string;
}

/** A `scheduled_tick_runs` row, as migration 0184 declares it; the end's columns are NULL until then. */
export interface ScheduledTickRunRow {
  id: number;
  cron: string;
  started_at: string;
  finished_at: string | null;
  jobs: number | null;
  jobs_failed: number | null;
  d1_calls: number | null;
  d1_statements: number | null;
}

/** Where a credential's state was probed. */
export type CredentialSource = "worker" | "ci" | "host";

/** A credential's probed state. */
export type CredentialState = "ok" | "expiring" | "expired" | "rejected" | "no_expiry";

/** A `credential_states` row, as migration 0184 declares it. */
export interface CredentialStateRow {
  label: string;
  source: CredentialSource;
  state: CredentialState;
  expires_at: string | null;
  checked_at: string;
}

/** A time in the form `datetime()` writes: `YYYY-MM-DD HH:MM:SS`, UTC. */
export function ledgerTime(date: Date): string {
  return toSqlDatetime(date.getTime());
}

/**
 * The `last_error` word for a rejection: the error's `name` with anything outside `[A-Za-z0-9_.:-]`
 * dropped, cut to 64 characters; `unnamed` when that leaves nothing, `non-error` for a thrown value that
 * carries no string name. Never the message.
 */
export function errorWord(err: unknown): string {
  let name: unknown;
  try {
    // A `name` getter can throw; reading it must never replace the outcome.
    name = typeof err === "object" && err !== null ? (err as { name?: unknown }).name : undefined;
  } catch {
    name = undefined;
  }
  if (typeof name !== "string") return "non-error";
  const word = name.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64);
  return word === "" ? "unnamed" : word;
}

/** The most of an error's message a log line carries. */
const ERROR_DETAIL_MESSAGE_LIMIT = 200;

/**
 * What a log line must not repeat, each with what replaces it. Shapes, not a proof: a credential in
 * a form not listed here would pass.
 */
const CREDENTIAL_SHAPES: readonly [RegExp, string][] = [
  // An Authorization value. `token` only before 16 or more credential characters, so prose survives.
  [/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]"],
  [/\btoken\s+[A-Za-z0-9._~+/=-]{16,}/gi, "token [redacted]"],
  // A GitHub token, wherever it starts (`_` before it is not a boundary that exempts it).
  [/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "[redacted]"],
  // A JSON Web Token: three base64url segments, the first a JSON object.
  [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]"],
  // The user and password of a URL.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@"],
  // A signed URL's query values.
  [
    /(?<![A-Za-z0-9])(X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|sig|signature|token|access_token)=[^&\s]+/gi,
    "$1=[redacted]",
  ],
];

/**
 * A rejection for a LOG line, never for the ledger (`last_error` stays {@link errorWord}'s one word):
 * the word, then the error's message on one line, cut to 200 characters, with every shape in
 * {@link CREDENTIAL_SHAPES} replaced by `[redacted]` before the cut. Only the word when there is no
 * string message. The class name alone could not say which call a `TypeError` came from.
 */
export function errorDetail(err: unknown): string {
  const word = errorWord(err);
  let message: unknown;
  try {
    // A `message` getter can throw; reading it must never replace the outcome.
    message =
      typeof err === "object" && err !== null ? (err as { message?: unknown }).message : undefined;
  } catch {
    message = undefined;
  }
  if (typeof message !== "string") return word;
  const line = CREDENTIAL_SHAPES.reduce((text, [shape, to]) => text.replace(shape, to), message)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, ERROR_DETAIL_MESSAGE_LIMIT);
  return line === "" ? word : `${word}: ${line}`;
}

interface TickState {
  db: D1Database;
  now: () => Date;
  /** One per beat started in the tick: resolves to true when the job failed, once its row is written. */
  pending: Promise<boolean>[];
  /** MAINTENANCE_MODE is on: only `MAINTENANCE_JOBS` run. */
  maintenance: boolean;
}

const tick = new AsyncLocalStorage<TickState>();

/** The work did not run; keep its previous ledger outcome and timestamps. */
export const BEAT_SKIPPED: unique symbol = Symbol("beat-skipped");

/** Why a job did not run while MAINTENANCE_MODE is on. No stack: a skip is not a fault. */
export class MaintenanceSkip extends Error {
  constructor(id: string) {
    super(`${id} skipped: maintenance mode is on`);
    this.name = "MaintenanceSkip";
    this.stack = undefined;
  }
}

function logLedgerFailure(subject: string, err: unknown): void {
  console.error(`[heartbeat] ledger write failed ${subject} error=${errorWord(err)}`);
}

async function recordRun(
  state: TickState,
  id: string,
  startedAt: string,
  failure: string | null,
  counts: { calls: number; statements: number },
): Promise<boolean> {
  const outcome: HeartbeatOutcome = failure === null ? "ok" : "failed";
  try {
    await state.db
      .prepare(UPSERT_HEARTBEAT_SQL)
      .bind(
        id,
        "worker",
        startedAt,
        ledgerTime(state.now()),
        outcome,
        failure,
        counts.calls,
        counts.statements,
      )
      .run();
  } catch (err) {
    logLedgerFailure(`job=${id}`, err);
  }
  return failure !== null;
}

/**
 * Runs one scheduled job and reports it to the ledger when it settles; returns the job's own promise.
 * Outside a tick it only runs the job.
 */
export function beat<T>(id: string, work: () => T | Promise<T>): Promise<T> {
  const state = tick.getStore();
  if (!state) {
    try {
      return Promise.resolve(work());
    } catch (err) {
      return Promise.reject(err);
    }
  }
  if (state.maintenance && !MAINTENANCE_JOBS.has(id)) {
    console.log(`[maintenance] skipped job=${id}`);
    const skipped = Promise.reject<T>(new MaintenanceSkip(id));
    // Handled here, as every beat is: a call site with no `.catch` raises nothing.
    skipped.catch(() => {});
    return skipped;
  }
  const startedAt = ledgerTime(state.now());
  const { result, counts } = trackD1(work);
  state.pending.push(
    result.then(
      (value) => (value === BEAT_SKIPPED ? false : recordRun(state, id, startedAt, null, counts)),
      (err: unknown) => recordRun(state, id, startedAt, errorWord(err), counts),
    ),
  );
  return result;
}

/** `ctx`, with a `waitUntil` that drops a `MaintenanceSkip` and passes every other rejection on. */
function droppingSkips(ctx: ExecutionContext): ExecutionContext {
  return {
    ...ctx,
    waitUntil: (work: Promise<unknown>) =>
      ctx.waitUntil(
        work.catch((err: unknown) => {
          if (!(err instanceof MaintenanceSkip)) throw err;
        }),
      ),
    passThroughOnException: () => ctx.passThroughOnException(),
  };
}

/** Writes the tick's row and its trigger's heartbeat; the row's id, or null when it was not written. */
async function startTick(db: D1Database, cron: string, startedAt: string): Promise<number | null> {
  try {
    const statements = [db.prepare(INSERT_TICK_RUN_SQL).bind(cron, startedAt)];
    const entry = triggerEntryFor(cron);
    if (entry) {
      statements.push(
        db
          .prepare(UPSERT_HEARTBEAT_SQL)
          .bind(entry.id, "worker", startedAt, startedAt, "ok", null, null, null),
      );
    }
    const [inserted] = await db.batch<{ id: number }>(statements);
    const id = inserted?.results?.[0]?.id;
    return typeof id === "number" ? id : null;
  } catch (err) {
    logLedgerFailure(`tick=${cron}`, err);
    return null;
  }
}

/**
 * Waits for the start's write and every beat of the tick, beats started meanwhile included, then
 * completes the tick's row.
 */
async function finishTick(
  state: TickState,
  cron: string,
  started: Promise<number | null>,
): Promise<void> {
  const rowId = await started;
  let jobs = 0;
  let failed = 0;
  while (jobs < state.pending.length) {
    const batch = state.pending.slice(jobs);
    jobs = state.pending.length;
    for (const outcome of await Promise.allSettled(batch)) {
      if (outcome.status === "fulfilled" && outcome.value) failed += 1;
    }
  }
  if (rowId === null) return;
  const counts = currentD1Counts();
  try {
    await state.db
      .prepare(FINISH_TICK_RUN_SQL)
      .bind(
        ledgerTime(state.now()),
        jobs,
        failed,
        counts?.calls ?? null,
        counts?.statements ?? null,
        rowId,
      )
      .run();
  } catch (err) {
    logLedgerFailure(`tick=${cron}`, err);
  }
}

function cronOf(event: ScheduledEvent): string {
  const cron = event?.cron;
  return typeof cron === "string" && STORABLE_CRON.test(cron) ? cron : UNKNOWN_CRON;
}

/** `handlers` with `scheduled` reporting to the ledger as the module comment says; the rest unchanged. */
export function heartbeatHandlers<T extends NonFetchHandlers>(
  handlers: T,
  options: { now?: () => Date } = {},
): T {
  const now = options.now ?? (() => new Date());
  return {
    ...handlers,
    scheduled: async (event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) => {
      const cron = cronOf(event);
      const state: TickState = {
        db: env.DB,
        now,
        pending: [],
        maintenance: maintenanceRefuses(env.MAINTENANCE_MODE, "write"),
      };
      // Sent, not awaited: the jobs start now whatever the ledger does.
      const started = startTick(state.db, cron, ledgerTime(now()));
      let thrown: { error: unknown } | null = null;
      try {
        const jobs = state.maintenance ? droppingSkips(ctx) : ctx;
        await tick.run(state, () => handlers.scheduled(event, env, jobs));
      } catch (error) {
        thrown = { error };
      }
      try {
        ctx.waitUntil(finishTick(state, cron, started));
      } catch (error) {
        if (!thrown) throw error;
        console.error(
          `[heartbeat] tick finalization waitUntil failed tick=${cron} error=${errorWord(error)}`,
        );
      }
      if (thrown) throw thrown.error;
    },
  };
}
