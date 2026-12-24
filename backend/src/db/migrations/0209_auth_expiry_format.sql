-- Normalize auth_codes and orcid_link_intents expiries to SQLite UTC text.
--
-- WHAT WAS WRONG. The writers stored JavaScript toISOString() values.
-- SQLite compares expires_at with datetime('now') as TEXT, so on the same
-- date the ISO 'T' sorts after the SQL space regardless of the time of day.
-- See the ADR "CLI sign-in is the device authorization grant" and
-- 0084_web_session_expiry_format.sql.
--
-- WHY THE REWRITE IS SAFE. toISOString() writes UTC with a trailing Z.
-- Keeping the first 19 characters and replacing 'T' drops at most 999 ms
-- from the expiry. The case-sensitive GLOB agrees with replace() and leaves
-- offset timestamps and already normalized rows alone, making reruns a no-op.
--
-- PATTERN LENGTH. D1 refuses a LIKE or GLOB pattern longer than 50 bytes
-- ("LIKE or GLOB pattern too complex", SQLITE_ERROR 7500), although local
-- SQLite accepts it; see 0077_identity_uniqueness.sql. The first release of
-- this file spelled every digit as [0-9] (77 bytes) and failed the 0.10.79
-- production deploy before anything was applied. The year stays [0-9]; the
-- other positions are ?, which still requires the 'T' and the trailing 'Z'.
--
-- DEPLOY WINDOW. deploy-backend.yml applies migrations before deploying the
-- Worker. The old Worker can still write ISO expiries during those minutes.
-- Those short-lived codes and intents expire on their own (late, as today),
-- so they need no follow-up rewrite.
UPDATE auth_codes
   SET expires_at = replace(substr(expires_at, 1, 19), 'T', ' ')
 WHERE expires_at GLOB '[0-9][0-9][0-9][0-9]-??-??T??:??:??*Z';

UPDATE orcid_link_intents
   SET expires_at = replace(substr(expires_at, 1, 19), 'T', ' ')
 WHERE expires_at GLOB '[0-9][0-9][0-9][0-9]-??-??T??:??:??*Z';
