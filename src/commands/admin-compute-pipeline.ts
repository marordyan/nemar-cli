/**
 * `nemar admin compute pipeline`: an administrator runs NEMAR's own processing recipes through the compute
 * gateway and reads their progress grid, failures and stamps (epic #2005 phase A6, #2011; ADR 0118; design section 10).
 *
 *   nemar admin compute pipeline run <recipe> --dataset <id>[@version] [--executor tapis|runner] [--input bids|zarr] [--rerun] [--dry-run]
 *   nemar admin compute pipeline run <recipe> --eligible [--limit <n>] [--dry-run]
 *   nemar admin compute pipeline status [--recipe <name>] [--status <word>] [--dataset <id>] [--limit <n>] [--no-sync]
 *   nemar admin compute pipeline failures <stamp-id>
 *   nemar admin compute pipeline quality <stamp-id> [--after <recording path>]
 *   nemar admin compute pipeline stamps [--recipe <name>] [--dataset <id>] [--state <state>] [--limit <n>]
 *
 * A run names a recipe and then ONE dataset (with an optional version) or the queue of eligible datasets
 * with a limit. The queue is bounded by the executor's caps and by
 * `COMPUTE_PIPELINE_RUN_PER_INVOCATION`; the answer's `room` describes the available slots.
 * The dataset row (and with it eligibility), the version row, the
 * service account, the pool and the runtime image are the Worker's. `--dry-run` reads only and works against
 * every Worker, including a development one with compute off. A live run is refused by the Worker unless
 * compute is switched on. Every command takes `--json` (standard output stays pure JSON) and exits 1 on any
 * failure; a refused dataset exits 1 with the Worker's word.
 */

import { Command } from "commander";
import { PIPELINE_STALLED_SECONDS } from "../../shared/compute-checkpoints.js";
import { RECIPE_INPUTS, RECIPE_TRAITS } from "../../shared/compute-recipes.js";
import {
  COMPUTE_PIPELINE_GRID_PAGE_DEFAULT,
  COMPUTE_PIPELINE_GRID_PAGE_MAX,
  COMPUTE_PIPELINE_GRID_STATUSES,
  COMPUTE_PIPELINE_RECIPE_VERSION_RE,
  COMPUTE_PIPELINE_RUN_LIMIT_DEFAULT,
  COMPUTE_PIPELINE_RUN_LIMIT_MAX,
  COMPUTE_PIPELINE_RUN_PER_INVOCATION,
  COMPUTE_PIPELINE_STAMP_ID_RE,
  COMPUTE_PIPELINE_STAMP_STATES,
  COMPUTE_PIPELINE_STATUS_PAGE_MAX,
  COMPUTE_RUN_QUALITY_PAGE_SIZE,
  type ComputePipelineCell,
  ComputePipelineCellSchema,
  type ComputePipelineGridResponse,
  type ComputePipelineGridRow,
  type ComputePipelineResult,
  type ComputePipelineRunDetailResponse,
  type ComputePipelineRunRequest,
  type ComputePipelineRunResponse,
  type ComputePipelineStampView,
  type ComputeRunQualityResponse,
  PIPELINE_RELEASE_REFUSAL_SENTENCES,
  PIPELINE_RUNNER_STOP_SENTENCES,
  type PipelineRunReleaseRefusal,
} from "../../shared/contract/compute-admin.js";
import { PROGRESS_MAX_FAILURES } from "../../shared/contract/compute-progress.js";
import { RUNNER_ID_RE } from "../../shared/contract/compute-runner.js";
import {
  COMPUTE_DATASET_ID_RE,
  COMPUTE_DATASET_VERSION_RE,
  formatSu,
} from "../../shared/contract/compute.js";
import { partialDerivativeText } from "../../shared/contract/derivatives.js";
import { QUALITY_RECORDING_PATH_MAX } from "../../shared/contract/quality-route.js";
import { failMessage, failWith, requireSignedIn } from "../lib/admin-command.js";
import {
  computeRefusalCode,
  getComputePipelineGrid,
  getComputePipelineRun,
  getComputePipelineStatus,
  getComputeRunQuality,
  runComputePipeline,
} from "../lib/api/compute.js";
import { writeJson } from "../lib/json-output.js";
import { plain } from "../lib/terminal-text.js";

const say = (line: string): void => console.log(line);

const RECIPE_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** A fixed word, made plain before it reaches a terminal. */
const word = (value: string): string => plain(value);

const isRunReleaseRefusal = (code: string): code is PipelineRunReleaseRefusal =>
  Object.hasOwn(PIPELINE_RELEASE_REFUSAL_SENTENCES, code);

/** A run's refusal word as printed: every run release word as its shared sentence, any other word plainly. */
export function refusalText(code: string): string {
  if (isRunReleaseRefusal(code)) return PIPELINE_RELEASE_REFUSAL_SENTENCES[code];
  if (Object.hasOwn(PIPELINE_RUNNER_STOP_SENTENCES, code))
    return `${PIPELINE_RUNNER_STOP_SENTENCES[code as keyof typeof PIPELINE_RUNNER_STOP_SENTENCES]} (${code})`;
  return word(code);
}

function memoryNeed(memoryMb: number | undefined): string {
  return memoryMb === undefined ? "" : `, needs ${memoryMb.toLocaleString("en-US")} MiB`;
}

/** One dataset's outcome on a line. */
function resultLine(r: ComputePipelineResult): string {
  if (r.ok) {
    const line =
      `  ${word(r.dataset_id)} ${word(r.version ?? "")}: dispatched` +
      ` (attempt ${r.attempt ?? "?"}${r.rerun_of === undefined ? "" : `, rerun of stamp ${r.rerun_of}`}` +
      `, job ${word(r.job_id ?? "?")}, submit ${word(r.submit ?? "?")})`;
    return r.records_written === false
      ? `${line}; its records were NOT written: the job waits until they are (records_not_written)`
      : line;
  }
  const blocked =
    r.blocked_by && r.blocked_by.length > 0 ? ` [${r.blocked_by.map(word).join(", ")}]` : "";
  return `  ${word(r.dataset_id)}${r.version ? ` ${word(r.version)}` : ""}: refused, ${refusalText(r.code ?? "?")}${blocked}${memoryNeed(r.memory_mb)}`;
}

/** What a run had room for, and what bounded it, in words a person reads (the fixed words are the Worker's). */
const LIMITED_BY_TEXT: Record<string, string> = {
  limit: "the limit asked for",
  per_invocation: `the bound of ${COMPUTE_PIPELINE_RUN_PER_INVOCATION} per invocation, run it again for more`,
  daily_cap: "the daily cap",
  live_cap: "the live cap of the pool",
  tenant: "the tenant ceiling (NEMAR's share of the cluster)",
};

function roomLine(
  { room, executor }: ComputePipelineRunResponse,
  when: string,
): string | undefined {
  if (!room) return undefined;
  if (executor === "runner") return runnerRoomLine(room, when);
  const { daily_left, live_left, tenant_left, limited_by } = room;
  const by = LIMITED_BY_TEXT[limited_by] ?? word(limited_by);
  return `  room ${when}: ${daily_left} left of the daily cap, ${live_left} left of the live cap${
    tenant_left === undefined ? "" : `, ${tenant_left} left under the tenant ceiling`
  }; bounded by ${by}`;
}

/** The runners' room: a runner job has no daily cap and no tenant slot, only the runners' live cap. */
function runnerRoomLine(room: { live_left: number; live_cap: number }, when: string): string {
  return `  runner room ${when}: ${room.live_left} left of the runners' live cap of ${room.live_cap}`;
}

function printSkipped({ skipped, unsized }: ComputePipelineRunResponse): void {
  if (unsized) say(`  skipped ${unsized} with unsized serving indexes`);
  for (const [code, count] of Object.entries(skipped ?? {})) {
    if (code !== "index_unsized" && count > 0) say(`  skipped ${count}: ${refusalText(code)}`);
  }
}

function printRun(res: ComputePipelineRunResponse): void {
  const runner = res.executor === "runner";
  const room = roomLine(res, res.dry_run ? "now" : "before the run");
  if (res.dry_run) {
    say(`dry run of ${word(res.recipe)}${runner ? " on a runner" : ""}: nothing was written`);
    if (runner) {
      say("  executor: runner (no hold, no service units; a runner pulls the job)");
    } else if (res.estimate_milli_per_job !== undefined) {
      say(
        `  estimated hold per job: ${formatSu(res.estimate_milli_per_job)} SU, ` +
          `in total ${formatSu(res.estimate_milli_total ?? 0)} SU`,
      );
    }
    if (res.config) {
      const c = res.config;
      const needs = [
        `compute ${c.compute_enabled ? "on" : "OFF"}`,
        c.release === "ok"
          ? "promoted release available"
          : c.release === "unavailable"
            ? "promoted release UNAVAILABLE"
            : `runtime image ${c.runtime_image ? "set" : "NOT SET"}`,
        `pipelines account ${c.pipelines_account ? "present" : "MISSING"}`,
      ];
      if (runner) needs.push(`runners ${c.runners_enabled ? "on" : "OFF"}`);
      else if (c.tapis_configured !== undefined) {
        needs.push(c.tapis_configured ? "Tapis configured" : "Tapis NOT CONFIGURED");
      }
      say(`  a real run needs: ${needs.join(", ")}`);
    }
    if (room) say(room);
    if (res.runner_room) say(runnerRoomLine(res.runner_room, "now"));
    const would = res.would_dispatch ?? [];
    say(`  would dispatch ${would.length}:`);
    for (const d of would) {
      const memory =
        d.memory_mb === undefined
          ? ""
          : `, memory ${d.memory_mb} MiB (${d.memory_basis === "sized" ? "sized from the serving index" : "the registry's figure"})`;
      say(`    ${word(d.dataset_id)} ${word(d.version)}${memory}`);
    }
    printSkipped(res);
    if (res.blocked) {
      const terms =
        res.blocked.blocked_by.length > 0
          ? ` [${res.blocked.blocked_by.map(word).join(", ")}]`
          : "";
      const reason = res.blocked.reason ? `, reason ${word(res.blocked.reason)}` : "";
      say(
        `  blocked: ${refusalText(res.blocked.code)}${terms}${reason}${memoryNeed(res.blocked.memory_mb)}`,
      );
    }
    if (res.blocked_by_term) {
      const rows = Object.entries(res.blocked_by_term).filter(([, n]) => Number(n) > 0);
      say(
        `  datasets failing each term: ${rows.length === 0 ? "none" : rows.map(([t, n]) => `${word(t)} ${Number(n)}`).join(", ")}`,
      );
    }
    return;
  }
  const results = res.results ?? [];
  say(
    `${word(res.recipe)}${runner ? " (runner)" : ""}: dispatched ${res.dispatched ?? 0} of ${results.length} tried`,
  );
  for (const r of results) say(resultLine(r));
  printSkipped(res);
  if (res.stopped_by) say(`  stopped by ${refusalText(res.stopped_by)}`);
  if (room) say(room);
}

function stampLine(s: ComputePipelineStampView): string {
  const tail = s.refusal_code ? ` ${word(s.refusal_code)}` : "";
  const job = s.job_id ? ` job ${word(s.job_id)}` : "";
  return (
    `${String(s.id).padStart(5)}  ${word(s.dataset_id)} ${word(s.version).padEnd(8)} ` +
    `${word(s.recipe)} ${word(s.recipe_version)} ${word(s.engine)} ${word(s.input ?? "bids")} ` +
    `attempt ${s.attempt}${typeof s.rerun_of === "number" ? ` (rerun of ${s.rerun_of})` : ""}` +
    `  ${word(s.state)}${tail}${job}`
  );
}

/** `nm000104` or `nm000104@1.0.2`: the dataset and the version, or null after saying why (exit 1). */
function parseDatasetArg(raw: string, json: boolean): { dataset: string; version?: string } | null {
  const [dataset, version, ...rest] = raw.split("@");
  if (
    !dataset ||
    !COMPUTE_DATASET_ID_RE.test(dataset) ||
    rest.length > 0 ||
    (version !== undefined && !COMPUTE_DATASET_VERSION_RE.test(version))
  ) {
    failMessage(`"${raw}" is not a dataset (like nm000104, or nm000104@1.0.2).`, {
      json,
      answered: true,
    });
    return null;
  }
  return version === undefined ? { dataset } : { dataset, version };
}

/** A whole number option within bounds, or null after saying why (exit 1). */
function wholeNumber(
  raw: string,
  name: string,
  min: number,
  max: number,
  json: boolean,
): number | null {
  if (/^[0-9]{1,9}$/.test(raw)) {
    const value = Number(raw);
    if (value >= min && value <= max) return value;
  }
  failMessage(`${name} is a whole number from ${min} to ${max}.`, { json, answered: true });
  return null;
}

const RUN_HELP = `
Runs a processing recipe on NEMAR's own datasets through the compute gateway, or says what that would do.

  <recipe>                  a recipe of the Worker's registry, such as nemar-floor
  --dataset <id>[@version]  one dataset; the newest version when none is given
  --eligible [--limit <n>]  the next <n> eligible datasets the recipe has not been run over (default
                            ${COMPUTE_PIPELINE_RUN_LIMIT_DEFAULT}, at most ${COMPUTE_PIPELINE_RUN_LIMIT_MAX}); a run is also
                            bounded by the executor's room and by ${COMPUTE_PIPELINE_RUN_PER_INVOCATION} per invocation
  --executor <who>          tapis (the default) or runner. A recipe lists the executors it may be run
                            on (nemar-floor on both) and the Worker refuses another with invalid_body
                            naming executor. A runner run needs the runners switch (runners_disabled when it is off),
                            makes a job with no hold and no service units that a registered runner pulls,
                            and is bounded only by the owner's live cap for runners,
                            never by the daily cap or the tenant ceiling.
                            With --executor runner, --eligible dispatches up to the runners' free live
                            slots (policy runners.maxLiveJobs) of the promoted release's eligible datasets
                            over the Zarr input; the daily cap is not read for runner jobs.
  --input <kind>            what the run reads: bids (the dataset's files, on tapis) or zarr (its Zarr
                            serving copy, on a runner). When none is given it is the executor's own, so
                            the run on a runner reads zarr. A recipe lists the inputs it reads, and an
                            input it does not list, or one the executor does not run (bids on a runner,
                            zarr on tapis), is refused as invalid_spec naming input, before anything is
                            written. A dataset's bids run and its zarr run are separate runs of the same
                            version and do not block each other
  --rerun                   with --dataset, never --dry-run: run the tuple again although its last run
                            finished (succeeded or failed); a run still in flight refuses it as
                            live_attempt_exists. The new stamp says which succeeded stamp it follows,
                            and the audit row records the rerun. A rerun of the same input adds no
                            second derivative: the first one stands
  --dry-run                 read only: the datasets it would run, the estimated SU (none for a runner),
                            the room (for a runner, the runners' live cap), what a real run lacks, and what
                            blocks the rest; works against every Worker

On Tapis, the queue is bounded by the live cap of the pool, the daily cap and at most
${COMPUTE_PIPELINE_RUN_PER_INVOCATION} per invocation. It stops with over_concurrency or daily_cap_reached
when the pool is full or the day's cap is used. When a runner pool is full, a named run is refused
as over_concurrency and the queue stops with live_cap.
A named Tapis dataset is refused as over_concurrency when the pool is full; it counts toward the
daily cap and is not refused by it.
NEMAR's share of the cluster has a ceiling too: a job that would pass it, or take slots kept for
people or partners, is refused as platform_busy, which stops a run (try again shortly). A run is
clamped to the room under it (the room line says how many are left and, when it is the smallest,
that the tenant ceiling bounded the run), and a dry run of one named dataset reports it as blocked.

Only a public, non-anonymous, first-published, non-withdrawn dataset with EEG data and at least one
version is eligible; the Worker decides that from its own record, never from this command. A dataset
that has a run in flight or finished for the same recipe version and engine is refused as
live_attempt_exists, unless --rerun is given and the run finished. A live run is refused as compute_disabled unless compute is switched on.

Admin or owner. --json prints the Worker's answer as it is.

Exit codes:
  0  the run was made, or the dry run answered (a queue run that dispatched nothing is still 0).
  1  the arguments are wrong, the dataset was refused, or the Worker refused or could not be reached.`;

const STAMPS_HELP = `
Lists the stamps NEMAR's pipelines leave, newest first: one per dataset version, recipe, recipe version and
engine, with the attempt, the state (dispatched, succeeded, failed, refused), the job, and a fixed word for
a failure or a refusal. The Worker brings the open stamps up to date with their jobs before it answers.

Admin or owner. --json prints the Worker's answer as it is.

Exit codes:
  0  the page was printed.
  1  an option is wrong, or the Worker refused or could not be reached.`;

export const pipelineCommand = new Command("pipeline").description(
  "Run NEMAR's recipes and show their progress grid, failures and stamps (admin)",
);

pipelineCommand
  .command("run <recipe>")
  .description("Run a recipe over one dataset or the eligible ones, or dry-run it")
  .option("--dataset <id>", "One dataset, nm000104 or nm000104@1.0.2")
  .option("--executor <who>", "Who runs the job: tapis (default) or runner")
  .option("--input <kind>", "What the run reads: bids (on tapis) or zarr (on a runner)")
  .option("--eligible", "The next eligible datasets the recipe has not been run over")
  .option("--limit <n>", "With --eligible: how many datasets at most")
  .option("--rerun", "With --dataset: run again although the last run finished")
  .option("--dry-run", "Say what would happen; write nothing")
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", RUN_HELP)
  .action(
    async (
      recipe: string,
      o: {
        dataset?: string;
        executor?: string;
        input?: string;
        eligible?: boolean;
        limit?: string;
        rerun?: boolean;
        dryRun?: boolean;
        json?: boolean;
      },
    ) => {
      const json = o.json === true;
      if (!requireSignedIn()) return;
      if (!RECIPE_RE.test(recipe)) {
        failMessage(`"${recipe}" is not a recipe name.`, { json, answered: true });
        return;
      }
      if ((o.dataset !== undefined) === (o.eligible === true)) {
        failMessage(
          "Name one dataset with --dataset, or ask for --eligible; not both and not neither.",
          {
            json,
            answered: true,
          },
        );
        return;
      }
      const request: ComputePipelineRunRequest = { recipe };
      if (o.executor !== undefined) {
        if (o.executor !== "tapis" && o.executor !== "runner") {
          failMessage("--executor is tapis or runner.", { json, answered: true });
          return;
        }
        request.executor = o.executor;
      }
      if (o.input !== undefined) {
        if (o.input !== "bids" && o.input !== "zarr") {
          failMessage(`--input is ${RECIPE_INPUTS.join(" or ")}.`, { json, answered: true });
          return;
        }
        request.input = o.input;
      }
      if (o.dataset !== undefined) {
        if (o.limit !== undefined) {
          failMessage("--limit goes with --eligible.", { json, answered: true });
          return;
        }
        const parsed = parseDatasetArg(o.dataset, json);
        if (parsed === null) return;
        request.dataset = parsed.dataset;
        if (parsed.version !== undefined) request.version = parsed.version;
      } else {
        request.eligible = true;
        if (o.limit !== undefined) {
          const limit = wholeNumber(o.limit, "--limit", 1, COMPUTE_PIPELINE_RUN_LIMIT_MAX, json);
          if (limit === null) return;
          request.limit = limit;
        }
      }
      if (o.rerun === true) {
        if (o.dataset === undefined || o.dryRun === true) {
          failMessage("--rerun goes with --dataset, and not with --dry-run.", {
            json,
            answered: true,
          });
          return;
        }
        request.rerun = true;
      }
      if (o.dryRun === true) request.dry_run = true;
      try {
        const res = await runComputePipeline(request);
        if (json) await writeJson(res, 2);
        else printRun(res);
      } catch (err) {
        const refusal = computeRefusalCode(err);
        if (refusal && err instanceof Error) {
          const terms =
            refusal.blockedBy.length > 0
              ? `, blocked by ${refusal.blockedBy.map(word).join(", ")}`
              : "";
          const reason = refusal.reason ? `, reason ${word(refusal.reason)}` : "";
          const memory = json ? "" : memoryNeed(refusal.memoryMb);
          const sentence = isRunReleaseRefusal(refusal.code)
            ? PIPELINE_RELEASE_REFUSAL_SENTENCES[refusal.code]
            : err.message;
          failMessage(`${sentence} (${word(refusal.code)}${terms}${reason}${memory})`, {
            json,
            answered: true,
          });
          return;
        }
        failWith(err, null, "Could not run the pipeline.", undefined, { json });
      }
    },
  );

pipelineCommand
  .command("stamps")
  .description("List the stamps of the pipeline runs, newest first")
  .option("--recipe <name>", "Only this recipe")
  .option("--dataset <id>", "Only this dataset")
  .option("--state <state>", `Only this state (${COMPUTE_PIPELINE_STAMP_STATES.join(", ")})`)
  .option(
    "--limit <n>",
    `How many stamps (default 50, at most ${COMPUTE_PIPELINE_STATUS_PAGE_MAX})`,
  )
  .option("--before <id>", "Continue after the page that ended at this stamp id")
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", STAMPS_HELP)
  .action(
    async (o: {
      recipe?: string;
      dataset?: string;
      state?: string;
      limit?: string;
      before?: string;
      json?: boolean;
    }) => {
      const json = o.json === true;
      if (!requireSignedIn()) return;
      if (o.recipe !== undefined && !RECIPE_RE.test(o.recipe)) {
        failMessage(`"${o.recipe}" is not a recipe name.`, { json, answered: true });
        return;
      }
      if (o.dataset !== undefined && !COMPUTE_DATASET_ID_RE.test(o.dataset)) {
        failMessage(`"${o.dataset}" is not a dataset id (like nm000104).`, {
          json,
          answered: true,
        });
        return;
      }
      if (
        o.state !== undefined &&
        !(COMPUTE_PIPELINE_STAMP_STATES as readonly string[]).includes(o.state)
      ) {
        failMessage(`--state is one of ${COMPUTE_PIPELINE_STAMP_STATES.join(", ")}.`, {
          json,
          answered: true,
        });
        return;
      }
      let limit: number | undefined;
      if (o.limit !== undefined) {
        const n = wholeNumber(o.limit, "--limit", 1, COMPUTE_PIPELINE_STATUS_PAGE_MAX, json);
        if (n === null) return;
        limit = n;
      }
      let before: number | undefined;
      if (o.before !== undefined) {
        const n = wholeNumber(o.before, "--before", 1, Number.MAX_SAFE_INTEGER, json);
        if (n === null) return;
        before = n;
      }
      try {
        const res = await getComputePipelineStatus({
          recipe: o.recipe,
          dataset: o.dataset,
          state: o.state,
          limit,
          before,
        });
        if (json) {
          await writeJson(res, 2);
          return;
        }
        if (res.stamps.length === 0) say("no stamps");
        for (const s of res.stamps) say(stampLine(s));
        if (res.next_before !== null) say(`more: --before ${res.next_before}`);
      } catch (err) {
        failWith(err, null, "Could not read the pipeline stamps.", undefined, { json });
      }
    },
  );

// --- The grid (ADR 0134 decision 5, epic #2324 phase 4a) ----------------------------------------------------

/** The recipe `status` shows when none is named: the first the Worker runs automatically. */
const DEFAULT_GRID_RECIPE = RECIPE_TRAITS.find((r) => r.autoDispatch)?.name ?? "nemar-floor";

/** A cell's mark as one or two characters after its counts. */
const MARK_SUFFIX: Record<string, string> = {
  passed: "",
  skipped: "x",
  running: "R",
  stalled: "S",
  waiting: "W",
  pending: "P",
  no_counts: "?",
  interrupted: "I",
  held: "H",
  not_started: "-",
};

/** A cell as the table prints it: `passed/total` and its mark (`F<n>` for n failed). */
export function cellText(raw: unknown): string {
  const parsed = ComputePipelineCellSchema.safeParse(raw);
  if (!parsed.success) return "?";
  const cell: ComputePipelineCell = parsed.data;
  const counts = cell.counts ? `${cell.counts.passed}/${cell.counts.total}` : "";
  const mark =
    cell.mark === "failed"
      ? `F${cell.counts?.failed ?? 0}`
      : Object.hasOwn(MARK_SUFFIX, cell.mark)
        ? (MARK_SUFFIX[cell.mark] as string)
        : word(cell.mark);
  if (counts === "") return mark === "" ? "-" : mark;
  return mark === "" ? counts : `${counts} ${mark}`;
}

const percent = (part: number, whole: number) =>
  whole === 0 ? "0%" : `${((100 * part) / whole).toFixed(1).replace(/\.0$/, "")}%`;

function printGrid(res: ComputePipelineGridResponse): void {
  const s = res.summary;
  const counts = (by: Record<string, unknown>) =>
    COMPUTE_PIPELINE_GRID_STATUSES.map((w) => `${w.replace("_", " ")} ${Number(by[w] ?? 0)}`).join(
      ", ",
    );
  say(
    `${word(res.recipe)} ${word(s.recipe_version)}: covered ${s.covered} of ${s.eligible} eligible (${percent(s.covered, s.eligible)}), complete ${s.complete}, at any recipe version ${s.covered_any_version}`,
  );
  say(`  all runs: ${counts(s.by_status)}`);
  if (res.matched.total !== s.eligible) {
    say(`  matching: ${res.matched.total} (${counts(res.matched.by_status)})`);
  }
  say(
    "  cells: passed/total; F<n> n failed, I interrupted, H retry held, x the rest skipped, R running, S stalled, W waiting, P pending, ? no counts, - not started",
  );
  if (res.rows.length === 0) {
    say("no datasets");
    return;
  }
  const header = ["dataset", "version", "run", "exec", "status", ...res.columns.map(word)];
  const lines = res.rows.map((r: ComputePipelineGridRow) => {
    const run = r.run;
    const version = run ? word(run.version) : r.newest_version ? word(r.newest_version) : "-";
    const exec = run ? word(run.runner_name ?? run.executor ?? "-") : "-";
    return [
      word(r.dataset_id),
      version,
      run ? `#${run.stamp_id}` : "-",
      exec,
      word(r.status),
      ...res.columns.map((c) => cellText(r.cells[c])),
    ];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => (l[i] ?? "").length)));
  const pad = (cols: string[]) =>
    cols
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  say(pad(header));
  for (const l of lines) say(pad(l));
  if (res.next_after !== null) say(`more: --after ${word(res.next_after)}`);
}

const GRID_HELP = `
Shows one recipe's runs over the eligible datasets, like the legacy pipeline status table: a row per
dataset, a column per checkpoint the recipe declares (then stored, set when the derivatives are copied).

A row shows the dataset's newest run of the recipe (any of its versions; never a refusal or a hold) and
what it shows: not_started (no run), waiting (dispatched, not started, no report yet), running, stalled
(its last report is more than ${PIPELINE_STALLED_SECONDS / 60} minutes old while the job is submitted, queued or running,
or the job's state is unreported; a submitted, queued or running job that never sent a progress report
is never stalled), finished, failed, interrupted (platform failure) or held (automatic retry paused). A cell is
passed/total with a mark: F<n> n recordings failed there, I interrupted by the platform, H retry held, x the rest were skipped (they failed
earlier), R running, S stalled, W waiting, P pending (the run ended and its counts, or the stored
checkpoint, are not reconciled yet), ? no counts (the run ended without a readable recordings table,
its job never reported, or it ended with no job), - not started.

The first line is the recipe's coverage: datasets whose newest version has a succeeded run of the
registry's current recipe version, out of the eligible ones; complete is covered with every recording
passed at the recipe's last checkpoint before stored and, once the derivative store has decided the run,
every recording stored (a derivative the store skipped for good, such as digest_mismatch, or lost is not
complete, and its stored cell reads x or F); "at any recipe version" counts older recipe versions too.
Coverage counts a finished run once a sync has recorded its end.

  --recipe <name>          the recipe (default ${DEFAULT_GRID_RECIPE})
  --status <word>          only rows that show this (${COMPUTE_PIPELINE_GRID_STATUSES.join(", ")})
  --recipe-version <v>     only the newest run of this recipe version; datasets without one are left out
  --executor <who>         only runs on tapis or on a runner; --runner <id> only one runner's runs
  --dataset <id>           one dataset
  --limit <n>, --after <id>  a page of n rows (default ${COMPUTE_PIPELINE_GRID_PAGE_DEFAULT}, at most ${COMPUTE_PIPELINE_GRID_PAGE_MAX}), after a dataset id
  --no-sync                read only: do not bring the open stamps up to date with their jobs first.
                           Without it the Worker syncs before it answers. A run's status is right
                           either way; without a sync, ended runs are not reconciled yet and the
                           coverage line can lag until a sync records them. Also works while the
                           Worker is in read-only maintenance mode

The stamp list this command used to print is "pipeline stamps"; one run's failures are "pipeline failures".

Admin or owner. --json prints the Worker's answer as it is.

Exit codes:
  0  the page was printed.
  1  an option is wrong, or the Worker refused or could not be reached.`;

pipelineCommand
  .command("status")
  .description("Show a recipe's runs as datasets by checkpoints, with its coverage")
  .option("--recipe <name>", `The recipe (default ${DEFAULT_GRID_RECIPE})`)
  .option("--status <word>", "Only rows that show this")
  .option("--recipe-version <v>", "Only runs of this recipe version")
  .option("--executor <who>", "Only runs on tapis or on a runner")
  .option("--runner <id>", "Only this runner's runs")
  .option("--dataset <id>", "Only this dataset")
  .option(
    "--limit <n>",
    `How many rows (default ${COMPUTE_PIPELINE_GRID_PAGE_DEFAULT}, at most ${COMPUTE_PIPELINE_GRID_PAGE_MAX})`,
  )
  .option("--after <id>", "Continue after this dataset id")
  .option("--no-sync", "Do not bring the open stamps up to date first")
  .option("--state <state>", "Not here: the stamp list is pipeline stamps")
  .option("--before <id>", "Not here: the stamp list is pipeline stamps")
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", GRID_HELP)
  .action(
    async (o: {
      recipe?: string;
      status?: string;
      recipeVersion?: string;
      executor?: string;
      runner?: string;
      dataset?: string;
      limit?: string;
      after?: string;
      sync?: boolean;
      state?: string;
      before?: string;
      json?: boolean;
    }) => {
      const json = o.json === true;
      if (!requireSignedIn()) return;
      const refuse = (message: string) => failMessage(message, { json, answered: true });
      if (o.state !== undefined || o.before !== undefined) {
        refuse(
          "--state and --before belong to the stamp list: run nemar admin compute pipeline stamps.",
        );
        return;
      }
      const recipe = o.recipe ?? DEFAULT_GRID_RECIPE;
      if (!RECIPE_RE.test(recipe)) {
        refuse(`"${recipe}" is not a recipe name.`);
        return;
      }
      if (
        o.status !== undefined &&
        !(COMPUTE_PIPELINE_GRID_STATUSES as readonly string[]).includes(o.status)
      ) {
        refuse(`--status is one of ${COMPUTE_PIPELINE_GRID_STATUSES.join(", ")}.`);
        return;
      }
      if (
        o.recipeVersion !== undefined &&
        !COMPUTE_PIPELINE_RECIPE_VERSION_RE.test(o.recipeVersion)
      ) {
        refuse(`"${o.recipeVersion}" is not a recipe version.`);
        return;
      }
      if (o.executor !== undefined && o.executor !== "tapis" && o.executor !== "runner") {
        refuse("--executor is tapis or runner.");
        return;
      }
      if (o.runner !== undefined) {
        if (!RUNNER_ID_RE.test(o.runner)) {
          refuse(`"${o.runner}" is not a runner id (rnr_ and 24 hex digits).`);
          return;
        }
        if (o.executor === "tapis") {
          refuse("A runner's jobs are not Tapis jobs: drop --executor tapis or --runner.");
          return;
        }
      }
      for (const [name, value] of [
        ["--dataset", o.dataset],
        ["--after", o.after],
      ] as const) {
        if (value !== undefined && !COMPUTE_DATASET_ID_RE.test(value)) {
          refuse(`${name}: "${value}" is not a dataset id (like nm000104).`);
          return;
        }
      }
      let limit: number | undefined;
      if (o.limit !== undefined) {
        const n = wholeNumber(o.limit, "--limit", 1, COMPUTE_PIPELINE_GRID_PAGE_MAX, json);
        if (n === null) return;
        limit = n;
      }
      try {
        const res = await getComputePipelineGrid({
          recipe,
          recipeVersion: o.recipeVersion,
          executor: o.executor,
          runner: o.runner,
          status: o.status,
          dataset: o.dataset,
          after: o.after,
          limit,
          sync: o.sync !== false,
        });
        if (json) {
          await writeJson(res, 2);
          return;
        }
        printGrid(res);
      } catch (err) {
        failWith(err, null, "Could not read the pipeline grid.", undefined, { json });
      }
    },
  );

function printRunDetail(res: ComputePipelineRunDetailResponse): void {
  const run = res.run;
  say(
    `stamp ${run.stamp_id}: ${word(run.dataset_id)} ${word(run.version)} ${word(run.recipe)} ${word(run.recipe_version)} ${word(run.input)}, ${word(res.status)}${run.outcome ? ` (${word(run.outcome)})` : ""}`,
  );
  if (run.job_id) {
    say(
      `  job ${word(run.job_id)} ${word(run.job_state ?? "?")} on ${word(run.runner_name ?? run.executor ?? "?")}; ${run.reports} reports, the last ${word(run.reported_at ?? "never")}`,
    );
  }
  for (const c of res.checkpoints) {
    const counts = c.counts
      ? `${c.counts.passed} passed, ${c.counts.failed} failed, ${c.counts.skipped} skipped of ${c.counts.total}`
      : "no counts";
    say(
      `  ${word(c.checkpoint)}: ${word(c.mark)}, ${counts}${c.disagreement ? " (the live counts ran ahead)" : ""}`,
    );
    if (c.failures_unreadable) say("    the failure list cannot be read");
    for (const f of c.failures) {
      say(`    ${word(f.path)}  ${word(f.code)}${f.step ? ` at ${word(f.step)}` : ""}`);
    }
    if (c.unlisted > 0) {
      say(`    and ${c.unlisted} more recordings that stopped here are not listed`);
    }
  }
}

const FAILURES_HELP = `
Shows one pipeline run (by its stamp id, the run column of "pipeline status"): each checkpoint's counts
and mark, and the failed recordings it lists with their codes and steps. A checkpoint lists at most
${PROGRESS_MAX_FAILURES} (the first ones of the recordings table once the run is reconciled, the most recent ones while it
reports); "more" says how many of the recordings that stopped at that checkpoint (failed or skipped
there, not earlier) are not listed. Read only.

Admin or owner. --json prints the Worker's answer as it is.

Exit codes:
  0  the run was printed.
  1  the stamp id is wrong or there is no such stamp, or the Worker refused or could not be reached.`;

pipelineCommand
  .command("failures <stamp-id>")
  .description("Show one pipeline run's checkpoints and the failures each lists")
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", FAILURES_HELP)
  .action(async (stamp: string, o: { json?: boolean }) => {
    const json = o.json === true;
    if (!requireSignedIn()) return;
    // The route's own bound: a whole number of up to 16 digits that is a safe integer.
    const id = COMPUTE_PIPELINE_STAMP_ID_RE.test(stamp) ? Number(stamp) : Number.NaN;
    if (!Number.isSafeInteger(id)) {
      failMessage("<stamp-id> is a whole number from 1 (the run column of pipeline status).", {
        json,
        answered: true,
      });
      return;
    }
    try {
      const res = await getComputePipelineRun(id);
      if (json) {
        await writeJson(res, 2);
        return;
      }
      printRunDetail(res);
    } catch (err) {
      failWith(err, null, "Could not read the pipeline run.", undefined, { json });
    }
  });

/** What each derivative word means, for the line under the stamp (a word this CLI does not know is shown as it is). */
const QUALITY_MEANING: Record<string, string> = {
  run_in_progress: "the run has not ended yet, so there is nothing to key",
  run_not_succeeded: "the run failed or was refused, so no derivative is made of it",
  not_keyed: "the derivative store made no derivative of it",
  awaiting_derivative: "the derivative store has not decided yet",
  failed: "its copy could not be trusted",
  expired: "its files are deleted, or about to be",
  copying: "its files are being copied",
  canary: "stored; administrators only",
  current: "stored; the row public pages read while the dataset is public",
  superseded: "stored; a later catalog derivative replaced it",
  not_current: "stored; a newer row is the one public pages read while the dataset is public",
};

function printRunQuality(res: ComputeRunQualityResponse): void {
  say(
    `stamp ${res.stamp_id}: ${word(res.dataset_id)} ${word(res.version)} ${word(res.recipe)} ${word(res.recipe_version)} ${word(res.input)}, ${word(res.quality)}${res.skip ? ` (${word(res.skip)})` : ""}`,
  );
  const meaning = QUALITY_MEANING[res.quality];
  if (meaning) say(`  ${meaning}`);
  if (res.skip === "duplicate_key") {
    say("  an earlier run with the same inputs holds the derivative (duplicate_key)");
  }
  if (res.dataset_public === false)
    say("  the dataset is not public now, so no public page shows it");
  const d = res.derivative;
  if (d) {
    say(
      `  derivative ${word(d.key.slice(0, 12))} ${word(d.state)} ${word(d.retention)}${d.failure ? ` (${word(d.failure)})` : ""}; stored ${word(d.stored_at ?? "never")}, expires ${word(d.expires_at ?? "never")}${d.superseded_at ? `, superseded ${word(d.superseded_at)}` : ""}`,
    );
    if (typeof d.unread_stores === "number" && d.unread_stores > 0) {
      say(`  ${partialDerivativeText(d.unread_stores)}`);
    }
  }
  const r = res.recordings;
  if (r.state !== "listed") {
    say(`  recordings: ${word(r.state)}`);
    return;
  }
  say(
    `  ${r.succeeded ?? 0} succeeded recordings${r.unlisted > 0 ? ` (${r.unlisted} more with a path the quality route does not take)` : ""}`,
  );
  for (const item of r.items) say(`    ${word(item.path)}`);
  if (r.next_after) say(`  more: --after ${word(r.next_after)}`);
}

const QUALITY_HELP = `
Shows where one pipeline run's derivative stands (by its stamp id, the run column of "pipeline status"),
in one word: run_in_progress, run_not_succeeded, not_keyed (with the store's word; duplicate_key means an
earlier run with the same inputs holds the derivative), awaiting_derivative, failed, expired (a canary 30
days after it was stored), copying, canary, current (the row public pages read while the dataset is
public), superseded or not_current; with its retention, its dates and whether the dataset is public now. When its files stand, it lists the recordings that
succeeded, ${COMPUTE_RUN_QUALITY_PAGE_SIZE} a page in path order; --after <path> (the "more" line) shows the next page. Read only.

Admin or owner. --json prints the Worker's answer as it is.

Exit codes:
  0  the run was printed, whatever its word.
  1  the stamp id or the cursor is wrong or there is no such stamp, or the Worker refused or could not be
     reached.`;

pipelineCommand
  .command("quality <stamp-id>")
  .description("Show where one pipeline run's derivative stands and its succeeded recordings")
  .option("--after <path>", "The page after this recording path (the last line's more)")
  .option("--json", "Print the Worker's answer as JSON")
  .addHelpText("after", QUALITY_HELP)
  .action(async (stamp: string, o: { after?: string; json?: boolean }) => {
    const json = o.json === true;
    if (!requireSignedIn()) return;
    const id = COMPUTE_PIPELINE_STAMP_ID_RE.test(stamp) ? Number(stamp) : Number.NaN;
    if (!Number.isSafeInteger(id)) {
      failMessage("<stamp-id> is a whole number from 1 (the run column of pipeline status).", {
        json,
        answered: true,
      });
      return;
    }
    if (o.after !== undefined && (o.after === "" || o.after.length > QUALITY_RECORDING_PATH_MAX)) {
      failMessage("--after is a recording path, the one a page's more line names.", {
        json,
        answered: true,
      });
      return;
    }
    try {
      const res = await getComputeRunQuality(id, o.after);
      if (json) {
        await writeJson(res, 2);
        return;
      }
      printRunQuality(res);
    } catch (err) {
      failWith(err, null, "Could not read the pipeline run's quality.", undefined, { json });
    }
  });
