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
  createReadStream,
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
import { FsSafeError, claimPath, removeWithRetry, writeBytesAtomic } from "./fs-safe.js";
import { type DownloadLock, type LockOwner, acquireDownloadLock } from "./lock.js";
import { ManifestWriter } from "./manifest.js";
import { type MissingRecording, type RunSelection, planStore, resolveSelection } from "./plan.js";
import { StoreRecordSet } from "./records.js";
import { type SizeReport, boundSettles, estimateSize, freeBytesOf, sizeBound } from "./size.js";
import { type ObjectKind, type PlannedObject, type StorePlan, scopeOf } from "./types.js";

export type ZarrDownloadErrorKind =
  | "data-root"
  | "index-not-found"
  | "index-unavailable"
  | "index-invalid"
  | "legacy-index"
  | "manifest-newer";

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
  /** Called with the size figures before anything is fetched; false declines. The metadata
   *  fetched for planning stays on disk. */
  beforeDownload?: (report: SizeReport) => boolean | Promise<boolean>;
  retry?: RetryTuning;
  /** Milliseconds between writes of a store's records (default 1000). */
  recordFlushMs?: number;
}

export type StoreState = "pending" | "in_progress" | "complete" | "failed" | "inconsistent";

export interface ZarrDownloadReport {
  datasetId: string;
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
  stores: Array<{ zarr: string; state: StoreState; level0_complete: boolean }>;
  /** Recordings the selection covers that `index.json` lists as failed or pending. */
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

interface StoreCtx {
  zarr: string;
  path: string;
  updated_utc?: string;
  records: StoreRecordSet;
  plan?: StorePlan;
  /** Chunk objects not on disk with a trusted record. */
  todo: PlannedObject[];
  outstanding0: number;
  outstanding: number;
  level0Marked: boolean;
  level0Failed: boolean;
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

function md5File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("md5");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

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

export async function runZarrDownload(options: ZarrDownloadOptions): Promise<ZarrDownloadReport> {
  const { datasetId, root, level0Only, metadataOnly, verify } = options;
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
  const index = await fetchIndex(fetcher, indexUrl, datasetId, zarrBase, retry);
  const versionId = zarrVersionId(index.doc);
  const dataBase = index.doc.data_base.endsWith("/")
    ? index.doc.data_base
    : `${index.doc.data_base}/`;
  const indexLastModifiedMs = index.lastModified ? Date.parse(index.lastModified) : undefined;
  const resolved = resolveSelection(index.doc, options.selection);

  // With a dataset folder (`-o`), that folder is what must exist, be writable and be measured:
  // its parent may be unwritable (`-o /mnt/bigdisk`) or on another filesystem.
  const datasetDir = options.datasetDir ?? join(root, datasetId);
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
    const previous = loadPreviousManifest(versionDir);

    const abort = new AbortController();
    const errors: string[] = [];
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
      Object.entries(options.selection.filters).filter(([, v]) => v !== undefined),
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
          stores: resolved.stores.map((s) => s.zarr),
          level0_only: level0Only,
          ...(options.selection.links ? { links: options.selection.links } : {}),
          ...(metadataOnly ? { metadata_only: true } : {}),
        },
        previous,
      },
      platform,
    );
    manifest.setMissingRecordings(resolved.missing.length);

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
      outstanding0: 0,
      outstanding: 0,
      level0Marked: false,
      level0Failed: false,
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
          await manifest.invalidate(ctx.zarr, scopeOf(kind));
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
      if (ctx.failure?.kind === "failed") await manifest.invalidate(ctx.zarr, "level0");
    }

    async function prepareStore(ctx: StoreCtx): Promise<void> {
      try {
        claimPath(claimed, ctx.zarr);
        ctx.plan = await planStore(
          { zarr: ctx.zarr, path: ctx.path, updated_utc: ctx.updated_utc },
          (key, kind) => getDoc(ctx, key, kind),
          { level0Only, metadataOnly },
        );
        // The resume check: a file with a record whose size and mtime match is trusted; anything
        // else is checked when its turn comes. In a store the manifest flags, ANY object that is
        // not trusted clears the flags now, before a single replacement is fetched.
        let badLevel0 = false;
        let badViews = false;
        for (const obj of ctx.plan.chunks) {
          const record = ctx.records.get(obj.key);
          const there = lstatOrNull(join(versionDir, obj.fullKey));
          if (record?.algorithm === "absent-fill") {
            // A record of an unwritten chunk: trusted while the heuristic still applies and
            // there is still no file (one that appeared is checked like any other).
            if (obj.absent !== undefined && there === null) {
              counters.absentFillKeys++;
              continue;
            }
            ctx.records.delete(obj.key);
          }
          const trusted =
            record !== undefined &&
            record.algorithm !== "absent-fill" &&
            there?.isFile() === true &&
            there.size === record.size &&
            isoMtime(there) === record.mtime;
          if (trusted) {
            counters.filesSkipped++;
            counters.bytesSkipped += record.size;
            continue;
          }
          ctx.todo.push(obj);
          if (obj.kind === "level0") badLevel0 = true;
          else badViews = true;
        }
        if (badLevel0) await manifest.invalidate(ctx.zarr, "level0");
        else if (badViews) await manifest.invalidate(ctx.zarr, "views");
        ctx.outstanding0 = ctx.todo.filter((o) => o.kind === "level0").length;
        ctx.outstanding = ctx.todo.length;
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
    const inputs = { todo, metadataBytes, jobs, availableBytes };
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

    if (index.doc.events_parquet) await fetchEvents();

    // Nothing to fetch: a store whose objects were all trusted is complete. One write covers
    // them all (a finished download re-run over thousands of stores must not rewrite the
    // manifest twice for each).
    for (const ctx of usable) if (ctx.todo.length === 0) await advance(ctx, false);
    await manifest.commit();
    const queue: Array<{ ctx: StoreCtx; obj: PlannedObject }> = usable.flatMap((ctx) =>
      ctx.todo.map((obj) => ({ ctx, obj })),
    );
    await pool(
      queue,
      jobs,
      async ({ ctx, obj }) => {
        if (abort.signal.aborted || ctx.failure?.kind === "inconsistent") return;
        await processObject(ctx, obj);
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
        if (await trustAfterHash(ctx, obj, dest, there.size)) {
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
        manifest.update(ctx.zarr, { level0_complete: true, state: "in_progress" });
        if (commit) await manifest.commit();
      }
      if (ctx.outstanding !== 0) return;
      await ctx.records.flush();
      if (ctx.failure === null) {
        manifest.update(ctx.zarr, {
          state: "complete",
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
      return {
        datasetId,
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
