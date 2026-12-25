# Phase 4 plan: promotion (#3322)

Decision: [ADR 0194](../../decisions/0194-unpublished-data-lives-under-one-prepublish-prefix.md), points 3 to 6.
Branch: `feature/issue-3322-phase4-promotion`, squashed into the epic branch.
The promotion runs only for rows at `prepublish` or `promoting`; for every other dataset the publication behaves as it does today.

## Measured on 2026-12-21 (read-only)

- Both Worker IAM users may get, put and delete objects, read object attributes, and read and set retention on their whole bucket.
  They may **not** read or write object tags, list the parts of a multipart upload, or abort one.
- Both buckets use SSE-S3, are versioned, have Object Lock with no default retention, and abort incomplete multipart uploads after 7 days.
- Objects tagged `nemar-kind=archive` have a lifecycle rule.
  A `CopyObject` of a tagged object with the default directive needs the tag permissions.

The plan needs no IAM change.

## Decisions

1. **A step, not a workflow.**
   `s3_promote` is a new publication step between `enrichment_check` and `s3_public_read`, run in batches inside `/approve`, the way `s3_lock` is.
   Only the approval promotes.
   The direct publish, `withdraw`'s restore and the visibility service keep refusing a staged row; their sentence now points at the approval.
   The DOI routes, the version webhook, the dispatcher and the daily reconcile keep `refuseUnpromoted` as it is: the row is `public` by the time the approval reaches them.
2. **It is the first mutation.**
   `PRE_PUBLICATION_STEPS` ends before `s3_promote`, so a denial or withdrawal is refused once it has started, and a resume is gated as before until then.
   Every place that names `s3_public_read` as the first mutation follows, the SQL copies and the policy rewrite's exemption included.
   For a `public` row the step completes at once with no S3 request.
   Requests already under way, whose `steps_completed` lacks the new step, must finish as they would today; test one at each boundary.
3. **The row is the lock.**
   One conditional update takes `prepublish` to `promoting`.
   From then on `upload-credentials`, `upload-urls` and every other route that writes to the staged root answer 409 `promotion_running`; downloads go on reading the source.
   Two approvals at once must not corrupt each other: every write is idempotent, and finishing is one conditional update.
4. **Order inside the step.**
   1. Preflight, before the row changes: `prepublish/` is proven private; the destination is empty, or holds only what an earlier run of this promotion copied; the policy has room for the derivative entry when the tier needs one.
   2. Row to `promoting`.
   3. For tier `noderiv` or `unknown`, the `<id>/nemar-derivatives/*` entry, written and read back, before anything is copied.
   4. The `annex-uuid` marker, before any other object. A different marker at the destination stops the promotion.
   5. `objects/`, then `version/`, `zarr/`, `nemar-derivatives/`, `qa/`.
   6. A second listing of the whole source, copying what is new or changed, until a pass finds nothing.
   7. `fileprefix` on origin's git-annex branch.
   8. Row to `public`, and only then `s3_public_read` and `repo_public`.
   A row is never public while it is `promoting`; test the order.
5. **`archives/` is not copied.**
   Archives are tagged, and the publication's own tag builds the archive.
   Reset the row's archive state when the row becomes `public`, so nothing reads "ready" for a zip that is not there.
   Archive jobs are neither dispatched nor counted while the row is `promoting`.
6. **Copy one object.**
   - Up to 5 GiB: `CopyObject` with `x-amz-checksum-algorithm: SHA256` for a SHA256E key and `CRC64NVME` otherwise, metadata copied, tagging directive `REPLACE` with no tags.
     S3 can answer 200 with an error in the body; that is a failure.
   - Above 5 GiB: multipart with `UploadPartCopy`, `CRC64NVME` with checksum type `FULL_OBJECT`, content type and metadata carried over by hand.
     The upload id and the finished parts are kept in D1, for one object at a time, because the Worker cannot list parts.
     An upload S3 no longer knows is started again.
   - The source's ETag is a condition of every copy request (`x-amz-copy-source-if-match`), so a source that changes underneath stops that object, not silently mixes it.
7. **Verify, then lock, then count.**
   For `objects/`: the size the annex key declares, and
   - a SHA256E key copied in one request: S3's SHA-256 against the key;
   - an MD5E key copied in one request: the ETag against the key (SSE-S3, single request);
   - otherwise: the full-object CRC64NVME of the copy against the source's.
   When no checksum can be compared, the object is refused and named; it is never counted on size alone.
   Report how often that could happen, and with which client's uploads.
   For the other folders: size, and the source's checksum or ETag where one is comparable.
   A failed verification deletes the bad copy (by a plain delete, it is not locked), names the key, and stops the step.
   Then `objects/` is locked with the helper `s3_lock` uses. The marker is locked as `s3_lock` locks it today.
   An `objects/` copy that carries our lock and has the right size was verified, so a repeated run skips it. The `s3_lock` step stays as it is.
8. **Batches.**
   A call stops starting new work after about 20 seconds or a fixed share of `SUBREQUESTS_PER_INVOCATION`, whichever comes first, with at most 6 requests in flight, and answers `hasMore` with a continuation the CLI sends back.
   A lost continuation restarts the pass and skips what is done.
   The answer carries objects and bytes done and in total for the progress line.
   `approve` on a staged row refuses a CLI older than `PREPUBLISH_MIN_CLI_VERSION`, because an older one takes an unknown `hasMore` for the end.
   Check what CLI version the web approval's executor runs, and say in the PR what the owner has to update.
9. **git-annex.**
   The Worker rewrites `remote.log` on origin's `git-annex` branch through the existing commit helper: it adds a line for the same uuid with every field kept, the new `fileprefix`, and a later `timestamp`.
   Any field that names the old prefix (such as `publicurl`) moves with it.
   It refuses unless exactly one uuid is named `nemar-s3`, that uuid equals the marker, and its recorded prefix is one of this dataset's two.
   A record already at the new place is done. A dataset with no git-annex branch and no objects passes.
   Prove it with real git-annex, not only by comparing text: a fresh clone and a clone that verified the old place both get a file, and a union merge with a concurrent push keeps the new place.
10. **Old clones.**
    `get`, `download` and `clone` must not run a plain `enableremote` against an old record: that writes the old prefix back.
    Compare the recorded place with the one the server names, fetch and merge origin's git-annex branch when they differ, and make git-annex accept it, reusing `placeProblemAfterFetch`.
    Signed out, on a data host clone, and when the server does not answer, they must work as they do today for a public dataset.
    `enableS3Remote`'s other callers get the same protection.
11. **What stays behind.**
    Record when the promotion finished; phase 5 deletes the source 14 days later.
    Upload sessions issued before the promotion live for at most two hours, so a file can still arrive after the last listing.
    A production-only daily job with a heartbeat entry looks at each promoted dataset once, more than two hours after it finished, copies what is new by the same rules, and tells the administrators if it cannot.
    It never deletes.

## Failure rules

- Every failure leaves the row `promoting` and the source complete, and the same approval run again continues.
- Nothing in this phase deletes anything under `prepublish/`.
- A read error is never an empty listing, and an unreadable location is never a default.
- Someone who has to help finds, in `publish status` and the approval's answer, which step it stands at and which key stopped it. No key names go to a public log (the storage of an unpublished dataset is private).

## Tests

Real SQLite, real git-annex, an S3 stand-in that computes the checksums S3 would; no mocks of our own code.
At least: a full promotion; stopped after every numbered step of decision 4 and resumed; a corrupted copy, a wrong size, a 200 with an error body, a changed source; a multipart copy cut off between parts and one whose upload is gone; two approvals at once; a file that arrives during and after the promotion; both derivative tiers and a full policy; anonymous release; a public row (no S3 request, answers byte-identical to today's golden test); an old CLI; `get`, `download` and `clone` from a fresh clone, an old clone and an old verified clone.
Plant a fault for each guard and record that a test catches it.

Targeted tests and the quick gates only; the full `bun test` belongs to the epic.

## For the owner, not for an agent

A new section of `.context/sts-policy-canary-runbook.md` runs the promotion on Amazon against `nemar-dev`: one object in each verification case, a multipart copy made with a small part size, a stopped and resumed run, a corrupted copy that has to be refused, a lock, and `git annex get` from a fresh and an old clone.
It names what each step must answer and what to do when it does not, and cleans up after itself.
No agent runs it, and no agent touches staging, production or Amazon.

## Also in this PR

ADR 0194 is amended for what this plan settles: archives are rebuilt, not copied; a `noderiv` or `unknown` dataset does write one policy entry at publication, so "a publication writes no policy" holds only for the other tiers; the late-file check.
The user-facing help and the public docs sources that describe publishing follow, where this repository holds them.
