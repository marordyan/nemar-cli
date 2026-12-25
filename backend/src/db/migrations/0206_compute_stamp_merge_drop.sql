-- Drop the retired tables in the release after the stamp merge (#3038, decision 3 of
-- "A pipeline run is one stamp row, and compute_jobs is frozen"). Apply only after the owner's
-- production row-parity read confirms that the stamp holds the copied values. Orphan rows go with
-- their tables.
-- Drop the stamp-side triggers first so later stamp writes and deletions never reference a missing
-- table. The old tables' own triggers would go with their tables; they are dropped explicitly
-- so the file names every object 0197 created.

DROP TRIGGER compute_stamp_merge_run_au_stamp;
DROP TRIGGER compute_stamp_merge_quality_au_stamp;
DROP TRIGGER compute_stamp_merge_skip_au_stamp;
DROP TRIGGER compute_stamp_merge_stamp_ad;
DROP TRIGGER compute_stamp_merge_run_ai;
DROP TRIGGER compute_stamp_merge_run_au;
DROP TRIGGER compute_stamp_merge_quality_ai;
DROP TRIGGER compute_stamp_merge_skip_ai;
DROP TRIGGER compute_stamp_merge_skip_au;
DROP TRIGGER compute_stamp_merge_skip_ad;

DROP TABLE compute_pipeline_progress_runs;
DROP TABLE compute_quality_documents;
DROP TABLE compute_derivative_skips;
