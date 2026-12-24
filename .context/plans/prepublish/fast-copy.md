# Plan: copy in lanes, on a queue (#3343)

Decision to write: a new ADR, next free number, that amends ADR 0194 ("How a publication promotes", "How a private dataset moves").
Branch: `feature/issue-3343-fast-publication`, PR into `dev`.

## Goal

99% of publications from `prepublish/` are copied within 5 minutes, the largest within about an hour, and closing the terminal does not stop the copying.

## Measured in production on 2026-12-23

One call at a time per dataset: 27 small files a second, 470 MB a second for large files, two files of 4.45 GiB in 73 s.
40 datasets at once kept that speed each, so S3 is not the limit; one lane per dataset is.
Clearing old files is limited by GitHub: `deleteOldFiles` asks for the recorded place every 50 files, and 12 datasets of 99,000 files used up the App's hourly limit in 16 minutes.

## Part A, this PR: publication

1. **A lane is a range of keys of one folder**, `(after, until]`.
   The first lane of a folder is open at its start and the last at its end, so the lanes of a folder cover every possible key, and a file that arrives during a pass is in some lane.
   Bounds come from the listing that counts the files: a lane closes after a number of files or of bytes, whichever is first (start with 1,000 files or 100 GB, constants in one place).
   Keys sort by backend and size, never by hash, so bounds are taken from the listing and not computed.
2. **A pass is over when every lane of it is done**, and the copy is over when a whole pass found nothing to copy, as today.
   Lanes change who does a pass, not what it proves.
   No check goes away: size and SHA-256 or MD5 against the key, CRC64NVME otherwise, the lock only after it, refusal of a changed source, conditional writes outside `objects/`, `MAX_PASSES`.
3. **The state is in D1**, in a new table with one row a lane: dataset, run id, stage, pass, lane, folder, bounds, cursor, counts, changed, unfinished multipart copy, lease, done.
   The one multipart record of a promotion becomes one a lane.
   A lane's row is written only by the call that holds its lease; a lane whose lease ran out is taken by the next message.
   Rows of a finished run are deleted with its last statement, and with the dataset (`deleteDatasetCascade`).
4. **A queue carries it on.**
   One message is one turn of one lane.
   The consumer takes the lane's lease, works for a bounded time and a bounded number of requests, saves the cursor, and sends the lane again if it is not done.
   The call that finishes the last lane of a pass starts the next pass, by one conditional update, so two calls cannot both start it.
   `max_batch_size = 1`, `max_concurrency = 32` for all datasets together, a dead-letter queue, production and dev queues as separate names.
   A duplicated, late or reordered message does no harm: it finds the lane done, leased, or of an older run, and is acknowledged.
5. **The approval waits and reports; it does not copy.**
   `s3_promote` plans and sends the lanes, waits up to 10 s for progress, and answers in today's shape (`hasMore`, continuation, objects and bytes done and in total), so CLI 0.10.80 works unchanged.
   When no lane made progress for two minutes, it sends the unfinished lanes again.
   What only the approval may do stays there, in today's order: the marker first, then the lanes, then the uncovered check, the git-annex branch, and the row to `public`.
   After a closed terminal the lanes run to the end, and `approve --resume` finds the copy done.
6. **The look before the row changes** (`checkStagedFiles`) runs in lanes too, as its own stage.
   The row stays `prepublish` and the request can be denied; a denial or a withdrawal ends the stage, and its lanes notice at their next turn.
7. **`s3_lock` after a promotion** runs in lanes as a third stage. For a dataset that was public before, it stays as it is.
8. **S3 says 503 SlowDown** when a new prefix gets too many writes (3,500 a second a prefix, not at once).
   Retry with a growing, random wait inside the turn; a turn that still fails gives the lane back with its cursor and a delay, and is not an error of the publication until a limit of tries.
9. **A stop** (`PromotionStop`) by one lane is recorded as today, once, the lowest key winning, and the other lanes end at their next turn. Resuming keeps what is done.
10. **Without the queue's binding** the copy runs as it does today. A small dataset (one lane) also runs in the approval's own call, with no message.
11. **Measured, not assumed:** log one line a pass (files, bytes, seconds, lanes, retries), and record the duration in `dataset_promotions`.
    `nemar dataset publish status` shows the pass and the counts.

## Part B, a second PR: moving private datasets, and the three largest

The same lanes for `copyThere`, the look for late files, `clear` and the way back in `dataset-migration.ts`.
The recorded place on GitHub is asked once a turn of a lane and not every 50 files, and the reserve of the App's hourly limit is respected.
A call that was cut off gives its lease back sooner than after 15 minutes.
Design Part A's table and queue so that Part B adds a kind and no second mechanism; write none of Part B's behavior now.

## Tests

Real SQLite, the S3 stand-in, and a queue that is driven in the test; no mocks of our own code.
At least: lanes cover every key of a folder, with a file added before the first, between two and after the last bound; a lane cut off at every write and taken again; one message twice at once; messages out of order and from an older run; the last two lanes of a pass finishing together start one next pass; a corrupted copy and a changed source in one lane of many; a multipart copy in two lanes at once; a denial during the check; 503s; no binding; an answer byte-compatible with CLI 0.10.80; deletion of a dataset with lanes.
Plant a fault for each guard and record that a test catches it.
Targeted tests and the quick gates only.

## Before it is merged and released (the lead and the owner, not the implementer)

- The four queues have to exist before a deploy that names them.
- A canary on `nemar-dev` with 100,000 small files and several of 4 to 5 GiB, cut off and resumed, both within the goal (extend `scripts/promotion-canary.ts`; the lead runs it).

## Part B in detail (lead, 2026-12-24)

What it is for: the three private datasets that are left are 6.6, 36.8 and 50.4 TB, nearly all of it in files over 5 GiB.
One call at a time copies about 470 MB a second, so the largest takes 30 hours; 32 lanes make it one and a half to two.
Only the step that copies is slow for them, so only that step goes into lanes.

1. **`copyThere` runs in lanes**, as a run of kind `move` in the tables and on the queue of Part A.
   The call that `nemar admin storage migrate` repeats plans, sends, waits up to 10 s and reports, with the answers of today (`state: "more"`, step `copy`), so CLI 0.10.80 works.
2. **What a copy proves is the move's own, unchanged:** nothing is locked, every copy is compared with its source on every pass, a source that carries a lock or that S3 states nothing comparable for is refused, writes at the destination are conditional, and each settled file is remembered in `dataset_migration_copies`.
3. **Order, unchanged:** the policy entry held and `prepublish/` proven private before the first lane is sent; the marker; the lanes; the uncovered check; the git-annex branch; the row to `prepublish`.
   A lane runs only while the row is `migrating` and the move's record is the one it was made for.
   A rollback asked for during the copy ends the run at the lanes' next turn, before anything is taken back.
4. **The move's lease** guards the calls of the command, a lane's lease guards the lane.
   A command that is cut off does not stop the lanes, and the next command joins the run.
   A call that ends normally gives the move's lease back, as today; one that is cut off must not make the operator wait 15 minutes for a run that goes on without it.
5. **A finished run goes stale** as a publication's does: one more pass when it ended more than 10 minutes ago.
6. **`clear`:** the recorded place on GitHub is read once a call and not for every 50 files.
   It is read again when a call begins, before its first delete; a call lasts about twenty seconds.
   Nothing else of `clear` changes, and it stays in one lane.
7. **Not in lanes:** the first check, the look for late files, the way back.

Tests, besides those of Part A for the engine: a move in lanes end to end with an object over the single-copy size in two lanes at once; a private file is never readable at a place the policy leaves open; a rollback asked for during the copy; a cut-off command; a changed and a corrupted file in one lane; `clear` asks GitHub once a call, and still stops when the branch names the old place at the start of the next call; no queue binding; CLI 0.10.80.
