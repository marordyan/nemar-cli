/**
 * `nemar zarr read`: read a window of one recording of a public dataset straight from its Zarr
 * store, through the local engine (ADR 0120).
 *
 * The command starts the engine (`nemar __zarr-engine`, see lib/zarr-engine/client.ts), opens the
 * recording and reads one window. The default output is a short summary and the first few
 * values; `--out` writes the whole window to a file as raw little-endian, channel-major values
 * (one row per channel), and `--json` prints the window's header, the representation and the
 * path instead of the summary. Values are never printed as text beyond the summary's preview.
 *
 * With a data root set, the window is read from the downloaded copy where it covers the recording
 * (ADR 0198 decision 7). This command resolves the root and hands it to the engine; where the
 * window came from is what the `window` reply says, printed as its `notes` (and `source` in
 * `--json`).
 *
 * Every failure is exit 1 with a sentence and a hint (`failMessage`): an engine error code is a
 * dataset or argument problem the user can act on, so it is an answer, not a crash; a dead or
 * silent engine keeps the "attach the log" hint.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import chalk from "chalk";
import { Command } from "commander";
import {
  type Opened,
  type ZarrRepresentation,
  isZarrRepresentation,
} from "../../shared/contract/zarr-engine-protocol.js";
import {
  CHANGED_COPY_RETRY,
  COPY_DECODE_ENDING,
  NOT_DOWNLOADED_OFFLINE_ENDING,
} from "../../shared/mcp/copy.js";
import { checkedDatasetId, failMessage } from "../lib/admin-command.js";
import { getConfigPath, getZarrDataRoot, setZarrDataRoot } from "../lib/config.js";
import { markReportedExit, unmarkReportedExit } from "../lib/debug-log.js";
import { writeJson } from "../lib/json-output.js";
import { plain } from "../lib/terminal-text.js";
import {
  DataRootError,
  NEMAR_ZARR_DATA_ROOT_ENV,
  type ResolvedDataRoot,
  ensureWritableDataRoot,
  normalizeDataRoot,
  resolveDataRoot,
  resolveReadableDataRoot,
} from "../lib/zarr-data-root.js";
import {
  type CommandResult,
  type ZarrDownloadCommandOptions,
  type ZarrUnlockOptions,
  runZarrDownloadCommand,
  runZarrUnlockCommand,
} from "../lib/zarr-download/command.js";
import {
  EngineClient,
  EngineClientError,
  type ReadWindowArgs,
  type WindowReply,
} from "../lib/zarr-engine/client.js";
import { CONFIG_HINT, resolveEngineConfig } from "../lib/zarr-engine/engine-config.js";
import { EngineConfigError } from "../lib/zarr-engine/http.js";
import { COPY_ROOT_ENV, COPY_ROOT_SOURCE_ENV } from "../lib/zarr-engine/local-copy.js";

export interface ZarrReadOptions {
  start?: string;
  duration?: string;
  channels?: string;
  units?: string;
  representation?: string;
  out?: string;
  json?: boolean;
  dataRoot?: string;
}

/** How many channels and how many values of each the summary previews. */
const PREVIEW_CHANNELS = 4;
const PREVIEW_VALUES = 6;

/** A sentence and a hint for each engine error code.
 *  `invalid_message`, `unsupported_version`, `unknown_handle` and `internal` have no entry on
 *  purpose: they mean a bug in this CLI or a version mismatch between it and its own engine,
 *  which changing the arguments cannot fix, so they take the generic hint that points at
 *  `--debug` (see `failEngine`). */
const ERROR_HINTS: Record<string, { hint: string; answered: boolean }> = {
  not_found: {
    hint: "Check the dataset id and the recording path (the BIDS path of the file, like sub-01/eeg/sub-01_task-x_eeg.edf). Only public datasets with a Zarr conversion can be read.",
    answered: true,
  },
  not_ready: {
    hint: "The dataset awaits re-conversion to the current Zarr format. Try again later.",
    answered: true,
  },
  out_of_range: {
    hint: "The window or a channel is outside the recording. Check --start, --duration and --channels against the recording's length and channel count.",
    answered: true,
  },
  too_large: {
    hint: "Shorten --duration or name fewer channels with --channels.",
    answered: true,
  },
  upstream_error: {
    hint: "The data host failed or sent something unexpected. Try again; if it persists, run again with --debug and attach the log to an issue.",
    answered: false,
  },
  decode_error: {
    hint: "The store's bytes could not be decoded. The engine dropped the cached copies it read, so try again; if it fails again, run `nemar engine cache clear`, then run again with --debug and attach the log to an issue.",
    answered: false,
  },
  timeout: {
    hint: "The engine did not answer in time. Check your network and try again.",
    answered: false,
  },
};

/** Parse a number option; null (after saying so) when it is not one. */
function numberOption(name: string, raw: string | undefined, json?: boolean): number | null {
  const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(n)) {
    failMessage(`${name} must be a number of seconds, got ${JSON.stringify(raw ?? "")}.`, {
      json,
      answered: true,
    });
    return null;
  }
  return n;
}

/** `0,1,5` as channel indices, or null after saying why. */
function parseChannels(raw: string, json?: boolean): number[] | null {
  const parts = raw.split(",").map((p) => p.trim());
  const channels = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  const bad = channels.some((c) => !Number.isSafeInteger(c));
  if (bad || new Set(channels).size !== channels.length) {
    failMessage(
      `--channels must be distinct channel numbers from 0, like 0,1,5; got ${JSON.stringify(raw)}.`,
      { json, answered: true },
    );
    return null;
  }
  return channels;
}

/** The first {@link PREVIEW_VALUES} values of the first {@link PREVIEW_CHANNELS} channels, and
 *  nothing else: only those bytes are decoded, so a window of millions of samples costs the
 *  summary no more than a short one. `rows[i]` belongs to `channels[i]`. */
export function previewRows(window: WindowReply): number[][] {
  const { channels, n_samples: n, dtype } = window.header;
  const view = new DataView(
    window.payload.buffer,
    window.payload.byteOffset,
    window.payload.length,
  );
  const size = dtype === "int16" ? 2 : 8;
  const rows: number[][] = [];
  for (let i = 0; i < Math.min(channels.length, PREVIEW_CHANNELS); i++) {
    const row: number[] = [];
    for (let j = 0; j < Math.min(n, PREVIEW_VALUES); j++) {
      const at = (i * n + j) * size;
      row.push(dtype === "int16" ? view.getInt16(at, true) : view.getFloat64(at, true));
    }
    rows.push(row);
  }
  return rows;
}

function formatValue(v: number, dtype: string): string {
  return dtype === "int16" ? String(v) : Number(v.toPrecision(6)).toString();
}

/** How to load the file `--out` wrote, for this window. */
function loadHint(path: string, window: WindowReply): string[] {
  const { channels, n_samples: n, dtype } = window.header;
  const np = dtype === "int16" ? "<i2" : "<f8";
  const matlab = dtype === "int16" ? "int16" : "float64";
  return [
    `  Python  x = numpy.fromfile(${JSON.stringify(path)}, "${np}").reshape(${channels.length}, ${n})`,
    `  MATLAB  f = fopen('${path.replace(/'/g, "''")}', 'r', 'l'); x = fread(f, [${n} ${channels.length}], '${matlab}=>${matlab}')'; fclose(f);`,
  ];
}

function describeRanges(window: WindowReply): string {
  const ranges = window.header.filled_ranges;
  if (ranges.length === 0) return "none";
  return ranges.map((r) => `[${r.start_sample}, ${r.end_sample})`).join(", ");
}

/** The summary: what was read and the first few values of up to four channels. */
function printSummary(
  opened: Opened,
  rep: ZarrRepresentation | undefined,
  args: { startS: number; durationS: number; units: "physical" | "digital" },
  window: WindowReply,
  out: string | null,
): void {
  const { channels, n_samples: n, dtype } = window.header;
  const line = (label: string, value: string) =>
    console.log(`  ${chalk.bold(label.padEnd(15))}${value}`);
  console.log(chalk.bold("\nZarr window\n"));
  line("Dataset", opened.dataset_id);
  line("Recording", plain(opened.recording));
  line(
    "Representation",
    `${plain(opened.representation)}${rep?.modality ? ` (${plain(rep.modality)})` : ""}`,
  );
  if (rep?.sampling_frequency) line("Sampling rate", `${rep.sampling_frequency} Hz`);
  line(
    "Channels",
    `${channels.length}${rep?.nchans ? ` of ${rep.nchans}` : ""} (${channels.slice(0, 12).join(", ")}${channels.length > 12 ? ", ..." : ""})`,
  );
  line(
    "Window",
    `${args.durationS} s from ${args.startS} s (${n} samples, starting at sample ${window.header.start_sample})`,
  );
  line("Values", `${channels.length * n} ${dtype} (${args.units}, little-endian, channel-major)`);
  line("Filled ranges", describeRanges(window));
  if (window.header.filled_ranges.length > 0) {
    // The payload inside a range is the fill value (0) converted like any other value (ADR 0120).
    const filledAs =
      args.units === "digital"
        ? "they read as 0."
        : "they read as each channel's offset, the physical value of a digital 0.";
    console.log(
      chalk.dim(`                 Filled ranges are samples the store does not hold; ${filledAs}`),
    );
  }
  if (window.header.notes?.length) {
    console.log("");
    for (const note of window.header.notes) console.log(`  ${plain(note)}`);
  }
  const rows = previewRows(window);
  console.log(chalk.bold("\nFirst values\n"));
  for (let i = 0; i < Math.min(rows.length, PREVIEW_CHANNELS); i++) {
    const vals = rows[i].map((v) => formatValue(v, dtype));
    console.log(
      `  ch ${String(channels[i]).padEnd(4)}${vals.join("  ")}${n > PREVIEW_VALUES ? "  ..." : ""}`,
    );
  }
  if (channels.length > PREVIEW_CHANNELS) {
    console.log(chalk.dim(`  (${channels.length - PREVIEW_CHANNELS} more channels not shown)`));
  }
  console.log("");
  if (out) {
    console.log(`Wrote ${window.payload.length} bytes to ${out}. To load it:`);
    for (const l of loadHint(out, window)) console.log(l);
  } else {
    console.log(chalk.dim("Add --out <file> to save the window as raw values."));
  }
  console.log("");
}

/** Write `bytes` to `path` through a temporary file and a rename, so a failed run never
 *  leaves a half-written file where a good one may have been. The temporary file has a random
 *  name and is created exclusively (`wx`, which does not follow a symbolic link at that name),
 *  so a link planted next to the output cannot redirect the write. */
export function writeFileAtomic(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomBytes(8).toString("hex")}`;
  try {
    writeFileSync(tmp, bytes, { mode: 0o644, flag: "wx" });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function failEngine(err: EngineClientError, datasetId: string, json?: boolean): void {
  // Offline refusals of the downloaded copy are answers with their own sentence: the hint of
  // their protocol code would send the user to the wrong place.
  const notDownloaded =
    err.code === "not_found" && err.message.endsWith(NOT_DOWNLOADED_OFFLINE_ENDING);
  if (notDownloaded || err.message === CHANGED_COPY_RETRY) {
    failMessage(plain(err.message), {
      json,
      answered: true,
      ...(notDownloaded
        ? { hint: `When the network is back, \`nemar zarr download ${datasetId}\` fetches it.` }
        : {}),
    });
    return;
  }
  // Bytes of the downloaded copy are repaired there, not in the engine's cache.
  const known =
    err.code === "decode_error" && err.message.endsWith(COPY_DECODE_ENDING)
      ? {
          hint: `The downloaded copy's bytes could not be decoded. Run \`nemar zarr download ${datasetId} --verify-local\` to repair the copy; if it fails again, run again with --debug and attach the log to an issue.`,
          answered: false,
        }
      : ERROR_HINTS[err.code];
  const stderrLine = err.stderr.split("\n").filter(Boolean).at(-1);
  const detail =
    (err.code === "exited" || err.code === "protocol") && stderrLine
      ? `${err.message}: ${stderrLine}`
      : err.message;
  failMessage(plain(detail), {
    json,
    answered: known?.answered ?? false,
    hint:
      known?.hint ??
      (err.code === "exited" || err.code === "protocol"
        ? "The local Zarr engine failed. Run `nemar engine status` to check it, or run again with --debug and attach the log to an issue."
        : "Run again with --debug and attach the log to an issue."),
  });
}

/** What a failure that is neither an engine answer nor a write error is reported as. */
export function failUnexpected(err: unknown, json?: boolean): void {
  failMessage(`Unexpected error: ${plain(err instanceof Error ? err.message : String(err))}`, {
    json,
    answered: false,
    hint: "Run again with --debug and attach the log to an issue.",
  });
}

export async function zarrReadAction(
  datasetArg: string,
  recording: string,
  options: ZarrReadOptions,
): Promise<void> {
  const json = options.json === true;
  const datasetId = checkedDatasetId(datasetArg, json);
  if (!datasetId) return;
  if (options.start === undefined || options.duration === undefined) {
    failMessage("Both --start <seconds> and --duration <seconds> are required.", {
      json,
      answered: true,
    });
    return;
  }
  const startS = numberOption("--start", options.start, json);
  const durationS = numberOption("--duration", options.duration, json);
  if (startS === null || durationS === null) return;
  if (startS < 0 || durationS <= 0) {
    failMessage("--start must be 0 or more and --duration more than 0.", { json, answered: true });
    return;
  }
  const units = options.units ?? "physical";
  if (units !== "physical" && units !== "digital") {
    failMessage(`--units must be physical or digital, got ${JSON.stringify(units)}.`, {
      json,
      answered: true,
    });
    return;
  }
  let channels: number[] | undefined;
  if (options.channels !== undefined) {
    const parsed = parseChannels(options.channels, json);
    if (!parsed) return;
    channels = parsed;
  }
  const out = options.out === undefined ? null : resolve(options.out);

  // A bad setting is a configuration error to fix, not an engine that crashed: check them all
  // before starting one (the engine checks the same ones, with the same messages).
  try {
    resolveEngineConfig();
  } catch (err) {
    if (err instanceof EngineConfigError) {
      failMessage(plain(err.message), { json, answered: true, hint: CONFIG_HINT });
    } else {
      // Anything else (an unreadable config file, say) is not the user's setting to fix.
      failUnexpected(err, json);
    }
    return;
  }
  // The same rules as `nemar mcp serve`: a root that is set but wrong stops here, so that it is
  // never read as "no copy".
  let dataRoot: ResolvedDataRoot | null;
  try {
    dataRoot = resolveReadableDataRoot({
      flag: options.dataRoot,
      env: process.env[NEMAR_ZARR_DATA_ROOT_ENV],
      config: getZarrDataRoot(),
    });
  } catch (err) {
    if (err instanceof DataRootError) {
      failMessage(plain(err.message), { json, answered: true });
    } else {
      failUnexpected(err, json);
    }
    return;
  }

  // Always both, so that nothing inherited can name a data root for the engine.
  const client = EngineClient.start({
    env: { [COPY_ROOT_ENV]: dataRoot?.path, [COPY_ROOT_SOURCE_ENV]: dataRoot?.source },
  });
  try {
    await client.hello();
    const opened = await client.open({
      datasetId,
      recording,
      representation: options.representation,
    });
    const request: ReadWindowArgs = { handle: opened.handle, startS, durationS, channels, units };
    const window = await client.readWindow(request);
    await client.release(opened.handle).catch(() => undefined);
    if (out) {
      try {
        writeFileAtomic(out, window.payload);
      } catch (err) {
        failMessage(`Could not write ${out}: ${plain((err as Error).message)}`, {
          json,
          answered: false,
        });
        return;
      }
    }

    const rep = opened.representations.find(
      (r): r is ZarrRepresentation => isZarrRepresentation(r) && r.id === opened.representation,
    );
    if (json) {
      const {
        id: _id,
        type: _type,
        source,
        notes,
        ...header
      } = window.header as Record<string, unknown>;
      await writeJson(
        {
          dataset_id: opened.dataset_id,
          recording: opened.recording,
          representation: rep ?? { id: opened.representation },
          units,
          window: header,
          out,
          ...(source === undefined ? {} : { source }),
          ...(notes === undefined ? {} : { notes }),
        },
        2,
      );
    } else {
      printSummary(opened, rep, { startS, durationS, units }, window, out);
    }
  } catch (err) {
    if (err instanceof EngineClientError) failEngine(err, datasetId, json);
    else failUnexpected(err, json);
  } finally {
    await client.close();
  }
}

const READ_HELP = `
Reads one window of a recording of a public dataset from its Zarr store, through the local
Zarr engine. Nothing is downloaded but the chunks the window needs, and they are cached on
disk, so reading the same window again sends no data request (the dataset's index and records
are read again each time the engine starts, which is how a re-conversion is noticed).

With a data root set (--data-root, then NEMAR_ZARR_DATA_ROOT, then the root saved with
\`nemar zarr data-root\`), a copy made by \`nemar zarr download\` is read instead, as
\`nemar mcp serve\` reads it, and the output says so:
  - the copy of the live version is read when it holds the recording's level 0; otherwise the
    window is read remotely and the output says why;
  - offline (no answer at all, never an error answer), the newest usable copy is read and the
    output says which checks could not be made; if that version does not hold the recording,
    the command fails, and older versions are not tried;
  - one window comes wholly from the copy or wholly from the host. A copy that changed while it
    was read is not used.
--json then has "source" and "notes". A data root that is set but wrong stops the command.

The dataset must be public and have a Zarr conversion. The recording is its BIDS path (or the
store's zarr path). Channels are numbered from 0, in the order of the recording.

Values are physical units (digital values times the channel's scale, plus its offset) as
float64 by default, or the stored int16 with --units digital. With --out the file holds the
raw values, little-endian, one row per channel (channel-major); the summary then says how to
load it.

Examples:
  $ nemar zarr read nm000103 sub-01/eeg/sub-01_task-rest_eeg.edf --start 10 --duration 2
  $ nemar zarr read nm000103 sub-01/eeg/sub-01_task-rest_eeg.edf --start 0 --duration 5 --channels 0,1,5
  $ nemar zarr read nm000103 sub-01/eeg/sub-01_task-rest_eeg.edf --start 10 --duration 2 --out window.bin
  $ nemar zarr read nm000103 sub-01/eeg/sub-01_task-rest_eeg.edf --start 10 --duration 2 --units digital --json

Environment:
  NEMAR_ZARR_DATA_ROOT          Data root of downloaded copies (--data-root overrides it)
  NEMAR_ZARR_BASE               Zarr host (default: the one for your account's API host)
  NEMAR_ZARR_DATA_PLANE         Data plane's /data mount (default: your API host's origin plus /data)
  NEMAR_ZARR_MAX_PAYLOAD_BYTES  Largest window the engine returns, in bytes (default 256 MiB, at most 1 GiB)
  NEMAR_ZARR_RANGE_CACHE_BYTES  In-memory range cache limit in bytes (default 256 MiB)
  NEMAR_ZARR_DISK_CACHE_BYTES   Disk cache limit in bytes (default 2 GiB, 0 turns it off)
  NEMAR_ZARR_DISK_CACHE_DIR     Disk cache directory; it is made private (mode 0700)
  The two hosts must be https (or http to 127.0.0.1 or [::1]); the payload and range-cache limits are positive integers.
  See \`nemar engine status\` for what is in use and \`nemar engine cache clear\` to empty the cache.`;

export const zarrCommand = new Command("zarr").description(
  "Read, download, and manage local copies of public Zarr datasets",
);

zarrCommand
  .command("read")
  .description("Read a time window of a recording")
  .argument("<dataset>", "Dataset id (like nm000103)")
  .argument("<recording>", "The recording's BIDS path (or its zarr path)")
  .option("--start <seconds>", "Start of the window, in seconds from the recording's start")
  .option("--duration <seconds>", "Length of the window, in seconds")
  .option("--channels <list>", "Channel numbers to read, from 0, like 0,1,5 (default: all)")
  .option("--units <units>", "physical (default) or digital (the stored int16)")
  .option("--representation <id>", "The Zarr group to read (default: the first)")
  .option(
    "--out <file>",
    "Write the window to this file as raw little-endian, channel-major values",
  )
  .option("--json", "Print the window's description as JSON instead of a summary")
  .option(
    "--data-root <dir>",
    "Data root of downloaded copies (default: NEMAR_ZARR_DATA_ROOT, then the saved root)",
  )
  .addHelpText("after", READ_HELP)
  .action(zarrReadAction);

const DATA_ROOT_HELP = `
Where downloaded Zarr copies are kept. In order of precedence:
  1. the --data-root flag of the command being run (here it shows what a flag would give)
  2. the ${NEMAR_ZARR_DATA_ROOT_ENV} environment variable
  3. the root saved in your config file (set with \`nemar zarr data-root <dir>\`)
The variable never changes the saved root; a download given --data-root in a terminal,
without --yes, offers to save it when none is saved.

Downloads write here, and \`nemar zarr read\` and \`nemar mcp serve\` read the copies under it. A
root that is set but wrong (not absolute, missing, not a folder, not readable) stops
\`nemar zarr read\` and, at startup, \`nemar mcp serve\`.

Examples:
  $ nemar zarr data-root
  $ nemar zarr data-root ~/nemar-data`;

interface DataRootOptions {
  dataRoot?: string;
  json?: boolean;
}

async function dataRootAction(dir: string | undefined, opts: DataRootOptions): Promise<void> {
  const json = opts.json;
  try {
    if (dir !== undefined) {
      if (opts.dataRoot !== undefined) {
        failMessage("Give the directory or --data-root, not both.", { json, answered: true });
        return;
      }
      const path = normalizeDataRoot(dir);
      ensureWritableDataRoot(path);
      setZarrDataRoot(path);
      if (json) await writeJson({ saved: path });
      else console.log(`Saved the data root: ${path}`);
      const override = process.env[NEMAR_ZARR_DATA_ROOT_ENV]?.trim();
      if (override && !json) {
        console.log(
          `Note: ${NEMAR_ZARR_DATA_ROOT_ENV} is set to ${override} and overrides the saved root.`,
        );
      }
      return;
    }
    const saved = getZarrDataRoot();
    let effective: ReturnType<typeof resolveDataRoot>;
    try {
      effective = resolveDataRoot({
        flag: opts.dataRoot,
        env: process.env[NEMAR_ZARR_DATA_ROOT_ENV],
        config: saved,
        configPath: getConfigPath(),
      });
    } catch (err) {
      if (!(err instanceof DataRootError)) throw err;
      // Show the raw saved value so the user can see what to fix.
      if (saved !== undefined && !json) console.log(`Saved in config: ${saved}`);
      throw err;
    }
    if (!effective) {
      failMessage("No data root is set.", {
        json,
        answered: true,
        hint: `Choose one with \`nemar zarr data-root <dir>\`, or set ${NEMAR_ZARR_DATA_ROOT_ENV}.`,
      });
      return;
    }
    const savedDiffers = saved !== undefined && savedPath(saved) !== effective.path;
    if (json) {
      await writeJson({
        path: effective.path,
        source: effective.source,
        ...(savedDiffers ? { saved } : {}),
      });
      return;
    }
    console.log(`Data root: ${effective.path} (from ${sourceLabel(effective.source)})`);
    if (savedDiffers) console.log(`Saved in config: ${saved}`);
  } catch (err) {
    if (err instanceof DataRootError) {
      failMessage(err.message, { json, answered: true });
      return;
    }
    throw err;
  }
}

/** The saved value normalized, or null when it is not a usable path (so it differs). */
function savedPath(saved: string): string | null {
  try {
    return normalizeDataRoot(saved);
  } catch {
    return null;
  }
}

function sourceLabel(source: "flag" | "env" | "config"): string {
  return source === "flag"
    ? "the --data-root flag"
    : source === "env"
      ? `the ${NEMAR_ZARR_DATA_ROOT_ENV} environment variable`
      : "your config file";
}

zarrCommand
  .command("data-root")
  .description("Show or set where downloaded Zarr copies are kept")
  .argument("[dir]", "Absolute directory to save as the data root")
  .option("--data-root <dir>", "Show the root a --data-root flag would give")
  .option("--json", "Print JSON")
  .addHelpText("after", DATA_ROOT_HELP)
  .action(dataRootAction);

/** Exit like the command said: 1 is an answer (a refusal, a failed run), not a crash. */
function exitWith(result: CommandResult): void {
  if (result.code === 0) return;
  process.exitCode = 1;
  if (result.answered) markReportedExit();
  else unmarkReportedExit();
}

const DOWNLOAD_HELP = `
Downloads the Zarr serving copy of a public dataset into your data root, as
<data root>/<id>/zarr/<version>/ (see \`nemar zarr data-root\`). Every file arrives through a
temporary file, is checked, set read-only and renamed into place, so a file at its final path is
whole. Run the same command again to resume. Only one download of a dataset runs per data root.

What to download:
  nemar zarr download nm000104                          the whole dataset
  nemar zarr download nm000104 --subjects sub-01,02     the same filters as \`nemar dataset download\`
  nemar zarr download nm000104 sub-01/eeg               a dataset id followed by BIDS paths
  nemar zarr download s3://nemar/nm000104/zarr/sub-01   or links to the copy (s3://nemar/..., the
                                                        nemar.s3 and s3.amazonaws.com spellings, or
                                                        https://zarr.nemar.org/...): a store, a
                                                        subject or session folder, or a chunk in a
                                                        store each select the stores they fall in
  --level0-only leaves out the downsampled views; --no-data fetches metadata only
  (index.json, the zarr.json files, events.parquet).

Where it goes: <data root>/<id>/zarr/<version>/. With -o, X is the dataset folder itself
(X/zarr/<version>/), so it cannot be given with --data-root, and \`nemar zarr read\` and
\`nemar mcp serve\` see the copy only if X is named after the dataset and its parent is the data
root. -o asks first (--yes
without a terminal). A --data-root or environment value applies to this run. Only a --data-root
value can be saved, never the variable's: saving it is offered in a terminal, without --yes, when
no root is saved yet.

A download never narrows the kept selection: what was asked for before stays, and a new run
adds to it. --require-complete exits 1 when selected recordings are missing.

Versions: the copy is re-converted in place, so a download is of one version and S3 never holds
two. Running the same command again resumes the version in progress, and a different selection
is added to the recorded one (a level choice only widens: full beats level 0 only). When the dataset has a
newer version, a plain re-run or --resume stops and says so; --update downloads the new version
into its own folder, hard-linking the recordings whose conversion did not change (checked
first; copied where links fail) and fetching the rest, and keeps the old version (marked
superseded when it was incomplete). With no filters, --update repeats the selection recorded for
the version it moves from. --resume continues the recorded selection only. Old versions are kept
unless --update --prune deletes those the new version covers, after showing the space freed and
asking (--yes without a terminal). Only one downloader runs per dataset at a time; prune waits
behind no one.
A downloaded copy is an immutable input: its files are read-only, and tools that process it
write their output elsewhere.

Verification: --verify-local re-hashes every file on disk against its record (finds damage that
kept the size and time); --verify-remote compares every file's ETag with the server's (finds a
copy that is intact but out of date). Either one fetches again what fails, then finishes as a
normal run. A damaged file that other versions share by hard link is repaired in this version
only, and the others are named in a warning.

Size and space: the size is bounded from the metadata first. A run that fits and is under 50 GB
starts at once. Otherwise the size is estimated and shown; above 50 GB you are asked (with no
terminal, --yes is required). A run whose estimate plus 10% does not fit the free space is
refused, and --yes does not override that.

Chunks the converter never wrote (the server answers 403 for them) are accepted only by narrow
compatibility heuristics and read as zeros; the summary counts them. Producer digests, when a
store carries them, take precedence. Issue #3020 is the definitive fix of this ambiguity.

Exit codes: 0 for complete, partial (unless --require-complete) and declined; 1 for a failed run,
a refusal, or partial with --require-complete.

Reading a copy while it downloads: a missing chunk reads as zeros. Use the manifest
(.nemar/manifest.json): process level 0 of a store only once it is marked level0_complete, and
its views only once it is complete.`;

const UNLOCK_HELP = `
Breaks the download lock of a dataset when it was not recovered automatically: a lock taken on
another host, or by a process that cannot be shown to be dead. It prints who holds the lock and
asks for confirmation in a terminal; with no terminal pass --yes. Breaking the lock of a download
that is still running can corrupt it. A lock whose owner is shown to be dead on this machine is
recovered by the next download, so this command is for the other cases. For a download made with
-o, name its folder with -o instead of the dataset id.`;

zarrCommand
  .command("download")
  .description("Download a dataset's Zarr copy to the data root")
  .argument("<id-or-link...>", "A dataset id (then optional BIDS paths) or links to its Zarr copy")
  .option(
    "--data-root <dir>",
    "Data root for this run (default: NEMAR_ZARR_DATA_ROOT, then the saved root)",
  )
  .option(
    "-o, --output <dir>",
    "Download into this dataset folder (<dir>/zarr/<version>/) instead of the data root (asks first)",
  )
  .option("-j, --jobs <number>", "Parallel downloads (default 4, at most 16)")
  .option("--no-data", "Metadata only: index.json, the zarr.json files and events.parquet")
  .option("--require-complete", "Exit 1 when some selected recordings are missing (partial)")
  .option("--no-verify", "Skip the MD5 check of each file for this run (size is still checked)")
  .option("--level0-only", "Leave out the downsampled views")
  .option("--resume", "Continue the version in progress (refused if the dataset was re-converted)")
  .option(
    "--update",
    "Move to the dataset's current version, reusing unchanged recordings of the previous one",
  )
  .option("--prune", "With --update: delete older versions the new one covers (asks first)")
  .option("--verify-local", "Re-hash every file on disk against its record")
  .option("--verify-remote", "Compare every file's ETag with the server's")
  .option("--subjects <list>", "Comma-separated subjects (e.g. sub-01,02)")
  .option("--sessions <list>", "Comma-separated sessions (e.g. ses-pre,post)")
  .option("--tasks <list>", "Comma-separated tasks (e.g. rest,nback)")
  .option("--runs <list>", "Comma-separated runs (e.g. 1,2)")
  .option("--datatypes <list>", "Comma-separated BIDS datatypes (e.g. eeg,emg)")
  .option(
    "-y, --yes",
    "Confirm prompts (large downloads, -o, --prune); never overrides the free-space check",
  )
  .option("--json", "Print the report as JSON")
  .addHelpText("after", DOWNLOAD_HELP)
  .action(async (args: string[], options: ZarrDownloadCommandOptions) => {
    exitWith(await runZarrDownloadCommand(args, options));
  });

zarrCommand
  .command("unlock")
  .description("Break a download lock that was not recovered automatically")
  .argument("[dataset]", "Dataset id (like nm000104); not with -o")
  .option("--data-root <dir>", "Data root (default: NEMAR_ZARR_DATA_ROOT, then the saved root)")
  .option("-o, --output <dir>", "The folder of a download made with -o, instead of an id")
  .option("-y, --yes", "Break the lock without asking (needed with no terminal)")
  .option("--json", "Print JSON")
  .addHelpText("after", UNLOCK_HELP)
  .action(async (dataset: string | undefined, options: ZarrUnlockOptions) => {
    exitWith(await runZarrUnlockCommand(dataset, options));
  });
