/**
 * The server acknowledges an OpenNeuro mirror's unread formats and image or document files, and
 * names why every held mirror is held (ADR 0157, epic #2713, #2715).
 *
 * A mirror (`on` id) is a copy of an OpenNeuro snapshot whose bytes are public upstream under the
 * upstream's license. When its identifier screen needs an acknowledgment, the server records one
 * itself, under the rules of the batch acknowledgment (ADR 0086, amendments of 2026-11-25 and
 * 2026-11-28), and the release (`import-release.ts`, ADR 0156) then publishes it. The rules are
 * not new: `screenEligibility`, `treeEligibility`, `lineageEligibility`, `reasonEligibility` and
 * `buildAckReason` from `shared/upstream-ack.ts`, so a photo, face or questionnaire file, a BIDS
 * photograph, a direct identifier, a free-text finding or an unread sidecar is never acknowledged
 * here. Recording dates are acknowledged under the credited rule when the mirror's own
 * `SourceDatasets` entry (which the import writes, ADR 0111) names the snapshot (owner, 2026-12-03).
 * Three things differ for a mirror, and only for a mirror:
 *
 *   - The publication-queue measurement (`not_measured`) is replaced by the screen's own counts:
 *     the screen walked the history (a screen that could not says `history-unread`, which the rule
 *     refuses), its `image-or-document-file` count covers every image or document path of the tree
 *     and the history, and its `bids_photo_files` counts the BIDS photographs there, which the path
 *     scan never flags. Any BIDS photograph, or no such count, holds the mirror as
 *     `photo-or-face`; so does an image or document count above the screened tree's own (the
 *     history holds a file the server cannot name). Nothing is assumed about a file nobody listed.
 *   - The lineage gains the mirror's own snapshot: `10.18112/openneuro.<ds>.v<tag>`, from the
 *     dataset's `source_id` and the tag its own `SourceDatasets` entry names at the screened
 *     commit, the recorded upstream tag of the version whose git tag is that commit, or else the
 *     recorded OpenNeuro snapshots newest first (one no registry holds gives way to the next
 *     older one). The existing OpenNeuro resolver reads the DOI with origin
 *     `mirror`, which supplies a license lookup only. The reason must name that snapshot or the
 *     mirror is held as `license-unknown`.
 *   - The recorder is the import's administrator account (the request's `requested_by`, the account
 *     the release attributes a clear release to), checked as an active administrator here and in
 *     the record's own guard.
 *
 * The acknowledgment is recorded with `identifier_screen_ack_automated = 1` (migration 0182), the
 * reason from `buildAckReason` naming the upstream id and tag, and an audit row in the same
 * transaction. Its guard admits only an `on` request still `requested`, with no acknowledgment on
 * record, whose stored screen is exactly the one evaluated, requested by an active administrator:
 * no other request can ever carry an automatic one.
 *
 * Every held mirror carries one cause (`HELD_CAUSES`) and a detail (the refusal or the release
 * outcome, as a word): this module names the screen's causes and stamps them on the request
 * (`held_cause`, `held_detail`, `held_at`, `held_since`); `import-release.ts` stamps the rest. A
 * read that failed is stamped with a detail that starts `retry:`, which the tick tries again; a
 * verdict is never drawn from an infrastructure failure (ADR 0053).
 */

import { type KeySet, OPENNEURO_MIRROR_ID_RE } from "../../../shared/content-recovery-report.js";
import {
  CI_PENDING_BLOCK_REASONS,
  type PublicationBlockReason,
} from "../../../shared/contract/publication.js";
import {
  HELD_CAUSES,
  type HeldCause,
  isHeldCause,
} from "../../../shared/contract/publish-metrics.js";
import { toVersionTag } from "../../../shared/contract/version.js";
import { DATE_KINDS, type FindingKind, scanPaths } from "../../../shared/identifier-scan.js";
import {
  DATASET_STATUSES,
  type ScreenReport,
  type ScreenState,
  screenGate,
} from "../../../shared/identifier-screen-report.js";
import { isSourceTag, sourceSnapshotOf } from "../../../shared/source-snapshot.js";
import { UPSTREAM_ACK_EXCLUSIONS } from "../../../shared/upstream-ack-excluded.js";
import {
  ACK_CREDITED_KINDS,
  ACK_ELIGIBLE_KINDS,
  type CreditedNeed,
  type D2Exclusions,
  type ImportAttestationRow,
  type NotEligibleReason,
  UPSTREAM_ACK_ANCHOR,
  UPSTREAM_ACK_DOCS_URL,
  attestedKeySetOf,
  buildAckReason,
  exclusionsOf,
  isAttestedFifReason,
  lineageEligibility,
  needsCredit,
  reasonEligibility,
  screenEligibility,
  treeEligibility,
} from "../../../shared/upstream-ack.js";
import { AUDIT_DETAILS_MAX_BYTES, auditLogParams } from "../db/audit-log";
import { readResponseJson } from "../lib/response-json";
import { readDatasetLineage } from "../routes/admin/license-lineage";
import { type Bindings, ROLE_HIERARCHY, hasRole, parseRole } from "../types/bindings";
import { ACTIVE_ACCOUNT_STATUSES, isActiveAccountStatus } from "./account-tier";
import { isNonProductionEnv } from "./environment";
import { getFileContent, getMainBranchSha } from "./github";
import { getDatasetsToken } from "./github-auth";
import { GITHUB_API, ORG_NAME } from "./github/shared";
import { githubFetchWithRetry } from "./github/transport";
import { isScreenExempt, readStoredReport, readStoredState } from "./identifier-screen-stored";
import { errorMessage, extractRepoName } from "./repo-metadata";
import { readUpstreamAccess } from "./upstream-access";

export { HELD_CAUSES, type HeldCause, isHeldCause };

/** An OpenNeuro mirror's id. Only these are ever acknowledged or released by the server. */
export const MIRROR_ID_RE = OPENNEURO_MIRROR_ID_RE;

/** The same id shape as a SQL GLOB, for the acknowledgment's own guard. */
const MIRROR_ID_GLOB = "on[0-9][0-9][0-9][0-9][0-9][0-9]";

/** The stored screen states that ask for an acknowledgment, as a SQL list (module constant). */
export const ACKNOWLEDGE_STATES_SQL = DATASET_STATUSES.filter(
  (s) => screenGate(s) === "acknowledge",
)
  .map((s) => `'${s}'`)
  .join(", ");

/** The audit action an acknowledgment writes, the batch's and the approval's alike. */
export const ACK_AUDIT_ACTION = "identifier_screen_acknowledged";

/** A held detail that starts with this is a read that failed: the tick tries the request again. */
export const RETRY_DETAIL_PREFIX = "retry:";

/**
 * The final `license-unknown` detail stamped before the recorded OpenNeuro snapshots were read
 * ("An OpenNeuro mirror's license is its upstream's"). The release sweep evaluates a hold with this
 * detail again, so a mirror held then is healed without a data edit; no detail written now starts
 * with it.
 */
export const LEGACY_NO_SNAPSHOT_DETAIL_PREFIX = "no snapshot tag:";

/**
 * The finding kinds the import scrub changes (ADR 0089, `src/lib/import-scrub.ts`): the person
 * fields of an EDF/BDF header (`scrubEdfHeader`'s patient and recording kinds) and a value under
 * an identifier key in a JSON file (`blankIdentifierJsonKeys`). On an import already pushed the
 * scrub cannot run again (its originals are in history), so these are `scrub-needed`: the ADR 0085
 * correction tooling, run by an administrator. Dates are not here: they are `dates`.
 */
export const SCRUB_FIXED_KINDS: ReadonlySet<FindingKind> = new Set<FindingKind>([
  "edf-patient-name",
  "edf-patient-code",
  "edf-patient-recordnumber",
  "edf-patient-freetext",
  "edf-patient-birthdate",
  "edf-patient-nonascii",
  "edf-patient-age",
  "edf-recording-freetext",
  "edf-recording-technician",
  "edf-recording-nonascii",
  "json-identifier-key",
]);

/** Date kinds, the scanner's own and a date slot holding text, which a person reads. */
const DATE_LIKE_KINDS: ReadonlySet<FindingKind> = new Set<FindingKind>([
  ...DATE_KINDS,
  "edf-startdate-unparsed",
]);

// ============================================================================
// Accounts and the importer's hold
// ============================================================================

/** The roles at or above `admin`, and the account statuses that are active, as SQL lists. */
const ADMIN_ROLES_SQL = (Object.keys(ROLE_HIERARCHY) as (keyof typeof ROLE_HIERARCHY)[])
  .filter((r) => hasRole(r, "admin"))
  .map((r) => `'${r}'`)
  .join(", ");
const ACTIVE_STATUSES_SQL = ACTIVE_ACCOUNT_STATUSES.map((s) => `'${s}'`).join(", ");

/** The account is an active administrator now (the same test `resolveApprover` makes). */
export async function isActiveAdmin(db: D1Database, userId: number): Promise<boolean> {
  const u = await db
    .prepare("SELECT username, role, status, deleted_at FROM users WHERE id = ?")
    .bind(userId)
    .first<{
      username: string | null;
      role: string | null;
      status: string;
      deleted_at: string | null;
    }>();
  if (!u || u.deleted_at !== null || !isActiveAccountStatus(u.status)) return false;
  const role = parseRole(u.role, u.username ?? undefined);
  return role !== null && hasRole(role, "admin");
}

/**
 * The words every hold the importer writes on a request begins with (`IMPORTER_HOLD_REASONS` in
 * `src/lib/import-publication.ts`, pinned to this by a test). A held import is published only by a
 * person's explicit approval: the server never releases it.
 */
export const IMPORTER_HOLD_PREFIX = "Held by the importer (ADR 0089):";

/**
 * SQL: the publication request `pr` is denied by the importer's hold, filed in the current attempt
 * of the import job `j`. The held list and the publish metrics both read an importer-held mirror
 * with it, so the two never disagree on which ones there are. The prefix holds no quote.
 */
export const IMPORTER_HELD_IN_ATTEMPT_SQL = `pr.status = 'denied'
            AND substr(pr.denied_reason, 1, ${IMPORTER_HOLD_PREFIX.length}) = '${IMPORTER_HOLD_PREFIX}'
            AND j.attempt_started_at IS NOT NULL AND pr.requested_at >= j.attempt_started_at`;

/**
 * Did the importer hold this dataset's publication in its current attempt? A request denied with
 * one of the importer's hold reasons, filed at or after the job's `attempt_started_at`. `+pr.status` keeps
 * SQLite on the dataset's index: by status it reads every denied request.
 */
export async function importerHeld(db: D1Database, datasetId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS held FROM publication_requests pr
         JOIN import_jobs j ON j.dataset_id = pr.dataset_id
        WHERE pr.dataset_id = ? AND +pr.status = 'denied'
          AND substr(pr.denied_reason, 1, ${IMPORTER_HOLD_PREFIX.length}) = ?
          AND j.attempt_started_at IS NOT NULL AND pr.requested_at >= j.attempt_started_at
        LIMIT 1`,
    )
    .bind(datasetId, IMPORTER_HOLD_PREFIX)
    .first<{ held: number }>();
  return row !== null;
}

/**
 * May the server publish this mirror by itself? An `on` id, in production (the release runs only
 * there), that the importer did not hold in its current attempt. The admin mail's line asks this
 * before it says a mirror may be published automatically. False on any error.
 */
export async function mirrorMayAutoPublish(env: Bindings, datasetId: string): Promise<boolean> {
  if (!MIRROR_ID_RE.test(datasetId) || isNonProductionEnv(env)) return false;
  try {
    return !(await importerHeld(env.DB, datasetId));
  } catch {
    return false;
  }
}

// ============================================================================
// Causes (pure)
// ============================================================================

/** The finding kinds a report holds (count above zero), header kinds of flagged files included. */
function kindsOf(report: ScreenReport): FindingKind[] {
  const scan = report.scan;
  const out = new Set<FindingKind>();
  for (const byKind of [scan?.findings_by_kind, scan?.edf_bdf_files_by_kind]) {
    for (const [k, n] of Object.entries(byKind ?? {})) if ((n ?? 0) > 0) out.add(k as FindingKind);
  }
  return [...out];
}

/**
 * Why a finding the acknowledgment does not cover holds the request: a kind no rule covers wins
 * (`no-rule`), then a kind the import scrub fixes (`scrub-needed`), then a date (`dates`).
 */
function findingsCause(report: ScreenReport | null): HeldCause {
  if (!report) return "screen-missing";
  const kinds = kindsOf(report).filter(
    (k) => !ACK_ELIGIBLE_KINDS.has(k) && !ACK_CREDITED_KINDS.has(k),
  );
  if (kinds.some((k) => !SCRUB_FIXED_KINDS.has(k) && !DATE_LIKE_KINDS.has(k))) return "no-rule";
  if (kinds.some((k) => SCRUB_FIXED_KINDS.has(k))) return "scrub-needed";
  if (kinds.length > 0) return "dates";
  // Every kind is covered, so the refusal is the flagged EDF/BDF file whose kinds are unnamed.
  return "no-rule";
}

/**
 * The cause of a refusal by the batch rule. Null for a refusal that is not a hold (the request is
 * not awaiting an administrator, or already acknowledged).
 */
export function causeOfRefusal(
  reason: NotEligibleReason,
  report: ScreenReport | null,
  credited: CreditedNeed | null,
): HeldCause | null {
  switch (reason) {
    case "no_request":
    case "not_requested":
    case "exempt":
    case "already_acknowledged":
      return null;
    case "no_screen":
    case "screen_stale":
    case "head_unverified":
      return "screen-missing";
    case "screen_state":
      return report?.scan?.status === "direct-identifiers" ? "direct-identifier" : "no-rule";
    case "finding_kind":
      return findingsCause(report);
    case "screen_incomplete":
    case "person_field_unread":
    case "annotations_budget":
    case "tree_unreadable":
    case "reason_too_long":
    case "evaluation_failed":
      return "no-rule";
    case "excluded":
    case "photo_file":
    case "not_measured":
      return "photo-or-face";
    case "lineage_not_credited":
    case "upstream_access":
      // Recording dates need the dataset's credit of an open upstream; a partial read alone is
      // about the license's record.
      return credited !== null && credited.kinds.length > 0 ? "dates" : "license-unknown";
    case "lineage_unreadable":
    case "lineage_outcome":
    case "lineage_no_own_record":
      return "license-unknown";
  }
}

/** The cause an acknowledgment covers, in the order the reason lists it. */
function acknowledgedCause(report: ScreenReport, credited: CreditedNeed): HeldCause {
  const formats = Object.keys(report.scan?.unscreened_formats ?? {}).length;
  if (formats > 0 || credited.reasons.length > 0) return "unread-format";
  const kinds = new Set(kindsOf(report));
  if (kinds.has("image-or-document-file") || kinds.has("tooling-debris")) {
    return "image-or-document";
  }
  if (credited.kinds.length > 0) return "dates";
  // A screen state that asks for an acknowledgment with nothing listed: what it did not read.
  return "unread-format";
}

/** D2's measurement, with this mirror counted as measured (the screen's counts replace it). */
function mirrorExclusions(datasetId: string): D2Exclusions {
  const d2 = exclusionsOf(UPSTREAM_ACK_EXCLUSIONS);
  return { measured: new Set([...d2.measured, datasetId]), excluded: d2.excluded };
}

/**
 * The BIDS photograph check on the screen's own count, over the tree and the history: absent (a
 * screen that did not count them) or above zero holds the mirror. Null when it passes.
 */
function photoRefusal(report: ScreenReport): { cause: HeldCause; detail: string } | null {
  const n = report.scan?.bids_photo_files;
  if (n === undefined) {
    return { cause: "photo-or-face", detail: "the screen did not count BIDS photographs" };
  }
  if (n > 0) return { cause: "photo-or-face", detail: "photo_file" };
  return null;
}

type ScreenCause =
  | { acknowledgeable: true; cause: HeldCause }
  | { acknowledgeable: false; cause: HeldCause; detail: string };

/**
 * The screen half of the rule, with no network: the cause a mirror's screen holds it for, or
 * which cause an acknowledgment of it would cover. For a request still awaiting an administrator.
 * A clear screen holds nothing (`pending`: the release has not run yet).
 */
export function screenCause(datasetId: string, rawState: unknown, rawReport: unknown): ScreenCause {
  const state = readStoredState(rawState);
  const report = readStoredReport(rawReport);
  const gate = screenGate(state as ScreenState | null);
  if (gate === "blocks") {
    return { acknowledgeable: false, cause: "direct-identifier", detail: "screen_state" };
  }
  if (gate === "clear") return { acknowledgeable: false, cause: "pending", detail: "screen_clear" };
  if (gate !== "acknowledge") {
    return { acknowledgeable: false, cause: "screen-missing", detail: `screen_${gate}` };
  }
  const screen = screenEligibility({
    datasetId,
    exempt: isScreenExempt(datasetId),
    requestStatus: "requested",
    acknowledged: false,
    screenState: state,
    report,
    exclusions: mirrorExclusions(datasetId),
  });
  if (!screen.eligible) {
    return {
      acknowledgeable: false,
      cause: causeOfRefusal(screen.reason, report, null) ?? "no-rule",
      detail: screen.reason,
    };
  }
  const photo = photoRefusal(report as ScreenReport);
  if (photo) return { acknowledgeable: false, ...photo };
  return {
    acknowledgeable: true,
    cause: acknowledgedCause(report as ScreenReport, screen.credited),
  };
}

/**
 * Does this mirror's screen pass the rule's screen half? The per-screen admin mail's line, beside
 * `mirrorMayAutoPublish`; the file list, the lineage and the release may still hold it, which the
 * line says.
 */
export function mirrorScreenAcknowledgeable(
  datasetId: string,
  rawState: unknown,
  rawReport: unknown,
): boolean {
  if (!MIRROR_ID_RE.test(datasetId)) return false;
  try {
    return screenCause(datasetId, rawState, rawReport).acknowledgeable;
  } catch {
    // The exclusions do not check: the mail says nothing it cannot stand behind.
    return false;
  }
}

/** A held request as the queue and the metrics read it. */
export interface HeldRow {
  dataset_id: string;
  status: string;
  block_reason: string | null;
  held_cause: string | null;
  held_detail: string | null;
  held_at: string | null;
  identifier_screen_status: string | null;
  identifier_screen_report: string | null;
  identifier_screen_at: string | null;
  identifier_screen_ack_at: string | null;
  /** The mirror's import job's status, null when it has none. */
  job_status: string | null;
  /** The job's recorded data check for its current attempt (ADR 0156). */
  data_verified_commit: string | null;
  /** When the job's current attempt started; null for a job whose attempt predates migration 0181. */
  attempt_started_at: string | null;
}

const BIDS_FAILED: PublicationBlockReason = "bids_validation_failed";
const SCREEN_FINDINGS: PublicationBlockReason = "identifier_screen_findings";

/**
 * The release's job gate as a held row shows it (ADR 0156): `job-not-complete` when the import job
 * is not `complete`, `data-unverified` when its current attempt recorded no data
 * check, else null. The release refuses on either with the same words. A job whose attempt
 * predates migration 0181 (no `attempt_started_at`, or no job row at all) never recorded a check
 * and keeps the manual approval: no gate, so its block reason or stored cause stands.
 */
export function jobGateOf(row: HeldRow): "job-not-complete" | "data-unverified" | null {
  if (row.attempt_started_at === null) return null;
  if (row.job_status !== "complete") return "job-not-complete";
  if (row.data_verified_commit === null) return "data-unverified";
  return null;
}

/**
 * The one cause of a held mirror request, and the word behind it. An importer's hold (a denied
 * request, the queue's only denied one) is `scrub-needed`: only a person's approval publishes it.
 * A request whose import job is not complete, or whose data is unverified, is held by a release
 * gate whatever else holds it, because the release can take it only once finalize has run to the
 * end (ADR 0156); the detail is the gate's word. Otherwise a blocked request is named by its block
 * reason, which is current, and the release never decides it. A request awaiting an administrator
 * carries the cause the release stamped, unless the stamp predates the screen it now holds; then,
 * or before any stamp, an acknowledged request is held by a release gate, and any other is named by
 * its screen alone. The detail is the stamped one.
 */
export function heldCauseDetailOf(row: HeldRow): { cause: HeldCause; detail: string | null } {
  if (row.status === "denied") return { cause: "scrub-needed", detail: row.held_detail };
  const gate = jobGateOf(row);
  if (gate !== null) return { cause: "release-gate", detail: gate };
  return { cause: storedOrScreenCause(row), detail: row.held_detail };
}

/** The one cause of a held mirror request ({@link heldCauseDetailOf}). */
export function heldCauseOf(row: HeldRow): HeldCause {
  return heldCauseDetailOf(row).cause;
}

function storedOrScreenCause(row: HeldRow): HeldCause {
  if (row.status === "blocked") {
    if ((CI_PENDING_BLOCK_REASONS as readonly (string | null)[]).includes(row.block_reason)) {
      return "bids-pending";
    }
    if (row.block_reason === BIDS_FAILED) return "bids-failed";
    if (row.block_reason === SCREEN_FINDINGS) return "direct-identifier";
    return isHeldCause(row.held_cause) ? row.held_cause : "no-rule";
  }
  const stale =
    row.held_at !== null &&
    row.identifier_screen_at !== null &&
    row.held_at < row.identifier_screen_at;
  if (isHeldCause(row.held_cause) && !stale) return row.held_cause;
  if (row.identifier_screen_ack_at !== null) return "release-gate";
  try {
    return screenCause(row.dataset_id, row.identifier_screen_status, row.identifier_screen_report)
      .cause;
  } catch {
    return "no-rule";
  }
}

// ============================================================================
// Reads
// ============================================================================

/** A recursive tree listing: the paths, or why there are none. */
export type TreeRead =
  | { kind: "ok"; paths: string[] }
  /** GitHub answered with a listing too large to be whole: an answer, not a failure. */
  | { kind: "truncated" }
  /** The call failed: nothing is known (ADR 0053), so a caller asks again later. */
  | { kind: "failed" };

/**
 * Every blob path of the screened commit, from one recursive tree listing (GitHub resolves a commit
 * sha to its tree). A truncated listing cannot say a file is absent; a failed call says nothing
 * at all. The repository is addressed by the dataset id, as the screen addresses it. The batch
 * acknowledgment's route reads the tree with this too.
 */
export async function readTreePaths(
  datasetId: string,
  head: string,
  token: string,
): Promise<TreeRead> {
  try {
    const res = await githubFetchWithRetry(
      `${GITHUB_API()}/repos/${ORG_NAME}/${datasetId}/git/trees/${head}?recursive=1`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github.v3+json",
          "User-Agent": "NEMAR-API",
        },
      },
    );
    if (!res.ok) {
      await res.body?.cancel();
      return { kind: "failed" };
    }
    const body = await readResponseJson<{
      tree?: Array<{ path?: unknown; type?: unknown }>;
      truncated?: unknown;
    }>(res);
    if (!Array.isArray(body.tree)) return { kind: "failed" };
    if (body.truncated !== false) return { kind: "truncated" };
    return {
      kind: "ok",
      paths: body.tree.flatMap((e) =>
        e.type === "blob" && typeof e.path === "string" ? [e.path] : [],
      ),
    };
  } catch (err) {
    console.error(`[import-auto-ack] tree read failed for ${datasetId}: ${errorMessage(err)}`);
    return { kind: "failed" };
  }
}

/** How many of `paths` the screen counts as image or document files. */
function imageCount(paths: readonly string[]): number {
  return scanPaths([...paths]).filter((f) => f.kind === "image-or-document-file").length;
}

/**
 * The commit a git ref names in a dataset repository (an annotated tag resolved). `missing` is
 * GitHub's 404, an answer (the tag is not there); any other failure is `failed`, asked again.
 */
async function commitOfRef(
  datasetId: string,
  ref: string,
  token: string,
): Promise<{ kind: "ok"; sha: string } | { kind: "missing" } | { kind: "failed" }> {
  const res = await githubFetchWithRetry(
    `${GITHUB_API()}/repos/${ORG_NAME}/${datasetId}/commits/${encodeURIComponent(ref)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.sha",
        "User-Agent": "NEMAR-API",
      },
    },
  );
  if (!res.ok) {
    await res.body?.cancel();
    return res.status === 404 ? { kind: "missing" } : { kind: "failed" };
  }
  const sha = (await res.text()).trim();
  return /^[0-9a-f]{40}$/.test(sha) ? { kind: "ok", sha } : { kind: "failed" };
}

/** The OpenNeuro snapshot DOI used for the license lookup, or why it could not be selected. */
type UpstreamDoi =
  | {
      kind: "ok";
      /**
       * The snapshot DOIs to read, in order: one for a pinned tag, every recorded snapshot with a
       * usable tag (newest first) otherwise.
       */
      dois: string[];
      basis: "own-entry" | "version" | "openneuro-snapshot";
      /** Why no tag was pinned, for the hold when no recorded snapshot resolves. */
      unpinned: string | null;
    }
  | { kind: "none"; detail: string }
  | { kind: "retry"; detail: string };

/**
 * The recorded snapshots one evaluation reads at most: each candidate re-reads the repository and
 * registries, and the release sweep evaluates up to RELEASE_SWEEP_LIMIT rows per tick within the
 * Worker's subrequest budget.
 */
const MAX_SNAPSHOT_CANDIDATES = 5;

const snapshotDoi = (sourceId: string, tag: string) => `10.18112/openneuro.${sourceId}.v${tag}`;

/**
 * Prefer the tag in `SourceDatasets` at the screened commit, then the recorded `source_version`
 * of the latest version if its git tag resolves to the screened commit. Without either pin,
 * use the newest recorded snapshot as described in “An OpenNeuro mirror's license is its upstream's”.
 */
async function mirrorUpstreamDoi(
  env: Bindings,
  datasetId: string,
  sourceId: string,
  repo: string,
  head: string,
  token: string,
): Promise<UpstreamDoi> {
  const text = await getFileContent(repo, "dataset_description.json", token, head);
  let desc: unknown = null;
  try {
    desc = text === null ? null : JSON.parse(text);
  } catch {
    desc = null;
  }
  const own = sourceSnapshotOf(desc, sourceId).source_version;
  if (own !== null) {
    return { kind: "ok", dois: [snapshotDoi(sourceId, own)], basis: "own-entry", unpinned: null };
  }
  const version = await versionUpstreamDoi(env, datasetId, sourceId, head, token);
  if (version.kind !== "none") return version;

  const snapshots = await env.DB.prepare(
    `SELECT tag FROM openneuro_snapshot_times WHERE source_id = ?
      ORDER BY created_at IS NULL, created_at DESC, first_seen_at DESC`,
  )
    .bind(sourceId)
    .all<{ tag: string }>();
  const rows = snapshots.results ?? [];
  if (rows.length === 0) {
    return { kind: "none", detail: `no OpenNeuro snapshot is recorded; ${version.detail}` };
  }
  const usable = rows.map((r) => r.tag).filter((tag) => isSourceTag(tag));
  if (usable.length === 0) {
    return {
      kind: "none",
      detail: `no recorded OpenNeuro snapshot has a usable tag; ${version.detail}`,
    };
  }
  return {
    kind: "ok",
    dois: usable.map((tag) => snapshotDoi(sourceId, tag)),
    basis: "openneuro-snapshot",
    unpinned: version.detail,
  };
}

async function versionUpstreamDoi(
  env: Bindings,
  datasetId: string,
  sourceId: string,
  head: string,
  token: string,
): Promise<UpstreamDoi> {
  const version = await env.DB.prepare(
    `SELECT version, source_version FROM dataset_versions
      WHERE dataset_id = ? AND source_version IS NOT NULL
      ORDER BY created_at DESC, id DESC LIMIT 1`,
  )
    .bind(datasetId)
    .first<{ version: string; source_version: string }>();
  if (!version) {
    return { kind: "none", detail: "SourceDatasets names none, no version records one" };
  }
  const tag = toVersionTag(version.version);
  let commit: Awaited<ReturnType<typeof commitOfRef>>;
  try {
    commit = await commitOfRef(datasetId, tag, token);
  } catch {
    commit = { kind: "failed" };
  }
  if (commit.kind === "failed") {
    return { kind: "retry", detail: `${RETRY_DETAIL_PREFIX} version tag ${tag} unread` };
  }
  if (commit.kind === "missing") {
    return {
      kind: "none",
      detail: `SourceDatasets names none, and version tag ${tag} does not exist`,
    };
  }
  if (commit.sha !== head) {
    return {
      kind: "none",
      detail: `SourceDatasets names none, and version ${tag} is not the screened commit`,
    };
  }
  return {
    kind: "ok",
    dois: [snapshotDoi(sourceId, version.source_version)],
    basis: "version",
    unpinned: null,
  };
}

// ============================================================================
// The evaluation and the record
// ============================================================================

/** The request columns the evaluation reads. */
export interface AckCandidate {
  id: number;
  status: string;
  requested_by: number;
  identifier_screen_status: string | null;
  identifier_screen_report: string | null;
  identifier_screen_ack_at: string | null;
}

/** What the evaluation concluded. */
export type MirrorAckDecision =
  /** Every condition holds: this reason may be recorded. */
  | {
      kind: "acknowledge";
      reason: string;
      cause: HeldCause;
      details: Record<string, unknown>;
    }
  /** A condition fails for good: held for an administrator with this cause and detail. */
  | { kind: "held"; cause: HeldCause; detail: string }
  /** The screened commit is no longer `main`: the release re-screens once. */
  | { kind: "stale" }
  /**
   * Every check passed but some gaps are ones a second read may fill
   * ({@link MIRROR_RESCREEN_REASONS}, listed in `reasons`): held as `cause` and `detail`, and the
   * release re-screens once if the request's one re-screen is not spent.
   */
  | { kind: "transient"; cause: HeldCause; detail: string; reasons: string[] }
  /** A read failed (GitHub, a registry): nothing concluded, tried again on the tick. */
  | { kind: "retry"; cause: HeldCause; detail: string };

/**
 * The incomplete reasons a second screen may clear: a file or a dataset stopped on the clock
 * (`time`), and a recording of a readable format that was not read (`recordings-unread`). Both are
 * transient (their remedy is to read again) and neither is ever credited (ADR 0157, lead ruling
 * 2026-12-03), so a mirror short only on these is re-screened once before it is held.
 */
export const MIRROR_RESCREEN_REASONS: ReadonlySet<string> = new Set(["time", "recordings-unread"]);

const retry = (cause: HeldCause, why: string): MirrorAckDecision => ({
  kind: "retry",
  cause,
  detail: `${RETRY_DETAIL_PREFIX} ${why}`,
});

/**
 * The whole rule for one mirror request awaiting an acknowledgment, as the batch's route applies
 * it (the database facts, then the head, then the tree, then the lineage), with the mirror's
 * differences. Reads only; records nothing.
 */
export async function evaluateMirrorAck(
  env: Bindings,
  datasetId: string,
  row: AckCandidate,
): Promise<MirrorAckDecision> {
  if (!MIRROR_ID_RE.test(datasetId))
    return { kind: "held", cause: "no-rule", detail: "not a mirror" };
  const report = readStoredReport(row.identifier_screen_report);
  let attestedFif: KeySet | undefined;
  try {
    const job = await env.DB.prepare(
      `SELECT status, scrub_unchecked_keys, scrub_unchecked_digest, scrub_unchecked, scrub_unchecked_total
       FROM import_jobs WHERE dataset_id = ? AND source = 'openneuro'`,
    )
      .bind(datasetId)
      .first<ImportAttestationRow>();
    const attestation = await attestedKeySetOf(job);
    if (
      attestation.kind === "malformed" &&
      report?.scan?.incomplete_reasons.some(isAttestedFifReason)
    ) {
      return {
        kind: "held",
        cause: "no-rule",
        detail: `import attestation malformed: ${attestation.why}`,
      };
    }
    if (attestation.kind === "set") attestedFif = attestation.keySet;
  } catch {
    return retry("screen-missing", "import attestation unread");
  }
  const screen = screenEligibility({
    datasetId,
    exempt: isScreenExempt(datasetId),
    requestStatus: row.status,
    acknowledged: row.identifier_screen_ack_at !== null,
    screenState: readStoredState(row.identifier_screen_status),
    report,
    exclusions: mirrorExclusions(datasetId),
    // Let through so every other check decides first: no workflow run on a mirror held anyway.
    rereadable: MIRROR_RESCREEN_REASONS,
    ...(attestedFif ? { attestedFif } : {}),
  });
  const held = (
    why: NotEligibleReason,
    credited: CreditedNeed | null = null,
  ): MirrorAckDecision => ({
    kind: "held",
    cause: causeOfRefusal(why, report, credited) ?? "no-rule",
    detail: why,
  });
  if (!screen.eligible) return held(screen.reason);
  // The gaps a second screen may clear are never credited: what the rest of the rule weighs is
  // the screen without them, and if any is there the release re-screens instead.
  const rereadable = screen.credited.reasons.filter((r) => MIRROR_RESCREEN_REASONS.has(r));
  const credited: CreditedNeed = {
    kinds: screen.credited.kinds,
    reasons: screen.credited.reasons.filter((r) => !MIRROR_RESCREEN_REASONS.has(r)),
  };
  if (!report?.head || !report.scan) return held("no_screen");
  const photo = photoRefusal(report);
  if (photo) return { kind: "held", ...photo };
  // The recorder must be an active administrator: the approval honors an acknowledgment only for
  // its recorder, and the orchestrator re-checks the account at every call.
  if (!(await isActiveAdmin(env.DB, row.requested_by))) {
    return { kind: "held", cause: "release-gate", detail: "clicker-not-admin" };
  }

  let token: string;
  try {
    token = await getDatasetsToken(env);
  } catch {
    return retry("release-gate", "no GitHub credential");
  }
  let main: string;
  try {
    main = await getMainBranchSha(datasetId, "main", token);
  } catch {
    return retry("screen-missing", "main's head unread");
  }
  if (main !== report.head) return { kind: "stale" };

  const tree = await readTreePaths(datasetId, report.head, token);
  if (tree.kind === "failed") return retry("screen-missing", "file list unread");
  if (tree.kind === "truncated") return held("tree_unreadable");
  const listed = treeEligibility(tree.paths);
  if (!listed.eligible) return held(listed.reason);
  // The history proof (the measurement's place for a mirror): every image or document file the
  // screen counted, tree and history, is in the tree, where its name was just read.
  const counted = report.scan.findings_by_kind?.["image-or-document-file"] ?? 0;
  if (counted > imageCount(tree.paths)) return held("not_measured");

  const ds = await env.DB.prepare(
    `SELECT d.github_repo, d.attestation, COALESCE(d.source_id, j.source_id) AS source_id
       FROM datasets d LEFT JOIN import_jobs j ON j.dataset_id = d.dataset_id
      WHERE d.dataset_id = ?`,
  )
    .bind(datasetId)
    .first<{ github_repo: string | null; attestation: string | null; source_id: string | null }>();
  const repo = ds?.github_repo ? extractRepoName(ds.github_repo) : null;
  if (!repo || !ds?.source_id || !/^ds\d{6}$/.test(ds.source_id)) {
    return { kind: "held", cause: "license-unknown", detail: "no repository or OpenNeuro id" };
  }
  let upstream: UpstreamDoi;
  try {
    upstream = await mirrorUpstreamDoi(env, datasetId, ds.source_id, repo, report.head, token);
  } catch {
    return retry("license-unknown", "upstream tag unread");
  }
  if (upstream.kind === "retry")
    return { kind: "retry", cause: "license-unknown", detail: upstream.detail };
  if (upstream.kind === "none")
    return { kind: "held", cause: "license-unknown", detail: upstream.detail };
  // An unpinned mirror reads its recorded snapshots newest first: one no registry holds
  // (`not_found`) gives way to the next older one, and a registry that did not answer is asked
  // again later, never a verdict about the license (ADR 0053). A pinned tag is read alone.
  let doi: string | null = null;
  let read: Awaited<ReturnType<typeof readDatasetLineage>> = { ok: false };
  for (const candidate of upstream.dois.slice(0, MAX_SNAPSHOT_CANDIDATES)) {
    read = await readDatasetLineage(env, {
      datasetId,
      repo,
      attestation: ds.attestation,
      ref: report.head,
      mirrorUpstream: candidate,
    });
    if (!read.ok) return retry("license-unknown", "repository files unread");
    if (read.result.sources.some((s) => s.status === "fetch_failed")) {
      return retry("license-unknown", "a registry did not answer");
    }
    const absent = read.result.sources.some(
      (s) => s.id.toLowerCase() === candidate.toLowerCase() && s.status === "not_found",
    );
    if (upstream.basis === "openneuro-snapshot" && absent) continue;
    doi = candidate;
    break;
  }
  if (doi === null || !read.ok) {
    return {
      kind: "held",
      cause: "license-unknown",
      detail:
        upstream.dois.length > MAX_SNAPSHOT_CANDIDATES
          ? `the first ${MAX_SNAPSHOT_CANDIDATES} recorded OpenNeuro snapshots do not resolve; ${upstream.unpinned}`
          : `no recorded OpenNeuro snapshot resolves; ${upstream.unpinned}`,
    };
  }
  const lineage = lineageEligibility(read.result, credited);
  if (!lineage.eligible) return held(lineage.reason, credited);
  // The reason names the mirror's own snapshot, or nothing is acknowledged. Final, not retried:
  // the dataset's own declaration names another source first.
  if (lineage.source.id.toLowerCase() !== doi.toLowerCase()) {
    return { kind: "held", cause: "license-unknown", detail: "not_own_upstream" };
  }
  if (needsCredit(credited)) {
    let access: string;
    try {
      access = await readUpstreamAccess(lineage.source);
    } catch {
      access = "unknown";
    }
    // `unknown` is also what an unreachable registry answers, so it is never a verdict here
    // (ADR 0053): a mirror is asked again, and held as `dates` only on a record that says the
    // upstream is not open.
    if (access === "unknown") return retry("dates", "upstream access unknown");
    if (access !== "open") return held("upstream_access", credited);
  }
  if (rereadable.length > 0) {
    const cause = causeOfRefusal("screen_incomplete", report, null) ?? "no-rule";
    return { kind: "transient", cause, detail: "screen_incomplete", reasons: rereadable };
  }
  const reason = reasonEligibility(
    buildAckReason(report, lineage.source, lineage.others, credited, screen.fifUnchecked),
  );
  if (!reason.eligible) return held(reason.reason);
  const details = {
    via: "import-auto-ack",
    automated: true,
    policy: `${UPSTREAM_ACK_DOCS_URL}#${UPSTREAM_ACK_ANCHOR}`,
    upstream: doi,
    upstream_basis: upstream.basis,
    lineage: read.result,
    request_id: row.id,
    screen_state: row.identifier_screen_status,
    ...(screen.fifUnchecked !== undefined && attestedFif
      ? { fif_unchecked: { keys: screen.fifUnchecked, digest: attestedFif.digest } }
      : {}),
    reason: reason.reason,
  };
  // The audit row keeps the whole lineage or nothing is recorded (the batch's rule): a payload
  // over the audit bound would be stored truncated, without it.
  if (new TextEncoder().encode(JSON.stringify(details)).byteLength > AUDIT_DETAILS_MAX_BYTES) {
    return held("evaluation_failed");
  }
  return {
    kind: "acknowledge",
    reason: reason.reason,
    cause: acknowledgedCause(report, credited),
    details,
  };
}

/**
 * The request a record may attach to: exactly the one evaluated, a mirror, still awaiting it, and
 * requested by an active administrator (bound to the recorder).
 */
const AUTO_ACK_GUARD = `id = ? AND dataset_id GLOB '${MIRROR_ID_GLOB}' AND status = 'requested'
                        AND identifier_screen_ack_at IS NULL
                        AND identifier_screen_status = ? AND identifier_screen_report = ?
                        AND requested_by = ?
                        AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.deleted_at IS NULL
                                      AND u.role IN (${ADMIN_ROLES_SQL})
                                      AND u.status IN (${ACTIVE_STATUSES_SQL}))`;

/**
 * Record the server's acknowledgment of a mirror's screen under `clickerId`: the audit row and the
 * acknowledgment in one transaction, both behind the same guard, so neither lands without the
 * other. Also stamps the cause. False when the request moved since it was read, or the recorder
 * is not the request's active administrator.
 */
export async function recordMirrorAcknowledgment(
  db: D1Database,
  args: {
    datasetId: string;
    row: AckCandidate;
    clickerId: number;
    reason: string;
    cause: HeldCause;
    details: Record<string, unknown>;
  },
): Promise<boolean> {
  const { row } = args;
  if (!MIRROR_ID_RE.test(args.datasetId)) return false;
  const details = JSON.stringify(args.details);
  const guard = [
    row.id,
    row.identifier_screen_status,
    row.identifier_screen_report,
    args.clickerId,
    args.clickerId,
  ];
  const [, update] = await db.batch([
    db
      .prepare(
        `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
         SELECT ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM publication_requests WHERE ${AUTO_ACK_GUARD})`,
      )
      .bind(
        ...auditLogParams({
          userId: args.clickerId,
          action: ACK_AUDIT_ACTION,
          resourceType: "dataset",
          resourceId: args.datasetId,
          details,
        }),
        ...guard,
      ),
    db
      .prepare(
        `UPDATE publication_requests
            SET identifier_screen_ack_by = ?, identifier_screen_ack_reason = ?,
                identifier_screen_ack_at = datetime('now'), identifier_screen_ack_automated = 1,
                held_cause = ?, held_detail = 'acknowledged by the server', held_at = datetime('now'),
                held_since = COALESCE(held_since, datetime('now'))
          WHERE ${AUTO_ACK_GUARD}`,
      )
      .bind(args.clickerId, args.reason, args.cause, ...guard),
  ]);
  return (update.meta.changes ?? 0) === 1;
}

/**
 * Stamp a request's held cause and detail: `held_at` is now, `held_since` is set by the first
 * stamp and kept. Only a request still awaiting a decision (`requested` or `blocked`). Never
 * throws: a cause is a label, and a failed write must not change what the release decided.
 */
export async function stampHeldCause(
  db: D1Database,
  requestId: number,
  cause: HeldCause,
  detail: string | null,
): Promise<void> {
  try {
    await db
      .prepare(
        `UPDATE publication_requests
            SET held_cause = ?, held_detail = ?, held_at = datetime('now'),
                held_since = COALESCE(held_since, datetime('now'))
          WHERE id = ? AND status IN ('requested', 'blocked')`,
      )
      .bind(cause, detail, requestId)
      .run();
  } catch (err) {
    console.error(
      `[import-auto-ack] could not record the held cause of request ${requestId}: ${errorMessage(err)}`,
    );
  }
}

/** What the automatic acknowledgment did, for the release. */
export type AutoAckOutcome =
  | { kind: "acknowledged"; clicker: number }
  | { kind: "held"; cause: HeldCause }
  | { kind: "stale" }
  /** Held for gaps a second screen may clear (`reasons`): the release re-screens once if it may. */
  | { kind: "transient"; reasons: string[] }
  | { kind: "retry" };

/**
 * Acknowledge a mirror request's screen if the rule allows it, recording it under the request's
 * `requested_by`; otherwise stamp why it is held. Never throws.
 */
export async function autoAcknowledgeMirror(
  env: Bindings,
  datasetId: string,
  row: AckCandidate,
): Promise<AutoAckOutcome> {
  let decision: MirrorAckDecision;
  try {
    decision = await evaluateMirrorAck(env, datasetId, row);
  } catch (err) {
    console.error(`[import-auto-ack] ${datasetId}: evaluation threw ${errorMessage(err)}`);
    await stampHeldCause(
      env.DB,
      row.id,
      "screen-missing",
      `${RETRY_DETAIL_PREFIX} evaluation failed`,
    );
    return { kind: "retry" };
  }
  switch (decision.kind) {
    case "stale":
      return { kind: "stale" };
    case "retry":
      console.warn(`[import-auto-ack] ${datasetId}: not decided, ${decision.detail}`);
      await stampHeldCause(env.DB, row.id, decision.cause, decision.detail);
      return { kind: "retry" };
    case "held":
      console.log(`[import-auto-ack] ${datasetId}: held, ${decision.cause} (${decision.detail})`);
      await stampHeldCause(env.DB, row.id, decision.cause, decision.detail);
      return { kind: "held", cause: decision.cause };
    case "transient":
      // Held as it is until a re-screen starts, which restamps it; held for good if none may.
      console.log(
        `[import-auto-ack] ${datasetId}: transient, ${decision.cause} (${decision.detail})`,
      );
      await stampHeldCause(env.DB, row.id, decision.cause, decision.detail);
      return { kind: "transient", reasons: decision.reasons };
    case "acknowledge": {
      let recorded = false;
      try {
        recorded = await recordMirrorAcknowledgment(env.DB, {
          datasetId,
          row,
          clickerId: row.requested_by,
          reason: decision.reason,
          cause: decision.cause,
          details: decision.details,
        });
      } catch (err) {
        console.error(`[import-auto-ack] ${datasetId}: record threw ${errorMessage(err)}`);
      }
      if (!recorded) {
        // The request moved between the read and the write, or the write failed: asked again.
        await stampHeldCause(
          env.DB,
          row.id,
          "screen-missing",
          `${RETRY_DETAIL_PREFIX} not recorded`,
        );
        return { kind: "retry" };
      }
      console.log(
        `[import-auto-ack] ${datasetId} request ${row.id}: acknowledged (${decision.cause})`,
      );
      return { kind: "acknowledged", clicker: row.requested_by };
    }
  }
}
