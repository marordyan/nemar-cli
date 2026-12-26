/**
 * The commands behind `nemar zarr download`, `nemar zarr unlock` and `--zarr` on
 * `nemar dataset download` / `nemar download` (ADR 0196 decision 4). Both spellings of the
 * download call {@link runZarrDownloadCommand}, so they cannot differ.
 *
 * The command decides what the engine (`run.ts`) must not: which arguments are valid, where the
 * data root is, what the user is asked, and what each outcome means for the exit code. The
 * terminal is `io.input` (`isTTY` decides whether anything may be asked, as in the rest of the
 * CLI); `io.freeBytes` and `io.zarrBase` are the same injection points the engine has.
 *
 * Size and space, from the engine's {@link SizeReport} (plan 3.2):
 *  - the bound alone settles a run under 50 GB that fits: no report, no question;
 *  - otherwise the report is printed; an estimate plus 10% that does not fit is REFUSED, and
 *    `--yes` does not override it; a maximum that does not fit while the estimate does only
 *    warns; an estimate above 50 GB asks (no terminal: `--yes` or refused).
 */

import { basename, dirname, parse, resolve } from "node:path";
import { ZarrManifestVersionError } from "../../../shared/contract/zarr-download.js";
import { DATASET_ID_RE } from "../../../shared/contract/zarr-index.js";
import {
  ZarrLinkError,
  bidsPathPrefix,
  looksLikeLink,
  parseZarrLinks,
} from "../../../shared/contract/zarr-links.js";
import { getConfigPath, getZarrDataRoot, setZarrDataRoot } from "../config.js";
import { LineReader } from "../prompt-lines.js";
import { plain } from "../terminal-text.js";
import {
  DataRootError,
  NEMAR_ZARR_DATA_ROOT_ENV,
  type ResolvedDataRoot,
  normalizeDataRoot,
  resolveDataRoot,
} from "../zarr-data-root.js";
import { CONFIG_HINT } from "../zarr-engine/engine-config.js";
import { EngineConfigError } from "../zarr-engine/http.js";
import type { DownloadFetcher } from "./fetch-object.js";
import { ZarrLockError, breakLock, inspectLock } from "./lock.js";
import { ZarrSelectionError } from "./plan.js";
import {
  type PrunePlan,
  type RetryTuning,
  ZarrDownloadError,
  type ZarrDownloadReport,
  runZarrDownload,
} from "./run.js";
import {
  CONFIRM_FETCH_BYTES,
  SPACE_MARGIN,
  boundSettles,
  formatBytes,
  formatSizeReport,
} from "./size.js";
import type { SizeReport } from "./size.js";

/** What the user typed. Option names are Commander's, so both commands pass them as they are. */
export interface ZarrDownloadCommandOptions {
  dataRoot?: string;
  output?: string;
  /** Commander's string value of `-j`. */
  jobs?: string;
  /** `false` for `--no-data`. */
  data?: boolean;
  requireComplete?: boolean;
  /** `false` for `--no-verify`. */
  verify?: boolean;
  level0Only?: boolean;
  subjects?: string;
  sessions?: string;
  tasks?: string;
  runs?: string;
  datatypes?: string;
  yes?: boolean;
  json?: boolean;
  // Options of the BIDS download that `--zarr` refuses (they exist on `dataset download`).
  include?: string;
  exclude?: string;
  stimuli?: boolean;
  http?: boolean;
  skipPortCheck?: boolean;
  derivatives?: boolean;
  /** Continue the version in progress (refused when the dataset was re-converted since). */
  resume?: boolean;
  /** Move to the current version, reusing unchanged stores of the newest older one. */
  update?: boolean;
  /** With `--update`: delete older versions the new one covers, after confirmation. */
  prune?: boolean;
  /** Re-hash every file on disk against its record. */
  verifyLocal?: boolean;
  /** HEAD every file and compare its ETag with the record. */
  verifyRemote?: boolean;
}

/** The terminal, the environment and the seams a test needs. Every field has a real default. */
export interface CommandIo {
  /** Where answers are read from; `isTTY` decides whether a question may be asked at all. */
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  /** Where prompts are written; default standard error. */
  output?: NodeJS.WritableStream & { isTTY?: boolean };
  env?: Record<string, string | undefined>;
  /** Standard output and standard error lines; default `console.log` and `console.error`. */
  log?: (line: string) => void;
  error?: (line: string) => void;
  freeBytes?: () => number | null | Promise<number | null>;
  zarrBase?: string;
  fetch?: DownloadFetcher;
  retry?: RetryTuning;
  command?: string;
}

export interface CommandResult {
  /** The process exit code. */
  code: 0 | 1;
  /** True when exit 1 is the command's own answer (a refusal or a failed run), not a crash. */
  answered: boolean;
  report?: ZarrDownloadReport;
}

const FILTER_NAMES = ["subjects", "sessions", "tasks", "runs", "datatypes"] as const;

class Refusal extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "Refusal";
  }
}

// ---------------------------------------------------------------------------
// Terminal
// ---------------------------------------------------------------------------

class Terminal {
  private reader: LineReader | null = null;
  constructor(
    private readonly input: NodeJS.ReadableStream & { isTTY?: boolean },
    private readonly output: NodeJS.WritableStream & { isTTY?: boolean },
  ) {}

  /** A question may be asked only when both the answers and the prompt are on a terminal: the
   *  prompt goes to standard error, so a redirected one would be invisible, and with `--json`
   *  standard output must hold the report alone. */
  get isTTY(): boolean {
    return this.input.isTTY === true && this.output.isTTY === true;
  }

  /** Ask a yes/no question (default no). Only call it when {@link isTTY}. */
  async confirm(question: string): Promise<boolean> {
    this.reader ??= new LineReader(this.input, this.output);
    const answer = await this.reader.ask(`${question} [y/N] `);
    return answer !== null && /^\s*y(es)?\s*$/i.test(answer);
  }

  close(): void {
    this.reader?.close();
    this.reader = null;
  }
}

// ---------------------------------------------------------------------------
// Data root
// ---------------------------------------------------------------------------

interface RootChoice {
  path: string;
  /** The user agreed to save `path` as the data root; saved only after the run returns
   *  `complete`, `partial` or `declined`. */
  saveOnStart?: boolean;
  /** Set for `-o`: the dataset folder, directly inside `path`. */
  datasetDir?: string;
  source: ResolvedDataRoot["source"] | "output";
}

function savedRootPath(saved: string | undefined): string | null {
  if (saved === undefined || saved.trim() === "") return null;
  try {
    return normalizeDataRoot(saved);
  } catch {
    return null;
  }
}

/** The `-o` folder, absolute; a filesystem root (or anything with no name) is refused. */
function outputFolder(raw: string): string {
  const path = resolve(raw);
  if (path === parse(path).root || basename(path) === "") {
    throw new Refusal(
      `-o ${plain(raw)} is a filesystem root, not a folder for the dataset.`,
      "Give a folder to hold this one dataset, like -o ~/nemar-data/nm000104.",
    );
  }
  return path;
}

/** The root for a command that has no `-o`: flag, then variable, then config; none refuses. */
function resolveRoot(
  dataRoot: string | undefined,
  env: Record<string, string | undefined>,
): ResolvedDataRoot {
  const resolved = resolveDataRoot({
    flag: dataRoot,
    env: env[NEMAR_ZARR_DATA_ROOT_ENV],
    config: getZarrDataRoot(),
    configPath: getConfigPath(),
  });
  if (!resolved) {
    throw new Refusal(
      "No data root is set.",
      `Choose one with \`nemar zarr data-root <dir>\`, set ${NEMAR_ZARR_DATA_ROOT_ENV}, or pass --data-root <dir>.`,
    );
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

interface ParsedArgs {
  datasetId: string;
  prefixes: string[];
  links: string[];
}

function parseTargets(args: string[], options: ZarrDownloadCommandOptions): ParsedArgs {
  const [first, ...rest] = args;
  if (first === undefined) {
    throw new Refusal("Give a dataset id (like nm000104) or links to its Zarr copy.");
  }
  if (looksLikeLink(first)) {
    const notLinks = rest.filter((a) => !looksLikeLink(a));
    if (notLinks.length > 0) {
      throw new Refusal(
        `Give links only, or a dataset id followed by BIDS paths; "${notLinks[0]}" is not a link.`,
      );
    }
    try {
      const { datasetId, prefixes } = parseZarrLinks(args);
      return { datasetId, prefixes, links: args };
    } catch (err) {
      if (err instanceof ZarrLinkError) throw new Refusal(err.message);
      throw err;
    }
  }
  if (/^ds/.test(first)) {
    throw new Refusal(
      `${first} is an OpenNeuro dataset. The Zarr copy covers NEMAR datasets only.`,
      "Download it without --zarr, or use a NEMAR id (nm or on prefix).",
    );
  }
  if (!DATASET_ID_RE.test(first)) {
    throw new Refusal(`"${plain(first)}" is not a dataset id (like nm000104) or a link.`);
  }
  const linkArg = rest.find((a) => looksLikeLink(a));
  if (linkArg !== undefined) {
    throw new Refusal("Give links only, or a dataset id followed by BIDS paths, not both.");
  }
  try {
    return { datasetId: first, prefixes: rest.map(bidsPathPrefix), links: [] };
  } catch (err) {
    if (err instanceof ZarrLinkError) throw new Refusal(err.message);
    throw err;
  }
}

/** Refuse the combinations `--zarr` does not support. */
function checkOptions(options: ZarrDownloadCommandOptions, hasPrefixes: boolean): void {
  const bidsOnly: Array<[unknown, string]> = [
    [options.include, "--include"],
    [options.exclude, "--exclude"],
    [options.stimuli, "--stimuli"],
    [options.http, "--http"],
    [options.skipPortCheck, "--skip-port-check"],
  ];
  const used = bidsOnly.filter(([v]) => v !== undefined && v !== false).map(([, n]) => n);
  if (used.length > 0) {
    throw new Refusal(
      `${used.join(", ")} cannot be used with --zarr: the Zarr copy holds raw recordings of NEMAR datasets and is always fetched over HTTPS.`,
    );
  }
  if (options.derivatives) {
    throw new Refusal(
      "--derivatives with --zarr is not available yet: downloading NEMAR's derivatives is not built.",
    );
  }
  if (options.resume === true && options.update === true) {
    throw new Refusal("--resume and --update are mutually exclusive.");
  }
  if (options.prune === true && options.update !== true) {
    throw new Refusal("--prune requires --update.");
  }
  const filters = FILTER_NAMES.filter((n) => options[n] !== undefined);
  if (hasPrefixes && filters.length > 0) {
    throw new Refusal(
      `--${filters[0]} cannot be combined with links or BIDS paths: name the recordings one way or the other.`,
    );
  }
}

function parseJobs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Refusal(`-j/--jobs must be a whole number of 1 or more, got ${JSON.stringify(raw)}.`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Size decision
// ---------------------------------------------------------------------------

type Decision =
  | { kind: "pending" }
  | { kind: "proceed" }
  | { kind: "declined" }
  | { kind: "refused"; message: string; hint?: string };

function spaceRefusal(size: SizeReport, root: string): Decision | null {
  const available = size.availableBytes;
  const need = size.diskBytesEstimate;
  if (available === null || need === null || need * SPACE_MARGIN <= available) return null;
  return {
    kind: "refused",
    message: `This download needs about ${formatBytes(Math.round(need * SPACE_MARGIN))} (the estimate plus 10%) but only ${formatBytes(available)} is free where ${root} is. Nothing beyond metadata was downloaded.`,
    hint: "Use --level0-only, narrow it with --subjects or other filters, or choose another data root with --data-root. --yes does not override this check.",
  };
}

// ---------------------------------------------------------------------------
// The download command
// ---------------------------------------------------------------------------

export async function runZarrDownloadCommand(
  args: string[],
  options: ZarrDownloadCommandOptions,
  io: CommandIo = {},
): Promise<CommandResult> {
  const json = options.json === true;
  const log = io.log ?? ((line: string) => console.log(line));
  const error = io.error ?? ((line: string) => console.error(line));
  // Under --json standard output holds the report and nothing else.
  const say = json ? error : log;
  const env = io.env ?? process.env;
  const terminal = new Terminal(io.input ?? process.stdin, io.output ?? process.stderr);
  let pendingSave: string | null = null;
  try {
    const targets = parseTargets(args, options);
    checkOptions(options, targets.prefixes.length > 0);
    if (options.prune === true && options.yes !== true && !terminal.isTTY) {
      // Refused before anything is downloaded: the question comes after the new version is
      // complete, and with no terminal there will be nobody to ask.
      throw new Refusal(
        "--prune deletes older versions and needs confirmation, and there is no terminal to ask.",
        "Run it in a terminal, or pass --yes to confirm in advance.",
      );
    }
    const jobs = parseJobs(options.jobs);
    const root = await chooseRoot(options, targets.datasetId, env, terminal, say);
    if (root.saveOnStart) pendingSave = root.path;

    const decision: { value: Decision } = { value: { kind: "pending" } };
    const report = await runZarrDownload({
      datasetId: targets.datasetId,
      root: root.path,
      ...(root.datasetDir ? { datasetDir: root.datasetDir } : {}),
      selection: {
        filters: Object.fromEntries(FILTER_NAMES.map((n) => [n, options[n]])),
        ...(targets.prefixes.length > 0 ? { prefixes: targets.prefixes } : {}),
        ...(targets.links.length > 0 ? { links: targets.links } : {}),
      },
      level0Only: options.level0Only === true,
      metadataOnly: options.data === false,
      verify: options.verify !== false,
      mode: options.update === true ? "update" : options.resume === true ? "resume" : "run",
      verifyLocal: options.verifyLocal === true,
      verifyRemote: options.verifyRemote === true,
      prune: options.prune === true,
      confirmPrune: (plan) => confirmPrune(plan, options, terminal, say),
      ...(jobs !== undefined ? { jobs } : {}),
      ...(io.zarrBase !== undefined ? { zarrBase: io.zarrBase } : {}),
      ...(io.fetch ? { fetch: io.fetch } : {}),
      ...(io.retry ? { retry: io.retry } : {}),
      ...(io.freeBytes ? { freeBytes: io.freeBytes } : {}),
      command: io.command ?? `nemar ${process.argv.slice(2).join(" ")}`.slice(0, 500),
      beforeDownload: async (size) => {
        decision.value = await decide(size, root.datasetDir ?? root.path, options, terminal, say);
        return decision.value.kind === "proceed";
      },
    });

    const d = decision.value;
    if (d.kind === "refused") throw new Refusal(d.message, d.hint);
    // The run returned complete, partial or declined: the root was writable and the index was
    // found, so keep the answer given at the offer. A failed run saves nothing.
    if (pendingSave !== null) {
      if (report.outcome !== "failed") saveRoot(pendingSave, say);
      else say(`The data root was not saved: the download failed (${pendingSave}).`);
      pendingSave = null;
    }
    return finish(report, d.kind === "declined", options, { log, error, say, json });
  } catch (err) {
    if (pendingSave !== null) {
      say(`The data root was not saved: the download did not start (${pendingSave}).`);
    }
    return failure(err, { error, json });
  } finally {
    terminal.close();
  }
}

/** Save the data root the user agreed to; a failure to save is a warning, not an error. */
function saveRoot(path: string, say: (line: string) => void): void {
  try {
    setZarrDataRoot(path);
    say(`Saved the data root: ${path}`);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? "error";
    say(`Warning: could not save the data root: ${plain(code)}. The download used ${path}.`);
  }
}

/** The root to write into, with the one-time offer to save it and the warnings of decision 4. */
async function chooseRoot(
  options: ZarrDownloadCommandOptions,
  datasetId: string,
  env: Record<string, string | undefined>,
  terminal: Terminal,
  say: (line: string) => void,
): Promise<RootChoice> {
  if (options.output !== undefined) {
    if (options.dataRoot !== undefined) {
      throw new Refusal("Give -o or --data-root, not both.");
    }
    // -o names the dataset folder itself, as `nemar dataset download -o` does (ADR 0196 decision 4):
    // the copy goes to <path>/zarr/<version>/, and the data root that would find it is the parent.
    const path = outputFolder(options.output);
    const parent = dirname(path);
    say(
      `Warning: -o puts the copy in ${path}, laid out as a dataset folder (${path}/zarr/<version>/). \`nemar mcp serve\` and read_window only use copies inside the data root, so they will not see it unless the data root is set to ${parent}, provided the folder is named after the dataset id (${datasetId}).`,
    );
    if (basename(path) !== datasetId) {
      say(
        `Note: this folder is not named ${datasetId}; read_window and \`nemar mcp serve\` would only find the copy under a folder named ${datasetId}.`,
      );
    }
    const choice: RootChoice = { path: parent, datasetDir: path, source: "output" };
    if (options.yes === true) return choice;
    if (!terminal.isTTY) {
      throw new Refusal(
        "-o needs confirmation, and there is no terminal to ask.",
        "Run it in a terminal, pass --yes, or use --data-root instead.",
      );
    }
    if (!(await terminal.confirm(`Download into ${path}?`))) {
      throw new Refusal("Cancelled; nothing was downloaded.");
    }
    return choice;
  }

  const root = resolveRoot(options.dataRoot, env);
  const saved = getZarrDataRoot();
  const savedPath = savedRootPath(saved);
  if (root.source === "flag" && saved === undefined && terminal.isTTY && options.yes !== true) {
    // Only the answer is taken here; it is saved once the download has started (see
    // `saveRoot`), so a typo'd id or a root that cannot be written never gets saved.
    if (await terminal.confirm(`Save ${root.path} as your data root?`)) {
      return { path: root.path, source: root.source, saveOnStart: true };
    }
  } else if (root.source !== "config" && saved !== undefined && savedPath !== root.path) {
    say(
      `Warning: the saved data root is ${plain(saved)}; read_window and \`nemar mcp serve\` will keep reading that one, not ${root.path}.`,
    );
  }
  return { path: root.path, source: root.source };
}

/** The warning and the question before `--prune` deletes anything. */
async function confirmPrune(
  plan: PrunePlan,
  options: ZarrDownloadCommandOptions,
  terminal: Terminal,
  say: (line: string) => void,
): Promise<boolean> {
  say(`--prune will delete these older versions (${plan.newVersion} is complete and covers them):`);
  for (const v of plan.versions) {
    say(`  ${plain(v.version)}  frees about ${formatBytes(v.bytesFreed)}`);
  }
  say(
    `Frees about ${formatBytes(plan.totalBytesFreed)} in all. Files shared by hard link with the new version (or a version that stays) free nothing and are not counted.`,
  );
  say(
    "Warning: any process reading these folders, such as a training job, will fail when it next opens a file.",
  );
  if (options.yes === true) return true;
  if (!terminal.isTTY) return false;
  return terminal.confirm(`Delete ${plan.versions.length} older version(s)?`);
}

/** What to do about the size figures; prints the report when there is something to decide. */
async function decide(
  size: SizeReport,
  root: string,
  options: ZarrDownloadCommandOptions,
  terminal: Terminal,
  say: (line: string) => void,
): Promise<Decision> {
  if (boundSettles(size)) return { kind: "proceed" };
  for (const line of formatSizeReport(size)) say(line);

  const refused = spaceRefusal(size, root);
  if (refused) return refused;
  if (
    size.availableBytes !== null &&
    size.diskBytesMax !== null &&
    size.diskBytesMax > size.availableBytes
  ) {
    say(
      "Warning: if the data compresses worse than sampled, this run may fill the disk; it stops cleanly and can be resumed after freeing space.",
    );
  }

  const fetchBytes = size.fetchBytesEstimate ?? size.fetchBytesMax;
  if (fetchBytes === null || fetchBytes > CONFIRM_FETCH_BYTES) {
    if (options.yes === true) return { kind: "proceed" };
    const what = fetchBytes === null ? "an unknown amount" : `about ${formatBytes(fetchBytes)}`;
    if (!terminal.isTTY) {
      return {
        kind: "refused",
        message: `This download fetches ${what}, which needs confirmation, and there is no terminal to ask. Nothing beyond metadata was downloaded.`,
        hint: "Pass --yes to proceed, or narrow it with filters or --level0-only.",
      };
    }
    return (await terminal.confirm(`Download ${what}?`))
      ? { kind: "proceed" }
      : { kind: "declined" };
  }
  return { kind: "proceed" };
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

function finish(
  report: ZarrDownloadReport,
  declinedByUser: boolean,
  options: ZarrDownloadCommandOptions,
  out: {
    log: (line: string) => void;
    error: (line: string) => void;
    say: (line: string) => void;
    json: boolean;
  },
): CommandResult {
  const code: 0 | 1 =
    report.outcome === "failed" ||
    (report.outcome === "partial" && options.requireComplete === true)
      ? 1
      : 0;
  if (out.json) {
    out.log(JSON.stringify(report, null, 2));
  } else {
    for (const line of summaryLines(report, declinedByUser, options.requireComplete === true)) {
      out.log(line);
    }
  }
  return { code, answered: true, report };
}

function summaryLines(
  report: ZarrDownloadReport,
  declined: boolean,
  requireComplete: boolean,
): string[] {
  const lines: string[] = [];
  const stores = report.stores;
  const count = (s: string) => stores.filter((x) => x.state === s).length;
  const headline =
    report.outcome === "declined"
      ? "declined"
      : report.outcome === "partial" && requireComplete
        ? "partial (--require-complete: exit 1)"
        : report.outcome;
  lines.push(`Zarr download of ${report.datasetId}: ${headline}`);
  lines.push(`  Version     ${report.versionId}`);
  lines.push(`  Location    ${report.versionDir}`);
  if (report.outcome === "declined") {
    lines.push(
      declined
        ? "  Declined. Nothing beyond metadata was downloaded (index.json, zarr.json files and events.parquet are on disk)."
        : "  Nothing beyond metadata was downloaded.",
    );
  } else {
    lines.push(
      `  Recordings  ${count("complete")} complete of ${stores.length}${
        count("failed") + count("inconsistent") > 0
          ? ` (${count("failed")} failed, ${count("inconsistent")} inconsistent)`
          : ""
      }`,
    );
    lines.push(
      `  Fetched     ${report.filesFetched} data files, ${formatBytes(report.bytesFetched)}; ${report.metadataFilesFetched} metadata files, ${formatBytes(report.metadataBytesFetched)}`,
    );
    if (report.filesSkipped > 0) {
      lines.push(
        `  On disk     ${report.filesSkipped} files already present, ${formatBytes(report.bytesSkipped)}`,
      );
    }
  }
  lines.push(...versionLines(report));
  if (report.absentFillKeys > 0) {
    lines.push(
      `  Not written ${report.absentFillKeys} chunks the converter never wrote (read as zeros; identified by compatibility heuristics)`,
    );
  }
  if (report.missingRecordings.length > 0) {
    lines.push(
      `  Missing     ${report.missingRecordings.length} selected recordings are listed by the index as failed or pending`,
    );
  }
  if (report.notInThisRun > 0) {
    lines.push(
      `  Not in run  ${report.notInThisRun} recordings of the recorded selection were not part of this run; run \`--update\` without filters to bring them to ${plain(report.versionId)}`,
    );
  }
  if (report.workNarrower && report.status === "in_progress") {
    lines.push(
      `  Level       this run worked at a narrower level (--level0-only or --no-data) than the recorded selection, so ${plain(report.versionId)} stays in progress; run \`--update\` without a level flag to complete it`,
    );
  }
  for (const e of report.errors.slice(0, 5)) lines.push(`  Error: ${plain(e)}`);
  if (report.errors.length > 5) lines.push(`  ... and ${report.errors.length - 5} more errors`);
  for (const n of report.notes) lines.push(`  ${plain(n)}`);
  return lines;
}

/** The lines for reuse, verification and prune (the same numbers are in `--json`). */
function versionLines(report: ZarrDownloadReport): string[] {
  const lines: string[] = [];
  const r = report.reuse;
  if (report.previousVersion !== null && report.mode === "update") {
    lines.push(`  Updated from ${plain(report.previousVersion)}`);
  }
  if (r.fromVersion !== null && (r.storesChecked > 0 || r.filesLinked + r.filesCopied > 0)) {
    lines.push(
      `  Reused      ${r.storesReused} of ${r.storesChecked} stores checked against ${plain(r.fromVersion)}: ${r.filesLinked} files hard-linked (${formatBytes(r.bytesLinked)}), ${r.filesCopied} copied (${formatBytes(r.bytesCopied)})${
        r.storesRejected.length > 0 ? `; ${r.storesRejected.length} changed and fetched whole` : ""
      }`,
    );
    if (r.linkFailure !== null) {
      lines.push(
        `  Hard links failed (${plain(r.linkFailure)}); reused files were copied instead.`,
      );
    }
    if (r.copiesRejected > 0) {
      lines.push(
        `  ${r.copiesRejected} copies did not match their record and were fetched instead`,
      );
    }
  }
  if (r.extraSpaceNeeded !== null) {
    lines.push(
      `  Copies need about ${formatBytes(r.extraSpaceNeeded)} more space than is free; nothing was copied`,
    );
  }
  const v = report.verification;
  if (v.local.requested) {
    lines.push(
      `  Verified    ${v.local.filesChecked} files re-hashed against their records, ${v.local.filesBad} bad (repaired by fetching them again)`,
    );
  }
  if (v.remote.requested) {
    lines.push(
      `  Verified    ${v.remote.filesChecked} files compared with the server, ${v.remote.filesBad} changed${
        v.remote.filesUnchecked > 0 ? `, ${v.remote.filesUnchecked} could not be compared` : ""
      }`,
    );
  }
  if (report.supersededVersion !== null) {
    lines.push(
      `  ${plain(report.supersededVersion)} was incomplete and can no longer be finished; it is kept, marked as superseded by ${plain(report.versionId)}.`,
    );
  }
  for (const k of report.skippedSelections) {
    lines.push(
      `  Skipped     recorded selection ${plain(k.selection)}: ${plain(k.reason)} (it is no longer in the dataset)`,
    );
  }
  const p = report.prune;
  if (p?.requested) {
    for (const x of p.removed) {
      lines.push(`  Pruned      ${plain(x.version)} (freed about ${formatBytes(x.bytesFreed)})`);
    }
    for (const k of p.kept) lines.push(`  Kept        ${plain(k.version)}: ${plain(k.reason)}`);
    if (p.removed.length === 0 && p.kept.length === 0)
      lines.push("  Prune       no older versions");
  }
  if (report.retired.cleaned > 0) {
    lines.push(`  Removed ${report.retired.cleaned} folders an earlier prune had retired`);
  }
  return lines;
}

function failure(
  err: unknown,
  out: { error: (line: string) => void; json: boolean },
): CommandResult {
  const answered =
    err instanceof Refusal ||
    err instanceof DataRootError ||
    err instanceof ZarrDownloadError ||
    err instanceof ZarrSelectionError ||
    err instanceof ZarrLockError ||
    err instanceof ZarrManifestVersionError ||
    err instanceof EngineConfigError;
  if (!answered) {
    out.error(
      `Unexpected error: ${plain(err instanceof Error ? err.message : String(err))}\nRun again with --debug and attach the log to an issue.`,
    );
    return { code: 1, answered: false };
  }
  const message = plain((err as Error).message);
  out.error(`Error: ${message}`);
  if (err instanceof Refusal && err.hint) out.error(err.hint);
  if (err instanceof EngineConfigError) out.error(CONFIG_HINT);
  return { code: 1, answered: true };
}

// ---------------------------------------------------------------------------
// nemar zarr unlock
// ---------------------------------------------------------------------------

export interface ZarrUnlockOptions {
  dataRoot?: string;
  /** The `-o` folder of a download: the dataset folder itself, named instead of an id. */
  output?: string;
  yes?: boolean;
  json?: boolean;
}

/**
 * Break a download lock by hand: `unlock <id>` in the data root, or `unlock -o <folder>` for a
 * download made with `-o`. Prints the recorded owner and the warning, then needs confirmation in
 * a terminal, or `--yes` without one.
 */
export async function runZarrUnlockCommand(
  datasetId: string | undefined,
  options: ZarrUnlockOptions,
  io: CommandIo = {},
): Promise<CommandResult> {
  const json = options.json === true;
  const log = io.log ?? ((line: string) => console.log(line));
  const error = io.error ?? ((line: string) => console.error(line));
  const say = json ? error : log;
  const terminal = new Terminal(io.input ?? process.stdin, io.output ?? process.stderr);
  try {
    let root: string;
    let name: string;
    let where: string;
    let ident: Record<string, string>;
    if (options.output !== undefined) {
      if (options.dataRoot !== undefined) throw new Refusal("Give -o or --data-root, not both.");
      if (datasetId !== undefined) {
        throw new Refusal("Give a dataset id or -o <folder>, not both.");
      }
      const folder = outputFolder(options.output);
      root = dirname(folder);
      name = basename(folder);
      where = `the -o folder ${folder}`;
      ident = { folder };
    } else {
      if (datasetId === undefined) {
        throw new Refusal(
          "Give a dataset id (like nm000104), or -o <folder> for a download made with -o.",
        );
      }
      if (!DATASET_ID_RE.test(datasetId) || /^ds/.test(datasetId)) {
        throw new Refusal(`"${plain(datasetId)}" is not a NEMAR dataset id (like nm000104).`);
      }
      root = resolveRoot(options.dataRoot, io.env ?? process.env).path;
      name = datasetId;
      where = `${datasetId} in ${root}`;
      ident = { dataset_id: datasetId };
    }
    const found = inspectLock(root, name);
    if (!found.exists) {
      if (json) log(JSON.stringify({ ...ident, root, unlocked: false, existed: false }));
      else say(`No download lock is held for ${where}.`);
      return { code: 0, answered: true };
    }
    const o = found.owner;
    say(`Download lock for ${where}:`);
    if (o) {
      say(`  host        ${plain(o.host)}`);
      say(`  pid         ${o.pid}`);
      say(`  started     ${plain(o.start_time ?? "unknown")} (lock taken ${plain(o.started_utc)})`);
      say(`  command     ${plain(o.command)}`);
    } else {
      say("  The owner could not be read.");
    }
    say(
      "Warning: breaking the lock of a download that is still running can corrupt it. Only do this when that run is gone.",
    );
    if (options.yes !== true) {
      if (!terminal.isTTY) {
        throw new Refusal(
          "Breaking the lock needs confirmation, and there is no terminal to ask.",
          "Run it in a terminal, or pass --yes once you are sure the other run is gone.",
        );
      }
      if (!(await terminal.confirm("Break the lock?"))) {
        say("Cancelled; the lock is unchanged.");
        return { code: 0, answered: true };
      }
    }
    const broken = breakLock(root, name);
    if (json) {
      log(JSON.stringify({ ...ident, root, unlocked: broken.existed, existed: true }));
    } else {
      say(broken.existed ? "Lock broken." : "The lock was already gone.");
    }
    return { code: 0, answered: true };
  } catch (err) {
    return failure(err, { error, json });
  } finally {
    terminal.close();
  }
}
