# ADR 0194: Unpublished data lives under one `prepublish/` prefix and is promoted at publication

**Status:** accepted
**Date:** 2026-12-21
**Owner:** Seyed Yahya Shirazi
**Amended by:** [ADR 0195](0195-files-are-copied-in-lanes-by-a-queue.md) (the files of a publication, and of a private dataset that is moved, are copied by the consumer of a queue, many ranges of keys at a time, and not by the calls of the approval or the command)
**Supersedes:** the growth model of ADR 0145 (one bucket-policy entry per private dataset); its compaction stays for the exception list

Direction set by the owner on 2026-12-19 and 2026-12-21; accepted on 2026-12-22, when the owner merged the epic into `dev` (#3334).

## Context

The `nemar` bucket is public by default, and the bucket policy names every private dataset (ADR 0145).
AWS caps a bucket policy at 20,480 bytes.
On 2026-12-21 the policy measured 19,994 bytes, for about 1,045 live private datasets.
Publishing a dataset whose id sits inside a wildcard entry splits that entry, so a publication can grow the policy: by up to 256 bytes inside a decade and 544 inside a hundred.
Both creating and publishing datasets are therefore about to be refused (#2497, #3209).
Compaction has bought time twice and cannot fix this, because the policy still grows with the number of private datasets.

## Decision

1. **One prefix is private.**
   Everything stored for a dataset that has not been published lives under `prepublish/<id>/`: `objects/`, `version/`, `archives/`, `zarr/` and `nemar-derivatives/`.
   One static entry, `prepublish/*`, keeps it all out of public read, beside `staging/*`.
   A new dataset adds no policy entry, and a publication writes no policy, but for one case (see "How a publication promotes"): a license that keeps derivatives private needs its own entry at `<id>/`.
2. **The location is recorded, never inferred.**
   A D1 column on `datasets` says where the dataset's data is: `public` (`<id>/`), `prepublish`, or, while its files are being copied from one to the other, `promoting`, `migrating` or `returning`.
   One helper turns the id and that value into a key.
   No code builds a dataset storage key any other way, and no code derives the location from `visibility`: a legacy private dataset is private and still at `<id>/`.
   The server sends the prefix to the CLI, and the CLI uses what it is sent.
3. **Publication promotes.**
   S3 has no rename, so a promotion is a server-side copy (ADR 0010) followed by a later delete.
   For each object: copy to `<id>/`, verify the copy, lock it, and only then count it as done.
   Verification is the size the annex key declares, plus a checksum S3 computed: SHA-256 against a SHA256E key where the copy is a single request, and the full-object CRC64 against the source otherwise.
   The promotion is resumable, and a repeated run skips the objects already verified.
   A copy is public when it lands, so promotion runs only where `s3_public_read` runs today: after every gate and the approval.
4. **git-annex is re-pointed, not rewritten.**
   The location log names a remote, not a path.
   Promotion copies the `annex-uuid` marker and records the new `fileprefix` for the same remote on the `git-annex` branch.
5. **The source is deleted last.**
   The staged copy stays for a 14-day grace period, which also serves clones that have not fetched the new `fileprefix`.
   Nothing under `prepublish/` is ever locked, and a lifecycle rule on that prefix alone expires noncurrent versions.
   No lifecycle rule in this bucket may carry an `Expiration` in days outside that prefix.
6. **The per-dataset list becomes an exception list.**
   It keeps the datasets that cannot move or are not worth copying twice: those unpublished after publication (their objects are locked at `<id>/`, ADR 0125), and the few very large deposits the owner names.
7. **Older clients fail closed.**
   A CLI that builds `<id>/objects` itself receives credentials that cannot write there.
   Creating a dataset and requesting upload credentials require a CLI that uses the server's prefix.
8. **`prepublish/` is for data on its way to publication, and it has a clock.**
   This is not private hosting (owner, 2026-12-21).
   The depositor states the intention to publish when the dataset is created.
   Data that is not meant to be published belongs in NEMAR private, not here.
   - The clock is a recorded start date, set when the dataset enters `prepublish/`; an upload never resets it.
   - The window is 60 days and 50 GB, the numbers the owner already accepted for pre-publication data; an administrator can record an extension with a reason and an end date.
   - An open publication request pauses the clock.
   - A dataset that is private today starts its clock when its depositor is told, not at its creation date.
9. **Enforcement comes in two steps.**
   Now: the depositor sees the date, gets warnings, and at the end of the window can no longer upload; downloads still work, and nothing is deleted automatically (#662).
   Once NEMAR private is open: a dataset at the end of its window is published, moved to NEMAR private, or removed after notice.
   The clock itself ships after the prefix, promotion and migration (owner, 2026-12-22), so that the full bucket policy stops holding up publications first; until it ships, no date is shown and no upload is frozen.
   Until then the bucket does not fully conform: it still holds private datasets that are not meant to be published or are past the window.
   The owner accepts that gap until 0.11.0, by which every unpublished dataset in the bucket has to be inside its window.

## How a new deposit is stored (phase 3)

- `PREPUBLISH_DEPOSITS_ENABLED` decides where a dataset is created, and nothing else; every later step reads the row.
  Mirror imports and exemplars stay at `<id>/`.
- Before any credential or URL for a staged dataset is issued, the Worker proves the prefix private, every time: the live policy holds the static entry, and an anonymous read of `prepublish/access-probe.txt`, an object the Worker has just confirmed with its own credentials, answers 403.
  Any other answer, or none, refuses.
  A creation is checked twice: before an id is claimed or a repository created, and again before its first URL, where a refusal rolls it back.
  When the check shows the prefix open (no entry, or a stranger's read answered 200) the administrators are mailed, at most once a day, and the depositor is told that only they can end it.
  The object has to exist because S3 answers a stranger 403 for a missing key even in a public prefix.
- Every path but the approval of a publication request that would make a staged dataset public refuses with `prepublish_not_promotable` before it changes anything, and so does every path that would reserve or publish a DOI for it.
  By the time an approval reaches a DOI, the row is `public`.
- The CLI accepts a remote under `prepublish/` only when a server answer names it, and stops a running copy when renewed credentials name another place.
  The next `push` or `update` fetches origin's git-annex branch, where a promotion records the new `fileprefix`, before it compares the places.
  Fetching is not enough on git-annex 10.20261113 and later: a clone that verified the remote goes on using the configuration it verified, and a plain `git annex enableremote nemar-s3` there writes the old `fileprefix` back to the branch.
  So the CLI also has git-annex accept the change (`verifyremote --safe`), once it has compared the recorded place with the one the server names.
- `/download-credentials` says the dataset's `storage_location`, for a public dataset beside its refusal, and a push with keys NEMAR did not issue sends data only where that answer names the clone's remote and is not `promoting`.

## How a publication promotes (phase 4)

- `s3_promote` is the approval's first step that changes something, after the gates and before `s3_public_read`.
  The files are copied in lanes by the consumer of a queue, and the approval's calls, which the CLI repeats, wait and report (ADR 0195).
  So the copying goes on when the terminal is closed, and the same approval ends the promotion.
  Without the queue the approval copies them itself, in calls of about twenty seconds.
- **The row is the lock.**
  It goes to `promoting` before the first copy and to `public` after the last check, each in one conditional update.
  Meanwhile nothing is written to the staged storage (409 `promotion_running`), and every reader goes on reading it.
- **Everything that can be known is asked before the row changes**, because from then on the request cannot be denied and nothing can be uploaded.
  The prefix is proven private, the destination holds nothing but what an earlier run copied (another git-annex marker included), the staged storage holds no folder a promotion does not know, the policy has room where an entry is needed, and origin's git-annex branch is one the new place can be recorded on.
  Then every data file is looked at: it has the size its key declares, and S3 states a checksum its copy can be compared with.
  A large dataset takes several calls for that, or is looked at in lanes (ADR 0195); either way the row stays `prepublish` and the request deniable, and a denial ends the look.
- **A staged file under a name nobody stores a file under is refused**, by name, before the row changes and in every folder.
  S3 takes a name as it is written, and a request's path is resolved first, so a name with `.` or `..` in place of a folder is never put into a request: not for a copy, a lock, a delete or a look.
  Under `objects/` a name has to be a git-annex key, a chunk of one, or the marker.
  A key may have slashes in it: a WORM key has the file's folders, a URL or VURL key the web address, empty segments included, and an external backend's whatever its program answers.
  A key of a digest has none (measured with git-annex 10.20261215).
- **A git-annex key with a `.` or `..` for a folder has its own answer**, because it may be a data file and its only copy: the depositor gives the file a SHA256E key (`git annex migrate`) and pushes, and nobody is told to remove it.
  One that arrives later stops the promotion, or is kept and reported by the daily look.
- **One defect shows only in the copy: a staged file whose bytes are not its key's.**
  S3 computes the checksum while it copies.
  The bad copy is deleted, the row stays `promoting`, and the approval says that approving again does not help before a person has repaired it.
  An administrator puts the right bytes over the staged object and approves again (runbook section 9).
  There is no command for it: it needs somebody who has the right file, and it is not expected to happen.
- **One policy entry, for two license tiers.**
  A dataset whose tier is `noderiv` or `unknown` gets `<id>/nemar-derivatives/*` in the policy, written and read back before anything is copied.
  So the policy grows with such publications, as it did before this decision, and a full policy refuses them.
- **Archives are built again, not copied.**
  The Worker may not read the tags an archive carries, and the publication's own version tag builds the zip.
  The row's archive state is cleared when it becomes `public`, and an archive job that fails in between is neither counted nor started again.
- **An object that S3 states no comparable checksum for is refused**, by name, before it is copied.
  That is a data file whose key holds no digest S3 can answer for (or one over 5 GiB, whose copy is made in parts) and whose staged object carries no full-object CRC64NVME.
  S3 adds that checksum to everything sent without another one, as git-annex sends it, so this needs a client that chose another.
- **Our lock on a copy says that it was verified**, because only a verified version is locked; that is how a run that was cut off knows what is done.
  A copy of any other folder is compared with its source on every run.
- **The new `fileprefix` is recorded before the row is `public`**, as one more line for the same remote, with a later date than any it has.
- **A file can arrive after the last listing**, through a session issued before the promotion, which lives for at most two hours.
  A daily job looks at each promoted dataset once, two hours after it finished or later, and copies what is new.
  It never deletes, and the staged copy may not be deleted before that look has succeeded (`dataset_promotions.late_checked_at`).
- **The publication's own files are never written over.**
  Outside `objects/` nothing in a public file's name says what its bytes are, and the later steps of a publication make some of them anew.
  So the daily look copies such a file only if it was written since the promotion began and has no public one; it does not bring back an older one.
  Two cases it cannot decide: a late staged file whose public one differs, and an older staged file with no public one.
  The second was either deleted on purpose, or landed after the last listing under an earlier date, because Amazon dates an object uploaded in parts from the start of its upload.
  In both it changes nothing, leaves `late_checked_at` empty, and tells the administrators once.
  They settle it in the bucket, which is the acknowledgment (runbook section 10); the next look then finishes.
  During the promotion a copy replaces only the object that was listed, by a condition S3 checks, and only while the row says `promoting`, so a second approval that is still copying cannot undo what the first one's publication wrote.
- **An old clone could undo the move.**
  `git annex enableremote` writes what the clone records back with today's date, and git-annex goes by the latest line.
  So the CLI takes origin's record before it enables the remote, and corrects a clone where that has already happened.
  Only an older CLI, or git-annex by hand, can still push the old place to origin; the deletion of the staged copy has to check origin's record first.
- **No file name of an unpublished dataset goes to a public log.**
  A web approval runs in a public repository's workflow, so the approval's words and `last_error` never name a file.
  `publish status` does, to those who may see the dataset.

## How a staged copy is deleted (phase 5a)

- **Two questions, asked anew before each group of files.**
  Of the dataset: the row is `public`, the promotion finished 14 days ago, the daily look for late files is done and kept nothing, and origin's git-annex branch names the public root.
  Of each file: its public counterpart answers for it.
  When the branch names the staged place again, the public one is recorded, the administrators are told, and nothing is deleted that day.
- **What answers for a file.**
  For a data file, a public one with the archival lock and a checksum that S3 states: the digest in its key, or the staged file's.
  A promotion copies nothing it cannot compare, so a data file that cannot be compared stays.
  For any other file, the same size and the same bytes, or a public file written after both the promotion's end and the staged one, because a publication writes some of them anew.
  A staged file that is the newer of the two stays, whatever the public one's date: something wrote it that no promotion saw.
  Where S3 states nothing to compare, a public file that is newer than the staged one counts, as it does during a promotion.
  An `archives/` zip needs none, because a promotion never copies one; anything there but a zip of a version stays.
  A deleted public file is no counterpart, and the public files are listed again for each group of 50 just before it is judged.
  A staged file that changes meanwhile is neither deleted nor reported; the next run sees it as it is then.
- **What nothing answers for stays**, is named to the administrators once, and keeps the end from being recorded (runbook section 13).
- **A plain delete, of the object that was listed.**
  The version stays until the lifecycle rule on `prepublish/` expires it, 30 days later (runbook section 11).
  `source_deleted_at` is set when a listing of the staged root was answered and names nothing.
- **`PREPUBLISH_CLEANUP_ENABLED` is the owner's.**
  Without it the job makes the same checks, writes only its own record, and says what it would delete.
  **Amendment of 2026-12-25:** the owner turned it on, in production's `[vars]`, with release 0.10.82.
  The first dataset is due on 2027-01-07, so the job's own count was not waited for.
  Instead the job's code ran that day against the real bucket for `nm000678`, with only the 14 days left out: it counted 13 files and kept none, deleted the 13, left every public version as it was, and a fresh anonymous clone got its 12 data files; removing the 13 delete markers brought back the same versions.
- **The early end is a local script**, `scripts/prepublish-purge.ts`, run by the owner, because the Worker may not delete a version.
  It asks the same questions by the same code, but for the 14 days, and one file that nothing answers for refuses the whole run.
  A name with a dot segment that a person has hidden goes too: the delete names its keys in the request's body, where they are not resolved, and takes such a one only when it begins with this dataset's staged root as written and its latest version is a delete marker.
  It deletes by version id only what was listed before the files were checked, checks each group of 50 files again right before its versions go, stops there when a public file has changed, and calls it done only when a version listing shows none.
- After the end nothing looks at the dataset's git-annex branch any more.
  An old clone that pushes the staged place after that sends new clones to a place that is empty.
  Only a CLI from before 0.10.80, or git-annex by hand, can do that, and an administrator then has to record the public place again.

## How an existing private dataset is moved (phase 5b)

`nemar admin storage migrate <id>` moves one dataset, named twice, and changes nothing without `--apply` (ADR 0135).
It is only for a dataset that was never published and is meant to be.

- **The entry in the bucket policy outlives the old files.**
  After the copy the row says `prepublish`, and private files are still at `<id>/`.
  So the row alone does not say who needs an entry: `dataset_migrations.entry_dropped_at` does, and every query for the private datasets of the public root is built from one SQL fragment that reads both.
  For a dataset that has such a record, the function that takes an entry out refuses, whoever asks, until a listing of `<id>/` was answered and named nothing.
  It knows nothing of the files of a dataset without one: the publication of a dataset at its public root takes the entry out while they are there, which is its purpose.
  A rewrite of the policy that finds such an entry gone puts it back.
- **Two more locations.**
  `migrating` is the copy to `prepublish/`, read from `<id>/`; `returning` is the copy back, read from `prepublish/`.
  Nothing is written to either place, nothing of a publication begins, and a job outside the Worker that does not know the word stops.
  The beginning of a move and the beginning of a publication each ask about the other in the statement that writes, so one of them is first.
  An approval is seen in `publication_requests`.
  An administrator's direct publish and the return of a withdrawn dataset change GitHub and the policy before any row says so, so they claim the dataset in `direct_publications` first, and their last write has the location among its conditions: when a move began all the same, they take everything back.
- **The order**: check everything; the row to `migrating`; 130 minutes; copy and compare; the new place on the git-annex branch; the row to `prepublish`; 130 minutes; copy what arrived late, then delete each old file the new one answers for; and the entry last.
- **Nothing is locked, so nothing is believed.**
  Each copy is compared on every pass, and a file that S3 states nothing to compare by is refused before the move begins, in every folder.
  A file that carries any lock is refused as well.
- **What may be deleted at `<id>/`** is decided by one function, which takes a dataset and not a root, and asks everything anew for each 50 files: the row, the record, that the dataset was never published, and each file's counterpart and lock.
  Only the git-annex branch is read once a call, before its first delete, and a call begins nothing new after about twenty seconds: asked for every 50 files, 12 datasets of 99,000 files used up GitHub's hourly limit in 16 minutes.
  A counterpart answers when it has the same bytes, or when it was written over them: `dataset_migration_copies` names, by its ETag, each old file that was compared with its copy.
  A date is not enough, because S3 dates a multipart object from the beginning of its upload, so a late one can look older than the copy it landed on.
- **One call at a time, and a slow one stops.**
  The step that copies to `prepublish/` is the exception: its files are copied in lanes, each with a lease of its own, and the command waits and reports (ADR 0195).
  What follows is true of every other step, and of that one without the queue.
  A call holds a lease of 15 minutes and renews it while it works.
  It asks again before each write in the bucket (a proof may be a minute old, and a copy is given up after ten), and right before each group of deletes, each write of the policy that takes an entry out, and each record of a place on the git-annex branch.
  When another call took over, it changes nothing more; when the row did not change after the branch had, the branch is put to the place the row names.
- **What arrives late is neither lost nor shown.**
  A session from before is over after two hours.
  A job outside the Worker has credentials of its own, asks for the place when it starts, and may run for six hours, so the entry goes seven hours after the row changed at the earliest.
  The old place is listed again right before the policy is written and right after.
  `Done` is said only when, after the write, the place was listed as empty and then the record said so.
  What still arrives, from a person with keys to the bucket, is not prevented: a daily look finds it, puts the entry back, opens the move again and mails the administrators.
  It lists the folders at the top of the bucket, a request for each 1,000 of them, so every moved dataset is looked at every day, however many there are; a list that is not complete fails the job, which the heartbeat ledger reports.
  Until that look, a day when the job runs, that file can be read by a stranger who knows its name.
- **The git-annex branch can be moved back at any time** by a clone from before the move, whose own record names the old place.
  Such a push loses and shows nothing, and leaves new clones without files.
  The daily look reads the branches of 25 moved datasets in turn and mails the administrators; `--apply` on a dataset that is done records the place again.
  A branch that cannot be read fails that job under a word of its own, `BranchesNotRead`, because it opens no file; `MovedDatasetsNotSeen` is the other one.
- **A write of the policy that ends after it met another writer's** puts back the entries of other datasets it lost, or names those it could not, in a mail and in what the command of a move answers.
  When the policy could not be read back, it reads it once more, and the mail says that nobody knows when that fails too.
- **An entry inside a wildcard stays when dropping it would make the policy larger.**
  The dataset is complete without that, and its publication takes the entry out as it always did.
  `--drop-entries` drops those of a decade in one write.
- **The way back** is the same copy in the other direction once the row has said `prepublish`, because files may have been added there since.
  The record asks for the entry, the entry is written and read back, and a stranger's read of an object at `<id>/` is refused, all before the first file is copied.
  Before that point only the branch and the row go back, once no lane is at work any more (ADR 0195).
  A file at `<id>/` that is not what `prepublish/` has, and was not compared with a copy before, arrived late: it is named and not replaced, and nothing goes on before a person has settled it.
  The copy under `prepublish/` may be deleted by a person seven hours later at the earliest, when no job from before can still write there, and after `--rollback` was run once more and found every file of it at the public place, and the git-annex branch naming that place.
- **Old versions stay at `<id>/`.** The public statement grants `s3:GetObject` and not `s3:GetObjectVersion`, so a stranger cannot read them.
- **The owner's exceptions** (decision 6) are rows of `storage_exceptions`, not a list in this public repository.

## Consequences

- The policy size no longer depends on how many private datasets exist, so the cap refuses no creation, and a publication only when its license needs an entry.
- A publication takes longer, because it copies the data once, and it stores the data twice during the grace period.
- Every reader of a private dataset's storage, the CI workflows in `nemarDatasets/.github` included, has to ask for the location.
- An existing private dataset moves to `prepublish/` only when its depositor intends to publish it.
  The others keep their policy entry at `<id>/` until NEMAR private can take them, so the policy stops growing at once but shrinks only as they leave.
- New deposits may not go to `prepublish/` until promotion is released, or they could not be published; a switch enforces that order.

## Alternatives considered

- **A separate private bucket:** the same copy, verification and re-pointing, and private by default. It needs a second set of lifecycle, notification and access settings. The helper of decision 2 makes it a configuration change if it is wanted later.
- **More compaction:** buys time only.
- **Object tags with a tag-conditioned policy:** no copy, but every object of every public dataset would need a tag, and an object that misses its tag becomes unreadable.
- **Another storage provider:** a second credential system for data that is meant to be temporary.

## Receipts

- #2497, #3209, #673, #3187 (the cap); #3308 (the key builders); #2938 (staged updates, which can use the same promotion later).
- Policy sizes: `nemar admin storage policy rewrite --dry-run`, 2026-12-21, and the planner in `backend/src/services/bucket-policy.ts` run on a saved policy; it predicted 19,962 bytes.
- The `fileprefix` change was tested on a local S3 stand-in with git-annex 10.20261215 on 2026-12-19; the test against Amazon is a gate of phase 4.
- The verified configuration that outlives a merge, and the `enableremote` that writes it back, were measured on the same stand-in with git-annex 10.20261215 on 2026-12-21; `test/dataset-push-cli.test.ts` keeps the first measured.
