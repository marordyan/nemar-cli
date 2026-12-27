# ADR 0175: A pipeline product is uploaded once, straight into a public store beside its dataset's Zarr copy

**Status:** accepted
**Date:** 2026-12-10
**Accepted:** 2026-12-11
**Owner:** Seyed Yahya Shirazi

Plan derivative-store-direct, card D0.
This Architecture Decision Record (ADR) partially supersedes [ADR 0123](0123-derivatives-live-in-a-keyed-store-named-by-what-they-read.md), for a product uploaded under decision 1 below: decision 1's location (a private Cloudflare R2 bucket, objects under `d/` and the key) and the amendment of 2026-11-17's "no address into the derivatives bucket is ever signed".
The rest of ADR 0123 stands, its key above all (decisions 2 to 4 and 7, with their amendments), and so does [ADR 0174](0174-in-production-a-stored-derivative-is-kept.md), which keeps every stored derivative in production.
It refines, by a pointer in each, [ADR 0118](0118-the-compute-gateway-records-every-tenant-job-and-keeps-the-ledger-in-expanse-service-units.md) decision 7 and its pipeline stamp text, [ADR 0137](0137-quality-views-are-declared-data-drawn-in-the-browser-and-no-figure-image-is-stored.md) decision 7, [ADR 0145](0145-the-public-by-default-bucket-policy-compacts-its-private-carve-outs.md), and [ADR 0148](0148-a-recipe-may-start-from-a-stored-derivative-of-the-same-dataset-version.md) decisions 3 and 9.

## Context

ADR 0123 puts derivatives in a private R2 bucket that is filled by copying: the launcher uploads a job's product to the results bucket, the store keys the run, and the Worker copies every object into `d/{key}/`, at most 50 objects a storing tick, so every byte is written twice and a large product takes hours.
NEMAR now wants its derivatives permanent, public and advertised, served the way the Zarr serving copy is: a plain read is redirected to the public Amazon Simple Storage Service (S3) bucket `nemar`, and the bucket policy of ADR 0145 is the enforcement.
Three facts make that a small change.
The launcher PUTs each output to whatever `https` address the Worker hands it and never reads that address's host, bucket or key, so S3 addresses need no launcher change.
The Worker already signs S3 PUTs into `nemar` with its own key (`generatePresignedPutUrls`, for a dataset's `{id}/objects/`).
And the policy's carve-out `{bucket}/{id}/*` covers every prefix under a dataset, so a new prefix there is kept off for a private dataset with no policy change.
A public bucket brings two constraints: some product files carry facts about the runner (its hardware and its thread counts), which from the signals release on must not be public, and a dataset whose license forbids derivatives, or whose license is unknown, must have no public derivative.

## Decision

1. **A pipeline job's product goes once, straight into the store.**
   At the job's first accepted outputs request the Worker decides once whether the job is direct: the switch `COMPUTE_PRODUCT_DIRECT` is exactly "1", a pipeline stamp names the job, its dataset passes the pipeline eligibility predicate at that moment, and its recipe version is listed in the public-view contract (plan card D6).
   The contract lists nemar-floor `1.0.0-b5`, published as written (decision 11), and the versions of the signals release, whose products are checked (decision 4); any other recipe version, nemar-ica `1.0.0-b5` included, goes to the results bucket.
   Two more conditions hold for some jobs: a dataset whose license tier is `noderiv` or `unknown` must have its license carve-out in the bucket policy (decision 8), and a declared product file over 1 GiB must come from a runner that sends the signed checksum (decision 3).
   The switch is a secret that only the owner sets, and a flag test keeps it out of every table of `backend/wrangler-sccn.toml`.
   Any other job uploads its product to the results bucket, and today's copy moves it into the R2 derivative bucket, which is never public.
2. **Where.**
   A direct job's public files are at `s3://nemar/{dataset}/nemar-derivatives/{folder}/{path}` (staging: `nemar-dev`), a sibling of the dataset's `zarr/`, `objects/`, `qa/` and `version/` prefixes and never inside the serving copy.
   From the signals release (ADR 0176) on, the recipes write every runner fact, the device facts and every thread count and pin, into one private file per job, `desc-{label}_runner.json`, which goes whole to the private R2 records bucket at `derivative-records/{dataset}/{folder}/`, where administrators read it, and which no other file names by its digest.
   `derivative.json` names the source dataset's license and carries an attribution sentence; its public form is in S3 and its full form in the records bucket.
   The folder is `{recipe}_{recipe_version}_v{version}_{input}_{job_id}`, derived from the stamp's columns and the job id, never stored and never reused: a rerun is a new folder.
   `{version}` is the dataset version without its leading `v`, so the folder names the version as its tag and Digital Object Identifier (DOI) do, with one `v` (`nemar-floor_1.0.0-b5_v1.0.3_zarr_job_...`): a stamp stores `v1.0.3`, a folder never reads `_vv`, and a version that still starts with `v` after the strip is refused.
   A job id in a public folder name grants nothing: it opens no route and signs nothing.
   The key (ADR 0123 decisions 2 to 4 and 7, with their amendments) stays the derivative's identity, its deduplication and the name in every quality URL.
3. **Addresses.**
   The store is two prefixes: `{dataset}/nemar-derivatives/` in S3 and `derivative-records/` in the records bucket.
   The only addresses signed into them are presigned PUTs of a job's own product files, at its own folder under either prefix, each valid one hour and issued until that job's `complete`, by signer functions that accept no other key.
   For a runner whose version is at or above `CHECKSUM_RUNNER_VERSION`, every such address also signs `x-amz-checksum-sha256`, the base64 of the Secure Hash Algorithm 256 (SHA-256) digest the job declared for the file, so S3 refuses a body with another digest; the constant stays null, and no runner is offered a signed checksum, until a runner release whose launcher sends the header (plan card NP3).
   (Amended 2026-12-26, below: it is launcher `0.2.0`.)
   Before any address of an outputs request is signed, the stamp's `product_signed_until` is raised to that address's expiry when it is later, so it always covers the last address issued.
   No read address into either prefix is signed; the Worker's own reads are requests it signs and sends itself, and the records bucket's other prefixes keep the signed addresses that ADR 0118 and ADR 0148 give them.
   This supersedes, for direct products, ADR 0123 decision 1's location (`d/` and the key) and the amendment of 2026-11-17's "no address into the derivatives bucket is ever signed", both of which still hold for the R2 derivative bucket.
4. **Keying waits, and storing verifies by hash, then publishes.**
   A direct job is keyed only after `product_signed_until` plus 15 minutes, when no address it was given can still write.
   Its row is stored only when every file has the manifest's size and SHA-256 digest, its folder and its records prefix hold nothing else, and the Worker has written both descriptions.
   An S3 file uploaded with a signed checksum is checked by a HEAD in checksum mode, which returns the digest S3 verified at upload; every other file is read back and hashed.
   A file larger than one pass's 256 MiB read budget is hashed alone, in a pass of its own.
   A difference fails the row `upload_mismatch`, and its objects are left to decision 6.
   For a checked version, every public `.json` and `.tsv` file is also checked for a runner fact before the row is stored; one found fails the row and deletes its S3 objects in the same pass.
5. **Copies and legacy rows.**
   A job that uploaded to the results bucket is copied, as today, into the R2 derivative bucket at `d/{key}/`.
   An administrator's relocation moves a stored `d/` row into S3: each object is copied as it is and checked, and the old objects are deleted.
   It refuses a row whose recipe version the public-view contract does not list, and a row of a checked version whose files hold a runner fact; a nemar-floor `1.0.0-b5` row is copied unchecked.
   The listing and these checks are all that gates a relocation: it never reads `COMPUTE_PRODUCT_DIRECT`, so listing a version lets an administrator move its stored rows into the public bucket while that switch is off.
   Every call of a relocation re-checks that the dataset is still pipeline-eligible, and refuses with `not_eligible` when it is not; for a `noderiv` or `unknown` dataset it also requires the license carve-out (decision 8), and refuses with `license_carveout_missing` only when that carve-out is absent.
   Such a dataset's row is relocated like any other and stays private.
   A row whose objects are still under `d/` is never promoted and never public; a relocation is the only way it reaches S3.
6. **Orphans, and deletion by version.**
   A direct product that never becomes a stored derivative is deleted from S3 and from the records bucket by the daily pass, 7 days after its job ended.
   A product that no sync has examined is never deleted, only counted and warned about.
   The `nemar` bucket is versioned (ADR 0012), so the store deletes a derivative object in S3 by version id: it lists the object versions under the folder and deletes each one, delete markers included, so a deleted derivative leaves no noncurrent copy behind.
   No lifecycle rule backs this up.
   ADR 0012 decision 3 tags archive objects `nemar-kind=archive` and expires their noncurrent versions bucket-wide, because an archive is rewritten at one key on every build.
   A derivative folder is written once per job and never reused, and every delete the store makes is by version id, so a kept folder's only noncurrent versions are the earlier bodies of a retried upload.
   No one can read those publicly, because the public statement grants `s3:GetObject`, which reads only the current version, and production keeps the store whole anyway (ADR 0174).
   A noncurrent-version rule would never reach an orphan, whose files are current versions.
   And tagging would need every launcher to send `x-amz-tagging`, which no runner before the checksum release (plan card NP3) could, `s3:PutObjectTagging` for the Worker's key, and a hand merge into the bucket's lifecycle document, which every write replaces wholesale.
7. **Public, as the Zarr serving copy.**
   The bucket policy makes a folder public with its dataset and keeps it off while the dataset is private: ADR 0145's carve-out covers `{bucket}/{id}/*` with no change.
   A direct job's files that are not yet stored, half verified or orphaned, are publicly readable by anyone who has their address, unless a carve-out covers them, and nothing lists or advertises them.
   A decided orphan's files stay readable until the first daily sweep after its 7 days; a product that no sync has examined is never deleted (decision 6), so its files stay readable by address indefinitely.
   The public host, decided in its own ADR ([ADR 0178](0178-the-public-derivative-host-is-the-zarr-hosts-twin-and-lists-only-stored-derivatives.md), plan card D5), redirects plain reads to S3 as the Zarr host does and lists stored rows only, never a row of a `noderiv` or `unknown` dataset.
   A `canary` derivative is public, labeled beta (the owner's decision of 2026-12-26, [ADR 0174](0174-in-production-a-stored-derivative-is-kept.md)'s amendment; until then, unreviewed).
   In production nothing expires a stored derivative (ADR 0174).
8. **A derivative of a dataset that is not public is never public.**
   Nor is a derivative of a dataset whose license tier is `noderiv` or `unknown`: for each such public dataset the bucket policy carves out `{bucket}/{id}/nemar-derivatives/*`, an entry kept current at every policy write and every change of the tier (an amendment of ADR 0145, plan card POL1), so its derivatives are stored in S3 like any other and are not publicly readable.
   Measured read-only in production on 2026-12-10, 44 public datasets need such an entry (26 `noderiv`, 18 `unknown`); at about 50 bytes each, not compacted, they take about 2.2 KB of ADR 0145's headroom.
   At the cap the dataset carve-outs come first, and the derivative entries take whatever room is left.
   When the exact derivative entries do not fit, a write replaces them all with one closed entry, `{bucket}/*/nemar-derivatives/*` (written `arn:aws:s3:::{bucket}/*/nemar-derivatives/*`), which makes every derivative folder private, logs `[bucket-policy:derivatives-closed]` and alerts at most once a day; the next write that fits restores the exact entries.
   A write is refused only when the dataset carve-outs and the closed entry together exceed the cap: a change of tier is never refused, and no derivative is taken down.
   ADR 0145's create-route headroom check counts the derivative entries as that one closed entry.
   Five checks hold this: the eligibility predicate at dispatch; the predicate and, for those two tiers, the license carve-out again at the outputs request; the predicate again at the row's insert; the predicate and the license carve-out at every call of a relocation (decision 5); and the bucket policy's carve-outs, the dataset's added on every transition away from public.
   A private-tier or embargoed dataset is private, fails the predicate and is never dispatched.
   A dataset's deletion deletes its derivatives' objects, every version of them (decision 6), except the folders of `published` rows, and keeps the dataset's carve-out while such a row remains.
   (Amended 2026-12-11, card D8, below: how the deletion reaches every version, and that a published row keeps its records too.)
9. **References.**
   No product byte changes.
   Every reference inside a product is relative to its folder.
10. **Derivative signals are reserved now and decided later.**
    A derivative signal is one object per recording, beside the recording's other product files, named `{recording stem}_desc-{label}_{suffix}.bzx`.
    It is a ZIP archive holding exactly one biosig-zarr store, every entry stored uncompressed, so a reader reaches any chunk with HTTP `Range` requests after reading the archive's central directory.
    Everything else about signals is decided in their own ADR (ADR 0176, plan card SIG0), and multipart upload, which a large signal needs, comes with that ADR; until then one PUT carries at most 5,000,000,000 bytes.
11. **nemar-floor `1.0.0-b5` is published as it was made, and runner facts are hidden from the signals release on.**
    Every nemar-floor `1.0.0-b5` product (waves 0, 1 and 2, and any other floor `1.0.0-b5` run) is published as it was made, its thread counts and the runner's facts included, with every hash valid, because it comes from NEMAR's own workstations.
    The rule that keeps runner facts out of public files applies from the signals release (ADR 0176) on, through the runner file of decision 2 and the check of decision 4.
    A nemar-ica product made before that release is never public and never relocated.

## Consequences

- The results quota claim still counts a direct product's bytes, though they never sit in the results bucket: the claim is unchanged, so a person's share and the platform total count a product as before.
  (Amended 2026-12-10, card SIG1c, below: a direct product's files leave the claim.)
- From a job's end to `stored` is about 75 minutes: keying waits out the last address's hour and the 15-minute margin, then the next sync verifies and publishes the product, with no copy; while the storing crons are off, that sync is an administrator's.
- S3 storage, requests and egress are the Open Data bucket's, at list prices $0.023 per GB-month stored, $0.005 per 1,000 PUTs, $0.0004 per 1,000 GETs and $0.09 per GB of egress, the same exposure the Zarr serving copy has; the Open Data program's sponsorship may cover them.
- Until a runner release sends the checksum, every file is read back and hashed, which costs a GET and its egress per file, and a job with a product file over 1 GiB is not direct.
- Until the signals release only nemar-floor `1.0.0-b5` goes direct, and its public files carry the runner's thread counts and device facts; every other recipe version, nemar-ica `1.0.0-b5` included, is stored by today's copy and stays private.
- The R2 derivative bucket keeps only legacy `d/` rows, until each is relocated or taken down, and rows copied from the results bucket; the copy code stays as the rollback path.
- The Worker's Amazon Web Services key, which already signs dataset uploads, now also signs derivative PUTs and deletes derivative versions, so it needs `s3:ListBucketVersions` and `s3:DeleteObjectVersion` on the bucket, which the IAM (Identity and Access Management) check before the switch is set covers; each address names one key and lives one hour, and a leak of that key is a derivatives event too.
- A failed or orphaned direct product of a dataset the policy leaves public is readable by its address until the first daily sweep after its 7 days, and a product that no sync has examined stays readable by its address indefinitely (decisions 6 and 7).
- A `noderiv` or `unknown` public dataset costs one explicit, uncompacted entry of the bucket policy, about 50 bytes; the 44 of 2026-12-10 take about 2.2 KB under the 20,480-byte cap (ADR 0145), and when the entries no longer fit every derivative folder closes instead of a write failing (decision 8), until the lasting policy design that ADR still owes replaces the deny-list.
- A derivative's public bytes are reachable without NEMAR's host, so the host's labels and listings are discovery, not access control: what is public in S3 is public by the policy already.
- A dataset's size statistics and its import checks list only `{id}/objects/`, so derivative bytes count toward neither.

## Amendment 2026-12-10 (plan derivative-store-direct, card SIG1c): a direct product leaves the results quota claim

The first consequence above, that the results quota claim still counts a direct product's bytes, is replaced.

- **What the claim counts.** The claim of an outputs request (`CLAIM_RESULTS_BYTES_SQL`) counts the bytes the results bucket will hold: the launcher's four files and every output signed into that bucket.
  A direct job's product files, signed into the public store or the records bucket, are not claimed, so they count toward neither a person's share nor the platform total.
  A job whose product goes to the results bucket (the switch off, or any condition of decision 1 not met) claims every byte, as before.
- **Why.** The claim bounds what the results bucket holds for its retention, and a direct product is never there.
  Counting it would refuse the signals release outright: one generation of the floor's signals is about 5.15 terabytes (TB), 4.7 times the default policy's platform total of 1,024 GiB (ADR 0176 decision 11).
  A direct product is bounded instead by its job's byte bound, which the outputs route still enforces on the whole declaration (`results_too_large`), and is kept in production by ADR 0174.
- **The job's byte bound.** For a job of a recipe that writes derivative signals, on the Zarr input, the bound is the policy's `resultLimits.maxJobBytes` plus the `int16` level-0 bytes of its dataset's electroencephalography (EEG) stores (the sum of `n_channels * n_samples * 2` over the serving index's EEG stores), read at dispatch from the index the job's memory is sized from (ADR 0163).
  The dataset's part is kept on the job's stamp (`compute_pipeline_stamps.signal_bytes`, migration 0201), never on `compute_jobs`, and the policy's part is read when the bound is used.
  An index that does not state every store's size cannot bound the job, so such a job is not dispatched: its stamp ends `refused` with the word `index_unsized`.
- **A signal goes direct only with a signed checksum** (ADR 0176 decision 8): a declared `.bzx` from a launcher below `CHECKSUM_RUNNER_VERSION` sends the job to the results bucket whatever its size, a replay without the checksum is refused `bad_state`, and the store verifies a `.bzx` by one HEAD in checksum mode, never reads it, and does not count it against a pass's read budget; a HEAD that names no digest fails the row `upload_mismatch`.
- **The runner's disk.** A job holds its whole product on the runner's disk before uploading it.
  A runner's claim may state `free_disk_bytes`, its disk for products: its capacity, not what is free after the jobs it already holds.
  Such a claim is handed a job only while that job's byte bound and the bounds of every job the runner holds (each claimed job that is not over, as cores and memory are held against its registration) fit in it; a claim without it is handed jobs as before.
- **What this costs.** Direct products are no longer bounded in total by the policy: nothing but each job's bound, the daily dispatch cap and the owner's switch limits how much a run of the pipeline writes into the store.

## Amendment 2026-12-11 (plan derivative-store-direct, card D8): how a dataset's deletion reaches every version

Decision 8's last sentence, a dataset's deletion deletes its derivatives' objects, every version of them, except the folders of `published` rows, is carried out in three steps.

- **The current objects are plain-deleted at the deletion.**
  The deletion's delete of the dataset's objects (`deleteDatasetObjects`) still plain-deletes every current object under `{id}/nemar-derivatives/`, sparing the folders of `published` rows.
  That makes the objects unreadable at once, before the deletion drops the dataset's carve-out (and before a `noderiv` or `unknown` dataset's derivative entry goes with its row), and the delete markers it leaves in the versioned bucket hide nothing from the purge below, which lists versions and delete markers alike.
  The same deletion records, in the D1 batch that removes the dataset's stamps, that the dataset owes a purge: an audit row that keeps the latest expiry of an address its stamps were handed, so the purge waits until no upload under one can land.
- **A bounded purge then deletes every version and delete marker by version id.**
  The daily pass and a manual sync (never the storing tick), within their delete budget, the 60-second request bound of decision 6 and a working budget of their own, delete every version and delete marker under `{id}/nemar-derivatives/`, of every key in a folder or not, and every object under `derivative-records/{id}/` in the records bucket, and clear the record once both are empty.
  A dataset whose id a dataset row holds again is never purged.
- **Published folders keep their public objects and their private records.**
  The public folder `{id}/nemar-derivatives/{folder}/` and the records folder `derivative-records/{id}/{folder}/` of each `published` row (a legacy row's would-be folder included) are never touched, so a published derivative stays readable and its full description stays readable to administrators.

The rest of `{id}/` (`objects/`, `zarr/`, `qa/` and `version/`) is outside this amendment: its noncurrent versions stay behind the deletion's delete markers, as before this plan.

## Alternatives considered

- **The R2 store behind a gated host:** every public byte would pass through the Worker, where the Zarr host redirects plain reads to S3 because Cloudflare's terms restrict proxying large files at scale on a non-Enterprise plan; the S3 mirror serves derivatives exactly as the Zarr copy is served.
- **A public R2 bucket:** R2 has no bucket policy, so it cannot keep a private or later-private dataset's derivatives off.
- **Send `noderiv` and `unknown` datasets to the results bucket and the R2 copy:** a second store for a few dozen datasets, whose rows a relocation could never move; one carve-out entry each keeps them in the one store, private.
- **A folder named by the key:** the key is known only once the run's record is read, after the upload, so the upload would have to happen in two phases.
- **Upload, then rename:** neither store renames an object, and a rename is a copy, which this decision removes.
- **Keep the copy:** every byte written twice and hours of copying for a large product, for nothing the direct path lacks; the copy stays only as the rollback path.
- **Redact the public copies and rewrite their digests:** a removed value is recovered from any digest that covered it (`plan_hash` and the records' content digests), and those digests then no longer verify.
- **A tag-filtered lifecycle rule as a backstop (ADR 0012 decision 3's pattern):** a derivative folder is written once and deleted by version id, so its only noncurrent versions are a retried upload's earlier bodies, which are not public and are kept, a noncurrent-version rule never reaches an orphan's current files, and tagging would need an `x-amz-tagging` header no runner sends before the checksum release, `s3:PutObjectTagging` for the Worker's key and a hand merge into a lifecycle document that every write replaces wholesale.
- **Decide signals now:** decision 10 reserves their form so the first direct uploads need not wait; the rest needs measurements and multipart upload, which belong to their own ADR.

## Receipts

- Read on nemar-cli `dev` at `c5d314af`: `backend/src/services/s3.ts` (`s3OptionsFromEnv`, `generatePresignedPutUrls` and its one-hour default, `deleteDatasetObjects`, which deletes the whole `{id}/` prefix); `services/bucket-policy.ts` (the `NotResource` carve-outs `{bucket}/staging/*` and `{bucket}/{id}/*`); `routes/zarr-data.ts` (its header: the 302 to S3 before any database read, and why the bucket policy is the enforcement); `services/compute-outputs.ts` (its header: the quota claim, one-hour addresses, none after `complete`); `services/compute-s3.ts` (`COMPUTE_UPLOAD_SECONDS`, 3600); `services/compute-derivatives.ts` (its header, `derivativeSql`, the eligibility predicate in the row's insert); `services/compute-pipeline-eligibility.ts`; `shared/compute-recipes.ts` (`RECIPE_PRODUCT_OUTPUT_PREFIX`, `product/`); `shared/license-tiers.ts`; `backend/wrangler-sccn.toml` (the compute buckets and `S3_BUCKET`).
- ADR 0118 decision 7, ADR 0121 (a workstation holds no storage credential, so an upload address stays one file of one job), ADR 0123 with its amendments, ADR 0137 decision 7, ADR 0145, ADR 0148 decisions 3 and 9, and ADR 0174 (a stored derivative is kept in production).
- Plan derivative-store-direct, cards D1, D2, D5, D6, NP2, NP3 and POL1, for what is built; the launcher's indifference to an address's host is the plan design note's reading of nemar-process.
- Measured: staging's `nm099996` floor `1.0.0-b5` product, 41 objects and 572,600 bytes.
- Measured read-only in production on 2026-12-10: 44 public datasets whose license tier is `noderiv` (26) or `unknown` (18), each needing one derivative entry of about 50 bytes, about 2.2 KB of ADR 0145's headroom, not compacted.
- Nothing else here was measured: the prices are list prices as the plan states them, and the 75 minutes is computed from the one-hour addresses and the 15-minute margin.

## Amendment (release provenance)

A newly stored derivative made by a verified, policy-bound pipeline release names its provider, release label and manifest SHA-256 under `GeneratedBy.release` in both descriptions.
Older derivatives name their image digest alone, and relocation carries forward the provenance originally recorded.

## Amendment 2026-12-26: launcher 0.2.0 is offered signed checksums, and no checked version is listed yet

**The checksum.**
`CHECKSUM_RUNNER_VERSION` is `0.2.0`, the launcher that nemar-process has released since `v0.1.11` and the first that sends the header, which is the release decision 3 waited for.
Without it no Zarr job of a recipe that writes signals could go direct, because a signal does so only with a signed checksum (the amendment of 2026-12-10).
Only an address into the store (the two prefixes of decision 3) names the checksum.
An address into the results bucket names none, so a job whose product is copied uploads as it did before, and nothing changes while the owner's `COMPUTE_PRODUCT_DIRECT` is not exactly "1".

**The versions.**
The contract's list of checked versions (`SEPARATED_RECIPES`) stays empty.
A real nemar-floor `1.0.0-b7` product, a Zarr run of two public recordings with its signals, passed the check on every public `.json` and `.tsv` file; its text files are the fixture `test/fixtures/derivative-public-view/nemar-floor-b7/`, which a test holds to the check.
`1.0.0-b7` is still not listed, because both recipes move to `1.0.0-b8` before any product goes direct, and a listing is not inert: a relocation is gated by the listing and its checks and never by `COMPUTE_PRODUCT_DIRECT` (decision 5), so it would let a stored `1.0.0-b7` row become public at once.
A version is listed in a change of its own, on the evidence of a real product of that version.

**Not measured.**
That Cloudflare R2 accepts the signed checksum on the private runner file's address into the records bucket (its release notes say its S3 interface takes a SHA-256 checksum on a `PUT`), and that S3 answers a real launcher's signed `PUT` as the test stand-in does.
One direct job on staging shows both before the owner sets the switch in production.
