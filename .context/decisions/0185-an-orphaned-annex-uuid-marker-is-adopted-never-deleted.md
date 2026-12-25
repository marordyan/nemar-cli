# ADR 0185: An orphaned annex-uuid marker is adopted, never deleted

**Status:** accepted
**Date:** 2026-12-14
**Owner:** Seyed Yahya Shirazi (lead ruling)

Supersedes the orphan-marker recovery under ruling 3 of [An upstream re-pull is a reviewed delta on a release branch](0111-an-upstream-re-pull-is-a-reviewed-delta-on-a-release-branch.md).

## Context

Git-annex writes the S3 prefix's `annex-uuid` marker before an upload or an OpenNeuro import pushes its git-annex branch.
If that attempt stops, a later run in a fresh tree generates a different UUID and git-annex refuses the bucket.
This blocked `on004284` and `on004330` on 2026-12-14.
An import can already have pushed `main` while origin still has no git-annex branch.

## Decision

Upload and import prepare adopt a marker that holds a canonical lowercase UUID when the local git-annex branch, after the origin check, records no `nemar-s3`, and origin has no git-annex branch or local tracking ref for one.
Origin may hold other commits.
Git-annex configures the special remote with its documented [`initremote uuid=` parameter](https://git-annex.branchable.com/git-annex-initremote/).
The caller verifies the configured UUID matches the marker before continuing.
NEMAR never deletes or rewrites the marker as recovery.

A different or ambiguous UUID recorded on the branch is a conflict and names both sides.
An existing origin git-annex branch that names no `nemar-s3`, a failed fetch or merge, or an unreadable side leaves the comparison unchecked and the existing git-annex checks in force.
A malformed orphan is a conflict without an adoption command.
For a valid marker, the refusal names both sides and gives this procedure, with the bucket UUID and the S3 configuration arguments for the dataset's bucket, prefix and region filled in.
AWS credentials come from the environment.

> Delete nothing. Once a person has confirmed that no clone records BUCKET_UUID for another remote, adopt it by hand in a clone of origin with its git-annex branch fetched: git annex initremote nemar-s3 ARGS uuid=BUCKET_UUID, then git push origin git-annex, then re-run. Otherwise reconcile per nemarOrg/nemar-cli#1320.

## Amendment of 2026-12-21: a marker NEMAR assigned under `prepublish/` (#3321)

For a dataset stored under `prepublish/<id>/`, the Worker writes the marker itself, before it issues the first upload credentials ([ADR 0194](0194-unpublished-data-lives-under-one-prepublish-prefix.md), and the amendment of 2026-12-21 in [ADR 0165](0165-session-credentials-list-only-their-own-prefix.md)).
Such a marker is assigned, not orphaned, and there the CLI differs from the decision above in two ways:

1. It adopts the marker also when origin has a git-annex branch that names no `nemar-s3`, which is what a deposit with no data file leaves.
2. Where the decision above goes on with the comparison unchecked, it stops: when origin's git-annex branch cannot be fetched or merged, when the branch or the marker cannot be read, and when there is no marker.
   A branch that names another uuid stops it too, as before, and so does a folder whose `nemar-s3` is already set up with another uuid than the marker's; that message names the ways forward.

At a public root (`<id>/`) nothing changes.

## Consequences

An interrupted first upload or failed prepare can resume from a fresh tree and reuse any uploaded objects by key.
The exemplar keeps its strict comparison.
Pushing the git-annex branch immediately after initialization and making the retry engine see a quarantined import's latest failure remain open in #2161 (parts A and C).

## Alternatives considered

- **Delete the marker from code.** On the versioned, locked bucket, deleting an orphan cannot be told apart from destroying another clone's remote.
- **Push the git-annex branch immediately after initialization.** This narrows the window and leaves existing orphans stranded.
- **Use `--sameas`.** Git-annex requires a remote already recorded in the repository.

## Receipts

- [#1320](https://github.com/nemarOrg/nemar-cli/issues/1320), [#2161](https://github.com/nemarOrg/nemar-cli/issues/2161), [#3062](https://github.com/nemarOrg/nemar-cli/issues/3062), [#3069](https://github.com/nemarOrg/nemar-cli/issues/3069).
- With git-annex 10.20261208 and the loopback S3 stand-in, a fresh repository adopted the original UUID, reused existing content, and copied a new object. The marker kept its original version.
