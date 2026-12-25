CREATE TABLE pr_check_redispatches (
  dataset_id TEXT NOT NULL,
  head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
  check_name TEXT NOT NULL CHECK (check_name IN ('Run BIDS Validation', 'version-check')),
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  last_at TEXT,
  last_reason TEXT CHECK (last_reason IS NULL OR last_reason IN ('absent', 'cancelled', 'timed_out', 'stale', 'stuck')),
  capped_at TEXT,
  seen_check_id INTEGER,
  seen_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (dataset_id, head_sha, check_name)
);
