-- Clear the reversible address hashes in session rows and device sign-in audits.
--
-- WHAT WAS WRONG. The old Worker stored plain SHA-256 of the address. A reader
-- could recover an IPv4 address by hashing all 2^32 possible addresses. The
-- original address was never stored alongside the hash, so rekeying would
-- first require recovering it. Clear the old hashes instead.
--
-- WHY THE CLEAR IS SAFE AND EXACT. No authentication or other lookup reads
-- these hashes. Every value written before this migration is unkeyed. A NULL
-- session hash and an audit hash key with JSON null are already valid shapes.
-- Other audit actions, malformed details, and other fields stay intact.
--
-- DEPLOY ORDER. deploy-backend.yml applies migrations before deploying the
-- Worker. The old Worker can still write unkeyed hashes until its isolates
-- retire, briefly after deployment ends. Those rows survive this migration.
-- The owner runs these statements a few minutes after deployment ends, using
-- the time they run them as the cutoff in UTC (SQLite YYYY-MM-DD HH:MM:SS):
--
-- UPDATE web_sessions SET ip_hash = NULL WHERE created_at <= '<time these statements are run, UTC>' AND ip_hash IS NOT NULL;
-- UPDATE audit_log SET details = json_set(details, '$.ip_hash', json('null')) WHERE action = 'device_auth_started' AND json_valid(details) AND json_type(details, '$.ip_hash') IS NOT NULL AND json_type(details, '$.ip_hash') != 'null' AND timestamp <= '<time these statements are run, UTC>';

UPDATE web_sessions SET ip_hash = NULL WHERE ip_hash IS NOT NULL;

UPDATE audit_log
   SET details = json_set(details, '$.ip_hash', json('null'))
 WHERE action = 'device_auth_started'
   AND json_valid(details)
   AND json_type(details, '$.ip_hash') IS NOT NULL
   AND json_type(details, '$.ip_hash') != 'null';
