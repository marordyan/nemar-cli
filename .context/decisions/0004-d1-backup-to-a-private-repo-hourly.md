# ADR 0004: Back up production D1 hourly to a private git repo, in plaintext

**Status:** accepted
**Date:** 2026-06-18
**Amended:** 2026-12-03 (see the amendment at the end; the text above it is kept as written, and where the two differ the amendment governs)
**Owner:** Seyed Yahya Shirazi

## Context

D1 (`nemar-db`) is the only stateful Cloudflare resource that cannot be rebuilt from something else: Vectorize is derived and rebuildable via reindex, Analytics Engine is telemetry. It holds user accounts and the dataset catalog, and Cloudflare offers no point-in-time recovery we control.

## Decision

Back up production D1 hourly to the **private** repo `nemarOrg/nemar-db-backup` via GitHub Actions cron. Store plaintext `.sql` and rely on git history for point-in-time recovery, committing only when content changed. Ship a run-local harness that loads a real snapshot into a local miniflare D1. Production only; dev is disposable.

## Consequences

- Git delta-compresses hourly snapshots well, and `git log` is the recovery timeline — no bespoke retention system.
- Dumps contain real user emails and argon2 password hashes, so the backup repo **must** stay private. `nemar-cli` itself is public, which is precisely why the backup cannot live here.
- No encryption at rest beyond repo privacy. Accepted knowingly: an encryption layer would add key management to a disaster-recovery path where simplicity is the point.
- The fts5 table from ADR 0003 breaks whole-database export, so the job exports per-table and recreates the index on restore. Do not expect a plain export to work.
- Restores are guarded (`scripts/restore-remote.sh`): sha256 + row-count verification, and it refuses production without `--force-prod`.

## Alternatives considered

- **Encrypted dumps:** better at rest, but adds key custody to the one path that must work under pressure, and repo privacy already bounds access. Rejected for now.
- **Back up dev too:** dev is reconstructible fixtures by policy (ADR 0009). Rejected as noise.

## Receipts

- `https://docs.nemar.org/admin/disaster-recovery/d1-backup-research/` — decisions locked with user 2026-06-18
- #655, epic #794; `nemarOrg/nemar-db-backup`

## Amendment of 2026-12-03: Time Travel is the recovery timeline, and one export a day is the offline copy

Owner decision of 2026-12-03, epic #2757, issues #1508 and #1734.
The original text above is kept as written; where it and this amendment differ, the amendment governs.
This is an amendment and not a superseding ADR because the owner asked for one on 2026-12-03 (epic #2757):
the ADR's core, a private plaintext copy in git, stands, and what changes is the schedule and which layer is the recovery timeline.

### Why

Each backup run is a burst of exports from the serving database.
It runs `wrangler d1 export --table` for about 80 tables, one at a time, about 4 to 5 seconds apart, for 6 to 8 minutes, every 6 hours since 2026-11-30 (hourly before that; `nemarOrg/nemar-db-backup` PR #5).
Bursts of HTTP 500 coincided with backup runs:
on 2026-12-03 from 06:18 to 06:24 UTC on `GET /datasets` (#2698),
and on 2026-11-27 at about 12:11 to 12:16, 13:11 and 14:08 to 14:12 UTC on the admin publish routes (#2475, reported in PST).
An export can hold off other queries to the database while it runs (#1508), which would explain them.
That is a coincidence in time, not a confirmed cause:
the confirmation, reading the production error records for those windows (the `d1-*` reason the D1 guard now writes) and the Workers Logs, is still open, an owner step.
A third burst is unexplained:
on 2026-12-03 at about 08:34 UTC, `data.nemar.org/<id>/metadata.json` answered 500 for 16 datasets and for 9 of 12 probes a minute later (#2698, its 08:34 UTC comment),
and no backup run is known to have overlapped it.
The export was also fragile on its own terms:
47 runs failed in a row from 2026-11-27 22:06 to 2026-11-29 20:07 UTC,
and the 2026-12-03 18:10 UTC run failed on a single table with `createMultipartUpload: We encountered an internal error. Please try again. (10001)`, which one retry of that table would have ridden out.
The original Context also no longer holds: D1 now offers point-in-time recovery, Time Travel.

### Decision

**1. D1 Time Travel is the recovery timeline.**
Time Travel restores a D1 database to any minute of the last 30 days on the Workers Paid plan (7 on Workers Free),
with `wrangler d1 time-travel restore <db> --timestamp=<Unix seconds or RFC 3339>` or `--bookmark=<bookmark>`;
`wrangler d1 time-travel info <db>` prints the current bookmark, and a restore prints the bookmark that undoes it.
It overwrites the database in place and cancels queries in flight; it cannot restore into another database
(Cloudflare, [Time Travel and backups](https://developers.cloudflare.com/d1/reference/time-travel/), read 2026-12-03).
It needs nothing from us to run: no job, no load on the serving database.
Verified on nemar-db on 2026-12-03: `time-travel info` returned a current bookmark ([read R5](https://github.com/nemarOrg/nemar-cli/issues/2757#issuecomment-7396565975)).

**2. One export a day to `nemarOrg/nemar-db-backup` is the offline copy.**
The daily schedule, the retries (3), the bookmarks (4) and the MeSH skip (5) applied from the merge of `nemarOrg/nemar-db-backup` PR #6 (2026-12-04T04:57Z);
before it, production exported every 6 hours with none of them.
The workflow runs once a day at 04:40 UTC (cron `40 4 * * *`, off the top of the hour).
The hour is provisional: it is a default until the database load by hour has been read, and may move to a quieter hour.
04:40 UTC sits between two of the Worker's 30-minute ticks, but not far from the second:
a late GitHub Actions start, a 6 to 8 minute run and the per-call retries can carry the export into the 05:00 UTC tick,
whose handlers get a 10-second retry budget against it.
The measured hour is chosen with both ticks and the 03:00 UTC daily cron in mind.
The export can also overlap the 05:20 UTC MeSH mirror sync (ADR 0155): the D1 guard never retries the sync's chunk writes, so an export that overruns fails that day's load step, and the next day's sync recovers it.
Everything else in the Decision above stands: plaintext SQL in a private repository, committed only when the content changed, kept indefinitely, with the self-verifying restore and the run-local harness.
The existing git history, every hourly and 6-hourly snapshot in it, is kept.
It is the copy for a point older than 30 days, and for a failure that takes Cloudflare's own history with it.

**3. Each export call retries.**
Every `wrangler` call the backup makes (each table export, each row count, the schema query) is attempted up to 4 times, waiting 5, 15 and 45 seconds between attempts, and logs one `WARN` line per failed attempt with the first line of the error.
A run fails only when one call fails all 4, and then publishes nothing, so the previous good snapshot stays in place.
A table whose exported rows disagree with its `COUNT(*)` (a write landed between the two) is counted and exported again, up to 3 passes in all, before the run fails.
A failed run, or one cancelled by the 60-minute job timeout, still opens or comments on the repository's `backup-failure` issue.

**4. Each dump names its export window on the Time Travel timeline.**
The run reads the current Time Travel bookmark right before the first table export and right after the last, and writes them to `manifest.json` as `time_travel_bookmark_start` and `time_travel_bookmark_end`, with the times they were read as `time_travel_start_at` and `time_travel_end_at`.
A failed lookup records `null` for that end (unknown, never an empty string), shows a warning in the run summary, and the backup still runs: the bookmarks are a cross-reference, not the backup.
A restore to either bookmark does not reproduce the dump exactly:
the dump spans the window, table by table, and bookmarks advance even without writes (Cloudflare's maintenance moves them).
The bookmarks say where on the timeline to look; the dump is the copy.

**5. Derived tables are kept as schema and skipped as rows.**
The MeSH mirror (migration `0180_mesh_mirror.sql`: the `mesh_*` tables and the trigram fts5 table `mesh_label_fts`) is derived from NLM's yearly descriptor file.
It is rebuilt from NLM by the MeSH mirror's sync (`nemar admin mesh sync`, and in production its daily cron at 05:20 UTC, which has landed; ADR 0155) after a restore; until then the Worker reads the mirror as empty.
So the export captures the schema of every `mesh_*` table, `mesh_label_fts` included, and skips their rows and the fts5 shadow tables, and `manifest.json` names the skipped tables in `skipped_derived_tables`.
This shortens nothing that cannot be rebuilt (the sync state, including a refused-file fingerprint, is recomputed by the next check);
it keeps the virtual table out of `wrangler d1 export --table`, which refuses one, and keeps roughly 35 to 70 MB of rows out of `data.sql` (43.5 MB on 2026-12-03, against GitHub's 100 MB file limit).

### What can be recovered, before and after

| What is recovered | Before (to 2026-12-03) | After |
|---|---|---|
| Last 30 days, the whole database, in place (Time Travel) | a snapshot every 6 hours (hourly before 2026-11-30) | any minute |
| Last 30 days, a copy beside production, or one table or row without rolling everything back | the last dump, at most 6 hours old (1 hour before 2026-11-30) | the last daily dump, at most 1 day old |
| Older than 30 days | a snapshot every 6 hours (hourly before 2026-11-30), back to the first backup | one snapshot a day, plus every hourly and 6-hourly snapshot already in the history, back to the first backup |
| Kept for | indefinitely | indefinitely (Time Travel: 30 days, rolling) |

Two things get coarser and one gets finer.
A whole-database rollback in the last 30 days goes from 6 hours to a minute.
A copy beside production, which is what recovering one table or row without rolling everything back needs, goes from at most 6 hours old to at most a day old, because Time Travel restores only in place and only the whole database.
Beyond 30 days a day replaces 6 hours as the finest point for snapshots taken from now on.
The depth is unchanged: nothing already in the history is removed, and the first backup is still the oldest point.

### Retention and the retired password hashes (#1734)

**Pending the owner's answer ([Q1](https://github.com/nemarOrg/nemar-cli/issues/2757#issuecomment-7396565975); also on #1734).**
Recommended:
scrub the retired password hashes from the backup history once, in an owner-run procedure that ends by verifying that no dump in the history holds a non-null `password_hash`;
and keep every daily snapshot indefinitely, so retention does not shorten what can be recovered.
Restoring an old snapshot would then yield users with no password, which is the state the live database has been in since the hashes were retired.
The account-deletion gap is stated here, not closed:
a deleted account leaves the live database, and leaves Time Travel after 30 days, but stays in every earlier dump in the git history.
The scrub procedure is not part of this amendment.

### Consequences of the amendment

- The serving database sees one export burst a day instead of four, at an hour chosen for low load.
- **A side-by-side copy gets coarser: at most a day old instead of at most 6 hours.**
  When a fresher copy is needed in the last 30 days (one table or row to recover from a known minute), the emergency procedure is:
  put the API in maintenance mode `full` (`MAINTENANCE_MODE`, a deploy; `backend/src/middleware/maintenance.ts`), so requests that would write are refused;
  note the current bookmark (`wrangler d1 time-travel info nemar-db`);
  restore in place to the wanted minute (`wrangler d1 time-travel restore nemar-db --timestamp=...`);
  export to a scratch directory, from a checkout of `nemarOrg/nemar-db-backup`, so the repository's current snapshot is not overwritten (`OUT_ROOT=$(mktemp -d) scripts/backup.sh nemar-db`);
  the result is a point-in-time copy for the recovery at hand and is never committed to the backup repository;
  restore back to the noted bookmark;
  and lift maintenance mode.
  Its cost is an outage of minutes, two deploys and two in-place restores, each of which cancels queries in flight;
  the mode covers HTTP requests and, since 2026-12-26 (#3310), every scheduled job outside `MAINTENANCE_JOBS`; the listed ones still write, so a scheduled write in that window would be undone by the restore back.
  Whether to accept this trade, or to export more often, is owner question [Q2](https://github.com/nemarOrg/nemar-cli/issues/2757#issuecomment-7396565975), pending.
- A point-in-time restore in the last 30 days is one `wrangler` command on `nemar-db` itself; restoring a dump stays the path for anything older, and for a copy beside production (`scripts/restore-remote.sh`, which now prints the Time Travel alternative).
- A Time Travel restore is in place and cancels queries in flight, so it is an outage-time action, not an inspection tool; inspecting an old state still means loading a dump into a scratch database or a local SQLite file.
- The Consequences bullet "`git log` is the recovery timeline" above is superseded by Decision 1 of this amendment; the rest stand.

### Alternatives considered

- **Keep exporting every 6 hours, with retries:** fixes the fragility, not the load on the serving database. Rejected.
- **Build the dump from ordinary batched `SELECT` reads instead of the export API (#1508):** avoids the export, but rebuilds what the export already does and still reads every row of every table. Not needed once one export a day is the only one.
- **Time Travel only, no export:** 30 days and in-place only, held by the same provider as the database. Rejected: the offline copy is the point of this ADR.

### Receipts

- Cloudflare, [D1 Time Travel and backups](https://developers.cloudflare.com/d1/reference/time-travel/), read 2026-12-03.
- #1508 (the backup blocks production queries), #1734 (retention and the retired hashes), #2475 and #2698 (500 bursts aligned with backup runs), epic #2757.
- `nemarOrg/nemar-db-backup` PR #5 (every 6 hours, 2026-11-30), issue #4 (failure alerting), and PR #6, which implements this amendment.
- [Status and owner questions Q1 and Q2](https://github.com/nemarOrg/nemar-cli/issues/2757#issuecomment-7396565975), with the result of read R5.
