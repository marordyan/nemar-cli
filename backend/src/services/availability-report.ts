/**
 * Per-dataset availability report (`.nemar/availability-report.json`) — epic
 * #999 Phase 1, issue #1000.
 *
 * Records how much of a dataset's declared version-manifest content is
 * actually present in S3, and exactly which files are missing (+ why),
 * committed to the repo's `main` branch via the admin Contents-API path
 * (mirrors how enrichment commits `.nemar/metadata.json`). Reuses the
 * completeness math from services/import-integrity.ts
 * (verifyDatasetVersionS3) instead of recomputing it.
 */

import { readCappedText } from "../lib/capped-read.js";
import { D1_QUERIES_PER_INVOCATION } from "../lib/invocation-budget.js";
import type { Bindings } from "../types/bindings.js";
import {
  datasetHasVersionSql,
  latestRecordedVersionSql,
  resolveCurrentVersion,
} from "./archive-retry.js";
import { isNonProductionEnv } from "./environment.js";
import { exemplarOrFragment } from "./exemplar.js";
import { getDatasetsToken } from "./github-auth.js";
import { branchExists, createOrUpdateFile } from "./github/contents.js";
import { GITHUB_RAW_ORIGIN, rawContentUrl } from "./github/shared.js";
import {
  type DatasetVersionIntegrityResult,
  type ExpectedManifestFile,
  ManifestTooLargeError,
  SCHEDULED_VERSION_READ,
  verifyDatasetVersionS3WithManifest,
} from "./import-integrity.js";
import { errorMessage } from "./repo-metadata.js";
import { DatasetRowMissingError } from "./storage-root.js";
import {
  AVAILABILITY_REPORT_ATTEMPTED_AT_PATH,
  AVAILABILITY_REPORT_AT_PATH,
  AVAILABILITY_SUMMARY_TRIED_AT_PATH,
} from "./sweep-stamps.js";

/** One manifest PATH whose declared annex key is not present in S3 at its
 *  declared size. Entries are built by walking manifest PATHS (not annex
 *  keys): git-annex is content-addressed, so two distinct paths (repeated
 *  calibration/empty-room/identical-stimulus files are common in BIDS) can
 *  share one key -- keying off `key` alone would collapse two genuinely
 *  missing paths into a single (wrong, duplicated) entry. */
export interface AvailabilityReportMissingEntry {
  path: string;
  key: string;
  declared_size: number;
  reason: "zero_byte" | "absent";
}

export interface AvailabilityReportCompleteness {
  files_present: number;
  files_declared: number;
  bytes_present: number;
  bytes_declared: number;
  /** bytes_present / bytes_declared, or null whenever bytes_declared is not
   *  > 0 (a 0-declared-bytes dataset, with or without a manifest -- avoids a
   *  0/0 NaN either way). */
  pct_bytes: number | null;
}

export interface AvailabilityReport {
  dataset_id: string;
  version: string | null;
  generated_at: string;
  source: { type: string; id: string } | null;
  complete: boolean;
  completeness: AvailabilityReportCompleteness;
  missing: AvailabilityReportMissingEntry[];
  blocklist_reason?: string;
}

export interface BuildAvailabilityReportArgs {
  datasetId: string;
  version: string | null;
  source: { type: string; id: string } | null;
  integrity: DatasetVersionIntegrityResult;
  manifest: Record<string, ExpectedManifestFile> | null;
  generatedAt: string;
  blocklistReason?: string | null;
}

/**
 * Pure builder: turns an already-computed integrity result + the manifest it
 * was computed against into the on-disk report shape. Deterministic --
 * `generatedAt` is injected by the caller, never read from the clock here.
 *
 * When `integrity.version` is null (no manifest could be resolved/parsed --
 * see verifyDatasetVersionS3's own conservative contract) OR `manifest` is
 * null, completeness is genuinely unknown, not a bogus zero: returns a
 * minimal report with `version: null`, `complete: false`, `missing: []`, and
 * whatever raw present/declared counts `integrity` still carries (both stay
 * 0 when there was never a manifest to compare against at all).
 */
export function buildAvailabilityReport(args: BuildAvailabilityReportArgs): AvailabilityReport {
  const { datasetId, version, source, integrity, manifest, generatedAt, blocklistReason } = args;
  const blocklistFields = blocklistReason ? { blocklist_reason: blocklistReason } : {};

  if (integrity.version === null || manifest === null) {
    return {
      dataset_id: datasetId,
      version: null,
      generated_at: generatedAt,
      source,
      complete: false,
      completeness: {
        files_present: integrity.presentCount,
        files_declared: integrity.expectedCount,
        bytes_present: integrity.bytesPresent,
        bytes_declared: integrity.declaredBytes,
        pct_bytes: null,
      },
      missing: [],
      ...blocklistFields,
    };
  }

  // Walk manifest PATHS (not integrity.missingKeys) so a key shared by
  // multiple paths -- git-annex is content-addressed, so repeated
  // calibration/empty-room/identical-stimulus files commonly share one key
  // -- produces one entry per genuinely-missing path instead of collapsing
  // them all onto whichever path last won a key->path lookup.
  const missingKeySet = new Set(integrity.missingKeys);
  const zeroByteKeys = new Set(integrity.zeroByteKeys);
  const missing: AvailabilityReportMissingEntry[] = [];
  for (const [path, file] of Object.entries(manifest)) {
    if (!missingKeySet.has(file.key)) continue;
    missing.push({
      path,
      key: file.key,
      declared_size: file.size,
      reason: zeroByteKeys.has(file.key) ? "zero_byte" : "absent",
    });
  }
  missing.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    dataset_id: datasetId,
    version,
    generated_at: generatedAt,
    source,
    complete: integrity.complete,
    completeness: {
      files_present: integrity.presentCount,
      files_declared: integrity.expectedCount,
      bytes_present: integrity.bytesPresent,
      bytes_declared: integrity.declaredBytes,
      pct_bytes:
        integrity.declaredBytes > 0 ? integrity.bytesPresent / integrity.declaredBytes : null,
    },
    missing,
    ...blocklistFields,
  };
}

/** The branch the report is committed to, and the one whose existence is
 *  checked first. One constant, so the guard and the write cannot name
 *  different branches. */
const REPORT_BRANCH = "main";

/**
 * The largest report the write path commits, in bytes of UTF-8 (#3300). A larger one is refused
 * unwritten as `report_too_large` (status 413, with its byte size), reported like
 * `manifest_too_large` and never stamped as reported. The report's format is unchanged: every
 * missing path is still listed in a report that is written.
 *
 * Why 4 MiB: the write holds the report, its JSON text, the text's UTF-8 bytes and their base64
 * (built 32 KiB at a time, `base64OfBytes`), and the request body at once, on top of what the read
 * left, in an isolate of 128 MB. A report is about 250 bytes per missing path, so this is about
 * 16,800 missing paths. Measured in workerd under Miniflare with the whole backend bundle loaded
 * (45.4 to 46.1 MB committed after a collection), against local S3 and GitHub stand-ins, for one
 * dataset whose manifest is just under SCHEDULED_MANIFEST_MAX_BYTES (48,600 files). The metric is
 * the isolate's committed V8 heap (`totalSize + backingStorageSize`, inspector
 * `Runtime.getHeapUsage`), read only at the isolate's yield points (8 to 14 samples per request),
 * so a peak inside a synchronous stretch can be missed. With 16,770 files missing, a 4.19 MB
 * report just under this bound, written: 104.4 to 104.9 MB committed (92.0 MB used) over three
 * runs, at or under the 110 MB this job keeps to; the workerd process's resident memory grew by
 * 119.5 to 123.7 MB, which also counts the runtime's own allocations. A bound of 6 MiB measured
 * 96.0 to 99.5 MB used and an 8 MiB bound 117.8 MB used (committed heap not recorded then). With
 * every file missing, a 12.1 MB report refused here: 91.2 to 91.7 MB committed. Below
 * SUMMARY_READ_MAX_BYTES, so the summary backfill can always read a committed report back.
 */
export const AVAILABILITY_REPORT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Thrown by {@link writeAvailabilityReport} for failures the admin route maps
 * to a specific HTTP status instead of a generic 500:
 *   - 404: no such dataset row;
 *   - 400: no GitHub repository, or a malformed `github_repo`;
 *   - 409: the repository has no `main` branch (empty, or never pushed), so the
 *     report is refused rather than creating `main` as a root commit (#1643);
 *   - 413: `manifest_too_large`, the version manifest is over
 *     SCHEDULED_MANIFEST_MAX_BYTES and was not read; or `report_too_large`, the
 *     serialized report is over {@link AVAILABILITY_REPORT_MAX_BYTES} and was not
 *     written (#3300);
 *   - 500: a failure that is not the dataset's own state, wrapped with its
 *     `cause`: GitHub auth, or a branch lookup that failed or could not be
 *     trusted (including a repository not visible to NEMAR).
 * Mirrors DatasetReindexError (services/dataset-reindex.ts).
 */
export class AvailabilityReportError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 404 | 409 | 413 | 500,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AvailabilityReportError";
  }
}

/**
 * Where the report is committed, or the reason it must not be. Runs before any
 * S3 work on the write path: it is a handful of cheap checks, and the S3 pass
 * is the most expensive thing a sweep row does.
 */
async function resolveReportTarget(
  env: Bindings,
  githubRepo: string | null,
  datasetId: string,
): Promise<{ repoName: string; pat: string }> {
  if (!githubRepo) {
    throw new AvailabilityReportError(`Dataset has no GitHub repository: ${datasetId}`, 400);
  }
  const repoName = githubRepo.split("/")[1];
  if (!repoName) {
    throw new AvailabilityReportError(`Invalid github_repo format: ${githubRepo}`, 400);
  }
  let pat: string;
  try {
    pat = await getDatasetsToken(env);
  } catch (err) {
    throw new AvailabilityReportError(`Failed to resolve GitHub auth: ${errorMessage(err)}`, 500, {
      cause: err,
    });
  }
  // Never create `main` (#1643). On a repository nothing has been pushed to
  // yet (a dataset created but still uploading) the Contents API PUT makes
  // `main` an unrelated ROOT commit. The depositor's first push is then
  // rejected as non-fast-forward, and the git-annex adjusted branch cannot be
  // auto-rebased onto the unrelated root; the upload only recovered through a
  // manual merge.
  //
  // `branchExists` answers false only for a branch that is absent from a
  // repository NEMAR can see, so the 409 below can say exactly that. Every
  // other outcome (a repository not visible to NEMAR, a rate limit, a 5xx, a
  // body that is not a ref) throws, and is reported as a 500 because it is not
  // a fact about the dataset.
  let hasReportBranch: boolean;
  try {
    hasReportBranch = await branchExists(repoName, REPORT_BRANCH, pat);
  } catch (err) {
    throw new AvailabilityReportError(
      `Could not check for ${REPORT_BRANCH} in ${githubRepo}: ${errorMessage(err)}. Nothing was written`,
      500,
      { cause: err },
    );
  }
  if (!hasReportBranch) {
    throw new AvailabilityReportError(
      `${githubRepo} has no ${REPORT_BRANCH} branch (empty repository, or ${REPORT_BRANCH} was never pushed). Nothing was written; the availability report never creates ${REPORT_BRANCH}`,
      409,
    );
  }
  return { repoName, pat };
}

export interface WriteAvailabilityReportOptions {
  /** When true, compute and return the report without committing it. */
  dryRun?: boolean;
  /** Injected timestamp for deterministic tests; defaults to now. */
  generatedAt?: string;
}

/**
 * Resolve a dataset's current availability report and, unless `dryRun`,
 * commit it to `.nemar/availability-report.json` on the repo's `main`
 * branch via the admin Contents-API path (the same last-writer-wins
 * `createOrUpdateFile` enrichment uses for `.nemar/metadata.json`).
 *
 * Throws {@link AvailabilityReportError} for the dataset-not-found case (and,
 * on the write path only, a missing/invalid github_repo, a GitHub auth
 * failure, or a repository with no `main` branch) so callers can map them to
 * specific HTTP statuses; a dry-run never needs a repo at all, so those checks
 * are skipped when `dryRun` is true.
 *
 * On the write path the GitHub checks run BEFORE the S3 work. Verifying a
 * dataset is a paginated LIST plus a manifest walk, the dominant cost of a
 * sweep row, so a row the write is going to refuse anyway must not pay it.
 */
export async function writeAvailabilityReport(
  env: Bindings,
  datasetId: string,
  opts?: WriteAvailabilityReportOptions,
): Promise<AvailabilityReport> {
  return (await writeAvailabilityReportDetailed(env, datasetId, opts)).report;
}

/**
 * {@link writeAvailabilityReport}, also saying whether the fleet summary (`dataset_availability`)
 * could be stored. The report is the product and the summary its copy: a summary that fails is
 * logged and returned as `summaryError`, never thrown, so it cannot undo a committed report or
 * leave the row unstamped. The sweep lists it, and its summary backfill restores the copy from
 * the committed report later.
 */
export async function writeAvailabilityReportDetailed(
  env: Bindings,
  datasetId: string,
  opts?: WriteAvailabilityReportOptions,
): Promise<{ report: AvailabilityReport; summaryError: string | null; versionSource: string }> {
  const db = env.DB;

  const dataset = await db
    .prepare(`SELECT dataset_id, github_repo, latest_version_doi,
       ${latestRecordedVersionSql("datasets")} AS recorded_version,
       ${AVAILABILITY_VERSION_SOURCE_SQL} AS version_source
       FROM datasets WHERE dataset_id = ?`)
    .bind(datasetId)
    .first<{
      dataset_id: string;
      github_repo: string | null;
      latest_version_doi: string | null;
      recorded_version: string | null;
      version_source: string;
    }>();
  if (!dataset) {
    throw new AvailabilityReportError(`Dataset not found: ${datasetId}`, 404);
  }

  // Write path only: resolve the target and refuse BEFORE the S3 work below.
  const target = opts?.dryRun
    ? null
    : await resolveReportTarget(env, dataset.github_repo, datasetId);

  // import_jobs carries OpenNeuro provenance for imported (on*) datasets
  // only; a native NEMAR submission has no row here, so `source` stays null.
  const importJob = await db
    .prepare("SELECT source, source_id, blocklist_reason FROM import_jobs WHERE dataset_id = ?")
    .bind(datasetId)
    .first<{ source: string; source_id: string; blocklist_reason: string | null }>();

  const versionSource = dataset.version_source;
  const report = await readAvailabilityReport(env, datasetId, resolveCurrentVersion(dataset), {
    source: importJob ? { type: importJob.source, id: importJob.source_id } : null,
    generatedAt: opts?.generatedAt ?? new Date().toISOString(),
    blocklistReason: importJob?.blocklist_reason ?? null,
  });

  if (target) {
    const content = JSON.stringify(report, null, 2);
    const bytes = utf8ByteLength(content);
    if (bytes > AVAILABILITY_REPORT_MAX_BYTES) {
      throw new AvailabilityReportError(
        `report_too_large: ${datasetId}@${report.version} report is ${bytes} bytes, over the ${AVAILABILITY_REPORT_MAX_BYTES}-byte bound; not written`,
        413,
      );
    }
    await createOrUpdateFile(
      target.repoName,
      ".nemar/availability-report.json",
      content,
      "Update NEMAR availability report",
      target.pat,
      REPORT_BRANCH,
    );
    // After the commit, so the summary never describes a report that was not written.
    try {
      await db
        .prepare(DATASET_AVAILABILITY_UPSERT_SQL)
        .bind(...datasetAvailabilityParams(report))
        .run();
    } catch (err) {
      console.error(`[availability-report] summary for ${datasetId} not stored:`, err);
      return { report, versionSource, summaryError: errorMessage(err) };
    }
  }

  return { report, versionSource, summaryError: null };
}

/**
 * The report of `datasetId` at `version` (its current one) from one read of the bucket. A function
 * of its own so that the parsed manifest and the integrity result, the largest things the read
 * holds, are unreachable once it returns: the write path serializes and encodes the report after
 * it, never beside them (#3300).
 *
 * One manifest read: the integrity check hands back the files it parsed, which carry the path <->
 * key mapping buildAvailabilityReport needs. A second read and parse of the same manifest doubled
 * this job's peak memory on a large dataset. The read takes the scheduled limits
 * (SCHEDULED_VERSION_READ): a manifest over the cap is refused unread as `manifest_too_large`
 * (413), and each S3 read is bounded in time.
 */
async function readAvailabilityReport(
  env: Bindings,
  datasetId: string,
  version: string | null,
  rest: Pick<BuildAvailabilityReportArgs, "source" | "generatedAt" | "blocklistReason">,
): Promise<AvailabilityReport> {
  let verified: Awaited<ReturnType<typeof verifyDatasetVersionS3WithManifest>>;
  try {
    verified = await verifyDatasetVersionS3WithManifest(
      env,
      datasetId,
      version ?? undefined,
      SCHEDULED_VERSION_READ,
    );
  } catch (err) {
    if (err instanceof ManifestTooLargeError) {
      throw new AvailabilityReportError(err.message, 413, { cause: err });
    }
    // Deleted since the caller loaded its row.
    if (err instanceof DatasetRowMissingError) {
      throw new AvailabilityReportError(`Dataset not found: ${datasetId}`, 404, { cause: err });
    }
    throw err;
  }
  return buildAvailabilityReport({
    datasetId,
    version: verified.integrity.version,
    integrity: verified.integrity,
    manifest: verified.files,
    ...rest,
  });
}

/** The UTF-8 length of `text` in bytes, counted without encoding it. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * The fleet's copy of a committed report's summary (`dataset_availability`, migration 0183), read
 * by `services/publish-metrics.ts`. One row per dataset, replaced on every commit.
 */
export const DATASET_AVAILABILITY_UPSERT_SQL = `INSERT INTO dataset_availability
    (dataset_id, version, complete, pct_bytes, files_present, files_declared, generated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (dataset_id) DO UPDATE SET
    version = excluded.version,
    complete = excluded.complete,
    pct_bytes = excluded.pct_bytes,
    files_present = excluded.files_present,
    files_declared = excluded.files_declared,
    generated_at = excluded.generated_at`;

/** The upsert's parameters, in its column order. `pct_bytes` stays null when it is unknown. */
export function datasetAvailabilityParams(
  report: AvailabilityReport,
): [string, string | null, number, number | null, number, number, string] {
  return [
    report.dataset_id,
    report.version,
    report.complete ? 1 : 0,
    report.completeness.pct_bytes,
    report.completeness.files_present,
    report.completeness.files_declared,
    report.generated_at,
  ];
}

// ============================================================================
// Availability-report backfill sweep SQL (epic #999 phase 2, #1001)
// ============================================================================
//
// Exported so routes/admin/datasets-lifecycle.ts's POST
// /admin/datasets/availability-report-sweep handler and its test both build
// from the SAME query text instead of a hand-copied duplicate that can
// silently drift (the pattern ARCHIVE_RETRY_SWEEP_QUERY and
// NON_PROD_SANDBOX_CLEANUP_QUERY already use). The candidate SELECT and the
// `remaining` COUNT must stay scoped identically -- `remaining` is a promise
// that "0 means the sweep is done" -- so both are derived from the one
// `availabilityReportSweepWhere` builder rather than two copies of the WHERE
// clause that could drift apart.

/** Base candidacy predicate: a dataset with a GitHub repository
 *  (`github_repo IS NOT NULL`; catalog `ds*` rows have none), not sandbox, with
 *  a version, and not yet stamped. The curated exemplar fleet
 *  (`is_exemplar = 1`) is inserted `is_sandbox = 1` but is permanent, not
 *  churning (the dataset ID bands in .rules/datasets-and-fixtures.md, "never"
 *  cleaned), so `exemplarOrFragment()` carves it back into candidacy (issue
 *  #1168), matching the visibility predicates in dataset-search.ts / catalog.ts.
 *
 *  A dataset with no version yet (no version DOI, no dataset_versions row) is
 *  not a candidate: its report has nothing to compare against, and its
 *  repository may still be empty mid-upload. This predicate removes that case.
 *
 *  A row the write REFUSES (the repository has no `main`, is not visible to
 *  NEMAR, or its manifest or report is too large) stays a candidate without a
 *  report stamp (`availability_report_at`), so `remaining`, which counts the
 *  candidates without one, keeps counting it. It no longer starves the rows
 *  behind it: candidates are ordered never-tried first, then by the attempt
 *  stamp (AVAILABILITY_REPORT_ATTEMPT_SQL, #3300), so a refused row is tried
 *  again only after every other candidate. The version rule is
 *  `datasetHasVersionSql`, which that query also builds from. */
// Compare version identity, never updated_at: writing a stamp advances that timestamp.
// Capture both version sources so anonymous releases (which have no DOI) are covered too.
const AVAILABILITY_VERSION_SOURCE_SQL = `json_array(latest_version_doi,
  ${latestRecordedVersionSql("datasets")})`;

const AVAILABILITY_REPORT_SWEEP_BASE_WHERE = `github_repo IS NOT NULL
     AND (is_sandbox = 0 OR is_sandbox IS NULL OR ${exemplarOrFragment("")})
     AND (
       json_extract(sweep_stamps, '$.availability_report_at') IS NULL
       OR (
         json_extract(sweep_stamps, '$.availability_report_version_source') IS NULL
         AND EXISTS (
           SELECT 1 FROM dataset_versions dv
            WHERE dv.dataset_id = datasets.dataset_id
              AND dv.created_at > json_extract(sweep_stamps, '$.availability_report_at')
         )
       )
       OR (
         json_extract(sweep_stamps, '$.availability_report_version_source') IS NOT NULL
         AND json_extract(sweep_stamps, '$.availability_report_version_source') IS NOT ${AVAILABILITY_VERSION_SOURCE_SQL}
       )
     )
     AND ${datasetHasVersionSql("datasets")}`;

/** Appended to the base predicate when `?missing-only=1` narrows candidacy to
 *  datasets already known incomplete (data_complete = 0, migration 0059). */
const AVAILABILITY_REPORT_SWEEP_MISSING_ONLY_WHERE = "AND data_complete = 0";

/** Single source of truth for the sweep's WHERE clause, with or without the
 *  missing-only narrowing -- shared by the candidate query and the remaining
 *  query below so they can never scope differently from each other. */
export function availabilityReportSweepWhere(missingOnly: boolean): string {
  return missingOnly
    ? `${AVAILABILITY_REPORT_SWEEP_BASE_WHERE}\n     ${AVAILABILITY_REPORT_SWEEP_MISSING_ONLY_WHERE}`
    : AVAILABILITY_REPORT_SWEEP_BASE_WHERE;
}

/** Candidate SELECT for the sweep. `LIMIT ?` is the only bound parameter. */
export function availabilityReportSweepCandidateQuery(missingOnly: boolean): string {
  return `SELECT dataset_id FROM datasets
     WHERE ${availabilityReportSweepWhere(missingOnly)}
     ORDER BY json_extract(sweep_stamps, '${AVAILABILITY_REPORT_ATTEMPTED_AT_PATH}') IS NOT NULL,
              json_extract(sweep_stamps, '${AVAILABILITY_REPORT_ATTEMPTED_AT_PATH}') ASC,
              dataset_id
     LIMIT ?`;
}

/**
 * Stamp that the sweep is about to try a candidate, written BEFORE its reads (#3300). Candidates
 * are ordered never-tried first, then by this stamp, oldest first, so a dataset that fails every
 * pass, or whose run is cut off (the daily invocation ended by the platform), moves behind the
 * others instead of being tried first on every pass. Never a verdict: candidacy is unchanged.
 * Bind: the dataset id. The COALESCE is load-bearing (#1183).
 */
export const AVAILABILITY_REPORT_ATTEMPT_SQL = `UPDATE datasets SET sweep_stamps = json_set(COALESCE(sweep_stamps, '{}'), '${AVAILABILITY_REPORT_ATTEMPTED_AT_PATH}', datetime('now')) WHERE dataset_id = ?`;

/**
 * The stamp write on a successful report commit. Exported so a test can
 * exercise the exact SQL text (the write is only reachable end-to-end after
 * a real GitHub commit, which tests cannot perform): the COALESCE is
 * load-bearing -- json_set on a NULL sweep_stamps column returns NULL and
 * would silently discard the stamp (#1183), leaving the row a permanent
 * re-sweep candidate.
 */
export const AVAILABILITY_REPORT_STAMP_SQL =
  "UPDATE datasets SET sweep_stamps = json_set(COALESCE(sweep_stamps, '{}'), '$.availability_report_at', datetime('now'), '$.availability_report_version', ?, '$.availability_report_version_source', ?) WHERE dataset_id = ?";

/** `remaining` COUNT for the sweep -- identical scoping to the candidate query. */
export function availabilityReportSweepRemainingQuery(missingOnly: boolean): string {
  return `SELECT COUNT(*) AS n FROM datasets WHERE ${availabilityReportSweepWhere(missingOnly)}`;
}

/** Hard ceiling on candidates per sweep invocation, matching the read-only
 *  sweeps (hed-sweep, data-integrity-sweep).
 *
 *  This one is not read-only: each candidate does a GitHub commit
 *  (createOrUpdateFile = a GET-sha + PUT pair on raw fetch, with NO rate-limit
 *  retry, after the one-attempt branchExists ref lookup) on the shared
 *  GITHUB_ADMIN_PAT that also drives repo creation, publication and DOI work.
 *  It was 10 for that reason, citing the bulk-approval-rate-limit precedent.
 *
 *  30 is still comfortable because the loop is sequential and each iteration is
 *  dominated by an S3 LIST plus a manifest walk (verifyDatasetVersionS3), not by
 *  the three GitHub calls. 30 candidates is 90 GitHub requests, 30 of them
 *  writes, spread across the seconds-per-dataset those S3 passes take, so it
 *  does not resemble the tight burst the precedent hit. A refused row skips the
 *  S3 pass and costs one ref lookup (two on a 404, with the repository probe),
 *  so a pass made of refused rows is a quick burst of reads, never of writes.
 *  If the pacing ever changes -- a fast path that skips the S3 verify, or
 *  parallelising the loop -- this number has to come back down, because the
 *  pacing is incidental to the work, not enforced. */
export const AVAILABILITY_REPORT_SWEEP_MAX = 30;

/** One candidate the pass could not complete. */
export interface AvailabilityReportSweepError {
  dataset_id: string;
  error: string;
  /** The HTTP status the single-dataset route answers for this failure, so a
   *  refusal reads differently from a fault without parsing `error`: 409 =
   *  refused because the repository has no `main`; 413 = `manifest_too_large` (the version
   *  manifest is over SCHEDULED_MANIFEST_MAX_BYTES and was not read) or `report_too_large` (the
   *  report is over AVAILABILITY_REPORT_MAX_BYTES and was not written); 400/404 = the dataset's own
   *  configuration; 500 = anything else (S3, GitHub or auth failure, a
   *  repository not visible to NEMAR, the stamp write). */
  status: number;
}

export interface AvailabilityReportSweepResult {
  processed: number;
  written: number;
  /** Per-dataset failures. A report that was committed and stamped but whose summary could not
   *  be stored is listed too (its `error` says so), and is still counted in `written`. */
  errors: AvailabilityReportSweepError[];
  /** Candidates still without a report stamp (`availability_report_at`) after this run,
   *  refused and failed rows included, whatever their attempt stamp (see
   *  availabilityReportSweepWhere); 0 means nothing is left to try. Null if the count query
   *  failed. */
  remaining: number | null;
  /** The summary backfill this pass ran after its candidates ({@link backfillAvailabilitySummaries}). */
  summaries: AvailabilitySummaryBackfillResult;
}

/**
 * Run one bounded pass of the availability-report sweep: take up to `limit`
 * unstamped candidates, regenerate each one's `.nemar/availability-report.json`,
 * and stamp `availability_report_at` on success.
 *
 * Shared by the admin route and the scheduled run so the two can never drift.
 * The report stamp (`availability_report_at`) is written ONLY after a
 * successful commit: a failure leaves the row without it, so it stays a
 * candidate and a later pass retries it. That is also what makes this safe to
 * run repeatedly: it is self-limiting, draining `limit` per pass until nothing
 * is stale. The attempt stamp (`availability_report_attempted_at`) is written
 * first, before each candidate's reads, and orders the candidates never-tried
 * first, then oldest attempt first, so a row that fails every pass, or whose
 * pass is cut off, is retried only after the others (#3300).
 *
 * Throws only if the candidate query itself fails (e.g. migration 0061 not
 * applied). Per-dataset failures are collected into `errors`, never thrown, so
 * one broken repo cannot stop the rest of the pass.
 */
export async function runAvailabilityReportSweep(
  env: Bindings,
  opts?: { limit?: number; missingOnly?: boolean },
): Promise<AvailabilityReportSweepResult> {
  const missingOnly = opts?.missingOnly ?? false;
  const requested = opts?.limit ?? AVAILABILITY_REPORT_SWEEP_MAX;
  const limit = Math.min(Math.max(requested, 1), AVAILABILITY_REPORT_SWEEP_MAX);

  const rows = await env.DB.prepare(availabilityReportSweepCandidateQuery(missingOnly))
    .bind(limit)
    .all<{ dataset_id: string }>();
  const candidates = rows.results ?? [];

  let written = 0;
  const errors: AvailabilityReportSweepError[] = [];
  for (const { dataset_id } of candidates) {
    // Before the reads, so that a pass cut off inside this dataset still moves it to the back of
    // the queue (AVAILABILITY_REPORT_ATTEMPT_SQL). Best-effort: a failed stamp costs one unfair
    // pass, never a report.
    try {
      await env.DB.prepare(AVAILABILITY_REPORT_ATTEMPT_SQL).bind(dataset_id).run();
    } catch (err) {
      console.error(`[availability-report-sweep] attempt stamp failed for ${dataset_id}:`, err);
    }
    try {
      const { summaryError, report, versionSource } = await writeAvailabilityReportDetailed(
        env,
        dataset_id,
      );
      await env.DB.prepare(AVAILABILITY_REPORT_STAMP_SQL)
        .bind(report.version, versionSource, dataset_id)
        .run();
      written++;
      if (summaryError !== null) {
        errors.push({
          dataset_id,
          error: `report committed and stamped; its summary was not stored: ${summaryError}`,
          status: 500,
        });
      }
    } catch (err) {
      errors.push({
        dataset_id,
        error: errorMessage(err),
        status: err instanceof AvailabilityReportError ? err.statusCode : 500,
      });
    }
  }

  const remainingRow = await env.DB.prepare(availabilityReportSweepRemainingQuery(missingOnly))
    .first<{ n: number }>()
    .catch(() => null);

  const summaries = await backfillAvailabilitySummaries(env);

  return {
    processed: candidates.length,
    written,
    errors,
    remaining: remainingRow?.n ?? null,
    summaries,
  };
}

// ============================================================================
// Summary backfill (epic #2713, #2717)
// ============================================================================

/** Datasets whose committed report is read back per sweep pass, at most. */
export const AVAILABILITY_SUMMARY_BACKFILL_MAX = 50;

/**
 * Datasets that already have a committed report (stamped) and no summary row: every dataset the
 * sweep reported on before `dataset_availability` existed, and any whose summary write failed.
 * Never tried first, then the least recently tried (`$.availability_summary_tried_at`), so a block
 * of repositories that keep failing cannot hold every pass.
 */
export const AVAILABILITY_SUMMARY_BACKFILL_SQL = `SELECT d.dataset_id, d.github_repo,
       json_extract(d.sweep_stamps, '${AVAILABILITY_REPORT_AT_PATH}') AS report_at
  FROM datasets d
 WHERE d.github_repo IS NOT NULL
   AND json_extract(d.sweep_stamps, '${AVAILABILITY_REPORT_AT_PATH}') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM dataset_availability a WHERE a.dataset_id = d.dataset_id)
 ORDER BY json_extract(d.sweep_stamps, '${AVAILABILITY_SUMMARY_TRIED_AT_PATH}') IS NOT NULL,
          json_extract(d.sweep_stamps, '${AVAILABILITY_SUMMARY_TRIED_AT_PATH}') ASC,
          d.dataset_id
 LIMIT ?`;

/** A read that gave no summary: tried last next time. The COALESCE is load-bearing (#1183). */
export const AVAILABILITY_SUMMARY_TRIED_SQL = `UPDATE datasets SET sweep_stamps = json_set(COALESCE(sweep_stamps, '{}'), '${AVAILABILITY_SUMMARY_TRIED_AT_PATH}', ?) WHERE dataset_id = ?`;

/** A committed report is a few KB per missing file; anything larger is not read whole. Enforced
 *  on the bytes as they arrive, not on `Content-Length`, which a chunked answer does not send. */
export const SUMMARY_READ_MAX_BYTES = 8 * 1024 * 1024;

/**
 * How much older than the dataset's `availability_report_at` stamp a committed report may be and
 * still be the one that stamp records. The stamp is written seconds after the commit, so a report
 * older than this is an earlier one, which GitHub's raw cache (300 s) can still serve after a new
 * commit; storing it would put an old figure under a new stamp.
 */
export const SUMMARY_STAMP_TOLERANCE_MS = 15 * 60_000;

/** Epoch ms of an ISO time or of SQLite's zone-less `datetime()` shape (UTC), or null. */
function parseUtc(ts: string | null): number | null {
  if (!ts) return null;
  const ms = Date.parse(ts.includes("T") ? ts : `${ts.replace(" ", "T")}Z`);
  return Number.isNaN(ms) ? null : ms;
}

export { readCappedText };
const SUMMARY_READ_TIMEOUT_MS = 10_000;

export interface AvailabilitySummaryBackfillResult {
  examined: number;
  written: number;
  /** No answer, or an answer that is not this dataset's report: nothing written, tried again later. */
  failed: number;
}

/** The summary fields of a committed report, or null when the text is not one for `datasetId`. */
export function summaryFromCommittedReport(
  datasetId: string,
  text: string,
): AvailabilityReport | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null) return null;
  const r = json as Record<string, unknown>;
  const c = r.completeness as Record<string, unknown> | undefined;
  const isCount = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
  if (
    r.dataset_id !== datasetId ||
    (r.version !== null && typeof r.version !== "string") ||
    typeof r.complete !== "boolean" ||
    typeof r.generated_at !== "string" ||
    typeof c !== "object" ||
    c === null ||
    !isCount(c.files_present) ||
    !isCount(c.files_declared) ||
    (c.pct_bytes !== null && typeof c.pct_bytes !== "number")
  ) {
    return null;
  }
  return json as AvailabilityReport;
}

/**
 * Read back the committed `.nemar/availability-report.json` of up to
 * {@link AVAILABILITY_SUMMARY_BACKFILL_MAX} stamped datasets with no summary row, and store its
 * summary. Read from `main` through GitHub's raw host with the datasets token, which serves a
 * private repository and spends no REST quota. Never throws: a token that cannot be had, or a read
 * that fails, writes no summary (a failed read is never a verdict, ADR 0053's sweep rule) and only
 * marks the attempt.
 */
export async function backfillAvailabilitySummaries(
  env: Bindings,
  opts: { limit?: number; now?: Date } = {},
): Promise<AvailabilitySummaryBackfillResult> {
  const limit = Math.min(
    Math.max(opts.limit ?? AVAILABILITY_SUMMARY_BACKFILL_MAX, 1),
    AVAILABILITY_SUMMARY_BACKFILL_MAX,
  );
  const result: AvailabilitySummaryBackfillResult = { examined: 0, written: 0, failed: 0 };
  let rows: { dataset_id: string; github_repo: string; report_at: string | null }[];
  try {
    const res = await env.DB.prepare(AVAILABILITY_SUMMARY_BACKFILL_SQL)
      .bind(limit)
      .all<{ dataset_id: string; github_repo: string; report_at: string | null }>();
    rows = res.results ?? [];
  } catch (err) {
    console.error("[availability-report] summary backfill candidate query failed:", err);
    return result;
  }
  if (rows.length === 0) return result;
  result.examined = rows.length;

  const triedAt = (opts.now ?? new Date()).toISOString();
  const markTried = async (datasetId: string) => {
    result.failed++;
    await env.DB.prepare(AVAILABILITY_SUMMARY_TRIED_SQL)
      .bind(triedAt, datasetId)
      .run()
      .catch((err: unknown) => {
        console.error(`[availability-report] summary attempt for ${datasetId} not marked:`, err);
      });
  };

  let pat: string;
  try {
    pat = await getDatasetsToken(env);
  } catch (err) {
    console.error("[availability-report] summary backfill has no GitHub token:", err);
    for (const r of rows) await markTried(r.dataset_id);
    return result;
  }
  for (const { dataset_id, github_repo, report_at } of rows) {
    const repo = github_repo.split("/")[1];
    if (!repo) {
      await markTried(dataset_id);
      continue;
    }
    const url = rawContentUrl(
      env.GITHUB_RAW_BASE ?? GITHUB_RAW_ORIGIN,
      repo,
      REPORT_BRANCH,
      ".nemar/availability-report.json",
    );
    let report: AvailabilityReport | null = null;
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${pat}`, "User-Agent": "NEMAR-API" },
        signal: AbortSignal.timeout(SUMMARY_READ_TIMEOUT_MS),
      });
      if (response.ok) {
        const text = await readCappedText(response, SUMMARY_READ_MAX_BYTES);
        report = text === null ? null : summaryFromCommittedReport(dataset_id, text);
      } else {
        await response.body?.cancel().catch(() => {});
      }
    } catch (err) {
      console.error(`[availability-report] reading the report of ${dataset_id} failed:`, err);
    }
    // An older report than the stamp records is a stale copy: tried again later, not stored.
    const generated = report === null ? null : parseUtc(report.generated_at);
    const stamped = parseUtc(report_at);
    if (
      report !== null &&
      (generated === null || (stamped !== null && generated < stamped - SUMMARY_STAMP_TOLERANCE_MS))
    ) {
      report = null;
    }
    if (report === null) {
      await markTried(dataset_id);
      continue;
    }
    try {
      await env.DB.prepare(DATASET_AVAILABILITY_UPSERT_SQL)
        .bind(...datasetAvailabilityParams(report))
        .run();
      result.written++;
    } catch (err) {
      console.error(`[availability-report] summary for ${dataset_id} not stored:`, err);
      await markTried(dataset_id);
    }
  }
  return result;
}

/**
 * D1 queries one summary pass can make, at most: its candidate select, and for each of its
 * {@link AVAILABILITY_SUMMARY_BACKFILL_MAX} rows an upsert and, when that fails, the attempt's mark
 * (a read that fails marks without an upsert). Each statement is also one subrequest, beside the
 * row's one raw read and the pass's token.
 */
export const AVAILABILITY_SUMMARY_PASS_D1_MAX = 1 + 2 * AVAILABILITY_SUMMARY_BACKFILL_MAX;

/** What one invocation keeps for everything but the passes: auth, the remaining count, the token. */
const AVAILABILITY_SUMMARY_SWEEP_RESERVE_D1 = 100;

/**
 * Summary passes one admin call may run (`?summary-passes=N` on the sweep route): as many as fit in
 * one invocation's D1 allowance ({@link D1_QUERIES_PER_INVOCATION}, 1,000) after the reserve, at
 * {@link AVAILABILITY_SUMMARY_PASS_D1_MAX} (101) each: 8 passes, 400 summaries. Their subrequests
 * (about 155 a pass, 1,240 in all) are far inside the subrequest allowance. About 650 mirrors (and
 * the rest of the stamped fleet) are covered in 2 to 3 calls, where the daily cron's one pass a
 * day would take two weeks.
 */
export const AVAILABILITY_SUMMARY_PASSES_MAX = Math.floor(
  (D1_QUERIES_PER_INVOCATION - AVAILABILITY_SUMMARY_SWEEP_RESERVE_D1) /
    AVAILABILITY_SUMMARY_PASS_D1_MAX,
);

/** Stamped datasets still without a summary row: what the summary passes have left. */
export const AVAILABILITY_SUMMARY_REMAINING_SQL = `SELECT COUNT(*) AS n
  FROM datasets d
 WHERE d.github_repo IS NOT NULL
   AND json_extract(d.sweep_stamps, '${AVAILABILITY_REPORT_AT_PATH}') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM dataset_availability a WHERE a.dataset_id = d.dataset_id)`;

export interface AvailabilitySummaryPassesResult extends AvailabilitySummaryBackfillResult {
  /** Passes run, at most the ones asked for. */
  passes: number;
  /** Stamped datasets still without a summary, failures included; null when the count failed. */
  remaining: number | null;
}

/**
 * The summary backfill run up to `passes` times in one invocation (clamped to
 * [1, {@link AVAILABILITY_SUMMARY_PASSES_MAX}]), for the availability sweep over every mirror after
 * a deploy. It stops early when a pass finds fewer candidates than it may take (nothing is left)
 * or writes none (every read failed: the next call, later, tries them again). A pass's failures go
 * to the back (`$.availability_summary_tried_at`), so a later pass reads other datasets. Never
 * throws.
 */
export async function runAvailabilitySummaryPasses(
  env: Bindings,
  opts: { passes?: number; now?: Date } = {},
): Promise<AvailabilitySummaryPassesResult> {
  const passes = Math.min(Math.max(opts.passes ?? 1, 1), AVAILABILITY_SUMMARY_PASSES_MAX);
  const result: AvailabilitySummaryPassesResult = {
    passes: 0,
    examined: 0,
    written: 0,
    failed: 0,
    remaining: null,
  };
  while (result.passes < passes) {
    const pass = await backfillAvailabilitySummaries(env, { now: opts.now });
    result.passes++;
    result.examined += pass.examined;
    result.written += pass.written;
    result.failed += pass.failed;
    if (pass.examined < AVAILABILITY_SUMMARY_BACKFILL_MAX || pass.written === 0) break;
  }
  try {
    const row = await env.DB.prepare(AVAILABILITY_SUMMARY_REMAINING_SQL).first<{ n: number }>();
    result.remaining = row?.n ?? null;
  } catch (err) {
    console.error("[availability-report] summary remaining count failed:", err);
  }
  return result;
}

/**
 * The availability report sweep's own trigger (production's `[triggers]` in wrangler-sccn.toml),
 * daily at 03:50 UTC (#3300). It ran in the shared 03:00 invocation until that invocation died of
 * `exceededMemory` (128 MB): its manifest read and report write are the heaviest of the daily jobs,
 * so it runs in its own invocation. The 128 MB limit is per isolate, not per invocation, so what
 * keeps the daily jobs' memory out of its way is time: fifty minutes after the daily tick, which is
 * done by then, and on a minute no other trigger uses.
 */
export const AVAILABILITY_REPORT_SWEEP_CRON = "50 3 * * *";

/**
 * Cron-only wrapper (issue #1166, Option 2). `runAvailabilityReportSweep`
 * itself stays UNGUARDED on purpose: `POST
 * /admin/datasets/availability-report-sweep` calls it directly and is not
 * environment-gated, so an operator can still drive a backfill outside
 * production. On staging AVAILABILITY_REPORT_SWEEP_BASE_WHERE's
 * `exemplarOrFragment()` carve-out (issue #1168) reaches the exemplar fleet
 * in addition to `nm099999`, since the fleet is inserted `is_sandbox = 1`
 * but is exempted from the sandbox exclusion via `is_exemplar = 1`. Only
 * the recurring scheduled caller needs the production fence, so the guard
 * lives here instead of inside the sweep -- guarding the sweep itself would
 * quietly take the admin route down outside production too.
 *
 * Returns `null` when skipped so the `scheduled()` call site can tell "ran
 * with nothing to do" (a real result with `processed: 0`) apart from "did not
 * run at all". The call site's `if (!r) return` is what acts on that. Without
 * it the summary line would not be "fabricated" -- its own
 * `processed > 0 || remaining > 0` gate already suppresses an all-zero
 * result -- the failure is that reading `r.processed` off `null` throws, and
 * the chained `.catch()` then reports a skipped run as a crashed one
 * ("sweep failed: TypeError"). #1167 review, finding 2.
 */
export async function runAvailabilityReportSweepCron(
  env: Bindings,
): Promise<AvailabilityReportSweepResult | null> {
  if (isNonProductionEnv(env)) {
    console.log("[availability-report-sweep] skipped (non-production)");
    return null;
  }
  return runAvailabilityReportSweep(env);
}
