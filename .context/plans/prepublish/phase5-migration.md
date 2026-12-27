# Phase 5 plan: deleting staged copies, and moving existing private datasets (#3323)

Decision: [ADR 0194](../../decisions/0194-unpublished-data-lives-under-one-prepublish-prefix.md), points 5, 6 and 8.
Two pull requests into the epic branch, in this order: 5a deletes staged copies of promoted datasets, 5b migrates private datasets.
Both build on `promotion-copy.ts`, `promotion.ts` and `annex-repoint.ts`; neither copies their code.

No agent runs either on staging, production or Amazon.

## 5a: the staged copy of a promoted dataset

### Decisions

1. **When.**
   A staged copy may be deleted only when all of these hold, read in this order at the moment of the delete:
   - the row is `public`;
   - `dataset_promotions.finished_at` is at least 14 days old;
   - `late_checked_at` is set, and `late_kept` is null;
   - origin's `git-annex` branch records `nemar-s3` at the public root.
     An older CLI, or a push by hand, can write the old place back.
     When it did, record the public place again with `recordPublicPlace`, tell the administrators, and leave the dataset for the next run.
2. **Per file, not per prefix.**
   Each staged file is deleted only when its public counterpart is there and has the same size and, where S3 can compare them, the same bytes.
   For `objects/` the counterpart must also carry the archival lock.
   For the other folders a public file that was replaced since the promotion is normal, so one that is newer than `finished_at` also counts.
   `archives/` was never copied, so it needs no counterpart.
   A file that fails the check stays, is recorded, and is reported once, as `late_kept` is.
3. **How.**
   A plain delete conditional on the listed ETag (`hideObject`), under `prepublish/<id>/` only, built from `promotionRoots(id).source`.
   The version stays until the lifecycle rule on `prepublish/` expires it.
   A function that deletes takes the source root by type and refuses any other prefix.
4. **Who.**
   A production-only daily job with a heartbeat entry, bounded like the late check, resumable, behind a new owner switch `PREPUBLISH_CLEANUP_ENABLED` that is off and pinned off by a test (on since 0.10.82, ADR 0194, amendment of 2026-12-25).
   With the switch off it counts and reports what it would delete.
   `source_deleted_at` on `dataset_promotions` records the end: a listing of the prefix is empty.
5. **Ending the grace period early.**
   For one `public` dataset, as a scrub needs: `scripts/prepublish-purge.ts <id>`, dry run by default, run by the owner with the `nemar-ops-cleanup` role, because the Worker may not delete a version.
   It makes the checks of decision 1 except the age, and those of decision 2, then deletes every version and marker under `prepublish/<id>/` by version id.
   It ends when a version listing shows none, and says so only then.
   It refuses a row that is not `public`.
6. **Lifecycle.**
   The rule for `prepublish/` (noncurrent versions after 30 days, expired delete markers) is in the runbook for the owner to install, merged into the live configuration and never replacing it.

## 5b: moving a private dataset to `prepublish/`

Built as planned but for the points listed here; ADR 0194 has what was settled.

- The write flag is `--apply` (ADR 0135), with `--confirm <id>`; the plan below says `--execute`.
- The entry waits for seven hours after step 6, not only for step 9, because a job outside the Worker may write for six.
- A rollback after step 6 is always a copy back, also before the first delete, with a location of its own, `returning`: files may have been added under `prepublish/` since.
- The one-time policy script has no access to D1; it keeps every entry the live policy has instead.
- No date says that an old file was copied: the move records the ETag of each old file it compared, and only that or equal bytes lets one be deleted, or written over by a rollback.
- The copy that a rollback leaves under `prepublish/` may go seven hours later, after one more look with the same command.
- A direct publish and the return of a withdrawn dataset claim the dataset first (`direct_publications`), so that no move begins while they run.

### Decisions

1. **A new location, `migrating`.**
   It means: the files are being copied from `<id>/` to `prepublish/<id>/`, and the source is `<id>/`.
   `storageRoot` answers the public root for it, so every reader goes on.
   It is not another table's flag because the type then makes every switch over the location say what it does, and every reader that does not know it stops.
   Migration 0212 is not deployed anywhere, so its CHECK is edited in place.
   Go through every use of `storage_location` in SQL and in code, and state in the PR what `migrating` does at each.
2. **Nothing writes meanwhile.**
   `refuseWhilePromoting` covers `migrating`, with its own words and code.
   `refuseUnpromoted` refuses it too, so a dataset cannot be published during a migration.
3. **The policy entry outlives the old files.**
   This is the one way the migration could make private data public, so it has its own guard.
   Between the row reading `prepublish` and the old prefix being empty, private files are still at `<id>/`, and code that takes the private list from D1 rows at `public` would let their entry go.
   - `dataset_migrations` has one row a dataset, with `entry_dropped_at`.
   - One SQL fragment names the datasets that need an entry: those at `public` or `migrating`, and those with a migration row whose `entry_dropped_at` is null.
     `privateDatasetsLeftPublic`, `scripts/migrate-s3-public-policy.ts`, and anything else that derives the private list use it; a test finds a query that does not.
   - The derivative list (`listDerivativeCarveOutCandidates`) is checked for the same gap.
   - A policy rewrite at every step of a migration must keep the entry; test each.
4. **The steps.** One command, `nemar admin storage migrate <id>`, prints what it would do; `--execute` runs the next steps, in resumable batches.
   1. *Preflight*, changing nothing: the row is private, active, `public` in location, never published, has no concept DOI, and has no publication request past its first mutation;
      no object is locked;
      the policy excludes `<id>/`;
      `prepublish/` is proven private;
      the destination is empty;
      every object is verifiable;
      the git-annex branch can take the new place.
      An id on the exception list is refused.
   2. *Row to `migrating`*, by one conditional update that also inserts the migration row.
   3. *Wait* 130 minutes, the life of the credentials issued before.
      The command says when to come back; it does not sleep.
   4. *Copy and verify* by the promotion's own rules, with two differences: nothing is locked, and `archives/` is not copied and the archive state is reset.
      Repeat until a pass finds nothing new.
   5. *Record the new place* on origin's git-annex branch.
      `recordPublicPlace` becomes one function that takes the root.
   6. *Row to `prepublish`*, conditional on `migrating`.
   7. *Wait* 130 minutes again, for downloads signed for the old place.
   8. *Delete the old files* by a plain delete, each only when its verified copy is there.
   9. *Confirm* that `<id>/` lists nothing, twice, the second time just before the policy write.
      An error is not an empty listing.
   10. *Drop the entry*, read the policy back, and set `entry_dropped_at`.
       Before it, the exact policy is priced: dropping one id of a wildcard can grow it.
       When it would, the dataset stops here, complete but for the entry, and `--drop-entries` drops a whole decade in one write.
5. **Old versions at `<id>/`.**
   The delete leaves noncurrent versions there.
   The public statement grants `s3:GetObject` and not `s3:GetObjectVersion`, so they are not readable by a stranger.
   Pin that with a test on the statement, and have the runbook read one by version id, anonymously, and expect 403.
6. **Rollback.** `--rollback` before step 8 returns the row to `public` and the git-annex place with it; the copy under `prepublish/` stays for a person to delete.
   After step 8 it first writes the entry back and reads it back, then proves with an anonymous read that `<id>/` is private, and only then copies the files back by the same rules from `prepublish/`.
   It never removes a delete marker while the entry is missing.
   The Worker cannot delete a marker, and a copy back does not need it.
7. **Which datasets.**
   `nemar admin storage migrate --list` names each private dataset at `public` with its size, how its policy entry is written (alone, or inside which wildcard), whether it has an open publication request, and why it cannot move if it cannot.
   Nothing is chosen automatically and there is no `--all`.
   For a dataset without an open request, `--execute` needs `--publication-intended "<how the depositor said so>"`, which is recorded.
   The same listing, `--remaining`, is the report 0.11.0 needs of what does not conform.
8. **What this phase does not do.**
   It tells no depositor and starts no clock; phase 6 does both.
   It records `migrated_at`, which phase 6 reads.

### Old clones

A clone made before the migration has the public place recorded.
`get`, `download`, `push` and `update` must take origin's new place, in this direction too, by the repair phase 4 added (`takeOriginsPlace`).
Prove it with real git-annex: a fresh clone, an old one, and an old verified one.
Date the records in the tests; do not rely on how fast they run.

## Tests

Real SQLite, real git-annex and the S3 stand-in; no mocks of our own code.
At least, for 5a: each condition of decision 1 missing in turn; a missing, a different, an unlocked and a newer public file; the switch off; a run cut off in the middle; a source root that is not `prepublish/`; the early end for a row that is not `public`.
For 5b: stopped after every step and resumed; rolled back after every step; a policy rewrite at every step; a listing that fails at step 9; a file written during the wait; a drop that would grow the policy; two runs at once; a dataset migrated and then published.
Plant a fault for each guard and record that a test catches it.
Targeted tests and the quick gates only.

## For the owner

Runbook sections: the lifecycle rule; one small dataset end to end on `nemar-dev`, then one in production, before any other; then datasets with their own entry, then whole decades.
Each says what the command must answer, and what to do when it does not.
