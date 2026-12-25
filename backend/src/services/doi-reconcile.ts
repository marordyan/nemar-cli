/**
 * Reconcile version DOIs stuck in EZID `reserved` state (epic #896, #900).
 *
 * A version-DOI mint that succeeded at `createIdentifier` (status `reserved`)
 * but CRASHED before `makePublic` left a permanent, non-resolving DOI recorded
 * as the dataset's latest version. The primary fix (services/doi.ts) completes
 * the transition on the next mint retry; this bounded daily sweep is the
 * backstop for the case where no retry ever happens. Mirrors archiveRetrySweep.
 *
 * No new D1 column (avoids a migration-number clash with the paused #923 epic):
 * each run scans a bounded, day-rotated window over ALL datasets carrying an
 * EZID version DOI and asks EZID each DOI's status, completing any stuck
 * reserved. The rotation guarantees every row is visited within
 * ceil(total/batch) days regardless of churn — a stuck DOI is exactly the row
 * that stops being updated, so a recency window would starve it.
 *
 * **A `reserved` version DOI is no longer always a crash.** Since #1447 an
 * anonymous release (ADR 0065) mints its version identifier reserved ON
 * PURPOSE: that step is the only thing that dispatches the manifest job, and a
 * concealed deposit must stay citable by its landing page alone. Completing one
 * here would be the worst outcome this sweep could produce -- it publishes the
 * identifier, DataCite harvests it, and the record it harvests still names
 * "Anonymous" as the creator, so a cron job both breaks the concealment and
 * fixes the wrong attribution in place, permanently, with nobody having asked.
 *
 * So concealed deposits are excluded, and the exclusion is `isAnonymous(row)` in
 * the loop rather than a predicate in the candidate query. Two reasons. It runs
 * on the row, so it holds no matter how the candidate query is later widened --
 * and it will be: the sibling sweeps all key off `datasets.latest_version_doi`,
 * which an anonymous release deliberately leaves NULL, so today's rows reach
 * here only by an accident of a column written in another file. And a skip that
 * a WHERE clause performs is invisible; this one logs, so an operator can see
 * that the sweep met a concealed deposit and left it alone.
 */

import { datasetVersionLandingUrl } from "../../../shared/datacite-constants.js";
import type { Bindings } from "../types/bindings.js";
import { isAnonymous } from "./anonymity.js";
import { classifyExistingVersionDoi, resolveEzidAuth } from "./doi.js";
import { isNonProductionEnv, resolveDatasetLandingBase } from "./environment.js";
import { getIdentifier, makePublic } from "./ezid.js";
import { refuseUnpromoted } from "./prepublish.js";

/** Datasets inspected per sweep run. */
export const DOI_RECONCILE_BATCH = 25;

/** EZID DOI shoulders NEMAR mints on (production / sandbox). */
const PROD_SHOULDER_PREFIX = "10.82901";
const SANDBOX_SHOULDER_PREFIX = "10.5072";

interface DoiRow {
  dataset_id: string;
  latest_version_doi: string;
  /** Required, not optional: an absent column must not read as "not anonymous". */
  anonymous: number | null;
  storage_location: string;
}

/** Extract the semver from a version DOI (`…NEMAR.NM000104.V1.0.0` -> `1.0.0`). */
export function versionFromVersionDoi(doi: string): string | null {
  const m = doi.match(/\.V(\d+\.\d+\.\d+(?:-(?:rc|alpha|beta)\d*)?)$/i);
  return m ? m[1] : null;
}

/** True when the DOI is on the EZID sandbox shoulder (auto-expiring test DOIs). */
export function isSandboxDoi(doi: string): boolean {
  return doi.startsWith(SANDBOX_SHOULDER_PREFIX);
}

/** True when the DOI is a NEMAR EZID DOI (prod or sandbox shoulder). */
export function isEzidNemarDoi(doi: string): boolean {
  return doi.startsWith(PROD_SHOULDER_PREFIX) || doi.startsWith(SANDBOX_SHOULDER_PREFIX);
}

const MS_PER_DAY = 86_400_000;

/**
 * Deterministic day-indexed offset that rotates a fixed-size scan window over
 * all `total` rows, so every row is visited within `ceil(total/batch)` days
 * regardless of ordering/churn. Pure + exported for unit testing.
 */
export function rotationOffset(total: number, nowMs: number, batch = DOI_RECONCILE_BATCH): number {
  if (total <= 0) return 0;
  const buckets = Math.ceil(total / batch);
  return (Math.floor(nowMs / MS_PER_DAY) % buckets) * batch;
}

export async function reconcileReservedVersionDois(
  env: Bindings,
  nowMs = Date.now(),
): Promise<void> {
  // Production only (epic #923 Phase 7). Sandbox-vs-production EZID auth is
  // chosen from the DOI's own shoulder, not from ENVIRONMENT, so a real
  // 10.82901 DOI on the prod-mirror dev D1 resolves to production credentials
  // and makePublic is documented as permanent. The daily cron already excludes
  // this outside production; the guard is repeated here so a future caller
  // inherits the same safety.
  if (isNonProductionEnv(env)) {
    console.log("[doi-reconcile] skipped (non-production)");
    return;
  }

  // Deliberately NOT filtered on `anonymous` here: the refusal lives in the
  // loop below, on the row, where widening this query cannot route around it.
  const WHERE = "latest_version_doi IS NOT NULL AND latest_version_doi != ''";
  let rows: DoiRow[];
  try {
    // Rotate through ALL datasets carrying a version DOI over successive days
    // rather than only the recently-updated 25. A stuck-reserved DOI is exactly
    // the row that STOPS being updated, so unrelated churn (auto-import, HED
    // sweeps, ...) would permanently starve a recency window; a deterministic
    // day-indexed offset guarantees every row is checked within
    // ceil(total / batch) days regardless of churn.
    const total =
      (
        await env.DB.prepare(`SELECT COUNT(*) AS n FROM datasets WHERE ${WHERE}`).first<{
          n: number;
        }>()
      )?.n ?? 0;
    if (total === 0) return;
    const offset = rotationOffset(total, nowMs);
    const res = await env.DB.prepare(
      `SELECT dataset_id, latest_version_doi, anonymous, storage_location FROM datasets
       WHERE ${WHERE}
       ORDER BY dataset_id LIMIT ? OFFSET ?`,
    )
      .bind(DOI_RECONCILE_BATCH, offset)
      .all<DoiRow>();
    rows = res.results ?? [];
  } catch (err) {
    console.error(
      "[doi-reconcile] candidate query failed:",
      err instanceof Error ? err.message : String(err),
    );
    return;
  }
  if (rows.length === 0) return;

  let checked = 0;
  let reconciled = 0;
  for (const row of rows) {
    const { dataset_id, latest_version_doi: doi } = row;
    // The enforcement, before EZID is touched at all. A concealed deposit's
    // reserved identifier is the DESIRED state, and `makePublic` is one-way.
    if (isAnonymous(row)) {
      console.log(`[doi-reconcile] skipped ${dataset_id}: anonymous deposit (reserved on purpose)`);
      continue;
    }
    // Its data is still under `prepublish/`, so no identifier of it may resolve (ADR 0194).
    if (refuseUnpromoted(row)) {
      console.log(`[doi-reconcile] skipped ${dataset_id}: not in public storage`);
      continue;
    }
    if (!isEzidNemarDoi(doi)) continue;
    const version = versionFromVersionDoi(doi);
    if (!version) continue;
    let auth: ReturnType<typeof resolveEzidAuth>;
    try {
      auth = resolveEzidAuth(env, isSandboxDoi(doi));
    } catch {
      continue; // required EZID secrets for this shoulder absent
    }
    try {
      const id = await getIdentifier(auth, `doi:${doi}`);
      checked++;
      // Reuse the same decision function createEzidVersionDoi's mint-retry
      // path uses (doi.ts) so this sweep and that retry path can never
      // silently diverge on what "safe to complete" means: only a `reserved`
      // identifier is ever completed to public; `unavailable` (a deliberate
      // tombstone -- see services/withdraw.ts) and `public` are both left
      // alone (epic #967 phase 4 review fix, GROUP 3c).
      //
      // `makePublic` and not `updateIdentifier(..., { dataciteXml })`, which is
      // what `createEzidVersionDoi` now does on the same branch: there the
      // caller has just read the dataset description and may be publishing a
      // formerly-anonymous deposit, so the record's metadata can be wrong.
      // Here the reserved record was written by the crashed run itself, from
      // the same description, moments earlier -- and this sweep has no
      // description to rebuild it from. Flipping the status is the whole job.
      if (classifyExistingVersionDoi(id.status) === "complete_reserved") {
        await makePublic(
          auth,
          id.identifier,
          datasetVersionLandingUrl(dataset_id, version, resolveDatasetLandingBase(env)),
        );
        reconciled++;
        console.log(
          `[doi-reconcile] completed stuck-reserved version DOI ${doi} for ${dataset_id}`,
        );
      }
    } catch (err) {
      console.error(
        `[doi-reconcile] ${doi} (${dataset_id}) check/complete failed:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  if (checked > 0) {
    console.log(`[doi-reconcile] checked ${checked} EZID version DOIs, reconciled ${reconciled}`);
  }
}
