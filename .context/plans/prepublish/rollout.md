# Moving the private datasets: the rollout

Written on 2026-12-22, after the epic reached `dev`.
Decision: [ADR 0194](../../decisions/0194-unpublished-data-lives-under-one-prepublish-prefix.md).
The commands and their answers are in sections 7 to 17 of [the runbook](../../sts-policy-canary-runbook.md); this file says in which order, how many, and when to stop.
It names no dataset, because this repository is public: `nemar admin storage migrate --list` does.

## Where it starts

- The policy measured 20,442 of 20,480 bytes, 38 bytes of room.
  A new private dataset takes 32, and the `prepublish/*` entry takes 34.
- 1,032 private datasets, about 56 TB; about 570 have an entry of their own, and the others are inside wildcards.
- 387 ids in the policy belong to no private dataset.
  385 of them were deleted and have nothing in S3.
  Fourteen entries cover only such ids, and dropping them frees 448 bytes without moving anything.
- Eight private datasets hold no object and have no entry, so files uploaded to them would be public.
- Publishing the whole queue needs about 1,440 bytes more than there are, or about 990 after the fourteen entries are gone.

## Steps

| Step | What | Who | Done when |
| --- | --- | --- | --- |
| 0 | Make room: drop the fourteen entries of deleted datasets, and publish the ready datasets that have an entry of their own | owner | at least 66 bytes of room, which 0.10.80 needs to accept a deposit or a withdrawal |
| 1 | On staging, the `prepublish/*` entry (section 7, step 1), then one whole move of a sandbox dataset, then get its file from an old clone and from a new one | agent | `Done`, both clones get the file, an old version answers 403 |
| 2 | Release 0.10.80 | owner approves | the Worker and `nemar-cli` on npm say 0.10.80, and the policy's first write is the `prepublish/*` entry |
| 3 | Merge the readers of the dataset workflows, and dispatch the records runs from in between again | owner approves | the runs are green |
| 4 | Sections 7, 8 and 11 of the runbook | owner, with AWS credentials | every check passed |
| 5 | The deposits switch | owner | a new deposit adds nothing to the policy |
| 6 | One small dataset with an open request, to the end | owner approves | the checks of section 16 |
| 7 | Wave 1 | owner approves the list | see below |
| 8 | Wave 2, then whole decades | owner approves each list | `--remaining` names only the exceptions |

Step 5 comes before the waves: from then on the private set at the public root only gets smaller.

## Waves

**Wave 1: datasets in the publication queue that cannot be published yet and have an entry of their own.**
There are 31, about 2.9 TB; 25 of them are under 60 GB.
An open request says already that publication is intended, so nobody has to be asked.
Each frees 32 bytes, 992 in all, and is published by promotion later.
Smallest first; the two of about 1 TB last.

**Wave 2: datasets outside the queue that have an entry of their own.**
There are 520, about 50 TB, and 336 of them are under 5 GB.
Nearly all belong to one depositor, so one recorded statement of intent can cover them.
A dataset without such a statement stays where it is until NEMAR private exists.

**Whole decades last**, because a wildcard frees nothing until all ten of its datasets have moved.

## Pace and stopping

- A move takes at least 9.5 hours, nearly all of it waiting, and the dataset takes no uploads for the first two or more.
  So a wave is started together and each step is run over all of its datasets, one call at a time.
- Five datasets in the first day of wave 1, then up to twenty a day while nothing stops.
- Policy writes must not overlap.
  Entries are dropped one after another, and not while a dataset is being created or published.
- Stop everything when an old version answers 200, a private dataset is found without its entry, or two datasets stop for the same reason.
- Tell a depositor to update to CLI 0.10.80 before a dataset of theirs is moved.
