# ADR 0177: A pipeline run is one stamp row, and `compute_jobs` is frozen

**Status:** accepted
**Date:** 2026-12-10
**Accepted:** 2026-12-10
**Owner:** Seyed Yahya Shirazi

Plan derivative-store-direct, card SCHEMA; nemar-cli #3038, Part 1.
Refines, by pointer, migrations 0143, 0156, 0157, 0160 and 0169 (where a run's row, its skip and its summary live) and ADR 0118 decision 2 (one job record for every source and executor).

## Context

The schema review of 2026-12-10 found the compute schema heavy against a deliberately lean dataset, user and sign-in schema: the migrations define 19 tables named `compute_*`.
Three of them hold at most one row per pipeline stamp, keyed by its id, and copy the stamp's `job_id`, `dataset_id` or `recipe`, with no disagreement on any copied column in production: `compute_pipeline_progress_runs` (a run's live state, reconciliation, declared order and link), `compute_quality_documents` (a run's dataset quality summary) and `compute_derivative_skips` (a stamp the derivative store decided without a derivative).
The skips also leaked: a dataset's deletion deleted its stamps but never their skip rows.
`compute_jobs` holds 83 of the 100 columns Cloudflare D1 allows a table, and no test guarded it.

## Decision

1. **A pipeline run is one row of `compute_pipeline_stamps`.**
   Migration 0197 adds fourteen columns to the stamp, under these names: the run's `checkpoint`, `write_id`, `reported_at`, `reports`, `reconciled_at`, `outcome`, `disagreement`, `declared` and `link`; the quality summary's `quality_record_sha256` and `quality_entry` (the stamp's last column); and the skip's `derivative_skip` (its word), `derivative_skip_at` and `derivative_held_by`.
   Each keeps the CHECK of the column it replaces.
   The copied `job_id`, `dataset_id` and `recipe` are not carried, and neither is the run row's `recipe_version`: it was written at reconciliation from the stamp's, whose version is rewritten only while the stamp is dispatched, so a run's recipe version is its stamp's.
   `reports` and `disagreement` are NULL exactly when the stamp has no run; a stamp with no row in a table keeps NULL in its columns, a hold stamp included.
   The migration fills the columns from the three tables, one `UPDATE ... FROM` each, matched on the stamp id.
2. **Every reader and writer uses the stamp, under the same guards.**
   A report is one guarded `UPDATE` of the stamp (dispatched, names the job, job in an accepted state, not reconciled, the 50-second floor), with a fresh `write_id` that every later statement of its batch writes under; the reconcile gate writes only while `reconciled_at` is NULL; a summary is written once; a skip is set once (`derivative_skip IS NULL`), and a restore repoints `derivative_held_by`.
   No statement of a run writes `updated_at`, which orders the open-stamp and reconcile queues.
   A gate is read as won on any change, because D1 counts the rows a trigger writes (decision 4).
   Deleting a dataset's stamps deletes their runs, summaries and skips, which closes the leak.
3. **The three tables stay one release.**
   They are kept, so a Worker rolled back still finds them, and card SCHEMA2 drops them in the following release, after it drops the triggers of decision 4 that live on `compute_pipeline_stamps` (named `compute_stamp_merge_*`; a table's own triggers go with it).
4. **During the deploy window the old tables and the stamp are kept equal by triggers, both ways.**
   The migration is applied before the new Worker is deployed, and the old and new Worker then run side by side while runners report every minute.
   A row the old Worker writes into a table reaches the stamp in the same statement, and a value the new Worker writes on the stamp reaches the old table, so both Workers read one state and each one's guards hold against the other's writes.
   Each trigger writes only where a value differs, and none writes `updated_at`.
   The old Worker's code reads a gate as won only on exactly one change, so while it runs beside these triggers it misreads an accepted report as `too_soon` (the report is stored; a job on the supercomputer is told to retry later) and undercounts its reconciliations; nothing it stores is lost or wrong.
5. **`compute_jobs` is frozen at 83 columns.**
   `backend/test/compute-jobs-column-budget.test.ts` fails when the table gains a column.
   A new executor- or run-specific fact goes on a 1:1 side table keyed by `job_id`, or, for one of NEMAR's pipeline runs, on `compute_pipeline_stamps`.

## Consequences

The pipeline run is one row of about 34 columns, and the 19 `compute_*` tables become 16 once SCHEMA2 drops the three.
Readers join one table fewer, and no skip outlives its dataset.
Until SCHEMA2, a write to a run, a summary or a skip writes two rows.
SCHEMA2 must drop the stamp's `compute_stamp_merge_*` triggers before or with the tables: a trigger that names a dropped table fails its statement, so every later write of those columns would fail, and so would every stamp deletion, and with it every dataset deletion, because `compute_stamp_merge_stamp_ad` fires on each stamp deletion.
Raising the `compute_jobs` pin is a reviewed act: the change edits the budget test and says why in an ADR.

## Alternatives considered

- **Keep the three tables:** three joins and three deletes for one run, copied columns that can drift, and the skip leak.
- **Drop the tables in the same release:** a Worker rolled back would find no table and fail every report.
- **One-way triggers (old table to stamp) or a read fallback:** the old Worker would read stale old rows the new Worker no longer writes, and its upsert of a stale run row would overwrite a reconciled stamp; both ways keeps one state.
- **Dual writes in the new Worker's code:** the same effect as the triggers, spread over every writer, and code SCHEMA2 would have to remove again.
- **A ceiling instead of an exact pin on `compute_jobs`:** a ceiling lets the table creep to it unnoticed; the exact pin makes every column a decision.

## Receipts

- nemar-cli #3038 (the schema review's findings and Part 1).
- Migration `backend/src/db/migrations/0197_compute_pipeline_stamps_merge.sql` and `backend/test/compute-stamp-merge-migration.test.ts` (the backfill, the CHECKs and the deploy window on bun:sqlite and Miniflare's D1).
- Migration `backend/src/db/migrations/0206_compute_stamp_merge_drop.sql` (the drop of decision 3 in 0.10.77, to follow the owner's production row-parity read).
- `backend/test/datasets-column-budget.test.ts` (ADR 0034), the pattern of the budget test.
