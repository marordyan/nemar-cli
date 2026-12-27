/**
 * Daily-cron safety declarations, kept OUT of `index.ts` on purpose: the Worker entry module
 * exports only its default handler, because the local runtime (`wrangler dev --local`) treats
 * every named export of the entry module as a potential entrypoint and rejects a string or an
 * array ("the provided value is not of type 'function or ExportedHandler'", issue #1324).
 * `backend/test/worker-entry-exports.test.ts` pins that.
 */

/**
 * Sandbox-cleanup candidate queries, exported so the tests assert against the
 * REAL SQL instead of a hand-copied duplicate that can silently drift (the
 * pattern ARCHIVE_RETRY_SWEEP_QUERY already uses).
 *
 * The non-production form pins the candidate set to the dev ephemeral band via
 * bound parameters; the production form keeps the original whole-xx sweep.
 */
export const NON_PROD_SANDBOX_CLEANUP_QUERY = `SELECT dataset_id FROM datasets
   WHERE dataset_id >= ? AND dataset_id < ?
     AND is_exemplar = 0 AND created_at < datetime('now', '-14 days')
     AND status = 'active' LIMIT ?`;

export const PROD_SANDBOX_CLEANUP_QUERY =
  "SELECT dataset_id FROM datasets WHERE dataset_id LIKE 'xx%' AND is_exemplar = 0 AND created_at < datetime('now', '-14 days') AND status = 'active' LIMIT ?";

/**
 * The only scheduled jobs that run while MAINTENANCE_MODE is on (`read-only` or `full`), by heartbeat
 * id; `beat` (services/heartbeat.ts) skips every other one, so a new job is paused by default (#3310).
 * Three reasons put a job here: it follows compute work that is already running (ADR 0118, item 11), it
 * finishes ending someone's access, or it guards the platform (`moved-datasets-look` puts back a lost
 * bucket-policy entry, so private data stays private; `heartbeat-check` probes the credentials). None of
 * them may mail about the publication queue.
 */
export const MAINTENANCE_JOBS: ReadonlySet<string> = new Set([
  "access-report",
  "compute-advance",
  "compute-cancel",
  "compute-reaper",
  "compute-retention",
  "compute-runner-queue",
  "compute-tenant-live",
  "compute-tenant-week",
  "compute-uploads",
  "github-removals-owed",
  "heartbeat-check",
  "moved-datasets-look",
  "oidc-logout",
]);

/**
 * Daily-cron jobs INTENTIONALLY driven from OUTSIDE the `if (prodOnlyJobs)`
 * block in `scheduled()` in `index.ts`, i.e. also on the dev/staging worker's tick, not just
 * production's (PR #1201 review, item 6). This exists so that decision is a
 * greppable, named declaration -- not only inferable from where a call site
 * happens to sit in the file -- mirroring AGENTS.md's "a new daily job is
 * production-only BY DEFAULT" default: a name only belongs in this list
 * after confirming it cannot email a real user, dispatch GitHub work
 * against the shared `nemarDatasets` org, or mutate a real DOI or the PROD
 * bucket -- `publishZarrCatalog` (services/zarr-catalog.ts) qualifies
 * because it only ever reads/writes the CALLING env's own D1 and S3 bucket.
 * `runZarrFidelitySweep` (services/zarr-fidelity-sweep.ts, issue #1068,
 * epic #1181 phase 8) qualifies for the same reason PLUS one more: its
 * dataset-repo reads go through the public, credential-free
 * `raw.githubusercontent.com` content host, never the GitHub API/App/PAT --
 * see that module's doc comment for why that is a materially different,
 * dev-safe exposure from `signal-defaults-sweep.ts`'s GitHub-API-based
 * `getBidsTreeStats` (which IS prod-only, in the guarded block of `scheduled()` in `index.ts`).
 * `fetchAndSyncDataPapers` (services/data-papers-sync.ts, ADR 0077) qualifies
 * because it only GETs a public manifest from the citations dashboard and
 * UPDATEs the CALLING env's own D1: no email, no GitHub, no DOI, no bucket.
 * (`fetchAndSyncCitationCounts`, which it mirrors, is also driven outside the
 * guarded block but was never named here; it is not in this list.)
 * `purgeExpiredTickets` (services/ticket-retention.ts, epic #1893 phase 6a) qualifies because it
 * only reads and writes the CALLING env's own D1 mail tables: no email, no GitHub, no DOI, no
 * bucket (it never touches R2), and it deletes nothing without a valid MAIL_RETENTION_DAYS.
 * `backend/test/cron-sweep-wiring.test.ts` pins that every name here is
 * both actually called and called outside the guarded block.
 */
export const DEV_CRON_ALLOWLIST = [
  "publishZarrCatalog",
  "runZarrFidelitySweep",
  "fetchAndSyncDataPapers",
  "purgeExpiredTickets",
] as const;
