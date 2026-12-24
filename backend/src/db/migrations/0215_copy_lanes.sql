-- Copying in lanes, on a queue (ADR 0195, #3343). `services/copy-lanes-record.ts` has every statement about
-- these two tables.
--
-- One row of `copy_runs` for the dataset whose files are being worked through now, and one of `copy_lanes` for
-- each lane of it: a range of keys of one folder, `after_key` not included and `until_key` included, NULL for an
-- open end. The lanes of a folder cover every key there can be.
--
-- `kind` is what the run is for: `promotion` for a publication, `move` for the move of a private dataset to
-- `prepublish/`, whose `run_id` is the one of its record in `dataset_migrations`. `stage` is what is done to
-- each file: `check` (the look before the dataset's row changes, for the publication request `request_id`),
-- `copy`, or `lock`; a move has only `copy`. `pass` goes up by one conditional update when every lane is done and something was copied.
-- `sent_at` is when the unfinished lanes were last put on the queue, NULL while those of a new pass were not.
-- `done_at` is the end of the run. `stopped_*` is what a person has to know of, `stopped_told` whether an
-- approval has said so. A key is named here and nowhere a public log reads.
-- `stops` counts the stops in a row between which nothing was done, so that an approval which only asks again
-- comes to an end. `called_off_at` is when somebody asked for a move to be taken back: no lane is taken after it,
-- and the row stays until the last one at work has ended.
--
-- The rows go when the run's result was used, or with the dataset. A message on the queue names its run, so one
-- of an older run finds nothing.
CREATE TABLE copy_runs (
  dataset_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  stage TEXT NOT NULL,
  request_id INTEGER,
  pass INTEGER NOT NULL DEFAULT 1,
  started_at TEXT NOT NULL,
  pass_started_at TEXT NOT NULL,
  sent_at TEXT,
  done_at TEXT,
  stopped_at TEXT,
  stopped_phase TEXT,
  stopped_key TEXT,
  stopped_reason TEXT,
  stopped_retry INTEGER,
  stopped_needs TEXT,
  stopped_told INTEGER NOT NULL DEFAULT 0,
  stops INTEGER NOT NULL DEFAULT 0,
  called_off_at TEXT
);

-- Lane 0 is the listing that makes the others: its `cursor` is how far that got, and its counts are the run's
-- totals once it is done. Of any other lane `cursor` is the last key that is done, `objects` and `bytes` what
-- the first pass has settled, `changed` what this pass copied or found changed under it.
-- `multipart` is its one unfinished multipart copy, because the Worker may not list the parts of an upload.
-- Only the call that holds `lease` writes the row, and it renews `lease_until` while it works; a lease that ran
-- out is a call that was cut off. `tries` counts the turns in a row that failed or were cut off, `retries` the
-- requests of this pass that S3 had to be asked again.
CREATE TABLE copy_lanes (
  run_id TEXT NOT NULL,
  lane INTEGER NOT NULL,
  dataset_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  pass INTEGER NOT NULL DEFAULT 1,
  folder TEXT NOT NULL,
  after_key TEXT,
  until_key TEXT,
  cursor TEXT,
  objects INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  changed INTEGER NOT NULL DEFAULT 0,
  retries INTEGER NOT NULL DEFAULT 0,
  tries INTEGER NOT NULL DEFAULT 0,
  multipart TEXT,
  lease TEXT,
  lease_until TEXT,
  moved_at TEXT,
  done_at TEXT,
  PRIMARY KEY (run_id, lane)
);

CREATE INDEX idx_copy_lanes_dataset ON copy_lanes(dataset_id);

-- How long the copying of a promotion took, from its first listing to the end of its last pass. `finished_at`
-- does not say that: the approval that ends a promotion may come long after.
ALTER TABLE dataset_promotions ADD COLUMN copy_seconds INTEGER;
