# ADR 0189: A Version-bump merge tags only a dataset that has been published, and an early tag is removed by an audited admin route

**Status:** accepted
**Date:** 2026-12-14
**Owner:** Seyed Yahya Shirazi

## Context

A Version-bump merge used to tag a version before first publication.
The tag could point to a commit before enrichment, causing the publication review to fail with
`version_already_released`.
The first publication's archive run would keep any archive already built at the same version key.

## Decision

The owner approved withholding the tag and release until first publication and reconciling existing
early tags (Q8 and Q9, 2026-12-14).

`run-pr-merge` asks the Worker whether the dataset has publication evidence before its tag and
release job.
The evidence words, in order, are `public`, `first_published`, `withdrawn`, `concept_doi`,
`version_doi`, `version_row`, `manifest_job` and `publication_record`.
The last word covers both a published request and an unpublish stamp.
A request still `approving` is only a deletion interlock.
A catalog row with any evidence keeps tagging on merge.
A repository absent from the queried catalog also keeps tagging on merge, so shared-org dev
repositories and exemplars missing from production retain their behavior.
The workflow receives only the id and a boolean.

`POST /admin/datasets/:id/version-tag/delete` defaults to a dry run.
It refuses unknown datasets, any publication evidence (including either stored DOI), and approvals
in progress.
Apply requires an exact version tag and a reason.
The route reads the tag's commit, release id and archive presence before deleting the release,
tag ref and archive in that order.
It re-reads the publication facts immediately before each deletion and stops at the first refusal or
failure.
An apply that reaches the deletion stages writes one audit row with the actor, reason, target and
stage outcomes, including partial or refused attempts.
Retrying reads the current state so completed stages can be skipped.
The private archive must be removed because the archive workflow skips an existing key by default.
The route uses the existing dataset credential and standard deletes without bypasses.

## Consequences

The unchanged publication orchestrator makes the first tag at the commit it publishes.
Repair an early tag before restarting its failed publication review.
Overriding `version_already_released` would keep the tag on its earlier commit.

When the Worker gives no verdict, the gate fails closed and the run fails.
That failed run raises no notification of its own;
a merge whose `run-pr-merge` never started at all is caught by the daily sweep in the amendment below.
Once the Worker answers, rerun the failed `run-pr-merge` job in `nemarDatasets/.github` with
`gh run rerun <run-id> -R nemarDatasets/.github --failed`.

Review and approve the central workflow PR during the release epic.
Merge it in the same 0.10.77 release sitting, after the production Worker deploy and npm release
and after confirming `/health` reports 0.10.77 and the unauthenticated gate answers 401.
An earlier workflow merge would receive 404 and block all merge-driven tags.
Reverting the central workflow PR restores the prior tagging behavior.

## Amendment of 2026-12-18: a daily sweep catches a merge whose handler never ran

A dataset repository's merge shim can end without starting `run-pr-merge`
(nemarDatasets/nm000103#2 ended `startup_failure` on 2026-12-16),
and then nothing tags, releases or mints a DOI for the merge, and nothing says so (issue #3228).
Once a day, in production only, `sweepUntaggedMerges` (`backend/src/services/pr-merge-tag-sweep.ts`)
reads the org's pull requests merged into `main` between 30 minutes and 72 hours ago
and reports each published dataset whose `main` still holds the merge commit
and whose `v<Version>` tag does not exist,
with one `pr_merge_untagged` audit row and its summary log line.
A dataset with no catalog row or no publication evidence is not published for the sweep: it never fails open.
Dev-owned ids and `nm099999` are never read.

It dispatches `run-pr-merge` only while the owner's switch `PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED` is exactly `"1"`,
and that switch is set in no table of `backend/wrangler-sccn.toml`
(`backend/test/pr-merge-tag-sweep-switch-flag.test.ts` fails a change that sets it).
**Every dispatch mints a version DOI that cannot be withdrawn**, which is why the switch is the owner's.
A dispatch is allowed only when `main`'s head equals the pull request's `merge_commit_sha`,
because the central workflow tags the head it checks out from `main`;
a `main` that has moved is reported as `moved` and never dispatched.

The caps: at most 40 candidates and 5 dispatches a run,
and at most 2 dispatches a merge, counted from its `pr_merge_redispatch` audit rows, failed sends included.
A send is tried at most twice, so a merge receives at most 4 dispatch requests;
`run-pr-merge` is safe to repeat, because it creates the tag only when it does not exist.
A failed token or search makes the sweep's heartbeat read failed.

## Alternatives considered

- **Add a dispatch payload field.** The Worker dispatch and the shims send the same two fields,
  but the production shims only pick up changes on repository redeploy.
  The shared gate serves both paths immediately.
- **Read GitHub repository visibility.** An anonymous deposit can already be public in the catalog
  while its GitHub repository is private.
  An unpublished dataset also becomes private while retaining publication history.

## Receipts

- nemarOrg/nemar-cli#3151 and #3153, owner decisions of 2026-12-14.
- [Dataset automation runs from central shared workflows, not per-repo copies](0020-dataset-automation-runs-from-central-shared-workflows.md)
  and [Dataset repositories run no Actions jobs; the App webhook dispatches every check](0182-dataset-repositories-run-no-actions-jobs.md).
