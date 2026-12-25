# Plan: unpublished data under `prepublish/` (0.10.80)

Decision: [ADR 0194](../../decisions/0194-unpublished-data-lives-under-one-prepublish-prefix.md).
Integration branch: `dev`.
Phase PRs squash into the epic branch; the owner approves the merge into `dev`.

## Goal

The bucket policy stops growing with private datasets, so neither a deposit nor a publication is refused by the 20,480-byte cap.
Done means: a new deposit adds 0 bytes to the policy, a publication of a staged dataset writes no policy, and every dataset in `prepublish/` has an end date its depositor can see.
The live policy shrinks as existing private datasets are migrated, published or moved to NEMAR private.

## Phases

| # | Phase | Ships behavior? | Gate |
| --- | --- | --- | --- |
| 1 | Storage location: the D1 column, one helper, every backend and CLI key builder through it | No | For every existing row the keys are byte-identical to today's (key-pinning tests); a test fails on a new hand-built key |
| 2 | Readers outside the Worker: identifier screen, manifest, records, archive, validation, in this repository's scripts and `nemarDatasets/.github` | No | Each reads the location from the backend; an unknown location stops the job, never falls back to `<id>/` |
| 3 | New deposits go to `prepublish/<id>/`, behind an owner switch that is off; credentials scoped to it; minimum CLI version (#941 and #3313 ride along) | Off | With the switch on in a test Worker: no policy write on create, an anonymous read is 403, an old CLI is refused |
| 4 | Promotion: `s3_promote` before `repo_public`, resumable, verified, locked, git-annex re-pointed | Only for `prepublish` rows | On the stand-in and on Amazon with a test dataset: an interrupted run resumes; a corrupted copy is refused; a fresh and an old clone both `git annex get` |
| 5 | Migration of existing private datasets that are meant to be published, plus the grace-period delete, which can also end the grace period early for one `public` dataset (by version id, with the owner's go), as a scrub needs | By command, dry run by default | One dataset end to end first; the carve-out is dropped only after the old prefix lists nothing; the early delete refuses a row that is not `public`, and is done when a version listing shows no version and no marker |
| 6 | The clock: intention to publish at creation, a recorded start, 60 days and 50 GB, warnings, an upload freeze at the end, extensions | Warns and freezes; never deletes | An upload does not reset the clock; an open request pauses it; a failed read never freezes a dataset; mail is production-only |

Order of release (owner, 2026-12-22): phases 1 to 5 ship in 0.10.80 with the switches off, so that the publication queue is unblocked first.
Phase 6 follows on its own (#3324) and does not hold them up.
Until it ships, a dataset in `prepublish/` has no recorded end date, no warning and no upload freeze.
The owner turns the switch on after the Amazon test of phase 4 passes on the dev bucket, and after the other steps of the order in `.context/sts-policy-canary-runbook.md`.

## Rules every phase keeps

1. No code infers the location from `visibility`.
2. An unreadable or unknown location is an error, never a default.
3. A private key is never written under `<id>/` for a `prepublish` row. That includes `version/`, `archives/` and `zarr/`: a manifest names every file.
4. `prepublish/*` must be in the live policy, and an anonymous read of a probe object must answer 403, before the first object is written there.
5. No agent runs a production write. The lead prepares the command and the check that proves it, and the owner approves.

## Which existing datasets migrate

A dataset with an open publication request is meant to be published.
For the others the depositor is asked, and the clock starts with that notice.
A dataset whose depositor says no, or does not answer, is not migrated: it stays at `<id>/` with its policy entry and is listed for NEMAR private.

## Migration order (phase 5)

Datasets listed one by one in the policy go first: each frees 32 bytes at once.
Those inside a wildcard go next, a whole decade at a time, because dropping part of a decade grows the policy.
Datasets unpublished after publication and the very large deposits stay on the exception list.

Per dataset: stop credentials and wait two hours (their maximum life), copy, verify, re-point, soft delete the old objects, confirm the old prefix lists nothing, then drop its carve-out.
A rollback puts the carve-out back before it removes a delete marker.

## Not in this epic

- Moving data to NEMAR private, and any automatic removal at the end of the window; both wait for NEMAR private to open.
  0.11.0 is the deadline: by then no dataset outside its window remains in the bucket. Phase 5 delivers the list of what is left.
- Staged data of dataset updates (#2938); it can reuse phase 4's promotion.
- Other storage providers.
