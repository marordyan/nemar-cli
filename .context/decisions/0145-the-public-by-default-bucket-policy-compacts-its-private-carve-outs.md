# ADR 0145: The public-by-default bucket policy compacts its private carve-outs

**Status:** accepted
**Date:** 2026-11-27
**Accepted:** 2026-11-27
**Owner:** Seyed Yahya Shirazi

Records the deny-list bucket policy, which had no ADR of its own (it was decided in #673 and lives in `backend/src/services/bucket-policy.ts`), and the compaction that keeps it under the cap.
Production incident nemarOrg/nemar-cli#2497.
Refined by [ADR 0175](0175-a-pipeline-product-is-uploaded-once-into-a-public-store-beside-its-datasets-zarr-copy.md), a pointer only, with nothing below changed: the derivative store's prefix `{id}/nemar-derivatives/` sits under each dataset's carve-out `{bucket}/{id}/*`, so it is public with its dataset and kept off while the dataset is private; ADR 0175 decision 8 also needs a second kind of entry, `{bucket}/{id}/nemar-derivatives/*` for each public dataset whose license tier is `noderiv` or `unknown`, closed to one `{bucket}/*/nemar-derivatives/*` entry when they do not fit, which an amendment of this ADR adds (plan card POL1).

## Context

The S3 bucket `nemar` is public by default.
One statement, `PublicReadExceptPrivate`, allows anonymous `s3:GetObject` on everything except its `NotResource` list: `staging/*` and one `arn:aws:s3:::nemar/<id>/*` entry per private dataset.
`NotResource` rather than an explicit `Deny`, because a `Deny` with `Principal: *` would also override the backend's and each user's own signed reads.
The list was expected to stay small, since datasets are private only until publication.
It did not: measured read-only on 2026-11-27, the list held 628 entries (627 ids and `staging`), and the policy was 20,431 bytes against AWS's 20,480-byte cap (`MAX_BUCKET_POLICY_BYTES`).
Every new dataset then failed its carve-out at creation, after its id had been claimed and its GitHub repository created, leaving an empty D1 row and an empty repository behind.
45 decades of ids (for example `nm000540` to `nm000549`) were entirely private.

## Decision

The carve-out list is written in a canonical compacted form, computed from the set of private ids on every write:

1. When all ten ids of a decade are private, one entry `arn:aws:s3:::<bucket>/<id minus its last digit>?/*` replaces them (an S3 ARN `?` matches exactly one character).
   When all ten decades of a hundred are covered, one entry `.../<id minus its last two digits>??/*` replaces them.
   A wildcard is never written over an id that is not itself private, and never with `*` inside the id.
   Only ids of the allocator's shape (two lowercase letters and six digits) are grouped.
2. `readCarveOut` keeps explicit ids and the wildcard prefixes for decades, hundreds and ten-thousand-id blocks (amended 2026-12-16, see below).
   `coversPrivateId` checks membership against both the explicit ids and the prefixes.
   `expandPrivateIds` enumerates covered ids only for listing and writes.
   `listPrivateDatasets`, `isDatasetPrivate` and `derivePublicPrefixes`, through which every reader in this repository goes (`hasPublicRead`, the visibility transitions, the migration script), see a covered id as private.
   Removing one id of a covered decade expands the wildcard, drops that id, and recompacts, so the other nine stay private.
   Removal can therefore grow the policy: publishing one id of a covered decade adds 8 entries, and of a covered hundred up to about 17 (nine decade wildcards and nine explicit ids replace one entry).
   Every transition prices the policy it would write before writing it; one that would exceed the cap fails with an error naming the cause and sends the full alert.
   `staging` and any entry this module does not write are kept verbatim; a rewrite never widens public access.
3. The create route checks headroom before claiming an id: if one more explicit entry on top of the compacted policy would exceed the cap, it refuses with 503 and creates nothing.
   The check is advisory: a policy that cannot be read lets the create go on, because the carve-out write fails closed and rolls back.
   If the carve-out, the owner's S3 permission, the upload URLs or the final row update fail after the repository exists, the create is rolled back: the permission is removed, the repository deleted (the same `deleteRepository` and `getDatasetsToken` the admin dataset delete uses), then the claimed row; no upload URL is issued.
   If the repository cannot be deleted, the row is kept with the repository's name, logged as `[datasets:rollback-incomplete]`, and the admins are mailed.
   A creation rolled back after its carve-out landed leaves that carve-out behind: harmless (it keeps an empty prefix private), but it costs one entry until cleaned, and the dataset deletion path (`services/deletion.ts`) removes such a carve-out.
4. A policy write above 80% of the cap logs `[bucket-policy:near-cap]`; a refused create or transition logs `[bucket-policy:full]`.
   Both are also mailed to the admins (production only, under their own `storage_alerts` category, on by default), at most once a day per condition, stamped in `audit_log` (action `storage_policy_alert`); above 95% the near-cap alert escalates under its own stamp, so 80% and 95% each mail once a day.
   A stamp whose mail reached nobody is released, so the next occurrence tries again.

## Consequences

The measured list compacts from 628 entries to 223 (45 decade wildcards, no hundred), and its statement from 20,240 to 7,280 bytes; the first write after deploy compacts it.
Capacity: each explicit entry costs about 31 bytes, so the cap holds about 630 explicit entries.
After compaction the list is 223 entries, so about 400 more explicit entries fit; each full decade frees nine.
This buys time, not a fix: the policy still grows with the private set, and private datasets accumulate (deposits that never publish, anonymous deposits, held datasets).
A lasting design is still owed: for example a separate private prefix (`private/<id>/` objects moved on publication), object tags with a tag-conditioned policy, or an access point per visibility.
Each changes the object layout or the IAM model and needs its own ADR.

## Amendment of 2026-12-10: derivative folders of NoDerivatives and unknown-license datasets

NEMAR's derivatives of a dataset are stored in the same public bucket, under `<id>/nemar-derivatives/`.
A dataset whose license is NoDerivatives (`license_tier` `noderiv`) or unknown (`unknown`) must not have its derivatives shown publicly, and the bucket policy is where "not public" is enforced.

1. **A new entry kind.**
   The public-read statement's `NotResource` also lists `arn:aws:s3:::<bucket>/<id>/nemar-derivatives/*` for every public dataset whose tier is `noderiv` or `unknown`.
   No entry is written for a private dataset: its whole prefix is already carved out.
   A derivative entry does not make a dataset private (`listPrivateDatasets` and `isDatasetPrivate` ignore it); `isDerivativesPrivate` answers for the folder (the dataset's prefix, its own entry, or the closed entry below).
2. **Rebuilt from D1 at every write.**
   Every policy write (create, publish, unpublish, visibility change, deletion) reads the ids of every dataset of those two tiers from D1 and rebuilds the entries with the rest.
   The candidates are not filtered by D1 visibility: the policy says what is public at the moment of the write, and a publication writes the policy before it flips the D1 row.
   A license-tier change that moves a dataset into or out of the two tiers rewrites the policy in the same request, after the D1 write, whatever D1 says of its visibility: the rewrite rebuilds from D1 and writes nothing when the entries do not change, so a private dataset's change writes nothing.
   A rewrite never refuses the tier change.
   A failed rewrite is logged (`[bucket-policy:derivatives]`) and mailed: `derivatives_full` when even the closed entry below does not fit, `derivatives_rewrite_failed` (naming the first dataset of the day, one daily stamp) for any other failure; the next write corrects it.
   An administrator rewrites the entries on demand with `POST /admin/storage/policy/rewrite` (`nemar admin storage policy rewrite [--dry-run]`), audited as counts only (`storage.policy.rewrite`).
   A rewrite never creates a bucket policy: a bucket with none is refused (`no_bucket_policy`).
   Every transition requires the Worker's environment, so no writer can skip the D1 rebuild.
   Two policy writes that race can lose one derivative entry (each reads, rebuilds and writes the whole document; the read-after-write check covers the dataset each write is about, not the others) until the next write; the administrator's rewrite is the remedy.
3. **Measured cost, and why they are not compacted.**
   Read-only on production D1 on 2026-12-10: 26 public `noderiv` and 18 public `unknown` datasets, 44 entries of about 50 bytes, about 2.2 KB (about 71 of the 31-byte explicit entries of the capacity above).
   On the measured carve-out list of 2026-11-27 (7,280 bytes compacted) 44 entries add 2,200 bytes.
   They are not compacted: they are few and scattered, so a decade of them is rarely complete, and a wildcard over a decade that is not would also close the derivative folders of datasets whose license allows them.
4. **The dataset carve-outs come first.**
   The derivative entries take what the cap leaves.
   When the exact entries do not fit beside the dataset carve-outs, the write replaces all of them with ONE closed entry, `arn:aws:s3:::<bucket>/*/nemar-derivatives/*`, which keeps every derivative folder private.
   It never widens public access, deletes nothing, and refuses no tier change or metadata write.
   The closed write logs `[bucket-policy:derivatives-closed]` every time and mails the admins under `storage_alerts` at most once a day (condition `derivatives_closed`); the administrator's dry run reports it (`closed`); the next write that fits restores the exact entries.
   A write is refused (nothing written) only when the dataset carve-outs and the closed entry together pass the cap, with the full alert for a dataset transition and `derivatives_full` for a rewrite of the derivative entries alone; each condition has its own daily stamp, so none silences another.
   A write without D1 (the migration script) keeps the policy's own derivative entries, and a closed entry stays closed.
5. **The create route's headroom check** (decision 3) prices the dataset carve-outs, one more entry and at most the closed entry, so a create is refused only when the dataset carve-outs themselves are full, never because of derivative entries.
   The 80% and 95% alerts price the policy as written.

This does not replace the lasting design owed above: a later lasting policy design replaces the deny-list before the catalog's signals.

## Amendment of 2026-12-16: publication size preflight (#3187) and ten-thousand-level compaction (#3209)

1. **Ten-thousand-level wildcard compaction (`????`).**
   Owner decision (2026-12-16): replace the proposed thousand level with the ten-thousand level for 0.10.77 because the id space already exceeds 1,500.
   When all 100 hundreds of a 10,000-id block (such as `nm000000` through `nm009999`) are private, `compactPrivateIds` replaces them with one entry `arn:aws:s3:::<bucket>/nm00????/*`.
   `readCarveOut` keeps the wildcard prefix, so `coversPrivateId` can check membership without enumerating the 10,000 ids.
   The decade and hundred rules still apply, and a stored `???` entry is opaque and preserved verbatim on rewrite.
   The same safety invariant holds: a wildcard is only emitted when every id it matches is private, and `*` is never used inside the id.
   Removing one id from a covered 10,000-id block replaces its wildcard with 117 entries (99 hundred wildcards, 9 decade wildcards, and 9 explicit ids).
2. **Read-only publication size preflight before entering `approving`.**
   Before `runPublicationApproval` (`backend/src/services/publication-orchestrator.ts`) transitions a request into `approving`, if `s3_public_read` is in `stepsToRun`, it runs `preflightDatasetPublicPolicy` (`preflightPublicPolicySize` / `planVisibilityTransition` in `bucket-policy.ts`, using the exact same planner and `closedDerivativesArn` fallback as `markDatasetPublic`).
   If the projected policy exceeds `MAX_BUCKET_POLICY_BYTES` (20,480), the approval stops immediately with HTTP `409` (`code: "bucket_policy_full"`), reporting `projected_bytes` vs `max_bytes`, logging `[bucket-policy:full]`, and alerting admins (`publication_full`, distinct daily stamp from `full` and `derivatives_full`). The preflight preserves the request's current state and the dataset's access controls, with no S3 write.
   Because `409` is non-retryable (`isRetryablePublishError`), neither the CLI nor the orchestrator retries automatically; if `stepS3PublicRead` itself encounters `BucketPolicyFullError` (e.g., due to a concurrent write), it likewise answers `409`.
3. **Reconciling an in-flight `approving` request stopped at `s3_public_read`.**
   If an approval was already in `approving` and stopped at `s3_public_read` before this preflight (or due to a concurrent write):
   - **Do not retry automatically and do not relax access controls** (never drop unrelated private carve-outs, `staging/*`, or restricted derivative carve-outs to make room).
   - Inspect the live policy and D1 state read-only (`nemar admin storage policy rewrite --dry-run` and `nemar admin dataset publish status <id>`): verify `s3_public_read` is not in `steps_completed` and the dataset prefix is still private in S3.
   - Free policy capacity through a verified capacity fix (e.g., deleting abandoned private drafts via the deletion path, compacting/rewriting stale entries, or landing an O(1) policy architecture under #3209) and verify headroom with a dry run so the projected candidate policy fits within 20,480 bytes.
   - Only after capacity is verified, resume the approval explicitly (`nemar admin dataset publish approve <id> --resume`). The preflight re-checks projected size before re-entering the step loop and proceeds only when the write fits.

## Amendment of 2026-12-21: a second static entry, `prepublish/*` (ADR 0194)

[Unpublished data lives under one `prepublish/` prefix](0194-unpublished-data-lives-under-one-prepublish-prefix.md) needs one entry of this policy, and it is written here.

1. Every policy write puts `arn:aws:s3:::<bucket>/prepublish/*` beside `staging/*`, whether or not new deposits go there.
   It is never read as a dataset id, never compacted, and no transition removes it.
2. A live policy written before the entry existed gets it at the next write, or on demand: `nemar admin storage policy rewrite` writes when it is the only thing missing, and its dry run says so (`adds_prepublish`).
3. A dataset whose `storage_location` is `prepublish` gets no entry of any kind.
   That includes the derivative entries of the 2026-12-10 amendment: a new deposit's license tier is `unknown`, so without the exclusion each one would add an entry at the next write of any other dataset.

## Alternatives considered

- **Compact to thousands (`???`) or with `*`:** a `*` inside the id would match ids of other lengths and is never safe. The owner chose the ten-thousand level in the 2026-12-16 amendment above.
- **Make published datasets' carve-outs public faster, or clean orphans:** necessary hygiene, but does not bound the policy.
- **Return to an allow-list:** it hit the same cap at about 149 public datasets (#673).

## Receipts

- nemarOrg/nemar-cli#2497 (incident, measured numbers).
- #673 (the allow-list hit the cap; the deny-list model replaced it).
- `backend/test/fixtures/bucket-policy/carveout-2026-11-27.txt`: the measured list, used by `backend/test/bucket-policy.test.ts`.
