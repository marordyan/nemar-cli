/**
 * Batch acknowledgment of identifier screens on a confirmed public upstream (epic #2182, card D3;
 * ADR 0086, amendment 2026-11-25).
 *
 * An administrator acknowledges, in one act, the screens of the queued requests that are
 * conversions of a public, redistributable upstream dataset. The acknowledgment covers formats the
 * scanner does not read and image, document or tooling files, and (amendment of 2026-11-28) the
 * recording dates of {@link ACK_CREDITED_KINDS} and the partial reads of
 * {@link ACK_CREDITED_INCOMPLETE} when the dataset credits that upstream in its own declaration
 * ({@link CREDIT_ORIGINS}); everything else stays for individual review. This file holds the one eligibility rule, the recorded reason and the copy
 * table every outcome prints from; the route (`POST /admin/publish/acknowledge-batch`) and the
 * command (`nemar admin dataset publish acknowledge-batch`) only call it.
 *
 * Pure: no network, no database. The route reads the facts and passes them in.
 */

import { KEY_SET_DIGEST_RE, type KeySet, keySetDigestWeb } from "./content-recovery-report";
import { BIDS_PHOTO_FILE, DATE_KINDS, type FindingKind } from "./identifier-scan";
import type { DatasetRecord, ScreenReport } from "./identifier-screen-report";
import { EXCLUDED_NAME_CLASSES, excludedImageCount } from "./image-name-class";
import { isScrubUncheckedAnnexKey } from "./import-scrub-unchecked";
import {
  type Copy,
  type LineageOutcome,
  type LineageResult,
  type LineageSource,
  RESOLVER_READ,
  type Resolver,
  type SourceOrigin,
} from "./license-lineage";
import { ACKNOWLEDGMENT_MAX_LENGTH } from "./publication-limits";

/** The docs page the policy section and every outcome link to (A10 publishes the section). */
export const UPSTREAM_ACK_DOCS_URL = "https://docs.nemar.org/platform/identifier-screening/";

/** The one anchor this file links to, on {@link UPSTREAM_ACK_DOCS_URL}. */
export const UPSTREAM_ACK_ANCHOR = "public-upstream-acknowledgment";

const POLICY_URL = `${UPSTREAM_ACK_DOCS_URL}#${UPSTREAM_ACK_ANCHOR}`;

/**
 * The most requests one call of the route reads or records. Twenty, not the hundred first planned,
 * because of the Worker's per-invocation subrequest budget: each request that passes the database
 * checks costs about eight GitHub calls (the main ref, the screened tree, the description, up to four
 * README names, the enrichment) plus the registry records its lineage names (up to ten, cached per
 * DOI), and an applied mirror about five more for its release (ADR 0156 and 0157: `main`, a
 * comparison, a token, the dispatch). The budget was taken to be a tenth of the real 10,000
 * subrequests (SUBREQUESTS_PER_INVOCATION in backend/src/lib/invocation-budget.ts), so twenty
 * (about 500) is conservative.
 */
export const ACK_BATCH_MAX = 20;

/**
 * The screen states a batch acknowledgment may cover. `partially-screened` is what a version-2
 * report says where a version-1 report said `clean-edf-only-others-unscreened` (card A1), so both
 * are listed. `review` is eligible only with {@link ACK_ELIGIBLE_KINDS} findings and nothing else.
 */
export const ACK_ELIGIBLE_STATES: ReadonlySet<string> = new Set([
  "not-screened",
  "partially-screened",
  "clean-edf-only-others-unscreened",
  "review",
  // An unchecked screen only through the credited rule: every gap a date reader's partial read.
  "unchecked",
]);

/** The only finding kinds a batch acknowledgment covers. Any other kind is never acknowledged here. */
export const ACK_ELIGIBLE_KINDS: ReadonlySet<FindingKind> = new Set<FindingKind>([
  "image-or-document-file",
  "tooling-debris",
]);

/**
 * The finding kinds a batch acknowledgment covers when the dataset credits its upstream (amendment
 * of 2026-11-28, owner): the acquisition dates a recording carries in its own header or scans table,
 * which a conversion copies from the upstream's recordings. A closed table, written out rather than
 * borrowed from `DATE_KINDS`, so a kind added to the scanner is never acknowledged here until it is
 * placed here. Free text (a technician, a comment, a subject field, a MATLAB or HDF5 string), a
 * local user path and an unparsed date slot are never in it: a converter may have added them.
 */
export const ACK_CREDITED_KINDS: ReadonlySet<FindingKind> = new Set<FindingKind>([
  "edf-startdate",
  "edf-recording-startdate",
  "snirf-measurement-date",
  "nirx-header-date",
  "brainvision-segment-date",
  "acq-time-dated",
  // Owner decision of 2026-12-03 (ADR 0157): the FIF reader's measurement date, the NIfTI DICOM
  // extension's dates and the MEF3 start date, as the other readers' dates.
  "fif-meas-date",
  "nifti-dicom-date",
  "mef3-start-date",
]);

/**
 * The incomplete reasons a batch acknowledgment covers when the dataset credits its upstream: a
 * recording one of {@link ACK_DATE_READERS} read only in part (a size limit, a version, filter or
 * data type it does not parse, a companion, link or content missing). Never an encrypted or
 * corrupt recording, never the EDF/BDF header reasons (an unread patient or recording field stays
 * with a person), never a time shortfall (`time`: the registry stops a file or a dataset on the
 * clock, outside any reader) and never a recording of a format the scanner reads that was not read
 * at all (`recordings-unread`): either can hide a person field of any reader (ADR 0157, lead
 * ruling 2026-12-03). An unread FORMAT is another matter, acknowledged on its own. Never a
 * sidecar, table, text or code file, the history, a submodule, the manifest or the deadline.
 */
export const ACK_CREDITED_INCOMPLETE: ReadonlySet<string> = new Set([
  "limit",
  "companion-missing",
  "unsupported-version",
  "unsupported-filter",
  "unsupported-datatype",
  "external-link",
  "content-absent",
]);

/**
 * The format readers whose partial or failed reads a credited acknowledgment covers: the readers
 * of the recording formats that carry the dates of {@link ACK_CREDITED_KINDS} (EDF/BDF, SNIRF,
 * NIRx, BrainVision, and FIF, NIfTI and MEF3 since the owner's decision of 2026-12-03, ADR 0157).
 * A reader joins only if no credited incomplete reason can hide a person field it did not read:
 * each reports those as `person-field-unread` (MEF3 an encrypted section as `encrypted`), neither
 * of which is ever credited (ADR 0157 names each reader's cases). A shortfall of any other reader
 * (ZIP, MATLAB, HDF5, EEGLAB, Homer) stays with a person, as the report's per-reader tally
 * (`read_by_format`) shows it.
 */
export const ACK_DATE_READERS: ReadonlySet<string> = new Set([
  "edf",
  "snirf",
  "nirx",
  "brainvision",
  "fif",
  "nifti",
  "mef3",
]);

/**
 * Where a dataset credits its upstream: its own declaration, `dataset_description.json`
 * `SourceDatasets`, or the deposit attestation. A source found only in the README or in NEMAR's
 * `.nemar/metadata.json` is not the dataset's credit.
 */
export const CREDIT_ORIGINS: ReadonlySet<SourceOrigin> = new Set<SourceOrigin>([
  "source_datasets",
  "attestation",
]);

/**
 * The lineage outcomes that count as a public, redistributable upstream. Written out rather than
 * borrowed from `COMPATIBLE_OUTCOMES`, so a change to the license-check's exit codes cannot widen
 * what is acknowledged.
 */
export const ACK_LINEAGE_OUTCOMES: ReadonlySet<LineageOutcome> = new Set<LineageOutcome>([
  "compatible",
  "compatible_attribution",
  "compatible_nc",
]);

/**
 * The resolvers that read a license from the source's own record (the repository that holds the
 * data), as opposed to an index of publications (Crossref, OpenAlex).
 */
export const OWN_RECORD_RESOLVERS: ReadonlySet<Resolver> = new Set<Resolver>([
  "datacite",
  "openneuro",
  "physionet",
]);

export { EXCLUDED_NAME_CLASSES };

/** Why a request is not eligible. Each has its entry in {@link UPSTREAM_ACK_COPY}. */
export const NOT_ELIGIBLE_REASONS = [
  "no_request",
  "not_requested",
  "exempt",
  "already_acknowledged",
  "no_screen",
  "screen_state",
  "finding_kind",
  "screen_incomplete",
  "person_field_unread",
  "annotations_budget",
  "screen_stale",
  "head_unverified",
  "tree_unreadable",
  "excluded",
  "photo_file",
  "not_measured",
  "lineage_unreadable",
  "lineage_outcome",
  "lineage_no_own_record",
  "lineage_not_credited",
  "upstream_access",
  "reason_too_long",
  "evaluation_failed",
] as const;
export type NotEligibleReason = (typeof NOT_ELIGIBLE_REASONS)[number];

/** Every per-request outcome the route reports. */
export type AckOutcome =
  | "eligible"
  | "acknowledged"
  | "state_moved"
  | "not_recorded:write_failed"
  | `not_eligible:${NotEligibleReason}`;

/** The route's refusals, the command's own sentences, and the "never" line its help prints. */
export const UPSTREAM_ACK_MESSAGES = [
  "never-acknowledged",
  "error:invalid_body",
  "error:exclusions_unreadable",
  "error:github_unavailable",
  "cli:selection",
  "cli:ids_unreadable",
  "cli:nothing_recorded",
  "cli:failed",
] as const;
export type UpstreamAckMessage = (typeof UPSTREAM_ACK_MESSAGES)[number];

/** Every entry of the copy table: the policy section, each outcome, and each message. */
export type UpstreamAckEntry = typeof UPSTREAM_ACK_ANCHOR | AckOutcome | UpstreamAckMessage;

const ack = (statement: string, read: string, remedy: string): Copy => ({
  statement,
  read,
  remedy,
  anchor: POLICY_URL,
});

const READ_SCREEN =
  "The request's status, its stored identifier screen (state, finding kinds, unread formats, completeness and screened commit) and its recorded acknowledgment.";
const READ_HEAD = "The screened commit against the dataset repository's current main branch.";
const READ_TREE =
  "The full file list of the screened commit (one recursive tree listing), each image or document file's name classed by the same rule as the measurement.";
const READ_D2 =
  "The publication-queue measurement of 2026-11-25 (d2-blockers.json): the name classes of each request's image and document files.";
const READ_LINEAGE = `The dataset's license lineage, by the resolver nemar dataset license-check runs. ${Object.values(
  RESOLVER_READ,
).join(" ")}`;
const INDIVIDUAL =
  "Review the request individually: nemar admin dataset publish show <dataset-id>.";

/**
 * The copy table (ADR 0045's pattern): what each outcome means, what was read, what to do, and the
 * docs anchor. A `Record` over the union, so an outcome without an entry fails the typecheck.
 */
export const UPSTREAM_ACK_COPY: Record<UpstreamAckEntry, Copy> = {
  "public-upstream-acknowledgment": ack(
    "An administrator may acknowledge many identifier screens in one act when each request is a conversion of a public, redistributable upstream dataset whose license NEMAR read from the source's own record (DataCite, OpenNeuro or PhysioNet). Such an acknowledgment covers formats the scanner does not read and image, document or tooling files and, since 2026-11-28, when the dataset credits that upstream in its dataset_description.json SourceDatasets or its deposit attestation, and the upstream is open access, the acquisition dates its recordings carry (EDF/BDF start dates, SNIRF measurement dates, NIRx header dates, BrainVision segment dates, FIF measurement dates, NIfTI DICOM dates, MEF3 start dates, dated scans tables) and partial reads of EDF/BDF, SNIRF, NIRx, BrainVision, FIF, NIfTI or MEF3 recordings cut by a size limit or holding a part the reader does not parse, including an unchecked screen whose only gaps are such reads; conversion and curation edits never disqualify. A free-text or local-path finding, a direct identifier, an unread sidecar, table or code file, an encrypted or corrupt recording, a recording read stopped on time or not read at all, a field of a recording that can name a person left unread, a partial read of any other format, any other unchecked screen, a stale screen, or a request holding a photo, face or questionnaire file or a BIDS photograph is never acknowledged this way. Each acknowledgment records a reason naming the upstream, its license, how the dataset credits it, the acknowledged kinds and the unread formats, and is the calling administrator's own act: it satisfies that administrator's approval and no other's. The weekly re-screen reads these datasets again as readers are added.",
    `${READ_SCREEN} ${READ_HEAD} ${READ_TREE} ${READ_D2} ${READ_LINEAGE}`,
    "Nothing to do for an acknowledged request: approve it as usual. A request this does not cover is reviewed individually.",
  ),
  "never-acknowledged": ack(
    "Never acknowledged in a batch: a direct identifier; a free-text, local-path or other finding outside the closed table of recording dates (and any recording date when the dataset does not credit its upstream in SourceDatasets or its attestation); a stale screen, an unchecked screen with any gap other than a date reader's partial read under a size limit or a part it does not parse (a read stopped on time, a recording not read at all or a person field left unread is never one), an unread sidecar, table or code file, an encrypted or corrupt recording, or a failed side read; a request holding a photo, face or questionnaire file or a BIDS photograph; an upstream whose license was not read from its own record, or (for recording dates) that is not open access.",
    `${READ_SCREEN} ${READ_TREE} ${READ_D2} ${READ_LINEAGE}`,
    "Review those requests individually: nemar admin dataset publish show <dataset-id>.",
  ),
  "error:invalid_body": ack(
    "The request body is not one this route accepts, so nothing was evaluated.",
    "The request body.",
    "Send a dry run with dataset_ids (1 to 20) or all_requested, or an apply with the expect entries a dry run reported eligible.",
  ),
  "error:exclusions_unreadable": ack(
    "The list of requests excluded by the publication-queue measurement could not be read, so nothing was evaluated.",
    READ_D2,
    "Report it to the maintainers; the generated exclusion module is out of step with its source.",
  ),
  "error:github_unavailable": ack(
    "No GitHub credential was available, so nothing was evaluated.",
    "The Worker's GitHub credential.",
    "Try again later.",
  ),
  "cli:selection": ack(
    "Give one of --all-requested or --ids <file>.",
    "The command's options.",
    "Run it again with exactly one selection.",
  ),
  "cli:ids_unreadable": ack(
    "The --ids file could not be read as dataset ids.",
    "The --ids file: one dataset id per line, blank lines and # comments skipped.",
    "Fix the line named and run again.",
  ),
  "cli:nothing_recorded": ack(
    "Nothing was recorded. Run again with --apply to record.",
    "The dry run only.",
    "Read the dry run, then run the same selection with --apply.",
  ),
  "cli:failed": ack(
    "The batch acknowledgment did not complete.",
    "The API's answer.",
    "Run the dry run again; what was recorded before the failure is reported by the next dry run as already acknowledged.",
  ),
  eligible: ack(
    "The request meets every condition of a batch acknowledgment; a run with --apply records one.",
    `${READ_SCREEN} ${READ_HEAD} ${READ_TREE} ${READ_D2} ${READ_LINEAGE}`,
    "Run the same selection again with --apply to record the acknowledgment as your own act.",
  ),
  acknowledged: ack(
    "The acknowledgment was recorded as your own act, with the reason shown, and written to the audit log with the lineage it rests on.",
    `${READ_SCREEN} ${READ_HEAD} ${READ_TREE} ${READ_D2} ${READ_LINEAGE}`,
    "Approve the request as usual; the acknowledgment counts for your approval only.",
  ),
  state_moved: ack(
    "The request or its screen changed after the dry run read it, so nothing was recorded for it.",
    READ_SCREEN,
    "Run the dry run again and read what it reports before applying.",
  ),
  "not_recorded:write_failed": ack(
    "The acknowledgment could not be written (the database refused the write or its audit record), so nothing was recorded for this request: neither the acknowledgment nor its audit row.",
    READ_SCREEN,
    "Run the same selection again; the dry run reads the request afresh and the apply can be repeated.",
  ),
  "not_eligible:no_request": ack(
    "The dataset has no publication request awaiting an administrator.",
    "The dataset's publication requests.",
    "Nothing to acknowledge.",
  ),
  "not_eligible:not_requested": ack(
    "The request is not awaiting an administrator (it is blocked, approving, published or denied).",
    "The request's status.",
    "Nothing to acknowledge until the request is awaiting an administrator again.",
  ),
  "not_eligible:exempt": ack(
    "The dataset is a sandbox dataset, which is not screened.",
    "The dataset id.",
    "Nothing to acknowledge.",
  ),
  "not_eligible:already_acknowledged": ack(
    "An administrator already recorded an acknowledgment of this screen.",
    "The request's recorded acknowledgment.",
    "Nothing to do; an acknowledgment counts only for the administrator who recorded it, so a different approver gives their own reason when approving.",
  ),
  "not_eligible:no_screen": ack(
    "The request has no identifier screen that produced a verdict.",
    READ_SCREEN,
    "Run the screen: nemar admin dataset publish screen <dataset-id>.",
  ),
  "not_eligible:screen_state": ack(
    "The screen's state is not one a batch acknowledgment covers: a direct identifier, a failed or unreported run, a running one, or a screen that needs no acknowledgment (clean, dates only, no recordings). An unchecked scan is covered only when every gap is a partial read of a date-bearing recording, cut by a size limit or holding a part its reader does not parse, and the dataset credits its upstream; a read stopped on time, a recording not read at all or a person field left unread answers screen_incomplete.",
    READ_SCREEN,
    INDIVIDUAL,
  ),
  "not_eligible:finding_kind": ack(
    "The screen found something a batch acknowledgment never covers: a finding other than image, document or tooling files and the recording dates of the closed table (a free-text, local-path or identifier-key finding, or a kind not in the table).",
    READ_SCREEN,
    INDIVIDUAL,
  ),
  "not_eligible:screen_incomplete": ack(
    "The screen did not read everything it reads, and what it left unread is not only the partial reads of date-bearing recordings a batch acknowledgment covers: a recording read stopped on time or not read at all, a field of a recording that can name a person, a sidecar, table, text or code file (sampled, oversize or failed), a failed side read, the history or the manifest, which a batch acknowledgment never covers.",
    READ_SCREEN,
    "Run the screen again; if it stays incomplete, review the request individually.",
  ),
  "not_eligible:person_field_unread": ack(
    "A recording field that can name a person (a name, an id, a comment or a description) was not read, or was read only in part. No acknowledgment covers it, and running the screen again will not clear it.",
    READ_SCREEN,
    "Check that field by hand in the recording's header, then review the request individually: nemar admin dataset publish show <dataset-id>.",
  ),
  "not_eligible:annotations_budget": ack(
    "The screen stopped at its read or byte limit before reading every EDF+/BDF+ annotation of a recording, and the annotations it did not read may name a person. No acknowledgment covers it, and running the screen again reads the same bytes and stops at the same limit.",
    READ_SCREEN,
    "Read the remaining annotations of that recording by hand (for example with MNE-Python's mne.read_annotations), then review the request individually: nemar admin dataset publish show <dataset-id>.",
  ),
  "not_eligible:screen_stale": ack(
    "The screen read a commit that is no longer the repository's main branch.",
    READ_HEAD,
    "Run the screen again: nemar admin dataset publish screen <dataset-id>.",
  ),
  "not_eligible:head_unverified": ack(
    "Whether the screen read the current main branch could not be verified.",
    READ_HEAD,
    "Run the dry run again later.",
  ),
  "not_eligible:tree_unreadable": ack(
    "The file list of the screened commit could not be read in full, so whether it holds a photo, face or questionnaire file is unknown.",
    READ_TREE,
    "Run the dry run again later; a repository too large for one tree listing is reviewed individually.",
  ),
  "not_eligible:excluded": ack(
    "The request holds an image or document file named as a photo, a face or a questionnaire, in the screened commit or in its history, which a batch acknowledgment never covers.",
    `${READ_TREE} ${READ_D2}`,
    INDIVIDUAL,
  ),
  "not_eligible:photo_file": ack(
    "The screened commit holds a BIDS photograph (a file ending in _photo), such as an electrode or head photograph, which can show a face. The screen accepts it as a BIDS file; a batch acknowledgment never covers it.",
    READ_TREE,
    INDIVIDUAL,
  ),
  "not_eligible:lineage_not_credited": ack(
    "The screen found recording dates, or read recordings only in part, and the dataset does not credit the upstream read from its own record in its dataset_description.json SourceDatasets or its deposit attestation (a README mention alone is not a credit).",
    READ_LINEAGE,
    "Ask the depositor to declare the upstream in SourceDatasets, or review the request individually.",
  ),
  "not_eligible:upstream_access": ack(
    "The screen found recording dates, or read recordings only in part, and the credited upstream is not known to be openly accessible: its record says restricted, embargoed or closed access, says nothing about access, or could not be read.",
    "DataCite's rightsList access-rights statement for the upstream's DOI, and the repository's own access field: Zenodo's access_right and status, figshare's is_embargoed and is_confidential, a Dataverse installation's restricted files; OpenNeuro's public snapshots and PhysioNet's open projects are open.",
    "Run the dry run again later; if the upstream is not open, review the request individually.",
  ),
  "not_eligible:reason_too_long": ack(
    "The reason this acknowledgment would record does not fit in 500 characters, so nothing was recorded.",
    READ_LINEAGE,
    INDIVIDUAL,
  ),
  "not_eligible:evaluation_failed": ack(
    "The request could not be evaluated in full (an unexpected error while reading it, or an audit record too large to keep whole), so nothing was recorded.",
    READ_SCREEN,
    "Run the dry run again; if it persists, review the request individually.",
  ),
  "not_eligible:not_measured": ack(
    "The request was not part of the publication-queue measurement, so whether its history holds a photo, face or questionnaire file is unknown (the Worker reads only the screened commit's files).",
    READ_D2,
    INDIVIDUAL,
  ),
  "not_eligible:lineage_unreadable": ack(
    "The dataset's repository files could not be read, so its license lineage is unknown.",
    "The dataset's dataset_description.json, README and .nemar/metadata.json at the screened commit, and its deposit attestation.",
    "Run the dry run again later; check the lineage with nemar admin dataset publish license-lineage <dataset-id>.",
  ),
  "not_eligible:lineage_outcome": ack(
    "The dataset's license lineage is not a public, redistributable upstream (it is unresolved, needs permission, prohibits redistribution, is a publication, or declares no upstream).",
    READ_LINEAGE,
    "Read the lineage with nemar admin dataset publish license-lineage <dataset-id>, and review the request individually.",
  ),
  "not_eligible:lineage_no_own_record": ack(
    "No upstream source's license was read from the source's own record (DataCite, OpenNeuro or PhysioNet).",
    READ_LINEAGE,
    "Read the lineage with nemar admin dataset publish license-lineage <dataset-id>, and review the request individually.",
  ),
};

// ---------------------------------------------------------------------------
// D2's measurement: the excluded requests
// ---------------------------------------------------------------------------

/** The datasets D2 measured, and those of them holding a file of an excluded name class. */
export interface D2Exclusions {
  measured: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
}

/**
 * Read D2's measurement (`d2-blockers.json`). Fails closed: a document that does not have the
 * expected shape throws, so an exclusion list is never silently empty. A dataset D2 could not read
 * (no `images`) is not measured.
 */
export function readD2Exclusions(doc: unknown): D2Exclusions {
  const datasets = (doc as { datasets?: unknown } | null)?.datasets;
  if (!Array.isArray(datasets) || datasets.length === 0) {
    throw new Error("d2-blockers: no datasets array");
  }
  const measured = new Set<string>();
  const excluded = new Set<string>();
  for (const d of datasets) {
    const id = (d as { id?: unknown } | null)?.id;
    if (typeof id !== "string") throw new Error("d2-blockers: a dataset has no id");
    const images = (d as { images?: unknown }).images;
    if (images === null || images === undefined) continue;
    const byName = (images as { byName?: unknown }).byName;
    if (typeof byName !== "object" || byName === null) {
      throw new Error("d2-blockers: a dataset's images have no byName");
    }
    for (const n of Object.values(byName as Record<string, unknown>)) {
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
        throw new Error("d2-blockers: a name-class count is not a whole number");
      }
    }
    measured.add(id);
    for (const cls of EXCLUDED_NAME_CLASSES) {
      if (((byName as Record<string, number>)[cls] ?? 0) > 0) excluded.add(id);
    }
  }
  return { measured, excluded };
}

/**
 * The exclusions as the Worker holds them (`shared/upstream-ack-excluded.ts`, generated from the
 * measurement by `readD2Exclusions`). Fails closed: no measured dataset, an id that is not a
 * dataset id, or an excluded id that was not measured throws.
 */
export function exclusionsOf(m: {
  excluded: readonly string[];
  measured: readonly string[];
}): D2Exclusions {
  const ID = /^(nm|on|xx)\d{6}$/;
  if (m.measured.length === 0) throw new Error("upstream-ack exclusions: nothing measured");
  if (![...m.measured, ...m.excluded].every((id) => ID.test(id))) {
    throw new Error("upstream-ack exclusions: an id is not a dataset id");
  }
  const measured = new Set(m.measured);
  if (!m.excluded.every((id) => measured.has(id))) {
    throw new Error("upstream-ack exclusions: an excluded id was not measured");
  }
  return { measured, excluded: new Set(m.excluded) };
}

// ---------------------------------------------------------------------------
// The eligibility rule
// ---------------------------------------------------------------------------

/** What the route read about one request before any network call. */
export interface ScreenFacts {
  datasetId: string;
  exempt: boolean;
  requestStatus: string;
  acknowledged: boolean;
  /** The stored state, read through `readStoredState` (null when none or not a state). */
  screenState: string | null;
  /** The stored report, read through `readStoredReport` (null when none or unreadable). */
  report: ScreenReport | null;
  exclusions: D2Exclusions;
  /**
   * Incomplete reasons a second screen may clear, let through here so that every other check
   * decides first; they come back in `credited.reasons`, and the caller (the server's
   * acknowledgment of a mirror, ADR 0157) re-screens instead of acknowledging. Never credited.
   */
  rereadable?: ReadonlySet<string>;
  attestedFif?: KeySet;
}

export interface ImportAttestationRow {
  status: string;
  scrub_unchecked_keys: number | null;
  scrub_unchecked_digest: string | null;
  scrub_unchecked: string | null;
  scrub_unchecked_total: number | null;
}

type AttestedKeySet =
  | { kind: "none" }
  | { kind: "malformed"; why: string }
  | { kind: "set"; keySet: KeySet };

/** Read the key set for acknowledgment, or inspect an in-progress import's stored pair in the CLI. */
export async function attestedKeySetOf(
  row: ImportAttestationRow | null,
  options?: { includeUnfinishedPair: boolean },
): Promise<AttestedKeySet> {
  if (!row) return { kind: "none" };
  const {
    scrub_unchecked_keys: count,
    scrub_unchecked_digest: digest,
    scrub_unchecked_total: total,
  } = row;
  const hasPairColumns = count != null || digest != null;
  if (row.status !== "complete" && !(options?.includeUnfinishedPair && hasPairColumns)) {
    return { kind: "none" };
  }
  let stored: KeySet | undefined;
  if (hasPairColumns) {
    if (
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      (total != null && count > total)
    ) {
      return { kind: "malformed", why: "invalid key count" };
    }
    if (typeof digest !== "string" || !KEY_SET_DIGEST_RE.test(digest)) {
      return { kind: "malformed", why: "invalid key digest" };
    }
    stored = { count, digest };
  }
  if (row.scrub_unchecked === null)
    return stored ? { kind: "set", keySet: stored } : { kind: "none" };
  let list: unknown;
  try {
    list = JSON.parse(row.scrub_unchecked);
  } catch {
    return { kind: "malformed", why: "invalid unchecked recording JSON" };
  }
  if (!Array.isArray(list)) return { kind: "malformed", why: "invalid unchecked recording list" };
  const keys = new Set<string>();
  for (const entry of list) {
    if (isScrubUncheckedAnnexKey(entry?.key)) {
      keys.add(entry.key);
    } else if (entry?.key !== null || stored) {
      return { kind: "malformed", why: "invalid unchecked recording key" };
    }
  }
  if (stored) return { kind: "set", keySet: stored };
  if (keys.size === 0 || list.length !== total || list.some((e) => e.key === null)) {
    return { kind: "none" };
  }
  return { kind: "set", keySet: { count: keys.size, digest: await keySetDigestWeb(keys) } };
}

/** Every short recording must be a partial FIF read of a distinct, attested annex key. */
export function fifAttestationCovers(
  scan: Pick<DatasetRecord, "read_by_format" | "fif_short_keys">,
  attested: KeySet | undefined,
): boolean {
  const short = scan.fif_short_keys;
  if (
    !attested ||
    !Number.isSafeInteger(attested.count) ||
    attested.count < 1 ||
    !KEY_SET_DIGEST_RE.test(attested.digest) ||
    !short ||
    short.unkeyed !== 0 ||
    short.entries !== short.count ||
    short.count !== attested.count ||
    short.digest !== attested.digest
  ) {
    return false;
  }
  const tallies = scan.read_by_format;
  const fif = tallies?.fif;
  if (!fif || fif.failed !== 0 || fif.partial !== short.count) return false;
  return Object.entries(tallies).every(
    ([id, t]) =>
      t &&
      t.read + t.partial + t.failed === t.files &&
      (id === "fif" || t.partial + t.failed === 0),
  );
}

export const isAttestedFifReason = (reason: string) =>
  reason === "person-field-unread" || reason === "corrupt";

export type Eligibility<T extends object = object> =
  | ({ eligible: true } & T)
  | { eligible: false; reason: NotEligibleReason };

/** The finding kinds a report holds (count above zero). */
function kindsOf(report: ScreenReport): FindingKind[] {
  const byKind = report.scan?.findings_by_kind ?? {};
  return (Object.keys(byKind) as FindingKind[]).filter((k) => (byKind[k] ?? 0) > 0);
}

/** A re-pull's only gap is the mirror import's attested set of unread FIF recordings. */
export function repullScreenAttested(report: ScreenReport, attested: KeySet | undefined): boolean {
  const { scan } = report;
  return (
    scan?.status === "unchecked" &&
    scan.incomplete_reasons.every(isAttestedFifReason) &&
    fifAttestationCovers(scan, attested) &&
    Object.keys(scan.unscreened_formats ?? {}).length === 0 &&
    (scan.side_reads_failed ?? 0) === 0 &&
    (scan.companion_missing ?? 0) === 0 &&
    (scan.edf_bdf_files_flagged ?? 0) === 0 &&
    scan.bids_photo_files === 0 &&
    kindsOf(report).every((kind) => DATE_KINDS.has(kind))
  );
}

/**
 * The checks that need no network: the request, the screen and D2's exclusion. The head check and
 * the lineage come after, and only for a request that passes this.
 */
export function screenEligibility(
  f: ScreenFacts,
): Eligibility<{ credited: CreditedNeed; fifUnchecked?: number }> {
  if (f.exempt) return { eligible: false, reason: "exempt" };
  if (f.requestStatus !== "requested") return { eligible: false, reason: "not_requested" };
  if (f.acknowledged) return { eligible: false, reason: "already_acknowledged" };
  if (f.screenState === null) return { eligible: false, reason: "no_screen" };
  if (!ACK_ELIGIBLE_STATES.has(f.screenState)) return { eligible: false, reason: "screen_state" };
  if (!f.report?.scan || !f.report.head || f.report.scan.status !== f.screenState) {
    return { eligible: false, reason: "no_screen" };
  }
  const scan = f.report.scan;
  const kinds: FindingKind[] = [];
  for (const k of kindsOf(f.report)) {
    if (ACK_ELIGIBLE_KINDS.has(k)) continue;
    if (!ACK_CREDITED_KINDS.has(k)) return { eligible: false, reason: "finding_kind" };
    kinds.push(k);
  }
  // A flagged EDF/BDF file is covered only when every header kind it carries is a recording date.
  const byFile = scan.edf_bdf_files_by_kind ?? {};
  const fileKinds = (Object.keys(byFile) as FindingKind[]).filter((k) => (byFile[k] ?? 0) > 0);
  if ((scan.edf_bdf_files_flagged ?? 0) > 0 && fileKinds.length === 0) {
    return { eligible: false, reason: "finding_kind" };
  }
  for (const k of fileKinds) {
    if (ACK_ELIGIBLE_KINDS.has(k)) continue;
    if (!ACK_CREDITED_KINDS.has(k)) return { eligible: false, reason: "finding_kind" };
    if (!kinds.includes(k)) kinds.push(k);
  }
  const reasons: string[] = [];
  let fifUnchecked: number | undefined;
  if (scan.incomplete !== false) {
    const listed = scan.incomplete_reasons ?? [];
    if (
      f.attestedFif &&
      listed.some(isAttestedFifReason) &&
      fifAttestationCovers(scan, f.attestedFif)
    ) {
      fifUnchecked = f.attestedFif.count;
    }
    // A person field left unread needs individual review unless the mirror attested the exact FIF set.
    if (listed.includes("person-field-unread") && fifUnchecked === undefined) {
      return { eligible: false, reason: "person_field_unread" };
    }
    // "The server acknowledges a mirror's unread formats and names every held cause":
    // the annotation budget is fixed, so the unread annotations need a manual check.
    if (listed.includes("annotations-budget")) {
      return { eligible: false, reason: "annotations_budget" };
    }
    const passes = (r: string) =>
      ACK_CREDITED_INCOMPLETE.has(r) ||
      f.rereadable?.has(r) === true ||
      (fifUnchecked !== undefined && isAttestedFifReason(r));
    if (listed.length === 0 || !listed.every(passes)) {
      return { eligible: false, reason: "screen_incomplete" };
    }
    // Which readers fell short, from the report's own tally: only the date readers may.
    const tallies = Object.entries(scan.read_by_format ?? {}) as Array<
      [string, { files: number; read: number; partial: number; failed: number } | undefined]
    >;
    // A tally that leaves files unaccounted for (sampled, never attempted) places nothing.
    if (tallies.some(([, t]) => !t || t.read + t.partial + t.failed !== t.files)) {
      return { eligible: false, reason: "screen_incomplete" };
    }
    const short = tallies.filter(([, t]) => (t?.partial ?? 0) > 0 || (t?.failed ?? 0) > 0);
    // A gap a second screen may clear lets any reader be short: the tally does not say which
    // reader met which reason, and the re-screen's own result is judged in full.
    const rereading = listed.some((r) => f.rereadable?.has(r) === true);
    if (short.length === 0 || (!rereading && short.some(([id]) => !ACK_DATE_READERS.has(id)))) {
      return { eligible: false, reason: "screen_incomplete" };
    }
    reasons.push(...listed);
  } else if (f.screenState === "unchecked") {
    return { eligible: false, reason: "screen_state" };
  }
  if ((scan.side_reads_failed ?? 0) > 0) return { eligible: false, reason: "screen_incomplete" };
  if (f.exclusions.excluded.has(f.datasetId)) return { eligible: false, reason: "excluded" };
  if (!f.exclusions.measured.has(f.datasetId)) return { eligible: false, reason: "not_measured" };
  return {
    eligible: true,
    credited: { kinds: kinds.sort(), reasons: reasons.sort() },
    ...(fifUnchecked !== undefined ? { fifUnchecked } : {}),
  };
}

/**
 * What a request's acknowledgment covers beyond the rule of 2026-11-25, and so what needs the
 * dataset's own credit of its upstream: recording dates and partial reads of recordings.
 */
export interface CreditedNeed {
  kinds: FindingKind[];
  reasons: string[];
}

/** Whether an acknowledgment needs the dataset's credit (it covers more than 2026-11-25's rule). */
export function needsCredit(n: CreditedNeed): boolean {
  return n.kinds.length > 0 || n.reasons.length > 0;
}

/**
 * The freshness check on the screened commit's own files: null (the listing failed or was
 * truncated) is `tree_unreadable`; any image or document file of an excluded name class is
 * `excluded`, and any BIDS photograph is `photo_file`. D2's list stays as well, for files only in
 * history.
 */
export function treeEligibility(paths: readonly string[] | null): Eligibility {
  if (paths === null) return { eligible: false, reason: "tree_unreadable" };
  if (excludedImageCount(paths) > 0) return { eligible: false, reason: "excluded" };
  if (paths.some((p) => BIDS_PHOTO_FILE.test(p))) return { eligible: false, reason: "photo_file" };
  return { eligible: true };
}

/**
 * A BIDS photograph (`*_photo.<image>`: electrode or head photographs), which the screen accepts by
 * design and does not flag. It can show a face, so a request holding one is reviewed individually
 * (lead ruling, 2026-11-25); this changes this eligibility rule only, never the screen's own. The
 * pattern lives in `identifier-scan.ts`, where the screen counts these files over the tree and the
 * history (`bids_photo_files`, ADR 0157).
 */
export { BIDS_PHOTO_FILE };

/**
 * The lineage check: a compatible outcome with at least one source read from its own record. The
 * source returned is the one the reason names: the first such source.
 */
export function lineageEligibility(
  lineage: LineageResult,
  credited: CreditedNeed = { kinds: [], reasons: [] },
): Eligibility<{ source: LineageSource; others: number }> {
  if (!ACK_LINEAGE_OUTCOMES.has(lineage.outcome)) {
    return { eligible: false, reason: "lineage_outcome" };
  }
  const own = lineage.sources.filter(
    (s) =>
      s.resolver !== null &&
      OWN_RECORD_RESOLVERS.has(s.resolver) &&
      s.status === "resolved" &&
      s.license !== null &&
      // A record its registry types as a paper, read as data from its files, is not the
      // repository's own dataset record (ADR 0139 decision 7, amendments of 2026-11-28).
      s.registry_files === undefined &&
      ACK_LINEAGE_OUTCOMES.has(s.outcome),
  );
  if (own.length === 0) return { eligible: false, reason: "lineage_no_own_record" };
  if (!needsCredit(credited)) {
    return { eligible: true, source: own[0] as LineageSource, others: lineage.sources.length - 1 };
  }
  // Recording dates and partial reads: the dataset must credit that own-record source itself.
  const credit = own.find((s) => CREDIT_ORIGINS.has(s.origin));
  if (!credit) return { eligible: false, reason: "lineage_not_credited" };
  return { eligible: true, source: credit, others: lineage.sources.length - 1 };
}

// ---------------------------------------------------------------------------
// The recorded reason
// ---------------------------------------------------------------------------

/** The most characters of the source id the reason names; DOIs are far shorter. */
const MAX_SOURCE_ID = 160;

/** The most characters of the license text the reason names. */
const MAX_LICENSE_TEXT = 80;

function licenseText(s: LineageSource): string {
  const text = `${s.license}${s.license_version ? ` ${s.license_version}` : ""}`;
  return text.length > MAX_LICENSE_TEXT ? `${text.slice(0, MAX_LICENSE_TEXT - 3)}...` : text;
}

/** A reason that does not fit is never recorded (nor cut): the request is reviewed individually. */
export function reasonEligibility(reason: string): Eligibility<{ reason: string }> {
  if (reason.length > ACKNOWLEDGMENT_MAX_LENGTH) {
    return { eligible: false, reason: "reason_too_long" };
  }
  return { eligible: true, reason };
}

/**
 * The reason recorded on the request, within {@link ACKNOWLEDGMENT_MAX_LENGTH}:
 * `public-upstream: same recordings as <first source> (+N more) (<license>, read from <resolver>);
 * not read by NEMAR: <formats>; images/documents acknowledged; policy <url>`, or, under the credited
 * rule, `public-upstream: declares upstream <DOI> (<license>, open access), credited in
 * SourceDatasets; not read by NEMAR: <formats>; acknowledged: <kinds>; policy <url>`.
 * Formats that do not fit are counted ("+N more"); the full lineage goes to the audit row.
 */
export function buildAckReason(
  report: ScreenReport,
  source: LineageSource,
  others: number,
  credited: CreditedNeed = { kinds: [], reasons: [] },
  fifUnchecked?: number,
): string {
  const kinds = new Set(kindsOf(report));
  const more = others > 0 ? ` (+${others} more)` : "";
  const id =
    source.id.length > MAX_SOURCE_ID ? `${source.id.slice(0, MAX_SOURCE_ID - 3)}...` : source.id;
  const acknowledged: string[] = [];
  let head: string;
  if (needsCredit(credited)) {
    // The credited rule makes no claim that the recordings are the upstream's own bytes.
    const where = source.origin === "attestation" ? "the deposit attestation" : "SourceDatasets";
    head = `public-upstream: declares upstream ${id}${more} (${licenseText(source)}, open access), credited in ${where}`;
    const covered = [
      ...credited.kinds,
      ...credited.reasons
        .filter((r) => fifUnchecked === undefined || !isAttestedFifReason(r))
        .map((r) => `partial read:${r}`),
      ...(fifUnchecked === undefined ? [] : [`unchecked FIF:${fifUnchecked} (attested keys)`]),
      ...(kinds.has("image-or-document-file") ? ["images/documents"] : []),
      ...(kinds.has("tooling-debris") ? ["tooling files"] : []),
    ];
    acknowledged.push(`acknowledged: ${covered.join(", ")}`);
  } else {
    head = `public-upstream: same recordings as ${id}${more} (${licenseText(source)}, read from ${source.resolver})`;
    if (fifUnchecked !== undefined)
      acknowledged.push(`unchecked FIF:${fifUnchecked} (attested keys)`);
    if (kinds.has("image-or-document-file")) acknowledged.push("images/documents acknowledged");
    if (kinds.has("tooling-debris")) acknowledged.push("tooling files acknowledged");
  }
  const tail = `${acknowledged.map((a) => `; ${a}`).join("")}; policy ${POLICY_URL}`;
  const formats = Object.keys(report.scan?.unscreened_formats ?? {}).sort();
  const build = (shown: string[]) => {
    const rest = formats.length - shown.length;
    const list =
      formats.length === 0
        ? "none"
        : `${shown.join(", ")}${rest > 0 ? `${shown.length > 0 ? ", " : ""}+${rest} more` : ""}`;
    return `${head}; not read by NEMAR: ${list}${tail}`;
  };
  for (let n = formats.length; n > 0; n--) {
    const text = build(formats.slice(0, n));
    if (text.length <= ACKNOWLEDGMENT_MAX_LENGTH) return text;
  }
  // With no format named, the text is at most about 480 characters (the source id and the license
  // are capped); `reasonEligibility` refuses anything longer.
  return build([]);
}

// ---------------------------------------------------------------------------
// The wire shapes of POST /admin/publish/acknowledge-batch
// ---------------------------------------------------------------------------

/** One request's answer. */
export interface AckResult {
  dataset_id: string;
  request_id: number | null;
  outcome: AckOutcome;
  screen_state: string | null;
  screen_head: string | null;
  /** The reason recorded (apply) or that would be recorded (dry run). */
  reason?: string;
  lineage_outcome?: string;
  source?: { id: string; license: string | null; resolver: string | null };
  /**
   * An apply's acknowledged request only: what the server's release did with it at once (ADR 0156
   * and 0157), as its outcome word (`released`, `not-mirror`, `data-moved`, ...).
   */
  release?: string;
}

/** An entry of an apply: what the dry run showed for one request. */
export interface AckExpected {
  dataset_id: string;
  request_id: number;
  screen_state: string;
  screen_head: string;
}

export type AckBatchRequest =
  | { apply?: false; dataset_ids: string[] }
  | { apply?: false; all_requested: true; after?: string; limit?: number }
  | { apply: true; expect: AckExpected[] };

export interface AckBatchResponse {
  apply: boolean;
  policy: string;
  results: AckResult[];
  /** The `after` of the next page of an `all_requested` dry run; null on the last. */
  next: string | null;
}

/** One request's line, as the command prints it. */
export function ackOutcomeLine(r: { dataset_id: string; outcome: AckOutcome }): string {
  // A newer Worker may send an outcome this CLI has no words for: print the bare outcome.
  const copy = (UPSTREAM_ACK_COPY as Partial<Record<string, Copy>>)[r.outcome];
  return copy
    ? `${r.dataset_id}  ${r.outcome}  ${copy.statement}`
    : `${r.dataset_id}  ${r.outcome}`;
}
