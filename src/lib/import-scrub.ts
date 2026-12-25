/**
 * The importer's identifier scrub (ADR 0089): the prepare phase scrubs a cloned OpenNeuro tree
 * with ADR 0085's rules before anything is copied or pushed, and the copy manifest is then cut to
 * what the scrubbed tree names.
 *
 * Why here. The copy phase is a server-side copy by upstream key (ADR 0010): it copies upstream's
 * bytes as they are, has no clone, and the bucket grants anonymous read on every dataset prefix it
 * does not list as private, so a recording the copy writes is readable by key before anyone looks.
 * Prepare is the one phase that holds a clone before the first push, and it already moves bytes from
 * the host under a bound (ADR 0060). So a recording whose header must change is downloaded here,
 * patched, annexed under a new key, uploaded from here, and its upstream key never reaches the copy.
 *
 * What it changes, and nothing else:
 *
 * - an EDF or BDF header that `scrubEdfHeader` changes (the rule ADR 0085's plan uses): bytes 8 to
 *   168 only, proven by `verifyScrub`, the new content annexed as SHA256E and uploaded with ADR 0060's
 *   location-log proof, the old key retired in the git-annex branch as ADR 0085's `annex-registry`
 *   retires one;
 * - a FIF recording's identifying subject values (a name, a `his_id` read as a name, a birthday
 *   finer than the year), replaced in place, size for size, by ADR 0159's rule
 *   (`shared/scrub/fif-patch.ts`, the rule ADR 0085's plan uses for FIF), proven by
 *   `proveFifPatch`, and through the same key replacement; the FIF reader reads upstream by ranged
 *   reads, as far as the screen does. "A mirror's FIF recording the scrub cannot read is imported
 *   unchecked, with an attestation" allows a first import, including retries before release, to retain a recording judged
 *   `fif-corrupt` or `fif-person-field-unread` when no identifying tag was found. Other incomplete
 *   reads and identifiers that cannot be replaced in place (`fif-gzip`, `fif-birthday-not-julian`,
 *   `fif-tag-overlap`, `fif-range-covers-tag-header`), a reader fault (`fif-read-failed`), and one
 *   key whose paths give different patches (`fif-labels-disagree`) are `scrub-unverified`, which a
 *   retry cannot clear; the reader's time bound (`fif-time`) is `header-unreadable`, which it can.
 * - on a first import, the acquisition dates of an EDF, BDF or FIF header, set to 1 January of their
 *   year and proven by the format's reader, in the same patch
 *   as the scrub and through the same key replacement; a recording whose only change is its date is
 *   downloaded only when every such recording fits in the bound, and is otherwise left as it is,
 *   because a date never refuses an import;
 * - on a first import, the dated `acq_time` values of an inline `_scans.tsv`
 *   (`normalizeScansTableDates`);
 * - a value under an identifier key in an inline JSON file (`blankIdentifierJsonKeys`);
 * - when headers were changed, the provenance file's `privacy_correction` sentence and the note in
 *   its README (`shared/privacy-correction-text.ts`);
 * - for unchecked FIFs, the attestation in the root README and tracked provenance, and path counts
 *   by reason in the `import-scrubbed` ledger line in `.nemar/corrections.jsonl`.
 *
 * A re-import changes no date: its tree is the dataset NEMAR already holds, which may be public, and
 * ADR 0091 leaves that as it is.
 *
 * An upstream re-pull (ADR 0111) runs the same scrub on its delta paths only (`scope`), with each
 * key's source named by the caller (`sourceOf`), so a recording the re-pull does not touch keeps
 * its bytes and its key. The importer passes neither, and nothing it does changes.
 *
 * Images and documents are counted and left for the identifier screen, which holds them for a person;
 * nothing here removes a file.
 *
 * **It fails closed.** A recording it cannot read, verify or move refuses with
 * {@link ImportScrubRefused} before the caller pushes. A first import can attest the eligible
 * unread FIFs above and retain their upstream bytes.
 *
 * **It prints nothing, and nothing it writes or throws names a path, a key or a value.** The import
 * runs in `nemarDatasets/.github`, whose Actions logs are public, and a path can be the identifier:
 * refusals, the ledger line and the commit message carry counts and fixed words, and any other error
 * is converted to a refusal that names only its class (`scrub-failed`, `upload-failed`). The result
 * holds unchecked paths and keys. The caller posts them to the Worker before pushing or staging
 * the copy manifest and prints them only under `--local`.
 */

import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ANNEX_KEY, recordingFormat } from "../../scripts/scrub/contract.js";
import { annexRegistry, isDead, locationLogs } from "../../scripts/scrub/git/git-lib.js";
import { LEDGER_REPO_PATH, appendLedger, readLedger } from "../../scripts/scrub/ledger.js";
import type { RangeSource } from "../../shared/identifier-readers.js";
import { EDF_HEADER_BYTES, scanPaths } from "../../shared/identifier-scan.js";
import {
  type ImportHeaderChange,
  JsonBlankUnverified,
  blankIdentifierJsonKeys,
  importHeaderPatch,
  normalizeScansTableDates,
} from "../../shared/identifier-scrub.js";
import type { ScrubUncheckedRecording } from "../../shared/import-scrub-unchecked.js";
import {
  PROVENANCE_NOTE_KEY,
  PROVENANCE_PATH,
  PROVENANCE_README_PATH,
  PROVENANCE_UNCHECKED_KEY,
  type ProvenanceChange,
  appendUncheckedFifNote,
  provenanceNote,
  provenanceReadmeNote,
  uncheckedFifNote,
} from "../../shared/privacy-correction-text.js";
import {
  type FifPatchPlan,
  type PatchRange,
  overlayPatchRanges,
  planFifPatch,
  proveFifPatch,
} from "../../shared/scrub/fif-patch.js";
import {
  PUBLISH_README_ORDER,
  decideReadme,
  readmeProvenanceStub,
} from "../../shared/standard-edits/readme.js";
import { fileRangeSource, writePatchRanges } from "./file-ranges.js";
import { chunkAddTargets } from "./git-annex/init.js";
import { runCommand } from "./git-annex/run-command.js";
import { listAnnexedKeys } from "./git-annex/transfer.js";
import { IMPORT_SCRUB_MARKER, OPENNEURO_UPSTREAM_MARKER } from "./import-markers.js";
import {
  NORMALIZE_MAX_BYTES,
  type NemarLocationLog,
  type NormalizeImportResult,
  UploadFailed,
  type UploadStrategy,
  normalizeImportedTree,
  normalizeUnannexedData,
} from "./import-normalize.js";
import {
  type ImportManifestItem,
  type ImportPrivacyRecord,
  type S3Ref,
  annexKeyDeclaredSize,
  isLocallyUploaded,
  parseS3Url,
} from "./s3-server-copy.js";
import { scannerRulesDigest } from "./scanner-rules-digest.js" with { type: "macro" };
import { listTrackedPaths } from "./upload/transfer.js";

// ---------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------

/**
 * Why the scrub refused, from a closed list. Each is a word an operator can act on, and none says
 * which file: the line reaches a public log and the public import-failure tracker.
 */
export const IMPORT_SCRUB_REFUSALS = [
  /** Some recording header could not be read, from upstream or from the clone. */
  "header-unreadable",
  /** Upstream's object is not the size its annex key declares: what it serves is not the key. */
  "upstream-size-mismatch",
  /** The bytes this host must move (downloads plus git-held data) are over the bound. */
  "bound-exceeded",
  /** A downloaded recording does not hash to the key it was downloaded for. */
  "content-mismatch",
  /** A key to replace is not SHA256E, which ADR 0085's tools cannot follow. */
  "unsupported-key-backend",
  /** A re-import whose tree already names a recording that needs a scrub: ADR 0085's procedure. */
  "already-imported-unscrubbed",
  /** After the scrub, the tree still names a key the scrub replaced. */
  "old-key-still-named",
  /** The git-annex branch did not record a replaced key as dead, or the new key as present. */
  "retire-failed",
  /** A patched header or a blanked document could not be proven. */
  "scrub-unverified",
  /** Prepare could not record its unchecked recordings with the server. */
  "scrub-unrecorded",
  /** The scrubbed recordings could not be annexed or uploaded from the host. */
  "upload-failed",
  /**
   * A scoped scrub (an upstream re-pull's) would change a header while a provenance file lies
   * outside its scope, so the file would be committed without the sentence that says so.
   */
  "provenance-out-of-scope",
  /**
   * A scoped scrub's tree has changes, tracked or untracked, outside the scope it was given, which
   * it would not read.
   */
  "scope-incomplete",
  /** Anything else went wrong inside the scrub; the detail is the error's class, never its text. */
  "scrub-failed",
] as const;
export type ImportScrubRefusal = (typeof IMPORT_SCRUB_REFUSALS)[number];

/** A refusal: a fixed word and counts, never a path, a key or a value. */
export class ImportScrubRefused extends Error {
  constructor(
    readonly code: ImportScrubRefusal,
    detail: string,
    /** Prefix the upstream marker: the failure is OpenNeuro not serving its bytes (#808). */
    readonly upstreamInaccessible = false,
  ) {
    super(
      `${upstreamInaccessible ? `${OPENNEURO_UPSTREAM_MARKER} ` : ""}${IMPORT_SCRUB_MARKER} refused: ${code} (${detail}). Nothing was pushed, and the copy phase did not run.`,
    );
    this.name = "ImportScrubRefused";
  }
}

/** Error classes whose messages are fixed words by construction (ADR 0085's scrub tools). */
const FIXED_WORD_ERRORS = new Set(["GitScrubError", "ContractError", "LedgerRefused"]);
/** An errno code: capital letters, digits and underscores. */
const ERRNO = /^[A-Z][A-Z0-9_]{1,20}$/;

/**
 * What an unexpected error may say in a public line: its class, its errno code, its message only
 * when the class is one whose messages are fixed words, and an {@link UploadFailed}'s `detail`
 * (fixed words and counts by construction). A Node fs error's message embeds the path, and git's
 * stderr names files, so neither is ever repeated.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return "non-error";
  const code = (err as NodeJS.ErrnoException).code;
  const parts = [/^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "Error"];
  if (typeof code === "string" && ERRNO.test(code)) parts.push(code);
  if (FIXED_WORD_ERRORS.has(err.name) && /^[a-z0-9 :,-]{1,80}$/i.test(err.message)) {
    parts.push(err.message);
  }
  const described = parts.join(" ");
  // The pattern is a second net: a detail is written from literals and numbers, never a path.
  if (err instanceof UploadFailed && /^[a-z0-9 :,()-]{1,200}$/i.test(err.detail)) {
    return `${described}: ${err.detail}`;
  }
  return described;
}

/** The scanner revision an import's ledger line names (ADR 0089): a digest of the rule files. */
export const IMPORT_SCANNER_ID = `identifier-scan@${scannerRulesDigest()}`;

/** The actor a ledger line names when the run has no GitHub handle of its own. */
export const IMPORT_SCRUB_ACTOR = "nemar-importer";

/** The ledger's actor rule (`scripts/scrub/ledger.ts`), checked here so a bad handle is replaced, not refused. */
const ACTOR = /^[a-z0-9][a-z0-9-]{0,38}$/i;

/** Inline JSON over this is not read (the bound ADR 0085's git plan uses). */
export const MAX_JSON_BYTES = 1024 * 1024;

/** Inline scans tables over this are not edited, and keep their dates. */
export const MAX_SCANS_TABLE_BYTES = 8 * 1024 * 1024;

// The paths the scrub reads, by name alone. Exported so the upstream re-pull's planner (ADR 0111)
// forecasts the scrub over the same paths it will run on. None has a `g` or `y` flag, so `test`
// keeps no state between calls.

/**
 * A recording whose header the scrub reads and may patch: EDF, BDF, FIF or `.fif.gz`, any case
 * (ADR 0159 added FIF). One rule for the importer and the upstream re-pull, which read the same
 * paths.
 */
export const RECORDING_PATH = /\.(edf|bdf|fif|fif\.gz)$/i;

/** A FIF recording (`.fif` or `.fif.gz`, any case): read by the FIF reader, not as an EDF header. */
const isFifPath = (path: string) => {
  const format = recordingFormat(path);
  return format === "fif" || format === "fif.gz";
};
/** An inline JSON document whose identifier-keyed values the scrub blanks. */
export const JSON_PATH = /\.json$/i;
/** The tables the screen reads `acq_time` from (`identifier-fleet-lib.ts`), spelled the same way. */
export const SCANS_TABLE_PATH = /_scans\.tsv$/;

// ---------------------------------------------------------------------------------------
// Reading upstream
// ---------------------------------------------------------------------------------------

export type ReadFailure = string;

export type HeaderRead =
  | { ok: true; bytes: Uint8Array; total: number | null }
  | { ok: false; failure: ReadFailure };

export type Download = { ok: true; bytes: number } | { ok: false; failure: ReadFailure };

export type RangeRead =
  | { ok: true; bytes: Uint8Array; total: number | null }
  | { ok: false; failure: ReadFailure };

/**
 * Where an upstream object is read from: the S3 object the server-side copy copies (by path), or,
 * for a whereis URL that is not an S3 endpoint, that URL itself, which is what the copy phase's
 * curl fallback fetches (`copyOne` in `s3-server-copy.ts`), or one version of an S3 object, which
 * is what an upstream re-pull copies (ADR 0111, decision 8: the copy pins the `versionId` upstream's
 * `.log.rmet` records, so the scrub reads the same bytes the copy will copy).
 */
export type UpstreamSource =
  | { kind: "s3"; ref: S3Ref }
  | { kind: "url"; url: string }
  | { kind: "pinned"; bucket: string; object: string; versionId: string; region?: string };

/**
 * How the scrub reads the upstream objects the copy phase would copy. {@link httpUpstreamReader} is
 * the only implementation; a test points it at a local server.
 */
export interface UpstreamReader {
  /** The first {@link EDF_HEADER_BYTES} bytes, and the object's whole size when the server says it. */
  header(source: UpstreamSource): Promise<HeaderRead>;
  /**
   * `length` bytes from `offset` (fewer only at the object's end), and the object's whole size when
   * the server says it: how the FIF reader reads upstream, as far as it needs (ADR 0159).
   */
  range(source: UpstreamSource, offset: number, length: number): Promise<RangeRead>;
  /** The whole object, streamed to `dest`. */
  download(source: UpstreamSource, dest: string): Promise<Download>;
}

const USER_AGENT = "nemar-cli-import-scrub";

/** The object's anonymous URL: path style, the regional endpoint when the source names a region. */
export function upstreamObjectUrl(ref: S3Ref, baseUrl?: string): string {
  const host =
    baseUrl ??
    (ref.region && ref.region !== "us-east-1"
      ? `https://s3.${ref.region}.amazonaws.com`
      : "https://s3.amazonaws.com");
  const path = ref.key.split("/").map(encodeURIComponent).join("/");
  return `${host.replace(/\/+$/, "")}/${encodeURIComponent(ref.bucket)}/${path}`;
}

/**
 * One version of an object, anonymously: {@link upstreamObjectUrl}'s path-style URL with every
 * segment encoded, then `?versionId=`. The version is never dropped, so what is read is the pinned
 * object and not whatever is current at the path.
 */
export function pinnedObjectUrl(
  source: Extract<UpstreamSource, { kind: "pinned" }>,
  baseUrl?: string,
): string {
  const path = upstreamObjectUrl(
    { bucket: source.bucket, key: source.object, region: source.region },
    baseUrl,
  );
  return `${path}?versionId=${encodeURIComponent(source.versionId)}`;
}

function urlOf(source: UpstreamSource, baseUrl?: string): string {
  if (source.kind === "s3") return upstreamObjectUrl(source.ref, baseUrl);
  if (source.kind === "pinned") return pinnedObjectUrl(source, baseUrl);
  return source.url;
}

/** Local errors that a retry cannot fix and that are not the network's. */
const LOCAL_IO = new Set(["ENOSPC", "EACCES", "EPERM", "EROFS", "EIO", "EMFILE", "ENFILE"]);

function failureOf(err: unknown): ReadFailure {
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && LOCAL_IO.has(code) ? "local-io" : "network";
}

/** A 4xx other than 408 and 429 will answer the same way again; so will a local I/O error. */
function isDeterministic(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function totalOf(res: Response): number | null {
  const range = res.headers.get("content-range");
  if (range) {
    const m = /\/(\d+)\s*$/.exec(range);
    return m ? Number(m[1]) : null;
  }
  if (res.status === 200) {
    const length = res.headers.get("content-length");
    return length !== null && /^\d+$/.test(length) ? Number(length) : null;
  }
  return null;
}

async function readAtMost(res: Response, limit: number): Promise<Uint8Array> {
  const out = new Uint8Array(limit);
  let filled = 0;
  const reader = res.body?.getReader();
  if (!reader) return out.subarray(0, 0);
  try {
    while (filled < limit) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.length, limit - filled);
      out.set(value.subarray(0, take), filled);
      filled += take;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return out.subarray(0, filled);
}

/**
 * Anonymous HTTPS reads of upstream objects: an S3 source by path, which is what the server-side
 * copy copies (it drops the whereis URL's version), a pinned source at its version
 * ({@link pinnedObjectUrl}), and any other source at its own URL. Retried on
 * a timeout, a network error, a short read, a 5xx, a 408 and a 429; a failure is a fixed word
 * (`http-403`, `timeout`, `network`, `short-read`, `local-io`).
 *
 * A header read is accepted only when it holds every byte it should: the first
 * {@link EDF_HEADER_BYTES}, or the whole object when the server says the object is smaller. A body
 * that ends early is a failure, never a short header, because a short header reads as "not an
 * EDF" and would let the recording through unread.
 */
export function httpUpstreamReader(
  options: {
    /** Only a test sets this; production reads `s3.amazonaws.com`. Applies to S3 and pinned sources. */
    baseUrl?: string;
    attempts?: number;
    headerTimeoutMs?: number;
    downloadTimeoutMs?: number;
    retryDelayMs?: number;
  } = {},
): UpstreamReader {
  const attempts = options.attempts ?? 3;
  const delay = options.retryDelayMs ?? 1_000;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    async header(source) {
      let failure: ReadFailure = "network";
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const res = await fetch(urlOf(source, options.baseUrl), {
            headers: { Range: `bytes=0-${EDF_HEADER_BYTES - 1}`, "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(options.headerTimeoutMs ?? 30_000),
          });
          if (res.status === 206 || res.status === 200) {
            const total = totalOf(res);
            const bytes = await readAtMost(res, EDF_HEADER_BYTES);
            const expected = total === null ? EDF_HEADER_BYTES : Math.min(EDF_HEADER_BYTES, total);
            if (bytes.length === expected) return { ok: true, bytes, total };
            failure = "short-read";
          } else {
            await res.body?.cancel().catch(() => undefined);
            failure = `http-${res.status}`;
            if (isDeterministic(res.status)) break;
          }
        } catch (err) {
          failure = failureOf(err);
          if (failure === "local-io") break;
        }
        if (attempt < attempts) await sleep(delay * attempt);
      }
      return { ok: false, failure };
    },
    async range(source, offset, length) {
      let failure: ReadFailure = "network";
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const res = await fetch(urlOf(source, options.baseUrl), {
            headers: {
              Range: `bytes=${offset}-${offset + length - 1}`,
              "User-Agent": USER_AGENT,
            },
            signal: AbortSignal.timeout(options.headerTimeoutMs ?? 30_000),
          });
          if (res.status === 206) {
            const total = totalOf(res);
            const bytes = await readAtMost(res, length);
            const expected =
              total === null ? length : Math.max(0, Math.min(length, total - offset));
            if (bytes.length === expected) return { ok: true, bytes, total };
            failure = "short-read";
          } else if (res.status === 200 && offset > 0) {
            // The server ignored the range: what it sends starts at byte 0, not at `offset`, and
            // reading the object from its start to reach a range is never what was asked.
            await res.body?.cancel().catch(() => undefined);
            failure = "range-ignored";
          } else if (res.status === 200) {
            // The server sent the whole object for a read from byte 0: keep the part asked for.
            const total = totalOf(res);
            const whole = await readAtMost(res, offset + length);
            const bytes = whole.subarray(Math.min(offset, whole.length));
            const expected =
              total === null ? length : Math.max(0, Math.min(length, total - offset));
            if (bytes.length === expected) return { ok: true, bytes, total };
            failure = "short-read";
          } else {
            await res.body?.cancel().catch(() => undefined);
            failure = `http-${res.status}`;
            if (isDeterministic(res.status)) break;
          }
        } catch (err) {
          failure = failureOf(err);
          if (failure === "local-io") break;
        }
        if (attempt < attempts) await sleep(delay * attempt);
      }
      return { ok: false, failure };
    },
    async download(source, dest) {
      let failure: ReadFailure = "network";
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const res = await fetch(urlOf(source, options.baseUrl), {
            headers: { "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(options.downloadTimeoutMs ?? 60 * 60_000),
          });
          if (res.status === 200 && res.body) {
            // Streamed to disk: a recording can be gigabytes.
            await pipeline(
              Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
              createWriteStream(dest),
            );
            return { ok: true, bytes: lstatSync(dest).size };
          }
          await res.body?.cancel().catch(() => undefined);
          failure = `http-${res.status}`;
          if (isDeterministic(res.status)) {
            rmSync(dest, { force: true });
            break;
          }
        } catch (err) {
          failure = failureOf(err);
          if (failure === "local-io") {
            rmSync(dest, { force: true });
            break;
          }
        }
        rmSync(dest, { force: true });
        if (attempt < attempts) await sleep(delay * attempt);
      }
      return { ok: false, failure };
    },
  };
}

// ---------------------------------------------------------------------------------------
// The scrub
// ---------------------------------------------------------------------------------------

/** What the scrub did, as counts. The ledger line carries the same names. */
export interface ImportScrubCounts {
  /** EDF, BDF and FIF files in the tree. */
  recordings: number;
  /** Of those, FIF files (`.fif`, `.fif.gz`; ADR 0159). */
  fif_recordings: number;
  /** FIF paths retained with an unchecked attestation. */
  fif_unchecked: number;
  /** Headers read and judged, from the clone or from upstream. */
  headers_read: number;
  /** Annexed headers not read because `--skip-data` copies no data. */
  headers_not_read_skip_data: number;
  /** Annexed headers with no upstream source; the copy cannot copy them either. */
  headers_not_read_no_source: number;
  /** Annexed headers whose key NEMAR already holds (a re-import's own keys); the screen reads them. */
  headers_not_read_nemar_held: number;
  /** Files named like a recording whose first bytes are not an EDF or BDF header. */
  headers_not_edf: number;
  /** Headers whose identification fields were rewritten. */
  headers_scrubbed: number;
  /** Of those, recordings git held (their originals stay in the pushed history). */
  git_held_recordings_scrubbed: number;
  /** Headers whose acquisition dates were set to 1 January (ADR 0091), scrubbed or not. */
  headers_dates_normalized: number;
  /** Of those, recordings git held: their original dates stay in the pushed history. */
  git_held_recordings_dates_normalized: number;
  /** Recordings whose only change would be the date, left because downloading them all is over the bound. */
  headers_dates_over_bound: number;
  /** Headers read that still hold an acquisition date after this run, for any reason. */
  headers_dates_left: number;
  /** Of those, headers whose date rule faulted or could not be proven. */
  headers_dates_unproven: number;
  /** Of those, recordings whose only change was the date and whose download, hash or patch failed. */
  headers_dates_failed: number;
  /** Inline scans tables read for dated `acq_time` values. */
  scans_tables_read: number;
  /** Scans tables not read: over the bound, not UTF-8, or not a regular file. */
  scans_tables_unread: number;
  /** Scans tables upstream annexed; their content is not in the clone. */
  scans_tables_annexed: number;
  /** Scans tables with a value set to 1 January. */
  scans_tables_normalized: number;
  /** `acq_time` values set to 1 January. */
  scans_values_normalized: number;
  /** Upstream keys replaced by a scrubbed copy and retired. */
  upstream_keys_replaced: number;
  /** Bytes downloaded to scrub. */
  bytes_downloaded: number;
  /** Inline JSON files read. */
  json_files_read: number;
  /** JSON files not read: over the bound, not UTF-8 JSON, or not a regular file. */
  json_files_unread: number;
  /** JSON files upstream annexed; their content is not in the clone, and the screen reads them. */
  json_files_annexed: number;
  /** JSON files with a value blanked. */
  json_files_blanked: number;
  /** Values blanked. */
  json_values_blanked: number;
  /** Image and document paths in the tree, left for the screen and a person. */
  images_or_documents_held: number;
  /** 1 when the provenance file got the sentence, else 0. */
  provenance_annotated: number;
  /** 1 when the provenance README got the note, else 0. */
  provenance_readme_annotated: number;
  /** Provenance files tracked but not annotated because they are not a regular file. */
  provenance_not_annotated: number;
  /** Provenance files not annotated because their text is not a JSON object. */
  provenance_malformed: number;
}

function zeroCounts(): ImportScrubCounts {
  return {
    recordings: 0,
    fif_recordings: 0,
    fif_unchecked: 0,
    headers_read: 0,
    headers_not_read_skip_data: 0,
    headers_not_read_no_source: 0,
    headers_not_read_nemar_held: 0,
    headers_not_edf: 0,
    headers_scrubbed: 0,
    git_held_recordings_scrubbed: 0,
    headers_dates_normalized: 0,
    git_held_recordings_dates_normalized: 0,
    headers_dates_over_bound: 0,
    headers_dates_left: 0,
    headers_dates_unproven: 0,
    headers_dates_failed: 0,
    scans_tables_read: 0,
    scans_tables_unread: 0,
    scans_tables_annexed: 0,
    scans_tables_normalized: 0,
    scans_values_normalized: 0,
    upstream_keys_replaced: 0,
    bytes_downloaded: 0,
    json_files_read: 0,
    json_files_unread: 0,
    json_files_annexed: 0,
    json_files_blanked: 0,
    json_values_blanked: 0,
    images_or_documents_held: 0,
    provenance_annotated: 0,
    provenance_readme_annotated: 0,
    provenance_not_annotated: 0,
    provenance_malformed: 0,
  };
}

export interface ImportScrubResult {
  counts: ImportScrubCounts;
  /** Private details, one entry per unchecked path, sorted by path. */
  unchecked: ReadonlyArray<ScrubUncheckedRecording>;
  /** Attested upstream README whose spelling Prepare needs to normalize for publication. */
  attestationReadmeToRename?: string;
  /** Manifest entries for the scrubbed recordings: new keys, already uploaded (`origin: "local"`). */
  items: ImportManifestItem[];
  /** Upstream keys the scrub replaced. None may reach the copy. */
  replacedKeys: Set<string>;
  /** Paths the scrub already annexed or staged after patching. */
  handledPaths: Set<string>;
  /**
   * True when content git tracks was changed by a forward fix (a JSON value, a recording git held),
   * by this run or, on a re-import, by an earlier import whose ledger line says so: the history the
   * push carries still holds the original, so the publication is never approved automatically.
   */
  historyHoldsOriginals: boolean;
  /** Recording keys whose header this run read from upstream (flagged or not). */
  headerReadKeys: Set<string>;
  /** True when the scrub made a commit. */
  committed: boolean;
}

export interface ImportScrubInput {
  datasetPath: string;
  nemarId: string;
  /** Upstream key -> whereis URL, as `getAnnexWhereisAll` built it; not read when `sourceOf` is given. */
  keyUrlMap: Map<string, string>;
  /** Files git holds that NEMAR policy calls data, as `findUnannexedData` found them. */
  unannexedData: Array<{ path: string; size: number }>;
  /** True when prepare reset the clone onto the dataset's own `main` (a re-import). */
  reimport: boolean;
  skipData: boolean;
  /** First-import prepare can attest unchecked FIFs. Re-pulls have no attestation path. */
  attestUnchecked?: true;
  /** Upstream DOI for the provenance stub when the attestation needs to create a README. */
  openNeuroDoi?: string | null;
  /** The bound on bytes this host moves; defaults to {@link NORMALIZE_MAX_BYTES}. */
  maxBytes?: number;
  reader: UpstreamReader;
  /** How scrubbed recordings reach the remote; required unless `skipData`. */
  upload?: UploadStrategy;
  remoteName: string;
  bucket: string;
  /** Header reads in flight. */
  concurrency?: number;
  /** The ledger line's time; tests fix it. */
  now?: Date;
  /** The ledger line's actor; defaults to `GITHUB_ACTOR` when it is a handle. */
  actor?: string;
  /**
   * The paths the scrub may read and change; every tracked path when absent (the importer). An
   * upstream re-pull scrubs its delta paths only (ADR 0111, decisions 1 and 2), so a recording, a
   * JSON file or a scans table outside the scope is neither read nor changed, and the counts see
   * only the scope. The scope must hold every path changed since HEAD, untracked ones included
   * (`scope-incomplete` otherwise): for a re-pull that is every written delta path, every deleted
   * one, and every `.gitattributes` the annex policy edited (ADR 0060). It must hold the
   * provenance files whenever a header will change (`provenance-out-of-scope` otherwise), so
   * nothing unscrubbed or unannotated is committed.
   */
  scope?: ReadonlySet<string>;
  /**
   * Where an annexed recording's header is read from, by key, in place of {@link keyUrlMap}: a
   * source, `"held"` for a key NEMAR already holds, whose bytes are already in NEMAR's bucket where
   * the identifier screen reads them (ADR 0086, ADR 0088), so it is not read again and keeps its
   * key (counted `headers_not_read_nemar_held`), or null for a key nothing can supply (counted
   * `headers_not_read_no_source`). Absent for the importer, whose sources are its whereis URLs.
   */
  sourceOf?: (key: string) => UpstreamSource | "held" | null;
  /**
   * The ledger line's action: `import-scrubbed` for the importer (the default), `repull-scrubbed`
   * for an upstream re-pull's delta scrub, which runs before its one commit, so no history it
   * pushes holds what it replaced (ADR 0111, decision 9).
   */
  ledgerAction?: "import-scrubbed" | "repull-scrubbed";
  /**
   * The time bound of one FIF read, in milliseconds: the screen's (`FIF_READER_LIMITS.timeMs`)
   * unless a test names another. Past it the read refuses as `fif-time`, which a retry can clear.
   */
  fifReadTimeMs?: number;
}

/** Run `fn` over `items` with at most `limit` in flight, keeping order. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return out;
}

function countWords(words: string[]): string {
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  return [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([w, n]) => `${w} x${n}`)
    .join(", ");
}

/** The first header bytes of a file on disk; null when it cannot be opened or read. */
function readLocalHeader(path: string): Uint8Array | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const buf = new Uint8Array(EDF_HEADER_BYTES);
    const n = readSync(fd, buf, 0, EDF_HEADER_BYTES, 0);
    return buf.subarray(0, n);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** What the import's patch does to one header (`ImportHeaderChange`, shared with the re-pull planner). */
type HeaderChange = ImportHeaderChange;

/**
 * The import's patch of one header and its proof, as {@link importHeaderPatch} computes it (the
 * identifier scrub proven by `verifyScrub`, then, when `dates` is set, the date rule on the
 * scrubbed header proven by `verifyDateNormalization`). Null when it is not an EDF or BDF header.
 * A scrub that cannot be proven refuses with {@link ImportScrubRefused}; a date rule that faults
 * or cannot be proven leaves the dates (ADR 0090: a date never gates).
 */
function patchHeader(
  before: Uint8Array,
  dates: boolean,
): { header: Uint8Array; change: HeaderChange } | null {
  const patch = importHeaderPatch(before, dates);
  if (patch.ok) return { header: patch.header, change: patch.change };
  if (patch.reason === "not-edf") return null;
  throw new ImportScrubRefused("scrub-unverified", "a patched header failed its proof");
}

/**
 * Patch a recording on disk in place: only the first {@link EDF_HEADER_BYTES} bytes are written, the
 * patch is proven before it is written ({@link patchHeader}), and what is read back must be the proven
 * header byte for byte. Throws a refusal otherwise, or when the patch would change nothing.
 */
function patchInPlace(path: string, dates: boolean): void {
  // Never through a link: the write would land on the target, which is outside the dataset when
  // git tracks a link named like a recording.
  if (!isRegularFile(path)) {
    throw new ImportScrubRefused("scrub-unverified", "a header to patch is not a regular file");
  }
  const before = readLocalHeader(path);
  if (!before || before.length < EDF_HEADER_BYTES) {
    throw new ImportScrubRefused("scrub-unverified", "a header to patch could not be read back");
  }
  const patched = patchHeader(before, dates);
  if (!patched || (!patched.change.scrub && !patched.change.dates)) {
    throw new ImportScrubRefused("scrub-unverified", "a patched header failed its proof");
  }
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, patched.header, 0, EDF_HEADER_BYTES, 0);
  } finally {
    closeSync(fd);
  }
  const after = readLocalHeader(path);
  if (!after || Buffer.compare(Buffer.from(after), Buffer.from(patched.header)) !== 0) {
    throw new ImportScrubRefused("scrub-unverified", "a patched header failed its read-back");
  }
}

// ---------------------------------------------------------------------------------------
// FIF (ADR 0159)
// ---------------------------------------------------------------------------------------

/** Whether two patches write the same bytes at the same places. */
function sameRanges(a: readonly PatchRange[], b: readonly PatchRange[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (r, i) =>
        r.offset === b[i]?.offset &&
        Buffer.compare(Buffer.from(r.bytes), Buffer.from(b[i]?.bytes ?? [])) === 0,
    )
  );
}

/** A FIF read of upstream that failed: a read failure word, or a size that is not the key's. */
class FifUpstreamFailure extends Error {
  constructor(readonly failure: string) {
    super(failure);
    this.name = "FifUpstreamFailure";
  }
}

/**
 * Upstream's object as a range source for the FIF reader: ranged reads of the object the copy
 * would copy, each of which must state the object's size, and that size must be the key's
 * (`size`), as a header read must ({@link HeaderRead}).
 */
function upstreamFifSource(
  reader: UpstreamReader,
  source: UpstreamSource,
  size: number | null,
): RangeSource {
  let known = size;
  return {
    size: size ?? Number.POSITIVE_INFINITY,
    read: async (offset, length) => {
      if (known !== null && offset >= known) return new Uint8Array(0);
      const want = known === null ? length : Math.min(length, known - offset);
      const r = await reader.range(source, offset, want);
      if (!r.ok) throw new FifUpstreamFailure(r.failure);
      if (r.total === null) throw new FifUpstreamFailure("no-length");
      if (known === null) known = r.total;
      if (r.total !== known) throw new FifUpstreamFailure("size-mismatch");
      return r.bytes;
    },
  };
}

/**
 * What reading one FIF file decided: clean, a patch, unchecked, or a refusal. A refusal is
 * `retryable` only for the reader's time bound; every other word repeats on a retry.
 */
type FifJudgment =
  | { kind: "refused"; word: string; retryable: boolean }
  | { kind: "unchecked"; word: string }
  | { kind: "read"; ranges: PatchRange[]; change: HeaderChange };

/**
 * Only a corrupt or unread person field with no identified tag can be attested unchecked.
 */
function judgeFif(plan: FifPatchPlan): FifJudgment {
  if (plan.incomplete) {
    if (
      (plan.incomplete === "corrupt" || plan.incomplete === "person-field-unread") &&
      plan.tags.length === 0
    ) {
      return { kind: "unchecked", word: `fif-${plan.incomplete}` };
    }
    return {
      kind: "refused",
      word: `fif-${plan.incomplete}`,
      retryable: plan.incomplete === "time",
    };
  }
  if (plan.refused) return { kind: "refused", word: plan.refused, retryable: false };
  const dates = plan.dates?.ranges ?? [];
  return {
    kind: "read",
    ranges: [...plan.ranges, ...dates],
    change: {
      scrub: plan.ranges.length > 0,
      dates: dates.length > 0,
      datesLeft: plan.dates?.refused === true,
      datesUnproven: plan.dates?.refused === true,
    },
  };
}

/** A reader fault that is not a failed read of upstream: a defect, which a retry repeats. */
const FIF_READ_FAILED: FifJudgment = { kind: "refused", word: "fif-read-failed", retryable: false };

/** The same judgment: two paths of one key must give one patch, or one key would get two new keys. */
function sameJudgment(a: FifJudgment, b: FifJudgment): boolean {
  if (a.kind === "read" && b.kind === "read") return sameRanges(a.ranges, b.ranges);
  if (a.kind === "read" || b.kind === "read") return false;
  return a.kind === b.kind && a.word === b.word;
}

/**
 * Patch the import's private copy. Require the same plan on disk as on the upstream bytes and
 * read back every replacement. The date proof runs during planning, before any write.
 */
async function patchFifInPlace(
  abs: string,
  path: string,
  planned: readonly PatchRange[],
  normalizeDates: boolean,
  timeMs?: number,
) {
  if (!isRegularFile(abs)) {
    throw new ImportScrubRefused(
      "scrub-unverified",
      "a FIF recording to patch is not a regular file",
    );
  }
  const fd = openSync(abs, "r+");
  try {
    const size = lstatSync(abs).size;
    const src = fileRangeSource(fd, size);
    const plan = await planFifPatch(
      src,
      path,
      timeMs,
      normalizeDates ? "scrub-and-dates" : "scrub",
    );
    const judged = judgeFif(plan);
    if (judged.kind !== "read" || !sameRanges(judged.ranges, planned)) {
      throw new ImportScrubRefused(
        "scrub-unverified",
        "a downloaded FIF recording did not read as its upstream object did",
      );
    }
    const originals = await Promise.all(
      judged.ranges.map(async ({ offset, bytes }) => ({
        offset,
        bytes: await src.read(offset, bytes.length),
      })),
    );
    writePatchRanges(fd, judged.ranges, size);
    if (plan.ranges.length === 0) return;
    const proof = await proveFifPatch(
      {
        size,
        read: async (offset, length) =>
          overlayPatchRanges(await src.read(offset, length), offset, originals),
      },
      src,
      path,
      plan.ranges,
      normalizeDates,
    );
    if (!proof.ok) {
      throw new ImportScrubRefused("scrub-unverified", "a patched FIF recording failed its proof");
    }
  } finally {
    closeSync(fd);
  }
}

/** Read a FIF file on disk and judge it; null when it cannot be opened. */
async function judgeLocalFif(
  abs: string,
  path: string,
  normalizeDates: boolean,
  timeMs?: number,
): Promise<FifJudgment | null> {
  let fd: number;
  let size: number;
  try {
    fd = openSync(abs, "r");
    size = lstatSync(abs).size;
  } catch {
    return null;
  }
  try {
    return judgeFif(
      await planFifPatch(
        fileRangeSource(fd, size),
        path,
        timeMs,
        normalizeDates ? "scrub-and-dates" : "scrub",
      ),
    );
  } catch {
    return FIF_READ_FAILED;
  } finally {
    closeSync(fd);
  }
}

/** A git-held file has no download copy. Install its patch only when the whole copy verifies. */
async function patchGitHeldFif(
  abs: string,
  path: string,
  ranges: readonly PatchRange[],
  normalizeDates: boolean,
  timeMs?: number,
): Promise<void> {
  const original = lstatSync(abs);
  if (!original.isFile()) {
    throw new ImportScrubRefused("scrub-unverified", "a git-held FIF is not a regular file");
  }
  const scratch = mkdtempSync(join(dirname(abs), ".nemar-fif-"));
  const copy = join(scratch, "recording");
  try {
    copyFileSync(abs, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await patchFifInPlace(copy, path, ranges, normalizeDates, timeMs);
    const current = lstatSync(abs);
    if (
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.size !== original.size ||
      current.ctimeMs !== original.ctimeMs
    ) {
      throw new ImportScrubRefused("scrub-unverified", "a git-held FIF changed during its patch");
    }
    renameSync(copy, abs);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/**
 * Set a top-level string member of a JSON object's text, keeping every other byte: the member's
 * value is replaced where it is, or the member is appended before the closing brace, in the file's
 * own indentation. Returns null when the text is not a JSON object.
 */
export function setTopLevelString(text: string, key: string, value: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const literal = JSON.stringify(value);
  // Walk the top level, skipping strings and nested values by depth.
  const open = text.indexOf("{");
  let depth = 0;
  let i = open;
  let lastMemberEnd = -1;
  let found: { start: number; end: number } | null = null;
  const skipString = (j: number): number => {
    let k = j + 1;
    while (text[k] !== '"') k += text[k] === "\\" ? 2 : 1;
    return k + 1;
  };
  let close = -1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const end = skipString(i);
      if (depth === 1) {
        // A top-level key: what follows the colon is its value.
        let k = end;
        while (/\s/.test(text[k] as string)) k++;
        if (text[k] === ":") {
          const name = JSON.parse(text.slice(i, end)) as string;
          let v = k + 1;
          while (/\s/.test(text[v] as string)) v++;
          // The value's end: scan to the next comma or brace at this depth.
          let w = v;
          let d = 0;
          while (w < text.length) {
            const c = text[w];
            if (c === '"') {
              w = skipString(w);
              continue;
            }
            if (c === "{" || c === "[") d++;
            else if (c === "}" || c === "]") {
              if (d === 0) break;
              d--;
            } else if (c === "," && d === 0) break;
            w++;
          }
          let valueEnd = w;
          while (valueEnd > v && /\s/.test(text[valueEnd - 1] as string)) valueEnd--;
          if (name === key) found = { start: v, end: valueEnd };
          lastMemberEnd = valueEnd;
          i = w;
          continue;
        }
      }
      i = end;
      continue;
    }
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
    i++;
  }
  if (close < 0) return null;
  if (found) return `${text.slice(0, found.start)}${literal}${text.slice(found.end)}`;
  const indent = /\n([ \t]+)\S/.exec(text)?.[1];
  const member = `${JSON.stringify(key)}: ${literal}`;
  if (lastMemberEnd < 0) {
    return `${text.slice(0, open + 1)}${member}${text.slice(close)}`;
  }
  const sep = indent !== undefined ? `,\n${indent}` : ", ";
  return `${text.slice(0, lastMemberEnd)}${sep}${member}${text.slice(lastMemberEnd)}`;
}

/** A tracked path that is a regular file in the working tree (not a symlink, not missing). */
function isRegularFile(abs: string): boolean {
  try {
    return lstatSync(abs).isFile();
  } catch {
    return false;
  }
}

/**
 * Paths that differ from HEAD: tracked paths whose index or working-tree content changed (staged
 * or not, deletions included), and untracked paths `.gitignore` does not exclude, which a later
 * `git add` would take. From git's NUL-separated listings, so no path is quoted or split.
 */
async function changedSinceHead(datasetPath: string): Promise<string[]> {
  const listings = [
    ["git", "diff", "--name-only", "-z", "--no-renames", "HEAD", "--"],
    ["git", "ls-files", "--others", "--exclude-standard", "-z"],
  ];
  const out: string[] = [];
  for (const cmd of listings) {
    const r = await runCommand(cmd, { cwd: datasetPath });
    if (r.exitCode !== 0) throw new Error("git could not list the paths changed since HEAD");
    out.push(...r.stdout.split("\0").filter((p) => p !== ""));
  }
  return out;
}

async function stageAsGit(datasetPath: string, paths: string[]): Promise<void> {
  // `annex.largefiles=nothing`: these are git content (JSON, text, the ledger), and a plain `git add`
  // in an annexed repository can turn a file into an annex pointer whose content nothing uploads.
  // It holds for these paths because the inherited `.gitattributes` OpenNeuro writes (ADR 0060) has
  // no catch-all `annex.largefiles` rule and keeps JSON under 1 MB in git; an attribute outranks
  // this config, so a tree that annexed JSON by attribute would annex these too, and the scrub
  // commit would then fail to carry them, which `git commit` below reports.
  for (const chunk of chunkAddTargets(paths)) {
    const r = await runCommand(["git", "-c", "annex.largefiles=nothing", "add", "--", ...chunk], {
      cwd: datasetPath,
    });
    if (r.exitCode !== 0) throw new Error(`git add failed for ${chunk.length} scrubbed file(s)`);
  }
}

/**
 * The history hold an earlier import left on this tree: true when the ledger has an
 * `import-scrubbed` line that changed git-tracked content with no `history-rewritten` line after it
 * (a rewrite by ADR 0085's tools removes the originals). A ledger that cannot be read holds.
 */
function earlierHistoryHold(datasetPath: string): boolean {
  const path = join(datasetPath, LEDGER_REPO_PATH);
  if (!existsSync(path)) return false;
  let entries: ReturnType<typeof readLedger>;
  try {
    entries = readLedger(path);
  } catch {
    return true;
  }
  let hold = false;
  for (const e of entries) {
    if (e.action === "history-rewritten") hold = false;
    if (
      e.action === "import-scrubbed" &&
      ((e.counts.json_values_blanked ?? 0) > 0 || (e.counts.git_held_recordings_scrubbed ?? 0) > 0)
    ) {
      hold = true;
    }
  }
  return hold;
}

/**
 * Scrub a cloned tree before its first push (ADR 0089). See the module comment for what it changes.
 * Throws {@link ImportScrubRefused} for anything it cannot do safely; on success the scrub is one
 * commit (when anything changed), and the result says what the copy manifest must and must not hold.
 */
export async function scrubImportedTree(input: ImportScrubInput): Promise<ImportScrubResult> {
  try {
    return await scrubTree(input);
  } catch (err) {
    if (err instanceof ImportScrubRefused) throw err;
    throw new ImportScrubRefused("scrub-failed", describeError(err));
  }
}

async function scrubTree(input: ImportScrubInput): Promise<ImportScrubResult> {
  const { datasetPath } = input;
  const counts = zeroCounts();
  const allTracked = [...(await listTrackedPaths(datasetPath))].sort();
  const scope = input.scope;
  const tracked = scope ? allTracked.filter((p) => scope.has(p)) : allTracked;
  // A caller that names a scope must name every path it changed: the scrub reads only the scope,
  // so a changed path outside it would reach the commit unread (ADR 0111, decision 2).
  if (scope) {
    const outside = (await changedSinceHead(datasetPath)).filter((p) => !scope.has(p)).length;
    if (outside > 0) {
      throw new ImportScrubRefused(
        "scope-incomplete",
        `${outside} path(s) changed since HEAD, or untracked, are outside the scrub's scope`,
      );
    }
  }
  const annexedKeys = await listAnnexedKeys(datasetPath);
  const recordings = tracked.filter((p) => RECORDING_PATH.test(p));
  counts.recordings = recordings.length;
  counts.fif_recordings = recordings.filter(isFifPath).length;

  // A re-import's tree is the dataset NEMAR already holds, which may be public: no date is changed.
  const normalizeDates = !input.reimport;

  // 1. Read every header that can be read, and decide.
  const gitHeld: string[] = [];
  const upstream: Array<{ path: string; key: string; source: UpstreamSource }> = [];
  // Recording keys this run has seen the first bytes of (or that hold no bytes at all).
  const headerReadKeys = new Set<string>();
  const localFailures: string[] = [];
  for (const path of recordings) {
    const key = annexedKeys.get(path);
    if (key === undefined) {
      gitHeld.push(path);
      continue;
    }
    if (input.skipData) {
      counts.headers_not_read_skip_data++;
      continue;
    }
    if (annexKeyDeclaredSize(key) === 0) {
      // An empty file is no EDF header, and a ranged read of it answers 416.
      counts.headers_not_edf++;
      headerReadKeys.add(key);
      continue;
    }
    if (input.sourceOf) {
      // The caller names each key's source (an upstream re-pull: the pinned object, or a key NEMAR
      // already holds), so the whereis map is not read.
      const named = input.sourceOf(key);
      if (named === "held") counts.headers_not_read_nemar_held++;
      else if (named === null) counts.headers_not_read_no_source++;
      else upstream.push({ path, key, source: named });
      continue;
    }
    const url = input.keyUrlMap.get(key);
    if (url === undefined) {
      // No URL at all: no manifest entry, so the copy never copies this key. On a re-import it is
      // NEMAR's own key (a scrubbed or normalized copy), which the screen reads from NEMAR's bucket;
      // on a first import nothing can copy it, and finalize's tree gate refuses the dataset.
      if (input.reimport) counts.headers_not_read_nemar_held++;
      else counts.headers_not_read_no_source++;
      continue;
    }
    // A URL that is not an S3 endpoint is still copied, by the copy phase's curl fallback, so its
    // header is read at that same URL.
    const ref = parseS3Url(url);
    const source: UpstreamSource | null = ref
      ? { kind: "s3", ref }
      : /^https?:\/\//.test(url)
        ? { kind: "url", url }
        : null;
    if (!source) {
      localFailures.push("source-unsupported");
      continue;
    }
    upstream.push({ path, key, source });
  }

  const flaggedGitHeld: Array<{ path: string; change: HeaderChange; fif?: PatchRange[] }> = [];
  const unchecked: ScrubUncheckedRecording[] = [];
  const attestUnchecked = input.attestUnchecked === true;
  // FIF files that cannot be scrubbed, by fixed word: refused below, with retryable ones first.
  const fifRefused: string[] = [];
  const fifRetryable: string[] = [];
  const fifRefusal = (j: Extract<FifJudgment, { kind: "refused" }>) =>
    (j.retryable ? fifRetryable : fifRefused).push(j.word);
  const countDatesLeft = (change: HeaderChange) => {
    if (change.datesLeft) counts.headers_dates_left++;
    if (change.datesUnproven) counts.headers_dates_unproven++;
  };
  for (const path of gitHeld) {
    if (isFifPath(path)) {
      const judged = await judgeLocalFif(
        join(datasetPath, path),
        path,
        normalizeDates,
        input.fifReadTimeMs,
      );
      if (judged === null) {
        localFailures.push("local-unreadable");
        continue;
      }
      if (judged.kind === "refused") fifRefusal(judged);
      else if (judged.kind === "unchecked") {
        if (attestUnchecked) unchecked.push({ path, key: null, word: judged.word });
        else fifRefused.push(judged.word);
      } else {
        counts.headers_read++;
        countDatesLeft(judged.change);
        if (judged.ranges.length > 0) {
          flaggedGitHeld.push({ path, change: judged.change, fif: judged.ranges });
        }
      }
      continue;
    }
    const header = readLocalHeader(join(datasetPath, path));
    if (header === null) {
      localFailures.push("local-unreadable");
      continue;
    }
    counts.headers_read++;
    const patched = patchHeader(header, normalizeDates);
    if (patched === null) {
      counts.headers_not_edf++;
      continue;
    }
    countDatesLeft(patched.change);
    if (patched.change.scrub || patched.change.dates) {
      flaggedGitHeld.push({ path, change: patched.change });
    }
  }

  const fifUpstream = upstream.filter((u) => isFifPath(u.path));
  const edfUpstream = upstream.filter((u) => !isFifPath(u.path));
  const reads = await mapPool(edfUpstream, input.concurrency ?? 16, (u) =>
    input.reader.header(u.source),
  );
  const failures: string[] = [...localFailures];
  const sizeMismatches: string[] = [];
  const flaggedUpstream: Array<{
    path: string;
    key: string;
    source: UpstreamSource;
    size: number;
    change: HeaderChange;
    /** A FIF recording's patch, planned from upstream's bytes (ADR 0159). */
    fif?: PatchRange[];
  }> = [];
  reads.forEach((read, i) => {
    const u = edfUpstream[i] as (typeof upstream)[number];
    if (!read.ok) {
      failures.push(read.failure);
      return;
    }
    const size = annexKeyDeclaredSize(u.key);
    if (size !== null && read.total === null) {
      // The server did not say how big the object is, so nothing shows these bytes are the key's.
      failures.push("no-length");
      return;
    }
    if (size !== null && read.total !== size) {
      sizeMismatches.push(u.key);
      return;
    }
    counts.headers_read++;
    headerReadKeys.add(u.key);
    const patched = patchHeader(read.bytes, normalizeDates);
    if (patched === null) {
      counts.headers_not_edf++;
      return;
    }
    countDatesLeft(patched.change);
    if (patched.change.scrub || patched.change.dates) {
      flaggedUpstream.push({ ...u, size: size ?? 0, change: patched.change });
    }
  });

  // The FIF files, each read as far as the FIF reader reads it, by ranged reads of upstream.
  const fifReads = await mapPool(fifUpstream, input.concurrency ?? 16, async (u) => {
    const src = upstreamFifSource(input.reader, u.source, annexKeyDeclaredSize(u.key));
    try {
      const plan = await planFifPatch(
        src,
        u.path,
        input.fifReadTimeMs,
        normalizeDates ? "scrub-and-dates" : "scrub",
      );
      return { ok: true as const, judged: judgeFif(plan) };
    } catch (err) {
      if (err instanceof FifUpstreamFailure) return { ok: false as const, failure: err.failure };
      return { ok: true as const, judged: FIF_READ_FAILED };
    }
  });
  // One key at several paths is one object with one new key: every path must give the same patch
  // (the subject label is in the patch, so two subjects' paths of one file may not).
  const judgedByKey = new Map<string, Array<{ path: string; judged: FifJudgment }>>();
  fifReads.forEach((read, i) => {
    const u = fifUpstream[i] as (typeof upstream)[number];
    if (!read.ok) {
      if (read.failure === "size-mismatch") sizeMismatches.push(u.key);
      else failures.push(read.failure);
      return;
    }
    headerReadKeys.add(u.key);
    const { judged } = read;
    const entries = judgedByKey.get(u.key) ?? [];
    entries.push({ path: u.path, judged });
    judgedByKey.set(u.key, entries);
    if (judged.kind !== "read") return;
    counts.headers_read++;
    countDatesLeft(judged.change);
    if (judged.ranges.length > 0) {
      const size = annexKeyDeclaredSize(u.key) ?? 0;
      flaggedUpstream.push({ ...u, size, change: judged.change, fif: judged.ranges });
    }
  });
  // One word per key, not per path. A key one of whose reads ran out of time is judged again on
  // the retry, so it is not compared; otherwise its paths must agree, or it is one refusal.
  for (const [key, entries] of judgedByKey) {
    const first = entries[0].judged;
    const retry = entries.some(({ judged }) => judged.kind === "refused" && judged.retryable);
    if (retry) fifRetryable.push("fif-time");
    else if (entries.some(({ judged }) => !sameJudgment(first, judged))) {
      fifRefused.push("fif-labels-disagree");
    } else if (first.kind === "refused") fifRefusal(first);
    else if (first.kind === "unchecked") {
      if (attestUnchecked) {
        for (const { path } of entries) unchecked.push({ path, key, word: first.word });
      } else fifRefused.push(first.word);
    }
  }
  // The reader's time bound can clear on a retry: it refuses with the read failures.
  failures.push(...fifRetryable);

  // 2. Refuse what cannot be done safely, before a byte moves.
  if (failures.length > 0) {
    const upstreamOnly = failures.every((f) => f === "http-403" || f === "http-404");
    throw new ImportScrubRefused(
      "header-unreadable",
      `${failures.length} of ${recordings.length} recording header(s) could not be read: ${countWords(failures)}`,
      upstreamOnly,
    );
  }
  if (sizeMismatches.length > 0) {
    throw new ImportScrubRefused(
      "upstream-size-mismatch",
      `${sizeMismatches.length} upstream object(s) are not the size their annex key declares`,
    );
  }
  if (fifRefused.length > 0) {
    throw new ImportScrubRefused(
      "scrub-unverified",
      `${fifRefused.length} FIF recording(s) cannot be scrubbed in place or read to the end of their measurement info: ${countWords(fifRefused)}`,
    );
  }
  unchecked.sort((a, b) => a.path.localeCompare(b.path));
  counts.fif_unchecked = unchecked.length;
  // What the identifier scrub must do refuses when it cannot be done; what only the date rule would
  // do is left undone instead, because a date never gates (ADR 0090, ADR 0091).
  const scrubUpstream = flaggedUpstream.filter((f) => f.change.scrub);
  const scrubGitHeld = flaggedGitHeld.filter((f) => f.change.scrub);
  const flagged = scrubUpstream.length + scrubGitHeld.length;
  if (input.reimport && flagged > 0) {
    throw new ImportScrubRefused(
      "already-imported-unscrubbed",
      `${flagged} recording(s) in the dataset's own tree need a scrub; correct it with ADR 0085's procedure, not by re-importing`,
    );
  }
  const replaceable = (f: { key: string; size: number }) => ANNEX_KEY.test(f.key) && f.size > 0;
  if (scrubUpstream.some((f) => !replaceable(f))) {
    const n = scrubUpstream.filter((f) => !replaceable(f)).length;
    throw new ImportScrubRefused(
      "unsupported-key-backend",
      `${n} recording key(s) to replace are not SHA256E with a declared size`,
    );
  }
  const maxBytes = input.maxBytes ?? NORMALIZE_MAX_BYTES;
  const toDownload = scrubUpstream.reduce((n, f) => n + f.size, 0);
  const gitHeldData = input.unannexedData.reduce((n, f) => n + f.size, 0);
  if (toDownload + gitHeldData > maxBytes) {
    throw new ImportScrubRefused(
      "bound-exceeded",
      `${scrubUpstream.length} recording(s) to scrub, ${(toDownload / 1024 ** 3).toFixed(1)} GiB to download and ${(gitHeldData / 1024 ** 3).toFixed(1)} GiB of git-held data to upload, over the ${(maxBytes / 1024 ** 3).toFixed(1)} GiB bound; run on a host that can move them with --normalize-max-gb`,
    );
  }
  // A recording whose only change is its date: one whose key cannot be replaced keeps its date, and
  // the rest are downloaded all together or not at all, so which of them is set does not depend on
  // an order. (Git-held recordings move from this host whatever happens, so their dates are always
  // set; the bound is about what would be downloaded for a date alone.)
  const datesOnly = flaggedUpstream.filter((f) => !f.change.scrub);
  const datesReplaceable = datesOnly.filter(replaceable);
  counts.headers_dates_left += datesOnly.length - datesReplaceable.length;
  const datesBytes = datesReplaceable.reduce((n, f) => n + f.size, 0);
  const datesFit = toDownload + gitHeldData + datesBytes <= maxBytes;
  if (!datesFit) {
    counts.headers_dates_over_bound = datesReplaceable.length;
    counts.headers_dates_left += datesReplaceable.length;
  }
  const datesKept = new Set(datesFit ? datesReplaceable : []);
  const toFetch = flaggedUpstream.filter((f) => f.change.scrub || datesKept.has(f));
  const toPatch: typeof toFetch = [];
  // A header is about to change, and with it the sentence each provenance file must carry (ADR
  // 0085's for a scrub, ADR 0091's for a date). A scoped scrub can write only what is in its
  // scope, so a provenance file outside it refuses here: after the ranged header reads that decide
  // it, and before any recording is downloaded, rather than being committed without the sentence.
  // The rule counts a planned change, the safe side: a date-only recording whose download or hash
  // later fails would leave its header as it was, and the scrub has refused already.
  if (scope && (toFetch.length > 0 || flaggedGitHeld.length > 0)) {
    const left = [PROVENANCE_PATH, PROVENANCE_README_PATH].filter(
      (p) => !scope.has(p) && allTracked.includes(p),
    ).length;
    if (left > 0) {
      throw new ImportScrubRefused(
        "provenance-out-of-scope",
        `${left} provenance file(s) are outside the scope of a scrub that changes headers`,
      );
    }
  }

  // 3. Download, check, patch. Each download replaces the annex pointer at its path. A recording
  // the identifier scrub needs refuses on any failure; one whose only change is its date is left
  // with its upstream key, its date and its pointer, and the copy phase copies it as before.
  for (const f of toFetch) {
    const abs = join(datasetPath, f.path);
    const tmp = `${abs}.nemar-scrub-download`;
    const got = await input.reader.download(f.source, tmp);
    const patch = async () => {
      if (f.fif) await patchFifInPlace(tmp, f.path, f.fif, normalizeDates, input.fifReadTimeMs);
      else patchInPlace(tmp, normalizeDates);
    };
    if (!f.change.scrub) {
      const digest = ANNEX_KEY.exec(f.key)?.[2];
      let ok = got.ok && got.bytes === f.size && (await sha256OfFile(tmp)) === digest;
      if (ok) {
        try {
          await patch();
        } catch {
          ok = false;
        }
      }
      if (!ok) {
        rmSync(tmp, { force: true });
        counts.headers_dates_failed++;
        counts.headers_dates_left++;
        continue;
      }
      counts.bytes_downloaded += f.size;
      rmSync(abs, { force: true });
      renameSync(tmp, abs);
      toPatch.push(f);
      continue;
    }
    if (!got.ok) {
      throw new ImportScrubRefused(
        "header-unreadable",
        `a recording to scrub could not be downloaded: ${got.failure}`,
        got.failure === "http-403" || got.failure === "http-404",
      );
    }
    const digest = ANNEX_KEY.exec(f.key)?.[2];
    if (got.bytes !== f.size || (await sha256OfFile(tmp)) !== digest) {
      rmSync(tmp, { force: true });
      throw new ImportScrubRefused(
        "content-mismatch",
        "a downloaded recording does not hash to the key it was downloaded for",
      );
    }
    counts.bytes_downloaded += got.bytes;
    await patch();
    rmSync(abs, { force: true });
    renameSync(tmp, abs);
    toPatch.push(f);
  }
  const patchedGitHeld: typeof flaggedGitHeld = [];
  for (const f of flaggedGitHeld) {
    const abs = join(datasetPath, f.path);
    if (f.fif) {
      try {
        await patchGitHeldFif(abs, f.path, f.fif, normalizeDates, input.fifReadTimeMs);
      } catch (error) {
        if (f.change.scrub) throw error;
        counts.headers_dates_failed++;
        counts.headers_dates_left++;
        continue;
      }
    } else patchInPlace(abs, normalizeDates);
    patchedGitHeld.push(f);
  }
  counts.headers_scrubbed = flagged;
  counts.git_held_recordings_scrubbed = scrubGitHeld.length;
  const gitHeldDates = patchedGitHeld.filter((f) => f.change.dates).length;
  counts.headers_dates_normalized = toPatch.filter((f) => f.change.dates).length + gitHeldDates;
  counts.git_held_recordings_dates_normalized = gitHeldDates;

  // 4. Annex the patched recordings as SHA256E and upload them, with the location-log proof.
  const items: ImportManifestItem[] = [];
  const replacedKeys = new Set<string>();
  const handledPaths = new Set<string>();
  const toStage: string[] = [];
  const gitHeldPaths = patchedGitHeld.map((f) => f.path);
  const annexTargets: Array<{ path: string; size: number }> = [
    ...toPatch.map((f) => ({ path: f.path, size: f.size })),
    ...(input.skipData
      ? []
      : gitHeldPaths.map((p) => ({ path: p, size: lstatSync(join(datasetPath, p)).size }))),
  ];
  if (input.skipData) toStage.push(...gitHeldPaths);
  if (annexTargets.length > 0) {
    if (!input.upload) throw new Error("scrubbed recordings need an upload strategy");
    let data: Awaited<ReturnType<typeof normalizeUnannexedData>>;
    try {
      data = await normalizeUnannexedData({
        datasetPath,
        files: annexTargets,
        remoteName: input.remoteName,
        bucket: input.bucket,
        nemarId: input.nemarId,
        maxBytes,
        upload: input.upload,
        backend: "SHA256E",
      });
    } catch (err) {
      // Its messages name up to three paths and quote git-annex's stderr: never repeated here.
      throw new ImportScrubRefused(
        "upload-failed",
        `${annexTargets.length} scrubbed recording(s) could not be annexed or uploaded: ${describeError(err)}`,
      );
    }
    items.push(...data.items);
    for (const p of gitHeldPaths) handledPaths.add(p);
    const newKeyOf = new Map(data.files.map((f) => [f.path, f.key]));
    const keymap: Record<string, string> = {};
    for (const f of toPatch) {
      const newKey = newKeyOf.get(f.path);
      if (!newKey || !ANNEX_KEY.test(newKey) || newKey === f.key) {
        throw new ImportScrubRefused("scrub-unverified", "a scrubbed recording has no new key");
      }
      keymap[f.key] = newKey;
      replacedKeys.add(f.key);
    }
    counts.upstream_keys_replaced = replacedKeys.size;

    // 5. Retire the replaced keys the way ADR 0085's annex-registry does, and prove it from the log.
    if (replacedKeys.size > 0) {
      let retired: Awaited<ReturnType<typeof annexRegistry>>;
      try {
        retired = await annexRegistry({
          repo: datasetPath,
          keymap,
          remoteUuids: [],
          execute: true,
        });
      } catch (err) {
        throw new ImportScrubRefused(
          "retire-failed",
          `the git-annex branch could not be updated: ${describeError(err)}`,
        );
      }
      const newKeys = new Set(Object.values(keymap)).size;
      if (
        retired.oldStillHeld !== 0 ||
        retired.oldDead !== retired.oldKeys ||
        retired.deadRefused !== 0 ||
        retired.newPresent !== newKeys
      ) {
        throw new ImportScrubRefused(
          "retire-failed",
          `${retired.oldKeys - retired.oldDead} of ${retired.oldKeys} replaced key(s) not recorded dead, ${newKeys - retired.newPresent} new key(s) not recorded at the remote`,
        );
      }
    }
  }

  // 6. Blank identifier-keyed values in inline JSON.
  for (const path of tracked) {
    if (!JSON_PATH.test(path)) continue;
    if (annexedKeys.has(path)) {
      counts.json_files_annexed++;
      continue;
    }
    const abs = join(datasetPath, path);
    if (!isRegularFile(abs) || lstatSync(abs).size > MAX_JSON_BYTES) {
      counts.json_files_unread++;
      continue;
    }
    let result: ReturnType<typeof blankIdentifierJsonKeys>;
    try {
      result = blankIdentifierJsonKeys(readFileSync(abs));
    } catch (err) {
      if (err instanceof JsonBlankUnverified) {
        throw new ImportScrubRefused("scrub-unverified", "a blanked JSON file failed its proof");
      }
      throw err;
    }
    if (result.status === "unreadable") {
      counts.json_files_unread++;
      continue;
    }
    counts.json_files_read++;
    if (result.status === "blanked" && result.bytes) {
      writeFileSync(abs, result.bytes);
      toStage.push(path);
      counts.json_files_blanked++;
      counts.json_values_blanked += result.blanked;
    }
  }

  // 6b. On a first import, set the dated `acq_time` values of inline scans tables to 1 January
  // (ADR 0091), at the head of the tree, as the JSON above is blanked there.
  if (normalizeDates) {
    for (const path of tracked) {
      if (!SCANS_TABLE_PATH.test(path)) continue;
      if (annexedKeys.has(path)) {
        counts.scans_tables_annexed++;
        continue;
      }
      const abs = join(datasetPath, path);
      if (!isRegularFile(abs) || lstatSync(abs).size > MAX_SCANS_TABLE_BYTES) {
        counts.scans_tables_unread++;
        continue;
      }
      // A table that cannot be read, or whose result cannot be proven, keeps its dates: a date
      // never refuses an import. A failed write below does refuse, because it leaves the tree torn.
      let result: ReturnType<typeof normalizeScansTableDates>;
      try {
        result = normalizeScansTableDates(readFileSync(abs));
      } catch {
        result = { status: "unreadable", values: 0 };
      }
      if (result.status === "unreadable") {
        counts.scans_tables_unread++;
        continue;
      }
      counts.scans_tables_read++;
      if (result.status === "normalized" && result.bytes) {
        writeFileSync(abs, result.bytes);
        toStage.push(path);
        counts.scans_tables_normalized++;
        counts.scans_values_normalized += result.values;
      }
    }
  }

  // 7. Images and documents: counted for the record, left for the screen and a person.
  counts.images_or_documents_held = scanPaths(tracked).filter(
    (f) => f.kind === "image-or-document-file",
  ).length;

  const changed =
    counts.headers_scrubbed > 0 ||
    counts.headers_dates_normalized > 0 ||
    counts.json_values_blanked > 0 ||
    counts.scans_values_normalized > 0 ||
    counts.fif_unchecked > 0;
  const now = input.now ?? new Date();
  const date = now.toISOString().slice(0, 10);

  // 8. The provenance file and README say the headers changed (ADR 0085's sentences, and ADR 0091's
  // for a date), because their checksums describe the upstream files.
  const headerChange: ProvenanceChange | null =
    counts.headers_scrubbed > 0
      ? counts.headers_dates_normalized > 0
        ? "scrubbed-and-dates-set"
        : "scrubbed-in-place"
      : counts.headers_dates_normalized > 0
        ? "dates-set"
        : null;
  if (headerChange !== null) {
    const provenance = join(datasetPath, PROVENANCE_PATH);
    if (tracked.includes(PROVENANCE_PATH) && isRegularFile(provenance)) {
      const text = readFileSync(provenance, "utf8");
      const bom = text.charCodeAt(0) === 0xfeff ? String.fromCharCode(0xfeff) : "";
      const next = setTopLevelString(
        text.slice(bom.length),
        PROVENANCE_NOTE_KEY,
        provenanceNote(date, headerChange),
      );
      if (next !== null) {
        writeFileSync(provenance, `${bom}${next}`);
        toStage.push(PROVENANCE_PATH);
        counts.provenance_annotated = 1;
      } else {
        counts.provenance_malformed++;
      }
    } else if (tracked.includes(PROVENANCE_PATH)) {
      counts.provenance_not_annotated++;
    }
    const readme = join(datasetPath, PROVENANCE_README_PATH);
    if (tracked.includes(PROVENANCE_README_PATH) && isRegularFile(readme)) {
      const note = provenanceReadmeNote(date, headerChange);
      const text = readFileSync(readme, "utf8");
      if (!text.endsWith(note)) {
        writeFileSync(readme, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${note}`);
        toStage.push(PROVENANCE_README_PATH);
      }
      counts.provenance_readme_annotated = 1;
    } else if (tracked.includes(PROVENANCE_README_PATH)) {
      counts.provenance_not_annotated++;
    }
  }

  let attestationReadmeToRename: string | undefined;
  const uncheckedWords = new Map<string, number>();
  for (const { word } of unchecked) uncheckedWords.set(word, (uncheckedWords.get(word) ?? 0) + 1);
  if (counts.fif_unchecked > 0) {
    const note = uncheckedFifNote(uncheckedWords);
    const noteLine = Buffer.from(`\n${note}\n`);
    // Prefer the README publication already recognizes. For other spellings, annotate the
    // upstream file and let Prepare's metadata commit carry the rename for publication.
    const candidates = tracked.filter(
      (path) => /^README(\.(md|txt|rst))?$/i.test(path) && isRegularFile(join(datasetPath, path)),
    );
    if (tracked.includes("README.md") && !candidates.includes("README.md")) {
      throw new ImportScrubRefused(
        "scrub-unverified",
        "the attestation README could not be annotated",
      );
    }
    const exact = PUBLISH_README_ORDER.find((path) => candidates.includes(path));
    const decision =
      exact === undefined ? decideReadme(candidates) : { kind: "kept" as const, path: exact };
    const readme =
      decision.kind === "renamed"
        ? decision.from
        : decision.kind === "kept"
          ? decision.path
          : undefined;
    const content = readme === undefined ? undefined : readFileSync(join(datasetPath, readme));
    const utf16 =
      content !== undefined &&
      content.length >= 2 &&
      [0xfffe, 0xfeff].includes(content.readUInt16BE(0));
    if (readme !== undefined && content !== undefined && !content.includes(0x00) && !utf16) {
      if (!content.includes(noteLine)) {
        writeFileSync(
          join(datasetPath, readme),
          appendUncheckedFifNote(content, note).subarray(content.length),
          { flag: "a" },
        );
        toStage.push(readme);
      }
      if (exact === undefined) attestationReadmeToRename = readme;
    } else if (exact !== undefined) {
      throw new ImportScrubRefused(
        "scrub-unverified",
        "the attestation README could not be annotated",
      );
    } else {
      const stub = readmeProvenanceStub(`ds${input.nemarId.slice(2)}`, input.openNeuroDoi ?? null);
      writeFileSync(
        join(datasetPath, "README.md"),
        appendUncheckedFifNote(Buffer.from(stub), note),
        { flag: "wx" },
      );
      toStage.push("README.md");
    }

    if (tracked.includes(PROVENANCE_PATH)) {
      const provenance = join(datasetPath, PROVENANCE_PATH);
      const text = isRegularFile(provenance) ? readFileSync(provenance, "utf8") : "";
      const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
      const next = setTopLevelString(text.slice(bom.length), PROVENANCE_UNCHECKED_KEY, note);
      if (next === null) {
        throw new ImportScrubRefused(
          "scrub-unverified",
          "the attestation provenance could not be written",
        );
      }
      writeFileSync(provenance, `${bom}${next}`);
      toStage.push(PROVENANCE_PATH);
    }
  }

  // 9. The ledger line and the commit.
  let committed = false;
  if (changed) {
    const envActor = process.env.GITHUB_ACTOR;
    const actor = input.actor ?? (envActor && ACTOR.test(envActor) ? envActor : IMPORT_SCRUB_ACTOR);
    appendLedger(join(datasetPath, LEDGER_REPO_PATH), {
      version: 1,
      at: now.toISOString(),
      dataset: input.nemarId,
      action: input.ledgerAction ?? "import-scrubbed",
      versions: [],
      counts: {
        ...counts,
        ...Object.fromEntries(
          [...uncheckedWords].map(([word, count]) => [
            `fif_unchecked_${word.replaceAll("-", "_")}`,
            count,
          ]),
        ),
      },
      scanner: IMPORT_SCANNER_ID,
      verification: unchecked.length > 0 ? "none" : "scanner-clean+payload-identical",
      actor,
    });
    toStage.push(LEDGER_REPO_PATH);
    await stageAsGit(datasetPath, toStage);
    const body = [
      `Recording headers scrubbed: ${counts.headers_scrubbed} (identification fields only; signal bytes unchanged).`,
      `Acquisition dates set to 1 January of their year: ${counts.headers_dates_normalized} recording header(s), ${counts.scans_values_normalized} scans table value(s) in ${counts.scans_tables_normalized} file(s).`,
      `JSON values blanked: ${counts.json_values_blanked} in ${counts.json_files_blanked} file(s).`,
      `Images and documents left for review: ${counts.images_or_documents_held}.`,
      `Recorded in ${LEDGER_REPO_PATH}.`,
    ].join("\n");
    // Only the scrub's own paths: prepare has staged other changes by now (root metadata it
    // un-annexed), and they belong to the commits that describe them, not to this one. Passed in
    // a file, NUL-separated, because there can be more than one command line holds; the file is
    // private (a path can be the identifier) and removed at once.
    const paths = [...new Set([...toStage, ...annexTargets.map((t) => t.path)])];
    const specDir = mkdtempSync(join(tmpdir(), "nemar-scrub-pathspec-"));
    const specFile = join(specDir, "paths");
    writeFileSync(specFile, `${paths.join("\0")}\0`, { mode: 0o600 });
    try {
      const commit = await runCommand(
        [
          "git",
          "-c",
          "annex.largefiles=nothing",
          "commit",
          "-m",
          "Privacy correction on import (ADR 0089)",
          "-m",
          body,
          `--pathspec-from-file=${specFile}`,
          "--pathspec-file-nul",
        ],
        { cwd: datasetPath },
      );
      if (commit.exitCode !== 0) throw new Error("could not commit the import scrub");
    } finally {
      rmSync(specDir, { recursive: true, force: true });
    }
    committed = true;
  }

  return {
    counts,
    unchecked,
    attestationReadmeToRename,
    items,
    replacedKeys,
    handledPaths,
    historyHoldsOriginals:
      counts.json_values_blanked > 0 ||
      counts.git_held_recordings_scrubbed > 0 ||
      (input.reimport && earlierHistoryHold(datasetPath)),
    headerReadKeys,
    committed,
  };
}

// ---------------------------------------------------------------------------------------
// The copy manifest
// ---------------------------------------------------------------------------------------

export interface RestrictedManifest {
  items: ImportManifestItem[];
  /** Entries dropped because the committed tree does not name their key. */
  droppedNotInTree: number;
  /** Entries dropped because the git-annex branch records their key as dead. */
  droppedDead: number;
}

/**
 * Cut the copy manifest to what the committed tree names (ADR 0089).
 *
 * The manifest is built from upstream's whereis, which describes upstream's tree, not the one this
 * prepare pushes: a re-import resets onto the dataset's own `main`, and the scrub replaces keys. An
 * entry the tree does not name is dropped, and so is one whose key the git-annex branch records as
 * dead (the purge list ADR 0085's tooling and this importer write). A replaced key still named by
 * the tree refuses. Duplicate entries are kept once.
 */
export async function restrictManifestToTree(
  datasetPath: string,
  items: ImportManifestItem[],
  replacedKeys: ReadonlySet<string>,
): Promise<RestrictedManifest> {
  try {
    return await restrictToTree(datasetPath, items, replacedKeys);
  } catch (err) {
    if (err instanceof ImportScrubRefused) throw err;
    throw new ImportScrubRefused("scrub-failed", describeError(err));
  }
}

async function restrictToTree(
  datasetPath: string,
  items: ImportManifestItem[],
  replacedKeys: ReadonlySet<string>,
): Promise<RestrictedManifest> {
  const treeKeys = new Set((await listAnnexedKeys(datasetPath)).values());
  const stillNamed = [...replacedKeys].filter((k) => treeKeys.has(k)).length;
  if (stillNamed > 0) {
    throw new ImportScrubRefused(
      "old-key-still-named",
      `${stillNamed} replaced key(s) are still named by the tree`,
    );
  }
  const unique = new Map<string, ImportManifestItem>();
  for (const item of items) if (!unique.has(item.key)) unique.set(item.key, item);
  const inTree = [...unique.values()].filter((it) => treeKeys.has(it.key));
  const droppedNotInTree = unique.size - inTree.length;
  const logs = await locationLogs(
    datasetPath,
    inTree.map((it) => it.key),
  );
  const kept = inTree.filter((_it, i) => !isDead(logs[i] ?? ""));
  return { items: kept, droppedNotInTree, droppedDead: inTree.length - kept.length };
}

// ---------------------------------------------------------------------------------------
// The step as prepare runs it
// ---------------------------------------------------------------------------------------

/**
 * Refuse unless every recording a copy would bring from upstream had its header read by this run:
 * an item of `items` that is not a local upload and whose key `tree` (path -> key, as
 * `listAnnexedKeys` lists it) names at a recording path must be in `headerReadKeys`. The closing
 * check counts a judged key, including a refused or unchecked one, as read for this purpose.
 * Exported so an upstream re-pull, which copies by key too, closes its scrub with the same rule.
 */
export function assertCopiedRecordingsRead(
  items: readonly ImportManifestItem[],
  tree: ReadonlyMap<string, string>,
  headerReadKeys: ReadonlySet<string>,
): void {
  const recordingKeys = new Set(
    [...tree].filter(([p]) => RECORDING_PATH.test(p)).map(([, k]) => k),
  );
  const unread = items.filter(
    (it) => !isLocallyUploaded(it) && recordingKeys.has(it.key) && !headerReadKeys.has(it.key),
  ).length;
  if (unread > 0) {
    throw new ImportScrubRefused(
      "header-unreadable",
      `${unread} recording(s) in the copy manifest whose header this run did not read`,
    );
  }
}

export interface PreparedTree {
  scrub: ImportScrubResult;
  normalized: NormalizeImportResult;
  /** The copy manifest: upstream entries plus local ones, cut to the committed tree. */
  manifest: RestrictedManifest;
  privacy: ImportPrivacyRecord;
}

/**
 * The scrub, then ADR 0060's annex-policy step, then the manifest cut, in the order prepare runs
 * them (`prepareImport` calls this and only adds its own reporting). Exported as one unit so the
 * order and the hand-offs between the three are what the tests drive.
 */
export async function prepareImportedTreeForCopy(args: {
  datasetPath: string;
  nemarId: string;
  bucket: string;
  remoteName: string;
  keyUrlMap: Map<string, string>;
  /** Manifest entries for the upstream keys, as `buildManifestItems` made them. */
  upstreamItems: ImportManifestItem[];
  unannexedData: Array<{ path: string; size: number }>;
  reimport: boolean;
  /** A previously pushed prepare can still be an unreleased first import. */
  retryingFirstImport?: boolean;
  openNeuroDoi?: string | null;
  skipData: boolean;
  nemarLocationLog?: NemarLocationLog;
  maxBytes?: number;
  reader: UpstreamReader;
  upload: UploadStrategy;
  now?: Date;
  actor?: string;
  /** {@link ImportScrubInput.fifReadTimeMs}. */
  fifReadTimeMs?: number;
}): Promise<PreparedTree> {
  const scrub = await scrubImportedTree({
    datasetPath: args.datasetPath,
    nemarId: args.nemarId,
    keyUrlMap: args.keyUrlMap,
    unannexedData: args.unannexedData,
    reimport: args.reimport,
    skipData: args.skipData,
    attestUnchecked: !args.reimport || args.retryingFirstImport ? true : undefined,
    openNeuroDoi: args.openNeuroDoi,
    maxBytes: args.maxBytes,
    reader: args.reader,
    upload: args.upload,
    remoteName: args.remoteName,
    bucket: args.bucket,
    now: args.now,
    actor: args.actor,
    fifReadTimeMs: args.fifReadTimeMs,
  });
  const normalized = await normalizeImportedTree({
    datasetPath: args.datasetPath,
    nemarId: args.nemarId,
    bucket: args.bucket,
    remoteName: args.remoteName,
    unannexedData: args.unannexedData.filter((f) => !scrub.handledPaths.has(f.path)),
    upstreamKeys: new Set(args.keyUrlMap.keys()),
    carryOverUnaccountedKeys: args.reimport && !args.skipData,
    nemarLocationLog: args.nemarLocationLog,
    upload: args.upload,
    maxBytes: args.maxBytes,
  });
  const manifest = args.skipData
    ? { items: [], droppedNotInTree: 0, droppedDead: 0 }
    : await restrictManifestToTree(
        args.datasetPath,
        [...args.upstreamItems, ...scrub.items, ...normalized.items],
        scrub.replacedKeys,
      );
  // The closing check: every recording the copy phase will copy from upstream had its header read
  // by this run. Nothing above should break it; if something does, refuse rather than copy unread.
  let tree: Map<string, string>;
  try {
    tree = await listAnnexedKeys(args.datasetPath);
  } catch (err) {
    throw new ImportScrubRefused("scrub-failed", describeError(err));
  }
  assertCopiedRecordingsRead(manifest.items, tree, scrub.headerReadKeys);
  const unchecked = scrub.unchecked.map((recording) => ({
    ...recording,
    key: recording.key ?? tree.get(recording.path) ?? null,
  }));
  return {
    scrub: { ...scrub, unchecked },
    normalized,
    manifest,
    privacy: { version: 1, historyHoldsOriginals: scrub.historyHoldsOriginals },
  };
}
