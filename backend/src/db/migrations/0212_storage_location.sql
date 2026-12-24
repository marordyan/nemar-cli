-- Where a dataset's data is in the bucket (ADR 0194): `public` is <id>/, `prepublish` is
-- prepublish/<id>/. Three more say that a copy between the two has not finished: `promoting` from the
-- second to the first, for a publication; `migrating` from the first to the second, for a private
-- dataset from before this migration; `returning` back again, when that move is taken back.
-- shared/storage-location.ts turns the id and this value into a key; nothing else does.
--
-- This says where the bytes ARE and is not visibility. Every existing row is at <id>/, so a private
-- dataset from before this migration is private with location 'public', and stays so until it is
-- moved. No code may derive one column from the other.
ALTER TABLE datasets ADD COLUMN storage_location TEXT NOT NULL DEFAULT 'public'
  CHECK (storage_location IN ('public', 'prepublish', 'promoting', 'migrating', 'returning'));
