-- A minimums verdict belongs to the commit whose files were read.
ALTER TABLE publication_requests ADD COLUMN min_requirements_head TEXT;
