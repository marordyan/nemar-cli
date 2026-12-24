-- The server acknowledges a mirror's unchecked FIF recordings only by their attested annex keys.
ALTER TABLE import_jobs ADD COLUMN scrub_unchecked_keys INTEGER;
ALTER TABLE import_jobs ADD COLUMN scrub_unchecked_digest TEXT;
