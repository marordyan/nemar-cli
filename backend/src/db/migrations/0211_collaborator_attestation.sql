-- Record the attestation that accompanied an owner's collaborator grant.
-- Older grants keep NULL in both columns because no attestation was collected.
-- This migration leaves existing permissions in place.
ALTER TABLE dataset_collaborators ADD COLUMN attested_at TEXT;
ALTER TABLE dataset_collaborators ADD COLUMN attestation_version TEXT;
