-- The promotion of a dataset from prepublish/<id>/ to <id>/ (ADR 0194, #3322), one row a dataset.
-- `datasets.storage_location` says THAT one is running; this says what it needs to go on and what is
-- left to do afterwards.
--
-- `run_id` ties a continuation to the promotion it was issued for. `stopped_*` is what the last attempt
-- stopped at, NULL while nothing is wrong; the object's key is kept here and nowhere a public log reads.
-- `multipart` is the one unfinished multipart copy (its upload id and the parts done), because the
-- Worker may not list the parts of an upload.
-- `finished_at` starts the 14 days after which the staged copy may be deleted. `late_checked_at` is when
-- the source was looked at once more, after every upload session from before had ended, and
-- `late_cursor` how far that look got. It stays NULL while `late_kept` is set: the look found staged files
-- written after the promotion had begun whose public ones have other bytes, or older ones that have no public
-- one, or files under a name NEMAR stores nothing under. It replaces and copies none of them, and
-- the staged copy must not be deleted before a person has settled each. `late_kept` names them, and says
-- whether the administrators were told. `late_tried_at` is the last look, so that each gets its turn.
--
-- `source_deleted_at` is when a listing of the staged copy came back empty (`staged-cleanup.ts`, #3323).
-- `cleanup_tried_at` is that job's last turn at it, `cleanup_progress` how far an unfinished pass got, and
-- `cleanup_kept` the staged files it left because no public one answers for them, as `late_kept` names its
-- own. `cleanup_counted` is what the last whole pass with the owner's switch off would have deleted.
CREATE TABLE dataset_promotions (
  dataset_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  stopped_at TEXT,
  stopped_phase TEXT,
  stopped_key TEXT,
  stopped_reason TEXT,
  multipart TEXT,
  late_cursor TEXT,
  late_checked_at TEXT,
  late_kept TEXT,
  late_tried_at TEXT,
  source_deleted_at TEXT,
  cleanup_tried_at TEXT,
  cleanup_progress TEXT,
  cleanup_kept TEXT,
  cleanup_counted TEXT
);

CREATE INDEX idx_dataset_promotions_late ON dataset_promotions(finished_at)
  WHERE late_checked_at IS NULL;
CREATE INDEX idx_dataset_promotions_cleanup ON dataset_promotions(finished_at)
  WHERE source_deleted_at IS NULL;
