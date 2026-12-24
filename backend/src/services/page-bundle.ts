/**
 * Page-bundle assembler for the dataset detail view.
 *
 * Returns one JSON payload combining landing + metadata + summary + catalog
 * row so the website can render the dataset detail page with a single HTTP
 * round-trip. The website's current 4-parallel-SSR + 2-deferred-client
 * waterfall stays in place until the consumer cutover ships (companion
 * nemarOrg/website#63); this endpoint is additive in the meantime.
 *
 * The BIDS tree is rendered progressively from `summary.paths` (companion
 * nemarOrg/website#64) and isn't materialized here.
 *
 * `readme.content` (embedded markdown, schema 1.1) is present in the bundle's
 * `summary` payload ONLY for versions whose summary.json has been regenerated
 * since the schema bump. Existing pre-bump versions still ship schema 1.0
 * with `readme: {path}` only — `nemar admin fleet summary check --apply` does the
 * one-shot backfill that populates `readme.content` everywhere.
 *
 * The three S3/D1 fanouts (metadata, summary, catalog) are wrapped in
 * `Promise.allSettled` so a single component failure doesn't blank the
 * whole bundle. Landing is fetched eagerly above the fanout because we
 * need the version list to know what summary to fetch; a D1 failure there
 * propagates and the outer route returns 500 + no-store. The `complete`
 * flag drives the cache-header decision — `complete=false` gets `no-store`
 * so a partial-failure response can't be pinned at the CF edge.
 *
 * Epic #618 / phase 3 (#621). Companion: nemarOrg/website#63/#64/#65.
 */
import { toBareVersion, toVersionTag } from "../../../shared/contract/version.js";
import type { Bindings } from "../types/bindings";
import { withheldWhileAnonymous } from "./anonymity";
import { readPipelineExtensions } from "./compute-pipeline-progress";
import {
  type DatasetVersionRow,
  type LandingArchive,
  type LandingPayload,
  type NeuroschemaDataset,
  PUBLIC_DATASET_VERSIONS_SQL,
  buildDatasetMetadata,
  buildLandingPayload,
} from "./data-router";
import { parseNemarMetadata } from "./datacite";
import { ORG_NAME } from "./github";
import { isS3ReadRefusal, loadSummary, s3OptionsFromEnv, versionArtifactKey } from "./s3";
import { type StorageLocationRow, storageRootOf } from "./storage-root";

export interface CatalogRow {
  dataset_id: string;
  name: string;
  description: string | null;
  license: string | null;
  modalities: string | null;
  tasks: string | null;
  authors: string | null;
  concept_doi: string | null;
  github_repo: string | null;
}

export type PageBundleComponent<T> = { ok: true; data: T } | { ok: false; error: string };

export interface PageBundle {
  dataset_id: string;
  version: string | null;
  served_at: string;
  complete: boolean;
  landing: PageBundleComponent<LandingPayload>;
  metadata: PageBundleComponent<NeuroschemaDataset>;
  /**
   * True when enrichment_json existed but couldn't be parsed. Metadata is
   * still present (deterministic columns + version list), but enriched
   * fields like description, authors, related_identifiers may be incomplete.
   * Independent of `metadata.ok`: metadata.ok=false means the entire load
   * failed; enrichment_degraded=true means it loaded with reduced fidelity.
   */
  enrichment_degraded: boolean;
  /**
   * True when the pipeline's namespaces (`extensions.processing`, `signalJourney` and `dataQuality`) could
   * not be read: the metadata is served without them, and the bundle is not `complete`, so it is not
   * cached (#2375 review). Name, description and the rest of the metadata stand.
   */
  pipeline_degraded: boolean;
  summary: PageBundleComponent<unknown>;
  catalog_row: PageBundleComponent<CatalogRow | null>;
}

/**
 * The dataset row is private or gone although the gate answered public: the gate's cached answer
 * (ADR 0173) has not been purged yet. The page bundle route answers 404 for it.
 */
export class DatasetNotPublicError extends Error {
  constructor(datasetId: string) {
    super(`dataset is not public: ${datasetId}`);
    this.name = "DatasetNotPublicError";
  }
}

/**
 * Internal fetcher for the catalog row. Reads the same shape that the
 * neuroschema metadata builder uses, plus a few presentation-side fields
 * (license, modalities, tasks, authors) that the website's right-rail
 * surfaces. Returns null if the dataset row doesn't exist or is not public;
 * the caller gates the whole bundle on `loadPublicGate`, whose public answer
 * may be cached (ADR 0173), so a null here is a row made private or deleted
 * since, and `buildPageBundle` refuses the bundle for it.
 */
async function loadCatalogRow(env: Bindings, datasetId: string): Promise<CatalogRow | null> {
  // #646: license/authors come from the `datasets` source of truth.
  //
  // #1408: `concept_doi` and `github_repo` are WITHHELD for an anonymous
  // deposit, on exactly the rule `buildDatasetMetadata` applies to
  // `external_links` -- and it has to be stated twice because this row ships
  // in the SAME response as that document. Without it one `GET /page-bundle`
  // answered `external_links.github_url: null` and
  // `catalog_row.github_repo: "nemarDatasets/<id>"` side by side, and served
  // the reserved DOI that the other half withholds because it does not
  // resolve. `authors` needs no treatment here: it is blinded by its writer
  // (`markAnonymous`), so the stored value is already the label.
  const row = await env.DB.prepare(
    `SELECT d.dataset_id, d.name, d.description, d.concept_doi, d.github_repo,
            d.modalities, d.tasks, d.license, d.authors, d.anonymous
       FROM datasets d
       WHERE d.dataset_id = ? AND d.visibility = 'public'
       LIMIT 1`,
  )
    .bind(datasetId)
    .first<CatalogRow & { anonymous: number | null }>();
  if (!row) return null;
  // `withheldWhileAnonymous` is THE rule (services/anonymity.ts). This used to
  // re-implement it inline, and the hand-written copy nulled two identifiers
  // where the rule nulls three -- which is how a rule written four times ends
  // up missing from the fifth surface.
  const withheld = withheldWhileAnonymous(
    row as unknown as Record<string, unknown>,
    false,
  ) as unknown as CatalogRow & { anonymous?: number | null };
  const { anonymous: _anonymous, ...catalogRow } = withheld;
  return catalogRow;
}

/**
 * Same SELECT as the private `loadVersionRows` in `routes/data.ts`, but with
 * NO try/catch swallow — a D1 failure here MUST propagate so the outer
 * `pageBundleHandler` returns 500 + `no-store`. The data.ts version returns
 * `[]` on D1 failure because its caller (landing) renders an empty-versions
 * page; here, an empty array silently flips the bundle to a `complete=true`
 * "no versions exist" response that gets cached with the success policy.
 * That would pin a D1-outage lie at the CF edge for `s-maxage=300,
 * stale-while-revalidate=86400`. Hard-fail instead.
 */
async function loadVersionRowsForBundle(
  env: Bindings,
  datasetId: string,
): Promise<DatasetVersionRow[]> {
  const result = await env.DB.prepare(PUBLIC_DATASET_VERSIONS_SQL)
    .bind(datasetId)
    .all<DatasetVersionRow>();
  return result.results ?? [];
}

interface EnrichedMetadataResult {
  metadata: NeuroschemaDataset;
  /**
   * True when the dataset's `enrichment_json` column was non-null but
   * couldn't be parsed. The bundle still ships a (partially-populated)
   * metadata payload using the row's deterministic columns, but the
   * website should treat enriched fields (description, authors, related
   * identifiers) as unreliable. Operators should grep server logs for
   * `[page-bundle] corrupt enrichment_json` to find the affected
   * dataset and re-run the enrichment workflow.
   */
  enrichment_degraded: boolean;
  /** True when the pipeline's namespaces could not be read; see {@link PageBundle.pipeline_degraded}. */
  pipeline_degraded: boolean;
}

async function loadEnrichedMetadata(
  env: Bindings,
  datasetId: string,
  versionRows: DatasetVersionRow[],
): Promise<EnrichedMetadataResult> {
  const row = await env.DB.prepare(
    `SELECT dataset_id, name, description, github_repo, concept_doi, anonymous,
            modalities, subject_count, age_min, age_max,
            file_size, total_files, tasks, enrichment_json,
            data_complete, bytes_present,
            total_recording_duration, recording_duration_min, recording_duration_max,
            recording_count, recordings_unavailable, recordings_measured,
            channel_count_min, channel_count_max,
            sampling_frequency, power_line_frequency, eeg_reference,
            placement_scheme, electrode_system, data_papers
       FROM datasets
       WHERE dataset_id = ? AND visibility = 'public'`,
  )
    .bind(datasetId)
    .first<{
      dataset_id: string;
      name: string | null;
      description: string | null;
      github_repo: string | null;
      concept_doi: string | null;
      anonymous: number | null;
      modalities: string | null;
      subject_count: number | null;
      age_min: number | null;
      age_max: number | null;
      file_size: number | null;
      total_files: number | null;
      tasks: string | null;
      enrichment_json: string | null;
      data_complete: number | null;
      bytes_present: number | null;
      total_recording_duration: number | null;
      recording_duration_min: number | null;
      recording_duration_max: number | null;
      recording_count: number | null;
      recordings_unavailable: number | null;
      recordings_measured: number | null;
      channel_count_min: number | null;
      channel_count_max: number | null;
      sampling_frequency: number | null;
      power_line_frequency: number | null;
      eeg_reference: string | null;
      placement_scheme: string | null;
      electrode_system: string | null;
      data_papers: string | null;
    }>();

  if (!row) {
    // loadPublicGate gates upstream, possibly from its cached answer (ADR 0173): a null here is a
    // row made private or deleted whose purge has not landed. Refused, never served.
    throw new DatasetNotPublicError(datasetId);
  }

  let parsedEnrichment = null;
  let enrichmentDegraded = false;
  if (row.enrichment_json) {
    try {
      parsedEnrichment = parseNemarMetadata(JSON.parse(row.enrichment_json));
    } catch (err) {
      // Corrupt enrichment_json is a real data-integrity bug (the LLM
      // pipeline wrote invalid JSON or the schema parser rejected a known
      // shape). The bundle still ships using the row's deterministic columns
      // — failing the publish over a malformed enrichment payload would be
      // worse UX — but we surface the degraded state to the website via
      // `enrichment_degraded` so it can render a "metadata may be incomplete"
      // indicator if it wants to. Also visible to ops via the structured
      // log line; grep for `[page-bundle] corrupt enrichment_json`.
      enrichmentDegraded = true;
      console.error(
        `[page-bundle] corrupt enrichment_json dataset=${datasetId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // Skip the manifest fetch in the page-bundle: the website renders the
  // tree progressively from `summary.paths` (per nemarOrg/website#64), so
  // `metadata.bids_index` would be unused work. Cuts a multi-MB S3 read
  // off every page-bundle response. Consumers that need bids_index can
  // hit /<id>/metadata.json directly.
  const metadata = buildDatasetMetadata({
    row: {
      dataset_id: row.dataset_id,
      // Mirror routes/data.ts metadataJsonHandler: name is NOT NULL on the
      // datasets schema, but the row type returned from prepare().first() is
      // string|null. Fall back to dataset_id if the column is somehow null,
      // matching what buildDatasetMetadata does for the BIDS title fallback.
      name: row.name ?? row.dataset_id,
      description: row.description,
      github_repo: row.github_repo,
      anonymous: row.anonymous,
      concept_doi: row.concept_doi,
      modalities: row.modalities,
      subject_count: row.subject_count,
      age_min: row.age_min,
      age_max: row.age_max,
      file_size: row.file_size,
      total_files: row.total_files,
      tasks: row.tasks,
      data_complete: row.data_complete,
      bytes_present: row.bytes_present,
      total_recording_duration: row.total_recording_duration,
      recording_duration_min: row.recording_duration_min,
      recording_duration_max: row.recording_duration_max,
      recording_count: row.recording_count,
      recordings_unavailable: row.recordings_unavailable,
      recordings_measured: row.recordings_measured,
      channel_count_min: row.channel_count_min,
      channel_count_max: row.channel_count_max,
      sampling_frequency: row.sampling_frequency,
      power_line_frequency: row.power_line_frequency,
      eeg_reference: row.eeg_reference,
      placement_scheme: row.placement_scheme,
      electrode_system: row.electrode_system,
      data_papers: row.data_papers,
    },
    parsedEnrichment,
    versions: versionRows,
    latestManifest: null,
    githubOrg: ORG_NAME,
  });
  // The pipeline's `processing`, `signalJourney` and `dataQuality` namespaces (ADR 0134, ADR 0137 decision
  // 8, #2331), by the very read `/<id>/metadata.json` serves, behind the same gate: the caller admitted a
  // public dataset, and a concealed deposit gets none. A failed read leaves them out, as `metadata.json`
  // does, and flags them missing, so the bundle is not `complete` and is never cached without them.
  let pipelineDegraded = false;
  if (row.anonymous !== 1) {
    try {
      Object.assign(metadata.extensions, await readPipelineExtensions(env.DB, datasetId));
    } catch (err) {
      pipelineDegraded = true;
      console.error(
        `[page-bundle] pipeline extensions unavailable dataset=${datasetId} class=${err instanceof Error ? err.name : typeof err}`,
      );
    }
  }
  return {
    metadata,
    enrichment_degraded: enrichmentDegraded,
    pipeline_degraded: pipelineDegraded,
  };
}

export function pickVersion(
  requested: string | null,
  versionRows: DatasetVersionRow[],
): string | null {
  if (versionRows.length === 0) return null;
  if (requested) {
    const stripped = toBareVersion(requested);
    const match = versionRows.find((v) => v.version === stripped);
    if (match) return match.version;
    // Asked for an unknown version: fall through to latest rather than 404 the
    // whole bundle. The summary component will then carry the cache-busting
    // null and the consumer renders a "version not found" UI.
  }
  return versionRows[0].version;
}

/**
 * #1518: only the latest version's zip is retained -- an older-version
 * rebuild is deleted once the newer one's upload is confirmed (going
 * forward), and the one-time sweep already removed what existed before
 * that shipped. `landingPayload.archive` is dataset-scoped (built from the
 * `datasets` row, which only ever describes the LATEST build), so handing
 * it back unchanged for a bundle request scoped to an older version would
 * advertise a working download for a zip that was never built for that
 * version and will not exist under any name.
 *
 * Reuses the existing `skip_reason` contract (ADR 0012's oversized-dataset
 * skip) instead of adding a new field: the website already renders
 * "no zip -> use direct download" from a null `status` + non-null
 * `skip_reason`, so this needs no website change to take effect.
 */
export function archiveForRequestedVersion(
  landingPayload: LandingPayload,
  isLatestVersion: boolean,
): LandingArchive {
  if (isLatestVersion) return landingPayload.archive;
  return {
    status: null,
    size: null,
    skip_reason: `Only the latest version (${landingPayload.latest ?? "unknown"}) has a downloadable archive; download files directly.`,
  };
}

export function settled<T>(result: PromiseSettledResult<T>, label: string): PageBundleComponent<T> {
  if (result.status === "fulfilled") {
    return { ok: true, data: result.value };
  }
  const reason = result.reason;
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.error(`[page-bundle] ${label} failed:`, msg);
  return { ok: false, error: msg };
}

/**
 * summary.json was read but is not valid JSON. A class of its own so the
 * backfill signal below can leave it out: that failure already has its own
 * log line (`settled`), and its cause is a bad writer, not a missing artifact.
 */
export class SummaryParseError extends Error {}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * A V8 `JSON.parse` message quotes the bytes it choked on, and this message is logged and served
 * in the bundle's `summary.error`: replace C0, DEL and C1 controls so an ESC cannot reach a
 * terminal tailing the logs.
 */
function printableMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(CONTROL_CHARS, "\uFFFD");
}

/**
 * Why an incomplete bundle needs its summary.json (re)generated (#627), or
 * null when the summary is not what made it incomplete.
 *
 *   - `summary_unreadable`: the S3 read failed (a transient blip or an IAM
 *     fault), so the summary may well exist.
 *   - `summary_missing`: S3 answered 404 for a published version, so the
 *     generator never wrote it.
 *
 * The backfill can regenerate these artifacts via `POST /admin/manifest/dispatch`.
 * A signed summary refusal is propagated before this check and needs an access fix.
 */
export type BackfillReason = "summary_unreadable" | "summary_missing";

export function summaryBackfillReason(
  summaryResult: PromiseSettledResult<unknown>,
  resolvedVersion: string | null,
): BackfillReason | null {
  if (resolvedVersion === null) return null;
  if (summaryResult.status === "rejected") {
    return summaryResult.reason instanceof SummaryParseError ? null : "summary_unreadable";
  }
  return summaryResult.value === null ? "summary_missing" : null;
}

/**
 * The one line a Cloudflare Logpush filter or a Workers-log scraper matches to
 * trigger a same-day backfill (#627). The shape is a contract with that
 * consumer: change it only together with the filter.
 */
export function backfillNeededLine(
  datasetId: string,
  version: string,
  reason: BackfillReason,
): string {
  return `[page-bundle] backfill-needed dataset=${datasetId} version=${version} reason=${reason}`;
}

/**
 * Pure predicate driving the cache-header decision in `pageBundleHandler`.
 * Exported so the truth table can be pinned by unit tests without
 * stubbing D1 or S3.
 *
 * Truth table:
 *   - landing not built (would have thrown above this point; included for
 *     completeness): false
 *   - any of metadata/summary/catalog fan-in failed: false
 *   - all ok AND no published version: true (summary.data is null by design)
 *   - all ok AND published version AND summary.data present: true
 *   - all ok AND published version AND summary.data null: false
 *     (S3 had no summary.json for a published version — backfill needed)
 *   - the pipeline's namespaces could not be read (`pipelineDegraded`): false
 *
 * Cache poisoning class: returning `true` for any partial-failure case would
 * let the caller cache an empty/broken bundle for the full SWR window. The
 * prior class of incident on ww2.nemar.org's SSR partials (transient upstream
 * failures returning 200 with the success Cache-Control, pinning empty
 * "no description" / "manifest unavailable" HTML at the CF edge for up to
 * 24h via stale-while-revalidate) is exactly what this predicate's
 * correctness prevents at the bundle layer.
 */
export function isBundleComplete(input: {
  landing: PageBundleComponent<unknown>;
  metadata: PageBundleComponent<unknown>;
  summary: PageBundleComponent<unknown>;
  catalogRow: PageBundleComponent<unknown>;
  resolvedVersion: string | null;
  /** The metadata was served without the pipeline's namespaces, which could not be read. */
  pipelineDegraded?: boolean;
}): boolean {
  const { landing, metadata, summary, catalogRow, resolvedVersion } = input;
  if (!landing.ok || !metadata.ok || !summary.ok || !catalogRow.ok) return false;
  if (input.pipelineDegraded === true) return false;
  if (resolvedVersion === null) return true; // no version, no summary expected
  return summary.data !== null;
}

/**
 * Build the bundle. Caller MUST gate visibility (loadPublicGate) before
 * invoking — this function trusts the dataset exists and is publicly served.
 *
 * `versionParam` is the raw `?v=` value the consumer requested; it may be
 * with or without a leading `v`. If unknown or absent, we resolve to landing's
 * latest version.
 *
 * Failure model: only the three S3/D1 fan-in components (metadata, summary,
 * catalog) are wrapped in `Promise.allSettled`. The eager `versionRows`
 * fetch above the fanout is intentionally NOT wrapped — a D1 failure there
 * means we cannot construct a valid bundle at all, so it propagates and the
 * outer `pageBundleHandler` returns 500 + no-store. Landing is built
 * synchronously from versionRows; if that ever starts throwing, the same
 * propagation applies.
 */
export async function buildPageBundle(
  env: Bindings,
  datasetId: string,
  versionParam: string | null,
): Promise<PageBundle> {
  // landing is cheap (two small D1 queries); compute it eagerly so we know which
  // version to ask the summary endpoint for. D1 failure here MUST propagate
  // — see loadVersionRowsForBundle docstring.
  const versionRows = await loadVersionRowsForBundle(env, datasetId);
  // Latest-only archive state (#752) so the bundle's landing payload carries the
  // skip/ready signal, matching the /<id>/ landing route (data.ts).
  // archive_checked_at (#1514) lets buildLandingPayload tell a
  // latest-version-current 'ready' from one that predates a newer published
  // version -- see its own comment for the nm000284 incident this guards.
  const archiveRow = await env.DB.prepare(
    `SELECT dataset_id, storage_location, archive_status, archive_size, archive_skip_reason,
            json_extract(sweep_stamps, '$.archive_checked_at') AS archive_checked_at
       FROM datasets WHERE dataset_id = ?`,
  )
    .bind(datasetId)
    .first<
      StorageLocationRow & {
        archive_status: string | null;
        archive_size: number | null;
        archive_skip_reason: string | null;
        archive_checked_at: string | null;
      }
    >();
  // Gone since the gate answered: refused here, because its storage location is gone with it.
  if (!archiveRow) throw new DatasetNotPublicError(datasetId);
  const root = storageRootOf(archiveRow);
  const landingPayload = buildLandingPayload({
    datasetId,
    versionRows,
    archive: {
      status: archiveRow.archive_status,
      size: archiveRow.archive_size,
      skip_reason: archiveRow.archive_skip_reason,
      checked_at: archiveRow.archive_checked_at,
    },
  });
  const resolvedVersion = pickVersion(versionParam, versionRows);

  // Narrow `resolvedVersion` to a non-null local so the TS flow analyzer
  // doesn't lose track of it through the .then() callback boundary.
  const versionForSummary = resolvedVersion;
  const summaryPromise: Promise<unknown> =
    versionForSummary === null
      ? Promise.resolve(null) // no published version yet
      : loadSummary(s3OptionsFromEnv(env), root, versionForSummary).then((raw) => {
          if (raw === null) return null;
          const where = `dataset=${datasetId} version=${versionForSummary} s3_key=${versionArtifactKey(root, toVersionTag(versionForSummary), "-summary")}`;
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch (err) {
            throw new SummaryParseError(
              `summary.json is not valid JSON (${where}): ${printableMessage(err)}`,
            );
          }
          // Valid JSON that is not an object (null, a number, an array) is as unusable as
          // unparseable bytes, and `null` must not read as "never written" (summary_missing).
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new SummaryParseError(`summary.json is not a JSON object (${where})`);
          }
          return parsed;
        });

  const [metadataResult, summaryResult, catalogResult] = await Promise.allSettled([
    loadEnrichedMetadata(env, datasetId, versionRows),
    summaryPromise,
    loadCatalogRow(env, datasetId),
  ]);
  if (summaryResult.status === "rejected" && isS3ReadRefusal(summaryResult.reason)) {
    throw summaryResult.reason;
  }

  const metadataComponent = settled(metadataResult, `metadata dataset=${datasetId}`);
  const summary = settled(
    summaryResult,
    `summary dataset=${datasetId} version=${resolvedVersion ?? "n/a"}`,
  );
  const backfillReason = summaryBackfillReason(summaryResult, resolvedVersion);
  if (backfillReason !== null && resolvedVersion !== null) {
    // The bundle ships complete=false (no-store) until the summary exists, and
    // the weekly drift cron is the only other thing that would notice.
    console.error(backfillNeededLine(datasetId, resolvedVersion, backfillReason));
  }
  // A row that is no longer public refuses the whole bundle, whichever read saw it first.
  if (
    (catalogResult.status === "fulfilled" && catalogResult.value === null) ||
    (metadataResult.status === "rejected" && metadataResult.reason instanceof DatasetNotPublicError)
  ) {
    throw new DatasetNotPublicError(datasetId);
  }
  const catalogRow = settled(catalogResult, `catalog dataset=${datasetId}`);

  // Unwrap the {metadata, enrichment_degraded} envelope. When metadataResult
  // rejected, metadataComponent.ok is false and we don't have the inner
  // envelope; ship enrichment_degraded=false since we have no data to be
  // degraded.
  const metadata: PageBundleComponent<NeuroschemaDataset> = metadataComponent.ok
    ? { ok: true, data: metadataComponent.data.metadata }
    : metadataComponent;
  const enrichmentDegraded = metadataComponent.ok && metadataComponent.data.enrichment_degraded;
  const pipelineDegraded = metadataComponent.ok && metadataComponent.data.pipeline_degraded;

  // #1518: versionRows is ordered newest-first (pickVersion's own "fall
  // through to latest" default relies on the same assumption), so the
  // requested version is latest exactly when it matches the first row.
  const isLatestVersion =
    resolvedVersion === null || resolvedVersion === (versionRows[0]?.version ?? null);
  const landing: PageBundleComponent<LandingPayload> = {
    ok: true,
    data: {
      ...landingPayload,
      archive: archiveForRequestedVersion(landingPayload, isLatestVersion),
    },
  };

  return {
    dataset_id: datasetId,
    version: resolvedVersion,
    served_at: new Date().toISOString(),
    complete: isBundleComplete({
      landing,
      metadata,
      summary,
      catalogRow,
      resolvedVersion,
      pipelineDegraded,
    }),
    landing,
    metadata,
    enrichment_degraded: enrichmentDegraded,
    pipeline_degraded: pipelineDegraded,
    summary,
    catalog_row: catalogRow,
  };
}
