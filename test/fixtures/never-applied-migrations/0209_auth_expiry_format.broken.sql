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
-- DEPLOY WINDOW. deploy-backend.yml applies migrations before deploying the
-- Worker. The old Worker can still write ISO expiries during those minutes.
-- Those short-lived codes and intents expire on their own (late, as today),
-- so they need no follow-up rewrite.
UPDATE auth_codes
   SET expires_at = replace(substr(expires_at, 1, 19), 'T', ' ')
 WHERE expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z';

UPDATE orcid_link_intents
   SET expires_at = replace(substr(expires_at, 1, 19), 'T', ' ')
 WHERE expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z';
