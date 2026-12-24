/**
 * The checkpoint counting rules of NEMAR's pipeline (ADR 0134 decisions 2 to 4, epic #2324 phase 2),
 * declared once: how a recordings-table row becomes an outcome at each checkpoint, how outcomes become
 * counts, the rules of a live progress object no schema can state, when the live counts disagree with
 * the reconciled ones, what a run shows to an operator (`stalled` included), and the neuroschema
 * `processing` and `signalJourney` entries the backend builds, at the dataset level from a run's reconciled
 * counts and at the record level from one row of its recordings table.
 *
 * `shared/contract/compute-progress-vectors.json` holds input rows and the outcomes and counts this
 * module gives for them; nemar-process (phase 3) replays the same vectors, so the launcher's live
 * counts and the backend's final counts differ only in transport.
 *
 * Pure: nothing here reads a clock, a database or a network. Every entry it builds is made of values
 * the registry, the counts and the digests give; the only words from a job that reach one are a row's
 * failure code and step, and only once they fit neuroschema's patterns.
 */

import {
  type PipelineStampState,
  RECIPE_PLUGIN_STEPS,
  RECORD_STEP,
  type RecipeCheckpoint,
  STORED_CHECKPOINT,
} from "./compute-recipes.js";
import type { ComputeState } from "./compute-state.js";
import {
  PROGRESS_FAILURE_CODE_RE,
  PROGRESS_MAX_FAILURES,
  PROGRESS_MAX_RECORDINGS,
  PROGRESS_PATH_RE,
  PROGRESS_REPORT_SECONDS,
  PROGRESS_STALLED_CADENCES,
  PROGRESS_STEP_RE,
  type Progress,
  type ProgressCheckpointCounts,
  type ProgressFailure,
} from "./contract/compute-progress.js";
import { PIPELINE_INTERRUPTION_WORDS } from "./contract/compute-stamp.js";
import { QUALITY_RELATIVE_LOCATION_SOURCE } from "./contract/quality-route.js";

// --- The recordings table -------------------------------------------------------------------------

/** A row's status in the recordings table a recipe writes. */
export const RECORDING_STATUSES = ["succeeded", "failed", "skipped"] as const;
export type RecordingStatus = (typeof RECORDING_STATUSES)[number];

/** The columns the counting rules read; the table has more, which are ignored. */
export const RECORDINGS_TABLE_COLUMNS = ["path", "status", "code", "step"] as const;

/**
 * The optional column that names the steps a succeeded recording skipped, and why: nemar-process already
 * writes it (`docs/recipes.md`, the recordings table), `step:reason` pairs joined by commas, empty or `n/a`
 * when none. A plugin that fails is absorbed and recorded there like any skipped step (owner decision of
 * 2026-11-23), e.g. `bad_windows:too_short,nemar-quality:plugin_failed`. The counting rules read only the
 * pairs whose step is one of `RECIPE_PLUGIN_STEPS`; a step a rule skipped by design is not a checkpoint
 * outcome. A table that predates the column reads as if every cell were empty.
 */
export const SKIPPED_STEPS_COLUMN = "skipped_steps";

/** A plugin a succeeded recording skipped, and why. */
export interface SkippedStep {
  step: string;
  code: string;
}

/** The code of a recording a killed run discovered but never wrote a row for. */
export const NOT_RUN_CODE = "not_run";

/**
 * The code a recording's record-level `processing` entry carries when its row's own code does not fit
 * neuroschema's `failureCode` (`^[a-z][a-z0-9_]{0,63}$`), such as `ValueError`: a checkpoint that did not
 * pass must carry a code, and the row's text is never passed through unchecked. Only the record-level entry
 * uses it; the counts and the live failure lists are unchanged.
 */
export const UNRECORDED_CODE = "unrecorded_code";

/** One row of the recordings table, as the counting rules read it: `n/a` is null. */
export interface RecordingRow {
  path: string;
  status: RecordingStatus;
  code: string | null;
  step: string | null;
  /** The plugins a succeeded recording skipped; absent or empty when none (never on another status). */
  skipped_steps?: SkippedStep[];
}

/** Why a recordings table cannot be read. */
export type TableReadProblem =
  | "empty_table"
  | "missing_column"
  | "row_width"
  | "bad_status"
  | "missing_code"
  | "bad_skipped_steps"
  | "too_many_rows"
  | "duplicate_path";

export type TableRead =
  | { ok: true; rows: RecordingRow[] }
  | { ok: false; reason: TableReadProblem };

const NA = "n/a";
const naToNull = (v: string): string | null => (v === NA || v === "" ? null : v);

/**
 * The plugin pairs of a `skipped_steps` cell, or null when one is malformed: a pair whose step is one of
 * `RECIPE_PLUGIN_STEPS` must carry a reason that fits the failure-code pattern, and no plugin is named twice.
 * Pairs of other steps are left alone (their reasons are the recipe's own words); an empty or `n/a` cell is [].
 * Each step and reason is read with surrounding spaces trimmed (`a:b, nemar-quality :plugin_failed`).
 */
export function parseSkippedSteps(cell: string): SkippedStep[] | null {
  if (cell === "" || cell === NA) return [];
  const plugins: readonly string[] = RECIPE_PLUGIN_STEPS;
  const out: SkippedStep[] = [];
  for (const item of cell.split(",")) {
    const at = item.indexOf(":");
    const step = (at < 0 ? item : item.slice(0, at)).trim();
    if (!plugins.includes(step)) continue;
    const code = at < 0 ? "" : item.slice(at + 1).trim();
    if (!PROGRESS_FAILURE_CODE_RE.test(code)) return null;
    if (out.some((s) => s.step === step)) return null;
    out.push({ step, code });
  }
  return out;
}

/** Where the columns the counting rules read sit in a recordings table's header. */
export interface RecordingsHeader {
  /** The number of cells every row has. */
  width: number;
  path: number;
  status: number;
  code: number;
  step: number;
  /** The optional `skipped_steps` column, or -1. */
  skippedSteps: number;
}

/**
 * The header line of a recordings table (CR already removed), or `missing_column` when a column the
 * counting rules read is absent. Shared by {@link parseRecordingsTable} and the backend's one-row reader,
 * so a row is read by one set of rules wherever it is read.
 */
export function readRecordingsHeader(
  line: string,
): { ok: true; header: RecordingsHeader } | { ok: false; reason: "missing_column" } {
  const cells = line.split("\t");
  const index: Record<string, number> = {};
  for (const column of RECORDINGS_TABLE_COLUMNS) {
    const i = cells.indexOf(column);
    if (i < 0) return { ok: false, reason: "missing_column" };
    index[column] = i;
  }
  return {
    ok: true,
    header: {
      width: cells.length,
      path: index.path,
      status: index.status,
      code: index.code,
      step: index.step,
      skippedSteps: cells.indexOf(SKIPPED_STEPS_COLUMN),
    },
  };
}

/**
 * One row of a recordings table under its header (CR already removed), or the reason it is refused: a row
 * of the wrong width, a status that is not one of the three, a failed or skipped row with no code, or a
 * malformed plugin pair in `skipped_steps` (read only on a succeeded row).
 */
export function readRecordingsRow(
  line: string,
  header: RecordingsHeader,
):
  | { ok: true; row: RecordingRow }
  | { ok: false; reason: "row_width" | "bad_status" | "missing_code" | "bad_skipped_steps" } {
  const cells = line.split("\t");
  if (cells.length !== header.width) return { ok: false, reason: "row_width" };
  const status = cells[header.status];
  if (!(RECORDING_STATUSES as readonly string[]).includes(status)) {
    return { ok: false, reason: "bad_status" };
  }
  const code = naToNull(cells[header.code]);
  if (status !== "succeeded" && code === null) return { ok: false, reason: "missing_code" };
  const skipped =
    header.skippedSteps < 0 || status !== "succeeded"
      ? []
      : parseSkippedSteps(cells[header.skippedSteps]);
  if (skipped === null) return { ok: false, reason: "bad_skipped_steps" };
  return {
    ok: true,
    row: {
      path: cells[header.path],
      status: status as RecordingStatus,
      code: status === "succeeded" ? null : code,
      step: naToNull(cells[header.step]),
      ...(skipped.length > 0 ? { skipped_steps: skipped } : {}),
    },
  };
}

/**
 * Read a recordings table (tab-separated, a header row, `n/a` for an empty cell; CRLF tolerated). A
 * missing column, a row of the wrong width, a status that is not one of the three, a failed or skipped
 * row with no code, a malformed plugin pair in `skipped_steps`, more rows than `PROGRESS_MAX_RECORDINGS`,
 * or a `path` that two rows name (`duplicate_path`: one recording has one outcome, and the record-level
 * read finds a recording by its path) is refused with a fixed reason. `skipped_steps` is optional and read
 * only on a succeeded row.
 */
export function parseRecordingsTable(text: string): TableRead {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return { ok: false, reason: "empty_table" };
  const head = readRecordingsHeader(lines[0]);
  if (!head.ok) return head;
  if (lines.length - 1 > PROGRESS_MAX_RECORDINGS) return { ok: false, reason: "too_many_rows" };
  const rows: RecordingRow[] = [];
  const paths = new Set<string>();
  for (const line of lines.slice(1)) {
    const read = readRecordingsRow(line, head.header);
    if (!read.ok) return read;
    if (paths.has(read.row.path)) return { ok: false, reason: "duplicate_path" };
    paths.add(read.row.path);
    rows.push(read.row);
  }
  return { ok: true, rows };
}

// --- Outcomes and counts --------------------------------------------------------------------------

export type CheckpointStatus = "passed" | "failed" | "skipped";

/** A recording's outcome at one checkpoint: neuroschema `processing` record-level `checkpointOutcome`. */
export interface CheckpointOutcome {
  status: CheckpointStatus;
  code: string | null;
  step: string | null;
}

/** A word that fits neuroschema's patterns, or null (a code or step the patterns refuse is not kept). */
const fit = (value: string | null, re: RegExp): string | null =>
  value !== null && re.test(value) ? value : null;

/**
 * A recording's outcome at each checkpoint the recipe declares (without `stored`), in order.
 *
 * - succeeded: passed everywhere, except a checkpoint one of whose steps the row lists in `skipped_steps` (a
 *   plugin that failed and was absorbed, owner decision of 2026-11-23): that checkpoint is skipped with the
 *   first such step (in the checkpoint's step order) and its code. A skipped plugin never makes a later
 *   checkpoint skipped, so a recording can be skipped at one checkpoint and passed at the next; every
 *   column still sums to the total. A listed step the map does not hold is ignored.
 * - failed at a mapped step: passed before that step's checkpoint, failed at it, skipped after it with
 *   the same code and step.
 * - failed with no step, or a step the map does not know: failed at the first checkpoint (nothing is
 *   claimed passed that the table does not support), skipped after it.
 * - skipped with no step (or an unknown one): skipped everywhere.
 * - skipped at a mapped step: passed before that step's checkpoint, skipped from it on.
 *
 * The step `record` (the recipe writing its own record after its last step) counts against the last
 * declared checkpoint: everything before it passed.
 */
export function recordingOutcomes(
  row: RecordingRow,
  checkpoints: readonly RecipeCheckpoint[],
): CheckpointOutcome[] {
  const passed: CheckpointOutcome = { status: "passed", code: null, step: null };
  if (row.status === "succeeded") {
    const skipped = row.skipped_steps ?? [];
    return checkpoints.map((c) => {
      for (const step of c.steps) {
        const hit = skipped.find((s) => s.step === step);
        if (hit) {
          return {
            status: "skipped",
            code: fit(hit.code, PROGRESS_FAILURE_CODE_RE),
            step: fit(hit.step, PROGRESS_STEP_RE),
          };
        }
      }
      return { ...passed };
    });
  }
  const at =
    row.step === null
      ? -1
      : row.step === RECORD_STEP
        ? checkpoints.length - 1
        : checkpoints.findIndex((c) => c.steps.includes(row.step ?? ""));
  const code = fit(row.code, PROGRESS_FAILURE_CODE_RE);
  const step = at >= 0 ? fit(row.step, PROGRESS_STEP_RE) : null;
  const first = row.status === "failed" ? Math.max(at, 0) : at;
  return checkpoints.map((_, i) => {
    if (first < 0 || i > first) return { status: "skipped", code, step };
    if (i < first) return { ...passed };
    return { status: row.status === "failed" ? "failed" : "skipped", code, step };
  });
}

/** The checkpoint a non-succeeded recording counts against first, or null for a succeeded one. */
export function firstCheckpointOf(
  row: RecordingRow,
  checkpoints: readonly RecipeCheckpoint[],
): string | null {
  const outcomes = recordingOutcomes(row, checkpoints);
  const i = outcomes.findIndex((o) => o.status !== "passed");
  return i < 0 ? null : checkpoints[i].checkpoint;
}

const zero = (total: number): ProgressCheckpointCounts => ({
  passed: 0,
  failed: 0,
  skipped: 0,
  total,
});

/**
 * Counts per checkpoint over the rows. `total` (at least the number of rows) is the number of
 * recordings the run discovered; a recording with no row (a killed run) is skipped at every checkpoint
 * with {@link NOT_RUN_CODE}.
 */
export function countRecordings(
  rows: readonly RecordingRow[],
  checkpoints: readonly RecipeCheckpoint[],
  total: number = rows.length,
): Record<string, ProgressCheckpointCounts> {
  const all = Math.max(total, rows.length);
  const counts: Record<string, ProgressCheckpointCounts> = {};
  for (const c of checkpoints) counts[c.checkpoint] = zero(all);
  for (const row of rows) {
    recordingOutcomes(row, checkpoints).forEach((o, i) => {
      counts[checkpoints[i].checkpoint][o.status] += 1;
    });
  }
  const missing = all - rows.length;
  for (const c of checkpoints) counts[c.checkpoint].skipped += missing;
  return counts;
}

/**
 * The first {@link PROGRESS_MAX_FAILURES} failed or skipped recordings of each checkpoint, in table
 * order, each counted against the checkpoint it first did not pass; a succeeded recording that skipped
 * plugins is listed at each checkpoint it was skipped at, with that checkpoint's first skipped step and its
 * code. A path the progress contract cannot carry is left out.
 */
export function failuresByCheckpoint(
  rows: readonly RecordingRow[],
  checkpoints: readonly RecipeCheckpoint[],
): Record<string, ProgressFailure[]> {
  const out: Record<string, ProgressFailure[]> = {};
  for (const c of checkpoints) out[c.checkpoint] = [];
  for (const row of rows) {
    if (!PROGRESS_PATH_RE.test(row.path)) continue;
    if (row.status === "succeeded") {
      recordingOutcomes(row, checkpoints).forEach((o, i) => {
        const name = checkpoints[i].checkpoint;
        if (o.status !== "skipped" || o.code === null) return;
        if (out[name].length >= PROGRESS_MAX_FAILURES) return;
        out[name].push({ path: row.path, code: o.code, step: o.step, checkpoint: name });
      });
      continue;
    }
    const outcomes = recordingOutcomes(row, checkpoints);
    const i = outcomes.findIndex((o) => o.status !== "passed");
    if (i < 0) continue;
    const name = checkpoints[i].checkpoint;
    const code = outcomes[i].code;
    if (code === null || out[name].length >= PROGRESS_MAX_FAILURES) continue;
    out[name].push({ path: row.path, code, step: outcomes[i].step, checkpoint: name });
  }
  return out;
}

// --- Live progress ---------------------------------------------------------------------------------

/** The words of {@link progressProblem}. */
export const PROGRESS_PROBLEMS = [
  "checkpoints_differ",
  "counts_over_total",
  "totals_differ",
  "checkpoint_unknown",
  "failure_checkpoint_differs",
  "failures_over_count",
] as const;
export type ProgressProblem = (typeof PROGRESS_PROBLEMS)[number];

/**
 * The rules of a live progress object no schema can state, against the recipe version's checkpoints:
 * the counts name exactly the declared checkpoints (without `stored`); no column counts more than its
 * total; every column has the same total; `checkpoint` is one of them; each failure names one of them;
 * and no checkpoint lists more failures than it counts as failed or skipped. Null when it holds.
 */
export function progressProblem(
  progress: Progress,
  checkpoints: readonly { readonly checkpoint: string }[],
): ProgressProblem | null {
  const declared: readonly string[] = checkpoints.map((c) => c.checkpoint);
  const keys = Object.keys(progress.counts);
  if (keys.length !== declared.length || !declared.every((d) => keys.includes(d))) {
    return "checkpoints_differ";
  }
  const columns = declared.map((d) => progress.counts[d]);
  if (columns.some((c) => c.passed + c.failed + c.skipped > c.total)) return "counts_over_total";
  if (columns.some((c) => c.total !== columns[0].total)) return "totals_differ";
  if (!declared.includes(progress.checkpoint)) return "checkpoint_unknown";
  if (progress.failures.some((f) => !declared.includes(f.checkpoint))) {
    return "failure_checkpoint_differs";
  }
  for (const d of declared) {
    const listed = progress.failures.filter((f) => f.checkpoint === d).length;
    const column = progress.counts[d];
    if (listed > column.failed + column.skipped) return "failures_over_count";
  }
  return null;
}

/**
 * Whether a run's last live counts disagree with its reconciled counts: the totals differ, or a live
 * count is larger than its final value. A correct reporter's last report lags (it never runs ahead),
 * so lag is not a disagreement and an excess is a broken reporter.
 */
export function liveDisagrees(
  live: ProgressCheckpointCounts,
  final: ProgressCheckpointCounts,
): boolean {
  return (
    live.total !== final.total ||
    live.passed > final.passed ||
    live.failed > final.failed ||
    live.skipped > final.skipped
  );
}

// --- What a run shows ------------------------------------------------------------------------------

/** What an operator sees for a pipeline run. */
export const PIPELINE_RUN_STATUSES = [
  "waiting",
  "running",
  "stalled",
  "finished",
  "failed",
  "interrupted",
] as const;
export type PipelineRunStatus = (typeof PIPELINE_RUN_STATUSES)[number];

/** A run with no report for this long shows as stalled: three report cadences. */
export const PIPELINE_STALLED_SECONDS = PROGRESS_STALLED_CADENCES * PROGRESS_REPORT_SECONDS;

/** The job states in which a pipeline job has not started running (`./compute-state.ts`). */
export const WAITING_JOB_STATES: readonly ComputeState[] = [
  "created",
  "uploading",
  "submitted",
  "queued",
];

/** The job states in which a silent run counts as stalled. */
export const STALLABLE_JOB_STATES: readonly ComputeState[] = ["submitted", "queued", "running"];

/**
 * What a run shows, from its stamp, its job and its last report. Never stored: it is worked out each time
 * it is read, and `PIPELINE_STALLED_SQL` in the backend states the same rule.
 *
 * - An ended stamp: `finished`, `interrupted` or `failed`. A dispatched stamp whose job is terminal: the job's end.
 * - `stalled`: an `unreported` job, or a `submitted`, `queued` or `running` job whose last report is
 *   older than {@link PIPELINE_STALLED_SECONDS}. A job that never reported is never stalled (it may not
 *   follow the contract, ADR 0134 decision 8), and an `archiving` job is uploading, so `running`.
 * - `waiting`: a job that has not started and never reported; otherwise `running`.
 */
export function pipelineRunStatus(input: {
  stampState: PipelineStampState;
  stampCode: string | null;
  jobState: ComputeState | null;
  /** Seconds since the epoch of the last report, or null. */
  reportedAt: number | null;
  /** Seconds since the epoch. */
  now: number;
}): PipelineRunStatus {
  if (input.stampState === "succeeded") return "finished";
  if (
    input.stampState === "failed" &&
    (PIPELINE_INTERRUPTION_WORDS as readonly string[]).includes(input.stampCode ?? "")
  )
    return "interrupted";
  if (input.stampState === "failed" || input.stampState === "refused") return "failed";
  const job = input.jobState;
  if (job === "finished") return "finished";
  if (job === "failed" || job === "cancelled") return "failed";
  if (job === "unreported") return "stalled";
  if (
    job !== null &&
    STALLABLE_JOB_STATES.includes(job) &&
    input.reportedAt !== null &&
    input.now - input.reportedAt > PIPELINE_STALLED_SECONDS
  ) {
    return "stalled";
  }
  if (input.reportedAt === null && (job === null || WAITING_JOB_STATES.includes(job))) {
    return "waiting";
  }
  return "running";
}

// --- The admin grid ----------------------------------------------------------------------------------

/** What a dataset's row in the admin grid shows: its run's status, or `not_started` when it has none. */
export type PipelineGridStatus = "not_started" | PipelineRunStatus | "held";

/**
 * The mark of one cell of the admin grid (a dataset's run at one checkpoint), declared once so the CLI and
 * the website show the same thing. The words are the contract's `COMPUTE_PIPELINE_CELL_MARKS`.
 */
export const PIPELINE_CELL_MARKS = [
  "not_started",
  "waiting",
  "running",
  "stalled",
  "pending",
  "no_counts",
  "passed",
  "failed",
  "skipped",
  "interrupted",
  "held",
] as const;
export type PipelineCellMark = (typeof PIPELINE_CELL_MARKS)[number];

/**
 * The mark of a cell, in this order:
 *
 * 1. a dataset with no run: `not_started`; a platform interruption: `interrupted`; a retry hold: `held`;
 * 2. a COMPLETE cell (its counts sum to its total, and the total is above zero or the run has ended):
 *    `failed` when any recording failed there, `passed` when all passed, otherwise `skipped`;
 * 3. an incomplete or missing cell of a live run (`waiting`, `running`, `stalled`): the run's status;
 * 4. an incomplete or missing cell of an ended run: `pending` while its row or the run is not reconciled
 *    yet (the `stored` cell waiting for the derivative store, a run the sync has not reached), otherwise
 *    `no_counts` (a run that ended without a readable table, a job that never reported, or a run that
 *    ended with no job at all, which is never reconciled and so has its outcome already).
 */
export function pipelineCellMark(input: {
  status: PipelineGridStatus;
  counts: ProgressCheckpointCounts | null;
  /** The cell's progress row is reconciled. */
  cellReconciled: boolean;
  /** The run has an outcome (its stamp's `reconciled_at` is set). */
  runReconciled: boolean;
  /**
   * The run has a job. A run that ended with none (`create_failed`, `no_job`) never reports and is never
   * reconciled, so it has its outcome already: its cells have no counts. True when absent.
   */
  hasJob?: boolean;
}): PipelineCellMark {
  const { status, counts } = input;
  if (status === "not_started" || status === "interrupted" || status === "held") return status;
  const ended = status === "finished" || status === "failed";
  if (
    counts !== null &&
    counts.passed + counts.failed + counts.skipped === counts.total &&
    (counts.total > 0 || ended)
  ) {
    if (counts.failed > 0) return "failed";
    if (counts.passed === counts.total) return "passed";
    return "skipped";
  }
  if (!ended) return status;
  const decided = input.runReconciled || input.hasJob === false;
  if ((counts !== null && !input.cellReconciled) || !decided) return "pending";
  return "no_counts";
}

// --- The neuroschema entries ----------------------------------------------------------------------

/** A dataset-level neuroschema `processing` entry for one recipe. */
export interface ProcessingDatasetEntry {
  recipe_version: string;
  declared_checkpoints: string[];
  counts: Record<string, ProgressCheckpointCounts>;
}

/**
 * Build the dataset-level `processing` entry of a recipe run from its reconciled counts, over the
 * declared checkpoints in order (`stored` last), or null when a declared checkpoint has no counts.
 */
export function processingDatasetEntry(input: {
  recipeVersion: string;
  declared: readonly string[];
  counts: Readonly<Record<string, ProgressCheckpointCounts | undefined>>;
}): ProcessingDatasetEntry | null {
  const counts: Record<string, ProgressCheckpointCounts> = {};
  for (const d of input.declared) {
    const c = input.counts[d];
    if (!c) return null;
    counts[d] = { passed: c.passed, failed: c.failed, skipped: c.skipped, total: c.total };
  }
  return { recipe_version: input.recipeVersion, declared_checkpoints: [...input.declared], counts };
}

/** The words of {@link processingEntryProblem}. */
export const PROCESSING_ENTRY_PROBLEMS = [
  "keys_differ",
  "sums_differ",
  "totals_differ",
  "cascade_broken",
] as const;

/**
 * The writer's rules for a reconciled `processing` entry (neuroschema docs/processing-extensions.md):
 * the counts' keys equal `declared_checkpoints`; every column sums to its total; every total is equal;
 * along the declared order no column passes more than the one before it. Null when it holds.
 */
export function processingEntryProblem(
  entry: ProcessingDatasetEntry,
): (typeof PROCESSING_ENTRY_PROBLEMS)[number] | null {
  const keys = Object.keys(entry.counts);
  if (
    keys.length !== entry.declared_checkpoints.length ||
    !entry.declared_checkpoints.every((d) => keys.includes(d))
  ) {
    return "keys_differ";
  }
  const columns = entry.declared_checkpoints.map((d) => entry.counts[d]);
  if (columns.some((c) => c.passed + c.failed + c.skipped !== c.total)) return "sums_differ";
  if (columns.some((c) => c.total !== columns[0].total)) return "totals_differ";
  for (let i = 1; i < columns.length; i++) {
    if (columns[i].passed > columns[i - 1].passed) return "cascade_broken";
  }
  return null;
}

/**
 * What became of a run's derivative, for `stored` (ADR 0134 decision 2): copied and kept (`kept`, also an
 * expired derivative that was stored), lost in the copy (`lost`), or never made (`none`: a skipped stamp, an
 * expired row that never stored).
 */
export type StoredDecision = "kept" | "lost" | "none";

/**
 * The `stored` counts of a run from the passed count of its last declared checkpoint: a recording counts as
 * stored only when it passed that checkpoint, so the rest are skipped; a lost copy fails the ones that would
 * have been stored. `stored` therefore says a recording completed the recipe and was kept: one whose quality
 * plugin was skipped (at `quality`, the last checkpoint) counts skipped although its other files were copied
 * (ADR 0134 amendment of 2026-11-26). Reconciliation resolves the stored row with it, and the public
 * projection of a promoted (stored) run computes it again, so the two cannot differ.
 */
export function storedCounts(
  decision: StoredDecision,
  lastPassed: number,
  total: number,
): ProgressCheckpointCounts {
  if (decision === "kept") {
    return { passed: lastPassed, failed: 0, skipped: total - lastPassed, total };
  }
  if (decision === "lost") {
    return { passed: 0, failed: lastPassed, skipped: total - lastPassed, total };
  }
  return { passed: 0, failed: 0, skipped: total, total };
}

/** A record-level neuroschema `processing` entry for one recipe (`recordRecipeOutcome`). */
export interface ProcessingRecordEntry {
  recipe_version: string;
  checkpoints: Record<string, CheckpointOutcome>;
}

/**
 * One recording's record-level `processing` entry from its recordings-table row, over the recipe version's
 * checkpoints in order and then `stored`, for a run whose derivative is stored (the only run a public page
 * shows: ADR 0134 decision 9 as amended, ADR 0137 decision 7). Each declared checkpoint is
 * {@link recordingOutcomes}'s, a code that does not fit `failureCode` written {@link UNRECORDED_CODE}.
 *
 * `stored` FOLLOWS THE LAST DECLARED CHECKPOINT, as {@link storedCounts} does at the dataset level:
 * `passed` when the recording passed it, otherwise `skipped` with that checkpoint's code and step. So a
 * recording whose quality plugin was skipped (a succeeded row with `skipped_steps`) shows `stored: skipped`
 * with the plugin's code, although its other files were copied with the derivative: `stored` says the
 * recording completed the recipe and was kept, not that some file of it exists. Summed over a run's rows,
 * these outcomes are the run's reconciled counts.
 */
export function processingRecordEntry(input: {
  recipeVersion: string;
  checkpoints: readonly RecipeCheckpoint[];
  row: RecordingRow;
}): ProcessingRecordEntry {
  const outcomes = recordingOutcomes(input.row, input.checkpoints).map(
    (o): CheckpointOutcome =>
      o.status !== "passed" && o.code === null ? { ...o, code: UNRECORDED_CODE } : o,
  );
  const checkpoints: Record<string, CheckpointOutcome> = {};
  input.checkpoints.forEach((c, i) => {
    checkpoints[c.checkpoint] = outcomes[i];
  });
  const last = outcomes[outcomes.length - 1];
  checkpoints[STORED_CHECKPOINT] =
    last.status === "passed"
      ? { status: "passed", code: null, step: null }
      : { status: "skipped", code: last.code, step: last.step };
  return { recipe_version: input.recipeVersion, checkpoints };
}

/** The words of {@link processingRecordProblem}. */
export const PROCESSING_RECORD_PROBLEMS = ["keys_differ", "cascade_broken"] as const;

/**
 * The writer's rules for a record-level `processing` entry that no schema can state (neuroschema
 * docs/processing-extensions.md): its checkpoints are exactly `declared`, in that order (`stored` last), and
 * after the recording's first checkpoint that did not pass, every later one is `skipped` with the same code
 * and step. Null when it holds.
 *
 * The cascade and the plugin rule of {@link recordingOutcomes} agree only because every plugin step sits in
 * the LAST declared checkpoint (`test/compute-recipes.unit.test.ts` holds the registry to it): a plugin
 * skipped at an earlier checkpoint would leave the next one `passed`, which this rule refuses
 * (`cascade_broken`), and the record-level read would answer `record_unreadable` for that recording.
 */
export function processingRecordProblem(
  entry: ProcessingRecordEntry,
  declared: readonly string[],
): (typeof PROCESSING_RECORD_PROBLEMS)[number] | null {
  const keys = Object.keys(entry.checkpoints);
  if (keys.length !== declared.length || keys.some((k, i) => k !== declared[i])) {
    return "keys_differ";
  }
  let first: CheckpointOutcome | null = null;
  for (const name of declared) {
    const o = entry.checkpoints[name];
    if (first === null) {
      if (o.status !== "passed") first = o;
      continue;
    }
    if (o.status !== "skipped" || o.code !== first.code || o.step !== first.step) {
      return "cascade_broken";
    }
  }
  return null;
}

/** The status of a link to a run's signalJourney record. */
export type SignalJourneyStatus = "in_progress" | "completed" | "failed";

/** A neuroschema `signalJourney` link for one recipe. */
export interface SignalJourneyLink {
  recipe_version: string;
  processing_status: SignalJourneyStatus;
  location: string | null;
  sha256: string | null;
  sj_version: string | null;
}

const SHA256_RE = /^[0-9a-f]{64}(?![\s\S])/;
const SJ_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?![\s\S])/;
/** neuroschema's `relativeLocation`, compiled as Ajv compiles it, and its length in code points. */
const RELATIVE_LOCATION_RE = new RegExp(QUALITY_RELATIVE_LOCATION_SOURCE, "u");
const RELATIVE_LOCATION_MAX = 1024;
const isRelativeLocation = (location: string): boolean =>
  RELATIVE_LOCATION_RE.test(location) && [...location].length <= RELATIVE_LOCATION_MAX;

/**
 * Build a `signalJourney` link. `in_progress` and `failed` carry no record (location, digest and
 * version null); `completed` carries all three, and a value neuroschema would refuse makes it null.
 */
export function signalJourneyLink(input: {
  recipeVersion: string;
  status: SignalJourneyStatus;
  location?: string | null;
  sha256?: string | null;
  sjVersion?: string | null;
}): SignalJourneyLink | null {
  if (input.status !== "completed") {
    return {
      recipe_version: input.recipeVersion,
      processing_status: input.status,
      location: null,
      sha256: null,
      sj_version: null,
    };
  }
  const location = input.location ?? null;
  const sha256 = input.sha256 ?? null;
  const sjVersion = input.sjVersion ?? null;
  if (
    location === null ||
    !isRelativeLocation(location) ||
    sha256 === null ||
    !SHA256_RE.test(sha256) ||
    sjVersion === null ||
    !SJ_VERSION_RE.test(sjVersion)
  ) {
    return null;
  }
  return {
    recipe_version: input.recipeVersion,
    processing_status: "completed",
    location,
    sha256,
    sj_version: sjVersion,
  };
}
