# ADR 0021: The NEMAR API token is the master credential; revocation cascades

**Status:** accepted
**Date:** 2026-02 (backfilled 2026-07-31)
**Owner:** Seyed Yahya Shirazi

## Context

An approved user ends up holding three separate credentials: a NEMAR API token, a GitHub PAT for `nemarDatasets` access, and S3 credentials scoped to their datasets. Three independently-issued secrets means three independent revocation paths, and revoking the obvious one while the others keep working is how offboarding silently fails.

## Decision

The **API token is the master credential**. The GitHub PAT and S3 credentials are issued as linked children of it at approval time, and **revoking the API token invalidates every linked credential**. There is one revocation action, not three.

## Consequences

- Offboarding and compromise response are a single operation with no "did we get all of them?" question.
- The linkage must be maintained by every path that issues or regenerates a credential. A credential created outside this hierarchy is invisible to revocation — that is the failure mode to guard.
- Losing the API token means losing access to all three, so regeneration has to reissue the whole set rather than just the top-level token.
- The token is a genuine single point of failure. Accepted deliberately: one credential that definitely revokes beats three that individually might not.

## Amendment of 2026-12-21: storage credentials already issued run out on their own (#3313)

The S3 credentials the CLI uses are Security Token Service (STS) sessions, minted per dataset by `/upload-credentials` and `/download-credentials`.
AWS cannot revoke one session.
So a revocation, the removal of a collaborator, or a collaborator's change from write to read stops every NEW credential at once, and a session issued before it stays valid until it expires: at most 7200 seconds, and only for the objects of the one dataset it was minted for.
A presigned upload URL stays valid for 3600 seconds in the same way.
One thing reaches further than the dataset: a session for a public root (`<id>/`) may list the whole bucket, so until #941 is finished it can still read the key names of every dataset, private ones included, though none of their content.
A session for a dataset under `prepublish/` cannot: it lists only its own prefix (ADR 0165).
This amendment accepts that window; the owner approved it by merging epic #3318 into `dev` on 2026-12-22 (#3334).

The verdict above stands: there is still one revocation action, and nothing it misses outlives two hours.
Not done, and why: a deny on `aws:TokenIssueTime` attached to the Worker's IAM user would end every session of every depositor, running uploads included; a role per grant is a second credential system for a window of two hours; and shorter lifetimes would make every long upload renew more often.
[A collaborator grant records what GitHub confirmed](0167-a-collaborator-grant-records-what-github-confirmed.md) states the same window for a tier change, and `nemar dataset collaborator-access --help` tells the dataset owner.

## Alternatives considered

- **Independent credentials with a documented offboarding checklist:** simpler to issue, and depends on a human remembering three steps under time pressure. Rejected — this is exactly where checklists fail.
- **Short-lived credentials with refresh:** better blast radius on leak, but requires a refresh path in the CLI and in every CI workflow that uses S3, for a population where revocation is rare and offboarding is the real risk. Rejected as disproportionate for now.

## Receipts

- `.context/plan.md` — "Token Hierarchy"
- `backend/src/services/token.ts`; `nemar admin revoke`
