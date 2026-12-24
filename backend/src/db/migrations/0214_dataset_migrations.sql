-- The move of a private dataset from <id>/ to prepublish/<id>/ (ADR 0194, #3323), one row a dataset.
-- `datasets.storage_location` says THAT a copy is running; this says how far the whole move got.
--
-- THE BUCKET POLICY'S ENTRY FOR <id>/ MAY GO ONLY WHEN `entry_dropped_at` IS ABOUT TO BE SET. While a row
-- here has neither that nor `rolled_back_at`, private files can still be at <id>/, although the dataset's
-- own row already says `prepublish`. `services/public-root-entry.ts` is the one place that says so in SQL.
--
-- In the order they are set:
--   started_at        the row went to `migrating`: no upload, no publication, no job may write any more.
--   migrated_at       everything is copied and compared, and the row went to `prepublish`. A dataset's clock
--                     (phase 6) reads this.
--   clearing_at       the first old file was about to be deleted.
--   emptied_at        a listing of <id>/ was answered and names nothing. Cleared when something arrives.
--   entry_dropped_at  the policy was read back without the entry. Cleared, with emptied_at, when something
--                     arrives at <id>/ after all: the entry is put back and the move goes on from there.
-- And when it is taken back:
--   rollback_at       asked for, after the row had gone to `prepublish`: the entry is written and read back first.
--   returning_at      the row went to `returning`: nothing may write any more, as in `migrating`.
--   rolled_back_at    the row says `public` again. The move is over; another one begins a new record.
--
-- `publication_intended` is how the depositor said that the dataset will be published, for one without an open
-- publication request. `progress` is how far an unfinished pass got, `multipart` the one unfinished multipart
-- copy, `stopped_*` what the last call stopped at (a key is named here and in the administrator's answer only).
-- `lease` keeps two calls from working on one dataset at a time; the call that holds it renews it while it works.
-- `branch_looked_at` is when the daily look last read the dataset's git-annex branch.
CREATE TABLE dataset_migrations (
  dataset_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  started_by INTEGER,
  publication_intended TEXT,
  migrated_at TEXT,
  clearing_at TEXT,
  emptied_at TEXT,
  entry_dropped_at TEXT,
  rollback_at TEXT,
  returning_at TEXT,
  rolled_back_at TEXT,
  progress TEXT,
  multipart TEXT,
  stopped_at TEXT,
  stopped_step TEXT,
  stopped_key TEXT,
  stopped_reason TEXT,
  lease TEXT,
  lease_until TEXT,
  branch_looked_at TEXT
);

CREATE INDEX idx_dataset_migrations_open ON dataset_migrations(dataset_id)
  WHERE entry_dropped_at IS NULL AND rolled_back_at IS NULL;

-- Which bytes of `<id>/` have been under `prepublish/<id>/`: one row for a file, by its name under the root and its
-- ETag at `<id>/`, written after the two were compared. A dataset writes a file of any folder but
-- `objects/` anew under one name, so an old one may differ from its counterpart, and a date does not show which was meant:
-- S3 dates a multipart object from the beginning of its upload. An old file that differs may be deleted, or written
-- over when the move is taken back, only when it is named here. A `run_id` belongs to one move. Emptied when `<id>/`
-- was found empty and when the move was taken back: no file there is an old one then.
CREATE TABLE dataset_migration_copies (
  run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  etag TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  PRIMARY KEY (run_id, name, etag)
) WITHOUT ROWID;

-- A publication without an approval that is under way: an administrator's direct publish, or a withdrawn dataset
-- put back. An approval is seen in `publication_requests`; these change GitHub and the bucket policy before any
-- row says so. The beginning of a move asks for a row here that is not over, in the statement that changes the
-- dataset's row, and a row here is written only while no move is under way: of the two, one is first. A row is
-- deleted when its publication ends, and counts no longer after `until`, for one that was cut off.
CREATE TABLE direct_publications (
  claim TEXT PRIMARY KEY NOT NULL,
  dataset_id TEXT NOT NULL,
  until TEXT NOT NULL
);

CREATE INDEX idx_direct_publications_dataset ON direct_publications(dataset_id);

-- The datasets the owner keeps at <id>/ behind their own policy entry (ADR 0194, decision 6), such as a very
-- large deposit that is not worth copying twice. A move of one is refused. The list is filled by hand and read
-- from here, because this repository is public and must not name a private dataset.
CREATE TABLE storage_exceptions (
  dataset_id TEXT PRIMARY KEY NOT NULL,
  reason TEXT NOT NULL,
  added_at TEXT NOT NULL DEFAULT (datetime('now'))
);
