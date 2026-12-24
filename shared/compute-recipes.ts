/**
 * NEMAR's own processing recipes, as the compute gateway's pipeline dispatch knows them (epic #2005
 * phase A6, #2011; ADR 0118; design section 10). Pure and import-free, like `./compute-state.ts`, so
 * the Worker, the command-line interface and the tests read one table.
 *
 * WHAT A RECIPE ENTRY IS. The Worker's side of a recipe that lives in `nemarOrg/nemar-process`: its
 * name, the version and the engine the Worker EXPECTS it to report, the Tapis application that runs
 * it, the partition and resources one job asks for, and the files a finished run must have written.
 * The recipe's code, the images and the application definitions are that repository's. Every number
 * here is initial: the owner adjusts it with the pilot, and the application id and version follow
 * whatever `nemar-process` publishes. A test pins only that every entry is a valid job under
 * `JobSpecSchema` and inside the partition table.
 *
 * `version` AND `engine` ARE EXPECTATIONS, NOT FACTS. The stamp a run leaves (`compute_pipeline_stamps`)
 * is claimed with these values and, when the run succeeds, rewritten from the recipe's own record
 * (`readRecipeRecord`), so it says what actually ran. A recipe whose record disagrees with this table
 * is a registry out of date, and the daily dispatcher stops dispatching it until the table is fixed
 * (`registry_drift`).
 *
 * HOW A RECIPE IS RUN (nemar-process `docs/recipes.md`). The launcher runs an argument vector, so no
 * shell ever expands a variable: the paths below are absolute. The dataset is bound read-only at
 * `/data/<id>` and the job's outputs directory is `/work/outputs`. The launch specification's
 * environment allowlist is closed to six names and has none for an image digest, so the digest travels
 * as the ARGUMENT `--image-digest`. The recipe cannot check that value against the image it runs in; it
 * is the caller's claim, and the Worker compares it with the launcher's `provenance.json` before it
 * accepts a result (`recipeImageDigestArg`).
 *
 * TWO INPUTS, TWO EXECUTORS (portable compute, ADR 0121, plan D12). A recipe lists the `inputs` it reads:
 * `bids` (the dataset the launcher stages and binds read-only, the arguments above) or `zarr` (nothing
 * staged: the recipe streams the dataset's Zarr serving copy from `--zarr-base`, the one origin it may open,
 * and the Worker passes the commit that copy was built from, the version's tag commit and how they are
 * equivalent as `--source-commit`, `--tag-commit`, `--commit-equivalence` and `--commit-delta-path`;
 * `recipeZarrArguments`). The input is chosen in the COMMAND (`nemar-recipe run nemar-floor --input zarr`,
 * `recipeCommand`), not in the arguments: a Zarr job's arguments are the fixed ones and the delta paths,
 * which fill the 64 a job may carry (`ZARR_SOURCE_MAX_DELTA_PATHS`), so a BIDS run, whose command and
 * arguments are what they always were, and a Zarr run differ only in the two words after the recipe's name.
 * `executors` lists where a recipe may be dispatched: `tapis` (an allocation, a hold) or `runner` (a
 * registered runner pulls it, no hold). A dispatch to an executor a recipe does not list is refused. ONE
 * recipe, ONE registry entry, both inputs: `nemar-floor` is `bids` on Tapis and `zarr` on a runner, and
 * {@link RECIPE_INPUT_EXECUTOR} says which input runs where. A dispatch names its input or takes the
 * executor's ({@link defaultInput}); an input the recipe does not list, or one the executor does not run, is
 * refused before anything is claimed ({@link recipeRunsInput}). The input is part of the stamp's claimed
 * tuple, so a `bids` and a `zarr` run of one dataset version coexist.
 */

/** The states of a stamp, declared once; the migration's CHECK is held to this list by a test. */
export const PIPELINE_STAMP_STATES = ["dispatched", "succeeded", "failed", "refused"] as const;

export type PipelineStampState = (typeof PIPELINE_STAMP_STATES)[number];

/** The states in which a stamp holds its tuple: nothing else may claim it. */
export const PIPELINE_LIVE_STAMP_STATES = ["dispatched", "succeeded"] as const;

/**
 * Where a dataset is bound inside the container, and where a recipe writes its product. Absolute: the
 * command is an argument vector and a variable would not be expanded. The product directory is under
 * the launcher's outputs directory (`work/outputs` on the node, `/work/outputs` in the container).
 */
export const RECIPE_DATASET_ROOT = "/data";
export const RECIPE_PRODUCT_DIR = "/work/outputs/product";

/** The product directory as the result's output paths name it: relative to the outputs directory. */
export const RECIPE_PRODUCT_OUTPUT_PREFIX = "product/";

/** The one flag that carries the image digest, and the shape of its value. */
export const RECIPE_IMAGE_DIGEST_FLAG = "--image-digest";

const IMAGE_DIGEST_VALUE_RE = /^sha256:[0-9a-f]{64}$/;

/** What a recipe's dispatch is eligible on: today only electroencephalography (EEG) datasets. */
export type RecipeEligibility = "eeg";

/**
 * What a recipe reads: `bids`, the dataset's own files bound read-only at `/data/<id>` (the launcher
 * stages them), or `zarr`, the dataset's Zarr serving copy streamed over HTTPS from `--zarr-base`, with
 * no dataset staged (portable compute, plan D12). The words of the stamp's `input` column (migration 0141),
 * which a test holds to this list.
 */
export const RECIPE_INPUTS = ["bids", "zarr"] as const;

export type RecipeInput = (typeof RECIPE_INPUTS)[number];

/**
 * Who may run a recipe: Tapis on an allocation, or a runner that polls NEMAR (ADR 0121). These are the
 * words of `COMPUTE_EXECUTORS` in `./compute-state.ts`, repeated here because this module imports
 * nothing; a test holds the two lists together.
 */
export type RecipeExecutor = "tapis" | "runner";

/**
 * Which executors run which input, the one table of the pairing: `bids` runs on Tapis (the launcher stages
 * the dataset) and `zarr` on a runner (nothing is staged and the recipe reads over HTTPS). Exactly these
 * pairs; no other combination is run, whatever a recipe lists.
 */
export const RECIPE_INPUT_EXECUTOR: Readonly<Record<RecipeInput, readonly RecipeExecutor[]>> =
  Object.freeze({
    bids: Object.freeze(["tapis"] as const),
    zarr: Object.freeze(["runner"] as const),
  });

/** The input an executor runs when a dispatch names none: `bids` for Tapis, `zarr` for a runner. */
export function defaultInput(executor: RecipeExecutor): RecipeInput {
  return RECIPE_INPUTS.find((i) => RECIPE_INPUT_EXECUTOR[i].includes(executor)) ?? "bids";
}

/**
 * Whether the recipe reads this input and the executor runs it: the one decision a dispatch, a dry run
 * and the route take before anything is claimed or written. False for an input the recipe does not list
 * and for a pair {@link RECIPE_INPUT_EXECUTOR} does not name (`bids` on a runner, `zarr` on Tapis).
 */
export function recipeRunsInput(
  recipe: Pick<ComputeRecipe, "inputs">,
  input: RecipeInput,
  executor: RecipeExecutor,
): boolean {
  return recipe.inputs.includes(input) && RECIPE_INPUT_EXECUTOR[input].includes(executor);
}

/** A recipe version the registry has moved past, and the checkpoint map it declared. */
export interface RetiredRecipeVersion {
  version: string;
  checkpoints: readonly RecipeCheckpoint[];
}

export interface RecipeTraits {
  /** The recipe's name, as `nemar-recipe run <name>` takes it. */
  name: string;
  /** The Tapis application that runs a recipe job, and its version. */
  appId: string;
  appVersion: string;
  partition: string;
  nodes: number;
  cores: number;
  memoryMb?: number;
  gpus: number;
  minutes: number;
  /**
   * What the recipe reads, one or more of {@link RECIPE_INPUTS}; a `zarr` run is dispatched with no dataset
   * staged and a source commit. The stamp's tuple names the one input a run read.
   */
  inputs: readonly RecipeInput[];
  /** The executors the recipe may be dispatched to; a dispatch to another is refused. */
  executors: readonly RecipeExecutor[];
  /** The daily dispatcher and the runner feed dispatch a recipe only while this is true. */
  autoDispatch: boolean;
  /**
   * The entry stands for a recipe that does not exist yet, or whose numbers nobody has verified. No
   * path dispatches a placeholder (`recipe_placeholder`): the entry is here so the registry's shape is
   * held, and the flag is removed or set false in the change that makes the recipe real.
   */
  placeholder?: boolean;
  eligibility: RecipeEligibility;
  /**
   * The result limits of this recipe's pipeline jobs (owner decision of 2026-11-23): a NEMAR pipeline job,
   * the one a pipeline stamp names, is held to these instead of the owner's policy `resultLimits`; a
   * person's and a partner's job keep the policy. Absent: the policy applies to the recipe's jobs too.
   * `maxFiles` is never above `COMPUTE_MAX_OUTPUT_FILES` (100,000, the launcher's own `MAX_OUTPUT_FILES`).
   */
  resultLimits?: RecipeResultLimits;
  /**
   * The recipe writes derivative signals (ADR 0176: one `.bzx` a recording, on the Zarr input only). A pipeline job
   * of such a recipe on the Zarr input is held to the policy's `resultLimits.maxJobBytes` PLUS the `int16` level-0
   * bytes of its dataset's EEG stores, read from the serving index at dispatch ({@link recipeSignalBytes}).
   * nemar-floor declares it from `1.0.0-b6` on (card B6); no `1.0.0-b5` entry does. Absent: no signal.
   */
  signals?: boolean;
  /**
   * The entry's own exit codes that mean "nothing to process" for this recipe (#2065; ADR 0118, amendment of
   * 2026-12-02): a pipeline job that fails `runtime_error` / `entry_failed` with one of these as the
   * `entry_exit_code` of a TRUSTED `result.json` ends its stamp {@link NOTHING_TO_PROCESS_WORD}, which is never
   * retried at that recipe version and never counts toward the cooldown or the cap. Any other exit stays a
   * counted failure. Empty: no exit is terminal. The numbers are copies of the recipe's own constants in
   * nemar-process, which `test/compute-recipes-process-drift.unit.test.ts` compares.
   */
  terminalEntryExits: readonly number[];
}

export interface RecipeRelease {
  /** The version the Worker expects the recipe to report in its own record. */
  version: string;
  /** The engine the Worker expects the record to name, as `<package>@<version>`. */
  engine: string;
  /** The release's declared checkpoints, in order, with the steps that count toward each. */
  checkpoints: readonly RecipeCheckpoint[];
  /** Historical maps kept for runs that were stamped before this release. */
  retired?: readonly RetiredRecipeVersion[];
}

/** The NEMAR traits and the release values used together for an effective recipe. */
export type ComputeRecipe = RecipeTraits & RecipeRelease;

/**
 * The word a pipeline stamp ends with when its job's entry exited with one of its recipe's
 * {@link ComputeRecipe.terminalEntryExits}: the stamp's state stays `failed`, and the queue treats it like a
 * succeeded stamp of the same tuple (the attempt that ran is charged as any started job is; only the retries go).
 */
export const NOTHING_TO_PROCESS_WORD = "nothing_to_process";

/**
 * Whether a failed job's entry exit ends its recipe's stamp {@link NOTHING_TO_PROCESS_WORD}: only for the
 * launcher's `runtime_error` / `entry_failed` (the entry ran and exited non-zero) and a number the recipe
 * declares terminal. A null number (no trusted `result.json`) is never terminal.
 */
export function isNothingToProcess(
  terminalExits: readonly number[],
  failureCode: string | null,
  failureDetail: string | null,
  entryExitCode: number | null,
): boolean {
  return (
    failureCode === "runtime_error" &&
    failureDetail === "entry_failed" &&
    entryExitCode !== null &&
    terminalExits.includes(entryExitCode)
  );
}

/**
 * The "nothing to process" exits of nemar-process `recipes/nemar_process/cli.py`, which `nemar-floor` and
 * `nemar-ica` share: `EXIT_NO_RECORDINGS = 3` (the dataset has no recording) and `EXIT_NO_COMPATIBLE = 7` (no
 * recording in a format the recipe can load). `EXIT_NONE_SUCCEEDED = 4` (recordings were tried and none
 * succeeded) is NOT here: it stays a counted failure and is retried after the cooldown.
 */
const NEMAR_PROCESS_TERMINAL_EXITS = Object.freeze([3, 7] as const);

/**
 * nemar-ica's data-gate exit (nemar-process `recipes/nemar_process/cli.py`, `GATED_EXITS`; the owner's rulings of
 * 2026-12-02): no recording succeeded, and the gate ruled out every one the recipe could try, each for too few
 * frames for its rank (`insufficient_data`, K = frames / rank^2 under 20) or too low a rank (`rank_too_low`).
 * Running the dataset again gives the same answer, so it is terminal (the stamp ends
 * {@link NOTHING_TO_PROCESS_WORD}). Only `insufficient_data` recordings may be helped by concatenation
 * (nemarOrg/nemar-process#145). The exit is kept on the job (`compute_jobs.entry_exit_code`), so a later dispatch
 * selects the `nothing_to_process` stamps whose job exited 17; nothing dispatches on it yet.
 *
 * What lasts: the launcher uploads the entry's outputs after a non-zero exit too, so the job's results hold
 * nemar-ica's gate document (`desc-nemarica_datagate.json`, which marks a `concatenation_candidate`), but only as
 * long as the job's results (`retention.resultsDays`, 30 by default): a failed stamp's outputs are never copied
 * to the derivative store, which takes succeeded stamps only (`compute-derivatives.ts`). The lasting source is
 * the stored `nemar-floor` derivative's decisions file (`desc-nemarfloor_decisions.json`), which nemar-ica's gate
 * is computed from: per recording its channel table (the good channels, so `rank = min(N_good - 1, 64)`) and
 * its `mask_grid.n_samples` (the frames), so the #145 step recomputes the gate from it with nemar-ica's
 * constants; the gate document is a convenience.
 */
export const NEMAR_ICA_GATED_EXITS: Readonly<Record<number, string>> = Object.freeze({
  17: "ica_data_gated",
});

/** nemar-ica's terminal exits: the shared "nothing to process" ones and its data gate's. */
const NEMAR_ICA_TERMINAL_EXITS = Object.freeze([
  ...NEMAR_PROCESS_TERMINAL_EXITS,
  ...Object.keys(NEMAR_ICA_GATED_EXITS).map(Number),
]);

/** A recipe's own result limits (see {@link ComputeRecipe.resultLimits}). */
export interface RecipeResultLimits {
  /** The most outputs one job of the recipe lists, launcher files apart. */
  maxFiles: number;
}

/** A checkpoint a recipe may declare: a standard checkpoint other than `stored`. */
export type DeclarableCheckpoint = Exclude<(typeof STANDARD_CHECKPOINTS)[number], "stored">;

/** One checkpoint a recipe version declares and the recipe steps that count against it. */
export interface RecipeCheckpoint {
  checkpoint: DeclarableCheckpoint;
  steps: readonly string[];
}

/**
 * The step a recipe's recordings table names when writing the recording's own record failed, after the
 * last step: it counts against the last declared checkpoint (ADR 0134, owner decision of 2026-11-22).
 */
export const RECORD_STEP = "record";

/**
 * The standard checkpoints, in the order a recipe declares the ones it has (ADR 0134 decision 2), and
 * `stored`, which only the backend sets. There is no `figures` checkpoint: views are written at `quality`
 * (ADR 0137 decision 1).
 */
export const STANDARD_CHECKPOINTS = [
  "import",
  "preprocess",
  "ica",
  "iclabel",
  "quality",
  "stored",
] as const;

/** The checkpoint the backend sets when a run's derivatives are copied (ADR 0123). */
export const STORED_CHECKPOINT = "stored";

/**
 * Step ids a recipe's recordings table can name that are not steps of its record: a measurement or a
 * check made early, under its own id so a recording it refuses counts where it stopped and not at a
 * later checkpoint that never ran (ADR 0134). Each counts at `preprocess`. nemar-process declares the
 * same ids as `PRE_CHECKS` beside `STEP_ORDER` in each recipe's `steps.py`.
 */
// `floor_decisions` is nemar-ica's (1.0.0-b3): the stored floor's decisions for the recording cannot be used
// (`floor_refused`), found before the floor's steps are replayed.
export const RECIPE_PRE_CHECKS = [
  "qc_amplitude",
  "floor_decisions",
  "ica_eligibility",
  "iclabel_locations",
] as const;

/**
 * The quality plugins a recipe runs (ADR 0134 decisions 6 and 7, ADR 0137 decisions 4 and 5): each is a step of
 * the recipe's record and of its recordings table, named by the plugin, at the checkpoint its manifest declares,
 * which is always `quality` (metrics and views alike). Only `nemar-ica` runs plugins today (owner decision of
 * 2026-11-23): `nemar-quality` (metrics and the ICLabel class view) and `nemar-spectrum` (the spectrum view).
 * nemar-process declares the same names, with their pinned versions, as `PLUGINS` beside `STEP_ORDER` in the
 * recipe's `steps.py`; `STEP_ORDER` does not list them. A plugin that fails is recorded as skipped in the record and the
 * recording still succeeds (owner decision of 2026-11-23), so a table row names a plugin step only if the
 * recording failed in it in a way the plugin runner does not absorb.
 */
export const RECIPE_PLUGIN_STEPS = ["nemar-quality", "nemar-spectrum"] as const;

/**
 * Steps of a recipe's record on the Zarr input only, after its step order's: `signal`, nemar-floor's writer of a
 * recording's derivative signal (ADR 0176), from `1.0.0-b6` on. Each counts at `quality`, after the floor's `qc`.
 * nemar-process declares the same ids as `ZARR_STEPS` beside `STEP_ORDER` in the floor's `steps.py`; `STEP_ORDER`,
 * which the floor on the archive input and nemar-ica share, does not list them, so neither the archive input's
 * steps nor nemar-ica's map holds one. A recording that fails in `signal` names it in the recordings table.
 */
export const RECIPE_ZARR_STEPS = ["signal"] as const;

/** The pipeline traits NEMAR owns, including the input ceiling and dispatch policy. */
export const RECIPE_TRAITS: readonly RecipeTraits[] = Object.freeze([
  Object.freeze({
    name: "nemar-floor",
    appId: "nemar-launch",
    appVersion: "1.0.0",
    partition: "shared",
    nodes: 1,
    cores: 4,
    // The Tapis (BIDS) grant and the fallback when the serving index cannot size a floor runner job.
    // The amendment to “A floor runner job's memory is sized from its own dataset” lifts it for a large recording.
    memoryMb: 16384,
    gpus: 0,
    // The runner's deadline for one job over a whole dataset, sized by card SZ (2026-11) for the 240 recordings of
    // the canary (nm000132 v1.1.1) with need = ceil((1.5 * N * T + O) / 60): a staging job measured only a mean of
    // 9.5 s per recording, so T = 2 * 9.5 = 19 s, N = 240 and O = 600 s (no per-recording times), need =
    // ceil(7440 / 60) = 124 minutes, under the 360 kept (max(360, 180) = 360).
    minutes: 360,
    inputs: Object.freeze(["bids", "zarr"] as const),
    executors: Object.freeze(["tapis", "runner"] as const),
    autoDispatch: true,
    eligibility: "eeg",
    // From 1.0.0-b6 on its Zarr jobs write derivative signals (ADR 0176), so a Zarr job's bound adds its stores'
    // int16 level-0 bytes; the archive input writes none.
    signals: true,
    // Six files per recording (record, channels, bad segments, sample mask, filters, qc) and four for the
    // dataset (table, record, dataQuality, decisions): the policy's 5,000 stops at about 830 recordings, and an
    // auto-dispatched dataset can hold more. 25,000 admits about 4,160.
    resultLimits: Object.freeze({ maxFiles: 25_000 }),
    terminalEntryExits: NEMAR_PROCESS_TERMINAL_EXITS,
  }),
  Object.freeze({
    name: "nemar-ica",
    // From 1.0.0-b3 on it starts from the floor as it is (floor-then-ica, #2584): the floor's own values, run in the job
    // or replayed from the stored floor's decisions file (`--floor-decisions`), in place of legacy NEMAR's.
    appId: "nemar-launch",
    appVersion: "1.0.0",
    partition: "gpu-shared",
    nodes: 1,
    // One job fits up to K = 5 recordings at once on its GPU, each in a worker process (ADR 0147). Sized by card R0
    // (2026-12) from a staging job of six recordings at width 5, at C = 4, 6, 8 and 10 cores: the smallest C with
    // throughput at least 0.95 of C = 10's and under 5% of periods throttled. C = 6 gave 37.35 recordings an hour
    // (0.996 of C = 10's 37.50) with 1.96% throttled, and C = 4 was throttled in 74% of periods; the job kept about
    // 4.1 cores busy at C >= 6 and its GPU about 94% busy. The recordings table was the same bytes, and every
    // recording had the same iterations, stop reason and log-likelihood, in every valid run (one 8-core run voided
    // for a transient read failure and rerun). It is recipe-wide, so it is also what a BIDS job on Tapis asks
    // `gpu-shared` for, unmeasured there; Tapis is parked (card S3c).
    cores: 6,
    // The container's memory limit under Apptainer, so a runner job never runs unbounded on a shared workstation,
    // and what a claim checks against the registration. Sized by card SZ (2026-11) from P, the larger of a staging
    // job's largest sampled memory.current (7680 MiB, five fits at once) and the summed resident peak of five fits
    // at once on the same GPU (8240 MiB): max(4096, ceil(1.5 * 8240 / 1024) * 1024) = 13312. Raised to 16384 on
    // 2026-12-05 (ADR 0147, amendment): the recipe now takes its width from this limit (nemarOrg/nemar-process#170),
    // at H = ceil(1.25 * (1521 + 88 * channel_samples / 2^20)) MiB a fit plus 256 for the job. The canary's largest
    // recording (8,654,250 channel-samples) gives H = 2810, so width 5 needs 14306: 13312 gave width 4, about 980
    // minutes against the 840 below. It is recipe-wide, so it is also what a BIDS job on Tapis asks `gpu-shared`
    // for (`submitMemoryForQueue`), in place of the gpus x 94208 MB default; Tapis is parked (card S3c).
    memoryMb: 16384,
    // On a runner one GPU is a ceiling the runner may leave unused (the recipe's device is `auto`). The K fits
    // share that one GPU inside the job; a registration still counts whole GPUs (ADR 0147).
    gpus: 1,
    // The runner's deadline for one job over a whole dataset, sized by card SZ (2026-11) for the canary's 240
    // recordings: T = 646.1 s, the longest recording's wall while five fits shared the GPU (above twice the
    // staging job's 116 s mean); N = ceil(240 / 5) = 48 at the width W = 5 that the job ran at and the width rule
    // gives the canary; O = 600 s; need = ceil((1.5 * 48 * 646.1 + 600) / 60) = 786, rounded up to 840.
    minutes: 840,
    // Zarr is registered after PX-11 (a store's declared electrode positions reach eegprep) and PZ (owner Q50 A,
    // P20). On both inputs the decomposition reads fully preprocessed data, and on Zarr its record names the store
    // it read by content digest. The browser multiplies the serving copy by `_servingunmixing.tsv` and does no
    // preprocessing (ADR 0137, decisions 5 and 9).
    inputs: Object.freeze(["bids", "zarr"] as const),
    executors: Object.freeze(["tapis", "runner"] as const),
    // An administrator's run only: the daily dispatcher never runs it. No longer a placeholder (2026-11-27).
    autoDispatch: false,
    placeholder: false,
    eligibility: "eeg",
    // The floor steps it re-runs as preparation map as in the floor, except its re-run `qc` (ADR 0134); its
    // quality plugins follow the decomposition at `quality` (ADR 0137).
    // 17 files per recording with its views, the record included (the floor's five, the recipe's nine, the
    // two plugin views `_icclasses.json` and `_spectrum.tsv`, and the record; ADR 0137, nemar-process P7),
    // plus the dataset's four (the recordings table, the dataset record, the dataQuality document and the data
    // gate document `desc-nemarica_datagate.json`): the policy's 5,000 stops at about 293 recordings; 25,000
    // admits about 1,470, headroom over a 1,000-recording dataset.
    resultLimits: Object.freeze({ maxFiles: 25_000 }),
    terminalEntryExits: NEMAR_ICA_TERMINAL_EXITS,
  }),
]) as readonly RecipeTraits[];

// --- Derivative signals (ADR 0176) ------------------------------------------------------------------------------

/** The suffix of a derivative signal file: one packed biosig-zarr store a recording (ADR 0175 decision 10). */
export const SIGNAL_FILE_SUFFIX = ".bzx";

/** Whether a product path is a derivative signal file. */
export function isSignalFile(path: string): boolean {
  return path.endsWith(SIGNAL_FILE_SUFFIX);
}

/** The bytes of one sample of a signal: `int16` (ADR 0176 decision 3). */
export const SIGNAL_SAMPLE_BYTES = 2;

/** One EEG store of a serving index, by the size of its EEG group, or null when the index does not state it. */
export type SignalStoreSize = { channels: number; samples: number } | null;

/**
 * The `int16` level-0 bytes of a dataset's EEG stores, before compression: the sum of `channels * samples * 2`.
 * It is an upper bound on the signal files a recipe writes for them, since each file holds at most its store's
 * channels and samples, compressed.
 * Null when there is no list, when any store's size is unknown, or when the sum is not a safe integer: the bytes
 * cannot be bounded, so no bound is raised.
 */
export function signalStoreBytes(
  sizes: readonly SignalStoreSize[] | null | undefined,
): number | null {
  if (sizes === null || sizes === undefined) return null;
  let total = 0;
  for (const size of sizes) {
    if (size === null) return null;
    total += size.channels * size.samples * SIGNAL_SAMPLE_BYTES;
  }
  return Number.isSafeInteger(total) ? total : null;
}

/**
 * The bytes a job of `recipe` over `input` may add to the policy's `maxJobBytes` for its signals: for a recipe that
 * writes signals, on the Zarr input, {@link signalStoreBytes} of the stores the serving index lists.
 * Null for any other recipe or input, and when the sizes are not known.
 * `writesSignals` stands for the entry's own flag (the backend's test seam passes it).
 */
export function recipeSignalBytes(
  recipe: Pick<ComputeRecipe, "signals">,
  input: RecipeInput,
  sizes: readonly SignalStoreSize[] | null | undefined,
  writesSignals: boolean = recipe.signals === true,
): number | null {
  if (!writesSignals || input !== "zarr") return null;
  return signalStoreBytes(sizes);
}

/**
 * A job's byte bound: the policy's `maxJobBytes`, plus its signal bytes when it has any ({@link recipeSignalBytes},
 * kept on its stamp). The outputs route refuses a job over it `results_too_large`, and a runner that states its
 * free disk is handed only a job within it.
 */
export function jobByteBound(policyMaxJobBytes: number, signalBytes: number | null): number {
  return policyMaxJobBytes + (signalBytes ?? 0);
}

/** The recipe of a name, or null. Exact: no case fold, no trim. */
export function findRecipe(name: unknown): RecipeTraits | null {
  if (typeof name !== "string") return null;
  return RECIPE_TRAITS.find((r) => r.name === name) ?? null;
}

type ReleaseOnlyTraits = Omit<
  RecipeTraits,
  "name" | "autoDispatch" | "placeholder" | "gpus" | "signals" | "resultLimits"
> & {
  autoDispatch: false;
  placeholder: false;
  gpus: 0;
  signals?: never;
  resultLimits?: never;
};

/**
 * Never automatic, never sized from the serving index, no signals. The policy's result limits apply,
 * and products remain private until NEMAR publishes a version.
 */
const RELEASE_ONLY_TRAITS = Object.freeze({
  appId: "nemar-launch",
  appVersion: "1.0.0",
  partition: "shared",
  nodes: 1,
  gpus: 0,
  cores: 4,
  memoryMb: 16384,
  minutes: 360,
  inputs: RECIPE_INPUTS,
  executors: Object.freeze(["tapis", "runner"] as const),
  autoDispatch: false,
  placeholder: false,
  eligibility: "eeg",
  terminalEntryExits: Object.freeze([]),
} satisfies ReleaseOnlyTraits);

/** The traits a first-party release may use. The manifest determines whether it offers the name. */
export function recipeTraits(name: string): RecipeTraits | null {
  const compiled = findRecipe(name);
  if (compiled) return compiled;
  // The first-party subset of COMPUTE_RECIPE_NAME_RE. Keep the registry import-free.
  if (!/^nemar-[a-z0-9-]{1,58}$/.test(name)) return null;
  const label = recipeLabel({ name });
  if (RECIPE_TRAITS.some((entry) => recipeLabel(entry) === label)) return null;
  return { name, ...RELEASE_ONLY_TRAITS };
}

/**
 * The checkpoints a recipe declares, in order, followed by `stored`: the columns of its progress rows
 * and the `declared_checkpoints` of its neuroschema `processing` entry.
 */
export function declaredCheckpoints(recipe: Pick<ComputeRecipe, "checkpoints">): string[] {
  return [...recipe.checkpoints.map((c) => c.checkpoint), STORED_CHECKPOINT];
}

/**
 * The checkpoint a step of a recipe counts against, or null for a step the recipe does not declare. The
 * step `record` counts against the last declared checkpoint.
 */
export function checkpointOfStep(
  recipe: Pick<ComputeRecipe, "checkpoints">,
  step: string,
): DeclarableCheckpoint | null {
  if (step === RECORD_STEP)
    return recipe.checkpoints[recipe.checkpoints.length - 1]?.checkpoint ?? null;
  return recipe.checkpoints.find((c) => c.steps.includes(step))?.checkpoint ?? null;
}

/**
 * The checkpoint map of a recipe entry at a version: the entry's own for its current version, a retired
 * version's for that version ({@link ComputeRecipe.retired}), or null for any other version.
 */
export function checkpointMapAt(
  recipe: Pick<ComputeRecipe, "version" | "checkpoints" | "retired">,
  version: unknown,
): readonly RecipeCheckpoint[] | null {
  if (recipe.version === version) return recipe.checkpoints;
  return recipe.retired?.find((r) => r.version === version)?.checkpoints ?? null;
}

/** The label a recipe puts in its product file names: its name without hyphens (`nemarfloor`). */
export function recipeLabel(recipe: Pick<ComputeRecipe, "name">): string {
  return recipe.name.replaceAll("-", "");
}

/**
 * The files a finished run of the recipe must have written, relative to the job's outputs directory:
 * the dataset record, which is the recipe's own record, and the complete recordings table. The table
 * holds the recordings that failed or were skipped, which the dataset record lists only up to a cap.
 */
export function recipeRequiredOutputs(recipe: Pick<ComputeRecipe, "name">): {
  record: string;
  table: string;
} {
  const label = recipeLabel(recipe);
  return {
    record: `${RECIPE_PRODUCT_OUTPUT_PREFIX}desc-${label}_signalJourney.json`,
    table: `${RECIPE_PRODUCT_OUTPUT_PREFIX}desc-${label}_recordings.tsv`,
  };
}

/**
 * Where a finished Zarr run of the recipe writes its per-store lists when its record states the version 3 input
 * digest (ADR 0123, amendment 2026-12-04), relative to the job's outputs directory: beside its dataset record,
 * the one name the backend derives from the recipe and never from data. One JSON object holding `stores`,
 * `stores_content`, `stores_unread`, `stores_unread_rows` and `reader_locations`; the record keeps only scalars
 * and names this file's size and SHA-256 in `extensions.nemar.input.stores_file`. Lists of 700 stores overflow
 * a dataset record's cap, which is why they live here. Required for a version 3 record: without it the run is
 * not keyed.
 */
export function recipeInputStoresPath(recipe: Pick<ComputeRecipe, "name">): string {
  return `${RECIPE_PRODUCT_OUTPUT_PREFIX}desc-${recipeLabel(recipe)}_inputstores.json`;
}

/**
 * The largest per-store lists file the backend reads: 16 MiB. A store costs about 700 bytes of lists (its path
 * in `stores`, a read row with two 64-digit digests, its locations), so 16 MiB holds about 23,000 stores, far
 * above any dataset NEMAR serves (700 stores wrote about 495 KB), while one parse of it stays a small share of a
 * Worker's 128 MB of memory. A file above it is `stores_file_unreadable`, never read in part.
 */
export const INPUT_STORES_READ_MAX_BYTES = 16 * 1024 * 1024;

/** The lists the per-store file carries, by name; nothing else of it is read. */
export const INPUT_STORES_FILE_LISTS = [
  "stores",
  "stores_content",
  "stores_unread",
  "stores_unread_rows",
] as const;

/**
 * The per-store lists of a version 3 record as the backend read them, or why they could not be used:
 * `stores_file_mismatch` (the record names no `stores_file` of the shape `{sha256, bytes}`, or the file's size or
 * SHA-256 differs from what it names) and `stores_file_unreadable` (the file is absent, larger than
 * {@link INPUT_STORES_READ_MAX_BYTES}, not JSON, or not one object). The size and digest are checked before any
 * of its content is used.
 */
export type InputStoresRead =
  | { kind: "ok"; lists: Record<string, unknown> }
  | { kind: "refused"; word: "stores_file_unreadable" | "stores_file_mismatch" };

/**
 * Whether a Zarr record's input block states a scheme: a record that does is version 3 (or refused), one that
 * does not is version 2. The KEY decides, so `"input_digest_scheme": null` is a stated scheme.
 */
export function statesDigestScheme(block: Record<string, unknown> | null): boolean {
  return block !== null && Object.hasOwn(block, "input_digest_scheme");
}

/**
 * A version 3 input block as the coverage and the digest read it: the record's scalars, and the four lists from
 * the per-store file only (any list the record itself still carries is ignored).
 */
export function inputBlockWithStores(
  block: Record<string, unknown>,
  lists: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...block };
  for (const name of INPUT_STORES_FILE_LISTS) {
    merged[name] = Object.hasOwn(lists, name) ? lists[name] : undefined;
  }
  return merged;
}

/**
 * Where a finished run of the recipe writes its dataset `dataQuality` summary, relative to the job's
 * outputs directory: beside its dataset record, at most 65,536 bytes (ADR 0137 decision 8, nemar-process
 * `common/dataquality.py`). Not a required output: a run of a recipe that predates it has none.
 */
export function recipeQualityDocumentPath(recipe: Pick<ComputeRecipe, "name">): string {
  return `${RECIPE_PRODUCT_OUTPUT_PREFIX}desc-${recipeLabel(recipe)}_dataquality.json`;
}

/**
 * The quality plugins a recipe version runs: the steps of its `quality` checkpoint that are plugins
 * ({@link RECIPE_PLUGIN_STEPS}), in order. A plugin's metrics are named `<plugin>:<name>`, so these are the
 * only prefixes a run's metrics may carry; a recipe without plugins reports bare names only.
 */
export function recipeQualityPlugins(recipe: Pick<ComputeRecipe, "checkpoints">): string[] {
  const plugins: readonly string[] = RECIPE_PLUGIN_STEPS;
  const quality = recipe.checkpoints.find((c) => c.checkpoint === "quality");
  return (quality?.steps ?? []).filter((s) => plugins.includes(s));
}

/** The one word a placeholder recipe is refused with, on every path (ADR 0118 amendment of 2026-11-05, item 3). */
export const RECIPE_PLACEHOLDER_REFUSAL = "recipe_placeholder";

/**
 * Whether a recipe is refused as a placeholder, and with which word: the one decision the admin run route, the
 * dispatch, the dry run and the queue each ask, after where the recipe may run and before anything is read. A
 * recipe is a placeholder only when its entry says `placeholder: true`; a missing flag or `false` runs.
 */
export function placeholderRefusal(
  recipe: Pick<ComputeRecipe, "placeholder">,
): typeof RECIPE_PLACEHOLDER_REFUSAL | null {
  return recipe.placeholder === true ? RECIPE_PLACEHOLDER_REFUSAL : null;
}

/**
 * The recipes whose run of the archive (`bids`) input can be handed the serving copy's index
 * (`--serving-index`, nemar-process P7) to declare the views of the serving copy: their derivative key on
 * that input names the index (ADR 0140, owner ruling of 2026-11-25, nemar-cli #2341).
 */
export const RECIPES_KEYING_SERVING_INDEX: readonly string[] = Object.freeze(["nemar-ica"]);

/** The flag a run of the archive is handed the serving index with (nemar-process `nemar_ica/options.py`). */
export const RECIPE_SERVING_INDEX_FLAG = "--serving-index";

/**
 * The flag a recipe that starts from the stored `nemar-floor` product is handed that product's decisions file
 * with (ADR 0148; nemar-process `nemar_ica`, card P2 of nemarOrg/nemar-process#137): followed by the file's
 * container path, `/data/derived/nemar-floor/desc-nemarfloor_decisions.json`. Declared ahead of its use:
 * nothing hands it yet.
 */
export const RECIPE_FLOOR_DECISIONS_FLAG = "--floor-decisions";

/** Whether a recipe's derivative key on this input carries `serving_index` (a version 2 key, ADR 0140). */
export function recipeKeysServingIndex(
  recipe: Pick<ComputeRecipe, "name">,
  input: RecipeInput,
): boolean {
  return input === "bids" && RECIPES_KEYING_SERVING_INDEX.includes(recipe.name);
}

/**
 * The command a recipe job runs; the arguments follow it. A BIDS run, the recipe's default input, is
 * `nemar-recipe run <name>`, byte for byte what it was before a recipe had two inputs; any other input adds
 * `--input <input>` after the name (`nemar-recipe run nemar-floor --input zarr`). The input is in the command
 * and not in the arguments on purpose: see the header.
 */
export function recipeCommand(
  recipe: Pick<ComputeRecipe, "name">,
  input: RecipeInput = "bids",
): string[] {
  return [
    "nemar-recipe",
    "run",
    recipe.name,
    ...(input === "bids" ? [] : [RECIPE_INPUT_FLAG, input]),
  ];
}

/**
 * The arguments of a recipe job over the whole of one dataset version: where the dataset is, where the
 * product goes, the identity the recipe must not guess, and the image digest. A whole-dataset run
 * names no `--recording`, so it selects every recording the recipe discovers.
 */
export function recipeArguments(input: {
  datasetId: string;
  /** The data-plane tag of the version (`v1.0.2` or `latest`). */
  tag: string;
  /** The image digest, `sha256:<64 hex>`. */
  imageDigest: string;
}): string[] {
  return [
    "--dataset-dir",
    `${RECIPE_DATASET_ROOT}/${input.datasetId}`,
    "--out",
    RECIPE_PRODUCT_DIR,
    "--dataset-id",
    input.datasetId,
    "--dataset-version",
    input.tag,
    RECIPE_IMAGE_DIGEST_FLAG,
    input.imageDigest,
  ];
}

/** The flag of the command that names the input a recipe reads (`bids`, the default, passes none). */
export const RECIPE_INPUT_FLAG = "--input";

/** The origin a Zarr-input recipe reads, and the one network origin it may open (plan D12). */
export const RECIPE_ZARR_BASE = "https://zarr.nemar.org";

/**
 * A bare, lower-case host name: letters, digits, dots and hyphens, starting and ending with a letter or a
 * digit. No scheme, port, path, query, user, space or upper-case letter, so `https://` plus a value that
 * matches is an origin and nothing else.
 */
export const RECIPE_ZARR_HOSTNAME_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

/**
 * The origin a Zarr-input recipe job is told to read (portable compute, plan S1 and D12). Production, and any
 * configured host that is not a bare lower-case host name (or none at all), is {@link RECIPE_ZARR_BASE};
 * outside production it is the environment's OWN serving host, `https://` plus the Worker's `ZARR_HOSTNAME`,
 * so a staging fixture is read from the staging copy. The host comes from the Worker's configuration only,
 * never from a request, a dataset row or an index. `nonProduction` is the Worker's own decision
 * (`isNonProductionEnv`: only `development`, `staging` and `test`; anything else, unset included, is
 * production): this file is import-free, so the decision is handed in, never re-derived here.
 */
export function recipeZarrBase(input: {
  nonProduction: boolean;
  zarrHostname?: string | null;
}): string {
  const host = input.zarrHostname;
  if (!input.nonProduction || typeof host !== "string" || !RECIPE_ZARR_HOSTNAME_RE.test(host)) {
    return RECIPE_ZARR_BASE;
  }
  return `https://${host}`;
}

/** Is this an origin {@link recipeZarrBase} can give: the production origin, or `https://` and a bare host name. */
export const isRecipeZarrBase = (value: unknown): value is string =>
  value === RECIPE_ZARR_BASE ||
  (typeof value === "string" &&
    value.startsWith("https://") &&
    RECIPE_ZARR_HOSTNAME_RE.test(value.slice("https://".length)));

/** The flag that carries the commit of the dataset repository the Zarr serving copy was built from. */
export const RECIPE_SOURCE_COMMIT_FLAG = "--source-commit";
/** The flag that carries the commit of the version's tag. */
export const RECIPE_TAG_COMMIT_FLAG = "--tag-commit";
/** The flag that carries how the two commits are equivalent: `exact` or `metadata_only`. */
export const RECIPE_COMMIT_EQUIVALENCE_FLAG = "--commit-equivalence";
/** The repeatable flag that carries one path changed between the tag commit and the source commit. */
export const RECIPE_COMMIT_DELTA_PATH_FLAG = "--commit-delta-path";

const SOURCE_COMMIT_RE = /^[0-9a-f]{40}$/;

/** Is this a full commit id: 40 lowercase hex digits. */
export const isSourceCommit = (value: unknown): value is string =>
  typeof value === "string" && SOURCE_COMMIT_RE.test(value);

/**
 * What the Worker attests of the commit a Zarr serving copy was built from (`checkZarrSource` decides it):
 * `exact` (the source commit is the tag commit, no path) or `metadata_only` (they differ, and every path
 * between them is named and admitted by `isNemarOwnedMetadataPath`). The recipe mirrors that path rule in
 * nemar-process's `zarr_input.delta_path` and exits 2 on a contradiction, so a vector that disagrees with itself
 * is a programming error here.
 */
export interface ZarrCommitAttestation {
  /** The commit the serving index was built from: 40 lowercase hex digits. */
  sourceCommit: string;
  /** The commit of the version's tag: 40 lowercase hex digits. */
  tagCommit: string;
  equivalence: "exact" | "metadata_only";
  /** The changed paths in the compare's order; empty for `exact`, at least one for `metadata_only`. */
  deltaPaths: readonly string[];
}

/**
 * The arguments of a Zarr-input recipe job over one dataset version: no dataset directory (nothing is
 * staged), the product directory, the identity the recipe must not guess, the commit attestation (the source
 * commit, the tag commit, the equivalence and one `--commit-delta-path` per changed path), the image digest,
 * and the one origin the recipe may read (`zarrBase`, from {@link recipeZarrBase}: the environment's own host,
 * never a constant here). The order is part of the contract (the job's `spec.json` records
 * it). A commit that is not 40 lowercase hex digits, an attestation that contradicts itself, or an origin
 * that is not one `recipeZarrBase` can give is a programming error, never passed on.
 */
export function recipeZarrArguments(input: {
  datasetId: string;
  /** The data-plane tag of the version (`v1.0.2` or `latest`). */
  tag: string;
  attestation: ZarrCommitAttestation;
  /** The image digest, `sha256:<64 hex>`. */
  imageDigest: string;
  /** The origin the recipe reads: {@link recipeZarrBase}'s answer. */
  zarrBase: string;
}): string[] {
  const { sourceCommit, tagCommit, equivalence, deltaPaths } = input.attestation;
  if (!isRecipeZarrBase(input.zarrBase)) {
    throw new RangeError("the Zarr base is the production origin or https:// and a bare host name");
  }
  if (!isSourceCommit(sourceCommit) || !isSourceCommit(tagCommit)) {
    throw new RangeError("a source commit and a tag commit are 40 lowercase hex digits");
  }
  if (equivalence === "exact" && (tagCommit !== sourceCommit || deltaPaths.length > 0)) {
    throw new RangeError("an exact attestation has one commit and no delta path");
  }
  if (equivalence === "metadata_only" && (tagCommit === sourceCommit || deltaPaths.length === 0)) {
    throw new RangeError("a metadata_only attestation has two commits and names the changed paths");
  }
  if (equivalence !== "exact" && equivalence !== "metadata_only") {
    throw new RangeError("the commit equivalence is exact or metadata_only");
  }
  return [
    "--out",
    RECIPE_PRODUCT_DIR,
    "--dataset-id",
    input.datasetId,
    "--dataset-version",
    input.tag,
    RECIPE_SOURCE_COMMIT_FLAG,
    sourceCommit,
    RECIPE_TAG_COMMIT_FLAG,
    tagCommit,
    RECIPE_COMMIT_EQUIVALENCE_FLAG,
    equivalence,
    ...deltaPaths.flatMap((path) => [RECIPE_COMMIT_DELTA_PATH_FLAG, path]),
    RECIPE_IMAGE_DIGEST_FLAG,
    input.imageDigest,
    "--zarr-base",
    input.zarrBase,
  ];
}

/**
 * The arguments a run of the archive adds when the Worker staged the serving index for it (ADR 0141): the
 * index's path inside the container (the launch contract's `SERVING_INDEX_CONTAINER_PATH`, handed in because
 * this file imports nothing) and the commit the index was built from, which is the tag's (`--source-commit`).
 * They follow {@link recipeArguments}, which already names `--dataset-id`. A path that is not absolute or a
 * commit that is not 40 lowercase hex digits is a programming error, never passed on.
 */
export function recipeServingIndexArguments(input: {
  path: string;
  sourceCommit: string;
}): string[] {
  if (typeof input.path !== "string" || !input.path.startsWith("/")) {
    throw new RangeError("the serving index path is absolute");
  }
  return [
    RECIPE_SERVING_INDEX_FLAG,
    input.path,
    ...recipeSourceCommitArguments(input.sourceCommit),
  ];
}

/**
 * The argument every Worker-dispatched run of the archive is handed when no serving index was staged for it
 * (ADR 0143): `--source-commit` and the commit of the version's tag, which the recipe records as
 * `extensions.nemar.dataset.source_commit`, the `git:` input digest a BIDS derivative is keyed by (ADR 0123
 * decision 3). It follows {@link recipeArguments}, as {@link recipeServingIndexArguments} does, which ends with
 * the same two values. A commit that is not 40 lowercase hex digits is a programming error, never passed on.
 */
export function recipeSourceCommitArguments(sourceCommit: string): string[] {
  if (!isSourceCommit(sourceCommit)) {
    throw new RangeError("a source commit is 40 lowercase hex digits");
  }
  return [RECIPE_SOURCE_COMMIT_FLAG, sourceCommit];
}

/**
 * The flag that attests the commit a staged serving index was built from, when it is ahead of the version's tag
 * by NEMAR-owned metadata only (ADR 0144; nemar-process `nemar_ica/options.py`, nemarOrg/nemar-process#108).
 */
export const RECIPE_SERVING_INDEX_COMMIT_FLAG = "--serving-index-commit";
/** The repeatable flag that names one path changed between the tag's commit and the index's (nemar-process#108). */
export const RECIPE_SERVING_INDEX_DELTA_PATH_FLAG = "--serving-index-delta-path";

/**
 * The most changed paths a run handed an index ahead of its tag can carry. The recipe takes 32; a job's argument
 * vector is at most 64 strings (`JobSpecSchema`), of which a run of the archive with an attested index uses 16
 * (the archive's 10, `--serving-index` and its path, `--source-commit` and the tag's commit,
 * `--serving-index-commit` and the index's), so 24 is what fits. The Worker refuses a larger delta
 * (`index_delta_unlisted`) rather than pass part of it. The count is the only bound applied at admission: a
 * non-ASCII path costs six bytes a UTF-16 unit in the launch specification, so 24 long non-ASCII paths can exceed
 * `LAUNCH_VARIABLE_BYTES_MAX`, and then the specification does not build and the dispatch answers `invalid_spec`
 * before the claim, with nothing written.
 */
export const RECIPE_SERVING_INDEX_MAX_DELTA_PATHS = 24;

/**
 * The arguments that attest an index built ahead of the version's tag (ADR 0144): `--serving-index-commit` and the
 * index's commit, then one `--serving-index-delta-path` per changed path, a renamed file's old name included. They
 * follow {@link recipeServingIndexArguments}, which hands the tag's commit as `--source-commit`. A commit that is not
 * 40 lowercase hex digits or is the tag's, a path that is empty or given twice, or more paths than
 * {@link RECIPE_SERVING_INDEX_MAX_DELTA_PATHS} is a programming error, never passed on: the Worker decides the paths
 * and their rule (`isNemarOwnedMetadataPath`), and the recipe checks them again.
 */
export function recipeServingIndexAttestationArguments(input: {
  tagCommit: string;
  indexCommit: string;
  deltaPaths: readonly string[];
}): string[] {
  if (!isSourceCommit(input.tagCommit) || !isSourceCommit(input.indexCommit)) {
    throw new RangeError("a commit is 40 lowercase hex digits");
  }
  if (input.indexCommit === input.tagCommit) {
    throw new RangeError("an index of the tag's own commit needs no attestation");
  }
  if (input.deltaPaths.length > RECIPE_SERVING_INDEX_MAX_DELTA_PATHS) {
    throw new RangeError("more changed paths than a job can carry");
  }
  if (
    input.deltaPaths.some((path) => typeof path !== "string" || path === "") ||
    new Set(input.deltaPaths).size !== input.deltaPaths.length
  ) {
    throw new RangeError("a changed path is a non-empty string, given once");
  }
  return [
    RECIPE_SERVING_INDEX_COMMIT_FLAG,
    input.indexCommit,
    ...input.deltaPaths.flatMap((path) => [RECIPE_SERVING_INDEX_DELTA_PATH_FLAG, path]),
  ];
}

/**
 * The image digest a recipe job's arguments pass, or null when there is not exactly one well-formed
 * value for the flag (none, two, or a value that is not `sha256:` and 64 lowercase hex digits). Exactly
 * one: a second flag would let the recipe and the Worker read different values.
 */
export function recipeImageDigestArg(args: readonly string[]): string | null {
  let found: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== RECIPE_IMAGE_DIGEST_FLAG) continue;
    const value = args[i + 1];
    if (found !== null || value === undefined || !IMAGE_DIGEST_VALUE_RE.test(value)) return null;
    found = value;
    i++;
  }
  return found;
}

// --- The recipe's own record ------------------------------------------------------------------------

/** The most characters of `<package>@<version>`: the stamp's engine column. */
const RECORD_ENGINE_MAX = 64;

const RECORD_WORD_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** What the Worker takes from the recipe's dataset record, and nothing more. */
export interface RecipeRecord {
  recipe: string;
  /** The recipe's version as it reports it. */
  version: string;
  /** `<package>@<version>` of the engine as it reports it. */
  engine: string;
  /** The recordings that succeeded. */
  succeeded: number;
  /**
   * What the record says it read: `extensions.nemar.input.kind`, or `bids` when the record states none (a BIDS
   * record has no input block). A plain word; compared with the stamp's `input` (a difference is a tuple mismatch).
   */
  inputKind: string;
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The identity a recipe's dataset record states, or null when the record does not state it in the shape
 * the recipe writes (`extensions.nemar.recipe`, `.engine` and `.counts`, and, when present, a plain word for
 * `extensions.nemar.input.kind`). Nothing else is read, and every word must be a short plain word, so a
 * record can put nothing else into a stamp. The record is written by the job, so this is the recipe's
 * statement of what it is and never an accounting figure. What the record says it read (the reader, the Zarr
 * engine, the input digest) is read by {@link stampInputFields}, which checks each value against its column.
 */
export function readRecipeRecord(value: unknown): RecipeRecord | null {
  const nemar = object(object(object(value)?.extensions)?.nemar);
  const recipe = object(nemar?.recipe);
  const engine = object(nemar?.engine);
  const counts = object(nemar?.counts);
  if (recipe === null || engine === null || counts === null) return null;
  // The input block is absent from a BIDS record. A block that is there is an object, and the kind it names
  // (absent means bids) is a plain word; anything else is not the shape the recipe writes.
  let inputKind = "bids";
  if (nemar?.input !== undefined) {
    const block = object(nemar.input);
    if (block === null) return null;
    const kind = block.kind;
    if (kind !== undefined) {
      if (typeof kind !== "string" || !RECORD_WORD_RE.test(kind)) return null;
      inputKind = kind;
    }
  }
  const { id, version } = recipe;
  const pkg = engine.package;
  const engineVersion = engine.version;
  const succeeded = counts.succeeded;
  if (
    typeof id !== "string" ||
    typeof version !== "string" ||
    typeof pkg !== "string" ||
    typeof engineVersion !== "string" ||
    !RECORD_WORD_RE.test(id) ||
    !RECORD_WORD_RE.test(version) ||
    !RECORD_WORD_RE.test(pkg) ||
    !RECORD_WORD_RE.test(engineVersion) ||
    typeof succeeded !== "number" ||
    !Number.isSafeInteger(succeeded) ||
    succeeded < 0
  ) {
    return null;
  }
  // The stamp's engine column holds 64 characters (migration 0117): a longer value could never be
  // written, so the record is not read rather than left to throw at the update.
  const engineText = `${pkg}@${engineVersion}`;
  if (engineText.length > RECORD_ENGINE_MAX) return null;
  return { recipe: id, version, engine: engineText, succeeded, inputKind };
}

// --- What a run read, for the stamp ----------------------------------------------------------------------

/**
 * The stamp columns a finished run's record fills besides the tuple (migration 0141), by the name its log
 * line and its refusals use.
 */
export const STAMP_INPUT_FIELDS = ["reader", "input_engine", "input_digest"] as const;

export type StampInputField = (typeof STAMP_INPUT_FIELDS)[number];

/**
 * A reader or a Zarr engine as the stamp stores it: 1 to 128 plain characters (letters, digits and
 * `. _ + @ -`), the rule of the columns `reader` and `input_engine`. `eegprep-lean@<version>+<commit>` fits.
 */
export const STAMP_WORD_RE = /^[0-9A-Za-z._+@-]{1,128}$/;

/** The input digest of a Zarr run: `sha256:` and 64 lowercase hexadecimal digits (card V1's digest). */
export const STAMP_ZARR_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** The input digest of a BIDS run: `git:` and the 40 lowercase hexadecimal digits of the source commit. */
export const STAMP_GIT_DIGEST_RE = /^git:[0-9a-f]{40}$/;

/**
 * Why a value the record states was not stored, a fixed word for the log: `bad_shape` (it is not in the shape of
 * its column), and, for a Zarr input digest that is well formed, the ways the record does not show that the
 * digest covers everything the run was given: `stores_unread` (a version 2 record's `stores_unread` is not an
 * empty list), `no_stores_content` (`stores_content` is not a non-empty list of rows with a path),
 * `stores_differ` (the paths of its rows, with a version 3 record's unread rows, are not exactly
 * `input.stores`), and for a record that states a scheme (ADR 0123, amendment 2026-12-04)
 * `digest_scheme_unknown` (the scheme is not {@link INPUT_DIGEST_SCHEME_V3}), `unread_rows_differ`
 * (`stores_unread_rows` is not a list of rows with a path, or its paths are not exactly `stores_unread`), and
 * the per-store file's `stores_file_unreadable` and `stores_file_mismatch` ({@link InputStoresRead}).
 */
export const STAMP_REFUSAL_REASONS = [
  "bad_shape",
  "stores_unread",
  "no_stores_content",
  "stores_differ",
  "digest_scheme_unknown",
  "unread_rows_differ",
  "stores_file_unreadable",
  "stores_file_mismatch",
] as const;

export type StampRefusalReason = (typeof STAMP_REFUSAL_REASONS)[number];

/** What a record says it read, each value as the stamp may store it, or null. */
export interface StampInputFields {
  reader: string | null;
  input_engine: string | null;
  input_digest: string | null;
  /** The fields the record states but the stamp does not take: left null, never stored, and logged by name and reason. */
  refused: StampInputField[];
  /** The reason word of each refused field. */
  reasons: Partial<Record<StampInputField, StampRefusalReason>>;
  /** The fields a Zarr record does not state at all (an image from before they existed): null, and logged. */
  absent: StampInputField[];
}

/**
 * The `input_digest_scheme` a Zarr record states when its `input_digest` is version 3 (ADR 0123, amendment
 * 2026-12-04): `INPUT_DIGEST_V3_FORMAT` of `./contract/derivatives.ts`, written again here because this file
 * imports nothing (a test holds the two equal). A record that states no scheme is version 2.
 */
export const INPUT_DIGEST_SCHEME_V3 = "nemar.input-digest.v3";

/** The words {@link zarrInputV3Refusal} answers, each in both the stamp's and the store's fixed lists. */
export type ZarrInputV3Refusal =
  | "digest_scheme_unknown"
  | "stores_file_unreadable"
  | "stores_file_mismatch"
  | "no_stores_content"
  | "unread_rows_differ"
  | "stores_differ";

/** The `path` of each entry when every entry is an object with a text path, or null. */
function rowPaths(rows: unknown): string[] | null {
  if (!Array.isArray(rows)) return null;
  const paths: string[] = [];
  for (const row of rows) {
    const path = object(row)?.path;
    if (typeof path !== "string") return null;
    paths.push(path);
  }
  return paths;
}

/** Whether two lists of paths hold the same paths, each as often, in any order. */
function samePaths(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((p, i) => p === y[i]);
}

/**
 * The coverage of a Zarr record that states an `input_digest_scheme` (ADR 0123, amendment 2026-12-04), or null
 * when it holds. The scheme is {@link INPUT_DIGEST_SCHEME_V3} (`digest_scheme_unknown` otherwise);
 * `stores_content` is a non-empty list of rows with a text path (`no_stores_content`: a run with no read store
 * has nothing to key); `stores_unread_rows` is a list of rows with a text path and their paths are exactly
 * `stores_unread`, a list of text (`unread_rows_differ`); and the read paths and the unread paths together are
 * exactly `input.stores`, each once, so no store is both (`stores_differ`). The order of either list is not
 * read: the digest sorts its rows. What this does NOT check is a row's other fields, its code, or that the
 * stated digest is `inputDigestV3` of the rows: the derivative store recomputes it (`keyStamp`), and a
 * transient code is its `transient_failure`. A record without a scheme is version 2, which this never reads.
 */
export function zarrInputV3Refusal(
  block: Record<string, unknown> | null,
): ZarrInputV3Refusal | null {
  if (block?.input_digest_scheme !== INPUT_DIGEST_SCHEME_V3) return "digest_scheme_unknown";
  const read = rowPaths(block.stores_content);
  if (read === null || read.length === 0) return "no_stores_content";
  const unread = rowPaths(block.stores_unread_rows);
  const listed = block.stores_unread;
  if (
    unread === null ||
    !Array.isArray(listed) ||
    listed.some((p) => typeof p !== "string") ||
    !samePaths(listed as string[], unread)
  ) {
    return "unread_rows_differ";
  }
  const stores = block.stores;
  if (!Array.isArray(stores) || stores.some((p) => typeof p !== "string")) return "stores_differ";
  const covered = [...read, ...unread];
  if (!samePaths(stores as string[], covered) || new Set(covered).size !== covered.length) {
    return "stores_differ";
  }
  return null;
}

/**
 * Whether a Zarr dataset record shows that its input digest covers every store the run was given, or the word
 * of what it does not show. A record that states `input_digest_scheme` is read by {@link zarrInputV3Refusal};
 * one that does not is version 2, and the rule below is version 2's, unchanged. The digest names only the stores whose content was read in full
 * (`stores_content`); it is the key of a derivative (plan D14), so it is stored only when nothing the run was
 * given is missing from it: `stores_unread` is an empty list (a run that left stores unread, or that does not
 * say, has a digest of less than its input), `stores_content` is a non-empty list, and the paths of its rows
 * are exactly the stores the run named (`input.stores`), each once.
 *
 * What this does NOT check is that the stated digest is the digest of those rows: that recomputation belongs
 * to the derivative store (card V1b), which holds the one shared definition of the input digest
 * (`nemar.store-content.v1`); this file does not carry a second copy of it.
 */
function zarrCoverageRefusal(
  block: Record<string, unknown> | null,
  storesFile: InputStoresRead | undefined,
): StampRefusalReason | null {
  if (block !== null && statesDigestScheme(block)) {
    if (block.input_digest_scheme !== INPUT_DIGEST_SCHEME_V3) return "digest_scheme_unknown";
    if (storesFile === undefined) return "stores_file_unreadable";
    if (storesFile.kind === "refused") return storesFile.word;
    return zarrInputV3Refusal(inputBlockWithStores(block, storesFile.lists));
  }
  const unread = block?.stores_unread;
  if (!Array.isArray(unread) || unread.length !== 0) return "stores_unread";
  const rows = block?.stores_content;
  if (!Array.isArray(rows) || rows.length === 0) return "no_stores_content";
  const paths: string[] = [];
  for (const row of rows) {
    const path = object(row)?.path;
    if (typeof path !== "string") return "no_stores_content";
    paths.push(path);
  }
  const stores = block?.stores;
  if (!Array.isArray(stores) || stores.some((p) => typeof p !== "string")) return "stores_differ";
  const wanted = [...(stores as string[])].sort();
  const got = [...paths].sort();
  if (wanted.length !== got.length || wanted.some((p, i) => p !== got[i])) return "stores_differ";
  // Each store once: two rows of one path are not a covering of a list of stores.
  if (new Set(got).size !== got.length) return "stores_differ";
  return null;
}

/**
 * What a succeeded stamp records of what the run READ, from the recipe's dataset record (plan D12 and D14):
 *  - `zarr`: the reader (`extensions.nemar.reader`, `eegprep-lean@<version>+<commit>`), the Zarr engine
 *    (`extensions.nemar.input.zarr_engine_version`) and the input digest (`extensions.nemar.input.input_digest`,
 *    `sha256:` and 64 hexadecimal digits), the digest only when the record shows it covers every store of the
 *    run ({@link zarrCoverageRefusal}); for a version 3 record the per-store lists are `stores`, the file the
 *    caller read at {@link recipeInputStoresPath} and checked against the record's `stores_file`;
 *  - `bids`: the input digest `git:` and `extensions.nemar.dataset.source_commit`, when that is a full commit
 *    (40 lowercase hexadecimal digits); no reader and no Zarr engine. The record states the commit the run was
 *    handed (`--source-commit`), and every Worker-dispatched BIDS run is handed the commit of its version's tag,
 *    or is not dispatched at all (ADR 0143). A record that states none (a job from before, or a recipe that did
 *    not write it) has a null digest, not logged as absent, and its derivative is never keyed (`no_input_digest`);
 *    the derivative store also checks a stated digest against the commit the specification handed.
 * A value that does not fit is left null and named in `refused` with its reason; a Zarr value the record does
 * not state is null and named in `absent`. Nothing the record says is stored as it came: the record is the
 * job's own statement and the columns hold fixed shapes only.
 */
export function stampInputFields(
  value: unknown,
  input: RecipeInput,
  stores?: InputStoresRead,
): StampInputFields {
  const nemar = object(object(object(value)?.extensions)?.nemar);
  const out: StampInputFields = {
    reader: null,
    input_engine: null,
    input_digest: null,
    refused: [],
    reasons: {},
    absent: [],
  };
  const refuse = (field: StampInputField, reason: StampRefusalReason): void => {
    out.refused.push(field);
    out.reasons[field] = reason;
  };
  /** A value the input must state: absent is named, a value that does not fit is refused. */
  const take = (
    field: StampInputField,
    stated: unknown,
    fits: (text: string) => boolean,
    set: (text: string) => string = (text) => text,
  ): void => {
    if (stated === undefined || stated === null) {
      out.absent.push(field);
    } else if (typeof stated === "string" && fits(stated)) {
      out[field] = set(stated);
    } else {
      refuse(field, "bad_shape");
    }
  };
  if (input === "zarr") {
    const block = object(nemar?.input);
    take("reader", nemar?.reader, (t) => STAMP_WORD_RE.test(t));
    take("input_engine", block?.zarr_engine_version, (t) => STAMP_WORD_RE.test(t));
    take("input_digest", block?.input_digest, (t) => STAMP_ZARR_DIGEST_RE.test(t));
    if (out.input_digest !== null) {
      const reason = zarrCoverageRefusal(block, stores);
      if (reason !== null) {
        out.input_digest = null;
        refuse("input_digest", reason);
      }
    }
  } else {
    // The digest of a BIDS input is the commit the files were read at; a run handed none states none (see above).
    const commit = object(nemar?.dataset)?.source_commit;
    if (commit !== undefined && commit !== null) {
      if (typeof commit === "string" && SOURCE_COMMIT_RE.test(commit)) {
        out.input_digest = `git:${commit}`;
      } else {
        refuse("input_digest", "bad_shape");
      }
    }
  }
  return out;
}

/**
 * Whether a recipe lists the executor: the one decision the route, the dispatch and the dry run take of where a
 * recipe may be dispatched, before the input is looked at ({@link recipeRunsInput}).
 */
export function recipeRunsOn(
  recipe: Pick<ComputeRecipe, "executors">,
  executor: RecipeExecutor,
): boolean {
  return recipe.executors.includes(executor);
}
