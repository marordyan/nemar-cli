/**
 * `runZarrDownload`: write a dataset's Zarr serving copy into `<root>/<id>/zarr/<version>/`.
 *
 * The guarantees (ADR 0185 decisions 5 and 6), each held by one mechanism:
 *  - a final path never holds a partial or unverified file: every object is fetched to
 *    `.nemar/tmp/`, checked, and renamed ({@link fetchObject}, `fs-safe.ts`);
 *  - nothing is written in place, and a verified file is read-only (`fs-safe.ts`);
 *  - completion flags never claim more than is on disk, and are cleared before any repair starts
 *    (`manifest.ts`; {@link ManifestWriter.invalidate} is awaited before a replacement is fetched);
 *  - one downloader per dataset per data root (`lock.ts`), recovered automatically only when
 *    its owner is provably dead on this machine.
 *
 * The run: fetch `index.json` (in memory; nothing is written until the lock is held), take the
 * lock, write `index.json`, then plan: fetch every selected store's `zarr.json` documents (into
 * the folder) and derive its objects, checking what is already on disk against its records.
 * Then size the run (a bound, and a sampled estimate only when the bound cannot settle it) and
 * hand the figures to `beforeDownload`, which may decline (the metadata stays: a valid
 * metadata-only download). Then fetch, store by store with level 0 before views, `jobs` objects
 * at a time.
 *
 * The outcome follows ADR 0005: only positive evidence of absence (a recording that `index.json`
 * lists under `failures` or `pending`, a 404) makes a run `partial`; a transport, permission or
 * disk fault makes it `failed` whatever the counts. A store that was re-converted during the run
 * is `inconsistent`, and the run is `partial` with a note to run again.
 */

import { createHash } from "node:crypto";
import {
  constants,
  type Stats,
  accessSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  type DownloadManifest,
  MANIFEST_PATH,
  type StoreObjectRecord,
  ZarrKeyDerivationError,
  ZarrManifestVersionError,
  parseDownloadManifest,
  zarrVersionId,
} from "../../../shared/contract/zarr-download.js";
import {
  DATASET_ID_RE,
  type ZarrIndex,
  zarrIndexLegacySchema,
  zarrIndexSchema,
} from "../../../shared/contract/zarr-index.js";
import { MAX_CONCURRENCY, isRetryableStatus } from "../file-download.js";
import { DataRootError, ensureWritableDataRoot } from "../zarr-data-root.js";
import {
  checkHost,
  createPublicFetcher,
  isPlainHttpBase,
  readBodyCapped,
  resolveBases,
} from "../zarr-engine/http.js";
import { acceptsAbsentFill } from "./absent.js";
import {
  type DownloadFetcher,
  type FetchObjectResult,
  type IndexCheck,
  cleanEtag,
  fetchObject,
  headObject,
  isPlainMd5Etag,
  producerMd5,
} from "./fetch-object.js";
import {
  FsSafeError,
  type LinkFunction,
  claimPath,
  copyIntoPlace,
  errorCode,
  linkErrorScope,
  linkIntoPlace,
  md5OfFile,
  removeWithRetry,
  writeBytesAtomic,
  writeJsonAtomic,
} from "./fs-safe.js";
import { type DownloadLock, type LockOwner, acquireDownloadLock, shellQuote } from "./lock.js";
import { ManifestWriter } from "./manifest.js";
import {
  type MissingRecording,
  type ResolvedSelection,
  type RunSelection,
  ZarrSelectionError,
  planStore,
  resolveSelection,
} from "./plan.js";
import { StoreRecordSet } from "./records.js";
import {
  SPACE_MARGIN,
  type SizeReport,
  boundSettles,
  estimateSize,
  formatBytes,
  freeBytesOf,
  probeHardLinks,
  sizeBound,
} from "./size.js";
import { type ObjectKind, type PlannedObject, type StorePlan, scopeOf } from "./types.js";
import {
  type ManifestRead,
  cleanRetired,
  freedSpace,
  isWhole,
  listLocalVersions,
  namesRecordings,
  pruneVerdict,
  readManifest,
  retireVersion,
  runSelectionOfManifest,
  sameSelection,
  selectionGiven,
  shapeOfRun,
  shapesOfManifest,
  unionSelections,
  widenLevel,
} from "./versions.js";

export type ZarrDownloadErrorKind =
  | "data-root"
  | "index-not-found"
  | "index-unavailable"
  | "index-invalid"
  | "legacy-index"
  | "manifest-newer"
  /** The dataset was re-converted: the version in progress can no longer be completed. */
  | "reconverted"
  /** A newer version exists and the run was not `--update`. */
  | "newer-available"
  /** The version's manifest carries `superseded_by`: never resumed. */
  | "superseded"
  /** `--resume` with a selection other than the recorded one. */
  | "selection-differs"
  | "nothing-to-resume"
  | "nothing-to-update";

/** A run that cannot start: nothing was written (the index is read in memory first). */
export class ZarrDownloadError extends Error {
  constructor(
    message: string,
    readonly kind: ZarrDownloadErrorKind,
  ) {
    super(message);
    this.name = "ZarrDownloadError";
  }
}

/** The most `index.json` a run reads into memory. */
const MAX_INDEX_BYTES = 512 * 1024 * 1024;
/** Failures in a row, with no success between, after which the run stops: the network is gone. */
const MAX_CONSECUTIVE_FAILURES = 25;

export interface RetryTuning {
  attempts?: number;
  backoffMs?: number;
  connectMs?: number;
  stallMs?: number;
}

/** What the user asked of a re-run: `run` (a plain run), `resume` or `update`. */
export type RunMode = "run" | "resume" | "update";

/** What `--prune` is about to delete, handed to `confirmPrune`. */
export interface PrunePlan {
  newVersion: string;
  /** Versions that will be deleted, with the space each frees (files shared by hard link with
   *  the new version, or any version that stays, free nothing and are not counted). */
  versions: Array<{ version: string; dir: string; bytesFreed: number }>;
  /** Versions that stay, and why. */
  kept: Array<{ version: string; reason: string }>;
  totalBytesFreed: number;
}

export interface ZarrDownloadOptions {
  datasetId: string;
  /** Absolute data root. */
  root: string;
  /** The dataset's own folder, when it is not `<root>/<id>` (`-o X`: X is the dataset folder; it
   *  is created and checked itself, and `root` is not touched). The copy goes to `<datasetDir>/zarr/<version>/` and the lock and
   *  other bookkeeping to `<datasetDir>/.nemar/`. Absolute. */
  datasetDir?: string;
  selection: RunSelection;
  level0Only: boolean;
  /** `--no-data`: `index.json`, the `zarr.json` objects and `events.parquet` only. */
  metadataOnly: boolean;
  /** Concurrent requests; clamped to 16. Default 4. */
  jobs?: number;
  /** `false` for `--no-verify`: the MD5 is not compared, the size still is. */
  verify: boolean;
  /** Injected so a test can take the Windows rename and delete paths on any machine. */
  platform?: NodeJS.Platform;
  /** The fetcher; default the credential-free public fetcher (https, or loopback http). */
  fetch?: DownloadFetcher;
  /** Where `<id>/zarr/index.json` is read; default from the environment and account. */
  zarrBase?: string;
  /** What the lock shows another run; default this process's command line. */
  command?: string;
  /** Replaces fields of the lock's owner (a test's way to look like another process). */
  lockOwner?: Partial<LockOwner>;
  /** Free bytes on the data root; default `statfs`. A test injects a small figure. */
  freeBytes?: () => number | null | Promise<number | null>;
  /** `resume` continues the version in progress (refused when the dataset was re-converted);
   *  `update` moves to the current version, reusing unchanged stores of the newest older one;
   *  a plain `run` behaves as `resume` when the version is unchanged. Default `run`. */
  mode?: RunMode;
  /** `--verify-local`: re-hash every file on disk against its record. */
  verifyLocal?: boolean;
  /** `--verify-remote`: HEAD every file and compare its ETag with the record. */
  verifyRemote?: boolean;
  /** `--update --prune`: delete older versions the new one covers, once it is complete. */
  prune?: boolean;
  /** Asked before anything is deleted; false (or no function) keeps every version. */
  confirmPrune?: (plan: PrunePlan) => boolean | Promise<boolean>;
  /** The hard-link function, injected like `platform` so a test can make a link fail. */
  link?: LinkFunction;
  /** Called with the size figures before anything is fetched; false declines. The metadata
   *  fetched for planning stays on disk. */
  beforeDownload?: (report: SizeReport) => boolean | Promise<boolean>;
  retry?: RetryTuning;
  /** Milliseconds between writes of a store's records (default 1000). */
  recordFlushMs?: number;
}

export type StoreState = "pending" | "in_progress" | "complete" | "failed" | "inconsistent";

export interface ReuseReport {
  /** The older version stores were reused from; null when none was considered. */
  fromVersion: string | null;
  storesChecked: number;
  storesReused: number;
  /** Stores whose check found a changed object: fetched whole. */
  storesRejected: string[];
  /** HEAD requests the reuse checks made. */
  headRequests: number;
  filesLinked: number;
  bytesLinked: number;
  filesCopied: number;
  bytesCopied: number;
  /** Reused files whose copy did not match its record: fetched instead. */
  copiesRejected: number;
  /** The first error that made links fail (`EXDEV`, `EMLINK`, ...), or null. */
  linkFailure: string | null;
  /** When copies did not fit the free space: the extra bytes they need. */
  extraSpaceNeeded: number | null;
}

export interface VerificationReport {
  local: { requested: boolean; filesChecked: number; filesBad: number };
  remote: {
    requested: boolean;
    filesChecked: number;
    filesBad: number;
    /** Files that could not be compared (no recorded ETag, or no answer). */
    filesUnchecked: number;
  };
  /** Damaged files that other version folders share by hard link: those versions may be
   *  damaged too, and are not touched. */
  sharedDamage: Array<{ file: string; versions: string[] }>;
}

export interface PruneReport {
  requested: boolean;
  /** False when nothing could be deleted (see `kept`) or the user declined. */
  ran: boolean;
  declined: boolean;
  removed: Array<{ version: string; bytesFreed: number }>;
  kept: Array<{ version: string; reason: string }>;
  bytesFreed: number;
  /** Retired folders whose deletion did not finish (they are retried by the next run). */
  retiredRemaining: string[];
}

export interface ZarrDownloadReport {
  datasetId: string;
  mode: RunMode;
  /** The older version the run moved from (`--update`), when there was one. */
  previousVersion: string | null;
  /** The older version this run marked `superseded_by` the new one. */
  supersededVersion: string | null;
  reuse: ReuseReport;
  verification: VerificationReport;
  prune: PruneReport | null;
  /** Recorded parts of the selection that no longer match anything in the new index. */
  skippedSelections: SkippedSelection[];
  /** Retired folders an earlier prune left, removed by this run, and what is still there. */
  retired: { cleaned: number; remaining: string[] };
  versionId: string;
  versionDir: string;
  /** `declined` when `beforeDownload` said no: the metadata is on disk, no data was fetched. */
  outcome: "complete" | "partial" | "failed" | "declined";
  /** The manifest's status, measured against the selection. */
  status: DownloadManifest["status"];
  filesFetched: number;
  filesSkipped: number;
  /** Chunk keys accepted as never written (403, a compatibility heuristic, see `absent.ts`):
   *  recorded with size 0, no file on disk, and read as the fill value. Counted whether they
   *  were found in this run or trusted from an earlier one. */
  absentFillKeys: number;
  bytesFetched: number;
  bytesSkipped: number;
  /** Metadata objects (`index.json`, `events.parquet`, every `zarr.json`) written this run, and
   *  their bytes. Kept apart from `filesFetched`, which counts data objects only, so that a
   *  `--no-data` run is not reported as fetching nothing. */
  metadataFilesFetched: number;
  metadataBytesFetched: number;
  /** The stores this run processed (not the whole kept selection). */
  stores: Array<{ zarr: string; state: StoreState; level0_complete: boolean }>;
  /** Stores of the kept selection that this run did not process (a filtered `--update`). */
  notInThisRun: number;
  /** This run worked at a shallower level than the kept selection (`--update --level0-only` or
   *  `--no-data` over a deeper one), so the version stays in progress. */
  workNarrower: boolean;
  /** Recordings this run's selection covers that `index.json` lists as failed or pending. */
  missingRecordings: MissingRecording[];
  /** One per object or store that could not be completed, each naming it. */
  errors: string[];
  inconsistentStores: string[];
  hadInfrastructureFailure: boolean;
  outOfSpace: boolean;
  /** What the user should do next, in plain words. */
  notes: string[];
  size: SizeReport | null;
}

// ---------------------------------------------------------------------------
// index.json
// ---------------------------------------------------------------------------

interface FetchedIndex {
  bytes: Uint8Array;
  doc: ZarrIndex;
  etag: string | null;
  lastModified: string | null;
}

const loopbackIndexSchema = zarrIndexSchema.extend({
  contract_base: z.string(),
  data_base: z.string(),
  events_parquet: z.string().optional(),
});

const md5Of = (bytes: Uint8Array): string => createHash("md5").update(bytes).digest("hex");

async function fetchIndex(
  fetch: DownloadFetcher,
  url: string,
  datasetId: string,
  zarrBase: string,
  retry: RetryTuning,
): Promise<FetchedIndex> {
  const attempts = Math.max(1, retry.attempts ?? 3);
  let detail = "the request failed";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await Bun.sleep((retry.backoffMs ?? 250) * 2 ** (attempt - 2));
    let response: Response;
    try {
      response = await fetch(url, { headers: { "Accept-Encoding": "identity" } });
    } catch (err) {
      detail =
        err instanceof Error && /refused/.test(err.message)
          ? "connection refused"
          : "network error";
      continue;
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      throw new ZarrDownloadError(
        `${datasetId} has no Zarr serving copy (its index.json answers 404).`,
        "index-not-found",
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      detail = `HTTP ${response.status}`;
      if (isRetryableStatus(response.status)) continue;
      break;
    }
    const body = await readBodyCapped(response, MAX_INDEX_BYTES).catch(() => null);
    if (body === null) {
      detail = "the body could not be read";
      continue;
    }
    if (body.exceeded) {
      throw new ZarrDownloadError(
        `${datasetId}'s index.json is over ${MAX_INDEX_BYTES} bytes.`,
        "index-invalid",
      );
    }
    const etag = cleanEtag(response.headers.get("etag"));
    if (isPlainMd5Etag(etag) && md5Of(body.bytes) !== (etag as string).toLowerCase()) {
      detail = "the bytes received do not match the ETag";
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(body.bytes));
    } catch {
      throw new ZarrDownloadError(`${datasetId}'s index.json is not JSON.`, "index-invalid");
    }
    // The schema demands https bases; a Zarr base that is plain http to loopback (a test's
    // stand-in) relaxes that for the bases, which are checked against the host policy below.
    const schema = isPlainHttpBase(zarrBase) ? loopbackIndexSchema : zarrIndexSchema;
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      if (zarrIndexLegacySchema.safeParse(json).success) {
        throw new ZarrDownloadError(
          `${datasetId}'s Zarr copy is an older format and cannot be downloaded yet; it is re-converted over time.`,
          "legacy-index",
        );
      }
      throw new ZarrDownloadError(
        `${datasetId}'s index.json is not a Zarr index.`,
        "index-invalid",
      );
    }
    const doc = parsed.data as ZarrIndex;
    if (doc.dataset_id !== datasetId) {
      throw new ZarrDownloadError(
        `index.json for ${datasetId} names dataset ${doc.dataset_id}.`,
        "index-invalid",
      );
    }
    for (const field of ["data_base", "contract_base"] as const) {
      const check = checkHost(doc[field]);
      if (!check.ok) {
        throw new ZarrDownloadError(
          `index.json ${field} is not allowed: ${check.reason}`,
          "index-invalid",
        );
      }
      if (check.url.protocol === "http:" && !isPlainHttpBase(zarrBase)) {
        throw new ZarrDownloadError(
          `index.json ${field} is plain http, but the Zarr base is https.`,
          "index-invalid",
        );
      }
    }
    return {
      bytes: body.bytes,
      doc,
      etag,
      lastModified: response.headers.get("last-modified"),
    };
  }
  throw new ZarrDownloadError(
    `index.json for ${datasetId} could not be fetched (${detail}).`,
    "index-unavailable",
  );
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** An object that could not be fetched, thrown out of planning to stop the store. */
class ObjectFailure extends Error {
  constructor(readonly result: Exclude<FetchObjectResult, { status: "ok" }>) {
    super(result.reason);
  }
}

/** A chunk of an older version that this version takes over: linked, or copied. */
interface ReuseItem {
  obj: PlannedObject;
  record: StoreObjectRecord;
  /** The file in the older version's folder. */
  source: string;
}

interface StoreCtx {
  zarr: string;
  path: string;
  updated_utc?: string;
  records: StoreRecordSet;
  plan?: StorePlan;
  /** Chunk objects not on disk with a trusted record. */
  todo: PlannedObject[];
  /** Chunks taken over from the older version (they count as outstanding like `todo`). */
  reuse: ReuseItem[];
  /** Bytes of `reuse` not done yet. */
  reuseRemaining: number;
  /** True once a per-file link failure made this store's remaining reused files copies. */
  copyStore: boolean;
  /** Objects a check found bad: never trusted again this run, always fetched. */
  force: Set<string>;
  outstanding0: number;
  outstanding: number;
  level0Marked: boolean;
  level0Failed: boolean;
  /** The manifest had this store `complete` when the run began (after any demotion for a
   *  deeper kept level), and this run has found nothing wrong with it since. A narrower-level
   *  run leaves such a store `complete`. */
  wasComplete: boolean;
  failure: { kind: "failed" | "inconsistent"; reason: string } | null;
  chain: Promise<void>;
}

const lstatOrNull = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

const isoMtime = (st: { mtimeMs: number }): string => new Date(st.mtimeMs).toISOString();

const md5File = md5OfFile;

/** Chunks HEADed to check a reused store whose arrays carry no digests (ADR 0185 decision 6). */
const STORE_SAMPLE = 3;

const SPACE_CODES = new Set(["ENOSPC", "EDQUOT", "EFBIG"]);

const encodeKey = (key: string): string => key.split("/").map(encodeURIComponent).join("/");

/** Remove what an earlier run that was killed left in any version folder's `.nemar/tmp/`. The
 *  dataset lock is held, so no other downloader is writing there. */
function clearStaleTemporaryFiles(datasetDir: string): void {
  const zarrDir = join(datasetDir, "zarr");
  if (!existsSync(zarrDir)) return;
  for (const entry of readdirSync(zarrDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const tmp = join(zarrDir, entry.name, ".nemar", "tmp");
    if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
  }
}

function loadPreviousManifest(versionDir: string): DownloadManifest | null {
  const path = join(versionDir, MANIFEST_PATH);
  if (!existsSync(path)) return null;
  try {
    return parseDownloadManifest(JSON.parse(readFileSync(path, "utf8")));
  } catch (err) {
    if (err instanceof ZarrManifestVersionError) {
      throw new ZarrDownloadError(err.message, "manifest-newer");
    }
    // Unreadable: every file on disk is re-hashed against its records instead.
    return null;
  }
}

/** Create `dir` if needed and check it is writable; the error names the `-o` folder. */
function ensureWritableFolder(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
    if (!statSync(dir).isDirectory())
      throw new DataRootError(`${dir} (the -o folder) is not a directory.`);
    accessSync(dir, constants.W_OK);
  } catch (err) {
    if (err instanceof DataRootError) throw err;
    throw new DataRootError(
      `Cannot use ${dir} (the -o folder): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

interface VersionDecision {
  /** The newest older version folder: where `--update` reuses stores from (and may supersede). */
  previous: { version: string; dir: string; read: ManifestRead } | null;
  /** The KEPT selection (K): every part the dataset folder has been asked for, and its level. It
   *  only grows (a plain re-run or `--update` adds what it names; nothing narrows it). */
  selections: RunSelection[];
  level0Only: boolean;
  metadataOnly: boolean;
  /** What THIS run processes (W): K, except for an `--update` that names recordings (only
   *  those) or a level flag (K's recordings at that level). */
  work: { selections: RunSelection[]; level0Only: boolean; metadataOnly: boolean };
  /** Every other version folder (prune candidates). */
  others: string[];
}

/** The command that moves a dataset to its current version (every path shell-quoted). */
function updateCommand(
  datasetId: string,
  root: string,
  datasetDir: string,
  explicitDir: boolean,
): string {
  return `nemar zarr download ${datasetId} --update ${
    explicitDir ? `-o ${shellQuote(datasetDir)}` : `--data-root ${shellQuote(root)}`
  }`;
}

/**
 * Which version this run continues or builds, and with which selection: the rules of plan 3.3.
 * Reads only. Throws {@link ZarrDownloadError} (nothing is written) when resuming is impossible:
 *  1. the live version is not the one in progress (the dataset was re-converted);
 *  4. a manifest is from a newer nemar;
 *  5. `--resume` with a selection other than the recorded one;
 *  6. the version's manifest says `superseded_by`.
 * (2, an index that answers 404, and 3, an index that cannot be fetched, are raised where the
 * index is read.)
 */
function decideVersion(args: {
  mode: RunMode;
  datasetId: string;
  datasetDir: string;
  explicitDir: boolean;
  root: string;
  versionId: string;
  selection: RunSelection;
  level0Only: boolean;
  metadataOnly: boolean;
}): VersionDecision {
  const { mode, datasetId, datasetDir, versionId } = args;
  const hint = updateCommand(datasetId, args.root, datasetDir, args.explicitDir);
  // With -o there is no saved root to fall back on: no terminal means --yes for the questions.
  const yesNote = args.explicitDir ? " Without a terminal, add --yes." : "";
  const existing = listLocalVersions(datasetDir);
  // Only versions OLDER than the live one are reuse sources or prune candidates: a newer folder
  // (after the dataset was rolled back) is never touched.
  const others = existing.filter((v) => v < versionId);
  const readOf = (v: string): ManifestRead => readManifest(join(datasetDir, "zarr", v));
  const newer = (read: ManifestRead): void => {
    if (read.kind === "newer") throw new ZarrDownloadError(read.message, "manifest-newer");
  };
  const givenShape = shapeOfRun(args.selection, args.level0Only, args.metadataOnly);
  const target = existing.includes(versionId) ? readOf(versionId) : null;
  if (target) newer(target);
  if (target?.kind === "ok" && target.manifest.superseded_by) {
    throw new ZarrDownloadError(
      `${versionId} was superseded by ${target.manifest.superseded_by} (the dataset was re-converted while it was incomplete) and is never resumed. Run \`${hint}\` to download the newer version, reusing what is unchanged.${yesNote}`,
      "superseded",
    );
  }
  // A folder newer than the live version is never resumed or touched; name it so --resume's refusal is not puzzling.
  const newest = existing.filter((v) => v > versionId).at(-1);
  const newerNote = newest
    ? ` This folder has ${newest}, which is newer than the live version ${versionId} and is left as it is.`
    : "";
  const latest = others.length > 0 ? (others[others.length - 1] as string) : null;
  const previous =
    latest === null
      ? null
      : { version: latest, dir: join(datasetDir, "zarr", latest), read: readOf(latest) };
  if (previous) newer(previous.read);
  const keep = (): Pick<VersionDecision, "previous" | "others"> => ({ previous, others });
  /** K and W the same: the run does what is kept. */
  const same = (
    selections: RunSelection[],
    level: { level0Only: boolean; metadataOnly: boolean },
  ): VersionDecision => ({
    ...keep(),
    selections,
    level0Only: level.level0Only,
    metadataOnly: level.metadataOnly,
    work: { selections, level0Only: level.level0Only, metadataOnly: level.metadataOnly },
  });
  const asGiven = (): VersionDecision => same([args.selection], args);
  const recorded = (read: ManifestRead): VersionDecision | null => {
    if (read.kind !== "ok") return null;
    const r = runSelectionOfManifest(read.manifest);
    return same(r.selections, r);
  };

  if (mode === "update") {
    if (target === null && previous === null) {
      throw new ZarrDownloadError(
        `There is no earlier download of ${datasetId} in ${datasetDir} to update. Run it without --update to download ${versionId}.`,
        "nothing-to-update",
      );
    }
    // No recordings named: the selection recorded in the version being continued, or in the one
    // being moved from, applies to the new index again. Recordings named: they are ADDED to that
    // selection (it never narrows), and only they are processed in this run.
    const base =
      target?.kind === "ok" ? target : (previous?.read ?? ({ kind: "missing" } as const));
    const decided = recorded(base);
    if (namesRecordings(givenShape)) {
      if (!decided) return asGiven();
      return {
        ...keep(),
        selections: unionSelections(decided.selections, args.selection),
        ...widenLevel(decided, args),
        work: {
          selections: [args.selection],
          level0Only: args.level0Only,
          metadataOnly: args.metadataOnly,
        },
      };
    }
    if (decided) {
      // A level flag alone keeps the recorded recordings: the kept level widens, never narrows,
      // and this run works at the flag's level.
      if (!(args.level0Only || args.metadataOnly)) return decided;
      return {
        ...decided,
        ...widenLevel(decided, args),
        work: {
          selections: decided.selections,
          level0Only: args.level0Only,
          metadataOnly: args.metadataOnly,
        },
      };
    }
    if (target === null) {
      throw new ZarrDownloadError(
        `The manifest of ${latest} in ${datasetDir} is missing or unreadable, so what to update is not known. Name the recordings with --subjects and the other filters, or links.`,
        "nothing-to-update",
      );
    }
    return asGiven();
  }

  // Resume, and a plain re-run: both continue the folder of the live version.
  if (target === null) {
    if (latest === null) {
      if (mode === "resume") {
        throw new ZarrDownloadError(
          `There is no download of ${datasetId} in ${datasetDir} to resume.${newerNote} Run it without --resume to start one.`,
          "nothing-to-resume",
        );
      }
      return asGiven(); // a first download
    }
    const read = (previous as NonNullable<typeof previous>).read;
    const finished =
      read.kind === "ok" &&
      (read.manifest.status === "complete" || read.manifest.status === "partial");
    if (!finished) {
      throw new ZarrDownloadError(
        `${datasetId} was re-converted since this download started: the live version is ${versionId}, but ${latest} in ${datasetDir} is not complete, and the objects of ${latest} that were not downloaded no longer exist. Nothing was changed. Run \`${hint}\` to download ${versionId}, reusing the unchanged parts of ${latest}.${yesNote}`,
        "reconverted",
      );
    }
    throw new ZarrDownloadError(
      `A newer version of ${datasetId} is available: ${versionId} (this folder has ${latest}). Nothing was downloaded. Run \`${hint}\` to move to it, reusing what is unchanged.${yesNote}`,
      "newer-available",
    );
  }
  if (mode === "resume" && target.kind === "ok") {
    const was = shapesOfManifest(target.manifest);
    if (selectionGiven(givenShape) && !was.some((w) => sameSelection(givenShape, w))) {
      throw new ZarrDownloadError(
        `--resume continues the selection recorded in ${versionId} only, and the selection given here differs from it. Nothing was changed. To add recordings, leave out --resume, or use --update with the filters.`,
        "selection-differs",
      );
    }
    return recorded(target) ?? asGiven();
  }
  if (mode === "run" && target.kind === "ok") {
    // A plain re-run ADDS its selection to the recorded one (ADR 0185 decision 4): the union of
    // the two, no filters meaning the whole dataset, and a level that widens and never narrows.
    const r = runSelectionOfManifest(target.manifest);
    const level = widenLevel(r, args);
    return same(unionSelections(r.selections, args.selection), level);
  }
  return asGiven();
}

/** A recorded part of the selection that no longer resolves, and why. */
export interface SkippedSelection {
  selection: string;
  reason: string;
}

/** A selection in words, for a note: `subjects=sub-05`, a path or link, or the whole dataset. */
function describeSelection(sel: RunSelection): string {
  const bits = [...Object.entries(sel.filters).filter(([, v]) => v !== undefined && v !== "")].map(
    ([k, v]) => `${k}=${v}`,
  );
  bits.push(...(sel.prefixes ?? []), ...(sel.stores ?? []));
  return bits.length > 0 ? bits.join(", ") : "the whole dataset";
}

/**
 * Resolve every part of a selection and unite the stores (index order) and the missing ones.
 * A part given on this command line (`given`, the same object) that matches nothing fails the
 * run, so a typo never passes silently. A RECORDED part that no longer resolves (a subject
 * removed upstream) is skipped and reported, as long as another part matches; when none does,
 * the first error is raised.
 *
 * `unionSelections` absorbs a given part into a recorded whole-dataset part, so `given` may not
 * be among `parts`. It is then resolved on its own, only as a check, so a typo still fails the
 * run; that result is not used.
 */
function resolveUnion(
  index: ZarrIndex,
  parts: RunSelection[],
  given: RunSelection,
): { resolved: ResolvedSelection; kept: RunSelection[]; skipped: SkippedSelection[] } {
  if (!parts.includes(given) && !isWhole(given)) resolveSelection(index, given);
  if (parts.length === 1) {
    return {
      resolved: resolveSelection(index, parts[0] as RunSelection),
      kept: parts,
      skipped: [],
    };
  }
  const results: ResolvedSelection[] = [];
  const kept: RunSelection[] = [];
  const skipped: SkippedSelection[] = [];
  let firstError: unknown;
  for (const part of parts) {
    try {
      results.push(resolveSelection(index, part));
      kept.push(part);
    } catch (err) {
      if (!(err instanceof ZarrSelectionError)) throw err;
      if (part === given) throw err;
      firstError ??= err;
      skipped.push({ selection: describeSelection(part), reason: err.message });
    }
  }
  if (results.length === 0) throw firstError;
  const wanted = new Set(results.flatMap((r) => r.stores.map((st) => st.zarr)));
  const missing = new Map(results.flatMap((r) => r.missing).map((m) => [m.path, m]));
  return {
    resolved: {
      stores: index.stores.filter((st) => wanted.has(st.zarr)),
      missing: [...missing.values()],
    },
    kept,
    skipped,
  };
}

export async function runZarrDownload(options: ZarrDownloadOptions): Promise<ZarrDownloadReport> {
  const { datasetId, root, verify } = options;
  const mode: RunMode = options.mode ?? "run";
  const link: LinkFunction | undefined = options.link;
  const platform = options.platform ?? process.platform;
  const jobs = Math.max(1, Math.min(options.jobs ?? 4, MAX_CONCURRENCY));
  const retry = options.retry ?? {};
  const fetcher: DownloadFetcher = options.fetch ?? (createPublicFetcher() as DownloadFetcher);
  if (!DATASET_ID_RE.test(datasetId)) {
    throw new ZarrDownloadError(`"${datasetId}" is not a NEMAR dataset id.`, "index-invalid");
  }
  if (!isAbsolute(root)) throw new DataRootError(`The data root must be absolute (got "${root}").`);

  const zarrBase = options.zarrBase ?? resolveBases().zarrBase;
  const indexUrl = `${zarrBase.replace(/\/+$/, "")}/${datasetId}/zarr/index.json`;
  // With a dataset folder (`-o`), that folder is the dataset folder; the data root is not used.
  const datasetDir = options.datasetDir ?? join(root, datasetId);
  const localVersions = (): string[] => listLocalVersions(datasetDir);
  let index: FetchedIndex;
  try {
    index = await fetchIndex(fetcher, indexUrl, datasetId, zarrBase, retry);
  } catch (err) {
    // Cases 2 and 3 of plan 3.3: with a download already in the folder, say it was left alone.
    if (err instanceof ZarrDownloadError && localVersions().length > 0) {
      if (err.kind === "index-not-found") {
        throw new ZarrDownloadError(
          `${err.message} The folder ${datasetDir} was left as it is.`,
          err.kind,
        );
      }
      if (err.kind === "index-unavailable") {
        throw new ZarrDownloadError(
          `${err.message} The live version cannot be known, so nothing was changed.`,
          err.kind,
        );
      }
    }
    throw err;
  }
  const versionId = zarrVersionId(index.doc);
  const dataBase = index.doc.data_base.endsWith("/")
    ? index.doc.data_base
    : `${index.doc.data_base}/`;
  const indexLastModifiedMs = index.lastModified ? Date.parse(index.lastModified) : undefined;
  const decision = decideVersion({
    mode,
    datasetId,
    datasetDir,
    explicitDir: options.datasetDir !== undefined,
    root,
    versionId,
    selection: options.selection,
    level0Only: options.level0Only,
    metadataOnly: options.metadataOnly,
  });
  // K, the kept selection (recorded in the manifest and measured by `status`), and W, what this
  // run processes. They differ only for an `--update` that names recordings or a level.
  const keptLevel = { level0Only: decision.level0Only, metadataOnly: decision.metadataOnly };
  const {
    resolved: keptResolved,
    kept: matchedSelections,
    skipped: skippedSelections,
  } = resolveUnion(index.doc, decision.selections, options.selection);
  const workIsKept = decision.work.selections === decision.selections;
  const resolved = workIsKept
    ? keptResolved
    : resolveUnion(index.doc, decision.work.selections, options.selection).resolved;
  const { level0Only, metadataOnly } = decision.work;
  const depthOf = (l: { level0Only: boolean; metadataOnly: boolean }): number =>
    l.metadataOnly ? 0 : l.level0Only ? 1 : 2;
  const levelOfManifest = (m: DownloadManifest) => ({
    level0Only: m.selection.level0_only,
    metadataOnly: m.selection.metadata_only === true,
  });
  const workNarrower = depthOf(decision.work) < depthOf(keptLevel);
  const workStores = new Set(resolved.stores.map((st) => st.zarr));
  const notInThisRun = keptResolved.stores.filter((st) => !workStores.has(st.zarr)).length;
  const runSelection = matchedSelections[matchedSelections.length - 1] as RunSelection;

  // With a dataset folder (`-o`), that folder is what must exist, be writable and be measured:
  // its parent may be unwritable (`-o /mnt/bigdisk`) or on another filesystem.
  if (options.datasetDir !== undefined) ensureWritableFolder(options.datasetDir);
  else ensureWritableDataRoot(root);
  const versionDir = join(datasetDir, "zarr", versionId);

  const lock: DownloadLock = await acquireDownloadLock({
    // The lock lives at <root>/<name>/.nemar/, which is <datasetDir>/.nemar/ for either layout.
    root: dirname(datasetDir),
    datasetId: basename(datasetDir),
    ...(options.datasetDir !== undefined ? { folder: datasetDir } : {}),
    command: (options.command ?? process.argv.slice(1).join(" ")).slice(0, 500),
    ...(options.lockOwner ? { owner: options.lockOwner } : {}),
  });
  let closeRecords: () => Promise<void> = async () => undefined;
  try {
    return await withLock();
  } finally {
    // Nothing may write once the lock is gone: no pending record write, none running.
    await closeRecords();
    lock.release();
  }

  async function withLock(): Promise<ZarrDownloadReport> {
    clearStaleTemporaryFiles(datasetDir);
    // What an earlier prune could not finish deleting is retried by every writing run.
    const retired = await cleanRetired(datasetDir, platform);
    const previous = loadPreviousManifest(versionDir);
    const verifyLocal = options.verifyLocal === true;
    const verifyRemote = options.verifyRemote === true;
    const reuse: ReuseReport = {
      fromVersion: null,
      storesChecked: 0,
      storesReused: 0,
      storesRejected: [],
      headRequests: 0,
      filesLinked: 0,
      bytesLinked: 0,
      filesCopied: 0,
      bytesCopied: 0,
      copiesRejected: 0,
      linkFailure: null,
      extraSpaceNeeded: null,
    };
    const verification: VerificationReport = {
      local: { requested: verifyLocal, filesChecked: 0, filesBad: 0 },
      remote: { requested: verifyRemote, filesChecked: 0, filesBad: 0, filesUnchecked: 0 },
      sharedDamage: [],
    };
    let supersededVersion: string | null = null;
    // Stores of the older version that this one may take over: its index says which stores it
    // had and when each was last converted.
    const reuseSource = ((): {
      version: string;
      dir: string;
      updatedOf: Map<string, string>;
    } | null => {
      const p = decision.previous;
      if (p === null) return null;
      try {
        const doc = JSON.parse(readFileSync(join(p.dir, "index.json"), "utf8")) as {
          stores?: Array<{ zarr?: unknown; updated_utc?: unknown }>;
        };
        const updatedOf = new Map<string, string>();
        for (const st of doc.stores ?? []) {
          if (typeof st.zarr === "string" && typeof st.updated_utc === "string") {
            updatedOf.set(st.zarr, st.updated_utc);
          }
        }
        return { version: p.version, dir: p.dir, updatedOf };
      } catch {
        return null; // no index of the older version: nothing can be reused from it
      }
    })();
    if (reuseSource) reuse.fromVersion = reuseSource.version;
    const otherVersions = decision.others;

    const abort = new AbortController();
    const errors: string[] = [];
    // Skipped recorded selections are reported in report.skippedSelections, not repeated here.
    const notes: string[] = [];
    const counters = {
      filesFetched: 0,
      filesSkipped: 0,
      absentFillKeys: 0,
      bytesFetched: 0,
      bytesSkipped: 0,
      metadataFilesFetched: 0,
      metadataBytesFetched: 0,
    };
    let hadInfra = false;
    let outOfSpace = false;
    let consecutiveFailures = 0;
    const stop = (reason: string): void => {
      if (!abort.signal.aborted) {
        notes.push(reason);
        abort.abort();
      }
    };

    const filters = Object.fromEntries(
      Object.entries(runSelection.filters).filter(([, v]) => v !== undefined),
    );
    const manifest = new ManifestWriter(
      versionDir,
      {
        datasetId,
        versionId,
        updated_utc: index.doc.updated_utc,
        source_commit: index.doc.source_commit,
        selection: {
          filters,
          stores: keptResolved.stores.map((s) => s.zarr),
          level0_only: keptLevel.level0Only,
          ...(runSelection.links ? { links: runSelection.links } : {}),
          // Every part of the kept selection, each as given (a part that matches nothing in this
          // index stays: it is reported each run and comes back if the recording does), so
          // `--update` can re-resolve every one against a newer index.
          parts: decision.selections.map((sel) => ({
            ...(sel.stores && sel.stores.length > 0 ? { stores: sel.stores } : {}),
            filters: Object.fromEntries(
              Object.entries(sel.filters).filter(([, v]) => v !== undefined),
            ),
            ...(sel.prefixes && sel.prefixes.length > 0 ? { prefixes: sel.prefixes } : {}),
            ...(sel.links ? { links: sel.links } : {}),
          })),
          // Recorded so `--resume` can compare and `--update` can re-resolve a BIDS path too.
          ...(runSelection.prefixes && runSelection.prefixes.length > 0
            ? { prefixes: runSelection.prefixes }
            : {}),
          ...(keptLevel.metadataOnly ? { metadata_only: true } : {}),
        },
        previous,
      },
      platform,
    );
    // `status` is measured against K: its unavailable recordings.
    manifest.setMissingRecordings(keptResolved.missing.length);
    // A flag never claims more than is on disk: a kept level deeper than the one this folder
    // was recorded at means a store's `complete` no longer holds (its views, or its level-0
    // data, are not all there). Cleared, and written, before anything is fetched, linked or
    // copied; `level0_complete` stays as it is.
    if (previous !== null && depthOf(keptLevel) > depthOf(levelOfManifest(previous))) {
      manifest.demoteComplete();
    }

    await writeBytesAtomic(versionDir, "index.json", index.bytes, platform);
    counters.metadataFilesFetched++;
    counters.metadataBytesFetched += index.bytes.length;

    const claimed = new Map<string, string>();
    const stores: StoreCtx[] = resolved.stores.map((s) => ({
      zarr: s.zarr,
      path: s.path,
      ...(s.updated_utc ? { updated_utc: s.updated_utc } : {}),
      records: StoreRecordSet.load(versionDir, s.zarr, platform, options.recordFlushMs),
      todo: [],
      reuse: [],
      reuseRemaining: 0,
      copyStore: false,
      force: new Set<string>(),
      outstanding0: 0,
      outstanding: 0,
      level0Marked: false,
      level0Failed: false,
      wasComplete: manifest.get(s.zarr)?.state === "complete",
      failure: null,
      chain: Promise.resolve(),
    }));
    closeRecords = async () => {
      await Promise.all(stores.map((c) => c.records.close()));
    };
    for (const ctx of stores) {
      manifest.update(ctx.zarr, {
        ...(ctx.updated_utc ? { updated_utc: ctx.updated_utc } : {}),
        ...(manifest.get(ctx.zarr) ? {} : { state: "pending" as const }),
      });
    }
    await manifest.commit();

    const urlOf = (fullKey: string): string => `${dataBase}${encodeKey(fullKey)}`;
    const common = () => ({
      fetch: fetcher,
      versionDir,
      verify,
      platform,
      ...(indexLastModifiedMs !== undefined && !Number.isNaN(indexLastModifiedMs)
        ? { indexLastModifiedMs }
        : {}),
      recheckIndex,
      signal: abort.signal,
      ...(retry.attempts !== undefined ? { attempts: retry.attempts } : {}),
      ...(retry.backoffMs !== undefined ? { backoffMs: retry.backoffMs } : {}),
      ...(retry.connectMs !== undefined ? { connectMs: retry.connectMs } : {}),
      ...(retry.stallMs !== undefined ? { stallMs: retry.stallMs } : {}),
    });

    /** A conditional GET of `index.json`: has the dataset been re-converted since we read it? */
    async function recheckIndex(): Promise<IndexCheck> {
      try {
        const headers: Record<string, string> = { "Accept-Encoding": "identity" };
        if (index.etag) headers["If-None-Match"] = `"${index.etag}"`;
        const response = await fetcher(indexUrl, { headers });
        if (response.status === 304) return "unchanged";
        if (response.status === 404 || response.status === 403) {
          await response.body?.cancel().catch(() => undefined);
          return "changed";
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return "unknown";
        }
        const etag = cleanEtag(response.headers.get("etag"));
        if (index.etag && etag) {
          await response.body?.cancel().catch(() => undefined);
          return etag === index.etag ? "unchanged" : "changed";
        }
        const body = await readBodyCapped(response, MAX_INDEX_BYTES);
        if (body.exceeded) return "changed";
        return md5Of(body.bytes) === md5Of(index.bytes) ? "unchanged" : "changed";
      } catch {
        return "unknown";
      }
    }

    const firstShardProbes = new Map<string, Promise<boolean>>();

    // ----- a store's outcome ------------------------------------------------------------

    function fail(ctx: StoreCtx, kind: "failed" | "inconsistent", reason: string, infra: boolean) {
      if (kind === "failed" && infra) hadInfra = true;
      errors.push(reason);
      ctx.wasComplete = false;
      if (ctx.failure === null || kind === "inconsistent") ctx.failure = { kind, reason };
    }

    function failFromResult(ctx: StoreCtx, result: Exclude<FetchObjectResult, { status: "ok" }>) {
      if (result.status === "inconsistent") {
        fail(ctx, "inconsistent", result.reason, false);
        return;
      }
      if (result.outOfSpace) {
        outOfSpace = true;
        stop(
          "The disk is full. The download stopped cleanly; free some space and run it again to resume.",
        );
      }
      fail(ctx, "failed", result.reason, result.infrastructure);
    }

    /** A check found something wrong with the store: it is no longer kept `complete`. */
    async function invalidate(ctx: StoreCtx, scope: "level0" | "views"): Promise<void> {
      ctx.wasComplete = false;
      await manifest.invalidate(ctx.zarr, scope);
    }

    /** An inconsistent store has both flags cleared and is not fetched further. */
    async function markInconsistent(ctx: StoreCtx): Promise<void> {
      manifest.update(ctx.zarr, { state: "inconsistent", level0_complete: false });
      await manifest.commit();
    }

    // ----- planning: documents, object lists, and the resume check ---------------------------

    async function getDoc(ctx: StoreCtx, fullKey: string, kind: ObjectKind): Promise<unknown> {
      const rel = fullKey.slice(ctx.zarr.length + 1);
      const dest = join(versionDir, fullKey);
      const result = await fetchObject({
        ...common(),
        url: urlOf(fullKey),
        destKey: fullKey,
        recordKey: rel,
        isMetadata: true,
        // A zarr.json identical to the one on disk stays; one that differs replaces it, and a
        // store the manifest flags loses its flags first.
        beforeInstall: async (info) => {
          const there = lstatOrNull(dest);
          if (there?.isFile() && there.size === info.size && (await md5File(dest)) === info.md5) {
            return "keep";
          }
          await invalidate(ctx, scopeOf(kind));
          return "install";
        },
      });
      if (result.status !== "ok") throw new ObjectFailure(result);
      ctx.records.set(result.record);
      if (result.installed) {
        counters.metadataFilesFetched++;
        counters.metadataBytesFetched += result.record.size;
      }
      try {
        return JSON.parse(readFileSync(dest, "utf8"));
      } catch {
        throw new ZarrKeyDerivationError(`${fullKey} is not JSON`);
      }
    }

    /** Planning a store failed, so what the manifest claims about it was not checked: clear
     *  both flags (written before the run goes on) rather than leave a claim standing. */
    async function clearClaims(ctx: StoreCtx): Promise<void> {
      if (ctx.failure?.kind === "failed") await invalidate(ctx, "level0");
    }

    // ----- verification and reuse ---------------------------------------------------------------

    /** A `--verify-remote` comparison that could not be made (no answer): the run cannot claim
     *  to have verified, so it fails as a transport fault. */
    function unchecked(ctx: StoreCtx, obj: PlannedObject): void {
      errors.push(
        `${ctx.zarr}/${obj.key}: could not be compared with the server (no usable answer)`,
      );
      hadInfra = true;
    }

    /** A damaged file other versions share by hard link: they may be damaged too. Only a `stat`
     *  of the same key in the other version folders is made; nothing is changed. */
    function noteSharedDamage(obj: PlannedObject, there: Stats): void {
      if (there.nlink <= 1) return;
      const versions = localVersions().filter((v) => {
        if (v === versionId) return false;
        const other = lstatOrNull(join(datasetDir, "zarr", v, obj.fullKey));
        return other !== null && other.ino === there.ino && other.dev === there.dev;
      });
      verification.sharedDamage.push({ file: obj.fullKey, versions });
    }

    /**
     * Decide which of a store's missing chunks the older version can supply. The store is reused
     * only when its `updated_utc` is unchanged, and only after a check: an array whose
     * re-fetched `zarr.json` carries digests has every chunk compared with the record (no
     * request); one without has 3 chunks HEADed and their ETag compared with the record. Any
     * mismatch fetches the whole store again. An `absent-fill` record carries over only while the
     * array still has no digests.
     */
    async function planReuse(
      ctx: StoreCtx,
      from: { version: string; dir: string; updatedOf: Map<string, string> },
    ): Promise<void> {
      const was = from.updatedOf.get(ctx.zarr);
      if (was === undefined || was !== ctx.updated_utc) return;
      let theirs: StoreRecordSet;
      try {
        theirs = StoreRecordSet.load(from.dir, ctx.zarr, platform);
      } catch {
        return; // records of a newer nemar: not read, so nothing is reused
      }
      const candidates: ReuseItem[] = [];
      const carried: Array<{ obj: PlannedObject; record: StoreObjectRecord }> = [];
      for (const obj of ctx.todo) {
        if (ctx.force.has(obj.key)) continue;
        const record = theirs.get(obj.key);
        if (record === undefined) continue;
        if (record.algorithm === "absent-fill") {
          if (obj.absent !== undefined) carried.push({ obj, record });
          continue;
        }
        const source = join(from.dir, obj.fullKey);
        const st = lstatOrNull(source);
        if (st?.isFile() === true && st.size === record.size && isoMtime(st) === record.mtime) {
          candidates.push({ obj, record, source });
        }
      }
      if (candidates.length === 0 && carried.length === 0) return;
      reuse.storesChecked++;
      if (!(await reuseCheckPasses(candidates))) {
        reuse.storesRejected.push(ctx.zarr);
        return;
      }
      reuse.storesReused++;
      const taken = new Set([...candidates.map((c) => c.obj), ...carried.map((c) => c.obj)]);
      for (const c of carried) {
        ctx.records.set(c.record);
        counters.absentFillKeys++;
      }
      ctx.reuse = candidates;
      ctx.reuseRemaining = candidates.reduce((n, c) => n + c.record.size, 0);
      ctx.todo = ctx.todo.filter((o) => !taken.has(o));
    }

    async function reuseCheckPasses(candidates: ReuseItem[]): Promise<boolean> {
      const arrays = new Map<string, ReuseItem[]>();
      for (const c of candidates) {
        const array = c.obj.key.slice(0, Math.max(0, c.obj.key.indexOf("/c/")));
        const list = arrays.get(array);
        if (list) list.push(c);
        else arrays.set(array, [c]);
      }
      // An array whose re-fetched zarr.json carries digests has every chunk compared with its
      // record, no request. The arrays without them share ONE sample for the store: 3 chunks
      // spread over them (level 0 first, then views and events), their ETag against the record.
      const undigested: ReuseItem[][] = [];
      for (const items of arrays.values()) {
        if (items.some((c) => c.obj.producerDigest !== undefined)) {
          for (const c of items) {
            const want = producerMd5(c.obj.producerDigest);
            if (want === null || want !== c.record.digest) return false;
          }
        } else {
          undigested.push(items);
        }
      }
      // Level 0 arrays first (the plan lists level 0 before events and views).
      undigested.sort(
        (a, b) =>
          Number((b[0] as ReuseItem).obj.kind === "level0") -
          Number((a[0] as ReuseItem).obj.kind === "level0"),
      );
      const picks: ReuseItem[] = [];
      // Round 1: the first chunk of each array in turn; round 2: the last; round 3: the middle.
      const pickAt = [() => 0, (n: number) => n - 1, (n: number) => Math.floor((n - 1) / 2)];
      for (const at of pickAt) {
        for (const items of undigested) {
          const c = items[at(items.length)] as ReuseItem;
          if (picks.length < STORE_SAMPLE && !picks.includes(c)) picks.push(c);
        }
      }
      for (const c of picks) {
        reuse.headRequests++;
        const head = await headObject(fetcher, urlOf(c.obj.fullKey), abort.signal);
        if (head.status !== 200 || head.etag === null || head.etag !== c.record.etag) return false;
      }
      return true;
    }

    async function prepareStore(ctx: StoreCtx): Promise<void> {
      try {
        claimPath(claimed, ctx.zarr);
        ctx.plan = await planStore(
          { zarr: ctx.zarr, path: ctx.path, updated_utc: ctx.updated_utc },
          (key, kind) => getDoc(ctx, key, kind),
          { level0Only, metadataOnly },
        );
        // The resume check: a file with a record whose size and mtime match is trusted;
        // anything else is checked when its turn comes. In a store the manifest flags, ANY object
        // that is not trusted clears the flags now, before a single replacement is fetched.
        // `--verify-local` and `--verify-remote` also look at the objects that would be trusted.
        let badLevel0 = false;
        let badViews = false;
        for (const obj of ctx.plan.chunks) {
          const record = ctx.records.get(obj.key);
          const path = join(versionDir, obj.fullKey);
          const there = lstatOrNull(path);
          if (record?.algorithm === "absent-fill") {
            // A record of an unwritten chunk: trusted while the heuristic still applies and
            // there is still no file (one that appeared is checked like any other).
            let applies = obj.absent !== undefined && there === null;
            if (verifyLocal) {
              // No file to hash: the check is that none appeared.
              verification.local.filesChecked++;
              if (there !== null) verification.local.filesBad++;
            }
            if (verifyRemote && obj.absent !== undefined) {
              // The key must still answer 403, and the heuristic must still apply to it.
              verification.remote.filesChecked++;
              const head = await headObject(fetcher, urlOf(obj.fullKey), abort.signal);
              const still =
                head.status === 403 && (await acceptsAbsentFill(obj, (k) => firstShardAbsent(k)));
              if (head.status === null || (head.status !== 403 && isRetryableStatus(head.status))) {
                verification.remote.filesUnchecked++;
                unchecked(ctx, obj);
              } else if (!still) {
                verification.remote.filesBad++;
                applies = false;
              }
            }
            if (applies) {
              counters.absentFillKeys++;
              continue;
            }
            ctx.records.delete(obj.key);
            if (verifyLocal || verifyRemote) ctx.force.add(obj.key);
          }
          let trusted =
            record !== undefined &&
            record.algorithm !== "absent-fill" &&
            there?.isFile() === true &&
            there.size === record.size &&
            isoMtime(there) === record.mtime;
          if (verifyLocal && record !== undefined && record.algorithm !== "absent-fill") {
            // Re-hash against the record, even when size and mtime match: that is the point.
            verification.local.filesChecked++;
            if (there?.isFile() !== true) {
              verification.local.filesBad++;
              ctx.force.add(obj.key);
              trusted = false;
            } else if (there.size === record.size && (await md5File(path)) === record.digest) {
              if (!trusted) ctx.records.set({ ...record, mtime: isoMtime(there) });
              trusted = true;
            } else {
              verification.local.filesBad++;
              noteSharedDamage(obj, there);
              ctx.force.add(obj.key);
              trusted = false;
            }
          }
          if (trusted && verifyRemote && record !== undefined) {
            verification.remote.filesChecked++;
            const head = await headObject(fetcher, urlOf(obj.fullKey), abort.signal);
            if (head.status === null || (head.status !== 200 && isRetryableStatus(head.status))) {
              verification.remote.filesUnchecked++;
              unchecked(ctx, obj);
            } else if (head.status === 200 && record.etag === undefined) {
              verification.remote.filesUnchecked++;
            } else if (head.status !== 200 || head.etag !== record.etag) {
              verification.remote.filesBad++;
              ctx.force.add(obj.key);
              trusted = false;
            }
          }
          if (trusted) {
            counters.filesSkipped++;
            counters.bytesSkipped += (record as StoreObjectRecord).size;
            continue;
          }
          ctx.todo.push(obj);
          if (obj.kind === "level0") badLevel0 = true;
          else badViews = true;
        }
        if (badLevel0) await invalidate(ctx, "level0");
        else if (badViews) await invalidate(ctx, "views");
        // Chunks the older version holds are taken over (after a check), instead of fetched.
        if (reuseSource && ctx.todo.length > 0) await planReuse(ctx, reuseSource);
        ctx.outstanding0 =
          ctx.todo.filter((o) => o.kind === "level0").length +
          ctx.reuse.filter((r) => r.obj.kind === "level0").length;
        ctx.outstanding = ctx.todo.length + ctx.reuse.length;
        manifest.update(ctx.zarr, {
          object_count: ctx.plan.meta.length + ctx.plan.chunks.length,
          bytes: ctx.records.totalBytes(),
        });
      } catch (err) {
        if (err instanceof ObjectFailure) {
          failFromResult(ctx, err.result);
          await clearClaims(ctx);
        } else if (
          err instanceof ZarrKeyDerivationError ||
          err instanceof FsSafeError ||
          err instanceof SyntaxError
        ) {
          // Our own text for a derivation or a name problem (FsSafeError says what is wrong
          // with a store path: a case collision, a path too long); for a JSON error a fixed
          // reason, because its message quotes the file.
          const reason =
            err instanceof ZarrKeyDerivationError || err instanceof FsSafeError
              ? err.message
              : "invalid metadata (not JSON)";
          fail(ctx, "failed", `${ctx.zarr}: ${reason}`, false);
          await clearClaims(ctx);
        } else {
          throw err;
        }
      }
      if (ctx.failure?.kind === "inconsistent") await markInconsistent(ctx);
    }

    await pool(
      stores,
      jobs,
      prepareStore,
      () => false,
      () => abort.abort(),
    );
    await flushRecords();
    for (const ctx of stores) {
      if (ctx.failure && ctx.failure.kind === "failed")
        manifest.update(ctx.zarr, { state: "failed" });
      else if (!ctx.failure && manifest.get(ctx.zarr)?.state !== "complete") {
        manifest.update(ctx.zarr, { state: "in_progress" });
      }
    }
    await manifest.commit();

    // ----- sizing, and the decision ---------------------------------------------------------

    const usable = stores.filter((c) => !c.failure);
    const todo = usable.flatMap((c) => c.todo);
    let eventsBytes = 0;
    if (index.doc.events_parquet) {
      const head = await headObject(fetcher, index.doc.events_parquet, abort.signal);
      eventsBytes = head.size ?? 0;
    }
    const metadataBytes =
      index.bytes.length +
      eventsBytes +
      stores.reduce(
        (n, c) =>
          n + (c.plan?.meta.reduce((m, o) => m + (c.records.get(o.key)?.size ?? 0), 0) ?? 0),
        0,
      );
    const availableBytes = options.freeBytes ? await options.freeBytes() : freeBytesOf(datasetDir);
    // Reused files: linked when hard links work between the two folders (probed once, as a
    // planning hint only: a link can still fail, see `allowCopying`), otherwise copied, and
    // counted as disk bytes from the start.
    let spaceRefused = false;
    let linkChain: Promise<unknown> = Promise.resolve();
    const reusing = usable.flatMap((c) => c.reuse);
    let linksBroken = false;
    if (reuseSource && reusing.length > 0) {
      const probe = probeHardLinks(reuseSource.dir, versionDir, link);
      if (!probe.works) {
        linksBroken = true;
        reuse.linkFailure = probe.error;
      }
    }
    const inputs = {
      todo,
      metadataBytes,
      jobs,
      availableBytes,
      ...(reusing.length > 0
        ? {
            reused: {
              bytes: reusing.reduce((n, r) => n + r.record.size, 0),
              linksWork: !linksBroken,
            },
          }
        : {}),
    };
    let size: SizeReport = {
      ...sizeBound(inputs),
      unboundedArrays: usable.flatMap((c) => c.plan?.unboundedArrays ?? []),
    };
    if (!boundSettles(size)) {
      size = {
        ...(await estimateSize(inputs, size, {
          headSize: async (o) => {
            const head = await headObject(fetcher, urlOf(o.fullKey), abort.signal);
            return head.status === 200 ? head.size : null;
          },
          concurrency: jobs,
        })),
        unboundedArrays: size.unboundedArrays,
      };
    }
    if (options.beforeDownload && !(await options.beforeDownload(size))) {
      return finish("declined", size);
    }

    // ----- fetching -------------------------------------------------------------------------

    supersededVersion = await markSuperseded();
    if (verification.sharedDamage.length > 0) {
      const named = [...new Set(verification.sharedDamage.flatMap((d) => d.versions))];
      notes.push(
        `${verification.sharedDamage.length} damaged files here are shared by hard link with ${
          named.length > 0 ? `other versions (${named.join(", ")})` : "other folders"
        }. Only ${versionId} was repaired; those versions may also be damaged, and were not touched.`,
      );
    }
    if (index.doc.events_parquet) await fetchEvents();

    // Nothing to fetch: a store whose objects were all trusted is complete. One write covers
    // them all (a finished download re-run over thousands of stores must not rewrite the
    // manifest twice for each).
    for (const ctx of usable) {
      if (ctx.todo.length === 0 && ctx.reuse.length === 0) await advance(ctx, false);
    }
    await manifest.commit();
    // Store by store, level 0 before views; reused objects and fetched ones alike.
    const queue: Array<{ ctx: StoreCtx; obj: PlannedObject; reused?: ReuseItem }> = usable.flatMap(
      (ctx) =>
        [
          ...ctx.reuse.map((reused) => ({ ctx, obj: reused.obj, reused })),
          ...ctx.todo.map((obj) => ({ ctx, obj })),
        ].sort((a, b) => Number(a.obj.kind !== "level0") - Number(b.obj.kind !== "level0")),
    );
    await pool(
      queue,
      jobs,
      async ({ ctx, obj, reused }) => {
        if (abort.signal.aborted || ctx.failure?.kind === "inconsistent") return;
        if (reused) await processReuse(ctx, reused);
        else await processObject(ctx, obj);
      },
      () => abort.signal.aborted,
      () => abort.abort(),
    );
    await Promise.all(stores.map((c) => c.chain));
    return finish(undefined, size);

    // ---------------------------------------------------------------------------------------

    async function fetchEvents(): Promise<void> {
      const url = index.doc.events_parquet as string;
      const dest = join(versionDir, "events.parquet");
      const result = await fetchObject({
        ...common(),
        url,
        destKey: "events.parquet",
        recordKey: "events.parquet",
        isMetadata: true,
        beforeInstall: async (info) => {
          const there = lstatOrNull(dest);
          return there?.isFile() && there.size === info.size && (await md5File(dest)) === info.md5
            ? "keep"
            : "install";
        },
      });
      if (result.status === "ok") {
        if (result.installed) {
          counters.metadataFilesFetched++;
          counters.metadataBytesFetched += result.record.size;
        }
        return;
      }
      if (result.status === "inconsistent") {
        errors.push(result.reason);
        return;
      }
      errors.push(result.reason);
      if (result.infrastructure) hadInfra = true;
      if (result.outOfSpace) {
        outOfSpace = true;
        stop(
          "The disk is full. The download stopped cleanly; free some space and run it again to resume.",
        );
      }
    }

    /** Does a group's first level-0 shard answer 403 too? One GET per key, remembered. The
     *  body, if there is one, is not read. */
    function firstShardAbsent(fullKey: string): Promise<boolean> {
      let probe = firstShardProbes.get(fullKey);
      if (probe === undefined) {
        probe = (async () => {
          try {
            const response = await fetcher(urlOf(fullKey), {
              headers: { "Accept-Encoding": "identity" },
              signal: abort.signal,
            });
            await response.body?.cancel().catch(() => undefined);
            // Only a definitive answer is remembered: 403 (absent), 404 or 200 (not). A
            // throttle or a server error says nothing, so a later chunk asks again.
            if (![200, 403, 404].includes(response.status)) firstShardProbes.delete(fullKey);
            return response.status === 403;
          } catch {
            // Not an answer: do not remember it, a later chunk asks again.
            firstShardProbes.delete(fullKey);
            return false;
          }
        })();
        firstShardProbes.set(fullKey, probe);
      }
      return probe;
    }

    /**
     * The older version this one was built from can never be completed when it is not: the
     * dataset was re-converted, and what it still lacked no longer exists. Mark it
     * `superseded_by` this version, so it is never resumed (only `--prune` deletes it).
     */
    async function markSuperseded(): Promise<string | null> {
      const p = decision.previous;
      if (mode !== "update" || p === null || p.read.kind !== "ok") return null;
      const m = p.read.manifest;
      if (m.status !== "in_progress" && m.status !== "inconsistent") return null;
      if (m.superseded_by === versionId) return null;
      try {
        await writeJsonAtomic(p.dir, MANIFEST_PATH, { ...m, superseded_by: versionId }, platform);
        return p.version;
      } catch (err) {
        notes.push(
          `${p.version} could not be marked as superseded (${errorCode(err)}); it may be offered for resume again.`,
        );
        return null;
      }
    }

    // ----- hard links that fail -------------------------------------------------------------

    /** Free bytes now, or null when unknown. */
    async function freeNow(): Promise<number | null> {
      return options.freeBytes ? await options.freeBytes() : freeBytesOf(datasetDir);
    }

    /**
     * A link failed after the probe passed. Do not copy straight away: first count the extra
     * space. A systematic error (`EXDEV`, `EPERM`, `ENOTSUP`, `ENOSYS`) makes every remaining
     * reused file of the run a copy; any other (`EMLINK`) only this store's. Re-run the space
     * check with those bytes added to what is still to fetch. Fits: copying is allowed and
     * reported. Does not fit: nothing is copied and the run stops as a space failure naming the
     * extra space needed. One decision at a time, so concurrent failures are counted once.
     */
    function allowCopying(scope: "run" | "store", ctx: StoreCtx, code: string): Promise<boolean> {
      const decide = async (): Promise<boolean> => {
        if (spaceRefused) return false;
        if (linksBroken || (scope === "store" && ctx.copyStore)) return true;
        const copyBytes =
          scope === "run"
            ? usable.reduce((n, c) => n + c.reuseRemaining, 0)
            : // Cumulative: every store already copying still has bytes to copy, and so has this one.
              usable.reduce((n, c) => (c === ctx || c.copyStore ? n + c.reuseRemaining : n), 0);
        const available = await freeNow();
        const fetchLeft = Math.max(
          0,
          (size.fetchBytesEstimate ?? size.fetchBytesMax ?? 0) -
            metadataBytes -
            counters.bytesFetched,
        );
        const working = jobs * Math.max(0, ...todo.map((o) => o.bound ?? 0));
        const needed = (copyBytes + fetchLeft + working) * SPACE_MARGIN;
        if (available !== null && needed > available) {
          spaceRefused = true;
          outOfSpace = true;
          const extra = Math.ceil(needed - available);
          reuse.extraSpaceNeeded = extra;
          reuse.linkFailure ??= code;
          // The flags stay cleared: nothing of this store is claimed until a later run
          // (with space freed, or another data root) finishes it.
          await invalidate(ctx, "level0");
          const reason = `Hard links failed (${code}) and copying ${formatBytes(copyBytes)} of reused files needs about ${formatBytes(extra)} more space than is free. Nothing was copied.`;
          errors.push(reason);
          stop(
            `${reason} Free that space, or use --data-root on a disk with room, and run it again to continue.`,
          );
          return false;
        }
        reuse.linkFailure ??= code;
        if (scope === "run") linksBroken = true;
        else ctx.copyStore = true;
        notes.push(
          `Hard links failed (${code}); copying ${formatBytes(copyBytes)} of reused files`,
        );
        return true;
      };
      const next = linkChain.then(decide, decide);
      linkChain = next.catch(() => undefined);
      return next;
    }

    /** Take over one chunk of the older version: hard link it, or copy it where links fail. */
    async function processReuse(ctx: StoreCtx, item: ReuseItem): Promise<void> {
      const { obj, record, source } = item;
      const dest = join(versionDir, obj.fullKey);
      const done = async (ok: boolean): Promise<void> => {
        ctx.reuseRemaining -= record.size;
        await settle(ctx, obj, ok);
      };
      if (!linksBroken && !ctx.copyStore) {
        try {
          await linkIntoPlace(source, versionDir, obj.fullKey, link, platform);
          ctx.records.set({ ...record, mtime: isoMtime(lstatSync(dest)) });
          reuse.filesLinked++;
          reuse.bytesLinked += record.size;
          consecutiveFailures = 0;
          await done(true);
          return;
        } catch (err) {
          if (!(await allowCopying(linkErrorScope(err), ctx, errorCode(err)))) {
            fail(ctx, "failed", `${ctx.zarr}/${obj.key}: not copied, no room for the copies`, true);
            await done(false);
            return;
          }
        }
      }
      try {
        const copied = await copyIntoPlace(
          source,
          versionDir,
          obj.fullKey,
          { size: record.size, md5: verify ? record.digest : null },
          platform,
        );
        ctx.records.set({ ...record, mtime: new Date(copied.mtimeMs).toISOString() });
        reuse.filesCopied++;
        reuse.bytesCopied += record.size;
        consecutiveFailures = 0;
        await done(true);
      } catch (err) {
        if (SPACE_CODES.has(errorCode(err))) {
          outOfSpace = true;
          stop(
            "The disk is full. The download stopped cleanly; free some space and run it again to resume.",
          );
          fail(ctx, "failed", `${ctx.zarr}/${obj.key}: the disk is full`, true);
          await done(false);
          return;
        }
        // The copy did not match its record, or the source went away: fetch it instead.
        reuse.copiesRejected++;
        ctx.reuseRemaining -= record.size;
        await processObject(ctx, obj);
      }
    }

    // ----- prune ----------------------------------------------------------------------------

    /** `--update --prune`: delete the older versions the new one covers, once it is complete. */
    async function pruneOlderVersions(
      outcome: ZarrDownloadReport["outcome"],
    ): Promise<PruneReport> {
      const report: PruneReport = {
        requested: true,
        ran: false,
        declined: false,
        removed: [],
        kept: [],
        bytesFreed: 0,
        retiredRemaining: [],
      };
      const status = manifest.status();
      const candidates = otherVersions.map((version) => ({
        version,
        dir: join(datasetDir, "zarr", version),
        read: readManifest(join(datasetDir, "zarr", version)),
      }));
      if (candidates.length === 0) return report;
      if (outcome !== "complete" || status !== "complete") {
        const why =
          outcome === "complete" && (notInThisRun > 0 || workNarrower)
            ? `the new version ${versionId} does not yet hold the whole recorded selection (this run updated only part of it); run \`--update\` without filters, then \`--prune\``
            : `the new version ${versionId} is not complete (${outcome === "complete" ? status : outcome})`;
        report.kept = candidates.map((c) => ({ version: c.version, reason: why }));
        return report;
      }
      const fresh = {
        manifest: manifest.document(),
        indexStores: new Set(index.doc.stores.map((st) => st.zarr)),
      };
      const verdicts = candidates.map((c) => pruneVerdict(c, fresh, versionId));
      report.kept = verdicts
        .filter((v) => !v.deletable)
        .map((v) => ({ version: v.version, reason: v.reason as string }));
      const doomed = verdicts.filter((v) => v.deletable);
      if (doomed.length === 0) return report;
      const freed = freedSpace(doomed);
      const plan: PrunePlan = {
        newVersion: versionId,
        versions: doomed.map((v) => ({
          version: v.version,
          dir: v.dir,
          bytesFreed: freed.perVersion.get(v.version) ?? 0,
        })),
        kept: report.kept,
        totalBytesFreed: freed.total,
      };
      if (!options.confirmPrune || !(await options.confirmPrune(plan))) {
        report.declined = true;
        report.kept.push(
          ...doomed.map((v) => ({ version: v.version, reason: "deleting it was not confirmed" })),
        );
        return report;
      }
      report.ran = true;
      for (const v of plan.versions) {
        let retiredAt: Awaited<ReturnType<typeof retireVersion>>;
        try {
          retiredAt = await retireVersion(datasetDir, v.version, platform);
        } catch (err) {
          // The download is complete and must still be reported: this version stays.
          report.kept.push({
            version: v.version,
            reason: `could not be retired (${errorCode(err) || "error"})`,
          });
          continue;
        }
        report.removed.push({ version: v.version, bytesFreed: v.bytesFreed });
        report.bytesFreed += v.bytesFreed;
        if (!retiredAt.deleted) {
          report.retiredRemaining.push(retiredAt.retired);
          notes.push(
            `${v.version} was retired but not fully deleted (${retiredAt.error}); the rest is in ${retiredAt.retired} and the next run retries it.`,
          );
        }
      }
      report.ran = report.removed.length > 0;
      return report;
    }

    /** Check an object that is on disk but not trusted by its record, or fetch it. */
    async function processObject(ctx: StoreCtx, obj: PlannedObject): Promise<void> {
      const dest = join(versionDir, obj.fullKey);
      const there = lstatOrNull(dest);
      if (there !== null) {
        if (!there.isFile()) {
          fail(ctx, "failed", `${obj.fullKey}: a folder or link is in the way`, true);
          await settle(ctx, obj, false);
          return;
        }
        if (!ctx.force.has(obj.key) && (await trustAfterHash(ctx, obj, dest, there.size))) {
          counters.filesSkipped++;
          counters.bytesSkipped += there.size;
          consecutiveFailures = 0;
          await settle(ctx, obj, true);
          return;
        }
        // Bad: it must not stay at a final path. The flags were cleared when the check found it.
        ctx.records.delete(obj.key);
        await removeWithRetry(dest, platform).catch(() => undefined);
      }
      const result = await fetchObject({
        ...common(),
        url: urlOf(obj.fullKey),
        destKey: obj.fullKey,
        recordKey: obj.key,
        isMetadata: false,
        ...(obj.producerDigest ? { producerDigest: obj.producerDigest } : {}),
        acceptAbsent: () => acceptsAbsentFill(obj, (shard) => firstShardAbsent(shard)),
      });
      if (result.status === "ok") {
        ctx.records.set(result.record);
        if (result.absentFill) counters.absentFillKeys++;
        else {
          counters.filesFetched++;
          counters.bytesFetched += result.record.size;
        }
        consecutiveFailures = 0;
        await settle(ctx, obj, true);
        return;
      }
      if (result.status === "inconsistent") {
        failFromResult(ctx, result);
        await markInconsistent(ctx);
        notes.push(
          `${ctx.zarr} changed while it was downloading: run the download again for the dataset's new version.`,
        );
      } else {
        failFromResult(ctx, result);
        if (result.infrastructure && ++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          stop(
            `Stopped after ${MAX_CONSECUTIVE_FAILURES} failures in a row: check the network and run it again to resume.`,
          );
        }
      }
      await settle(ctx, obj, false);
    }

    /** Is the file at `dest` what its record, its array's digest or the server says? */
    async function trustAfterHash(
      ctx: StoreCtx,
      obj: PlannedObject,
      dest: string,
      size: number,
    ): Promise<boolean> {
      const record = ctx.records.get(obj.key);
      const md5 = await md5File(dest);
      const mtime = isoMtime(lstatSync(dest));
      if (record !== undefined) {
        if (record.size !== size || record.digest !== md5) return false;
        ctx.records.set({ ...record, mtime });
        return true;
      }
      const producer = producerMd5(obj.producerDigest);
      if (producer !== null && verify) {
        if (producer !== md5) return false;
        ctx.records.set({ key: obj.key, size, digest: md5, algorithm: "md5-producer", mtime });
        return true;
      }
      // No record and no digest: ask the server what it has.
      const head = await headObject(fetcher, urlOf(obj.fullKey), abort.signal);
      if (head.status !== 200 || head.size !== size) return false;
      const extra = {
        ...(head.etag ? { etag: head.etag } : {}),
        ...(head.lastModified ? { last_modified: head.lastModified } : {}),
      };
      if (verify && isPlainMd5Etag(head.etag)) {
        if ((head.etag as string).toLowerCase() !== md5) return false;
        ctx.records.set({
          key: obj.key,
          size,
          digest: md5,
          algorithm: "md5-etag",
          mtime,
          ...extra,
        });
        return true;
      }
      if (verify) return false; // cannot be compared with anything: fetch it again
      ctx.records.set({ key: obj.key, size, digest: md5, algorithm: "size", mtime, ...extra });
      return true;
    }

    /** One object of the store is done (or failed): count it and let the store advance. */
    async function settle(ctx: StoreCtx, obj: PlannedObject, ok: boolean): Promise<void> {
      ctx.outstanding--;
      if (obj.kind === "level0") {
        ctx.outstanding0--;
        if (!ok) ctx.level0Failed = true;
      }
      ctx.chain = ctx.chain
        .then(() => advance(ctx))
        .catch((err) => {
          errors.push(
            `${ctx.zarr}: the manifest or records could not be written (${(err as { code?: string }).code ?? "error"})`,
          );
          hadInfra = true;
        });
      await ctx.chain;
    }

    /**
     * Move a store's flags forward, in this order and only on what is on disk: records written
     * first, then `level0_complete` once every level-0 object is in place, then `complete`.
     */
    async function advance(ctx: StoreCtx, commit = true): Promise<void> {
      const inconsistent = ctx.failure?.kind === "inconsistent";
      if (
        !metadataOnly &&
        !ctx.level0Marked &&
        ctx.outstanding0 === 0 &&
        !ctx.level0Failed &&
        !inconsistent
      ) {
        await ctx.records.flush();
        ctx.level0Marked = true;
        manifest.update(
          ctx.zarr,
          ctx.wasComplete
            ? { level0_complete: true }
            : { level0_complete: true, state: "in_progress" },
        );
        if (commit) await manifest.commit();
      }
      if (ctx.outstanding !== 0) return;
      await ctx.records.flush();
      if (ctx.failure === null) {
        // `complete` means every object of the KEPT level is on disk: a run working at a
        // shallower level stops at level 0 (a store already complete stays so).
        manifest.update(ctx.zarr, {
          state: workNarrower && !ctx.wasComplete ? "in_progress" : "complete",
          bytes: ctx.records.totalBytes(),
          ...(metadataOnly ? {} : { level0_complete: true }),
        });
      } else if (ctx.failure.kind === "failed") {
        manifest.update(ctx.zarr, { state: "failed", bytes: ctx.records.totalBytes() });
      }
      if (commit) await manifest.commit();
    }

    async function flushRecords(): Promise<void> {
      await Promise.all(
        stores.map((c) =>
          c.records.flush().catch((err) => {
            errors.push(
              `${c.zarr}: the records could not be written (${(err as { code?: string }).code ?? "error"})`,
            );
            hadInfra = true;
          }),
        ),
      );
    }

    async function finish(
      declined: "declined" | undefined,
      sizeReport: SizeReport | null,
    ): Promise<ZarrDownloadReport> {
      await flushRecords();
      await manifest.commit();
      const inconsistentStores = stores
        .filter((c) => c.failure?.kind === "inconsistent")
        .map((c) => c.zarr);
      const hardErrors = hadInfra || outOfSpace;
      const outcome: ZarrDownloadReport["outcome"] =
        declined ??
        (hardErrors
          ? "failed"
          : errors.length > 0 || resolved.missing.length > 0
            ? "partial"
            : "complete");
      const prune =
        options.prune === true && mode === "update" && declined === undefined
          ? await pruneOlderVersions(outcome)
          : null;
      return {
        datasetId,
        mode,
        previousVersion: decision.previous?.version ?? null,
        supersededVersion,
        reuse,
        verification,
        prune,
        skippedSelections,
        retired: { cleaned: retired.removed, remaining: retired.remaining },
        versionId,
        versionDir,
        outcome,
        status: manifest.status(),
        ...counters,
        stores: stores.map((c) => {
          const s = manifest.get(c.zarr);
          return {
            zarr: c.zarr,
            state: (s?.state ?? "pending") as StoreState,
            level0_complete: s?.level0_complete === true,
          };
        }),
        missingRecordings: resolved.missing,
        notInThisRun,
        workNarrower,
        errors,
        inconsistentStores,
        hadInfrastructureFailure: hadInfra,
        outOfSpace,
        notes,
        size: sizeReport,
      };
    }
  }
}

/**
 * Run `fn` over `items`, `concurrency` at a time; `halt` stops handing out new items. A worker
 * that throws stops the others from taking more (`onError` is called once, to abort what they
 * are doing), and `pool` returns only after EVERY worker has settled, then rethrows the first
 * error: the caller releases its lock only when nothing is writing any more.
 */
async function pool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  halt: () => boolean = () => false,
  onError: () => void = () => undefined,
): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async (): Promise<void> => {
    try {
      while (next < items.length && !halt() && failure === null) await fn(items[next++] as T);
    } catch (error) {
      if (failure === null) {
        failure = { error };
        onError();
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker),
  );
  if (failure !== null) throw (failure as { error: unknown }).error;
}
