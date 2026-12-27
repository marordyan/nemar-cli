# Changelog

What each release actually changed, for someone deciding whether to upgrade or trying to
explain a behavior change after the fact.

**Why this file exists.** The GitHub Release for every tag is generated from merged pull
request titles (`--generate-notes`, in `.github/workflows/auto-tag.yml`), which is accurate
and routinely misleading. Work that lands as one epic merge collapses into a single bullet,
and that bullet carries the epic's name rather than the name of the thing that changed; a
security fix found mid-epic gets no bullet at all. So the generated list stays the index of
what merged, and this file says what it meant.

Newest first. Dates are the tag's publication date, UTC. Backfilled from 0.9.16 onward;
earlier releases are described only by their generated notes.

## 0.10.82 - 2026-12-26

Release 0.10.82 (#1509, #3354, #3355, #3356, #3357, #3358, ADR 0150, ADR 0194, ADR 0196).
A download from a dataset with many files is answered faster and for far less processing time.

**Downloading files from data.nemar.org.**

- A request for one file no longer reads the version's whole file list.
  It reads a small index of the list, kept in Cloudflare's cache and built in the background once the list itself is cached, normally from the second request (#3354, ADR 0150).
  On staging, with a list of 102,535 files, the median processing time of a request went from 428 ms to 4 ms and the median response from 803 ms to 232 ms.
- The answers are the same, and a private dataset is refused before the index is read.
  File lists under 256 KB are read as before.

**Storage.**

- The daily job now deletes the staged copy of a dataset 14 days after its publication, each file only once its public counterpart answers for it (`PREPUBLISH_CLEANUP_ENABLED`, turned on by the owner, ADR 0194).
  The version zips under `archives/` go without one, because a publication never copies them, and a dataset of many thousand files takes weeks.
  A deleted file can be brought back for 30 days.

**Wording.**

- A dataset that is not public yet is called "pre-published" in the documentation; the CLI, the API and GitHub go on saying "private" (#3358, ADR 0196, [Pre-published datasets](https://docs.nemar.org/platform/pre-published-data/)).

**Deploy note.**

- No migration.
- To turn the index off without a deploy, set the Worker secret `MANIFEST_PATH_INDEX_DISABLED` to `1`; delete the secret to turn it on again.

## 0.10.81 - 2026-12-24

Release 0.10.81 (#3338, #3343, #3346, #3347, #3349, ADR 0195).
A publication from `prepublish/`, and the move of a private dataset there, copied one group of files after the other, which takes hours for a dataset of 100,000 files and more than a day for one of tens of terabytes.
This release copies in many lanes at once, carried by a queue.
No check of a copied file was given up, and CLI 0.10.80 works with it unchanged.

**Publishing a dataset stored under `prepublish/`.**

- The files are checked, copied and locked in up to 32 lanes at once, and closing the terminal no longer stops the copying: `nemar admin dataset publish approve <id> --resume` finds it done or joins it (#3346, migration `0215_copy_lanes.sql`).
  A small dataset is still copied within the approval's own call.
- `nemar dataset publish status` shows how far the copying is, and says when nobody has worked on it for some minutes (#3346).
- A failure that does not pass by itself ends the approval with its reason at once.
  One that may pass is tried again for some minutes before it is told, and ends the approval after three such stops without progress (#3346).
- When the copying ended more than 10 minutes before the approval goes on, the files are looked at once more, so that what an earlier upload session changed since is published too (#3346).

**Moving a private dataset.**

- `nemar admin storage migrate <id>` copies in the same lanes; the lanes go on when the command is cut off, and running it again joins them (#3346).
  Every file is still compared with its source on every pass, and nothing is locked.
- `--rollback` asked for during the copying ends it first, which takes two minutes at the most (#3346).
- Deleting the old files asks GitHub for the recorded place once a call and no longer for every 50 files, which used up the hourly limit that all of NEMAR shares (#3346).
- The administrators are mailed when a lane finds `prepublish/` open to strangers (#3346).

**Cost.**

- Statistics and import queries read a dataset's own publication requests and no longer every published one: the largest of them read about 900,000 rows a run, nearly half of all rows read in production (#3347, #3349).

**Deploy note.**

- The queues `nemar-copy-lanes` and `nemar-copy-lanes-dlq`, and for staging `nemar-copy-lanes-dev` and `nemar-copy-lanes-dev-dlq`, have to exist before the deploy; they do since 2026-12-24.
- Going back to 0.10.80 loses no data, but the lanes stop, because that Worker acknowledges their messages without doing them.
  Run `approve --resume` or `migrate` again: it goes on from the first file, one group after the other, and skips what is there.
  An approval that stood in its lock step has to be started again with `--resume`, because 0.10.80 does not know its continuation.
  Turns that are at work may go on for some minutes.
- No switch goes on with this release.

## 0.10.80 - 2026-12-23

Release 0.10.80 (#3318, #3334, #3335, ADR 0194).
The bucket policy names every private dataset and AWS caps it at 20,480 bytes, so new deposits and publications were about to be refused (#2497, #3209).
This release adds one private prefix, `prepublish/<id>/`, for data that is not published yet, and what is needed to publish from it and to move existing private datasets there.
New deposits are stored as before until the owner sets `PREPUBLISH_DEPOSITS_ENABLED`, which this release sets nowhere.
Until the policy has the `prepublish/*` entry, each write of it needs 34 bytes more than before: with less than 66 bytes free, creating a dataset, a sandbox one included, and taking one offline are refused.

**Storage of unpublished data.**

- `datasets.storage_location` records where a dataset's data is, and one helper builds every key from it (#3325, migration `0212_storage_location.sql`).
  Every existing dataset keeps its keys.
- With the switch on, a new deposit is stored under `prepublish/<id>/` and adds nothing to the bucket policy; its credentials list only its own prefix, and it needs CLI 0.10.80 (#3328).
- Publishing such a dataset copies it to `<id>/`, verifies and locks each data file, and points git-annex there, in a new approval step, `s3_promote`, that can be stopped and resumed (#3329, migration `0213_dataset_promotions.sql`).
- A daily job deletes the staged copy 14 days after publication once the owner sets `PREPUBLISH_CLEANUP_ENABLED`; until then it only counts (#3330).
- `nemar admin storage migrate <id>` moves one existing private dataset and then drops its policy entry; it is a dry run without `--apply`, and `--rollback` takes it back (#3333, migration `0214_dataset_migrations.sql`).

**Changed for everybody.**

- `nemar dataset push` with data to send needs a sign-in, and a refusal of upload credentials is final: AWS keys from the environment are used only when the server gave no answer and still names the place.
  With no data to send it pushes git only (#3328).
- A version DOI is no longer minted for a dataset that is not public (#3328).
- Every bucket-policy write adds the `prepublish/*` entry, and a rewrite puts back entries of private datasets that an overlapping write removed, or tells the administrators (#3328, #3333).
- Upload access to a private dataset stored at `<id>/` is refused (`dataset_storage_not_private`) while the bucket policy has no entry for it (409) or cannot be read (503); a missing entry is mailed to the administrators (#3318).
  While its publication is under way the answer is 503 `dataset_being_published`, without a mail.
- `nemar dataset push` uses AWS keys from the environment for a dataset that is not public only when the server says that its storage takes uploads now (`for_upload` and `accepts_uploads` of `download-credentials`) (#3318).
- A direct publish, and a restore, is refused before anything is changed when the bucket policy has no room for it, or none to take it back: with less than 34 bytes free while the policy lacks the `prepublish/*` entry (#3318).
  The administrators get a mail of its own about it.
- Deleting a dataset keeps its policy entry when some of its objects could not be deleted (#3325).
- File names given for an upload are validated more strictly (#3331).

**Deploy note.**

- Before the deploy, see that the bucket policy has at least 66 bytes free, and make `nemar admin storage policy rewrite` its first write afterwards.
- Follow "The order of everything from section 7 on" in `.context/sts-policy-canary-runbook.md`: merge nemarDatasets/.github#194 right after the Worker is live, and turn no switch on and move no dataset before that and before its other steps have passed.
- Once any dataset's `storage_location` is not `public`, do not roll the Worker back to 0.10.79.
- The 60-day window for unpublished data (#3324) is not in this release.

## 0.10.79 - 2026-12-18

Release 0.10.79 (#3269).
The epic's changes landed through `feature/epic-0.10.79`; it carries `dev` at 0.10.79-dev2 (#3292) through the merge #3294, and the seam review's fixes.
It adds read and write tiers and an owner attestation to dataset collaborators, a production runner feed and the untagged-merge sweep's re-dispatch, behind two new owner switches that this release sets nowhere, and moves the availability report sweep out of the daily tick that it was killing.

**Collaborators.**

- Adding a collaborator records the dataset owner's attestation (who, when and which text version), and a collaborator is granted read (the default) or write access; uploading needs write access and the person's own service access (#3274, migration `0211_collaborator_attestation.sql`).
  `nemar dataset invite` and `approve` take `--access` and `--attest`, and the new `nemar dataset collaborator-access` changes a collaborator's tier; a same-tier re-invite refreshes the attestation.
  An invite, approval or tier change without the current attestation is answered 400 `attestation_required`, so a CLI older than 0.10.79 can no longer invite, re-invite or approve collaborators (deny, remove and list still work): upgrade first.
- A collaborator's role on the dataset's GitHub repository follows their tier: read gets `pull` and write gets `push`, on invite, approval, a tier change and the admin reconcile (#3279).
  `nemar admin users collaborations <username> --apply` repairs direct roles and reports demotions and the elevated roles it keeps; a GitHub refusal is audited as owed.
  Existing grants were all written with write access; converting them is an owner step after the deploy (below).

**Sign-in and keys.**

- Sign-in, email-change and email-verification codes and ORCID link intents expire at their stated time instead of at the next UTC midnight (#3270); migration `0209_auth_expiry_format.sql` normalizes the stored values.
- Stored session and device sign-in address hashes are keyed (an HMAC under a key derived from the Worker's secret), and migration `0210_clear_unkeyed_ip_hashes.sql` clears the earlier, reversible hashes (#3271).
- `nemar auth keys` flags live keys that share a name, and `nemar auth login` says so when the key a device login just stored shares its name with another live key; nothing is revoked automatically (#3275).

**Data plane.**

- `data.nemar.org/<id>/<version>/records.json` carries a strong content ETag, answers a conditional request with 304, and is held at the edge for an hour under the resolved version tag (#3287).
  An S3 refusal, throttle or server error is an uncached 503 with `Retry-After`; a records file over 32 MiB streams without an ETag.
  Cloudflare's edge compression can add a `W/` prefix to the ETag, so a client comparing hashes strips it.

**Compute.**

- `nemar admin compute pipeline run <recipe> --executor runner --eligible` dispatches the promoted release's eligible Zarr datasets up to the runner pool's free live slots, and the dry run lists each with its sized memory; a dataset whose serving index cannot be sized is skipped before any claim (#3272).
- A production runner feed on its own trigger, `10,40 * * * *`, fills the runners from that eligible queue every 30 minutes, at most 10 jobs and 16 candidates a tick (#3281, ADR 0121 amended).
  It reads and writes nothing unless `COMPUTE_RUNNER_FEED_ENABLED`, `COMPUTE_ENABLED` and `COMPUTE_RUNNERS_ENABLED` are all exactly `"1"`; `COMPUTE_RUNNER_FEED_ENABLED` is the owner's new switch, set nowhere in this release, and a cron runner dispatch with the feed off is refused as `runner_feed_off`.
  Its computed bound, 937 D1 queries of the 1,000 one invocation allows, is for the one automatic runner recipe there is; a second needs its own budget decision.
- A runner interruption is the platform's failure, not the dataset's (#3291, #3293): a runner service stop ends its stamp as `runner_interrupted`, other declared platform details as `platform_failure`, and after an interruption or `runner_lost` automatic dispatch waits an hour before the same tuple; five such stamps (interruptions or lost leases) hold it from the feed and `--eligible`, and an administrator can still dispatch it with `--dataset`.
  The pipeline grid (`nemar admin compute pipeline status`) shows interrupted runs as `I` and held tuples as `H`.
  Deploy this Worker before admitting the next runner release.
- A Zarr source check whose `.gitattributes` tree listing GitHub truncated is unverifiable (tried again, no stamp) instead of a mismatch counted against the dataset (#3288).

**Daily jobs and dataset repositories.**

- A daily production sweep reports a published dataset whose merged pull request left its version untagged, one `pr_merge_untagged` audit row per untagged merge each run finds (#3228, #3296, ADR 0189 amended).
  With the owner's new switch `PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED` exactly `"1"`, set nowhere in this release, it re-dispatches the release step at most twice per merge and five times a run, and only while the merge is still `main`'s head; every such dispatch can mint a version DOI that cannot be withdrawn.
- No daily `0 3 * * *` invocation had finished since 2026-12-13; those of 2026-12-17 and 2026-12-18 died of `exceededMemory` (128 MB) with their last jobs in flight (#3300, #3301).
  The availability report sweep now runs on its own trigger, `50 3 * * *`, reads each version manifest once and holds only the listed objects it compares; a manifest over 12 MiB is refused unread as `manifest_too_large`, and a report over 4 MiB is refused unwritten as `report_too_large`, both stamped only as attempted and retried after the untried datasets.
  Every manifest read of the daily jobs is capped at 12 MiB with a 30-second timeout, the manifest integrity sweep checks presence with a `HEAD`, and the Zarr fidelity sweep stamps its attempt before its first read and bounds every fetch to 10 seconds.
- `nemar admin dataset doctor fix --apply --json` prints only its JSON document (#3284).
- `scripts/strip-per-repo-workflow.ts` legacy mode pages the whole catalog (it saw only the first 200 datasets) and exits with an error when the listing comes up short (#3282).
- The identifier scanner's startup no longer depends on installed packages, so the live workflow can run it with `bun run --no-install` (#3290, #3292).

**Internal.**

- zod 4 everywhere, one copy, with `@asteasolutions/zod-to-openapi` 8.5.0 and `@hono/zod-validator` 0.9.1; the OpenAPI document no longer depends on module load order (#1316, #3306).
  A validation 400 still carries `error.issues`, now with zod 4's messages and codes (`invalid_value` where zod 3 said `invalid_literal` or `invalid_enum_value`), and the CLI shows the first issue as before.
  A date-time offset without a colon or with the hour only (`+0100`, `+01`) is refused, and `.int()` takes safe integers only.
- Dataset versions are typed as tag (`v1.2.3`) or bare (`1.2.3`) at the shared contract, and the hand-written conversions are gone, with no behavior change (#3157, #3304).
- CI reads nemar-process at one pinned commit (`test/fixtures/nemar-process-pin.json`) (#3260, #3278); dataset workflow parity on a pull request skips authoring files it does not change (#3154, #3273); a shared account-copy key not yet mirrored on the website is reported as pending, and fails only a pull request into `main` or a strict run (#3285).
- The derivative store's tests are type-checked (#3244, #3277); the compute ledger race tests carry measured time budgets (#3245, #3283); eight more re-pull test headers claim only what a mutation proves, and the settle loop checks the token deadline before each read (#3286, #3295); a dead Miniflare's workerd logs how it ended (#2332, #3297); the signed v0.1.16 CUDA image's manifest is pinned against the frozen recipe table (#3251, #3276).
- No change: the sign-in rate limit for visitors the website acts for stays keyed on each visitor's own address, with the reasons recorded in ADR 0098 (#1354, #3289).

**Deploy note.**

Three migrations, `0209_auth_expiry_format.sql`, `0210_clear_unkeyed_ip_hashes.sql` and `0211_collaborator_attestation.sql`, run before the Worker switches.
`backend/wrangler-sccn.toml` adds the production triggers `10,40 * * * *` (runner feed) and `50 3 * * *` (availability report sweep) and sets no switch: `COMPUTE_RUNNER_FEED_ENABLED` and `PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED` stay out of it, pinned by `backend/test/compute-switches-flag.test.ts` and `backend/test/pr-merge-tag-sweep-switch-flag.test.ts`.
This API reaches production before website 0.2.52, which carries the collaborator attestation and access choice and promotes right after it (owner decision of 2026-12-18), because 0.10.78 drops the new `access` and `attestation` fields and grants write.
Until 0.2.52 is live, an invite from the nemar.org form is refused with `attestation_required`, shown as "Invite failed: " followed by the sentence "Adding or changing a collaborator needs the dataset owner's attestation, which this client did not send. Update your NEMAR client, then confirm the attestation."
Nothing is granted.

The owner's steps after the deploy:

- Clear the last unkeyed address hashes: a few minutes after the deploy ends, run the two statements in the header of `0210_clear_unkeyed_ip_hashes.sql` with the time they are run (UTC) as the cutoff, since the old Worker's isolates can write unkeyed hashes after the migration.
- Convert the existing collaborator grants: every existing grant holds write access, so the owner reviews the counts and moves them to read, keeping recent uploaders on write.

## 0.10.78 - 2026-12-18

Release 0.10.78, the release that decouples nemar-cli from nemar-process (#3216).
The epic's changes landed through `feature/epic-0.10.78`, merged into `dev` as #3252; it carries 0.10.77 through #3248 and the seam review's fixes.
After this release a new nemar-process image reaches dispatch through `nemar admin compute release admit` and `promote`, with the image placed on every runner host, and with no nemar-cli release and no hand-edited registry.
Until the owner promotes a release, every run uses the frozen `1.0.0-b7` values and `COMPUTE_RUNTIME_IMAGE` exactly as 0.10.77 did, so dispatch changes nothing at the deploy.

**Pipeline releases.**

- A pipeline release is one immutable object per image digest in `COMPUTE_RECORDS` (`pipeline-releases/<64 hex>.json`), holding the image's own manifest print and its SHA-256, and the owner policy names the current one with an audited `pipelines.release` pointer (#3227, ADR 0190).
  The new commands are `nemar admin compute release admit|show|list|candidate|canary|revoke|promote|rollback|clear`, and every write is a dry run until `--apply`.
  `promote`, `rollback`, `clear`, `candidate` and `revoke` are the owner's, as is admitting a version 0 print; `show`, `list` and `canary` are open to administrators.
  Every policy write is a compare-and-swap on the newest version, and `rollback` restores the newest earlier different pointer.
- The pipeline manifest version 1 contract (schema, conformance vectors and attestation predicate) is published in `shared/contract`, mirrored from nemar-process (#3229).
  A version 1 admission records the Singularity Image Format (SIF) digest, and a promote refuses release-class changes and asks `--accept` for owner-class ones.
- Dispatch, a waiting runner job's rebuild, progress, derivative keying, stamp sync and result limits read the release of the job's recorded image digest through the policy history (#3232, #3238, #3246).
  A bound digest whose object is missing, unreadable or altered is refused as `release_unavailable`, and a tuple-mismatch hold stands only while its image is promoted.
  A missing or unverified runner image (`image_missing`, `image_unverified`) no longer costs a dataset a cooldown or an attempt.
- The recipe registry's versions, engine and checkpoint maps are a frozen fallback, read only while no release is promoted, and nemar-cli's CI no longer compares them with nemar-process (#3238).
  A run whose bound release does not offer its recorded recipe version is answered `release_recipe_mismatch`, a permanent refusal.
- The owner binds a canary candidate with `release candidate`, and `release canary` runs the policy's canary datasets and recipes under it on registered runners (#3241).
  A candidate that shares a recipe, version, engine and input tuple with the current release is refused as `release_tuple_shared`, a promote refuses an unpassed canary unless accepted, and a successful canary's derivative is public and labeled unreviewed (ADR 0178).
- `release revoke` withdraws a candidate or an image the pointer no longer names (#3241).
  A revoked digest is refused as `release_revoked` at promotion, rollback, dispatch and runner claim, and `release clear` drops the pointer, the canary and the revocations once no job of a revoked image waits.
- `release promote --recompute none|new|all` (default `new`) records how much of the catalog a promotion makes eligible again (#3247).
  The dry run shows each scope's count per recipe and input, the eligible queue and the daily dispatcher honor the scope, and an eligible run is refused as `recompute_none` while the scope is `none`.
- A first-party recipe that the promoted release names and nemar-cli does not is admitted by the owner's promote with `--accept` (#3246, ADR 0192).
  An administrator runs it on one named dataset or from the eligible queue, never the daily dispatcher; it takes the floor's CPU grant, and its products stay private.
  After a rollback to a release that lacks such a recipe, a run of it is refused as `recipe_not_in_release`, and the policy reader accepts and discards the next release's `pipelines.providers` and unknown `pipelines.release` members.
- `PUT /admin/compute/policy` (`nemar admin compute policy set`) carries the release pointer, the canary settings and the revoked digests unchanged and refuses any change to them with `release_pointer_changed`: only the release commands move them (#3241).
- A failed job's terminal exits come from the version 1 manifest of its bound release for the recipe and version it ran; a job with no matching version 1 recipe keeps its compiled exits (#3258, ADR 0193).

**The admission workflow.**

- `admit-pipeline-release.yml` admits nemar-process image releases: it runs daily at 06:17 UTC on the newest image tag and by hand for a named version, and the daily poll has an entry in the heartbeat registry (#3258, ADR 0193).
  It also accepts a `repository_dispatch` of type `nemar-process-release`, which nemar-process does not send yet.
  A tag whose GitHub release does not exist yet, or holds no digest records, is a notice and admits nothing; any other API error fails the run.
  Before any admission, cosign 3.1.4 verifies both images' signatures and keyless manifest attestations under the issuer and identity pinned in nemar-cli's shared contract, and the verifier checks the attested manifest's bytes, flavor and release.
  Production admission runs only from `main`, in the `production` environment that holds `PROD_ADMIN_API_KEY` and admits only `main`, and it never promotes there.
  Staging admits and promotes the pair (accepted, recompute `new`), so each daily poll re-promotes the newest release in staging and undoes a manual staging rollback.
  A re-admission whose manifest hash differs from the stored object's is `release_conflict` and opens one owner issue per digest.
  The workflow runs only from `main`, so it is inert until this release reaches it.

**Derivatives.**

- A derivative stored from a verified, policy-bound release names its provider, release label and manifest SHA-256 under `GeneratedBy.release` in its `derivative.json` (#3240, ADRs 0175 and 0178 amended).
  The public derivative host's folder answer and `nemar derivatives files` name the recipe, engine, release and image that made each folder.
  Older derivatives name their image digest alone, and relocation carries the recorded provenance forward.

**Dataset repositories.**

- Commits that the central workflows and the Worker write to dataset repositories no longer carry `[skip ci]`, so the BIDS and version checks report on them (#3234, refs #3228, ADR 0182 amended).
  Writers compare content before committing, and the enrichment webhook listens only for changes to its inputs.
  On 2026-12-17 the owner's fleet strip removed the legacy per-repository `.github/workflows/llm-enrichment.yml` from 102 dataset repositories, and the workflow half, nemarDatasets/.github#189, merged after it.
  The `xx099903` exemplar still holds the file, pending an owner decision.

**Deploy note.**

No migration and no `wrangler-sccn.toml` change: the compute switches are unchanged.
The epic was merged into `dev` with a merge commit, not a squash, because nemar-process pins nemar-cli commit `ccecfe49` (#3229) in `tests/contract/nemar-cli-manifest-pin.json`, and that commit has to stay reachable.
Nothing dispatches from a release until the owner promotes one: with no pointer, dispatch uses the frozen `1.0.0-b7` values and `COMPUTE_RUNTIME_IMAGE` (the v0.1.15 CUDA image since 0.10.77), which stays set.
The first scheduled run of `admit-pipeline-release.yml` after the release reaches `main` admits the newest nemar-process release in production; the admitted object is inert until a policy version binds it.

The 0.10.77 Worker reads and discards `pipelines.release`, `pipelines.canary` and `pipelines.revoked`, and Workers older than it refuse a policy that holds them (ADR 0190).
Before rolling a Worker back past 0.10.78, save the policy from `release clear`'s dry run, cancel the waiting jobs of revoked images (`nemar admin compute jobs cancel`), apply `release clear`, and suspend `run --eligible` until the next promotion; otherwise 0.10.77 can claim those waiting jobs.
Admitted release objects and policy versions are permanent.

**Owner and operator steps after the release.**

- For every release, place its SIF as `$NEMAR_SIF_ROOT/<64 hex>.sif` on every runner host and confirm that the runner doctor shows its signature before a canary or a promote (ADR 0190); runners do not pull it themselves yet (#3261).
- The first production promotion is an identity promote of a `1.0.0-b7` image: v0.1.16 once the admission workflow admits it (its SIFs are already on every runner host), or the current v0.1.15 pin (SIFs also placed), admitted from its print with `release admit`.
  Read `release show <cuda-digest>` and the promote dry run, confirm both name the same `1.0.0-b7` tuple, then apply `nemar admin compute release promote <cuda-digest> --cpu <cpu-digest> --recompute all --accept --apply`, where `<cpu-digest>` is the CPU image of the same release, so the queue keeps 0.10.77's eligibility rules.
  Dispatch uses the CUDA image.
  Never promote the v0.1.12 image, which prints `1.0.0-b6`.
  Staging likewise, until the admission workflow promotes there from `main`.

**Decisions.**

This release adds ADR 0190 (a pipeline release is a manifest stored under its image digest, and the owner policy names the current one), ADR 0191 (#3231; nemar-process is the pipeline and nemar-compute is whatever runs it; they meet only at the result contract), ADR 0192 (a recipe is admitted by the release that names it; its third-party provider model is proposed) and ADR 0193 (releases are admitted by a verifying workflow, promoted by the owner and verified again by runners).
ADR 0190 amends ADRs 0118 and 0122 and carries its own amendments for the manifest contract, the frozen fallback, provenance, canary and revocation, and the recompute scope; ADR 0191 refines ADRs 0118 and 0190.
ADRs 0175 and 0178 record release provenance, and ADR 0182 records that dataset commits carry no CI skip marker.

### Changed

- Internal: the nemar-process drift test compares only the floor's memory sizing and the Zarr input's delta paths, since terminal exits now come from the release (#3258), and CI checks nemar-process out at `dev` for it (#3238).
- Internal: #3248 merges 0.10.77 into the epic, keeping `test/fixtures/nemar-recipe-version.json` as the frozen v0.1.12 CPU print and adding the signed v0.1.14 print beside it.
- Internal: the release refusal words, with their statuses and sentences, are declared once in `shared/contract/compute-admin.ts`, and the Worker's release routes, a pipeline run's release refusals and the CLI read them from there (#3262).

### Known limits

- Third-party providers (ADR 0192 decisions 7 to 10) are proposed, not accepted.
- A release-only recipe runs on the floor's CPU grant, only when an administrator runs it, and its products stay private; lifting a limit takes a later release or a compiled entry (ADR 0192).
- The pipeline stamp does not record its job's image digest (#3259), CI still reads the observation schema and queue template from nemar-process `dev` (#3260), runners do not pull and verify a release's SIF themselves (#3261), and the recipe fixtures have no pinned CUDA print (#3251).
- The public store's recipe-version allowlist, the floor's memory constants, and the serving-index, result-limit and signal traits are still compiled (ADR 0191).
- The website's compute coverage view does not yet accept a recipe the promoted release does not offer (nemarOrg/website#658).
- `backend/test/compute-derivatives.test.ts` is outside the default typecheck (#3244), and the compute pool ledger crowd test is flaky under CI load (#3245).

## 0.10.77 - 2026-12-17

Release 0.10.77.
The epic's changes landed through `feature/epic-0.10.76`, merged into `dev` as #3239.
The epic also carries the 0.10.76 hotfix through #3196, and one pull request went directly to `dev`: #3143 adds the tests for the Prepare workflow pair restored with nemarDatasets/.github#181; the authoring copy itself reached `main` in 0.10.76.

**Compute and the processing image.**

- The recipe registry moves `nemar-floor` and `nemar-ica` to `1.0.0-b7`, with the common package at `1.0.0-b4` and the same eegprep engine as 0.10.76 (#3206, #3235, fixes #3203).
  The b6 checkpoint maps stay for existing runs, and every dataset's floor and ICA products re-key under `1.0.0-b7`.
- A floor job's memory grant is sized from its largest recording, up to the largest live CPU runner registration (#3206, ADR 0163 amended).
  A dataset whose single recording needs more than any live runner is refused at dispatch as `needs_runner_memory`, and the dispatch result and dry run state the MiB it needs.
- Signal-neutral source deltas no longer block a Zarr serving copy or a serving index (#3212, #3243, ADR 0144 amended).
  A change after a version's tag is admitted when every changed path is under `.nemar/`, `.github/` or `.datalad/`, is `dataset_description.json`, a README, `CHANGES`, `LICENSE` or `.bidsignore` at the dataset root, or is a `.gitattributes` edit that passes the attribute allow-list.
  Recordings, sidecars, `participants.tsv`, events and channels files, and anything under subject, derivatives, sourcedata, phenotype, stimuli or code directories still refuse the delta.
  This change follows 411 production floor datasets refused as `zarr_source_mismatch` `data_path`; a read-only census estimated that 377 of their 411 deltas pass the new rule.
- NEMAR's own pipeline jobs claim their result bytes without a cap (#3208, refs #3207, ADR 0118 amended).
  The per-person and platform quotas exclude pipeline bytes, and `nemar admin compute status` reports unexpired first-party storage beside the storage subject to the platform limit.
- A Zarr conversion silent for 24 hours is failed and retried (#3175, fixes #2292, ADR 0187).
  The production half-hour sweep stamps conversion starts, requests at most three consecutive retries, and lets a late terminal callback still decide the row.
- The owner compute policy reader accepts and discards 0.10.78's release keys, so a rollback from 0.10.78 to 0.10.77 keeps the policy readable (#3201).

**Bucket policy and publication.**

- A fully private 10,000-ID block packs into one `nm00????` style wildcard entry and reads back as exactly those IDs (#3233, carrying #3210 by `@bruAristimunha`, closes #3187, ADR 0145 amended).
  Incomplete blocks keep the decade and hundred rules, and a wildcard is written only when every ID it matches is private.
  The owner chose the ten-thousand level over the thousand level proposed in #3210 because the ID space already exceeds 1,500.
- Publication approval runs a read-only bucket policy preflight before the request enters `approving` (#3233, #3210).
  If making the dataset public would exceed the 20,480-byte policy cap, approval stops with HTTP 409 `bucket_policy_full`, makes no policy write, leaves the dataset private, and sends the `publication_full` admin alert.
  A concurrent write that fills the policy during the step also answers 409, and the CLI does not retry it.
  After space is freed, resume with `nemar admin dataset publish approve <id> --resume`.
- The publication planner checks wildcard membership on the packed carve-outs and expands each stored block once per transition (#3237, refs #3187).
- A publication request derives a redistribution deposit's attested upstream source from `SourceDatasets` when the two disagree (#3189, fixes #3061, ADR 0024 amended).
  The correction is audited and shown by the request CLI and the administrator review detail, and an upload's attestation write keeps a stored identifier preflight.
- A Version-bump merge no longer tags or releases a dataset that has never been published (#3191, refs #3151, ADR 0189).
  `nemar admin rework delete-version-tag` removes such an early tag, its release and its private archive, after checking for publication evidence; it is a dry run unless applied with a tag and a reason.
- CI-pending publication requests are retried from the production 30-minute tick (#3095 by `@bruAristimunha`, fixes #2947).
- A `min_requirements_failed` block is re-evaluated when `main` changes, because the verdict now records the commit it read (#3090 by `@bruAristimunha`, fixes #1656, ADR 0026 amended).
  A legacy block without a recorded commit still needs one new publication request.
- `nemar dataset publish status` explains automatic denial codes with the shared review sentences (#3077 by `@bruAristimunha`, fixes #2878).
- The admin publication list (`GET /admin/publish/requests`) selects named columns and no longer carries `previous_request_id` (#3168, fixes #3149).
  `nemar admin dataset publish show` still names the resolved denial.

**Imports, mirrors and identifier screening.**

- The automatic mirror acknowledgment covers an unread person field or a corrupt FIF only when the screen's short FIF reads match the import's attested annex keys by count and SHA-256 digest (#3188, fixes #3152, ADR 0188).
  The server acknowledges a re-pull's screen the same way (#3193), and re-pull planner 5 carries the import's unchecked-FIF note into the README and provenance of each new version (#3202).
- The FIF scrub and the identifier screen share one coverage decision for fields past the 4,096-character text limit (#3158, fixes #3112).
- Fresh uploads and import Prepare adopt an orphaned S3 `annex-uuid` marker when no local remote and no origin git-annex branch record one (#3162, fixes #3062, fixes #3069, ADR 0185).
- Recursive GitHub tree reads walk past truncation by subtree, and a listing that cannot be completed is reported as unchecked instead of a partial list (#3165, fixes #3101, ADR 0186 proposed).
  An approval whose version DOI succeeds but whose inline manifest fails stays resumable.
- A truncated tree no longer under-counts `subject_count` (#3092 by `@bruAristimunha`, fixes #1786).
- git-annex key listings are read NUL-separated, so file names with newlines or tabs keep their own keys (#3186, fixes #3116).
- The screen recognizes a partial clone before advising a refetch, and the refetch uses `--no-filter` (#3080 by `@bruAristimunha`, fixes #2881).
- Publication review counts a multi-file recording once by its stem and companions (#3075 by `@bruAristimunha`, fixes #2877).
- Figshare collections are read up to 100 members, and DataCite `rightsList` supplies a recognized license when figshare gives none (#3082 by `@bruAristimunha`, fixes #2880, fixes #2949, #3159, ADR 0139 amended).
- Availability reports are regenerated when a dataset's versions change (#3093 by `@bruAristimunha`, fixes #2138).
- The source drift scanner records a repository it cannot read, such as one with non-UTF-8 Git output, as `unchecked` and keeps scanning (#3172, fixes #3125).

**Central checks and repository rules.**

- The daily production sweep re-dispatches missing or stalled BIDS validation and version checks on open pull-request heads, at most three attempts per check and commit (#3161, fixes #3139, ADR 0182 amended).
  Newly capped checks produce one admin email with the subject `[NEMAR] Pull-request checks stopped retrying for N check(s)`.
  The sweep makes no calls until the owner sets `CENTRAL_CHECK_DISPATCH` to `"1"`.
- The legacy inline BIDS repository exception is retired, so every dataset repository requires the App-pinned `Run BIDS Validation` check (#3171, fixes #3105, ADR 0182 amended).
  Single-dataset enforcement forwards `--force`, and a forced apply on a live dataset is audited.
- The BIDS validator arguments are declared once in `validator-version.json` for dataset validation and upload preflight (#3169, fixes #3100, nemarDatasets/.github#187).

**Mail.**

Mail is sent only through the Cloudflare Email Service binding (#3183, fixes #1900, ADR 0110 amended).
The Resend fallback, `EMAIL_PROVIDER` and `EMAIL_FALLBACK` are removed, and no code reads `RESEND_API_KEY`.
A Cloudflare refusal is final, including a rate or daily limit, so a sign-in code is never sent twice.
Who receives mail, and when, is unchanged.

**CLI.**

- `nemar dataset get --all` fetches historical annexed keys, so a private multi-commit dataset can satisfy `screen --committed` (#3078 by `@bruAristimunha`, fixes #3070).
- Every `--json` output goes through one awaited writer, so large documents are no longer truncated at a pipe boundary (#3076 by `@bruAristimunha`, fixes #2879).
- A 429 whose `Retry-After` is at most 30 seconds is retried up to twice, writes included; a longer or missing wait fails at once and prints the server's wait (#3106 by `@bruAristimunha`, fixes #2950, #3160, ADR 0153 amended).
- `nemar dataset push` recognizes GitHub's GH013 ruleset rejection and points to the pull-request and `nemar dataset update` remedy (#3087 by `@bruAristimunha`, fixes #2115, fixes #3102).
- `nemar admin` prints its errors, refusals, warnings and failure lines on standard error (#3192, fixes #3123, fixes #3138).
  The `users kind-check`, `users duplicates` and `dataset s3 credential-check` findings reports stay on standard output, and the `--force` help of `fleet revalidate` and three `rework annex` commands says what the flag does.

**Public contract.**

The Model Context Protocol (MCP) server (`mcp.nemar.org`) refuses a request body over 256 KiB with 413 and a tool call whose arguments hold more than 4,160 array elements and object keys (#3164, fixes #2129).
A 2026-07-28 protocol request without the `MCP-Protocol-Version` header is refused, following the specification.
It runs `@modelcontextprotocol/server` 2.3.1, zod 4.6.7 and hono 4.13.27.
Readers to tell: MCP client authors.

**Deploy note.**

Migration `0205_pr_check_redispatches.sql` creates the `pr_check_redispatches` table.
Migration `0206_compute_stamp_merge_drop.sql` drops the ten `compute_stamp_merge_*` triggers and the three tables merged into the pipeline stamp in 0.10.75: `compute_pipeline_progress_runs`, `compute_quality_documents` and `compute_derivative_skips` (#3176, fixes #3038, ADR 0177); the owner's production row-parity read of 2026-12-15 found no disagreement.
It runs at the release deploy and removes rollback compatibility for Workers at 0.10.74 and earlier; Workers at 0.10.75 already use the stamp.
Migration `0207_publication_minimums_head.sql` adds nullable `min_requirements_head` to `publication_requests`.
Migration `0208_import_scrub_unchecked_key_set.sql` adds nullable `scrub_unchecked_keys` and `scrub_unchecked_digest` to `import_jobs`.
Only migration 0206 changes existing data, and the D1 time-travel bookmark taken before the release merge is the rollback point for it.

Right after the Worker deploy, the owner repins production `COMPUTE_RUNTIME_IMAGE` to the signed nemar-process v0.1.15 CUDA image by digest only, `ghcr.io/nemarorg/nemar-python@sha256:fb0d89c9be3b6fd0e574cfe85824a8deca10f1e806b7b3eb1372af4f5604516c` (nemarOrg/nemar-process#214); `readRuntimeImage` refuses a `:tag@sha256` reference, and repinning before the deploy holds the `1.0.0-b6` tuple the same way.
Its SIF, `sha256:aa67aed13bf6fe4807cccc1533f340c7ce62fe56940295b357b547c4f5dec0f0`, is placed on both runner hosts before the deploy.
v0.1.15 changes no recipe output from v0.1.14 and prints the same `1.0.0-b7` tuple; it exists because the v0.1.14 CUDA image was never signed.
Dispatch no `nemar-floor` or `nemar-ica` job between the Worker deploy and the repin: keep administrator `queue` runs and registered-runner dispatch out of that interval.
The production 03:00 UTC daily pipeline dispatch cannot run in it, because `COMPUTE_PIPELINES_DISPATCH_ENABLED` is not set in production.
A job that finishes on the old image records a `tuple_mismatch` hold on the claimed `1.0.0-b7` tuple; the hold does not clear by time, and every later dispatch of that recipe fails with `registry_drift` until the hold's rows are deleted.
After the repin, verify this production query returns no rows: `SELECT id, dataset_id, version, input, job_id FROM compute_pipeline_stamps WHERE refusal_code = 'tuple_mismatch' AND recipe_version = '1.0.0-b7';`.

Images older than v0.1.14 fail on the widened Zarr delta paths.
The recipe checks a source delta itself, and only from v0.1.14 does its `zarr_input.delta_path` apply the same signal-neutral rule as the Worker (ADR 0144 amended).
An older recipe still accepts only `.nemar/` and `.github/`, so it refuses a delta the Worker now admits; v0.1.13 prints the same `1.0.0-b7` tuple but refuses the widened deltas, and v0.1.12 also reports `1.0.0-b6` (#3235).

Ship the Worker's `CURRENT_PLANNER_VERSION` and the CLI's `PLANNER_VERSION` together: a Worker rolled back past this release refuses an automatic re-pull create from this CLI with `auto-planner-version`, and writes nothing (#3202).
For a Worker rollback past this release, revert the `fifShortKeys: true` line in `scripts/identifier-screen-ci-lib.ts` on `main` at once; until then the older Worker refuses identifier screen reports for publication requests, mirror imports and re-pulls (#3188, ADR 0188).
Between the release merge and `/health` reporting 0.10.77, dataset CI already runs the identifier screen from `main`, so a screen of a dataset with FIF files emits `fif_short_keys` and the 0.10.76 Worker refuses it;
avoid dispatching publications, imports or re-pulls of FIF datasets in that interval and re-run any screen refused in it (#3188, ADR 0188).
A Worker rolled back past this release treats the `nm00????` entries that cover fully private 10,000-ID blocks as opaque:
the data stays private, but that Worker cannot publish an id in such a block until the entry is expanded by hand (#3233, ADR 0145).
After nemarDatasets/.github#188 has merged, a Worker rollback past this release makes the Version-bump gate get 404, so merges on published datasets stop tagging until #188 is reverted (#3191, ADR 0189).
The summary drift check now reads `PROD_ADMIN_API_KEY` from the `production` environment (#3200).

**Owner and operator steps after the release.**

- Once the production deploy is confirmed (`/health` reports 0.10.77), merge nemarDatasets/.github#188, the workflow half of #3191, so both Version-bump dispatch paths ask the Worker before tagging; merged earlier, the gate gets 404 and merges on published datasets stop tagging.
  Then reconcile the private datasets that were tagged before first publication with `nemar admin rework delete-version-tag` per dataset, and close #3151.
- After 0.10.77 has settled, delete `RESEND_API_KEY` on production and staging, and move the secrets manager's SMTP off Resend before closing the account.
  Deleting the key changes nothing from 0.10.77 on, but a Worker rollback past 0.10.77 after the deletion stops mail from every sender that checks the key, including sign-in codes and admin notices (ADR 0110 amended).
- After the deploy, move `nm000103`, `nm000105`, `nm000106` and `nm000107` from classic branch protection to the published ruleset with the `c2_move` function in #3171's description, one repository at a time, reading each dry run before typing `apply`; if a repository's revalidated check is not a success, stop: its classic protection stays.
- Confirm a successful manual run of the summary drift check from `main` (#3200).
- After the repin, the operator re-dispatches the floor runs refused before #3208 (#3207).

**Decisions.**

This release adds ADR 0185 (an orphaned `annex-uuid` marker is adopted, never deleted), ADR 0186 (a repository tree read is complete or unchecked, never a partial list; proposed), ADR 0187 (a Zarr conversion silent for 24 hours is failed and asked for again, and a late terminal callback still wins), ADR 0188 (the server acknowledges a mirror's unchecked FIF recordings only by their attested annex keys), and ADR 0189 (a Version-bump merge tags only a dataset that has been published, and an early tag is removed by an audited admin route).
ADR 0144 admits signal-neutral deltas for the serving index and the Zarr input alike, marks the superseded path restrictions, and records the Worker's `.gitattributes` reads (#3212, #3243).
ADR 0145 records ten-thousand-level compaction, the wildcard prefixes `readCarveOut` keeps, the publication size preflight, its `409 bucket_policy_full` response, and the procedure for an approval stopped at `s3_public_read` (#3233, #3243).
ADR 0188 supersedes parts of ADRs 0086, 0111, 0157 and 0183, and ADR 0185 supersedes ruling 3's orphan-marker recovery in ADR 0111.
ADRs 0024, 0026, 0110, 0118, 0139, 0153, 0163 and 0182 carry the amendments named above, and ADR 0093 and ADR 0111 note the early repositories' move to the App-pinned check.

### Changed

- Internal: unit tests never leave loopback, and the declared live hosts are listed per test file (#3166, fixes #3015).
  Test fixtures are built from the real migrations with a guard against handwritten migrated tables (#3205, fixes #3103), and each Bun process reuses one migrated Miniflare D1 template (#3184, fixes #3128).
- Internal: lockfile-only changes run CI (#3180, fixes #3179), the root lockfile refreshes `fast-uri` and `picomatch` for in-range advisories (#3178, refs #2129), `scripts/zarr` is Ruff clean and checked in CI (#3163, fixes #2980), and the git-annex action recovers a runner with a missing Ubuntu archive (#3174, fixes #3044).
- Internal: a live check exercises the scoped S3 download credential (#3181, fixes #308), archive skip decisions require a reason (#3173, part of #1533), release review test gaps are covered (#3170, fixes #1056), and the Zarr admission tests order by an event log (#3177, fixes #2377).
- Internal: #3226 corrects the 0.10.77 release references in the decisions and documents `nemar dataset get --all` in the README.

### Known limits

- `CENTRAL_CHECK_DISPATCH` stays `"0"`, so the pull-request head sweep is inert until the owner enables it.
- ADR 0186 is proposed, not accepted.
- zod 3.25.76 remains affected by GitHub Security Advisory GHSA-mrhx-c7xc-m3w5; the migration is tracked in #1316 for 0.10.79.
- A legacy `min_requirements_failed` block without a recorded commit is not re-evaluated by the sweep.

## 0.10.76 - 2026-12-16

Release 0.10.76, a hotfix released from `main` through #3190.

**Compute.**

- `nemar-floor` and `nemar-ica` align with the released nemar-process v0.1.12 engine, `eegprep@0.6.0+67ee52f33b7566f96b15b3549a1a0949cf9f1e51` (#3190, fixes #3146).
  Both recipes report `1.0.0-b6` and the common package reports `1.0.0-b3`.
  The version fixture records the owner's version print of the v0.1.12 CPU image, the ICA views fixture is copied from nemar-process v0.1.12, and the recipe drift check returns to nemar-process `dev`.
- The onboarding workflow authoring copy, carrying the Prepare workflow pair, is synced byte for byte with the deployed nemarDatasets/.github copy, because the parity check failed every pull request into `main` (#3190, refs #3154).
  Nothing deploys this file from `main`.

**Deploy note.**

Immediately after the Worker deploy, repin `COMPUTE_RUNTIME_IMAGE` to the v0.1.12 CUDA image, `ghcr.io/nemarorg/nemar-python@sha256:07024ff88265a5d6433636c4bcb60d6023cba3754d83af27c222a141d7d696e3`, by digest only: `readRuntimeImage` refuses a `:tag@sha256` reference.
Pause administrator `queue` runs, registered-runner dispatch and the production daily pipeline dispatch between the deploy and the repin.
The new engine creates a new floor and ICA tuple for each dataset version and re-keys their products.

## 0.10.75 - 2026-12-14

Release 0.10.75.
The epic's changes landed through #3099, merged into `dev` as #3134.
Before that merge, 23 pull requests went directly to `dev`, most of them moving the derivative store into the public S3 bucket.

**Publication and imports.**

- With central check dispatch enabled, a depositor dataset must have a successful BIDS validator verdict from the NEMAR App on the current `main` commit before publication can proceed (#3127, #3140, fixes #3073).
  BIDS errors block publication, and a run that ends without a verdict posts `cancelled`, which publication treats as pending and GitHub treats as a failed required check.
- After the Prepare update (see Known limits), a first OpenNeuro import can retain an unreadable FIF that yielded no identifying tags once Prepare records an attestation.
  The mirror is held for individual administrator approval after the identifier screen (#3130, #3135, fixes #3071).
- A published OpenNeuro mirror receives the full branch ruleset and tag protection even if its import had a failed or missing BIDS check.
  The import exemption still applies, and checks are required on later pull requests (#3132, fixes #3098).
- OpenNeuro mirrors skip NEMAR's own BIDS validation during import and publication (#3097, ADR 0179).
  The identifier screen and the other publication gates still apply.

**Derivatives.**

- Browse and download public derivatives without signing in using `nemar derivatives list`, `files`, and `get` (#3054).
  Downloads are checked against the listed file sizes and SHA-256 digests.
- The two storing crons key and copy only when `COMPUTE_DERIVATIVES_CRON` is exactly `"1"` (#3036, ADRs 0123 and 0148).
  The release ships with manual storing and automatic daily expiry and deletion cleanup.
- Production stores derivatives without an expiry date and keeps superseded catalog copies (#3037, ADR 0174).
  Staging still dates its newly stored canaries and superseded catalog rows.

**Public contract.**

`derivatives.nemar.org` joins the production data hosts, alongside staging's `derivatives-test.nemar.org` (#3051, #3136, ADR 0178).
Its index lists stored derivatives of eligible datasets, and links can serve files from the derivative store.
Readers to tell: users and tools that browse or download stored derivatives.

Runner outputs requests accept optional `launcher_version`, and upload instructions carry `headers` for headers the runner must send (#3047).
A claim that supplies `free_disk_bytes` receives `disk_bytes` for each job it is handed, combining the output bound and launch staging bytes (#3052, #3055).
For signal recipes on Zarr, the bound adds the dataset's EEG store sizes as `int16` to the policy's `maxJobBytes`.
Direct product bytes are excluded from the results bucket quota claim.
Readers to tell: runner and launcher authors.

The data plane caches public visibility answers for up to seven days and purges them by URL after a dataset stops being public (#3035, refs #2975, ADR 0173).
Warm file requests can avoid a D1 read, and private and missing answers are still read from D1.
A failed gate purge (see What a script can observe) can leave the cached public answer in place until a purge succeeds or the entry expires.
Readers to tell: data-plane clients and operators who unpublish, withdraw or delete datasets.

A data-plane `GET` or `HEAD` for a Git-tracked file above 32 MiB now returns 410 with `Cache-Control: no-store` (#3126, fixes #3049).
`GET` reports `too_large_in_git` and points to the data API documentation, while `HEAD` returns the same status and headers with no body.
A later version that annexes the file can serve it normally.
Readers to tell: data-plane download clients.

**What a script can observe.**

- If the data-plane gate purge fails, unpublish and withdraw return HTTP 207 with `gate_purge_error`, and their CLI commands exit 1 with or without `--json` (#3035, ADR 0173).
  A single-dataset delete also returns HTTP 207, with `deleted: false` and the purge error in `warnings`. Its CLI command prints `Dataset deletion incomplete` and the warning.
- `nemar admin rework annex content-recovery --version <bad>` exits 1 and now prints `Error: --version must be a canonical release tag such as v1.0.0.` on standard error (#3115, fixes #3031).
- The derivative CLI exits 0 on success, including a download whose files already match, and exits 1 on an invalid request, a store failure, or a file that fails to download or verify (#3054).
  `--json` keeps the same exit codes.

**Deploy note.**

Migration `0195_compute_derivatives_keep.sql` clears `expires_at` on existing `copying` and `stored` rows with non-`published` retention whose datasets still exist.
Migration `0196_compute_product_location.sql` adds three nullable columns, sets every existing derivative's `location` to `'d/' || key || '/'`, and installs the `compute_derivatives_legacy_location` insert trigger.
Migration `0197_compute_pipeline_stamps_merge.sql` adds fourteen stamp columns, backfills them from `compute_pipeline_progress_runs`, `compute_quality_documents`, and `compute_derivative_skips`, and adds ten `compute_stamp_merge_*` triggers to synchronize the old tables and stamps in both directions.
Migration `0199_compute_derivatives_taken_down.sql` adds nullable `taken_down_at` with a CHECK and leaves existing data intact.
Migration `0201_compute_pipeline_stamps_signal_bytes.sql` adds nullable `signal_bytes` with a CHECK and leaves existing data intact.
Migration `0202_compute_derivatives_relocating.sql` adds nullable `relocating_until` with a CHECK and leaves existing data intact.
Migration `0203_derivative_purge_backfill.sql` adds one `compute.derivative.purge_owed` audit row per deleted dataset ID found in derivative rows or deletion audits that lacks such a record.
Migration `0204_import_scrub_unchecked.sql` adds two nullable columns for the unchecked FIF attestation on the import job and leaves existing data intact.

Migrations 0195, 0196, 0197, and 0203 change existing data as described above, and rolling back the Worker code leaves those changes in place.
Migration 0196's trigger keeps legacy inserts working, and migration 0197 keeps the three old tables and their triggers for a rolled-back Worker through this release.
The D1 time-travel bookmark taken before the release merge is the rollback point for the data.
The daily pass and a manual sync drain up to five deleted datasets per pass, removing all versions and delete markers under `{id}/nemar-derivatives/` and all objects under `derivative-records/{id}/` except the folders of `published` rows.

Under ADR 0174, run no manual derivative sync between migration 0195 and the deploy of the Worker that keeps derivatives undated.
After that deploy, this production query must return 0: `SELECT COUNT(*) FROM compute_derivatives WHERE state IN ('copying','stored') AND retention <> 'published' AND expires_at IS NOT NULL AND EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = compute_derivatives.dataset_id)`.
The owner decided on 2026-12-14 to ship with `COMPUTE_DERIVATIVES_CRON` absent and enable it later.
With it absent, store by hand through `POST /admin/compute/derivatives/sync` (`nemar admin compute derivatives sync`), while expiry and deleted-dataset cleanup continue automatically.
Production has run with automatic storing paused since the 2026-12-10 hand deploy (Worker version `eef75d99`), so rolling back to a plain 0.10.74 build re-enables the storing crons (#3036).
The hand-deployed build also paused daily expiry and derivative cleanup, which this release resumes with storing still paused.
Before relocating legacy derivatives, run `nemar admin storage policy rewrite --dry-run`, then run it without `--dry-run` to install the carve-outs.
Relocation for a `noderiv` or `unknown` dataset fails closed with `license_carveout_missing` while its carve-out is absent (#3043, #3053).

In production, queue no `nemar-floor` or `nemar-ica` job between the release deploy and the repin of `COMPUTE_RUNTIME_IMAGE` to the released `1.0.0-b6` image (#3059).
A job that finishes on the old image records a `tuple_mismatch` hold, which causes later dispatches to fail with `registry_drift`.
After the repin, verify this production query returns no rows: `SELECT id, dataset_id, version, input, job_id FROM compute_pipeline_stamps WHERE refusal_code = 'tuple_mismatch' AND recipe_version = '1.0.0-b6';`.
A floor Zarr dispatch requires sizes for every EEG store in the serving index and otherwise returns `index_unsized`.
The released image must install the registry's `eegprep@0.5.0+172b4d483ba64782a42a27fcc928162a39708db7`.
An image built from the current nemar-process `dev` installs `4e98308309cce706970d890834a763eadae7dca1` after nemarOrg/nemar-process#178, reports a different engine for the same recipe version, and puts jobs in `tuple_mismatch` (#3146).
`COMPUTE_PRODUCT_DIRECT` stays absent, so products still go through the results bucket.

Production adds the `derivatives.nemar.org` Workers Custom Domain and sets `DERIVATIVES_HOSTNAME` to match.
Before deploying, check for an existing DNS record and confirm that the deploy token can attach the custom domain.
Set `CLOUDFLARE_CACHE_PURGE_TOKEN` on production and dev before deploy, replacing the old `CLOUDFLARE_API_TOKEN` Worker binding for cache purges.
Both environments set `CLOUDFLARE_ZONE_ID`, and every Worker with an edge gate cache needs the purge credentials to complete a gate purge.
Cron schedules are unchanged.

`CENTRAL_CHECK_DISPATCH` ships off.
Before the owner enables it, run ADR 0182's pre-flip read and report every candidate without a successful check, including absent checks and unreadable rows (#3137, refs #3073).
The shared workflows already include per-dataset concurrency groups, the `cancelled` result and a fresh App token for posting the final verdict (nemarDatasets/.github#183, nemarDatasets/.github#184, nemarDatasets/.github#185).
After enabling the switch, the owner runs the shim sweep (#3131).

**Decisions.**

This release records acceptance of ADR 0173 (public gate cache), ADR 0174 (undated production retention), ADR 0175 (direct derivative store, #3040), ADR 0177 (pipeline stamps), and ADR 0178 (public derivative host and its deletion tag purge).
It also records acceptance of ADR 0180 (quarantine recovery), ADR 0181 (mirror license lookup), ADR 0182 (central checks), and ADR 0184 (mirror rulesets), and dates the existing acceptance of ADR 0183 (unchecked FIF attestation).
The owner accepted ADR 0176 (derivative signals, #3039) on 2026-12-14.
ADR 0179 accepts the mirror BIDS exemption and is refined by ADR 0184 for checks after publication.
ADR 0166 records acceptance of CI signing for processing-host deploy tags (#3064).
ADR 0020 is superseded for repository shims, ADRs 0066 and 0072 account for cached public visibility, and ADR 0150 notes the cached gate and `latest` alias.
ADRs 0089 and 0159 now account for first-import FIF attestations, ADR 0156 for the mirror BIDS exemption, and ADR 0158 for dataset-specific quarantine evidence.
ADR 0157 reflects fallback mirror license lookup and the annotation-budget refusal, and ADR 0164 records how re-imports verify carry-over keys.
ADRs 0118, 0123, 0137, 0145, and 0148 point to the direct store's output, record, quality-view, bucket policy, and parent-read rules.
ADRs 0123 and 0148 also describe manual storing, and ADRs 0135 and 0145 record the storage policy command and derivative carve-outs.
ADR 0139 covers DataCite rights statements and OSF components (#3107), ADR 0151 covers gate purge failure telemetry, and ADR 0161 covers heartbeat timing.

### Added

- **A public derivative CLI with `list`, `files`, and `get` (#3054).**
  Run `nemar derivatives list [dataset]` to find datasets with derivatives or see one dataset's folders, `nemar derivatives files <dataset> <folder>` for sizes and digests, and `nemar derivatives get <dataset> <folder> [--to <dir>] [--file <path>]` to download all files or a single file to the chosen directory.
  All three support `--store <url>` and `--json`.
- **The owner can take down one derivative (#3046, ADR 0174).**
  Use `nemar admin compute derivatives takedown <key> --category <c> [--reference <ref>]` or `POST /admin/compute/derivatives/:key/takedown` to mark an eligible row for the next daily expiry pass.
- **Administrators can relocate a stored legacy derivative (#3053, ADR 0175).**
  `nemar admin compute derivatives relocate <key> [--until-done]` calls `POST /admin/compute/derivatives/:key/relocate` to copy verified files to the new layout and clean up the legacy copy.
  A legacy row remains ineligible for promotion while it is in the old layout.
- **Administrators can rebuild derivative carve-outs in the public bucket policy (#3043, ADRs 0135 and 0145).**
  The new `storage` group exposes `nemar admin storage policy rewrite [--dry-run]` for `POST /admin/storage/policy/rewrite`.
- **Administrators can retry a public gate purge (#3035, refs #2975).**
  `nemar admin dataset doctor purge-gate <id>` purges the dataset's data-plane visibility key by URL.
- **A shim sweep for the central-check cutover (#3131, fixes #3073).**
  `scripts/strip-per-repo-workflow.ts --shims` previews eligible repositories by default.
  Apply removes recognized shims and disables repository Actions under the central policy, leaving dev-owned repositories and the shared fixture out of the sweep.

### Changed

- **The bucket policy keeps derivative folders private for `noderiv` and `unknown` datasets (#3043).**
  When individual carve-outs exceed the space left by dataset carve-outs, the policy closes all derivative folders and sends the `derivatives_closed` admin alert at most once a day.
- **Deleted datasets' derivative objects are purged except for published folders (#3058, ADR 0175).**
  The sync response reports `datasets_purging` and `objects_purged`.
- **The store sweeps orphaned direct products at least seven days after their jobs end (#3057, ADR 0175).**
  The sweep requires a decided outcome and no active store row or relocation lease.
- **Pipeline products can upload straight into the derivative store when enabled (#3047, ADR 0175).**
  The Worker selects the destination once per job, signs each file upload, and keeps the private runner record in the records bucket.
- **Signal recipes have a byte bound, and runners can declare disk capacity (#3052, #3055).**
  The store checks direct `.bzx` uploads with an S3 checksum, and direct files leave the results quota claim.
- **The registry moves `nemar-floor` and `nemar-ica` to `1.0.0-b6` (#3059).**
  The floor recipe writes its cleaned EEG signal on Zarr input, which requires a sized serving index or dispatch returns `index_unsized`.
- **Pipeline progress, quality summaries, and derivative skips now live on the pipeline stamp (#3045, ADR 0177).**
  Reads and writes use the stamp and the old tables remain synchronized during the rollback window.
- **OpenNeuro mirrors skip NEMAR's BIDS gate in Finalize, publication requests, and approval (#3097, ADR 0179).**
  The release sweep can resume mirror requests held on any BIDS result, and depositor datasets and exemplars still need validation.
- **Local OpenNeuro imports refresh AWS CLI session credentials (#3072, refs #3069).**
  `nemar admin import openneuro <dataset> --local` refreshes expiring AWS CLI credentials during long transfers when static credentials are absent.
- **The App webhook can dispatch central dataset checks (#3127, #3140, fixes #3073, ADR 0182).**
  With the switch enabled, pushes to `main` dispatch BIDS validation, new or updated pull requests into `main` dispatch BIDS and version checks, and merged pull requests dispatch release creation.
  The blocked-publication sweep retries absent, cancelled, timed-out, stale or six-hour unfinished checks at the current `main` commit.
  It allows up to three attempts per commit and ten per sweep, with at least an hour between attempts for a request.
  When datasets first reach the three-attempt cap, administrators get one email per sweep with the subject `[NEMAR] BIDS validation stopped retrying for N dataset(s)` and the recovery command `nemar admin fleet revalidate <id>` (#3140).
- **Unchecked FIF mirrors need individual approval (#3130, #3135, fixes #3071, ADR 0183).**
  `nemar admin import status <id>` shows the attested paths, annex keys and reasons.
  `nemar admin import held` reports `no-rule` with `person_field_unread` or `screen_incomplete`, and the administrator records a reason with `nemar admin dataset publish approve <id> --acknowledge-identifier-screen "<reason>"`.
  A re-pull carrying an unchanged unchecked recording also needs an acknowledgment, and the exception covers first imports only.
- **Published mirrors get the full ruleset (#3132, fixes #3098, ADR 0184).**
  `nemar admin fleet mirror-rulesets` distinguishes missing rulesets from unreadable results.
  With `--apply`, it uses the enforcement route for missing repositories on the current page.
- **A hosted import can forward an explicit scrub size bound (#3108, refs #3069, nemarDatasets/.github#180).**
  `--normalize-max-gb` accepts an integer from 1 to 40 GiB for a single dispatched dataset.
  An explicit bound allows up to 240 minutes for Prepare and requires twice the bound plus 5 GiB free on its working filesystem.
- **Mirror license lookup can fall back to recorded OpenNeuro snapshots (#3109, fixes #3068, ADR 0181).**
  Automatic acknowledgment tries the mirror's own pin, then a version pinned to the screened commit, then recorded snapshots newest first.
  The discovery fallback establishes the upstream license without granting recording-date credit.
- **Quarantined imports can retry after OpenNeuro lists them (#3110, fixes #3067, ADR 0180).**
  A completed scan that finds an in-scope snapshot returns a `not_found_dataset` quarantine to the retry lane even when the scan is inexact.
  Recording that a source was absent still requires matched scan counts and sufficient evidence about that source.
- **The identifier screen checks subject-specific EEGLAB labels (#3111, fixes #3079, #3129, fixes #3030, #3121, fixes #3029).**
  It reads leading words from set names, parent-dataset comments and quoted history labels, and keeps candidates that distinguish at least three BIDS subjects.
  BrainVision, EEGLAB, MEF3, NIRx, SNIRF and ZIP now report reader version 2, with fixture findings pinned to reader versions.
  EDF+/BDF+ annotation reads that exhaust their budget now report `annotations_budget` in batch acknowledgment and as a mirror's `no-rule` detail, directing administrators to review the remaining annotations manually.
- Internal: stabilized identifier concurrency, publication review, scrub verification and relocation tests (#3124, #3119, #3118, #3122), made the coverage contract use the readers' reported versions (#3133), fixed epic test setup and added `feature/epic-*` push and PR test coverage (#3141), and held back the Prepare workflow update (#3142).
  The derivative contract separates runner facts into one private file (#3041), output and derivative readers share a location module with unchanged behavior (#3042), the canonical `.bzx` packing rule has verification vectors (#3050), and the withdrawal ledger records the five restored mirrors (#3065, closes #2869).

### Fixed

- **A dataset deletion also purges its `nemar-dq-<id>` cache tag (#3145, refs #3099, ADR 0178 amended).**
  After the database batch removes a public row or finds it already gone, the tag purge drops cached derivative-host and quality-view entries as soon as it lands.
  A failed tag purge is logged and leaves the deletion result unchanged.
- **A resubmission note holds a publication request only over a denial NEMAR can find (#3148, fixes #3021, ADR 0139 amended).**
  The review asks whether a note addresses the previous denial only when the request answers one: the denial its link records or, when it records none, the dataset's most recent earlier request if that was a denial.
  A note on a request that answers no denial is no longer sent to the reviewer, and an earlier review's answer about such a note is no longer a reason, so the request is not held as `resubmission_note_unaddressed`.
  A recorded link that does not resolve to a denial of the same dataset is reported to administrators as `previous_denial_unresolved`, which an override clears, and the review detail adds `previous_denial` and names in `previous_request_id` only a denial it resolved.
- **NEMAR re-imports verify carry-over keys (#3114, fixes #3094).**
  With a merged annex location log, Prepare carries over keys recorded at `nemar-s3` and sends unsourced keys to Finalize's tree check.
  A missing key claimed as local still blocks Finalize.
- **Ready Zarr jobs are requeued on source drift (#3113, fixes #1803).**
  Reconciliation checks ready copies oldest first and requeues recording changes or unreachable sources once per published source commit.
- **Fresh GitHub heartbeats are judged at their last pull (#3117, fixes #3048).**
  The admin list and weekly summary use the stored pull time within the check's cadence plus grace, and the daily tracker still uses the current time.
- **Observer settlement defers work before exhausting D1 calls (#3120, fixes #2775).**
  The pass keeps an invocation reserve and the daily sweep limits settlement to its allotted share, reporting deferred candidates alongside those settled.
- **Large `participants.tsv` files no longer hit the validator's default row limit (#3074 by `@bruAristimunha`, fixes #2952).**
  The CLI passes `--max-rows -1` unless the caller supplies a row limit, avoiding false participant ID mismatches on larger tables.
- **OSF component DOIs resolve through the OSF node API (#3096 by `@bruAristimunha`, fixes #2920).**
  DataCite's `ProjectComponent` records follow the same license lookup as `Project` records.
- **A companion DataCite `InC/1.0` notice no longer obscures a copyright holder's license (#3081 by `@bruAristimunha`, fixes #3060).**
  A lone notice still reads as `other`, a notice beside CC0 or PDDL is retained, and restrictive licenses keep their terms.

### Known limits

- The storing crons stay off until the owner enables `COMPUTE_DERIVATIVES_CRON`, so storing requires a manual sync.
- Direct product upload stays disabled while `COMPUTE_PRODUCT_DIRECT` is absent.
- The three old compute tables and their synchronization triggers stay for this release and are dropped in the next release.
- CI pins nemar-process at `7140f4e` because its `dev` image installs a different eegprep engine than the recipe registry names (#3146).
  The released image needs the registry's engine to avoid job holds.
- The hosted Prepare update ships in #3143 and nemarDatasets/.github#181, after the production deploy and the npm publish.
  Until then, Prepare lacks `NEMAR_WEBHOOK_TOKEN` for the attestation, so an import that encounters an unchecked FIF fails as `scrub-unrecorded` and is retried.
- `nm000103`, `nm000105`, `nm000106` and `nm000107` still require the retired `bids-validation` context.
  Resolve #3144 before enabling central dispatch, or their pull requests will require the ruleset bypass.
- The sweep retries checks at the head of `main`.
  Checks stuck on pull-request heads are tracked for 0.10.76 in #3139.

## 0.10.74 - 2026-12-10

The code changes below landed through the 0.10.74 close-out epic (#2998, merged into `dev` as #3025); contributor guidance and configuration came through #3026 (see Changed).

**What a script can observe.**

- `nemar admin dataset doi enrich <id>` with no terminal on standard input and neither `-y` nor `-n` now prints `DOI enrichment requires a terminal; pass -y/--yes or -n/--no to run non-interactively.` on standard error and exits 1 before it fetches the dataset or dispatches the workflow (#2999, fixes #2997).
  With `-y` or `-n` it no longer asks whether to add or correct author ORCIDs: it keeps the authors it discovered.
  `-y` then accepts the final confirmation; `-n` runs the enrichment workflow and leaves its result uncommitted, declining the commit and the DOI refresh.
- `nemar admin dataset publish screen <id>` now exits 0 when a screen is already in flight, where it exited 1, but only against a Worker that names the run in its 409 (0.10.74 or later); its line reads `Identifier screen #N (<state>, started <time>) is already in flight; not started again.` (#3014).
  `nemar admin dataset publish start <id>` already exited 0 when a review was in flight; its line now contains `Review #N (<state>, started <time>) is already in flight; not started again.`, printed as `<id>: <sentence> (running)`.
  A dropped connection or a 5xx no longer leaves a script guessing: each command reads the publication state before and after its one POST, and when the stored run changed it exits 0 with a line that contains `The earlier request landed. Review #N is <state>.` (or `The earlier request landed. Identifier screen for <id> is <state>.`); under `--json`, `start` prints `{"code": "dispatch_recovered", "message": ..., "review_id": N}`.
  When nothing changed, the original error stands and the exit code is unchanged.
  The POST is never sent twice.
- `nemar admin rework recover` with more than 40 datasets now refuses with `N datasets is more than 40 at once; recover them in groups of at most 40`, where it advised passing `--force`, which on `recover` admits ids outside the recover list and never lifted the limit; `nemar admin import openneuro` keeps its advice to send fewer or pass `--force` (#3009, fixes #2991).
- `nemar admin rework annex content-recovery` takes `--version vX.Y.Z` to measure a release tag instead of the default branch; any other value prints `Error: --version must be a canonical release tag such as v1.0.0.` on standard output and exits 1 (#3000, refs #2869).
- The new `nemar admin heartbeats list` exits 0 when the ledger was read and 1 on any failure (a 401, a 503, no answer, no API key), with the message on standard error and nothing on standard output, under `--json` too (#3018).

**Public contract.**
A browser on any origin can now send range and revalidation requests to the data plane (`data.nemar.org`, `api.nemar.org/data` and `/nemar/data`), fixing the limit 0.10.73 named (#3004, fixes #2987).
An `OPTIONS` preflight there answers `Access-Control-Allow-Origin: *`, allows `GET` and `HEAD` with the headers `Range`, `If-Range`, `If-None-Match` and `If-Modified-Since`, sends `Access-Control-Max-Age: 86400` and no `Access-Control-Allow-Credentials`, for a NEMAR origin and any other origin alike.
Every other `OPTIONS` request keeps the API's global CORS policy.
Readers to tell: the website, EEGDash, nemar-py and nemar-citations.

Every 503 from the data plane now carries `Access-Control-Allow-Origin: *`, lists `Retry-After` in `Access-Control-Expose-Headers` (keeping the headers already listed), sends no `Access-Control-Allow-Credentials`, and carries `Retry-After` (30 seconds when the answer had none), so a browser on any origin can read the status and the wait (#3027).
That includes the 503 that replaces an answer after a transient D1 failure and the maintenance-mode 503; a 503 elsewhere on the API keeps the API's credentialed CORS.
Readers to tell: the website, EEGDash, nemar-py and nemar-citations.

A Worker-signed S3 read refused with 403 now answers 503, `Retry-After: 30` and `Cache-Control: no-store`, where it read as missing (#3003, fixes #2993).
The Worker holds `s3:ListBucket`, so S3 answers a missing key with 404, and only a 404 means absent; 0.10.73 still read a surviving 403 as absent.
On the data plane this changes `GET /<id>/<version>/manifest.json`, a file `GET` or `HEAD` and a directory listing under `/<id>/<version>/` (each answered 404 "Version not published"), `/<id>/<version>/files.json.gz` (a refused HEAD of the stored list answers 503 and no longer rebuilds it), `/<id>/<version>/summary.json` and `records.json` (each answered 500), `/<id>/page-bundle.json` (now the 503 `The page bundle could not be built because S3 refused a read.`), and the archive check (a refusal answers 503; the legacy archive name is tried only after a 404 on the current key).
On the API host, `GET /datasets/<id>/manifest/<version>` answers the 503 where it answered 404 "Manifest not found for this version".
`/<id>/metadata.json`, the tombstone hint and the "removed since" footer keep their existing degraded answers.
A client may repeat the request after `Retry-After`; it should not report the version as missing.
Readers to tell: the website, EEGDash, nemar-py and nemar-citations.

`GET /datasets/<id>` and each entry of the `GET /datasets` list gain an optional `availability` object: `keys_present_share` (0 to 1, unrounded), `keys_missing`, `keys_total`, `measured_at` (ISO 8601, UTC) and `source` (`import_check` or `content_recovery`) (#3000, refs #2869).
It counts distinct annexed keys present in the bucket at their declared size, for the version made public, and is present whenever a published measurement exists, a complete dataset included (share 1, `keys_missing` 0); absent means not measured.
The shared contract and the generated OpenAPI document say that a display must never round a share below 1 up to 100%.
The figure is written when an approval tags a version whose import data check covers that tag, and replaced by an applied content recovery of the current public version when the recovery is newer; a new import attempt, a finalize, a failure or a quarantine leaves it alone.
A private or withdrawn dataset answers 404 and is left out of the list, as before.
A failed read of the measurement fails the request with 500.
Readers to tell: the website, which asked for the field (nemarOrg/website#646).

**Deploy note.**
One migration, `0194_dataset_availability_published.sql`: a new table `dataset_availability_published`, one row per dataset, with CHECK constraints on its counts; it starts empty and nothing is backfilled.
Every published dataset therefore shows no `availability` until it is measured again, which is an owner step; a mirror imported before migration 0181 has no figure to publish until then.
No new or changed binding, secret, var or cron trigger.
The heartbeat check's read of `nemarOrg/nemar-db-backup` uses the nemarOrg GitHub App installation's Actions read permission, which the owner confirmed on 2026-12-07 (ADR 0161, amended).
Decisions: ADR 0091 is amended (FIF acquisition dates on upload, first import and re-pull deltas), which supersedes ADR 0159's exclusion of FIF measurement dates on first import and makes an exception to ADR 0159's same-key rule: a re-pull that redelivers a corrected FIF path gets a different annex key.
ADR 0135 is amended (`heartbeats`); ADRs 0141, 0151 and 0153 are amended for the signed S3 403 (#3003), and ADR 0153 again for the data plane's CORS around the D1 guard (#3027); ADR 0161 is amended to settle how the private backup workflow is read (#3027).

### Added

- **`nemar admin heartbeats list [--late] [--json]`** reads the scheduled-job ledger: each job's status, last success and last outcome, the recent ticks with their D1 call and statement counts, and the count of credentials in each state (#3018, refs #2776).
  `--late` shows only `late`, `failing` and `unreadable` jobs in the text output; `--json` prints the API body.
  `GET /admin/heartbeats` gains `credential_counts` (`ok`, `expiring`, `expired`, `rejected`, `no_expiry`); the command also reads an older Worker that sends only the rows.
  `heartbeats` is the sixteenth top-level `nemar admin` group (ADR 0135, amended).
- **The backup job reports to the heartbeat ledger.** The daily heartbeat check now reads the private `backup.yml` runs of `nemarOrg/nemar-db-backup` through the nemarOrg GitHub App installation, so `db-backup` is wired and reported late or failing like any other job (#3011, refs #2804; #3027).
  Its registry entry is marked private: the public tracking issue names the job and its state but no run link or workflow path, and an unregistered workflow in that repository raises one generic line without its path.
  A refused or failed read is reported as unreadable and keeps the last recorded success.
- **Published availability.** The `availability` object above, and its table (migration 0194).
  A content recovery report may carry `version`, the release tag it measured; the server refuses any other value with "version must be a canonical dataset version tag" (#3000).
  If the availability measurement cannot be written after the approval created the tag, the approval stops at `create_tag` with 500 and `Tag created; availability snapshot failed: ...`; approving again finds the tag and retries the measurement (#3000, #3027).
- **The identifier screen reads more of each recording.** These change what `nemar dataset upload`'s preflight, `nemar dataset screen` and the publication screen find; the verdict rules are unchanged except where stated.
  - EDF+ and BDF+ annotation lists are read and screened (#3006, #3027, fixes #2827).
    A run of words that reads as a person's name is the new review-severity kind `edf-annotation-name`, located by the annotation's onset; "Button Press" and similar routine labels stay clean.
    The reader fetches the fixed and signal headers and the annotation ranges only, at most 64 reads after the fixed header within an 8 MiB budget.
    A recording whose annotations do not fit that budget now reads as partial with the new incomplete reason `annotations-budget` ("The screen reached its read or byte limit before reading the remaining EDF+/BDF+ annotations, so it could not clear the recording."), even when the part read has no findings; a damaged annotation list or a short read is still `person-field-unread`.
    The mirror's automatic acknowledgment and an administrator's batch acknowledgment do not credit `annotations-budget` (ADR 0157); an uploader's acknowledgment of an unchecked verdict still does.
    The EDF reader reports version `4`.
  - FIF recordings are screened past the measurement info: the reader follows the tag directory, or walks the tag chain to the end of the file, and screens trailing subject blocks and MNE annotation descriptions (#3005, fixes #2829).
    A description that reads as a person's name is the new review-severity kind `fif-annotation-name`; a path or contact details in an annotation is `fif-freetext`.
    A tag list a read bound left partly unread makes the file partial with `person-field-unread`.
    The FIF reader reports version `3` (2 from this change, 3 from #3017).
  - BrainVision `.vhdr` and `.vmrk` files and NIRx `.hdr` and `.inf` files have their fields outside the known section and key pairs screened too (#3002, fixes #2828).
    Two consecutive name-like words, or one after a person key such as `Operator=` or `Recorded by`, is reported under the existing `brainvision-comment-name` and `nirx-freetext` kinds with the section and key; technical vocabulary (units, filters, anatomy, paradigms, hardware) is exempt, and a truncated unknown value makes the read partial with `person-field-unread`.
    The two kinds' sentences now name every file they cover.

### Changed

- **A new FIF recording's acquisition dates are set to 1 January (#3017, fixes #2811; ADR 0091 amended).**
  `nemar dataset upload`, a first OpenNeuro import and an upstream re-pull's added or changed paths now apply the EDF rule to FIF: measurement dates and the timestamps in measurement and block IDs keep their year and time of day, fractional seconds included, and their day and month become 1 January; an annotation's absolute timestamp moves with the measurement, so relative timing is unchanged.
  The change is size for size, all or nothing per file, and proven with the FIF reader before it is applied; a file that cannot be changed safely keeps every date and is reported under the existing date policy, and a refused file counts as unverified only when it holds a day-level date.
  The upload preflight screens the proposed bytes, and birthdays are checked against the original measurement day.
  Re-imports and identifier corrections leave FIF dates as they are, and nothing published changes.
- **A name repeated across subjects is one review finding.** The same name in the same field for at least five BIDS subjects is folded into one review-severity `constant-name` finding, "The same name appears in the same field for at least five subjects." (#3016, fixes #2753).
  It applies to complete name fields of FIF, EDF/BDF, SNIRF, NIRx, EEGLAB and MEF3 headers; a subject's repeat recordings count once, and a byte-limited recording or one with a missing companion does not count.
  So five EDF files whose only finding is the same patient name no longer block: they count as `edf_bdf_files_flagged: 0` and one review finding.
  Identifier fields stay blocking whatever their count: FIF `his_id`, MEF3 `subject_ID`, SNIRF `SubjectID` and EEGLAB `subject`.
  `nemar dataset screen` prints the field, the subject count and up to three example paths; the stored report and `--json` carry the kind and its count only, and the remedy points to `nemar dataset screen`.
- **A repeated publication dispatch is answered with the run it found (#3014, fixes #2792).**
  `POST /admin/publish/<id>/review/start` keeps 409 `code: "running"` for older CLIs and adds `run: {id, state, started_at}`; its sentence now reads "A review of this dataset is already in flight. Wait for its report, or for its deadline."
  An admin start is also refused while any review of the dataset is in flight, not only one of the same commit.
  The screen route keeps 409 `identifier_screen_pending`, adds the same `run`, and refuses while any screen of the dataset is in flight; its sentence now reads "A screen of this dataset is already in flight. The admins are mailed when it reports; a screen that has not reported after N minutes can be re-run."
  A claim that lost to a screen that has since finished answers 409 `screen_state_changed` ("The screen changed while this request was starting. Read its status before trying again."), and a screen batch records it as `screen-state-changed`.
  `GET /admin/publish/<id>/review` gains `identifier_screen_dispatched_at`.
- A data-plane file `GET` no longer reads the published-version list: one D1 statement for a pinned version instead of two, and two for `latest` instead of three; visibility is still read on every request, so a dataset made private answers 404 at once (#3012, part of #2975).
- Internal: the remaining test suites start Miniflare through `startMiniflare` (#3008, fixes #2990); the integration shards are rebalanced from measured timings (#3010, refs #2996); and contributor guidance in `AGENTS.md` and `.rules/` was updated and the unused Serena configuration removed (#3026), with no runtime change.

### Fixed

- **A refused S3 read is no longer read as absent (#3003, fixes #2993).**
  `POST /admin/imports/<id>/verify`, the availability report route and manifest regeneration (`POST /admin/datasets/<id>/manifest/<version>`) answer 503 with `Retry-After: 30` and `Cache-Control: no-store` on a refused manifest read; verify keeps the import's status and verification stamp.
  The doctor's missing-manifest scan and `POST /admin/doctor/fix` answer the same 503 when the scan itself is refused; a refused read while fixing one finding records that finding as failed (`S3 refused the manifest read (HTTP 403)`) and goes on with the others.
  `POST /admin/datasets/zarr-sweep` records a refused `index.json` read as an `errors` entry and leaves the dataset a candidate, where it stamped it checked as absent.
  A named compute run whose Zarr source check was refused answers 503 `zarr_source_unverifiable` with `Retry-After`; `serving_index_deferred` keeps its 503 with `Cache-Control: no-store` and no `Retry-After`.
  Inside the Worker, every other reader of the signed 403 changes too: the dispatcher defers with `index_unreadable` instead of `no_index`; the manifest sweep and recovery leave a refused version alone; the Neurobagel writer retries on a later run instead of recording `manifest_absent`; the Zarr fidelity sweep and the recording-stats sweep record a refusal without a stamp, so the dataset stays a candidate; and the page bundle emits no backfill signal for a refused summary.
  A refused manifest or stored-list read is recorded as `s3-manifest-unavailable` under its own cap; the other refusals count under the ordinary response cap.
- The data plane's range preflight and its 503 CORS headers (#3004, fixes #2987; #3027), described under Public contract.

## 0.10.73 - 2026-12-08

**What a script can observe.**
Three changes reach a script's exit status, and one its standard output, all from the deposit-path epic (#2911):

- A `nemar admin` command, `nemar sandbox` or `nemar auth setup-ssh` run while nobody is signed in now exits 1, printing `Error: Not authenticated` on standard error; earlier releases printed a similar message and, from most of these commands, exited 0.
  `nemar sandbox` also exits 1 when its prerequisite check fails or `gh` is not signed in.
  It now also exits 1 when any later training step fails (creating the dataset, setting up the repository or the S3 remote, copying the data, pushing, finalizing), and when GitHub refuses the git-annex branch, where it printed "Pushed to GitHub (with warning)" and went on to mark training complete (#2919).
  `nemar auth status` still exits 0 (#2918).
- `nemar dataset update` now exits 1, and opens no pull request, where it warned and opened one: before the commit, when the upload credentials fail with anything but a 403 or `nemar-s3` cannot be set up (no commit is made); after it, on a failed data copy, a failed size check, or a git-annex branch GitHub refused after the data was copied (#2944).
  A contributor refused credentials with a 403 still gets the pull request without data, and a refused git-annex branch on that path still only warns.
- An upload or a push can now fail on a size mismatch at the S3 remote that earlier versions did not see, and exits 1 when it does (#2924, #2940).
- Every command that stops through the shared signed-out check now prints `Error: Not authenticated` and its `nemar auth login` line on standard error in every mode, not only under `--json`, so `nemar ... > file` no longer writes the error into the file; exit codes are unchanged (#2923). `nemar auth keys`, `nemar auth request-upload-access`, `nemar auth profile set-*`, `verify-email` and `orcid`, `nemar auth mail` and `nemar dataset list --mine` now use that check, so their signed-out wording changes to those two lines. The signed-out stops that keep a sentence of their own now write it to standard error too, with exit codes unchanged: `nemar dataset get` in a clone from an authenticated data host or on a private dataset, `nemar dataset clone` of a private dataset or with `--host`, `nemar auth profile` (which still exits 0), and the API client's own `Not authenticated` refusal wherever it reaches the shared error report; the refusals the service answers with (`nemar dataset get` and `nemar dataset clone` on a dataset it will not show, a failed download-credentials request in `nemar dataset get`, and a data host that does not accept the key) now go to standard error as well, and so do the two lines `nemar dataset clone --host` prints after a data host gave no usable answer (`Could not get an answer from ...` and `Error: Dataset ... not found on ...`); `nemar admin mail` without `--json` now says the shared check's two lines, and keeps its JSON object under `--json` (#2968).

From the accounts and access epic (#2910), these reach a script's exit status or its output:

- `nemar admin users revoke` now exits 1 when the revoke did not finish, where it printed the failure and exited 0 (#2964).
  Revoking an account that is already `revoked` is no longer refused with 409: it finishes what the first revoke left, prints the server's sentence instead of `Revoked access for ...`, and exits 0.
  An admin who revokes an owner's account that is already revoked is refused with 403 (it was 409), and the system account `nemar-system` answers 404, as a missing user does.
- `nemar dataset invite` now exits 1 when GitHub could not be reached (503, `github_unavailable`) or refused the invitation (502, `github_refused`), or when the handle on the person's profile names no GitHub account or a different one (409); earlier versions recorded the grant and exited 0 whatever GitHub answered (#2926).
  Inviting someone already recorded no longer exits 1 on a 409 "already has access": it renews or reports the invitation and exits 0, unless GitHub already shows the person with push access (409, `already_accepted`).
- `nemar admin users backfill-usernames` sends no mail, so its summary line drops `verify_sent=`, `verify_failed=` and `verify_rate_limited=`, an assigned row loses its `[verify: ...]` suffix, the retry list is gone, and a failed or rate-limited verification message no longer makes it exit 1 (#2939).
  Against an older server that still mails, it prints `Warning: this server is older than this CLI and still mails accounts: it sent N verification messages during this run.` on standard error and keeps its exit code.
- `nemar dataset access approve|deny`, `nemar admin users approve|revoke|role|kind`, `nemar admin users keys create|list|revoke` and `nemar admin compute access <decision>` refuse an empty name, `.` and `..` before any request, printing `"<name>" is not a username.` and exiting 1; any other name is percent-encoded as one path step, so `a/b` is sent as `a%2Fb` and no longer addresses another route (#2963, #2972).
- The new commands below exit 1 without sending anything when they cannot confirm: `nemar dataset uninvite` with no terminal and no `--yes`, and `nemar admin users iam-cleanup --resolve` with no terminal and no `--yes`.
  `nemar dataset invitations` exits 1 when an accept failed or the list could not be read.
  `nemar admin users collaborations` exits 0 only when nothing remains after the batch, every repository it read could be read and every grant is settled, and otherwise exits 1 with a `Not settled:` line that counts the unsettled outcomes by name.

**Public contract.**
On the data plane (`data.nemar.org` and `api.nemar.org/data`), a version whose manifest S3 cannot read now answers 503, no longer 404 "Version not published" (#1507).
This affects `GET /<id>/<version>/manifest.json`, a file `GET` or `HEAD` under `/<id>/<version>/`, and a directory listing (HTML or `?format=json`).
The 503 carries `Retry-After: 30`, `Cache-Control: no-store` and the JSON body `{"error": "Service Unavailable", "message": ..., "retry_after": 30}`, as the ADR "A transient backend condition answers 503 with Retry-After" sets out (amended for this case).
It covers an S3 5xx (a 500, or a 503 SlowDown), a network error, and a 403 whose signed retry could not be made (missing or unusable Worker credentials).
A client may repeat the request after `Retry-After`; it should not report the version as missing.
A 404 "Version not published" still answers a manifest S3 reports missing, a 403 that survives the signed retry, and a manifest with no usable file list.
The Worker's IAM user holds `s3:ListBucket` on the bucket (read-only check, 2026-12-07), so a signed request for a missing key answers 404; a 403 that survives the signed retry is a refusal, which this release still reads as absent (#2993).
`/<id>/metadata.json` still answers 200 without its BIDS index when the latest manifest cannot be read (ADR 0005), but now with `Cache-Control: no-store` in place of `public, max-age=60`, so the degraded document is not cached.
A whole `/<id>/metadata.json` answer now sends `Cache-Control: public, max-age=60, s-maxage=300, stale-while-revalidate=86400`, the policy `/<id>/page-bundle.json` sends for a complete bundle (#520); a degraded one (the manifest unreadable, or the pipeline namespaces left out) sends `no-store`.
The tombstone hint (`last_seen_version` on a file 404) and the "removed since" footer of a directory page still leave themselves out without an error when an older manifest cannot be read.
On the API host, `GET /datasets/<id>/manifest/<version>` now answers the same 503 on an S3 5xx, a network error or an unbuildable signed retry, where it answered 500 (and 404 for the last); a 403 that survives the signed retry still answers 404 "Manifest not found for this version".
The CLI's `--http` download already reports a non-404 without claiming the file list is missing; on a 503 it now prints the data plane's `message` and the `Retry-After` wait, where it printed only `Service Unavailable`.
Readers to tell: the website, EEGDash, nemar-py and nemar-citations.

Inside the service, an S3 5xx or network error on a manifest read already threw before this release, and still does.
What changes is the signed retry that cannot be made: `getManifest` now throws there instead of returning null, and `headManifestObject` answers `unavailable` instead of `absent`.
That case is rare (the Worker's AWS credentials missing or unusable), and it now reads as a failed check rather than a missing manifest:
the manifest sweep counts it as a failed check instead of re-dispatching the manifest;
the doctor's missing-manifest scan and fix fail with an error instead of reporting or regenerating it;
the admin manifest regeneration answers 500 instead of regenerating the manifest without its DOI;
`verifyDatasetVersionS3` throws instead of judging the version without a manifest, so `POST /admin/imports/<id>/verify` answers 500, the bulk integrity re-stamp also lists the dataset under `errors` (it still counts as unknown, as before), the import retry and blocklist recheck skip the row for the tick, the reindex leaves `data_complete` unaudited, and the availability report fails;
and the Neurobagel writer reports the dataset as a transient error of the run instead of refusing it as `manifest_absent`.
A 403 that survives the signed retry still reads as a missing manifest everywhere, as before.
Failures recorded as `s3-manifest-unavailable` count under a cap of their own, 10 points per isolate per minute, so an S3 outage cannot hide every other server failure.

A new data-plane route, `GET /<id>/<version>/files.json.gz`, lists every file of a version, including one with more files than `manifest.json` lists in one response (#1506).
Its document is a JSON array of exactly the entries `manifest.json` serves (`path`, `size`, `checksum_algorithm`, `checksum`, `bytes_url`, `url`), gzipped and served with `Content-Type: application/json` and `Content-Encoding: gzip`.
A reader that decodes `Content-Encoding` (a browser, `curl --compressed`, Bun's and Node's `fetch`) gets the JSON; one that does not (Python's `urllib`, a raw S3 reader, `curl` without `--compressed`) gets the gzip bytes and has to decompress them itself.
The route answers a 302 to a URL signed for 300 seconds, with `Cache-Control: no-store`; a reader follows the redirect and must not store the signed URL.
Behind the same gate as every data-plane route, a private, withdrawn or unknown dataset or version answers 404; a version whose manifest is missing answers 404 "Version not published".
A transient S3 fault (reading the manifest or the stored list, or a build that has not finished 30 seconds after it started) answers the data plane's 503 with `Retry-After: 30` and `Cache-Control: no-store`; so does a list S3 could not store for now (a 5xx or a network fault), with the message "The version's file list could not be stored. Try again shortly."
A list S3 refuses to store (a 4xx) answers 500, and so does a manifest that cannot be listed: one whose paths do not strictly ascend in code point order (the publication pipeline writes them sorted), one with an unusable entry, one that is not valid JSON, or one with no usable file list; these 500s carry `Cache-Control: no-store`.
Server failures are recorded under three new reasons, `full-list-store-failed`, `full-list-store-refused` and `full-list-refused`.
The list is built from the version manifest on the first request and stored in S3 beside it as `<id>/version/<tag>-files.json.gz`; it is rebuilt whenever the manifest's ETag changes, so a re-pull, a checksum repair or a scrub needs no step of its own.
The 413 body of an over-bound `manifest.json` gains `full_manifest_url`, the route's URL on the host the request was made to, and its `error` sentence names it before the per-directory listing, which `listing_url` still names.
`nemar dataset download --http` now downloads such a version: on the 413 it reads the full list from its own data-plane base (it never follows the URL in the body), where it printed that git-annex was needed; a data service that does not serve the list (one that predates the route, or a version no longer public), or a full list that is itself refused with a 413, still gets that advice, and any other failure of the list is reported with its status.
The anonymity sweep's declared `version_artifacts` limit now names this object too; it carries no DOI and no storage key.
The scrub tool's plan and delete-old stages accept the new file under `<id>/version/`, and delete-old deletes every current one by id after its prune, so none built from a manifest before the tags moved survives the scrub.
Readers to tell: the website, EEGDash, nemar-py and nemar-citations.

The links the data plane writes into a body are now built from the host the request was made to (#1785).
On `data.nemar.org`, the over-bound `manifest.json` 413's `listing_url` named `https://data.nemar.org/data/<id>/<version>/?format=json`, which answered 404; it now names `https://data.nemar.org/<id>/<version>/?format=json`.
On `api.nemar.org/data` and `/nemar/data`, a file 404's `last_seen_url` dropped the mount; it now keeps it.
Readers to tell: the website, EEGDash, nemar-py and nemar-citations.

A data-plane file answer (a `GET` or `HEAD` 200, a 206 or a 416) now adds `Accept-Ranges`, `Content-Range` and `ETag` to `Access-Control-Expose-Headers`, beside the shared list, so a cross-origin reader can read them (#2401); the handler's own list was overwritten before.
A `HEAD` of a file with no `Origin`, or from an origin outside NEMAR, now carries `Access-Control-Allow-Origin: *`, as the file's `GET` already did.
A browser still cannot send a multi-range, suffix (`bytes=-N`) or `If-Range` request across origins, because the preflight does not allow `Range` or `If-Range`; that is #2987.
The 302 to S3 is unchanged: the redirected answer's exposed headers come from the bucket's CORS rule.
Readers to tell: the website, EEGDash, nemar-py and nemar-citations.

**Deploy note.**
The website's claim page (`/auth/orcid/claim`) must be on production before this release (the website release carrying it ships first), because the ORCID callback redirects to it, and the website's copy must carry the new `collaborator.*` and `claim.*` keys and the reworded identity sentences.
Five migrations, applied by the deploy workflow before the Worker deploys: `0188_iam_cleanup_pending.sql`, `0189_collaborator_github_state.sql`, `0191_github_removals_owed.sql`, `0192_auth_codes_purpose.sql` and `0193_account_claims.sql` (three new tables, nullable columns on `dataset_collaborators` and `auth_codes`, and their indexes; `users` is not rebuilt and nothing is backfilled); no migration is numbered 0187 or 0190.
Two new production-only daily jobs run in the existing daily tick, with no new cron trigger: `collaborator-reconcile`, which reads GitHub and writes only the `github_*` columns of collaborator rows, and `github-removals-owed`, which removes collaborators and cancels invitations on GitHub that a removal, revoke or delete could not finish.
Neither is in `DEV_CRON_ALLOWLIST`, each refuses outside exact production on its own, and each has a heartbeat registry entry; no new binding, secret or var.
The owner repins production's `COMPUTE_RUNTIME_IMAGE` to the nemar-process v0.1.10 CUDA image (`ghcr.io/nemarorg/nemar-python@sha256:ce3b9a491646ff600e3f04485e10994f53ef9d866eb8d5e7ed12d2306064fcdd`) right after the deploy, with no registered-runner dispatch or admin `queue` run in between, and before the 03:00 UTC pipeline dispatch: a job dispatched in that window claims the b5 tuple on the b4 image and is held as `tuple_mismatch`, and the hold does not clear by time (repinning before the deploy does the same to b4 jobs).
Staging has its own Worker and its own secret, and needs the same repin right after the `dev` deploy of #2945; a job dispatched before the `dev` deploy is unaffected, and one dispatched between the deploy and the repin is held as `tuple_mismatch`, as in production.
Optional: CI signs `deploy/v<version>` once the owner has done two things by hand: stored the key as the `DEPLOY_SIGNING_KEY` secret of the `deploy-signing` environment (restricted to `main` first, which `scripts/ci/check-deploy-signing-environment.sh` reads back before anything is stored, with the public half in the repository variable `DEPLOY_SIGNING_PUBKEY`), and added the key's line to the host's anchor; the commands are in `.rules/release-and-repull.md` (ADR 0166, under Added).
Until then, right after auto-tag creates `v0.10.73`, the owner signs and pushes `deploy/v0.10.73` by hand, as before.
Before the release the owner reviews the existing ORCID attestations with the read-only query in ADR 0170, because from this release each one lets whoever proves that iD at ORCID sign in to the account.
Admins update the CLI before running `nemar admin users backfill-usernames` against this backend: a CLI released before it prints `verify_sent=undefined` in its summary line.

### Added

- **The release workflow can sign the processing host's deploy tag (ADR 0166, proposed; amends ADR 0154; asked for by the owner on 2026-12-06).**
  A new workflow, `sign-deploy-tag.yml`, starts when auto-tag completes on `main` and runs `scripts/ci/sign-deploy-tag.sh`, which signs `deploy/vX.Y.Z` on `vX.Y.Z^{commit}` with a dedicated SSH key, checks the tag the way the host does and pushes that one ref, never forced.
  Nothing changes until the owner has done the two setup steps in this release's deploy note.
  Without the secret the run is green with a notice and the owner signs by hand as before.
  It signs only a stable release whose tag is on origin, whose commit is on `main` with the same version in `package.json`, and whose version is above every well-formed deploy tag on origin (a version field is at most nine digits); staging `deploy-dev/` tags and rollbacks stay the owner's.
  A deploy tag already on origin is never replaced: an SSH-signed tag object naming the release's commit is a green notice that says whether the CI key or another key signed it, and a name taken any other way (another commit, lightweight, unsigned, a tag of a tag) is a red run, since the host would never get that release.
  One well-formed higher deploy tag on origin makes every later run red until the owner clears it.
  The secret without the variable, a key `ssh-keygen` cannot read, or a tag that does not verify is a red run and nothing is pushed.
  What this gives up, stated in the ADR with the measurements behind it: no review is enforced on `main`, so the CI signature means "someone who can push to `main` and push tags did this", not "the owner looked"; any push to `main` that changes the version in `package.json` is a release that reaches the host; a forged higher version raises the host's floor until the owner clears it; and a change to the workflow or script on `main`, or an administrator editing the environment, can use the key.
  Deploy tags can no longer be updated or deleted while the tag ruleset `keep-deploy-tags` is active (created 2026-12-06); release tags `v*` have no ruleset.
  The host's verification is unchanged; two of its messages no longer say that only the owner signs, and its tests now cover an anchor with two signers, the removal of one, and a refused tag replaced on origin under the same name.
- **`nemar dataset collaborators` shows what GitHub shows for each collaborator (#2926, #2932, #2934; ADR 0167).**
  The table gains an "On GitHub" column with the declared label for the recorded state: `Has access on GitHub`, `Invited on GitHub on {date}; not accepted yet` (`Invited on GitHub; not accepted yet` when no day is recorded), `The GitHub invitation expired; invite again to send a new one`, `GitHub shows no invitation and no access; invite again or remove this collaborator`, or `Not checked against GitHub yet`, and the no-handle label for a person with no GitHub handle.
  When the login GitHub confirmed differs from the profile's handle, both are printed, and the two name columns size to their longest value up to 40 characters.
  The listing first re-reads GitHub for rows never checked or checked more than 10 minutes ago, within 5 seconds; when GitHub could not be read, the recorded states are printed under `GitHub could not be reached; these states are from the last check.`
  `--json` prints the server's body, which gains six fields per collaborator (`github_state`, `github_checked_at`, `github_invitation_id`, `github_invited_at`, `github_user_id`, `github_login`) and an optional `github_state_stale`.
- **`nemar dataset uninvite USERNAME ID` removes a collaborator (#2932, #2933).**
  The two arguments may come in either order; it asks for confirmation, `--yes` skips it, and with no terminal and no `--yes` it prints `Nothing was removed.` and `There is no terminal to confirm at; pass --yes to remove without a prompt.` on standard error and exits 1 without sending anything.
  On success it prints `This collaborator was removed from the dataset.`
- **`nemar dataset invitations [--accept] [--dataset ID]` lists, and accepts, your own pending GitHub invitations to dataset repositories (#2932).**
  It reads GitHub with your own credentials (`GH_TOKEN`, else `gh auth token`), lists only invitations to `nemarDatasets` repositories named by a dataset id, with the day each was sent, and sends no GitHub credential or invitation to NEMAR.
  An expired invitation is listed with `This invitation expired; ask the dataset owner to invite you again.` and never sent to accept; `--dataset` must be a dataset id, and an empty or mistyped value is refused before GitHub is asked.
  After `sent` or `resent`, `nemar dataset invite` now prints the owner's hint, "The collaborator accepts from GitHub’s email, or with \`nemar dataset invitations --accept\`."
- **An existing account can be recovered by the ORCID iD it lists (#2970, fixes #2691; ADR 0170).**
  Signing in with ORCID as an iD that one live account lists in its profile, with no ORCID sign-in recorded for it, no longer leads to the sign-up form and an `orcid_in_use` refusal.
  If an owner attested that iD on the account, the person is signed in at once; otherwise the callback sends them to the website's claim page, which mails a code to the account's address on record (`POST /auth/orcid/claim/request`) and redeems it (`POST /auth/orcid/claim/verify`), linking the iD and verifying the address.
  A code lasts 10 minutes and takes 5 wrong guesses; an account is sent at most 1 code a minute and 5 an hour, and 15 wrong guesses in 24 hours across all its codes lock it out of claims (`claim_locked`) until the window passes.
  Two accounts listing the iD redirect to `/login?error=orcid_claim_ambiguous`; an account that is not a person account, an owner account, an account flagged with an identity conflict, or one that already signs in with another iD redirect to `orcid_claim_unavailable`; each refusal carries its `claim.*` sentence, such as `More than one NEMAR account lists this ORCID iD. Write to support@nemar.org and an admin will help.`
  A change to the account's address, iD or standing between the code and its use writes nothing and answers `claim_expired`; a revoke or a delete ends the account's open claims.
  Every sign-in redirect's `next` path now refuses ASCII control characters and backslashes, raw or percent-decoded.
- **`nemar admin users collaborations USERNAME` reads, and repairs, one account's collaborator grants on GitHub (#2934, #2941).**
  A dry run by default: `--apply` records the state GitHub shows for every collaborator of each dataset read, `--reinvite` says what would be renewed, and `--reinvite --apply` renews the account's `expired` and `absent` grants (GitHub mails the account once per invitation), at most 50 renewals a call.
  Datasets are read in dataset id order, `--limit` per call (`--dataset` narrows to one); while datasets remain it prints the next command with `--after`.
  A `--reinvite --apply` call that gets no answer says the outcome is unknown and invitations may have been sent, prints the same batch's dry run, and says that running the same command again is safe.
  It calls the new `POST /admin/collaborators/reconcile`, which writes one `collaborators_reconciled` audit row with counts and dataset ids.
- **`nemar admin users iam-cleanup [--all] [--resolve ID]` lists, and resolves, deferred IAM cleanups (#2927, #2941).**
  A revoke or a delete that could not fully remove an account's IAM user now leaves one open record of it (`GET /admin/users/iam-cleanup`, admins); `--resolve ID` (owner only, `POST /admin/users/iam-cleanup/:id/resolve`) records an owner's statement that it was cleaned up by hand, with `verified_in_aws: false`, since NEMAR asks AWS nothing for either.
  `--resolve` asks for confirmation on standard error, needs `--yes` without a terminal, and cannot be combined with `--all`; an owner cannot resolve a record about their own account (403), and a second resolve is 409.
  `duplicates` and `iam-cleanup` are now reserved usernames, because each is a fixed path under `/admin/users/`.
- **GitHub removals that could not be finished are recorded and retried (#2933).**
  `GET /admin/github-removals` (admins, `?all=1` for closed ones too) lists them; `POST /admin/github-removals/:id/close` (owner only) closes a record the daily job has marked as needing a person, as an owner's statement with `verified_on_github: false`.
  There is no CLI command for these two routes yet.

### Changed

- **An upload or a push checks every annexed file's size at the S3 remote before it completes (#2924, #2940, #2953; #1934, #941).**
  The copy lists the dataset's own prefix once before it copies, and a file the location log records at the remote that the listing shows at another size, or not at all, is withdrawn from the log and sent again, once per run.
  If the run sent anything, the prefix is listed again after the copy; a file still not there at the size its annex key declares fails the run with `S3 upload failed the size check:` (`S3 push failed` from `nemar dataset push` and `update`), names the file with both sizes, or as not at the remote, says that a re-run lists, withdraws and sends it once more, and asks the person to write to support@nemar.org if the same file fails again.
  Nothing is pushed to GitHub after a failed size check, and a push that stopped after it sent or recorded anything no longer offers `nemar dataset push --no-s3`.
  After the remote is set up, the copy asks S3 only for object writes and `ListObjectsV2` of `<id>/objects/`, plus, once per clone when git-annex has not verified `nemar-s3`, a `ListObjectsV2` of `<id>/objects/annex-uuid` (`max-keys=1`) and a `GetObject` of that marker, all inside the dataset's prefix: no `HeadObject`, no `git annex copy` without `--fast`, no `fsck --from`; whether a recorded key is at the remote is decided by that one listing (ADR 0169, "Recorded keys are judged by one listing of the dataset's prefix", which replaces ADR 0094's check of recorded files and leaves its save-step skip standing).
  A credential that may list only its own prefix is then enough for every upload and push after set-up; narrowing the session policy is ADR 0165 ("Session credentials list only their own prefix", proposed, the owner's decision), and this release does not change it.
  The only skip is the six-hour size-check stamp, for an upload with nothing to copy; the recorded-check stamp is retired.
  A push with AWS credentials from the environment rather than NEMAR's says that object sizes were NOT checked, and why; it too copies with `--fast`, so a file whose record an earlier run withdrew is sent again, not recorded present from a `HEAD`.
- **`nemar dataset update` copies through the push path and stops before the pull request on failure (#2944).**
  It asks for upload credentials, sets up `nemar-s3`, checks NEMAR vouches for it and that it stores where NEMAR lists the dataset's objects, all before it creates the branch; a failure there exits 1 with no commit made.
  A 403 on the credentials request (a contributor without write access) still opens the pull request, without the data.
  After the commit, a failed copy or a refused branch or git-annex branch exits 1, keeps the update committed on its branch, and prints the `nemar dataset push --pr` command that finishes it, with the title and body saved in the git directory.
- **The update banner names the update command for the installation (#2916).**
  `bun install -g nemar-cli@latest`, `npm install -g nemar-cli@latest` or `bunx nemar-cli@latest`, declared once in `shared/cli-update.ts` and read by the CLI and the Worker; the old `bun update -g nemar-cli` stays inside the caret range Bun recorded and never crosses a minor version.
- **A collaborator grant records what GitHub confirmed, and inviting again renews it (#2926, #2934; ADR 0167).**
  `POST /datasets/:id/invite` and the access-request approve route read GitHub back after asking it to invite, and record the grant only when GitHub shows an open invitation or a collaborator who can push; a refusal or an unreadable answer records nothing new.
  An existing row no longer answers 409 "already has access": an expired invitation is deleted and a new one sent (`resent`), an open one is reported (`still_pending`, nothing sent), and only a collaborator GitHub already shows with push access is 409 (`already_accepted`).
  Each answer carries `code`, `message` (the declared `collaborator.invite.*` sentence) and `github_state`; the success `message` is that sentence instead of "User 'x' invited to NAME", and the whole GitHub exchange is bounded at 12 seconds.
  A grant whose recorded GitHub account id is nowhere on the repository, while the profile's handle names another account, is refused as `github_handle_changed` and sent nothing.
  The repository reconcile run by uploads, publication, visibility changes and the fleet matches a writer with a recorded GitHub account id by that id only, so a renamed account is kept, and a writer removed by hand on GitHub is no longer re-added by those paths (#2928).
- **Ending access cancels the open GitHub invitation too (#2933).**
  Removing a collaborator, revoking an account and deleting one now delete the NEMAR-side grant and upload permission before asking GitHub anything, then remove the collaborator on GitHub and cancel any open invitation, which before outlived the removal and gave push when accepted.
  What GitHub could not finish is recorded in `github_removals_owed` and worked by the daily `github-removals-owed` job.
  The revoke and delete answers replace `failed_removals` with `owed: [{ repo, reason }]` (reasons `unavailable`, `budget`, `failed`); `nemar admin users revoke` prints the owed repositories with `still owed; the daily owed-removals job retries them, and so does revoking again:`.
- **`nemar auth login` and `nemar auth signup` name the recovery ladder (#2973).**
  After the URL and code they print once "If the sign-in page offers to send a code to an existing NEMAR account, accept it to finish linking your ORCID iD." followed by the key holder's hint, "On a machine where this account still has an API key, run \`nemar auth profile orcid link\`."
  A device code that expired or was declined (`device_code_expired`, `device_code_denied`) adds those two lines and "This could not be finished here. Write to support@nemar.org from the account’s address and an admin will help."; other refusals print no ladder, and exit codes are unchanged.
  `nemar auth login --help` and `nemar login --help` say how to add an ORCID sign-in to an account that already has an API key.
- **The identity refusals name what works (#2915, #2970).**
  None says "Sign in to that account instead" any more, since ORCID was often the only way to sign in.
  `orcid_in_use` and `orcid_already_linked` now begin "That ORCID iD already belongs to a NEMAR account. If that account is yours, sign out and sign in with ORCID: NEMAR signs you in to it, or sends a code to that account's address on record to finish linking the iD."; `email_in_use` points to `nemar auth profile orcid link` on a machine where the account still has an API key, or to support@nemar.org from that address, and `github_in_use` to the account's Settings, or to support@nemar.org when the person cannot sign in to it (`IDENTITY_CONFLICT_MESSAGES` in `shared/contract/identity.ts`).
- **`nemar admin users backfill-usernames` sends no mail (#2939, fixes #2315; ADR 0168).**
  With or without `--apply` it assigns usernames and mails nobody, and no admin sweep selects accounts by a predicate and mails them (ADR 0168, "No admin sweep mails an account", partially superseding ADR 0042 on backfill mail).
  `--apply` now reads "Write the usernames"; the response drops `verify_retries` and every `verify_*` count, and the `usernames_backfilled` audit row drops `verify_sent`.
  A web account asks for a code from the dashboard and a CLI account re-requests its link with `nemar auth resend-verification`.
- **nemar-floor and nemar-ica 1.0.0-b5 in the registry (#2945; nemarOrg/nemar-process#175, #177; ADR 0171, amending ADR 0152).**
  The floor cleans line noise only at the dataset's one mains, decided by a survey of its recordings and by the declared `PowerLineFrequency` only when they cannot decide (the basis recorded as `line_basis` in every row and in the dataset record's mains block), only where a line stands and only in chunks with a detected peak, and undoes a round that does not lower the line by 1.0 dB; each recording states one of nine `line_step` words, a stretch flat in every channel is annotated instead of failing the recording, and the window step runs at the pipeline's defaults.
  `nemar-ica` scales each component to a mixing column with a root mean square (RMS) of 1 before ICLabel, as EEGLAB does, so its four stored matrices, ICLabel's probabilities and its classes can differ from b4's while the decomposition, `variance_pct` and `mir_nats` do not.
  1.0.0-b4 is retired with its checkpoint map; the recipe version fixture is the v0.1.10 image's `nemar-recipe version`, and no memory constant moves.
  CI's nemar-process checkout, pinned to the commit before the b5 recipes during this release (#2937), reads `dev` again.
  The owner repins `COMPUTE_RUNTIME_IMAGE` to the nemar-process v0.1.10 image right after the deploy; see this release's deploy note.

### Fixed

- **The S3 endpoint override is honored only outside production (#1987).**
  `S3_ENDPOINT_URL` now reaches the data plane, the page bundle, manifest coverage and the Neurobagel writer only when `ENVIRONMENT` names a non-production environment; production, or an unset or unknown `ENVIRONMENT`, ignores it.
  Production and staging set no `S3_ENDPOINT_URL`, so nothing deployed changes.
- **The processing host no longer reads an overlong deploy tag as a small version (#2925).**
  A version field above 2^63 wrapped, so a signed `deploy/v18446744073709551618.0.0` read as `2.0.0`, deployed, and refused every later tag as a downgrade.
  Deploy and release tags now take at most nine digits per field, the bound the release workflow signs under; a longer tag is named in a warning and never deployed.
- **A refused git-annex branch fails the upload's push step (#2917).**
  `Main branch pushed, but the git-annex branch was not` now stops the upload with exit 1 and no stamp, so a re-run pushes the branch; a resumed upload checks that a branch an earlier run pushed is still on GitHub.
- **A corrupt `config.json` is reported before any command runs (#2914).**
  The two lines name the file, what is wrong with it, and how to move it aside; every command but `nemar doctor` and `nemar completion bash|zsh|fish` exits 1, and no command reports it as a network failure any more.
- **A file that outlasts a credential lease is named (#2943).**
  After two refusals with nothing delivered, the copy names the largest pending file with its size.
  Only when the refusal came in the last tenth of the lease does it say the file outlasted the lease, with the lease length (`The upload credential expired during the copy twice in a row with no file delivered`).
  An earlier refusal says how far into the lease it came, with the lease length (`refused 3 min into a 2 h lease`), and asks for the clock to be checked; credentials expired on arrival point to the clock, and a lease with no stated expiration is called of unknown length.
  The credentials line states the lease (`Upload credentials received (expires in 2 h)`).
- **A revoke whose IAM cleanup failed is recorded, not lost in a 500 (#2927, part of #1267).**
  The cascade bound a status the `users` table refuses, so the revoke answered 500 after the keys were revoked and the IAM columns were nulled, and nothing kept the name of the IAM user still in AWS.
  The status written is now always `revoked`, and an open `iam_cleanup_pending` record joins the same batch; the 207 body adds `iam_cleanup.reason` and `iam_cleanup.pending_id`, and `iam_revoked` is true only when no access key can remain (also for an account that never had an IAM user).
  The owner-only delete writes the same record before the tombstone and answers `steps.iam_cleanup_pending_id`; no IAM response body or error text reaches a response, a log line or a record.
- **A repeat revoke finishes an interrupted one (#2964, fixes #2929).**
  When the batch that removes the account's dataset grants failed after `revoked` was committed, the route answered 500 and every later revoke was refused with 409, leaving the grants, the upload permissions and the GitHub access in place.
  Revoking again now reruns those steps and answers 200 with `already_revoked: true`, `remained`, `removed`, `repos_removed` and `owed`; a failed grant batch answers 500 with the account shown as revoked and `left`, the counts still recorded.
  The revocation email and the `user_revoked` audit row are written once per revocation, by whichever request writes the row first; every other request writes `user_revoke_finished`.
- **Account-bound codes work only for the flow that issued them (#2962, fixes #2913).**
  A verification code for an address the account had since moved away from was accepted by `POST /auth/email/change/verify` and moved the account back to it.
  Codes now carry their purpose (`email_verify` or `email_change`), and each verify route looks up only its own; sign-in codes are unchanged.
  A code issued before this release has no purpose and is refused as `code_expired`; the person asks for a new one.
- **Usernames are encoded in every request path that carries one (#2963, #2972, fixes #2936, #2966).**
  The access approve and deny calls and the admin approve, revoke, role, kind and keys calls put the typed name into the path unencoded, so `..` or a name with a slash addressed a different route; see the first section for what the commands now refuse.

## 0.10.72 - 2026-12-06

**Deploy note.**
One migration, `0186_content_recovery_reports.sql` (a new `content_recovery_reports` table and three nullable `import_jobs` columns; no backfill), applied before the Worker deploys; it is the only migration on `dev` that `main` lacks.
No new or removed binding, secret, var or cron trigger, and no image or recipe version move: `COMPUTE_RUNTIME_IMAGE` stays as it is.
The CLI and the Worker may ship in either order: a CLI that finds no recovery-report route reads it as "no report" and refuses as before, and `content-recovery --apply` refuses every dataset that has an import job until the Worker answers the two in-flight fields.
Right after auto-tag creates `v0.10.72`, the owner signs and pushes `deploy/v0.10.72` and confirms it with `hallu-zarr.sh --verify-deploy`.
One operator step, required before the next `nemar-ica` dispatch in each environment: register the GPU runners again with a memory of at least 16384 MB.
A claim is bounded by the registration, so a GPU registration of 13312 MB is never offered a 16384 MB job, which then waits unclaimed; a job dispatched before the deploy keeps its 13312 MB.
Imports scrub FIF headers from the npm publish of 0.10.72 on, because the import workflow installs the latest CLI; updating is required for anyone running OpenNeuro imports, content recovery or the correction stages, and the hash host needs this release's `hash_stage.py`.
Before the first large-object recovery the owner runs the #2900 canary (the command is in #2901), and before the first FIF `--execute`, canary C12 on `nm099999` (`.context/scrub-runbook.md`, "FIF recordings").
After the deploy, the heartbeat ledger shows `heartbeat-check` ok and credential rows on the first half-hour tick at or after 12:00 UTC (#2895, #2160).

### Changed

- **A FIF recording's identifying subject values are replaced in place, by the import and by the correction tools (#2799, ADR 0159; part of #2713).**
  The import's scrub-before-copy (ADR 0089) now reads every FIF recording upstream by ranged reads.
  A first, middle or last name, or a `his_id`, that reads as a name becomes the BIDS subject label, cut or NUL-padded to the tag's size (NUL bytes alone when the path gives no label or the cut label would itself read as a name); a birthday finer than the year becomes 1 January of its year, outside files MNE-Python anonymized.
  The replacement is size for size, with no tag size or pointer changed, and it is proven with the FIF reader before the file is uploaded under its new key.
  A file that cannot be patched in place refuses the import as `scrub-unverified`: a `.fif.gz` that holds an identifier, a non-Julian birthday, overlapping tags, or a read that stopped before the measurement info closed.
  A FIF header that upstream does not serve refuses it as `header-unreadable`, before anything of that run is pushed, so a first import leaves no tree in the repository for content recovery to read.
  The ADR 0085 correction stages plan, hash, assemble and verify FIF keys; `patches.json` is version 2 (byte ranges per key, no original byte), and a version 1 file still loads.
  An upstream re-pull scrubs FIF deltas with the same patch, so corrected keys are kept.
  FIF measurement dates are not changed.
  The three corrections (on007523, on004078, on007353) are the owner's, one at a time, after canary C12.
- **`nemar-ica` asks for 16384 MB, not 13312 (ADR 0147, amendment of 2026-12-05; nemarOrg/nemar-process#170).**
  The recipe now takes how many recordings it fits at once from the job's memory limit, at `ceil(1.25 * (1521 + 88 * channel_samples / 2^20))` MiB a fit plus 256 MiB for the job.
  The canary dataset's largest recording (8,654,250 channel-samples) is 2810 MiB a fit, so five at once need 14306 MiB: 13312 gave a width of 4, about 980 minutes against the recipe's 840, and 16384 keeps the width at 5 with 2078 MiB to spare.
  `memoryMb` is a job-specification value, so no recipe version, image, fixture or derivative key changes; cores (6), minutes (840) and `nemar-floor` are unchanged.
  The memory is recipe-wide, so it is also what a Tapis job of `nemar-ica` would ask for, at the same charge; Tapis stays off.
- **An OpenNeuro mirror passes the import tree gate after content recovery, and its availability is recorded (#2868, ADR 0164).**
  Finalize refused to register an import with a single annexed key missing from the bucket, so a mirror that is incomplete at its source was never listed.
  Now `nemar admin rework annex content-recovery <on id> --apply` records its report on the server (`POST /admin/imports/:id/recovery-report`, migration 0186): the counts, a digest of the set of keys it found unrecoverable from the source, and a digest of the whole tree's key set it measured.
  The report is an administrator's recorded statement, audited, not proof that the run happened.
  Finalize lets a mirror through only when the keys the bucket cannot back are exactly that set, in a tree of exactly those keys (so a report of an earlier snapshot never covers a later import); it registers the keys that have an object and never the missing ones, and reports the availability with its data check (`import_jobs.data_keys_missing`, beside `data_verified_keys`), 0% included ("no data is available from the source").
  The import-state callback and the approval's `data_unverified` gate apply the same rule, so a check with keys missing stands only for a mirror whose report covers them.
  Still refused, as before: a mirror whose recovery has not run or ran read-only, a key recovery did not reach or whose copy or probe failed, a report that could not be read, a missing object that prepare uploaded from its clone, and every dataset that is not an OpenNeuro mirror.
  The retry engine reads such a mirror as complete while the keys missing from the bucket are exactly the gap its finalize recorded and the report covers (the reclassify sweep, the retry lanes, the blocklist re-check and `POST /admin/imports/:id/verify`), so a mirror published with a gap is not re-dispatched; a gap that has grown is reclassified as before, and `data_complete` still says what is missing.
  The recovery itself is stricter about what it calls `unrecoverable`: a key is `failed` whenever a source this run could read was not copied (a destination that refuses the write answers `AccessDenied` exactly as an unreadable source does), every candidate source is asked, not the pin alone, and an unpinned object above 5 GB that the source holds is never counted as missing at the source.
  The limit this left, a mirror missing an unpinned key above 5 GB that could be neither copied with proof nor recorded as absent at the source, is closed by the next entry (#2900).
  A mirror quarantined because OpenNeuro refused its objects reaches `complete` on the finalize of its next import run, once the recovery report covers its gap, and the server then releases it as any held mirror (see "Fixed" below); no approval by hand is needed.
  One limit stands, awaiting the owner's ruling: a mirror whose refused objects include a recording whose header the import must read (FIF, EDF or BDF) stops at prepare as `header-unreadable` (#2799, ADR 0089), before anything of that run is pushed; on a first import there is then no tree for content recovery to read.
  "0% included" does not cover such a mirror: it is not listed.
  An upstream re-pull keeps the full gate (ADR 0111).
  The gate's refusal no longer cites ADR 0064's 90%, which it never enforced: its bar is every key.
- **Content recovery copies a missing key above 5 GB from an unpinned source, and proves it before it exists (#2900, ADR 0164's note of 2026-12-05).**
  Such a key was reported `unrecoverable` and left out of the recovery report, so its mirror could never pass the import tree gate; the owner ruled on 2026-12-05 that the copy is to be fixed.
  Now `nemar admin rework annex content-recovery <on id> --apply` first reads the source version by ranged, signed GETs (256 MiB at a time through a temporary file on the operator's host, the version id and ETag on every range, the bytes counted, a failed range asked for up to three times) and hashes it with the key's own SHA-256 or MD5 and with CRC-64/NVME; a source of another size or hash is `failed` and nothing is copied.
  The copy itself stays inside S3, by parts: it starts only from a version its own signed HEAD answered for, every part names that version id and carries its ETag as a condition, and the completion carries the key's size and the CRC-64/NVME of the bytes that were hashed, so S3 refuses to assemble anything else (`verification: "streamed-hash"`).
  No object is current under the key before that: a failed copy aborts its multipart upload, SIGINT or SIGTERM aborts it and removes the temporary file, and a rerun first aborts any upload an earlier run left open for the key.
  Because an upload open for the key may also be a running import's or re-pull's, an applied run refuses a dataset whose import or re-pull is in flight (see "Fixed" below).
  An applied run with such a copy takes `s3://nemar/staging/content-recovery-locks/<id>.lock` (outside the dataset's prefix, so it is not anonymously readable, not counted as dataset content and not removed by an import's staging cleanup) and prints its run id; a second run of the same dataset refuses, naming the holder's host, process, run id and age, how to tell a stale lock, and the command that removes it. A lock the run could not remove is named, with its version id, at the end of the run.
  A key above 5 GB now follows the verdict rule of every other key (`unrecoverable` only when the signed and the anonymous HEAD of every candidate are refused), with one difference: no multipart copy is started from a source that did not answer the signed HEAD, and a source that answers the HEAD and refuses the read of its bytes is `failed`.
  An object that fails verification is deleted by its version id (a delete without one only hid it behind a delete marker), and a delete the bucket refuses is reported as left in the bucket; the read-back HEAD names the version the copy wrote.
  `sourceHoldsUnproven` remains for one case, an unpinned object above 5 GB whose key carries no SHA-256 or MD5, which could only be taken on its size.
  A pinned source that carries a full-object CRC64 is completed under that CRC64 without being downloaded, and no download-and-upload fallback was added.
  A key recovered on its size and a pin alone (a pinned source with no checksum, under a key with no SHA-256 or MD5) is counted apart: `recoveredSizeOnly` in the run's outcome, "on size and pin" in the printed summary, and `recovered_size_only` in the report body, which the server checks and records in the report's audit entry (the stored row is unchanged, so there is no migration); when the pin's CRC64 could not be read at all, such a key is `failed`.
  Before the first production use the owner runs one multipart canary under object lock on a scratch prefix of `nm099999` (the command is in #2901).

### Fixed

- **A mirror quarantined for an upstream refusal completes when its finalize does (release seam of #2891 and #2897; ADR 0164's note of 2026-12-05).**
  A copy that OpenNeuro refuses quarantines the job as `upstream_inaccessible`, and the import-state callback never wrote over a quarantine.
  So after an applied content recovery, a finalize that passed the tree gate with its gap covered could not leave the job `complete`: the server's release answered `job-not-complete`, and the retry engine dispatched the import again for its whole window.
  The callback now accepts `complete` over `quarantined` in exactly one case: the dataset is an OpenNeuro mirror, the job's error carries the upstream marker, and finalize's data check of this attempt found nothing missing or has its gap covered by the recovery report, read when the `complete` post arrives.
  The check is the one finalize recorded (it is posted as `finalizing`, which is recorded over a quarantine), or one the `complete` post carries.
  Every other `complete` over a quarantine is refused as before, as is any status over `rolled_back` or `complete`; the transition is an `import_refusal_quarantine_lifted` audit row, and `last_error` is kept.
  The audit row is written in one batch with the status, so a lift never exists without it.
  Two cases stay quarantined, fail-closed.
  A finalize run by hand posts no `complete`, so its job stays quarantined until the workflow's next run of the import; an administrator's approval is not blocked meanwhile.
  A finalize that answers `already-published` (the dataset is public) posts no data check, so once a retry dispatch has cleared the recorded check, that mirror's `complete` finds none and its quarantine is not lifted.
- **An applied content recovery refuses a dataset whose import or re-pull is in flight (release seam of #2900).**
  A copy above 5 GB aborts every multipart upload open for its key before it starts, and the recovery lock stops only another recovery, so a recovery could abort the upload of an import copy shard or a re-pull running at the same time.
  `nemar admin rework annex content-recovery <id> --apply` now asks the server first (`GET /admin/imports?dataset=<id>`, `GET /admin/repulls?dataset=<id>&open=1`); for a refused dataset nothing is cloned or copied, no report is recorded, and the run exits 1.
  It refuses when the import job is `preparing`, `copying` or `finalizing`; when the job is under a dispatch lease (a run was dispatched and has not called back); when the job is `failed`, `quarantined` or `incomplete` and its attempt started less than six hours ago; and when a re-pull is `planned` or `prepared`.
  The third case is there because the status alone does not say a run ended: a retried run reads `failed` through its prepare (the workflow posts no `preparing`), and after one copy shard fails the job is `failed` or `quarantined` while the other shards still copy.
  Its cost is a wait: a recovery of a job that failed for good is refused until six hours after its attempt started, the stuck-import sweep's horizon.
  `GET /admin/imports` takes a `dataset` filter and answers two new fields per job, `dispatch_leased` and `attempt_open`; a Worker that does not answer them is a refusal, so `--apply` needs this release's Worker.
  A read that fails refuses as well, and a read-only run is not asked.
  Not covered: an import or re-pull that starts after the read, a dataset with no import job yet, a run still copying more than six hours after its attempt started while its job reads `failed`, and whatever a re-pull writes after `copied`.
- **The daily heartbeat check runs in production (#2895, ADR 0161).**
  Its first production run, on 2026-12-05, failed in a second with `TypeError` and filed no issue: the check and the Worker credential probe asked `fetch` for `redirect: "error"`, which Bun accepts and workerd refuses before any request leaves.
  Every read was reported as "could not read" and the tracking issue list rejected the whole check, so no request reached GitHub.
  Those calls, and the Neurobagel gather's read of an annexed participants file, now use `redirect: "manual"`: a redirect is still never followed, and a 3xx is a failed read.
  The `[heartbeat-check] tick failed:` log line now carries the error's message (one line, 200 characters, token-shaped text redacted); the ledger's `last_error` stays the class name.
  A test runs the check in workerd on a first-run ledger, and a guard fails any Worker source that asks for `redirect: "error"`.

- **A flaky case of the derivative store's suite is traced to the suite's own S3 stand-in (#2797; the same single 500 is behind #2892, whose cause is not confirmed and which stays open).**
  Under bun the stand-in reads a bucket through Miniflare's proxy, and on a loaded machine that read has been reset (`ECONNRESET`); the stand-in answered a 500, which the store rightly took for a refused copy and left for its next pass.
  The stand-in now reads an object again, after a pause, when the failure is the test infrastructure's and logs the cause of any 500 no test injected, and the 1,500-file case judges its pass count against the turns its passes report lost. Test-only.

- **An OpenNeuro copy that upstream refuses is quarantined as `upstream_inaccessible` and retried, instead of being rolled back (#2641, ADR 0158 amendment of 2026-12-05).**
  The copy phase prints the `[openneuro-upstream-inaccessible]` marker only when every failed object of a shard was refused (an anonymous HTTP 403, or a 404 after a signed 403); a 5xx, a timeout or a destination `AccessDenied` gets the plain failure line and the ordinary retry path.
  A refused copy is left to the daily retry engine, never the fast first retry, and a finalize finding of a later attempt replaces an earlier attempt's marker.
- **`bun run migrations:d1-check` keeps its catalog query in the run's own temporary directory (#2860).**
  Two runs from different checkouts shared one file under the system temporary directory, and one could read or delete the other's query; the directory is removed when the run ends, on a failure too. A development gate only.

## 0.10.71 - 2026-12-05

**Deploy note.**
Five migrations, applied before the Worker deploys: `0181_import_jobs_data_verified.sql`, `0182_publication_requests_held_cause.sql`, `0183_publish_metrics.sql`, `0184_job_heartbeats.sql` and `0185_compute_derivatives_unread_stores.sql`.
One new production cron trigger, `"15,45 * * * *"` (the held-import release sweep), and one new Worker secret, `HEARTBEAT_PUSH_SECRET` (set by the owner on 2026-12-04), with the `HEARTBEAT_TOKEN` repository secret; `AUTO_IMPORT_MIN_INTERVAL_MIN` is removed from `[vars]`; no new binding.
This is the first release deployed once, from auto-tag's strip commit (#2845): expect one production deploy, and `/health` answering 0.10.71.
Right after auto-tag creates `v0.10.71`, the owner signs and pushes `deploy/v0.10.71` and confirms it with `hallu-zarr.sh --verify-deploy`; `scripts/ops/heartbeat-run.sh` first exists at this tag.
An OpenNeuro finalize that starts between the Worker deploy and the npm publish of 0.10.71 runs the 0.10.70 CLI, which records no tree check, so its import is held as `release-gate` with the detail `data-unverified`: after the publish, `nemar admin import held` lists them, and `nemar admin import openneuro <id> --phase finalize --trust-upstream` records the check so the next sweep releases each.
One compute change ships (#2866): the recipe registry moves `nemar-floor` and `nemar-ica` to `1.0.0-b4`.
A stamp is keyed by recipe version, so no dataset holds a b4 floor stamp and a b3 floor does not stand in for one: each eligible dataset can be run again by hand on a runner, bounded by the runner pool's live-job cap.
Nothing re-runs on its own, because the daily dispatcher stays off in production (`COMPUTE_PIPELINES_DISPATCH_ENABLED` is absent) and its queue reads the BIDS input on Tapis, for which production has no credential.
The owner repins production's `COMPUTE_RUNTIME_IMAGE` to the nemar-process v0.1.8 CUDA image (`ghcr.io/nemarorg/nemar-python@sha256:37826055986a844a4ebd9dcaaafb3a47a362851f1bd38f97da723e1ecce2f8e4`) right after the deploy, with no registered-runner dispatch or admin `queue` run in between (and before the 03:00 UTC pipeline dispatch, which is off in production today and is the bound if that switch is ever on): a job dispatched in that window claims the b4 tuple on the b3 image, and its `tuple_mismatch` hold does not clear by time (repinning before the deploy does the same to b3 jobs).
Staging has its own Worker and its own secret, and needs the same repin after the `dev` deploy of #2866; a job dispatched before the move is unaffected.
After the deploy: re-screen the held mirrors with `nemar admin dataset publish screen-batch`, run `nemar admin fleet sweep availability --all --summaries`, and wrap the processing host's Zarr and sync cron lines with `heartbeat-run.sh`.
The daily heartbeat check runs on the first half-hour tick at or after 12:00 UTC once 0.10.71 is deployed, so the outside watcher at 15:00 UTC may file one issue if the release reaches main but the deploy lands after about 14:30 UTC (the watcher then reads the 0.10.70 Worker or a check that has not run yet); it closes the issue itself on the next healthy run.
The CLI adds `nemar admin import held` and `nemar admin import metrics`, and finalize now records its tree check; updating is required for anyone running OpenNeuro imports and recommended for admins.

### Changed

- **OpenNeuro mirrors go public within 24 hours, with no person in the default path (#2838, #2851; ADRs 0156, 0157, 0158; part of #2713).**
  The server publishes a held mirror import when its verdict arrives, behind a data gate that needs finalize's recorded tree check (`data-unverified` otherwise), and a production-only sweep at `15,45 * * * *` releases what is still held.
  It acknowledges a mirror's identifier screen itself only for formats NEMAR cannot read and for recording dates, never for a name, a person field it did not read, a read stopped on time, or an unread recording.
  Every held mirror names one cause (`nemar admin import held`); the importer has no pace cap and backs off only on rate signals, and quarantined imports recover by cause.
  Time to publish and availability are measured (`nemar admin import metrics`, `/stats/openneuro-mirror`).
- **The identifier screen reads FIF, NIfTI and MEF3 headers (#2838; #2725, #2727, #2728).**
  New date kinds `fif-meas-date`, `nifti-dicom-date` and `mef3-start-date`, and a new finding `mef3-subject-name` that also reads text after a field's NUL and `anonymized_name`; a person field left unread is reported as `person-field-unread` and is never acknowledged.
- **Every scheduled job reports to one heartbeat ledger (#2863; ADR 0161; part of #2804).**
  Each `scheduled()` job, scheduled workflow and host cron line is in a registry with its cadence, and a daily check keeps one tracking issue on nemarDatasets/.github for late or failing jobs.
  `POST /webhooks/heartbeat` takes per-source tokens from hosts and CI; credential expiry is probed daily (counts in public, detail at `GET /admin/heartbeats`); the Monday summary gains job, D1 and ticket counts; a watcher outside the Worker flags a check that has not run in 26 hours.
- **Floor runner memory is sized from its dataset (#2852, #2855; ADR 0163).**
  A `nemar-floor` job on the Zarr input is granted `256 + W * R` MiB, where W is the recordings it runs at once (at most 8) and R one worker's estimated peak for the largest recording, rounded up to 512 MiB and clamped between 2,048 and 16,384 MiB, instead of a fixed 16,384; a dataset with an unknown store size keeps the registry's 16,384, and `nemar admin compute pipeline run --dry-run` prints each job's memory and its basis (`memory_mb`, `memory_basis` in JSON).
- **Zarr derivatives record the stores they did not read (#2864; ADR 0123 amended).**
  Input digest `nemar.input-digest.v3`; a partial derivative says so (`partial: N stores in scope not read` in `nemar admin compute derivatives list|show` and `nemar admin compute pipeline quality <stamp-id>`), and promoting a partial over a whole catalog row needs `--allow-partial`.
- **A blinded Funding entry no longer reads as naming a funder (#2865; #1515).**
- **The CLI's default data host follows the API host (#2871, #2830; ADR 0162; #2822).**
  `api.nemar.org` gives `private.nemar.org`, staging gives `private-test.nemar.org`, any other API gives none, and `NEMAR_DATA_HOSTS` cannot add a production host under a non-production API.
  This closes the path by which CI sent a seeded admin key to production on 2026-12-04 (the keys were revoked that day).
- **CI isolation and reliability (#2871, G1b, #2813; #2872).**
  Every CI job that holds a test secret first points the production hosts at loopback; a test process may not leave an API key in the shared config; a timed-out test no longer takes Miniflare down for the rest of its file (the compute harness, the ledger, publication-review and MeSH store suites); the nightly run is sharded and alerts on a cancel; live jobs on a dev push wait for the dev deploy (#1798); a release deploys to production once (#2420); flake fixes for #2207, #2431, #2823, #2837 and #2849.
  CI's nemar-process checkout was pinned to the commit before its 1.0.0-b4 recipes for a day (#2872) and reads `dev` again with #2866.
- **The test helper that makes an annex tree writable no longer follows symbolic links (#2888, from #2709 by @Slayerp1; closes #2622).**
  `chmodTreeWritable` could chmod a file outside the tree a test was cleaning, through a link; it now skips links, and one shared copy replaces the fourteen local ones. Test-only.
- **nemar-floor and nemar-ica 1.0.0-b4 in the registry (#2866; nemarOrg/nemar-process#164).**
  b4 is the recipe side of input digest v3: both recipes write a Zarr record's unread stores as rows of `nemar.input-digest.v3`.
  1.0.0-b3 is retired with its checkpoint map, so a b3 run stamped or keyed after the move stores its own `checkpoint_map` and quality plugins; the recipe version fixture is the v0.1.8 image's `nemar-recipe version`.

### Documentation

- ADR 0164 (mirrors stay listed, with their availability) is recorded as proposed (#2867), and ADR 0064 and ADR 0005 now say that it does not yet apply (#2874): until #2868 and nemarOrg/website#646 land, a mirror under 90% available is withdrawn as before.

## 0.10.70 - 2026-12-04

**Deploy note.**
One migration, `0180_mesh_mirror.sql` (the MeSH mirror's tables and an FTS5 trigram index), and one new production cron trigger, `"20 5 * * *"` (MeSH sync); no new binding and no new secret.
The D1 backup already keeps the mirror's tables as schema only and skips its rows and FTS5 shadow tables (nemarOrg/nemar-db-backup#6, merged 2026-12-04), so 0180 can reach production.
The owner has steps on the processing host on both sides of the release, because the host now runs only owner-signed deploy tags (ADR 0154):
(a) before the release reaches `main`, create the deploy signing key (an `ed25519` key whose passphrase stays in the owner's macOS Keychain), check git 2.34 or later and OpenSSH 8.2 or later on the host, place `~/.config/nemar/zarr-deploy-allowed-signers`, and remove `ZARR_DRIVER_REF=main` from the production cron line (done 2026-12-04: the host's two Zarr cron lines no longer set `ZARR_DRIVER_REF`, and the host has git 2.43.0 and OpenSSH 9.6);
(b) right after auto-tag creates `v0.10.70`, sign and push `deploy/v0.10.70` (commands in `.rules/release-and-repull.md`) and confirm it with `hallu-zarr.sh --verify-deploy`.
Until both are done, every host run exits 77 without touching the queue.
After the deploy:
run the first MeSH sync with `nemar admin mesh sync` (the 05:20 UTC cron would otherwise do it over two daily runs), then `nemar admin mesh status` should show MeSH 2026, 31,110 descriptors and freshness `current`;
the first Zarr reconcile counts every legacy failed row as stale and re-arms at most 25 unattended, so above that preview with `hallu-zarr.sh --preview-engine-bump` and release with `touch /mnt/local/zarr-state/.zarr-engine-bump-ack`;
run `python3 scripts/zarr/find_source_drift.py --sleep 0.5 --out drift.json` once and the requeue commands it prints;
and expect a one-time fidelity re-sweep of every stamped dataset at the normal 25 per run.
Every Worker host gains a D1 guard: under a transient D1 condition a read can take about 1.5 s longer, and a request that still fails answers 503 with `Retry-After` instead of 500.
The CLI adds `nemar admin mesh` and now waits out a 503 with `Retry-After` on reads; updating is recommended for admins.

### Changed

- **A transient D1 condition answers 503 with `Retry-After`, never a bare 500 (#2800; ADR 0153; part of #2757).**
  One guard at the D1 binding (`backend/src/lib/d1-guard.ts`) retries a read refused by the export lock or a storage reset within 1,500 ms per request (10 s for queue, scheduled and email handlers) and never retries a write; a request that still fails answers 503 with `Retry-After` 10 (30 for an overload), `Cache-Control: no-store` and a fixed JSON body, and the error record names the cause (`d1-export`, `d1-reset`, `d1-overloaded`).
  During a D1 failure a cookie or session request that used to answer 401 now answers 503, so a client that re-authenticates on 401 no longer does so then.
  Every response at or above 500 now leaves with `Cache-Control: no-store` (the catalog's 500 was cacheable; #2698).
  Per-message failures of the broadcast outbox and the email-event consumer reach the error record (`queue-retry`, `queue-give-up`, `queue-acked-after-error`; #2672), and `backend/src/lib/invocation-budget.ts` states one per-invocation budget (10,000 subrequests, 1,000 D1 queries; #2591).
  ADR 0004 is amended: D1 Time Travel is the recovery timeline and one daily export with retries is the offline copy.
- **The CLI waits out a 503 with `Retry-After` on a read (#2800; #1995).**
  A GET or HEAD that gets a 503 with a numeric `Retry-After` is retried at most twice, waiting up to 30 s each time, after `NEMAR answered 503; retrying in N s (1 of 2).` on stderr; a write and a bare 5xx are never retried, and the completion refresh, the compute wait and the ORCID wait opt out.
- **The processing host deploys only owner-signed tags (#2808; ADR 0154; #1379).**
  `hallu-zarr.sh` converts only from a `deploy/vX.Y.Z` tag signed by the owner's key; a merge to `main` or the release tag changes nothing there, and any `ZARR_DRIVER_REF` exits 77 unless `ZARR_DEPLOY_UNVERIFIED=1`.
- **Zarr conversion records the truth about failures (#2808; part of #2754).**
  A host condition (the MaxShield probe, Signal-Space Separation, the EEGLAB header read) is re-raised instead of being recorded as a property of the recording (#1833, #2192).
  A total failure that serves nothing publishes its failures, zero discovery never reports ready or removes anything, and a run that would leave a serving dataset with zero stores refuses without `--ack-remove-all-stores` (#1802).
  Every index callback restates the index's failures (#1666), and the dataset detail's `zarr_data_failures` carries per-code counts (`codes`, at most 20, and `codes_truncated`; #1805).
  A failed or `data_failed` dataset is retried once when the engine or biosigIO release that failed it changes, behind the requeue limit and ack (ADR 0160, partly superseding ADR 0033); fidelity verdicts carry a logic version and re-arm when it changes (#1567); the push webhook stamps `zarr_requeue_at` when a recording path changes on `main` (part of #1803).
- **CI guards (#2801; G1a, #2755).**
  A D1 migration numbered at or below the base's highest, or an edit, rename or delete of an applied one, fails the `lint` job (#2128).
  Unit-pure shards run in a network namespace with only loopback (part of #2724) and behind a sentinel at `$HOME/.config/nemar` that fails the shard on any read or write (#1349).
  The dev seed names no GitHub login a stranger holds or could register, and `scripts/setup-test-users.ts` is deleted (#1057); test dataset ids come from a counter that refuses the reserved band (#2424).
  Also: one workerd MD5 test shim (#2679), the retired QA sync script deleted (#1764), a bounded German-locale install (#2771), an npm preview publish rerun that skips when already published, and measured budgets for the repull pipeline-run tests (#2751).
- **The onboard-openneuro authoring copy matches the deployed workflow again (#2824).**
  `.github/dataset-workflows/onboard-openneuro.yml` takes nemarDatasets/.github#174's per-dataset concurrency group, so `test/dataset-workflow-parity.test.ts` passes again.

### Added

- **A local MeSH mirror in D1 (#2807; ADR 0155; closes #2731, #2730).**
  Migration 0180 stores NLM's yearly descriptor release; enrichment asks the mirror first, then NLM, then EBI OLS4 only when NLM is down, and an `unchecked` answer keeps the keyword's scheme instead of stripping it, so an NLM outage no longer removes valid MeSH tags.
  `GET /mesh/lookup/descriptor` (NLM's answer shape, preferred labels, `match` of `exact`, `contains` or `startswith`) and `GET /mesh` are public on api.nemar.org, with NLM attribution and the MeSH version on every answer.
  `nemar admin mesh sync` and `nemar admin mesh status` run and inspect the sync (`--force` loads a new year at once); a production-only daily cron at 05:20 UTC keeps it current, and the `mesh_alerts` alert category (`--mesh-alerts`) reports a stale mirror.

## 0.10.69 - 2026-12-03

**Deploy note.**
No migration and no binding.
One compute change ships (#2586): the recipe registry moves `nemar-floor` and `nemar-ica` to `1.0.0-b3`, which makes every eligible dataset a floor candidate again, so a corpus-wide floor re-run starts under the existing daily caps once production runs it (owner confirmed on 2026-12-03).
The owner repins production's `COMPUTE_RUNTIME_IMAGE` to the nemar-process v0.1.6 CUDA image (`ghcr.io/nemarorg/nemar-python@sha256:3effcd431b8c2f7d78d68d5ff7a5859fd52e816588446689c4033b182c88ce88`) right after the deploy and before the next 03:00 UTC pipeline dispatch, with no admin `queue` run or registered-runner dispatch in between: a b3 job run on the b2 image reports the b2 tuple, and its `tuple_mismatch` hold does not clear by time, so it would stop the whole b3 re-run until its stamp rows are removed by hand (repinning before the deploy does the same to b2 jobs).
A b2 `nemar-floor` or `nemar-ica` job still running at the deploy stores no quality plugins or checkpoint map when it finishes, so the quality route shows no views for that derivative; derivatives stored before the deploy are unaffected.
The rest is CI and test tooling, plus one behavior-identical edit in `backend/src/services/zenodo.ts` (five `else` branches after a `throw` removed for Biome's `noUselessElse`).
The CLI changes nothing for users either; updating is optional.
Pull request CI is stricter from now on: a contributor's PR can now fail on lint in `backend/`, `shared/`, `scripts/` or a test directory, on a type error in `backend/src`, or on a test that imports a missing name; run `bun run lint` and `bun run typecheck` before pushing.

### Changed

- **nemar-floor and nemar-ica 1.0.0-b3 in the registry (#2586; ADR 0152 accepted).**
  `nemar-floor` writes a dataset decisions file (`desc-nemarfloor_decisions.json`) and `nemar-ica` starts from the stored floor, refusing as `floor_refused` in `preprocess` a recording the floor's decisions refuse; one `line_noise` step (ZapLine-plus, eegprep 0.5.0) replaces `line_noise_50` and `line_noise_60`.
  nemar-ica's exit 17 (`ica_data_gated`) ends a stamp as `nothing_to_process`; the quality route's recording record cap rises from 512 KiB to 4 MiB.
  Follow-ups: website quality-panel fixtures (nemarOrg/website#642) and docs (nemarOrg/docs#158).
- **Biome lints the whole repository in CI (#2708; closes #1890, #936).**
  `bun run lint` (and `lint:fix`, `format`) now checks `src/`, `backend/src/`, `backend/scripts/`, `backend/test/`, `shared/`, `scripts/` and `test/`, where it used to check `src/` only; `backend/package.json` gains a `lint` script.
  `biome.json` turns `noDelete` off in the two test directories, which delete environment keys and globals on purpose, and back on under `src/`, `shared/` and `scripts/`.
  A pull request that changes only `biome.json` or only a script now runs the lint job, and `test/lint-coverage.unit.test.ts` pins the linted paths, the flags, the ignore list and the rule scopes by running Biome on fixtures.
- **Test imports are checked, and clean test files are type-checked (#2710; closes #1444).**
  `scripts/ci/test-import-check.ts` fails CI when a file in `test/` or `backend/test/` imports a module or a name that does not exist, including literal `import()`, `require()` and `mock.module()` specifiers; a dangling import such as the `LIVE_TARGET_BLOCKED` one that once killed five live suites no longer survives every gate.
  `tsconfig.test.json` (417 root test files) and `backend/tsconfig.test.json` (144 backend test files) list the test files that compile clean today, under a count floor in `test/test-typecheck-ratchet.unit.test.ts`; the others still carry about 1,580 unrelated type errors, and `backend/src` about 81 conflicts between `bun-types` and `@cloudflare/workers-types` when checked with Bun's types.
  The PR lint job and the deploy's static gate now run the whole `bun run typecheck` (root, `backend/src`, both test lists and the import check; #2712 for the deploy gate), so a `backend/src` type error fails the pull request instead of the backend deploy after merge.
  The husky pre-commit hook runs that check once (it used to compile `backend/` twice), about 10 seconds longer than before this release.
- **ADR 0150 accepted with the index gate reading (#2706).**
  The 2026-12-02 reading was 25.9%, under the 30% bar, so no path index is built; the 206 CPU follow-up is #2707.
- **An NLM outage no longer blocks a release (#2729).**
  The two tests in `test/datacite.integration.test.ts` that call NLM's MeSH lookup API now probe it first and are skipped, with a GitHub warning, on a network error, a 60-second timeout, a 429 or a 5xx; NLM reset every connection for more than two hours on 2026-12-03 and held this release.
  The invalid-term test now also asserts NLM's own "no match" answer, so it cannot pass on a swallowed failure.
  Enrichment itself still strips valid MeSH tags while NLM is down (#2730); a local MeSH mirror is planned in #2731.

## 0.10.68 - 2026-12-03

**Deploy note.**
Migrations 0171 to 0176 apply with the release: the deploy workflow applies all six before the Worker deploys, with no manual step, and the previous Worker runs safely against the migrated schema in between.
0171 and 0175 add nullable columns the previous Worker never writes (`parent_key` on `compute_pipeline_stamps` and `compute_derivatives`, and `compute_jobs.entry_exit_code`); every insert it makes into those tables names its columns, so its rows get NULL, which is what this release writes for a parent key too, and a job it ends `failed` in the window carries no exit code, so its stamp counts as an ordinary failure, as before.
0172 trims stored `datasets.name` values at both ends (space, tab, line feed, vertical tab, form feed, carriage return, U+00A0 and U+FEFF) and touches only the rows that need it; each changed row is re-indexed and re-embedded by the existing triggers, and a padded name the previous Worker writes in the window keeps its padding until it is next written.
0173 rewrites `datasets.source` `nemar-exemplar` to `nemar`; production holds no exemplar row, so it changes nothing there.
0174 (`idx_audit_resource`) and 0176 (`compute_jobs_orphan`, a partial index) are indexes only and change no row.
`bun run migrations:d1-check` replays every migration on local D1 and matches bun:sqlite (284 objects, 79 tables).
The new Analytics Engine binding `ANALYTICS_ERRORS` (`nemar_api_errors`, staging `nemar_api_errors_dev`) is declared in `backend/wrangler-sccn.toml`, and its dataset appears on the first write; no manual step.
The dataset holds private dataset ids and paths, so it is for administrators only; nemar-observability does not read it yet.
Production Workers Logs stay sampled at 0.2, matching the 20% the owner set in the dashboard on 2026-12-02: the file now carries `head_sampling_rate = 0.2`, so the deploy no longer resets it to 100% (staging keeps 1; ADR 0151).
With sampling, and with the per-request logger and the `[data] reject:` lines gone (#2640), a missing log line no longer means there was no request.
Sending signed S3 requests past Cloudflare's cache (#2678) is an unconfirmed fix for the 503s on `.gz` and `.jpg` files (#2656).
Verify it with `nemar_api_errors` points whose `blob7` is `annex-head-403` and with the `head-cache=` and `get=` fields of the `[data] annex delivery unavailable` line; that diagnostic (#2682) adds at most 10 signed GETs per minute per isolate.
For manifests of at least 256 KiB, a file answer from the per-path cache carries `Server-Timing` `desc="answer"` (#2684); ADR 0150 stays proposed, and no path index is built.
The rate limiter sends a forwarded non-public address to `site-unattributed` (#2662).
Compute access now needs an ORCID sign-in (`orcid_signed_in`, #2685), and the production website shows generic text for that gap until its own release adds the row (website `staging` has it from nemarOrg/website#637; `main` does not yet).
`GET /compute/open` is a new public route (#2689): no credential, no database read, the ordinary anonymous rate-limit bucket, and `Cache-Control: public, max-age=60`.
Production answers `false` for both of its fields, because the compute terms are unpublished and the production Worker holds no Tapis credential (runner jobs only), so `nemar compute balance` there says new jobs are paused; the website reads neither field yet.
After the deploy, `curl https://api.nemar.org/compute/open` should answer `{"requests_open":false,"submissions_open":false}`.
`GET /users/me` gains `city`, `country` and `upload_access_requested_at` (#2626), and `POST /admin/notices` bounds `expires_at` to the years 2000 to 2100 (#2610).
After the release, register the production GPU runners `prod_a_gpu` and `prod_b_gpu` again at 6 cores (#2587; the production runbook, step 5); until then their 10-core registrations still claim the 6-core `nemar-ica` job.
Two new workflows run only from `main`, so from this release on.
`passwordless-auth.yml` runs the passwordless suite after a dev deploy whose push touched the email paths.
`mirror-fork-pr.yml` needs a `fork-mirror` environment, limited to `main`, holding the secret `MIRROR_PR_TOKEN`: a token scoped to nemarOrg/nemar-cli with contents, pull requests and workflows write (ADR 0149); the repository does not have that environment yet.
Expect more background work in production: the derivative store's storing pass runs on the 30-minute tick (see Added), owner and administrator dataset pull requests are reviewed (see Changed), and the next administrator enrichment batch makes model calls and enrichment commits for datasets whose only README is `README.rst` or `README.txt`.
An administrator updates the CLI before a bulk reindex: a CLI from before this release is refused 409 once more than 5 datasets match (#2670).
On git-annex 10.20261113 or later (Homebrew's current release), pushes need this CLI (#2686): there, git-annex's unverified-remote gate refuses an older CLI's push from a fresh clone and the push of every import with data.
Update the CLI on each host that imports, prepares exemplars, uploads or pushes, and confirm which git-annex each runs (#2675); CI runs 10.20251029, which has no gate, so the gate's tests skip there (#2688).

### Added

- **Every 5xx and every queue, email or scheduled handler that throws is recorded unsampled in Analytics Engine (#2668; ADR 0151; part of #2633).**
  With logs sampled at 20%, most failures would leave no log line, so the Worker writes one `nemar_api_errors` point per response at or above 500 on every host (api, data, zarr, mcp) and per throw from a `queue`, `email` or `scheduled` handler, which is then rethrown.
  A point carries the host kind, method, redacted path (no query string), `cf-ray`, colo, dataset id, status and a closed reason (`annex-head-403`, `annex-missing`, `maintenance`, `exception:<name>`, `unclassified` and a few more), never an address, other header or body; it holds private dataset ids and paths, so a public reader may show only aggregate counts.
  Per isolate and minute it writes at most 120 points for responses, 5 for maintenance refusals and 20 for each handler kind; past a cap the next point carries the suppressed count in `double2`, so a reader sums `_sample_interval * (1 + double2)`.
  No response changes; the internal reason header is removed before the answer leaves.
  Not recorded: a `waitUntil` job with its own catch, a queue message retried or acknowledged without a throw (#2672 tracks those), a stream that fails after its status was sent, and an invocation killed for CPU or memory.
  nemar-observability does not read the dataset yet.
- **A file request on a large manifest is answered from a per-path answer cache (#2684; ADR 0150, proposed in #2664; part of #2633).**
  For a version manifest of at least 256 KiB, once the edge copy's ETag is vouched for and the per-isolate memo misses, the data route looks up the answer for the normalized path in the Workers Cache API, keyed by dataset, version tag, ETag and path, before it scans the manifest.
  Only a `file` answer a scan produced is stored (7 days, in `waitUntil`); a miss, an unreadable entry or a failed lookup scans as before, the layer never answers 404, and `Server-Timing` reads `desc="answer"` on a hit.
  The cache was kept because a 297-second production `wrangler tail` sample (the S4 findings on #2636) had 73.9% of data-file requests repeating a path within 60 seconds.
  ADR 0150 (proposed) also decides an ETag-keyed path index in front of this cache, which is not built: the index is built only if the 2026-12-02 production CPU reading passes the ADR's gate.
- **When S3 refuses the signed annex HEAD, the data route's log line says why (#2682, refs #2656; part of #2633).**
  The `[data] annex delivery unavailable` line gains S3's error code and request ids from one diagnostic ranged GET of the same key (at most 10 per isolate per minute, under a 2-second deadline), so the next occurrence of #2656 shows whether it is `AccessDenied`, `SignatureDoesNotMatch` or `RequestTimeTooSkewed`; the response does not change.
- **The derivative store stores a large product in hours, stores a failed or expired canary key again, and promotes a child's parents (#2590; ADR 0148 decisions 9 to 11; migration 0171).**
  A storing pass runs on the 30-minute tick, production only, beside the daily pass: at most 2 stamps keyed, 3 copying rows worked on and 50 objects copied per pass, so a 1,500-file product takes about 15 hours instead of about 15 days.
  It takes effect at this release for every recipe that already stores derivatives.
  A later stamp whose key equals a `failed` or `expired` `canary` row's key starts that row again under the same key once the old objects are cleaned up (a day at the least), and the daily pass warns (`restore_waiting`) when a stamp has waited more than three days.
  Promoting a derivative raises every ancestor in its `parent_key` chain (at most 8) to at least its class, all or nothing; `nemar admin compute derivatives promote` prints the raised parents and exits 1 on `parent_not_promotable`.
  Migration 0171 adds `parent_key` to stamps and derivatives and the `compute_derivatives_parent` index; nothing writes a parent key yet, so the cascade changes nothing until the dispatcher records parents.
- **The derivative-input contract, inert (#2589; ADR 0148).**
  ADR 0148 lets a recipe start from a stored derivative of the same dataset version (`nemar-ica` from `nemar-floor`'s decisions file); the job specification gains an optional `derivative_inputs`, and the launch specification becomes `nemar.launch-spec.v3`, of which every v2 document is a member with the same bytes.
  Nothing writes or reads the member yet; nemar-process copies the schema next.
- **Administrators get the compute-access reads the website's Compute tab asked for (#2663, fixes #2085, #2086, #2088; migration 0174).**
  `GET /admin/compute/access/count`, `order=requested` on the listing (with `state=requested`, oldest request first, paged by an opaque `cursor`), and `GET /admin/compute/access/by-id/:id`; every row gains `status`, `email_verified`, `orcid_verified`, `in_good_standing` and `last_decision`.
  Migration 0174 indexes `audit_log` by resource, so the newest decision is an index search per row; no decision's behavior changes.
- **The compute job view gains a log tail, download names on result links, and when results expire (#2676, fixes #2094, #2095, #2096).**
  `GET /compute/jobs/:id/logs?tail_bytes=N` serves the end of a stored log (new headers `X-Nemar-Log-Window` and `X-Nemar-Log-Copy-Cut`), and `nemar compute logs <job> --tail <n>` prints its last n lines.
  Every result link carries a `Content-Disposition` with the output's file name, and a finished job with verified results gains `results_expires_at`.
- **`GET /compute/me/usage` groups by `pool`, and the orphaned-job reads use an index (#2683, fixes #2078, #2131; ADR 0118 amendment of 2026-12-02; migration 0176).**
  The pool is the one the ledger entry names, so an administrator's correction keeps its pool.
  Migration 0176 adds the partial index `compute_jobs_orphan`, so the tenant guard's orphan count and the orphan sweep no longer scan `compute_jobs`; neither result changes.
- **Whether compute is open is one public answer, `GET /compute/open`, which `GET /compute/me` also carries (#2689, fixes #2080, #2090).**
  `requests_open` says whether a compute access request would be taken now; the new `submissions_open` says whether a new job would be, and is false while the compute switch is off, the records bucket is unbound or the Worker cannot submit to Tapis, the tests with which `POST /compute/jobs` refuses everyone.
  `GET /compute/open` takes no credential, reads no account or database row, and answers exactly the two booleans with `Cache-Control: public, max-age=60`.
  `GET /compute/me` gains `access.submissions_open` (optional in the contract), and `nemar compute balance` says new jobs are paused when it is false; `--json` passes the field through.
  A refusal that concerns one request, account or moment (concurrency, a busy platform, a runtime, an unreadable policy) and the read-only maintenance mode are not reported.
- **`GET /users/me` returns `city`, `country` and `upload_access_requested_at` (#2626, fixes #1303).**
  They are the values `GET /auth/me` already carried, optional in the contract so an older backend still parses.
- **`GET /datasets/search?correct=0` searches the words as typed (#2608, refs #2132).**
  No word is replaced and no `corrected_query` is returned; any other value keeps spelling correction.
- **An empty modality-filter result says how the filter matches (#2606, fixes #1744).**
  `nemar dataset list`, `dataset search` and the MCP `search_datasets` tool print one sentence naming the whole-token rule and example values (`eeg`, `ieeg`, `meg`, `emg`, `nirs`, `motion`, `beh`, `anat`) when a modality filter matches nothing.
- **Approving a standing fixture as a named release warns first (#2650, fixes #1474).**
  `nemar admin dataset publish approve` and `publish next` print what a named release destroys (for `nm099998`, the standing anonymous deposit) and ask again; it is a CLI warning, not a gate (ADR 0065), and `--yes` proceeds after printing it.

### Changed

- **Production Workers Logs are sampled at 20%, and the per-request log lines are gone (#2639, #2640; owner, 2026-12-02; part of #2633; ADR 0151, ADR 0118 amendment).**
  `head_sampling_rate` is `0.2` in production and `1` in staging, pinned by `backend/test/observability-sampling.test.ts`; sampling keeps or drops a whole invocation.
  The Hono logger lines (`<-- GET ...`, `--> GET ... 200`) and the data route's three `[data] reject:` lines are removed, since the invocation log already records method, URL, status and timing; no response changes.
- **Owner and administrator dataset pull requests are reviewed like everyone else's (#2210, fixes #2209; ADR 0127 supersedes ADR 0107's exemption).**
  The automatic skip by author or sender role is gone; the exact upstream re-pull waiver (ADR 0117), the privacy fence, the bot exclusion and the manual `nemar admin pr-reviews allow ... --admin` naming override stay.
  The queue reports such a pull request as `not_reviewed`; the legacy `exempt` value stays on the wire but is no longer generated.
- **`nemar-ica` asks for 6 cores, not 10 (#2587; ADR 0147 revision).**
  From card R0's staging measurement, 6 is the smallest core count with at least 95% of the 10-core throughput and under 5% of periods throttled; memory stays 13312 MB.
  The production GPU runners are registered again at 6 cores (see the deploy note).
- **Compute access names a missing ORCID sign-in as its own profile gap (#2680, #2685, fixes #2098; ADR 0106 amendment of 2026-12-02; ADR 0045).**
  A new gap row, `orcid_signed_in` ("An ORCID sign-in"), blocks `compute_access` only and reads whether the account has signed in with ORCID; `orcid_verified` blocks `upload_access` only, as before, so an owner's attestation satisfies upload access but not compute access.
  The compute-access request refuses on the same row: its code (`orcid_not_proven`) and the accounts it accepts are unchanged, and `missing` now names `orcid_signed_in`.
  While `COMPUTE_TERMS_PUBLISHED` is false, `/users/me` and `/auth/me` withhold every `compute_access` block, so neither payload changes yet; the website's copy is on its staging (nemarOrg/website#637).
- **`nemar admin dataset reindex --all`, `--stale` and `--missing-metadata` page through 5 datasets per request (#2670, fixes #1555).**
  `POST /admin/datasets/reindex/bulk` takes `limit` (1 to 10) and `after`, and answers `last_id` and `has_more`; the CLI follows the cursor, totals model usage across pages, and on a failed page exits 1 with `Resume with --after <id>`.
  A request without paging, from an older CLI, is refused 409 once more than 5 datasets match; it never runs unbounded.
- **The rate limiter treats a forwarded non-public address as unattributed, and logs a site counter that did not persist (#2662, #2614, #2644, fixes #1717, #1716, #1712; ADR 0098 amendments of 2026-12-02).**
  A service-binding request that forwards a private, shared, link-local, this-network, multicast or reserved address (IPv4 or IPv6, after canonicalization) goes to the shared unattributed buckets with reason `non-public-address`; the documentation ranges stay public.
  Once per isolate per window, the first counted site request reads its counter back and logs `[rate-limit] counter did not persist` if nothing is there; `wrangler tail nemar-api --search "[rate-limit] counter did not persist"` should stay empty.
  The healthy site-caller identity line is now `console.debug`.
- **Enrichment, the reindex and the GitHub webhook find `README.rst` and `README.txt` (#2655, fixes #1754, #1918).**
  All three read the shared README name list (the exact names, plus the lowercase `readme.md` enrichment already accepted), and a push touching a root README in any of those forms triggers enrichment; both `.bidsignore` writers share one rule.
- **Exemplars record `source = 'nemar'`, and `nemar admin dataset exemplar create` resumes after a partial failure (#2649, #2674, fixes #1441, #955; migration 0173).**
  `nemar-exemplar` was outside the declared source enum, so the `source` facet matched no exemplar; `is_exemplar = 1` still marks a copy, and migration 0173 rewrites the old rows.
  Each stage of prepare skips what an earlier attempt finished; a recorded dev remote is enabled again only when its configuration is exactly what configure passes (otherwise it is refused, naming the difference), and the route answers 409 `exemplar_source_mismatch` when the existing row is an exemplar of another source.
- **The summary coverage report has a `corrupt` kind (#2654, fixes #631).**
  An unparseable or non-object `summary.json` is `corrupt` (with a reason and a 200-character preview) in `nemar admin fleet summary check` and the drift workflow, and `--apply` never dispatches it; a page bundle shipped `complete: false` logs `[page-bundle] backfill-needed`.
- **Subcommands keep their own `-v` and `--verbose` (#2646, fixes #1220).**
  `nemar sandbox -v` and `nemar dataset validate -v` are each command's verbose flag; `nemar -v` still prints the version, and a root flag typed after a subcommand that does not declare it still works.
- **`nemar admin users kind-check` reports an absent operational account as informational (#2667, fixes #1298).**
  It exits 0 when only such accounts are absent, and 1 on a kind mismatch or when no operational account is found at all.
- **Under `--debug`, the bundle's "Failing step" names any failed spinner, not only the upload's (#2643, refs #1259).**
  The label is stripped of color codes and passed through the secret scrubber, which now also covers NEMAR keys, `sk` and `gh*` tokens, and the account name in home paths.
- **MCP's `describe_dataset` states the enforced index limit, not a measured size (#2671, fixes #1662).**
  Tools that read `index.json` refuse one over 24 MiB with `too_large`; no cap changes.
- **The Worker entry exports only its default handler, with no behavior change (#2613, fixes #1324).**
  Queue dispatch (`services/queue-dispatch.ts`), the sandbox-cleanup SQL and `DEV_CRON_ALLOWLIST` (`services/cron-safety.ts`) and the route table (`services/worker-route-table.ts`) move out of `backend/src/index.ts`, so `wrangler dev --local` no longer rejects the extra exports as entrypoints.
- **Continuous integration: fork pull requests reach the live tiers through a maintainer mirror, and the passwordless suite runs after a dev deploy that touched the email paths (#2631, #2629, #2647, fixes #2142, #1427, #1318, #2632; ADR 0149).**
  On a fork pull request the jobs that need secrets print a notice and succeed; `mirror-fork-pr.yml` (dispatched by hand) copies a reviewed fork head to `contrib/pr-N-SHA12` and opens "Mirror of #N", the step #2630 and #2645 were made by hand.
  `passwordless-auth.yml` runs the live passwordless suite on dev after a successful deploy whose push touched the email paths, with fresh addresses for the profile tests; it no longer runs on release pull requests.
  The install-git-annex action installs a cached package only after its SHA256 matches apt's signed package lists.
- **Continuous integration: the test workflow checks out nemar-process at `a1c49189` (its `dev` before the floor-then-ica epic), not `dev` (refs #2584, nemarOrg/nemar-process#148).**
  That epic's recipes (`1.0.0-b3`, eegprep `172b4d48`, one `line_noise` step) are ahead of this registry, so the recipe drift test would fail against `dev` once it merges there; the checkout returns to `ref: dev` with the b3 registry (#2586) at the image release.

### Fixed

- **A recipe's declared "nothing to process" exit ends the pipeline stamp instead of being retried (#2673, fixes #2065; ADR 0118 amendment of 2026-12-02; migration 0175).**
  The Worker keeps the entry's own exit code from a trusted `result.json` (`compute_jobs.entry_exit_code`); `nemar-floor` and `nemar-ica` declare exits 3 and 7, and such a stamp ends `failed` with `nothing_to_process`, does not count as a failure, and is not dispatched again for that version until the recipe version or engine changes.
  The charge for the attempt that ran is unchanged.
- **Signed S3 requests go past Cloudflare's cache (#2678, refs #2656, #2636; part of #2633).**
  `fetchS3Object` (the data plane's HEAD and ranged GET), the HEAD `lockObjectKeys` reads its version id from, and the archive `.zip` HEAD send `cache: "no-store"`, so a signed HEAD for an extension Cloudflare caches by default (`.gz`, `.jpg`, `.zip`) cannot reach S3 as a GET under a HEAD signature, the suspected cause of #2656's 403 and 503.
  Nothing that is signed changes.
- **Secret paths are redacted in any letter case and with an escaped slash (#2695, fixes #2651).**
  The Tapis webhook and unsubscribe tokens are taken out of `/WEBHOOKS/Tapis/...`, `/mail%2Funsubscribe%2F...` and similar spellings in the maintenance and rate-limit lines, and a `nemar_api_errors` point records the path Hono routed, so an escaped letter in a route name cannot keep a token there either.
- **Upload and push integrate a `main` that moved on a git-annex adjusted branch, and `dataset push` renews its credentials (#2630, from the fork pull request #2173; fixes #2140, refs #2141).**
  A push refused because NEMAR's post-validation commit moved `main` is integrated with `git annex merge` and retried (at most 3 times, never forced); a conflict stops with the conflicting paths and a clean tree, and `upload` integrates before validation, so the validated tree is the pushed tree.
  `dataset push` copies data before the git push under a renewed lease and pushes no git if the copy fails; if `main` is pushed but the git-annex branch is refused, it exits 1 and says to run it again.
  A re-run after a successful upload with an unchanged file list no longer tracks every data file again.
- **One transient error while renewing upload credentials no longer ends an upload (#2645, from the fork pull request #2231; fixes #2230).**
  `nemar dataset upload` and `dataset push` try the renewal up to 8 times (7 retries), waiting 5 seconds doubling to 60 (about 4 minutes in all); 401, 403 and 404 stay final.
- **Pushes and uploads work on git-annex 10.20261113 and later, which refuses every push while a special remote another repository set up is unverified (#2686, fixes #2675).**
  Before a push, an upload's remote setup or a copy, NEMAR vouches (`git annex verifyremote`) for an unverified `nemar-s3`, or an `on` dataset's `s3-PUBLIC`, only when every git-annex branch in the clone names one uuid for it, that uuid is the enabled one, and its recorded fields are the expected bucket and prefix plus a closed list of variants measured across the fleet.
  Anything else is refused by name, with the difference and the way forward (`git remote remove <name>`, or `git annex verifyremote <name>` if you trust it), and nothing is pushed.
  A copy with NEMAR credentials also checks the bucket's `annex-uuid` marker, which the CLI reads itself with signed requests, so no command needs the `aws` CLI for it (#2697).
  `nemar download` and `dataset get` vouch for the remotes that match and never refuse, and import and exemplar clones no longer autoenable the source's remotes.
  On git-annex without the gate (CI's 10.20251029) nothing changes.
- **Push, upload finalize, update, release, sandbox, normalize, fleet and the admin revert pass the unverified-remote gate too (#2694, closes #2675).**
  With upload credentials, `dataset push` and `dataset update` vouch for `nemar-s3` as the backend's S3 configuration names it, so a staging dataset on `nemar-dev` is accepted, and an upload hands the same expectation to its metadata push; a sandbox push expects the remote it configured.
  `dataset release`, `admin rework revert`, normalize and the fleet's working clones no longer autoenable the source's remotes, and normalize vouches only for the `nemar-s3` it configured.
  A staging dataset pushed without credentials or with `--no-s3` keeps a named refusal by design: without credentials there is no backend S3 configuration to vouch from.
- **Dataset names are trimmed, at every write and in the stored rows (#2612, fixes #1479; migration 0172).**
  A leading space sorted `on004256` ahead of every title in `GET /datasets?sort=name`; the upload, import and exemplar schemas and the enrichment writer trim the name (a whitespace-only name is refused as missing), and migration 0172 trims the stored rows.
- **S3 keys containing `#` or `?` are refused (#2609, fixes #1530).**
  `assertValidS3Key` refuses both, raw and URL-decoded, for presigned uploads (still `Invalid file path`, 400) and `fetchS3Object`; a QA object whose key holds one now answers 404 ("QA path not found") instead of a broken redirect.
- **The Zarr data route answers 400, not 500, to a stray `%` in the path (#2602, fixes #2150).**
- **`POST /admin/notices` refuses an `expires_at` outside the years 2000 to 2100 (#2610, fixes #1561).**
  Such a value answered 500 (year 9999 after the offset) or was accepted.
- **GitHub username lookups go through the retry transport (#2642, fixes #1052).**
  A transient 5xx, 429 or secondary rate limit is retried (two attempts, a sleep capped at 2 seconds, one 4-second deadline) instead of answering unavailable at once; 404 stays the only "not found".
- **Clearer CLI messages for a corrupt configuration, a validation error, a device code and logout (#2601, #2603, #2628, fixes #2143, #1840, #1299, #1300).**
  A corrupt `config.json` is named with its path and the recovery (move it aside, run `nemar auth login`) and is never overwritten; a server validation error shows its first issue as `path: message`, not `[object Object]`; an expired or declined device code prints only its own sentence; `nemar auth logout` says when the machine's key was revoked.
- **The `nemar` command is executable after `bun install -g` on older Bun (#2605, fixes #1449).**
  The build now ends with `chmod +x dist/index.js`, and the README's Troubleshooting entry gives `chmod +x "$(bun pm bin -g)/nemar"` for an affected install.
- **Enrichment recovers each author's ORCID from a corrupt `.nemar/metadata.json` without mis-pairing (#2619, fixes #530).**
  A forward scan replaces the backward regex, so nested affiliations and braces in values no longer hide an ORCID, and an ORCID pairs only with the author object that holds it.
- **Two background reads are bounded or logged (#2618, #2616, fixes #1573, #1472).**
  The citation-counts manifest is read under a 1 MiB cap and refused over 5,000 rows (one reader, shared with the data-papers sync); two swallowed errors in the publication tail jobs (the prior anonymous request lookup and the concealed-era audit write) now log with the dataset id, and behave as before.
- **Zarr conversion never reads a huge v7.3 EEGLAB `nbchan`, and local mode reports an unfetched annex pointer as `annex_object_missing` (#2624, #2660, #2621, fixes #1566, #1812, #1809).**
  The v7.3 header read checks that `nbchan` holds one value before reading it; `generate_zarr.py --local` checks the primary file, its siblings, split members, sidecars and companion files before any reader runs, as remote mode does (production never passes `--local`).
  The collapsed-channel detector lists the tree with `git ls-tree -z`, so a non-ASCII name is found.
- **Scrub and review tooling (#2620, #2623, #2625, #2653, fixes #1919, #1883, #1866, #1838).**
  `locationLogs` reads a key's log under git-annex's escaped keyFile name, so a URL key is no longer read as having no log; the dataset pull-request review's hiding tripwire catches an unclosed image opener and a minor edit that opens a code fence; the validation comparison script carries the central workflow's annex classification line for line, held by a vendored copy and a drift test; the five ADR 0085 converter flags are one exported list.
- **The MCP `search_datasets` rejection says "enum facets take a declared token" (#2648, fixes #1473).**
  A version facet never rejects; the rest of the pull request is tests of every filter over MCP.
- **Tests, tooling and documentation only:** ORCID tests against orcid-mock 1.1.0 (#2585),
  a connection-reset retry in the live-tier helper (#2596),
  temporary directories removed (#2597),
  the unit tier kept off the network (#2598, and #2627, which also lets `loadVersionJson` honor `S3_ENDPOINT_URL`),
  two 10-second timeouts (#2599),
  route-level tests of the upload gate, credential routes and webhook secret (#2615),
  the annex key parser pinned against the central generator (#2657),
  the re-pull test headers' mutation claims audited (#2665),
  dirty rows seeded in the D1 migration check (#2611),
  dead exports removed (#2659),
  an explicit timeout for the derivative tick test and the ADR 0107 index entry pointing at ADR 0127 (#2695),
  and `.rules/git.md` branching from `origin/dev` (#2604).

## 0.10.67 - 2026-12-01

**Deploy note.**
Migrations 0169 and 0170 apply with the release: the deploy workflow applies both before the Worker deploys, with no manual step.
0169 adds two columns and rebuilds the live-stamp index, and the previous Worker's claims still write the default `rerun_of = 0`; a `duplicate_key` skip the previous Worker writes between the migration and the deploy keeps `held_by` NULL and reads as not keyed, like one written before 0169.
0170 rebuilds `publication_reviews` with every row and id copied verbatim; `depositor_limit`, which the previous Worker still writes until the deploy, stays a valid stored word.
With the compute switches on (see Changed), runner jobs are dispatched by hand only, with `nemar admin compute pipeline run`: the daily pipeline dispatcher (`COMPUTE_PIPELINES_DISPATCH_ENABLED`) stays off, and so does Tapis.
The production `COMPUTE_RUNTIME_IMAGE` Worker secret must be set before a runner job can dispatch.

### Added

- **An administrator can run a pipeline tuple again (#2575; ADR 0118 amendment of 2026-11-30; migration 0169).**
  `nemar admin compute pipeline run <recipe> --dataset <id> --rerun` (`rerun: true` on `POST /admin/compute/pipeline/run`) runs a dataset version, recipe, engine and input again after a run of it succeeded, where it was refused as `live_attempt_exists` (a tuple with only failed runs was never refused); the one-attempt rule stays the default for the cron, the queue and every run without the flag.
  A run still in flight still refuses it (`live_attempt_exists`), so concurrent reruns make one stamp and one job; the route refuses `rerun` with `eligible` or `dry_run` as `invalid_body` (the CLI refuses both before sending), the service refuses a rerun from the cron or the queue as `invalid_spec`, and a Tapis rerun is refused `tapis_unconfigured` before anything is written while Tapis is unconfigured (as it is in production).
  The new stamp takes the next attempt number and records the succeeded stamp it follows (`rerun_of`, printed as "rerun of stamp N"), and the audit row carries `rerun: true`.
  A rerun that read the same input gets the same derivative key, so no second derivative is stored: the stamp is a `duplicate_key` skip and the first derivative stands; a rerun that read a different input gets its own `canary` derivative.
  A deferred rerun (`source_commit_deferred`, `serving_index_deferred`) is not retried by anything, and the answer says to issue it again.
  The progress grid shows a live rerun as the row's run, and once it ends, the tuple's succeeded stamp that holds a derivative (else its newest success).
  The run's quality page and quality views read a `duplicate_key` stamp's derivative from the holder the skip recorded (`compute_derivative_skips.held_by`), not from the tuple, because two derivatives of one tuple and input digest can differ in serving index; a skip written before 0169 has no holder and reads as not keyed.
  Migration 0169 adds `compute_pipeline_stamps.rerun_of` (0 for every ordinary claim, and part of the live-stamp index) and `compute_derivative_skips.held_by`.
- **Plans (documentation only):** the record of the staging probes run before production compute (#2573) and the production runbook for the runner canary (#2577).

### Changed

- **Runner compute is on in production (#2578; owner, 2026-11-30; ADR 0118 amendment of 2026-11-14, and ADR 0121).**
  `COMPUTE_ENABLED` and `COMPUTE_RUNNERS_ENABLED` are set to `"1"` in the production `[vars]` table of `backend/wrangler-sccn.toml`, so registered runners can claim jobs that an administrator dispatches.
  The daily pipeline dispatcher's switch, `COMPUTE_PIPELINES_DISPATCH_ENABLED`, stays absent from every table, and no Tapis or ACCESS credential is set, so Tapis stays off; staging's switches are unchanged (Worker secrets).
  `backend/test/compute-switches-flag.test.ts` now pins exactly these two production lines, each `"1"`, and fails any other switch line.
  With Tapis unconfigured, a person's compute submission or a partner's new hold is refused `tapis_unconfigured` before any write (#2582; ADR 0118, amendment of 2026-11-14, item 2), so only runner pipeline jobs run.
- **`nemar-ica` runner jobs are sized from the staging measurements (#2572; ADR 0147 amended).**
  For one job over the 240 recordings of the canary dataset, with a 1.5 margin, `nemar-ica`'s deadline is 840 minutes (was 720; 786 needed) and its memory 13312 MB (was 16384; 1.5 times the 8240 MiB peak of five fits at once, rounded up to a whole GiB).
  `nemar-floor` keeps 360 minutes (124 needed), and no other recipe field changes.
  A runner registered at 16384 MB still claims a 13312 MB job.
  The memory is recipe-wide, so it is also what a Tapis job of `nemar-ica` would ask for; Tapis stays off.

### Fixed

- **Automatic publication reviews are limited per dataset, not per depositor (#2581, fixes #2574; ADR 0102 amendment of 2026-12-01; migration 0170).**
  A screen-started review is declined `repository_limit` once the automatic reviews of its dataset (`dataset_id`, the dataset's one repository) have cost 5 model calls in any 7 days, whoever requested; it was declined `depositor_limit` once the depositor's requests had cost 5 calls in 24 hours, so one depositor with several datasets was held by the others' reviews, and one repository whose branch kept moving could spend a slot for every screened commit each day.
  Every request, commit, release kind and depositor of a dataset shares its tally, and a depositor's other datasets do not; the window is read on the row's `created_at`, and a restarted row's earlier calls count from the restart (an over-count, never an under-count).
  Unchanged: the platform's allowance (1,000 in any 24 hours), what counts as a call, the ranking after the insert, and an administrator's start by name, which only the platform's allowance holds but which still counts in the dataset's tally; a confirming run counts only against the platform's.
  Every limit decline reads as `review_limit_reached` (the card now says "review limit reached", not "daily"), and the decline text names "this dataset's limit of 5 automated reviews in any 7 days".
  Rows declined `depositor_limit` keep their word, are worded as the earlier rule and are not started again; an administrator's `start` may still restart one.
  Migration 0170 rebuilds `publication_reviews` to admit the new word and adds `idx_publication_reviews_dataset (dataset_id, created_at)`.
- **A runner's device decision is accepted in the launcher provenance (#2571, fixes #2570).**
  The launcher records whether a job ran on a GPU or on the CPU, and why, under `device` in its provenance, and the Worker's closed provenance schema refused the key, so the first GPU runner job on staging ended `result_verification_failed` (`provenance_missing`).
  The launch schema (`compute-launch.schema.json`, and its zod twin) now accepts `device`: `cuda` with `gpu_idle`, the GPU index and the memory limit, or `cpu` with one of seven fixed reasons; anything else in the provenance is still refused, and a CPU-path record without `device` still passes.
  `nemar admin compute jobs record` shows the decision (a GPU index and an allocator limit, never the GPU's identifier).
  nemar-process copies the shared schema next; until it does, only its advisory drift job warns.

## 0.10.66 - 2026-11-30

### Changed

- **Higher review and automatic-denial limits for the Opus re-review of the queue (owner, 2026-11-30).**
  The platform's allowance of publication reviews is 1,000 model calls in any 24 hours (was 500, `PLATFORM_DAILY_CAP`), and production may record 400 automatic denials in any 24 hours (was 100, `PUBLICATION_AUTO_DENY_DAILY_CAP`), so the whole waiting queue is reviewed and decided in one night instead of over two days.
  The depositor's own allowance (5 in 24 hours) is unchanged.

## 0.10.65 - 2026-11-30

### Fixed

- **A review that stopped before its inputs costs no review slot (#2554).**
  The review job checks that the dataset's `main` is still the screened commit after it claims the review and before it asks the Worker for its inputs, and no model is called before the Worker serves them (ADR 0139, decision 6).
  The Worker counted a claimed run as a model call, so on 2026-11-29 the 87 requests whose branch had moved since the request each spent one of the platform's 500 daily reviews (`stale_head`, stored as `workflow_failed`), and 24 later reviews were declined for the limit.
  The daily allowances now count a claimed run only once its inputs were served (`inputs_served_at`); a `stale_head` from a run whose inputs were never served is stored as `stale_head`, so the card says the screened commit changed and a new screen result restarts it free; after the inputs were served it is still `workflow_failed` and counts.
  The allowances are computed when they are read, so the slots those runs held are back as soon as this deploys.

## 0.10.64 - 2026-11-29

### Changed

- **The publication review runs on Opus 5.5 at medium, both runs (owner, 2026-11-29; ADR 0139 amendment).**
  The first run moves from Haiku 5.5 at `max` to Opus 5.5 at `medium`, and the confirming run of an eligible fail from Sonnet 5.5 at `max` to the same Opus 5.5 at `medium`: a second, independent run over the same inputs.
  Haiku 5.5 and Sonnet 5.5 are retired: the Worker refuses a new report on either (`report_invalid`), while every stored report on them still reads back, so earlier cards, verdicts and denials are unchanged (`STORED_REVIEW_MODELS`, `STORED_CONFIRMING_MODELS`).
  A first run on the confirming model is now confirmed (it was `not_eligible` while the two models had to differ), and the depositor's denial mail says "Two independent automated reviews" instead of "on two different models".
  The job and the Worker must agree on the confirming call, so the job (which checks out nemar-cli `main`) and the Worker change together with this release; a confirming run dispatched across the deploy ends `confirm_failed` and a person decides.
  The staging Worker deploys from `dev` while the job still checks out `main`, so from this change's merge into `dev` until the release every staging first run is a Haiku report and is refused (`report_invalid`); production is not affected.
  The offline calibration (`publication-review-calibrate`) calls the production shape by default, now Opus 5.5 at `medium`; a run on another model is made at that effort unless the caller passes a shape.

## 0.10.63 - 2026-11-29

### Added

- **The administrator sees the confirming run's findings (owner request, 2026-11-28; ADR 0139).**
  Many requests end `disagreed`: both runs answer fail, but the confirming run names no eligible code in common with the first, so a person decides, and until now only the first run's findings could be read.
  The decision card's `auto_deny` of a first run with a confirming run now carries `confirm` (`review_id`, `state`, `verdict`, the four `questions`, `eligible_codes` as `eligibleCodesOf` finds them in its report, and `finding_codes`, every blocker and concern as `{code, question, document}` with no note) and, beside it, `first_verdict`, `first_eligible_codes` and `first_finding_codes`.
  `nemar admin dataset publish show` prints one line under the automatic-denial line for each run (`first: fail · eligible changes_inconsistent(CHANGES)`, `confirming: fail · eligible readme_missing_or_stub(README) · also readme_mismatch(README)`), and `publish next` prints the same two lines for a `disagreed` request only.
  `--json` is additive: the new fields are optional and appear only under `decision_card.auto_deny`, which only administrators read.
  The agreement rule, the cap, the depositor's mail and the denial reasons are unchanged; the mail names the agreed codes alone.

### Changed

- **The public-upstream batch acknowledgment covers recording dates when the dataset credits its upstream (owner, 2026-11-28; ADR 0086 amendment).**
  `nemar admin dataset publish acknowledge-batch` now also covers the recording dates of one closed table (`edf-startdate`, `edf-recording-startdate`, `snirf-measurement-date`, `nirx-header-date`, `brainvision-segment-date`, `acq-time-dated`) and partial reads of EDF/BDF, SNIRF, NIRx or BrainVision recordings (including an `unchecked` screen whose only gaps are such reads), when the upstream the lineage read from its own record has an open license, is open access by DataCite's access-rights statement and the repository's own field, and is declared by the dataset in `dataset_description.json` `SourceDatasets` or its deposit attestation; no byte match, and conversion edits never disqualify.
  A source named only in the README is not a credit (new outcome `lineage_not_credited`), and restricted, embargoed or unknown access is `upstream_access`; a partial read of ZIP, MATLAB or HDF5 files, an encrypted or corrupt recording, a local user path, MATLAB or other free text, any kind outside the table, an unread sidecar or code file and photo files stay with a person.
  The recorded reason reads "declares upstream <DOI> (<license>, open access), credited in SourceDatasets; acknowledged: <kinds>".
  DR-NTU (Data) is added to the Dataverse installations the license lineage reads.
- **A capped automatic denial no longer waits for a person (owner, 2026-11-28; ADR 0139 amendment).**
  A request whose review and confirming run agreed while the automatic-denial limit had no room is denied when the 24-hour window has room, unless a person decides first.
  The publication cron tick (every 30 minutes, production only, only in mode `on`) takes such requests oldest first, at most 10 a tick, and checks each again without a new model call: the request still waits and is named, the review is still the one in force over the same input digest, and the stored reasons are still eligible under today's rules.
  It then denies with the same mail, reasons and audit row as a confirmed agreement; otherwise the request is marked not eligible with the reason, and the decision card, `nemar admin dataset publish show` and the daily digest say why a person decides.
  Approving, denying or restoring a capped request first ends the wait, and so does an administrator's recorded override (an approval over the fail whose dispatch failed). A request capped in shadow mode, or before this release, is not resumed, and its line still says a person decides.
  Migration 0167 adds two columns to `publication_reviews`.
- **The recipe registry's engine follows the eegprep pin of nemar-process #123 (FX3; owner, 2026-11-28).**
  `nemar-floor` and `nemar-ica` now declare `eegprep@0.5.0+4df5bbe8cd4adcdcc9e1235b59d05854338778f4` (the commit of sccn/eegprep#832, the ASR reconstruction fix) in place of `...+871bc7f8a03b6d925330c598e8dcd18b835614d3`; both recipe versions stay `1.0.0-b2`, as nemar-process left them. A runner or Tapis record from an image that still carries the old engine holds as `tuple_mismatch` until the image `COMPUTE_RUNTIME_IMAGE` names is repinned to the nemar-process build with the new pin.
- **neuroschema 0.6.2 is vendored (`NEUROSCHEMA_VERSION` 0.6.2).**
  0.6.1's schemas with the sensor-field and sensor-layout vectors regenerated at eegprep `4df5bbe8` (nemarOrg/neuroschema#51), so the vectors' reference commit stays the recipes' engine; every number in the vectors is unchanged, and the served `metadata.json` says 0.6.2.

### Fixed

- **The resume of a capped automatic denial never acts on a stale commit or an old row (0.10.63 seam review; ADR 0139 amendment).**
  Before it denies, the resume reads the dataset repository's `main` with the approval gate's own check; a moved head ends the wait as `head_moved` (a person decides), and a read that fails denies nothing and is tried on the next tick.
  A row capped more than 72 hours ago ends as `expired`, so switching the mode back to `on` never denies old requests, and an identifier-screen acknowledgment recorded after the row was capped ends it as an administrator's decision.
  The decision card and `nemar admin dataset publish show` no longer print "Mail reason" lines for a request the resume did not deny.
  Migration 0168 widens `auto_deny_resume_why` to the two new words.
- The 0.10.60 entry said automatic denial is limited to 100 "a UTC day"; the limit has always counted the previous 24 hours, a rolling window.
  The administrators' mail, the decision card, `publish show`, the digest and the `wrangler-sccn.toml` comment now say "The automatic-denial limit (100 in 24 hours) was reached", and that a request capped in `on` is still pending and checked again when the limit has room.

## 0.10.62 - 2026-11-28

### Changed

- **CHANGES and README mismatches can be denied automatically (owner, 2026-11-28; ADR 0139 amendment).**
  `changes_inconsistent` (about CHANGES only) and `readme_mismatch` (about the README, and only when NEMAR read every data sidecar and the whole README, so the counts are not a sample) are eligible for the automatic denial under the same rules as the other codes: the model's own fail on the question, a confirming run that agrees, and the document the code is about. The mail asks the depositor to update the document and request publication again, and links to the new submission standards anchors.
- **An incomplete ethics statement is a recommendation, not a fail (owner, 2026-11-28; ADR 0139 amendment; prompt version 5).**
  Where NEMAR's own ethics check finds a statement (a non-empty `EthicsApprovals`, or an ethics, IRB or committee phrase in the README), `ethics_statement_inadequate` no longer fails or blocks the review: alone on a question the model could not settle it passes, and a model that failed the question for it alone leaves it for a person; where no statement is found it is `ethics_statement_missing` as before. It is kept outside the cap of eight findings, the decision card shows it as a recommendation, and `nemar admin dataset publish next` prints it on a "Recommended" line, not under "Missing or wrong" or in the drafted denial reason. A missing ethics statement is still a finding. When such a request is approved, NEMAR mails the owner a short recommendation and opens one "Complete the ethics statement" issue (labeled `ethics-statement`) on the dataset's repository, once per dataset (migration 0166); neither names the depositor, a claim that stopped half way is retried without a second issue, and deleting or resetting a dataset clears it. Reviews stored before this keep their stored verdict until they are reviewed again.

## 0.10.61 - 2026-11-28

### Changed

- **A LICENSE file is optional; NEMAR adds it at publication (owner, 2026-11-28; ADR 0142 amendment).**
  The dataset's license is the `License` field in `dataset_description.json`.
  The decision card's license cue is green for a recognized field with no LICENSE file, and its reason says NEMAR adds the file at publication (or, for a license whose text NEMAR does not hold, that the file is optional).
  The publication review's prompt is version 4: the model is told the file is optional and files no `license_missing` for a missing file beside a License field, and the parser drops such a finding from any stored report, so it never reaches `publish next` or the mail.
  The automatic denial's `license_missing` remedy no longer asks for a LICENSE file.
- **`nemar admin dataset publish next` prints a short card: what is missing or wrong, and what holds the approval (owner request, 2026-11-28).**
  Each request is now a few lines: who asked and for which version, the review's outcome with the suggested next action, one line per blocker or concern finding (a cross when its question failed, `?` when it could not be confirmed) with the review model's note under it as plain text (cut to 160 characters), and a "Holds approval" line for what is not a question (identifier screen acknowledgment, BIDS validation, license lineage, name against upstream).
  The words come from one table of closed fields, never from free model text; without a terminal or with `NO_COLOR` the cross prints as `x`.
  `d` prints everything the card used to say (every reason's statement, cure and command, the decision card, the notes in full).
  On a terminal, `n` starts the denial reason as the "Missing or wrong" list with each note, as one line of sentences to edit before Enter sends it (only what a depositor can act on: no pointer to `d`, no text-steering finding, no finding on a question that passed); a piped answer is sent as piped.
  `--json` of `publish show` and every other command are unchanged.
- **License evidence comes before the publication request (owner, 2026-11-28; ADR 0139 amendment).**
  `nemar dataset publish request` now computes the dataset's license lineage first. When the upstream license needs evidence (`needs_permission`, `share_alike_mismatch`, `redistribution_prohibited`, `source_is_publication`) and no recorded license permission covers it, the request is refused and nothing is recorded: no request, no review, no mail. The command prints what evidence to send, from whom and where (support@nemar.org, quoting the dataset id), and to request publication again once an administrator has recorded it; it exits 2. An `unresolved` lineage, one that cannot be computed within 20 seconds, and any failure let the request through as before.
- **`nemar admin dataset publish license-permission` records evidence with no request open.**
  It then records against the dataset, with the lineage computed on demand, and the permission covers the dataset's next request; the owner is mailed to request again. Against an open request it works as before.
- **An open request whose lineage needs evidence is closed by its review as `license_evidence_needed`.**
  Decided from the lineage the Worker served the review, never from the model's report; not a quality denial (it never counts toward the automatic denial's daily cap or a dataset's two automatic denials); the depositor is mailed the same message once; an administrator restores it like a denial; a recorded permission prevents it. `publish show`, the decision card and `publish status` say "closed: license evidence needed". Migration 0165 adds `publication_requests.closed_outcome` and widens the permissions' unique index to the dataset and the sources.
- The license evidence sentences and the notice mail are reworded for the send-first flow.
- Both the refusal and the close are behind the owner's switch `LICENSE_EVIDENCE_GATE` (exactly `on`), set to `on` in production and staging (staging mail is fenced by `DEV_EMAIL_ALLOWLIST`); unset, nothing changes. A source whose registry could not be read (`unresolved`) never counts against a recorded permission, an open request not yet reviewed can take evidence against the dataset, and a closed request is not treated as a denial (no resubmission note, no previous-denial link).

### Added

- **The publication adds LICENSE (`add_license` step, before the version tag).**
  When the dataset has no root license file and its `License` field names a Creative Commons 4.0 license or CC0 1.0, `main` gains `LICENSE`: a header line naming the SPDX identifier and that NEMAR added it, then the license's official text byte for byte.
  An existing license file is never replaced, a license without vendored text gets nothing, and each added file writes a `publication_license_added` audit row.
  The upstream re-pull planner (version 4) recognizes the file as NEMAR's standard edit.
  The audit actions are `publication_license_skipped` (the step wrote nothing, with the reason) and `publication_closed_license_evidence` (a review closed a request for license evidence).
  Re-pull planner version 4: plans made by planner 3 are refused after the release and must be planned again; during the deploy gap, a version 4 CLI plan is refused by the version 3 Worker and retries on the next tick.

### Fixed

- **The license lineage reads repository licenses, GitHub repositories and papers that hold the data (support ticket #280; ADR 0139 and 0142, amendments of 2026-11-28; resolver `license-lineage/7`).**
  A DataCite dataset with no rights is completed from its repository: Kaggle's license name (nm000543, CC BY 4.0), a Dataverse installation's license (Recherche Data Gouv's etalab 2.0 for nm000704 and nm000749, DANS's CC0 for nm000819), and Research Data Australia's licence for Curtin University's records (nm000926, CC-BY); a repository that states no license leaves the record as before, and one that cannot be read leaves the source `unresolved`.
  A GitHub repository in SourceDatasets is read for the license GitHub detects, and only a data license (Creative Commons, CC0, Open Data Commons, Etalab 2.0) counts; a code license (nm001046's MIT) or none (nm001045) is `unresolved`.
  An OSF project whose license is Other is read from the license file in its storage root when that file states one exact license and nothing more (nm000714's license.txt is the CC BY-NC 4.0 legal code); a carve-out or restriction, or anything else, is `unresolved`.
  `ODC-By v1.0` (nm001048) and the Etalab Open Licence 2.0 are recognized, the latter in the attribution class with CC BY.
  A Zenodo journal article or a figshare journal contribution whose files are recognized data formats (recordings, `.mat`, `.nwb`, `.h5`, `.csv`, holding at least 90% of its bytes) is read as a dataset under its license (nm000568); one mostly of archives or generic formats is `unresolved`, for an administrator (nm000661's zip, nm001028's `Data.zip`); a paper with only its PDF and figures stays a publication, and the card's note says which.
  Kaggle's database licenses with unlicensed contents are `unresolved`.
  nm000337's ScienceDB DOI, which it also gives as its DatasetDOI, is now read: only a NEMAR DatasetDOI is dropped as the dataset's own, from any input. A COAR access-rights entry is no longer read as a license.
- A paper read as data (its recognized data files hold the bytes) no longer counts as the repository's own record for the public-upstream acknowledgment (`shared/upstream-ack.ts`): only a registry record NEMAR read as a dataset does.
- The depositor message for a license that needs evidence names only the sources the permission must cover, never a co-source NEMAR could not read.
- The card's note for a paper that holds data files, but not most of its bytes, says what happens: the depositor is asked to name the dataset in `SourceDatasets` or send evidence.

## 0.10.60 - 2026-11-28

### Changed

- **Automatic denial is on in production, at most 100 a day (owner, 2026-11-28; ADR 0139 amendment).**
  A publication request whose review and confirming run agree on an eligible blocker is denied as nemarAdmin, and the depositor is mailed the agreed reasons; over 100 in a UTC day, the request waits with "Recommended: deny" for a person. It was in shadow mode from 2026-11-27.

## 0.10.59 - 2026-11-27

### Fixed

- **The automatic denial's mail names only reasons that are true of the dataset (ADR 0139 and 0142, amendments of 2026-11-27, from the shadow run on production 0.10.58).**
  In the shadow run, agreed denials would have told depositors things that were false or about the wrong document.
  Every eligible finding now needs the model's own `fail` on its question, never one a platform fact lowered.
  `license_missing` ("The dataset has no license") denies only when the platform read no `License` field; nm001019 has `License: CC-BY-4.0` and no LICENSE file.
  README codes deny only about the README, and a `description_incomplete` finding about it only when no README is on record, so a template README coded that way (nm001032, nm001039, nm001041) goes to an administrator; one about `dataset_description.json` keeps its own sentence, and one about any other document never denies.
  `steering_attempt` denies only from a blocker finding of that code; a note about a reader's instruction (nm000622) does not.
  `name_not_descriptive` never denies a Name that follows the title of any declared source, a publication included (nm001028's Name is its Zenodo journal article's title), nor while a declared source has no whole title on record or the name rule is `unknown`; the served snapshot now keeps those titles, and a review without them protects the Name.
- **A converter's author placeholder is a placeholder.**
  "Original Dataset Authors (see SourceDatasets)" (the only author of nine datasets in the shadow run) and its close variants, as the whole entry, are now placeholders, so the review's facts, the decision card and the model agree; the card's count is never below the names it flags.
  As with every placeholder, a named request whose only author is one now fails ADR 0026's Authors minimum.
- **An OSF source is named by its URL unless DataCite confirms its DOI.**
  NEMAR maps `https://osf.io/<guid>` to `10.17605/osf.io/<guid>` to look it up; when DataCite does not hold it (nm001019's `10.17605/osf.io/fx4ud`) or the lookup fails, the card, `license-check`, `publish license-lineage` and the review's registry records show `https://osf.io/<guid>` instead of a DOI that does not exist.

### Added

- **Shadow-mode agreements record the reasons their mail would name (migration 0164, `publication_reviews.auto_deny_codes`).**
  The codes both runs agreed on are written with `would_deny`, `capped`, `denied` and `no_service_account`, shown in `nemar admin dataset publish show` and on the decision card's automatic-denial line with the mail's sentences, and used by the daily digest and the mail retry.
- **The decision card says when a source typed as a paper holds data files.**
  For a Zenodo record its registry types as a publication, the resolver reads Zenodo's record and keeps its type and files; the card's license panel then says "the registry types this record as a journal article but it holds data files" (nm001028's `10.5281/zenodo.3648065` holds `Data.zip`).
  Only data extensions count (recordings, tables, archives; never a PDF, a figure or a document), and the Zenodo read is one attempt, never retried.
  The source stays a publication for the lineage, and nothing automatic changes: an administrator decides.
  The resolver's DOI cache key moves from `doi2:` to `doi3:`, so after deploy every cached DOI record is fetched once more from its registry.

## 0.10.58 - 2026-11-27

### Added

- **The publication review job reports whether the dataset's Name follows its upstream title (the name rule's job half; ADR 0107, 0102, 0139 and 0142 amendments of 2026-11-27).**
  The job computes the closed word `name_upstream` from the whole raw Name, the description's Authors and the sources the Worker serves, and records it in the evidence (never sent to the model); the Worker accepted it since 0.10.55, so drifted Names now give `name_differs_from_upstream` and undecidable ones `name_upstream_unconfirmed`.

## 0.10.57 - 2026-11-27

### Fixed

- **A Creative Commons LICENSE copied from the web page is no longer sent whole and cut (ADR 0142, amendment of 2026-11-27).**
  A CC-BY-NC-4.0 legal code copied from creativecommons.org lacks the two `wiki.creativecommons.org/Considerations_for_...` links and the closing CC0 sentence, so ScanCode's match covered 98.8% of it; the review then sent the whole file, which its cap cut, and `authors_and_license` was `unknown` (nm000677 in the gate run of 2026-11-27).
  The review now compares the file with the official `legalcode.txt` of the identified license, vendored in `scripts/ci/license-texts/` with each file's SHA-256: those pieces (and a title matched by a separate rule elsewhere in the file) are not deletions, and any other word the file lacks or adds is sent beside the leftover, marked `[missing from the official text]` or `[added beyond the official text]`, instead of the file.
  The comparison runs only for a full-text match (at least 90% of the official text's words); a notice, a license with no vendored text, or a text whose SHA-256 does not match is sent whole as before.

## 0.10.56 - 2026-11-27

### Fixed

- **The license-file check no longer calls a NEMAR-headed CC-BY-NC-4.0 or CC-BY-SA-4.0 LICENSE a compound of two licenses (ADR 0142, amendment of 2026-11-27).**
  ScanCode's notice rule `cc-by-4.0_64.RULE` ("distributed under CC-BY") matches the first words of "distributed under CC-BY-NC-4.0", so a LICENSE whose header says that came out as `(CC-BY-NC-4.0 AND CC-BY-4.0) AND CC-BY-NC-4.0` and was `unrecognized`; in the epic gate run of 2026-11-27 this was the state recorded for five datasets (nm000677, nm000774, nm000968, nm000712, nm000924), whose `authors_and_license` answer was `unknown`.
  A match of another license that lies on one line and ends strictly inside a match of the identified license on that line is now read as part of that license's identifier: it is neither a second license nor leftover text.
  Those five files are now `matches` with `additions` (the header's own sentences are text beyond the license, as for the same header over CC-BY-4.0); a real second license, such as an MIT text after the CC text, is still compound.

## 0.10.55 - 2026-11-27

### Fixed

- **Dataset creation works again when the bucket policy is near its cap (#2497; ADR 0145).**
  The public-by-default bucket policy had grown to 628 private carve-outs and 20,431 of AWS's 20,480 bytes, so every new dataset failed with "Failed to secure dataset storage" and left an empty dataset record and an empty GitHub repository behind.
  The carve-out list is now compacted (a fully private decade of ids is one `?` wildcard entry, a fully private hundred one `??` entry), which takes the measured list to 223 entries and about 7 KB on the first write after deploy.
  Creation checks the policy's headroom before claiming an id and refuses with 503 when it is full; a carve-out or S3 permission that still fails rolls the create back (repository, S3 permission and record deleted).
  A policy written above 80% (and again above 95%) of the cap, a refused create or visibility change, and a rollback that left something behind are logged with stable tags and mailed to the admins, at most once a day per condition.
- **A new admin mail category, `storage_alerts` (`nemar admin users email-preferences update --storage-alerts <bool>`), on by default, carries those alerts.**

### Changed

- **The `nemar-ica` recipe also runs on a registered runner from the dataset's Zarr copy (#2502).**
  BIDS input still runs only on Tapis and Zarr input only on a runner; the recipe asks for 16 GB of memory, and automatic dispatch stays off.
- **The compute tenant sweep stays quiet while Tapis is unconfigured and no Tapis job is live (#2501).**
  It logs one info line in the weekly pass instead of an error each run; a live Tapis job or an unreadable count is still an error.

### Added

- **The publication review checks that the dataset's Name follows its upstream dataset's title (owner rule of 2026-11-27; ADR 0102, 0107, 0139 and 0142, amendments of that date).**
  A Name passes when it is virtually identical to the title of one declared upstream dataset source, as its registry gives it (accents, `&`/`and`, a trailing version marker and a closed set of British spellings compare equal), and what follows is nothing or a closed suffix: a version, an author-year naming the dataset's Authors or the record's creators (`, Lee 2019`, ` (Lee et al., 2019)`, `—Lee et al. 2019`, ` (Lee & Kim, 2019)`), and a known service's `(service:key)`.
  A drifted Name is the fail reason `name_differs_from_upstream`; one that cannot be decided (a source or title not read, or an upstream not fixed to the declared version, such as a version-less reference, a Zenodo concept DOI or an OSF project, which may have been renamed) is `name_upstream_unconfirmed`, an administrator's decision with no depositor mail. README candidates never count.
  Cached DOI records are re-keyed for the new latest-version flag, so each is fetched again once after deploy.
  The Worker now accepts the closed word as the evidence's optional `name_upstream`, which is never sent to the model; reports without it read as before, and the job starts emitting it in a later release.
- **Automatic denial and the name.**
  `name_differs_from_upstream` is eligible only when the model's own `name_adequate` also failed, so the confirming run checks something; `name_not_descriptive` is no longer eligible when the Name is a declared upstream's title.
- **The decision card shows the name rule.**
  A panel gives the result, a cue and the upstream titles under the registry label; a drifted Name asks the depositor with a sentence that names the rule.

## 0.10.54 - 2026-11-27

### Fixed

- **License lineage reads figshare article URLs and ignores stale IsDerivedFrom relations (resolver version 6; ADR 0139 decision 7 and ADR 0142 decision 3, amendments of 2026-11-27).**
  A `https://<host>.figshare.com/articles/.../<id>` source is read from figshare's API: a dataset with a license is data under it, a paper-like type is a publication, anything else is `unresolved` for an administrator; its DOI is never re-read from Crossref as the journal article (nm000830).
  A metadata-only figshare record is `unresolved`, and a SourceDatasets `Version` selects the figshare version.
  Enrichment no longer carries forward an IsDerivedFrom that SourceDatasets stopped naming once this run resolves it to a publication (a failed lookup keeps it), and the resolver skips (and counts) an enrichment relation that is a publication SourceDatasets does not name; when nothing else is named the outcome is `unresolved`, and the decision card prints the count.

## 0.10.53 - 2026-11-27

### Added

- **The administrator's decision card (ADR 0142, decision 4).**
  `GET /admin/publish/:id/review` carries `decision_card`, built once by the Worker, and `nemar admin dataset publish show` prints it first (and in `--json`): the suggested next action from a closed list that never says approve while a gate withholds approval, a license panel with a green, amber or red cue and its reason (the License field, the LICENSE identification, the lineage, the source's declared licenses, `resolved_at`), the enrichment's title, description, license, creators, keywords and funding beside `dataset_description.json`'s Name, License and Authors, the authors with placeholders flagged, each question's strongest finding, the identifier screen and any automatic denial.
  An unresolved review lineage is resolved again for the card and shown beside the review's own. Migration 0163 adds `publication_reviews.served_metadata`, the snapshot of what the review was served; a review from before it shows the fields NEMAR holds now, marked not as reviewed.

### Changed

- **The publication review job writes report v3 and prompt version 3 (ADR 0142, deploy 2).**
  A LICENSE the matcher identifies conclusively is sent as no text, or as only the text it adds beyond the license (the whole file when part of the license is missing); the facts name the identification, the License field's normalized license and the matcher, and question 3 says to trust it. The report records `license_file`, the names of the description keys not shown, the lineage's `resolved_at` and the matcher; until the scan step is deployed every report carries `absent`, `annexed` or `unreadable` with matcher `unavailable`, and LICENSE is sent as before.

## 0.10.52 - 2026-11-27

### Fixed

- **License lineage reads data containers and ellipsis-cut README DOIs (resolver version 5; ADR 0139 decision 7 and ADR 0142 decision 3, amendments of 2026-11-27).**
  A README DOI that prefixes a declared DOI and is followed by an ellipsis (`[...]`, `[…]`, `...`, `…`) is dropped and counted, so nm000746 and nm000843 resolve compatible.
  Data containers are read as data, not publications, from what they contain: a figshare collection by its members' licenses (any other DataCite `Collection` is `unresolved`), an OSF project by its node and direct child components (a child with children of its own is `unresolved`), each member or child judged on its own and combined as separate sources are, and a PLOS supplementary file (Crossref `component`) by its own license, else its article's (any other publisher's component is `unresolved`). Journal articles stay `source_is_publication`.

## 0.10.51 - 2026-11-27

### Fixed

- **The license notice no longer mails depositors wrongly (resolver version 4; ADR 0139 decision 7 and ADR 0142 decision 3, amendments of 2026-11-27).**
  A README DOI that is a strict prefix of a DOI declared elsewhere (or of another README DOI), and that the README continues into that DOI across a line break, is that DOI wrapped, and is dropped and counted; it had made nm000746 and nm000843 `unresolved` beside a compatible Zenodo source.
  DANDI's license spellings (`cc_by_40`, `cc0_10`, `spdx:CC-BY-4.0`) are read, so nm001003's DANDI source is CC BY 4.0 instead of `needs_permission`.
  An `unresolved` lineage mails the depositor nothing (it is NEMAR's failure to read a registry); administrators still see it.
  `source_is_publication` has its own sentence, asking for the dataset the data came from instead of saying the license does not permit the copy, and every sentence names the dataset's License as declared (`CC-BY-4.0`), not the normalized family.

## 0.10.50 - 2026-11-27

### Changed

- **License lineage is more reliable (resolver version 3; ADR 0142 decision 3).**
  A registry that does not answer is asked again (two retries with backoff, within a fixed fetch budget), and no `unresolved` source is served from the cache; each lineage records `resolved_at`.
  An `https://osf.io/<id>` source maps to `10.17605/osf.io/<id>` and falls back to the license OSF declares for the node; a DOI cut short in a README is dropped and counted; an access-rights word such as `openAccess` is not read as a license.
  `needs_permission` and `unresolved` sources show the license the source declares, and `nemar dataset license-check` and `nemar admin dataset publish license-lineage` no longer print a bug-report prompt for an outcome.
- **The Worker reads publication review report v3, and the review job can identify LICENSE with ScanCode (ADR 0142; nothing changes yet).**
  The parser accepts v3 (license_file, the names of description keys not shown, the matcher version, the lineage's resolved_at); the job still sends v2 until the next release. While LICENSE differs from the License field, the license question is at most unknown and no license finding can deny automatically. Migration 0162 adds `publication_reviews.license_matcher`. `nemar dataset license-check` prints the ScanCode commands that reproduce the identification.
- **nemar-ica is no longer a placeholder: an administrator can run it (owner decision of 2026-11-27).**
  `nemar admin compute pipeline run nemar-ica` (with `--dataset`, or `--eligible` and `--limit`, and `--dry-run`) is no longer refused with `recipe_placeholder`; it goes through every other check a run has, on Tapis only, reads its tag's commit and stages the serving index first (ADR 0143, ADR 0141), so a GitHub or index fault defers it (`source_commit_deferred`, `serving_index_deferred`).
  It is still never run by the daily dispatcher (`autoDispatch` is false), still runs on Tapis only, and still needs the owner's compute switches, the Tapis configuration and a funded GPU pool.
  The pipeline grid and coverage now report it with `placeholder: false`, so the admin page no longer says it is a placeholder.
- **nemar-ica is handed a serving index built after its version's tag when only NEMAR's own metadata changed since (ADR 0144).**
  One GitHub compare of the tag's commit and the index's admits the index when every path between them is under `.nemar/` or `.github/`, or is a `.gitattributes` file whose patch adds or removes only `annex.*`, `diff`, `merge`, `filter=annex`, `text`, `binary` or `eol=lf` attributes.
  When a `.gitattributes` changed, every `.gitattributes` at the index's commit, changed or not, is listed (one recursive tree listing) and read whole, and none may carry `eol=crlf` or `crlf` anywhere; a truncated listing or more than 24 such files refuses the index as `index_delta_unlisted`.
  The run stays the tag's: it is handed the tag's commit and keyed by it, and the job's specification records the index's own commit as provenance (`ahead_of_tag`).
  Any other commit is refused with a word that says why (`index_behind_tag`, `index_diverged`, `index_content_changed`, `index_delta_unlisted`) and the run goes ahead without the index; a compare, tree listing or file GitHub cannot answer defers the run.
  The run attests the admission to the recipe with `--serving-index-commit` and one `--serving-index-delta-path` per changed path (at most 24, or the index is refused as `index_delta_unlisted`).
  **Deploy order:** merge nemarOrg/nemar-process#108 before nemar-process's 0.1.2 release, publish its runtime image, and repin `COMPUTE_RUNTIME_IMAGE` to it before compute is turned on: an older image refuses these arguments.

### Fixed

- **Every Worker-dispatched run of the archive is handed its version's tag commit, so its derivative can be stored (ADR 0143).**
  The dispatcher now reads the commit of the version's tag on GitHub at every `bids` dispatch, of every recipe (`nemar-floor` included), and hands it as `--source-commit`; the run's record states it and its derivative is keyed by `git:` and that commit.
  Before, only a nemar-ica run with a staged serving index got a commit, so every other run of the archive was skipped for good by the derivative store (`no_input_digest`).
  A run whose commit GitHub cannot give is deferred (`source_commit_deferred`, 503, a refused stamp; the next pass tries again), and a version whose tag is missing from its repository is refused (`version_tag_absent`, 409, nothing written).
  A missing or unusable GitHub credential stops a run over the queue; one repository GitHub cannot answer, or a missing tag, is passed over, and a run tries up to ten datasets past its room so such datasets never fill it.
  The derivative store also refuses to key a BIDS stamp whose stated commit is not the one its specification handed (`digest_mismatch`).
- **A derivative the store decides not to keep reads the same in the pipeline grid, the coverage and a run's detail.**
  The derivative store's pass now resolves the `stored` checkpoint of each run it decided, so the read-only views no longer show it pending until the next stamp sync.
  The coverage's `complete` no longer counts a run whose derivative was skipped for good or lost.

## 0.10.49 - 2026-11-27

### Changed

- **Automatic denial runs in shadow mode in production (ADR 0139 amendment).**
  An eligible review fail gets its confirming run (Sonnet 5.5 at max), and an agreement is recorded as `would_deny`; nothing is denied and no depositor is mailed.
  The administrators' daily digest lists the `would_deny` requests; past 25 agreements in a day they are recorded as `capped`. An administrator may review a `would_deny` commit again with `start --again`.

## 0.10.48 - 2026-11-27

### Changed

- **The publication review calls Haiku 5.5 at max effort (was high; ADR 0102 amendment).**
  On 37 queue requests it gave the same verdicts as Opus 5.5 at medium. The call streams with a 128,000-token budget, because thinking counts toward it.

## 0.10.47 - 2026-11-27

### Changed

- **The publication review's platform allowance is 500 model calls a day (was 150; ADR 0102 amendment).**
  The per-depositor allowance stays 5, and an administrator's start skips it.
- **An administrator can review a reported publication review again (ADR 0102 amendment, migration 0161).**
  `nemar admin dataset publish start <dataset-id> --again` replaces a review that has reported with a new one of the same commit: the earlier review is kept in the history, marked superseded, and the new one is the review in force, which `show` and the approval gate read.
  It is one more model call against the platform's allowance, and it is refused while the automatic denial is confirming the review or has acted on it (`auto_deny_active`).
  It takes one dataset id, never `--all`, and a start without `--again` still answers `has_result`.
  The re-review also counts in the depositor's 24-hour tally, so repeated comparisons can decline that depositor's next screen-started review with `depositor_limit` (an administrator's start is not held by it).
  If the new run cannot be handed over or is declined, the old review stays superseded and approval is blocked until the new review is restarted with `start <dataset-id>`.
- **The publication review signs in to an Anthropic organization of its own (#2441, ADR 0102 amendment).**
  `run-publication-review.yml` reads four variables of its own (`ANTHROPIC_PUBLICATION_REVIEW_FEDERATION_RULE_ID`, `_SERVICE_ACCOUNT_ID`, `_ORGANIZATION_ID`, `_WORKSPACE_ID`), and each review's federation check refuses a rule or service account that is the other review's.
  The deployed copies changed in nemarDatasets/.github#162 and #163.
- **The publication review accepts reports made on Sonnet 5.5 and Opus 5.5 (ADR 0102 amendment).**
  The review still calls Haiku 5.5 at high effort. The wider list lets the owner compare models and efforts on the real queue without a release: a branch of the review script that calls another model, checked out by the workflow in `nemarDatasets/.github`, reports results the Worker accepts.
  A first run in the confirming run's exact shape (Sonnet 5.5 at `max`) is still refused, and a first run made on Sonnet 5.5 never starts a confirming run, because the automatic denial needs two different models to agree (ADR 0139).
- **The recipes' engine moves to eegprep `871bc7f8` (#2411, nemarOrg/nemar-process#101).**
  `nemar-floor` and `nemar-ica` `1.0.0-b2` now declare `eegprep@0.5.0+871bc7f8a03b6d925330c598e8dcd18b835614d3`, the commit nemar-process's images install: ICLabel runs its network on ONNX (onnxruntime 1.32.0, stamped in every record), and `nemar-quality` 0.2.0 adds `nemar-quality:mutualInformationReduction` (MIR, through eegprep's `eeg_mir`).
  Recipe versions are unchanged, so the tuple a run stamps differs only in its engine.
  **Deploy order (the 0.10.40 procedure):** release nemar-process (after nemarOrg/nemar-process#98), publish the runtime image from its `main`, repin `COMPUTE_RUNTIME_IMAGE`, check the pinned digest's tuple with `nemar-recipe version`, and only then let this reach an environment with compute on.
  Deployed before the image, one record from the older image holds the recipe's whole claimed tuple (`tuple_mismatch`), and the cron then skips that recipe for every dataset (`registry_drift`).
  The hold does not clear with time or by repinning the image: only deleting the hold rows or a new registry tuple clears it.
  Compute stays dark until the owner turns it on.
- **neuroschema 0.6.1 is vendored (nemarOrg/neuroschema#40).**
  It is 0.6.0's schemas with the sensor-field and sensor-layout vectors regenerated at eegprep `871bc7f8`; `metadata.json` now says `schema_version` `0.6.1`.
  Stored documents stamped `0.6.0` or earlier still validate: the bundle never checks the stamp, and the backend validates extension objects by their `nsc:` ids.
- **The `nemar-ica` quality fixture is nemar-process `90e248d7`'s product**, with `nemar-quality` 0.2.0 and its MIR metric.
- **`frame_rotated` is retired** from nemar-process's view-skip words: eegprep now orients the CTF, 4DBti and KitYokogawa frames, and a `nemar-ica` recording whose frame it cannot orient fails with the detail `iclabel_frame_unoriented`.
  A stored record whose `views_skipped` gives `frame_rotated` is still admitted: the list documents the words and never closes them, and a test holds that.

### Continuous integration

- **The test workflow checks out nemar-process `dev` again (#2411)**, removing the `a5125c7b` pin of 0.10.44: the recipe, observation-schema and queue drift tests compare with nemar-process `dev`.

## 0.10.46 - 2026-11-27

### Changed

- **The publication review runs in production (#2370, ADR 0102).**
  `PUBLICATION_REVIEW_ENABLED = "1"` joins production `[vars]`, and the platform allowance rises from 50 to 150 model calls in any 24 hours; the per-depositor allowance stays 5, and an administrator's start skips it.
  The review never approves or denies on its own: it holds the admin mail until it reports, and the approval gate reads its verdict.
  Automatic denial stays off (`PUBLICATION_AUTO_DENY_MODE` is unset), so the first reviews are shadow runs started by hand.

## 0.10.45 - 2026-11-26

### Changed

- **The OpenNeuro onboarding workflow calls only `nemar admin import openneuro` (#2348).**
  Its prepare, copy and finalize steps no longer probe the installed CLI for the import path or fall back to `nemar admin import-openneuro`, the moved-command stub since 0.10.40; npm `latest` carries the new path.
  Both copies changed together: `.github/dataset-workflows/onboard-openneuro.yml` here and `.github/workflows/onboard-openneuro.yml` in nemarDatasets/.github, which stay byte-identical.
  The web-button approval workflow (`approve-publication.yml` in nemarDatasets/.github) likewise calls `nemar admin dataset publish approve` directly, without its `admin publish approve` fallback.
  When an upstream tag is requested and the installed CLI prints no help, the prepare step now fails with that reason instead of importing without the tag.
  The deployed workflows run from nemarDatasets/.github and npm `latest` already has both paths, so its pull request merges first, and the nemar-cli pull request that carries the authoring copy follows promptly, because the parity test compares every nemar-cli pull request with the deployed copy.

### Continuous integration

- **The compute end-to-end test no longer races the webhook subscription (#2430, fixing #2402).**
  It fired the job webhook before the Tapis stand-in recorded the subscription; it now waits for it, kills its CLI processes after every test and bounds its waits. Production code was not affected.

## 0.10.44 - 2026-11-26

Pipeline checkpoints, live progress and quality views (epic #2324, ADR 0134, ADR 0137, ADR 0140): migrations 0156 to 0160, all dark while compute is off.

### Owner steps and order

- **Owner steps and order (epic #2324).**
  After this epic reaches `dev`: nemarOrg/nemar-process#101 merges into nemar-process's epic branch, then nemarOrg/nemar-process#98 into nemar-process `dev`.
  Then the nemar-process pin `a5125c7b` is removed (#2411, the test workflow's checkout back to `ref: dev`).
  Then nemarOrg/website#608 merges into `staging` and the website is released; the new `processing/<recording>` route must be live before the quality plugins are.
  Then nemarOrg/docs#146 merges (after the nemar-cli release that carries this epic) and nemarOrg/docs#144 (after the website release).
  No switch is added: compute stays dark (`COMPUTE_ENABLED`, `COMPUTE_PIPELINES_DISPATCH_ENABLED` and `COMPUTE_RUNNERS_ENABLED` stay the owner's), and the new public routes only read.

### Added

- **Live progress of NEMAR's pipeline runs (ADR 0134, epic #2324 phase 2).**
  A pipeline job reports a closed `nemar.progress.v1` object (counts per checkpoint and up to ten recent failures) at most once a minute: a runner in its heartbeat, a job on the supercomputer on the new job-token route `POST /compute/jobs/:id/progress`.
  A report sooner than 50 seconds after the last is refused `report_too_soon` (429) and stores nothing; a heartbeat's progress never costs its lease.
  A failure's path follows neuroschema 0.6.0 `relativeLocation` narrowed to printable ASCII (`PROGRESS_PATH_RE`): at most 256 characters, no leading `/`, no URI scheme, no `\`, no `.`, `..` or empty segment, no leading or trailing space, and none of `%`, `?` or `#`, in `compute-progress.schema.json` as in the zod schema; a report that carries another path is refused, and the failure lists built from a recordings table leave its row out.
  nemar-process `dev` reports no progress yet; its epic's launcher writes failure paths by the same pattern (`PATH_RE` in `launcher/nemar_launch/checkpoints.py`) and brings reporting when it reaches nemar-process `dev`.
  Migration 0156 adds `compute_pipeline_progress_runs` and `compute_pipeline_progress` (and `compute_pipeline_documents`, which migration 0160 drops again, below).
  When a run ends, the stamp sync reconciles its counts from the recordings table it uploaded (a disagreement with the live counts is recorded), resolves `stored` from the derivative store with the checkpoint order the run recorded, and keeps the completed link of its dataset record on its run row; a link whose `location` breaks `relativeLocation` is not kept.
  What a public page shows of a run is the promoted run (the entry for phase B4, below).
  A `tuple_mismatch` hold stamp, which shares its run's job, is never reconciled.
  `stalled` (no report for three minutes while `submitted`, `queued` or `running`, or `unreported`) is worked out on read; no schedule is added and no switch.
  The pipeline dispatcher's log line reports reconciliation that could not decide or threw.
- **The quality plugin manifest contract `nemar.plugin-manifest.v1`** and the recipe registry's step-to-checkpoint maps.
  Plugins declare views, and plugin metrics are `<plugin>:<name>` (ADR 0137, epic #2324 N1b): `outputs.views` lists at most 16 views, each a neuroschema kind and `kind_version`, a caption and one to eight roles, each produced by the plugin (a format, at most 4,194,304 bytes, at most two dimension names, optional columns) or provided by the host recipe (`{"from": "recipe"}`).
  A produced role may state its value `unit` (#2358), with the grammar and cap of a neuroschema 0.6.0 column `unit` (1 to 32 code points), so a role without `columns` still has a unit; a column's own `unit` overrides it for that column, and a `{"from": "recipe"}` role never carries one.
  Whether a generic kind's role must carry a unit (a role `unit` or `columns` with units) is the nemar-process loader's check per kind, not the schema's.
  A plugin's checkpoint is `quality` only; its name follows neuroschema 0.6.0 `plugin.name` (a letter, then letters, digits, `_` and `-`, at most 64), and a metric name its `metricName`.
  The rule words are `bounds_reversed`, `plugin_without_output` (a plugin declares at least one metric or view) and `metric_not_prefixed` (every metric is `<plugin>:<name>` with its own name), checked in that order.
  `shared/compute-naming.ts` ports nemar-process `naming.py` (product and dataset file names), with `shared/contract/compute-naming-vectors.json` for nemar-process to replay.
  nemar-process's epic carries the copies (its phases P2 and P3); they reach nemar-process `dev` with that epic.
- **The standalone launcher's contracts (ADR 0134 decision 8, epic #2324 phase 6):** the local launch specification `nemar.local-launch.v1` (the launch specification's members for what runs, plus a format word and dataset names; no job id, token, API address or limits), the recipe progress file `nemar.recipe-progress.v1` a job writes for the launcher to read, and the results report `nemar.results-report.v1` the launcher writes on a person's own machine.
  Each is a closed zod schema with a JSON Schema that nemar-process copies byte for byte; the recipe progress schema is held to the verdicts of nemar-process's own reader on files its recipe layer wrote.
  A failure path in the results report follows the same `relativeLocation` rule as a live progress report's.
- **The admin pipeline grid (ADR 0134 decision 5, epic #2324 phase 4a).**
  `GET /admin/compute/pipeline/grid` shows one recipe's runs over the eligible datasets, a row per dataset and a column per checkpoint, each cell `passed/total` with a mark, filtered by status, recipe version, executor, runner or dataset and paged by dataset id, with the counts over the whole filtered set.
  `GET /admin/compute/pipeline/coverage` gives each recipe's coverage (a succeeded run at the dataset's newest version with the registry's current recipe version; complete; at any recipe version) and a daily failure trend from the stamps (30 days by default, 90 at most).
  `GET /admin/compute/pipeline/runs/:stamp` lists one run's failures per checkpoint (at most ten each, from D1; `stamp_not_found` for none).
  All three are admin-only and read only: the grid syncs the open stamps first only with `sync=1`.
  `nemar admin compute pipeline status` now shows the grid (it syncs first unless `--no-sync`), and `nemar admin compute pipeline failures <stamp-id>` the drill-down.
  Follow-ups: a coverage history in the observability snapshot (#2333) and paging the full recordings table (#2334).
- **`nemar-ica` declares its quality plugins' checkpoint (ADR 0134 decisions 6 and 7, ADR 0137, epic #2324 phases N1 and N1b).**
  Its map has `quality` after `iclabel`, where it runs `nemar-quality` then `nemar-spectrum`, so the step `record` counts at `quality`; `RECIPE_PLUGIN_STEPS` names the plugin steps, and only `nemar-ica` runs plugins.
  A plugin that fails is absorbed and named in the recordings table's existing `skipped_steps` column (`step:reason`, comma-joined): a succeeded recording that skipped a plugin counts `skipped` at that plugin's checkpoint and passed elsewhere, and is listed among that checkpoint's failures; a table without the column reads as before, and a malformed plugin pair is refused `bad_skipped_steps`.
  `shared/contract/plugin-manifest-vectors.json` gives the manifest verdicts (schema and rule word) for nemar-process to replay.
  The recipe drift test reads nemar-process's `PLUGINS` literal once a `steps.py` declares it, leaves the plugin steps out of the comparison until then, and fails on a `PLUGINS` assignment it cannot read.
- **A pipeline job is held to its recipe's own result limit (owner decision of 2026-11-23).**
  A registry entry may declare `resultLimits.maxFiles` (never above 100,000); the outputs route, its body cap and the launcher-document bound let it raise the limit (never lower it) for a NEMAR pipeline job a stamp names, and every other job keeps the owner's policy.
  `nemar-floor` and `nemar-ica` declare 25,000: about 6 and 17 files per recording, so the policy's 5,000 stopped at about 830 and 294 recordings.
  The launcher still caps its outputs request at 1 MiB (about 8,000 entries), so raising its cap is a nemar-process change before a job lists more.
- **Dataset quality summaries in D1 and `metadata.json` (ADR 0137 decision 8, epic #2324 phase B1).**
  When a succeeded run is reconciled, the backend reads its dataset `dataQuality` document (`product/desc-<label>_dataquality.json`, at most 65,536 bytes) and keeps the recipe's entry for the run's stamp (migration 0157, `compute_quality_documents`) once it has checked it.
  The checks: UTF-8 I-JSON (no duplicate member, lone surrogate, noncharacter or nesting past 64); the zod mirror of neuroschema 0.6.0 (`level` and `recipes` only, every integer at most 2^53 - 1); the writer's rules run again (counts that add up, the listed and left-out recordings, each histogram's `n`, the `observed_range`); the stamp's recipe, recipe version, dataset version and input; the digest of the dataset record the run wrote; the recordings table's counts; metric names that are the recipe's own or a plugin's it runs; and an entry, written again, of at most 65,536 characters (`entry_too_large`, since a number such as `1000e17` prints longer than it was written).
  The counts rule (owner ruling of 2026-11-25): `passed` is the recordings that succeeded, so a recording whose plugin was skipped still counts as passed, as nemar-process writes it; neuroschema's `processing-extensions.md`, which ties `passed` to the last checkpoint's, is to change in 0.6.1.
  A refused document is logged with a fixed word (`quality_not_written reason=...`) and never holds the run back; the dataset a summary belongs to is the stamp's, never the document's.
  `/<id>/metadata.json` serves `extensions.dataQuality` (`level: dataset`) with the summary of each recipe's current public derivative only: stored, `catalog` or `published`, not a superseded `catalog` row (a `published` row stays public, superseded or not) and not past its date, the newest by `stored_at`.
  A `canary` run shows nothing until an administrator promotes it, a superseded `catalog` run is replaced by the one that superseded it, and a concealed deposit or a withdrawn dataset gets none.
  `/<id>/page-bundle.json` now carries `processing`, `signalJourney` and `dataQuality` by the same read (#2331); when that read fails, the bundle keeps its metadata without them, says so in `pipeline_degraded`, and is not `complete` (so `no-store`).
  `shared/contract/view-digest.ts` holds the I-JSON reader and `nemar.view-digest.v1` (RFC 8785), replaying neuroschema's nine cases and fourteen refusals; `shared/contract/data-quality.ts` holds `nemar.record-checks.v1`.
  The projection of a recording's entry (served by phase B2) takes the recipe's metrics from `extensions.nemar.metrics` and each plugin's from its step's `qualityMetrics`, and admits nemar-process's own `views_skipped` words.
- **The public quality view route (ADR 0137 decisions 6 and 7, epic #2324 phase B2).**
  `GET /<id>/quality/v1/<recipe>/record/<recording>` serves a recording's `dataQuality` document (`level: record`) from the recipe's current public derivative, with the derivative's key and dataset version and each view's `nemar.view-digest.v1`; `GET /<id>/quality/v1/<recipe>/file/<key>/<sha256>/<recording>` serves one file a view of that recording declares.
  A dataset that is not active, public, first published, unconcealed (ADR 0065), unwithdrawn and untombstoned answers as an unknown one (`quality_not_found`), checked in D1 before any cache; a public derivative that expired answers `views_expired` (410).
  The record (at most 512 KiB) is checked whole before anything of it is served: the vendored neuroschema schema over every view, an integer literal past 2^53 - 1 anywhere in it (`integer_unsafe`), each plugin view's plugin against the `quality` plugins the derivative row recorded for its recipe version when it was keyed (so a derivative of a version the registry has moved past is still served; a row without them serves nothing), recording scope, and the record's own dataset and recording.
  A file is served only when a validated view declares its digest, at its declared size, hashed again (`view_data_corrupt` otherwise, 502); an unlisted format is an `application/octet-stream` attachment, and every file carries `nosniff`.
  Public answers carry `Cache-Control: public, max-age=300`, `Cache-Tag: nemar-dq-<id>` and a strong `ETag` (the SHA-256 of the body), and sit in the edge cache under the dataset's epoch (migration 0158, `dataset_quality_epochs`, advanced by a trigger on every change of a gate column; the table has no CHECK, so it never refuses a gate-column update); no refusal is cached.
  An unpublish, a withdrawal or a concealment purges the tag `nemar-dq-<id>` from Cloudflare's cache after its D1 write, best effort (`purgeQualityCache`, a failure is logged and never blocks the write); a copy already in a browser or a shared cache outside Cloudflare may still be served for up to 300 seconds.
  The dataset summary on `metadata.json` and the page bundle now uses the route's own gate (`QUALITY_DATASET_GATE_SQL`), so a tombstoned or never-published dataset shows no `dataQuality` either.
  The Worker checks JSON Schema with `shared/contract/schema-check.ts`, an interpreter of the vendored schemas held to python-jsonschema's verdicts and to Ajv.
  A page on a NEMAR web origin can read the route's `ETag`: its answers add `ETag` to `Access-Control-Expose-Headers`, on this route only, so the website can check the body's digest before it parses it (nemarOrg/website#596); the shared CORS list, the origin and credentials policy and the admin quality views are unchanged.
- **nemar-ica's archive runs are keyed by the serving index they were given (ADR 0140, owner ruling of 2026-11-25).**
  A recipe that reads the serving index on the archive input has a version 2 derivative key, `nemar.derivative-key.v2`, whose ninth line is `serving_index` (`none`, or the SHA-256 of the index file), so runs with and without an index never share a key; every other key stays version 1, byte for byte (migration 0159 keeps the field on the row, with the recipe version's `quality` plugins).
- **The dispatcher stages the serving index for nemar-ica's archive runs, and the launch specification is version 2 (ADR 0141, epic #2324 phase B2b).**
  `nemar.launch-spec.v2` is version 1 and one optional member, `serving_index: {sha256, size}`; every version 1 document keeps its bytes, and the member is written only for a recipe that keys the serving index on the archive input, which runs on Tapis only.
  At dispatch the Worker reads `<id>/zarr/index.json` and the tag's commit, and stages the index only when its `source_commit` is exactly that commit (never under the Zarr input's `metadata_only` allowance); the bytes are kept under `serving-index/<sha256>.json` in the records bucket before the job exists, and the job's specification records the digest and size, or a fixed word for why none was staged.
  When GitHub or the index cannot be read, or the copy cannot be kept, the run is deferred (a `refused` stamp, and the dispatch answers `serving_index_deferred`, 503, with the fault's word and `runs_without_index_after`) and tried again on later passes, for up to 24 hours from its first deferral, after which it runs without the index; an absent index, one of another commit, or one the recipe cannot use (`index_unusable`: not strict JSON, or not the shape the recipe reads) runs it at once without one; a 403 from S3 (the Worker's credentials lack `s3:ListBucket`, so a missing object answers 403) is an absent index unless the dataset row says the copy is `ready` with stores.
  A staged run is handed `--serving-index /data/serving-index/index.json --source-commit <tag commit>`; the launcher fetches the copy with its job token from `POST /compute/jobs/<id>/serving-index` (a ten-minute presigned GET of the copy the recorded specification names), checks it, and binds it read-only (`dataset_fetch_failed`, `serving_index_mismatch` otherwise).
  The derivative key reads the recorded digest (`sha256:<hex>`); a run whose arguments do not match what was recorded is not keyed (`serving_index_unattested`).
  nemar-ica is still a placeholder that no path dispatches.
- **A run's quality, for administrators (ADR 0137 decision 7, epic #2324 phase B3).**
  `GET /admin/compute/pipeline/runs/:stamp/quality` says where the run's derivative stands in one word (`run_in_progress` for a dispatched stamp, `run_not_succeeded`, `not_keyed` with the store's skip word, `awaiting_derivative`, `failed`, `expired`, `copying`, `canary`, `current`, `superseded` or `not_current`), with its retention, `stored_at` and `expires_at`, and `dataset_public` (the quality route's gate now: a `current` row is what public pages read only while it is true); a canary past its date is `expired` before the sync marks it, and no state is a 500.
  When the derivative's files stand, it lists the recordings that succeeded, 100 a page in path order (`after` continues; a cursor that is not a recording path is `invalid_query`), from the recordings table stored under the derivative's key: read once, at most 32 MiB, and kept in the edge cache under that key, so a later page reads no store. Every answer is `no-store`.
  `nemar admin compute pipeline quality <stamp-id> [--after <path>]` prints it.
- **A run's quality record and files, for administrators (ADR 0137 decision 7, epic #2324 phase B3b).**
  `GET /admin/compute/pipeline/runs/:stamp/quality/record/<recording>` and `.../quality/file/<sha256>/<recording>` answer what the public quality route answers, of the run's own derivative: canary, catalog or published, superseded included, while it is `stored` and not past `expires_at`.
  Otherwise the answer is one word with no store read: `stamp_not_found`, `derivative_not_keyed`, `derivative_copying`, `derivative_failed` or `views_expired`.
  The record and file checks are the public route's own code (`services/quality-serve.ts`): the whole schema, recording scope, the record's own dataset and recording, the row's `quality_plugins`, declared files only, the size bounds and a re-hash.
  There is no dataset gate, so the mount never reads or writes the edge cache; every answer the handler gives is `no-store`, with no `Cache-Tag` and no `ETag` (a refusal from the router's middleware or the rate limiter is the website proxy's to make `no-store`).
  The path must be `record/<recording>` or `file/<64 hex>/<recording>`, with no `.` or `..` segment, no encoded `/`, `\` or `.`, a decoded recording that passes the one shared recording rule (`isQualityRecordingPath`, which the public route and the run-quality listing now use too), and no `?` anywhere, and the method must be GET.
  The website's proxy builds its upstream path with `qualityAdminForwardPath(stamp, rest)` in `shared/contract/quality-route.ts`, whose docblock lists the proxy's obligations; every log line of the mount leads with `stamp=<id>`.
- **What a public page shows of a run is the promoted run, at the dataset and the record level (ADR 0134 decision 9 as amended 2026-11-26, epic #2324 phase B4).**
  `/<id>/metadata.json` and the page bundle build each recipe's dataset-level `processing` entry and `signalJourney` link from its current public derivative, as `dataQuality` already was: the run's reconciled counts, with `stored` worked out as kept, and the link reconciliation keeps on the run's row.
  A run in progress, a canary run and a failed run show nothing on a public page, and no `in_progress` link is served; administrators keep the grid.
  New: `GET /<id>/quality/v1/<recipe>/processing/<recording>` answers a recording's `processing` entry (each declared checkpoint's status, code and step, then `stored`) and its `signalJourney` link (`completed`, with its record's location, SHA-256 and signalJourney version, or `failed` for a recording the run wrote no record for), as `nemar.processing-record.v1`, built on request from the same derivative's recordings table and record.
  It sits behind the quality route's gate, epoch-keyed edge cache, `Cache-Tag` and `ETag`, adds no word, finds the recording by its exact path with a scan of ranged reads of the whole table (at most 32 MiB, lines of at most 65,536 characters, a table over that refused unread), and answers for a failed recording too.
  A cache miss of that endpoint is charged to the caller's data miss budget (`checkDataMissBudget`, as a brokered git file's miss is) and refused past it (429 `data-miss-ip`); a recording the table does not list is remembered in the edge cache under the same key, while the client still gets `quality_not_found` with `no-store`.
  `stored` follows the recipe's last declared checkpoint (`quality`): a recording whose quality plugin was skipped shows `stored: skipped` with the plugin's code, as the dataset counts do, although its other files are stored.
  A failure code that does not fit neuroschema's `failureCode` (such as `ValueError`) is written `unrecorded_code` in a recording's entry; the counts keep the row as it is.
  A recording with no checkpoint map (its derivative row has none and the registry no longer holds its version) answers `record_unreadable`; the derivative sync now fills a row's missing map while the registry holds its version.
  Every dataset-level entry and link is checked against the vendored neuroschema before it is shown, as a recording's is.
- **A recordings table that names one path twice is refused (`duplicate_path`).**
  Reconciliation gives such a run the outcome `table_unreadable` and no counts, so no dataset `processing` entry is shown for it (its link still is, once promoted), and the processing endpoint answers `record_unreadable` for the repeated recording; the admin run-quality listing refuses the table too.
  `TABLE_READ_MAX_BYTES` is now the contract's `QUALITY_TABLE_MAX_BYTES`, one bound for every reader of a run's table.
  Migration 0160 adds `compute_pipeline_progress_runs.link` (backfilled from the last documents) and `compute_derivatives.checkpoint_map` (written at keying, so a derivative of a recipe version the registry has moved past is read with its own map), and drops `compute_pipeline_documents`.
  `shared/contract/quality-route.ts` gains `QUALITY_PROCESSING_SEGMENT`, `QUALITY_PROCESSING_FORMAT`, `QUALITY_TABLE_MAX_BYTES`, `QUALITY_TABLE_LINE_MAX` and `qualityProcessingPath`; `shared/compute-checkpoints.ts` gains the record-level builders, which nemar-process's advisory drift check notes (no vector changes).

### Changed

- **`nemar admin compute pipeline status` is the grid; the stamp list it printed is now `nemar admin compute pipeline stamps`**, with the same options.
  The route it read, `GET /admin/compute/pipeline/status`, is unchanged, so a released CLI keeps working.
- **neuroschema 0.6.0 is vendored with a record root and the view files** (`NEUROSCHEMA_VERSION` 0.6.0, a minor bump over the deployed 0.4.1; ADR 0134 and 0137, epic #2324).
  The epic's earlier 0.5.0 step was never deployed. The live `schema_version` checks also accept 0.4.x, not 0.5.x, until the backend that serves 0.6.0 is deployed.
  neuroschema's view registry, parity vectors, montages (with their provenance) and example product are copied byte for byte into `shared/contract/neuroschema/views/`, each held to `views/SHA256SUMS.json` by the contract tests.
  A `data_papers` DOI narrows to 0.6.0's rule, printable ASCII (`^10\.[0-9]{4,9}/[!-~]+$`, where any DOI without whitespace passed before): the sync refuses a list that holds any other DOI, and `metadata.json` serves no `data_papers` for a stored list that holds one.
- **`nemar-floor` and `nemar-ica` move to `1.0.0-b2` (epic #2324, nemarOrg/nemar-process#81).**
  nemar-process `v0.1.1`, a source release, already carries `1.0.0-b1` with the old decisions; `1.0.0-b2` names full ICA preprocessing, typed channel rows, the ASR burst fraction and the AMICA settings.
  The engine is unchanged; the deploy order and the effects on existing rows are the same as for `1.0.0-b1` in 0.10.40 below.
- **CI: until nemar-process's epic reaches its `dev`, the test workflow checks out nemar-process at `a5125c7b` (the head of `feature/issue-65-epic-pipeline-progress`), not `dev`.**
  This epic's recipe registry (`1.0.0-b2`, the quality plugins) is ahead of nemar-process `dev`, so the recipe drift test fails against `dev`; set the checkout back to `ref: dev` once nemar-process's epic merges there, and keep that epic branch until the pin is gone from nemar-cli `main`.
  The observation-schema and fixtures comparison and the queue comparison read the same checkout, so they are frozen at that commit too until the pin is removed (#2411).

## 0.10.43 - 2026-11-26

### Publication queue: evidence (epic #2182)

**Release note.**
The identifier screen now reads EEG, fNIRS and MATLAB formats beyond EDF and BDF, so far fewer datasets end with recordings that were not screened.
The Worker accepts screen report version 2 in the same release that starts emitting it; a request screened in the deploy window is re-screened with `nemar admin dataset publish screen-batch`.
A new CLI that sends a version 2 upload preflight to an older Worker gets a refusal: the CLI prints a warning that the preflight was not recorded (`warnUnrecordedPreflight` in `src/lib/upload/transfer.ts`), and the upload continues.

Owner steps after the release:

- **O2, the quiet re-screen of the queue.** Run `nemar admin dataset publish screen-batch --all-active` as a dry run and read the count, then `nemar admin dataset publish screen-batch --all-active --per-minute 4 --apply`. Wait for the digest, then compare it with the counts in `.context/plans/publication-queue/plan.md`.
- **O5, SNIRF birth dates in queued conversions.** 29 of 296 public SNIRF files carry a day-precision `DateOfBirth` (ds004514, ds004541, ds005963), so queued conversions that carry one will block. Tell the depositor to scrub it, and consider notifying OpenNeuro.

- **Coverage contract and reader registry (#2374).** Each recording format has a bounded reader (`shared/identifier-readers.ts`) with its own read, byte and time limits over a page-cached range source. Every read ends complete, partial (with a reason), failed, or not read, and one shared builder serves the fleet scan, the CI screen and the upload preflight.
- **Screen report version 2.** It adds counts per reader (`read_by_format`), missing companions and reader versions. `clean` and `dates-only` now require every recording format to have a reader and every file to be read completely. `partially-screened` replaces `clean-edf-only-others-unscreened` in new reports; both gate to acknowledgment, and `--acknowledge-identifier-preflight` still accepts the old word. Version 1 reports render as before.
- **Remedies with every finding.** The screen's states, finding kinds and incomplete reasons come from one set of copy tables (`shared/identifier-screen-copy.ts`), each with a remedy and a docs.nemar.org anchor; the identifier-screening docs page is generated from them (#2398), and a test fails when an anchor is missing from the page.
- **New readers.** BrainVision (`.vhdr`, `.vmrk`) and NIRx (`.hdr`, `.inf`) text headers (#2381); SNIRF and generic HDF5 (`.snirf`, `.h5`, `.hdf5`) through a bounded, dependency-free HDF5 metadata walker checked against h5py (#2378, #2385); EEGLAB `.set` (classic and v7.3), Homer `.nirs` and generic `.mat` through a bounded MAT v5 walker (#2395); and ZIP archives, screened by entry name with small inner recordings read by their own reader (#2392). No reader reads a signal array.
- **`nemar dataset screen [path] [--json] [--committed]` (#2389).** It reproduces the publication screen on the depositor's own copy, with the server's readers and limits, no login, no network and no write. It says what a local run cannot see. Exit status is 0 for clean, dates-only or no-recordings, 3 for direct identifiers, and 2 otherwise.
- **Memory on the depositor's machine.** `nemar dataset screen` and the upload preflight read at most 2 MAT/EEGLAB, HDF5 (SNIRF, NWB) or ZIP files at once, and other files 16 at once; the CI screen is unchanged.
- **Review coverage keys.** The review's coverage counts now carry an archive's unread inner formats (`zip:.xdf`), which the Worker's reading of the screen report dropped before.
- **Migration 0155** rebuilds `upstream_repull_screens` so that both status checks accept `partially-screened`; rows, ids, the index and the foreign key carry over.

## 0.10.42 - 2026-11-26

### Publication queue: decide (epic #2182, ADR 0139)

**Release note.**
Publication requests can now be decided at scale with evidence that the depositor can check.
Deploy the Worker and the review script together.
The review script runs from `main` as soon as the release merges, while the Worker deploys a few minutes later:
a review that starts in that window gets no inputs from the older Worker and ends `unreported` (an older Worker does not know the `inputs_unavailable` word the new script sends), and one started against the new Worker without inputs reports `inputs_unavailable`.
Either way, restart it with `nemar admin dataset publish start <id>`.
Production runs no reviews until `PUBLICATION_REVIEW_ENABLED` is on, so this matters only on staging today.
Two switches stay off until the owner turns them on, each in a reviewed change: `PUBLICATION_REVIEW_ENABLED` in production (pull request #2370), and `PUBLICATION_AUTO_DENY_MODE` (`off`, `shadow` or `on`) with its owner-set `PUBLICATION_AUTO_DENY_DAILY_CAP`; neither may appear in `backend/wrangler-sccn.toml` except through such a change.

- **Upstream license lineage.** `nemar dataset license-check <path>` and `nemar admin dataset publish license-lineage <id>` find a dataset's upstream sources and read each license from DataCite, Crossref, OpenAlex, or OpenNeuro's and PhysioNet's own records. They return one outcome: compatible, attribution, NC, share-alike mismatch, needs permission, redistribution prohibited, source is a publication, no upstream declared, or unresolved. Unresolved is never compatible.
- **License permission workflow.** When lineage needs permission, the depositor is told to send evidence from the original authors to support@nemar.org. `nemar admin dataset publish license-permission <id> --ticket <n>` records it against the support ticket. A recorded permission clears only the license reason.
- **Batch acknowledgment on a public upstream.** `nemar admin dataset publish acknowledge-batch` acknowledges, in one audited act, the screens of conversions whose public, redistributable upstream NEMAR confirmed. It covers unread formats and images only, and never photos, questionnaires or content findings (ADR 0086 amendment).
- **Quiet re-screen.** `nemar admin dataset publish screen-batch` re-screens many requests, paced, with no per-request mail and one digest.
- **Review inputs and record.** The review also reads the enrichment, the upstream registry records, the lineage outcome, the screen's coverage counts, the resubmission note and the previous denial's non-screen reason codes, all scanned before sending. It never reads data. Each review stores its head, scanner, models, prompt version and input digest.
- **Resubmission note.** `nemar dataset publish request --note` (or the prompt after a denial) tells the reviewer what changed.
- **Automatic denial (off by default).** A review fail with a reason that is eligible for automatic denial, confirmed by a second Sonnet run on the same inputs, denies the request as nemarAdmin. The denial mail says an automated agent decided, gives remedies and reproduce commands, and invites a resubmission. A pass with a clear screen mails administrators "Ready to approve". `nemar admin dataset publish restore <id>` reverses a denial.
- Migrations 0150 to 0154.

### Continuous integration

- **The unit-pure shards no longer run out of memory (#2423, fixing #2351).**
  The shard 1 "hangs" were the runner running out of memory: `test/unit-pure-timings.json` missed 262 files, which bun then weighed as almost nothing and piled into shard 1.
  The table now covers every pure file (a test fails when one is missing, and the scrub table has the same check), and each shard runs as two bun processes, in `test.yml` and in `deploy-backend.yml`'s test gate.

## 0.10.41 - 2026-11-26

### Local Zarr reader (#2144, ADR 0120)

The CLI can read a time window of a public dataset's Zarr recording itself, through a local engine that shares one read core with the MCP server (ADR 0120).
It carries no migration and sets no Worker variable or secret, and the API gains one public schema route.
The MCP server's read, assemble and array-metadata code moved into `shared/zarr/`: `taste.ts` delegates assembly to the shared `assembleWindow`, `array-metadata.ts` is rebuilt on `shared/zarr`, `projection-cache.ts` gains `mcpJsonCache`, and `index-reader.ts` drops `isV3Index`.
The MCP output is pinned by the `read_window` golden test (its result and request log match byte for byte, apart from the server version stamp).

**Added.**
- **`nemar zarr read <dataset> <recording> --start <s> --duration <s>` reads a window of a public recording.**
  It fetches only the chunks the window needs from the dataset's Zarr store and prints a summary (rate, channels, samples, filled ranges and the first values).
  `--channels`, `--units physical|digital` and `--representation` choose what is read; `--out <file>` writes raw little-endian, channel-major values, and the summary prints the numpy and MATLAB lines that load them; `--json` prints the window's description.
  Each engine error (not found, not ready, out of range, too large, upstream error, decode error) exits 1 with a hint; the decode error's hint names `nemar engine cache clear`.
- **A window cannot make the engine fetch more than it needs.**
  Every range read, and the total of all range reads of one window, is capped by what the store's geometry allows, so a shard footer that claims larger chunks is an upstream error and the read past the cap is never sent.
  A chunk whose header claims another decoded size than the store's geometry is refused before anything is allocated, and the engine reads a large reply in linear time.
- **A disk cache, so a repeated read of a cached window sends no range request, even after a restart.**
  A window whose entries were evicted, or a disk error (reported as one stderr line, never a failed read), sends the read to the host again.
  A window that fails to decode drops the cached entries it read or stored, so the next read fetches them again.
  It holds public data only, at `<config dir>/zarr-cache/public/v1/` (made private, mode 0700), up to 2 GiB by default and evicting the least recently used entries.
  `NEMAR_ZARR_DISK_CACHE_DIR` moves it and `NEMAR_ZARR_DISK_CACHE_BYTES` sets the limit (`0` turns it off).
  A `NEMAR_ZARR_DISK_CACHE_DIR` that names an existing, non-empty directory the cache did not create is left untouched (no chmod, no writes): the cache is off, with one stderr line, and `nemar engine status` and `nemar doctor` say why.
  Entries are keyed by the store's identity (dataset, conversion commit and time), so a re-converted store is fetched again; the dataset index is never cached on disk and is read at each engine start.
- **Three more engine settings, listed in `nemar zarr read --help`.**
  `NEMAR_ZARR_MAX_PAYLOAD_BYTES` sets the largest window the engine returns (default 256 MiB, at most 1 GiB), `NEMAR_ZARR_RANGE_CACHE_BYTES` bounds the in-memory range cache (default 256 MiB) and `NEMAR_ZARR_DATA_PLANE` moves the data plane's `/data` mount (default: the API origin plus `/data`).
  A byte limit that is not a positive integer, or a payload limit above 1 GiB, is reported as a configuration error naming the setting.
- **`nemar engine status` and `nemar engine cache clear`.**
  `status` starts the engine and shows its version, protocol, largest window, the Zarr host and data plane in use, and the cache's size and limit.
  `cache clear` removes only the files the cache wrote and reports the bytes freed.
- **`nemar doctor` has a "Zarr engine" section**: the engine answers within 10 seconds and the cache directory is writable. Doctor's exit code is unchanged, and an unexpected error in the cache check is a failed check, not a crash.
- **The Zarr host follows the account's API host**: `api.nemar.org` reads from `zarr.nemar.org` and `api-test.nemar.org` from `zarr-test.nemar.org`; `NEMAR_ZARR_BASE` overrides it.
- **`GET /schemas/zarr-engine-protocol-v0.json` serves the engine's protocol schema.**
  v0 is unstable and may change in place, so a client can see the previous v0 for up to a day after a change.
- The CLI gains one runtime dependency, `fzstd` 0.1.1, the zstd decoder the backend already uses.

**Changed.**
- **The MCP server's Zarr read path now lives in `shared/zarr/`, shared with the CLI's engine (ADR 0120).**
  It ships with the Worker; `read_window` output is pinned by its golden test.
  The shared decoder checks a chunk's declared size against the geometry before decoding, so `render_overview` reports a view chunk of the wrong size as a read failure, and the shared code's log lines start with `[zarr]` instead of `[mcp]`.

**Known limits.**
- `nemar zarr read` reads public datasets only. Private data needs its own cache rules, which ADR 0120 leaves to a later decision.
- A public dataset that is made private later keeps its already cached bytes on a machine until `nemar engine cache clear` or eviction removes them.
- The engine speaks protocol v0, which may still change; only the CLI uses it, and the Python and MATLAB clients are not in this release.

## 0.10.40 - 2026-11-26

### Admin command tree (epic #2307, ADR 0135)

**Release note.**
Every administrator relearns the admin paths once: `nemar admin` is now fourteen groups named for an object (`users`, `dataset`, `rework`, `repull`, `import`, `fleet`, `compute`, `oidc`, `pr-reviews`, `neurobagel`, `mail`, `notice`, `notify`, `docs`), at most three levels deep.
A moved path is not forwarded: it runs nothing, prints one line naming its new path, and exits 1, so a script or cron that still calls it fails where someone reads it.
- Announce the release a week ahead with `nemar admin notice set`, naming this section.
- Update the CLI before following new mail or refusal text: the backend names the new paths (for example `nemar admin users approve <username>` in the approval mail), which an older CLI does not have.
- The stubs stay until 0.12.0 and are then removed in one change with its own release note (#2349).
- Callers outside this repository ship in the same release: docs.nemar.org, the website, nemar-observability and nemarDatasets/.github.
  The OpenNeuro onboarding workflow already probes for `admin import openneuro` and falls back to `admin import-openneuro`; that fallback is removed from both copies after this release has reached npm (#2348).

**Every moved and retired path**, old to new (generated from the moved-command table; see `scripts/moved-commands-changelog.ts`):

<!-- moved-commands:start (generated by scripts/moved-commands-changelog.ts) -->
- `nemar admin publish` -> `nemar admin dataset publish`
- `nemar admin withdraw` -> `nemar admin dataset withdraw`
- `nemar admin restore` -> `nemar admin dataset restore`
- `nemar admin ci` -> `nemar admin dataset ci`
- `nemar admin ci check` -> `nemar admin dataset ci check`
- `nemar admin ci add` -> `nemar admin dataset ci add`
- `nemar admin ci validate` -> `nemar admin dataset ci validate`
- `nemar admin ci sync` -> `nemar admin dataset ci sync`
- `nemar admin doi` -> `nemar admin dataset doi`
- `nemar admin doi create` -> `nemar admin dataset doi create`
- `nemar admin doi info` -> `nemar admin dataset doi info`
- `nemar admin doi update` -> `nemar admin dataset doi update`
- `nemar admin doi enrich` -> `nemar admin dataset doi enrich`
- `nemar admin exemplar` -> `nemar admin dataset exemplar`
- `nemar admin exemplar create` -> `nemar admin dataset exemplar create`
- `nemar admin exemplar status` -> `nemar admin dataset exemplar status`
- `nemar admin exemplar remint-dois` -> `nemar admin dataset exemplar remint-dois`
- `nemar admin doctor scan` -> `nemar admin dataset doctor scan`
- `nemar admin doctor fix` -> `nemar admin dataset doctor fix`
- `nemar admin regenerate-iam`: retired. S3 access uses backend-scoped credentials, so there are no per-user IAM keys to regenerate.
- `nemar admin make-public`: retired. A bare visibility flip that skipped the publication request and screen no longer exists; use 'nemar admin dataset publish'.
- `nemar admin delete-dataset` -> `nemar admin dataset delete`
- `nemar admin bulk-delete` -> `nemar admin dataset bulk-delete`
- `nemar admin reindex` -> `nemar admin dataset reindex`
- `nemar admin s3` -> `nemar admin dataset s3`
- `nemar admin s3 lock` -> `nemar admin dataset s3 lock`
- `nemar admin s3 credential-check` -> `nemar admin dataset s3 credential-check`
- `nemar admin s3 regenerate-iam`: retired. S3 access uses backend-scoped credentials, so there are no per-user IAM keys to regenerate.
- `nemar admin approve` -> `nemar admin users approve`
- `nemar admin revoke` -> `nemar admin users revoke`
- `nemar admin role` -> `nemar admin users role`
- `nemar admin verify` -> `nemar admin users verify`
- `nemar admin kind` -> `nemar admin users kind`
- `nemar admin keys` -> `nemar admin users keys`
- `nemar admin keys create` -> `nemar admin users keys create`
- `nemar admin keys list` -> `nemar admin users keys list`
- `nemar admin keys revoke` -> `nemar admin users keys revoke`
- `nemar admin email-preferences` -> `nemar admin users email-preferences`
- `nemar admin email-preferences show` -> `nemar admin users email-preferences show`
- `nemar admin email-preferences update` -> `nemar admin users email-preferences update`
- `nemar admin duplicates` -> `nemar admin users duplicates`
- `nemar admin backfill-usernames` -> `nemar admin users backfill-usernames`
- `nemar admin doctor` -> `nemar admin dataset doctor`
- `nemar admin doctor kinds` -> `nemar admin users kind-check`
- `nemar admin backfill-names`: retired. Names now come from ORCID at sign-up, and the backfill has nothing left to fill. An ORCID-linked owner makes the name public on their ORCID record and signs in again; an owner with no verified ORCID link types it into Settings on nemar.org.
- `nemar admin revert` -> `nemar admin rework revert`
- `nemar admin annex-normalize` -> `nemar admin rework annex normalize`
- `nemar admin fleet annex-policy` -> `nemar admin rework annex policy`
- `nemar admin fleet key-registration` -> `nemar admin rework annex key-registration`
- `nemar admin fleet content-recovery` -> `nemar admin rework annex content-recovery`
- `nemar admin recover` -> `nemar admin rework recover`
- `nemar admin recover status` -> `nemar admin rework recover status`
- `nemar admin import-openneuro` -> `nemar admin import openneuro`
- `nemar admin import-issue-triage` -> `nemar admin import triage`
- `nemar admin import-coverage` -> `nemar admin import coverage`
- `nemar admin import-weekly` -> `nemar admin import weekly`
- `nemar admin upstream-status` -> `nemar admin repull upstream-status`
- `nemar admin upstream-backfill` -> `nemar admin repull upstream-backfill`
- `nemar admin hed-sweep` -> `nemar admin fleet sweep hed`
- `nemar admin recording-stats-sweep` -> `nemar admin fleet sweep recording-stats`
- `nemar admin signal-defaults-sweep` -> `nemar admin fleet sweep signal-defaults`
- `nemar admin data-integrity-sweep` -> `nemar admin fleet sweep data-integrity`
- `nemar admin zarr-fidelity-sweep` -> `nemar admin fleet sweep zarr-fidelity`
- `nemar admin anonymity-sweep` -> `nemar admin fleet sweep anonymity`
- `nemar admin availability-report` -> `nemar admin fleet sweep availability`
- `nemar admin summary` -> `nemar admin fleet summary`
- `nemar admin summary check` -> `nemar admin fleet summary check`
- `nemar admin zarr-catalog` -> `nemar admin fleet zarr-catalog`
- `nemar admin zarr-catalog publish` -> `nemar admin fleet zarr-catalog publish`
- `nemar admin e2e-test` -> `nemar admin fleet e2e-test`
<!-- moved-commands:end -->

`nemar admin repo` keeps working as an alias of `nemar admin dataset` (so `nemar admin repo publish approve` still runs); it is the one alias the restructure keeps.
`nemar admin fleet` keeps `drift`, `enforce`, `require-review` and `revalidate`, and `nemar admin users` still lists and searches accounts itself.

**One write flag: `--apply`.**
A command that writes only when asked takes `--apply`; the spellings it had before stay accepted as hidden aliases, so a script keeps working while it is changed:
- `--execute`: `admin dataset unpublish`, `withdraw` and `restore`; `admin rework recover`; `admin repull upstream-backfill`; `admin neurobagel regenerate`.
- `--write`: `admin fleet sweep availability`.
- `--fix`: `admin fleet summary check` (`--yes` still skips its prompt; `--yes` alone is still a report).
- `--dry-run`: `admin dataset doctor fix` and `admin rework annex normalize`, where it is now the default and changes nothing.
The request fields on the wire are unchanged (`execute=1`, `dry_run`).

**Three defaults, stated.**
- `admin dataset doctor fix` is a dry run unless `--apply` is given (it used to write by default). `--apply` with `--dry-run` is refused.
- `admin rework annex normalize` is a dry run unless `--apply` is given (it used to commit and push by default). It also takes `-n, --no` to decline its prompt.
- `admin fleet sweep availability --all` still runs the sweep and writes without `--apply`, as it always did; a single dataset is a preview unless `--apply`. Its help now says so.

**Other changes.**
- Retired: `admin make-public` (the `POST /datasets/:id/publish` route stays, with no break-glass flag), `admin regenerate-iam` and `admin s3 regenerate-iam` (the route still answers 410), and `admin backfill-names` (the route stays). Their lines say why; see the list above.
- `admin dataset doi create` no longer takes `--provider`, which could only ever be refused (EZID is the registrar, ADR 0007).
- The hint for a dataset whose owner has no researcher name is one shared sentence (`cli.admin.owner_name_missing.fix` in `shared/contract/account-copy.ts`): an ORCID-linked owner makes the name public on their ORCID record and signs in again, and only an owner with no verified ORCID link types it into Settings on nemar.org.
- Plain `nemar admin --help` lists all fourteen groups with their descriptions; the "More commands" fold it needed for about fifty commands is gone.
- Backend mail and refusal text, and the weekly summary drift issue, name the new paths. No workflow, script or cron runs a moved command unattended.

### Request for Comments program (epic #2239, ADR 0130)

- **The weekly report shows the Request for Comments (RFC) clock (#2278).**
  The Monday report gains an `## RFC clock` section, and `nemar admin import weekly` prints an `rfcs:` line (`listed`, `closed_awaiting_decision`, `clock`, `last_run`), both read from `nemarOrg/rfcs` through the public GitHub API.
  The command exits 1 when the clock workflow is stopped, an RFC is past its decision date, or the backend sends no `rfcs` field, and exits 2 when the field could not be read (`rfcs=unknown`).
  Deploy order: the backend first. A new CLI against an older backend exits 1, the same way it does for the re-pull section.
  No secret, binding, cron or migration.
- **New decision records:** ADR 0130 (community input goes through a time-boxed RFC in `nemarOrg/rfcs`), ADR 0131 (biosig-zarr has its own home and packing rules; partly supersedes ADR 0128) and ADR 0133 (format conformance vectors are canonical in biosig-zarr and nemar-cli vendors them by digest; partly supersedes ADR 0124 decision 3).

### Tickets: the legal-process queue (#2304, ADR 0112 amendment of 2026-11-22)

- **Mail to `legal-process@` lands in a restricted queue whose tickets are kept seven years.**
  Migration 0149 seeds the `legal-process` queue (`INSERT OR IGNORE`, so a queue an owner already made keeps its settings); it is restricted to owners and starts as a pool with no assignee.
  The purge keeps a ticket until both `MAIL_RETENTION_DAYS` and its queue's own period have passed; `legal-process` is kept 2557 days (`QUEUE_RETENTION_DAYS`).
  A legal-process message never joins a ticket of another queue: ingest refuses it as `retention_mismatch`.
  The restriction and the period are declared in code, not in the row, so once a legal-process ticket exists do not roll the Worker back below 0.10.40: an older Worker purges it at the general period.

### Decision records

- **ADR 0138 (accepted): rootless Podman is supported through one path (#2355).**
  Site and user container configuration and OCI hooks are shut out, the container's `config.json` is checked against the declared binds before it starts, and anything else is refused as `runtime_unusable`.
  It supersedes only ADR 0122 decision 6's Podman clause; the runtime is built in nemar-process#85, and no nemar-cli code changes.

### Changed

- **The compute recipe registry declares `nemar-floor` and `nemar-ica` `1.0.0-b1`, engine `eegprep@0.5.0+edf694c8344b9c4c68672eac3acf9a819f1462a8` (#2329).**
  These are the values the nemar-process images report once its release carries them (the pre-release recipe version, and eegprep with the commit the image installs it from); before, the registry said `1.0.0` and `eegprep@0.5.0`.
  Deploy order: release nemar-process, publish the runtime image from its `main`, repin `COMPUTE_RUNTIME_IMAGE` wherever compute is or will be on, check the pinned digest's tuple with `nemar-recipe version`, and only then deploy this, at a moment with no open `nemar-floor` stamps.
  Deployed before the image, the first finished run holds the new tuple (`tuple_mismatch`), and a hold of a tuple the registry still declares never clears.
  Effects on existing rows: succeeded stamps on the old tuple stop blocking re-dispatch; failures on the old tuple stop counting toward the retry cooldown and cap; holds on the old tuple stop applying; an in-flight stamp on the old tuple does not block a claim of the new one, so a dataset can run twice, the second ending `tuple_already_stamped`.
  No derivative key, migration or DOI changes.
  CI now compares the registry with nemar-process `dev` (`test/compute-recipes-process-drift.unit.test.ts`).
- **CI: the test workflow checks out `nemarOrg/nemar-process` at `dev`, not its epic branch.**
  `dev` rather than `main`, because nemar-process's `main` moves only at its releases and lags every merged pull request.
  The epic branch `feature/issue-1-epic-process` must not be deleted until this change is on nemar-cli `main`: until then, `main`'s copy of the workflow still names it.

## 0.10.39 - 2026-11-22

Release with the website: the website's compute tab (admin decision notice) is already on website `staging`, and a suspension or ending without a notice is refused by this Worker, so promote website `staging` to `main` in the same hour as this release.

### Compute for people and partners (epic #2116, ADR 0118 and 0119)

Everything below is built and deployed dark in production: a person cannot ask for compute access until the owner publishes the compute terms (`COMPUTE_TERMS_PUBLISHED`), no job can be held or submitted while `COMPUTE_ENABLED` is off, and a partner needs an owner-registered sign-in client with `compute.reserve`.
Staging runs all of it.

- **A person can ask for compute access, and an admin decides.**
  `nemar compute request-access` (and `POST /users/me/compute-access/request`) records a one-time request with a stated purpose; in production it answers 503 `terms_unpublished` until the terms are published.
  `nemar admin compute access list|grant|deny|suspend|revoke` manages the states (`none`, `requested`, `active`, `suspended`, `denied`, `revoked`), and the person is mailed each decision.
  Admins get the request in a new admin alert category, `compute_requests` (on by default; `--compute-requests` on `nemar admin email-preferences update`).
  Ending an account, revoking its access or suspending compute ends the person's compute sign-in grants that carry a `compute.` scope; the tombstone sets `compute_access` to `revoked`.
- **An institution on the account.**
  `nemar auth profile set-affiliation <text>` sets it, and sign-up asks for it once the terms are published; the profile shows an `affiliation` gap and a `compute_access` block only then.
- **Running jobs: `nemar compute ...`.**
  `submit` runs a script, a folder or a container image; `list`, `status`, `logs`, `results` (list or download), `cancel`, `balance`, `limits` and `queue` read and manage your own jobs.
  The API is `POST /compute/jobs`, `POST /compute/jobs/:id/finalize`, `POST /compute/jobs/:id/results/renew`, `GET /compute/me`, `/compute/me/usage`, `/compute/me/jobs`, `/compute/me/jobs/:id`, `/compute/stats`, `GET /compute/jobs/:id/logs` and `/compute/jobs/:id/results`; a sign-in access token with `compute.read`, `compute.stats` or `compute.reserve` is accepted on them.
  CORS adds the request header `Idempotency-Key` and exposes `X-Nemar-Truncated` and `Idempotent-Replayed`.
- **Partners reserve compute for their users.**
  `POST /compute/holds` reserves, `POST /compute/jobs/:id/report` reports what a job used (any excess is charged to the partner's pool) and `DELETE /compute/holds/:id` releases; idempotency keys are stored.
- **Two new production-only crons:** an upload that was never finished fails as `upload_expired` and releases its hold (ten jobs a tick), and an expired partner hold is reaped.
- **Migrations 0131, 0132 and 0134** add the access columns on `users`, indexes, the idempotency-key table and the partner columns on `compute_jobs`.
  They are numbered below migrations already applied in production (0140 to 0147) and apply on this deploy; all are additive.

### Compute access decisions

- **A suspension or an ending of compute access now tells the person why.**
  `POST /admin/compute/access/{suspend|revoke}/...` requires a `notice`, plain text for the person of up to 1000 characters (newline and tab allowed, other control characters refused); a denial may carry one and a grant refuses one (400 `invalid_body`, field `notice`).
  The decision mail shows it under a fixed heading and, for a denial, a suspension or an ending, says how to ask for a review (reply to the mail or write to the support address the mail replies to, support@nemar.org in production).
  The audit `reason` is unchanged and is still never mailed.
  A notice longer than the bound is refused as `notice_too_long`, however it is padded.
  `nemar admin compute access suspend` and `revoke` take a required `--notice <text>`, and `deny` an optional one; the CLI sends it trimmed.
  A client that suspends or revokes without a notice is refused, so the website compute tab and the Worker ship together: website staging first, then nemar-cli `dev`, and the two `main` promotions are a pair.

### Community mail (epic #2260, ADR 0132)

- **The unsubscribe link in a message now opens the website's page.**
  `GET /mail/unsubscribe/<token>` (also under `/nemar/mail`) answers `303 See Other` to `https://app.nemar.org/unsubscribe/<token>` (`https://test.nemar.org/...` on staging) instead of the API's own confirmation page, with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`; it still changes nothing by itself.
  Only a link in the token format is forwarded, whether or not it still works (the website page says so); anything else answers 410 `link_invalid` with no redirect.
  The redirect needs no mail-link secret, so it no longer answers 503 when that secret is unset; `GET .../info` and the one-click `POST` are unchanged.
- **Migration 0148 removes the retired `announcements` key** from stored mail preferences.
  Nothing has read it since 0.10.38; every account's `news`, `rfcs` and `maintenance` choices are unchanged.

### Compute switch

- **Turning compute off now stops new holds, not only submits (ADR 0118, amendment of 2026-11-22).**
  `createJob` refuses `compute_disabled` unless `COMPUTE_ENABLED` is on, after its pure argument validation and before it reads or writes anything of its own, so a person's `POST /compute/jobs` and a partner's `POST /compute/holds` answer `503 compute_disabled` with compute off and write no job, ledger entry or idempotency claim.
  A route may still answer an earlier refusal of its own (an invalid specification, no compute access) first.
  Before this, either could take a hold that sat until the submit step refused it.
  A hold taken while compute was on is still settled, reaped or expired as before.
  The `compute_disabled` sentence is now "Compute is not available." (it was "Compute storage is not configured.", which was wrong when the switch is what is off); the code and the 503 status are unchanged.

### Plans and records

- ADR 0134 (proposed): pipeline checkpoints and plugins.
- BIDS quality guidelines research under `.context/`, with generated quality tables.

## 0.10.38 - 2026-11-21

### Community mail (epic #2260, ADR 0132)

- **Group mail now has four categories: `news`, `rfcs`, `maintenance` and `recall`.**
  `news`, `rfcs` and `maintenance` are on by default and any account can turn each off; a recall (something NEMAR distributed or issued must stop being used, for privacy, integrity or security) is always on and has no switch.
  `news` and `rfcs` reach `person` accounts at `verified` or `approved`, `maintenance` also reaches `service` accounts, and a recall also reaches `revoked` accounts, because a person whose access ended may still hold the recalled data.
  `verified` accounts, who received no group mail before, now receive community mail unless they turn it off; that is the widest change here and it is deliberate.
  Existing accounts keep what they had: whoever turned `announcements` off has all three categories off, and everyone else has all three on.
- **Every community message carries a one-click unsubscribe.**
  Each recipient's footer names the category, says why they receive it, and carries an unsubscribe link, a link to manage preferences and NEMAR's postal address; the message also carries the RFC 8058 headers `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, so a mail client's Unsubscribe button works without opening anything.
  The link turns off only that message's category; its confirmation page (`GET /mail/unsubscribe/<token>`, which never changes anything by itself) has a second button that turns off all three.
  The new public routes are `GET` and `POST /mail/unsubscribe/<token>` and `GET /mail/unsubscribe/<token>/info` (JSON for the website page), also under `/nemar/mail`; they need no sign-in, stay open in every maintenance mode, and answer 410 `link_invalid` for any link that no longer works.
  A recall carries no unsubscribe link.
- **`nemar auth mail` shows and changes your own mail categories, for any account, not only admins.**
  `nemar auth mail` (or `nemar auth mail show`) lists them, and `nemar auth mail set <news|rfcs|maintenance> <on|off>` or `nemar auth mail set all off` changes them; the API is `GET` and `PUT /users/me/email-preferences`, which a `pending` account may also use.
  Every change, from the CLI, the link or an admin, is recorded in the audit log.
- **`nemar admin notify --to <group>` now requires `--category <news|rfcs|maintenance|recall>`.**
  Recipients who turned the category off are skipped, including those who turn it off after the send is queued; group sends always go through the outbox.
  An older CLI that sends a group mail without a category gets `category_required` and is told to upgrade.
  `--user <username>` (direct contact) takes no category.
- **A recall is owner only and needs `--recall-ref` and `--confirm-recall`.**
  `--recall-ref` names what is recalled: a dataset id with an optional version (`nm000104@v1.2.0`, which must exist) or a `nemarOrg` or `nemarDatasets` issue, pull request or security advisory URL.
  `--confirm-recall` must repeat the reference exactly (`--yes` does not replace it); the subject gets the `[NEMAR recall]` prefix and the body must have the headings "What is affected" and "What to do".
  A recall sent with `--to all` that queued at least one email publishes a `critical` site notice naming the reference and subject, and a second send of the same reference within 24 hours reuses it; a send to `admins` or `members` (a canary) or one that queued nothing publishes none (`notice_skipped: canary` or `nothing_queued`). Clear the notice with `nemar admin notice clear <id>` when the recall is resolved.
- **The same category, subject and group cannot go out twice within 24 hours unless `--allow-repeat` is given.**
  The guard keys on the recipient group too, so a canary to `admins` does not block the send to `all`; subjects match after Unicode NFKC folding, trimming, collapsing any run of whitespace to one space and ignoring case, and a recall's subject is compared with its `[NEMAR recall]` prefix; `--dry-run` reports a send the guard would refuse, and a send that queued nothing does not count.
- **A declined confirmation no longer goes ahead in `nemar admin notify` or `nemar admin notice clear`.**
  The confirmation result was checked for truthiness, and a declined or cancelled answer is a non-empty string.
- **`nemar admin email-preferences update` gains `--news`, `--rfcs` and `--maintenance`; `--announcements` is retired.**
  `--announcements` now fails with a message naming the three new flags, and the backend refuses an older CLI that sends it (`announcements_retired`).
  `--all` sets every switchable category and admin alert (recalls stay on).
  With `--user`, the owner and any admin can show or change another account's community categories; another account's admin alerts stay the owner's.
- **Migrations.**
  0146 copies each live account's `announcements` value into `news`, `rfcs` and `maintenance` and writes one summary audit row; it keeps the stored `announcements` key so the previous Worker still reads it during the deploy, and a migration in the following release drops it. Do not roll back to the previous Worker once this one has run: it reads only `announcements`, so anyone who turned a category off here would get group mail again.
  0147 adds `broadcast_emails.subject_key`, the normalized subject the 24-hour guard compares.
- **New Worker secret `MAIL_LINK_SECRET`, required on dev and production before any categorized send.**
  It signs the unsubscribe links: 32 characters or more (`openssl rand -hex 32`), a different value on dev (`--env dev`) and production, never a `[vars]` entry.
  Unset or too short, a categorized send is refused before anything is queued (`mail_link_secret_unset`) and the unsubscribe routes answer 503 (`mail_links_unconfigured`); a recall carries no link and is not held back.
  `MAIL_LINK_SECRET_PREVIOUS` is optional, the rotation slot: copy the old value there before rotating, or every link already in a mailbox stops working.
- **Docs (nemarOrg/docs#130).**
  New pages `policies/community-mail` (what each category is, the defaults and how to opt out) and `admin/operations/community-mail-sends` (the categorized-send and recall runbook), and the privacy policy describes the categories and the unsubscribe path.
- **Not in this release:** the website's preferences and unsubscribe pages, the `nemar auth mail` docs page, and the monthly newsletter (#2267).
- **Before the first categorized send after this release:** confirm the production API reports 0.10.38 (an older Worker drops `--category` and would send a plain announcement), and release the website (its Settings email card is what the footer's "Manage your email preferences" link opens).

### Zarr conversion

- **Zarr conversion pins biosigIO 1.2.14 (`>=1.2.14,<1.2.15`) and refuses a gapped EDF+D or BDF+D file.**
  An EDF+D or BDF+D file whose data records have gaps used to convert with every sample after a gap placed too early on the time axis; biosigIO 1.2.14 refuses it (`discontinuous_recording`, biosigio#180) and the converter records it as a terminal data failure, with the gaps named in the failure's `detail`, never as a retry.
  A +D file whose records are contiguous still converts and carries `edf_discontinuous_verified_contiguous` in the store's recording metadata.
  A catalog scan found real gaps only in nm000456 v1.0.2 (102 files, 51 recordings).
  `ZARR_ENGINE_VERSION` is not bumped (ADR 0033), so its published stores keep the shifted time axis until that dataset is requeued by itself.
  The rebuild then publishes each gapped recording as a typed failure in place of its store, as long as at least one recording of the dataset converts, which holds for nm000456 (69 recordings, 51 gapped); a dataset whose every attempted recording is gapped keeps serving its old stores, because that run ends "all N conversion(s) failed; index left untouched".
  Deploying the pin costs one skipped Hallu tick: the first tick after the merge still runs the old `hallu-zarr.sh`, which installs 1.2.14 and then refuses it at its old `<1.2.14` cap, and the next tick runs the new script; no queue row is touched.

### iEEG geometry (ADR 0129, ADR 0111 amendment of 2026-11-19)

- **`pr --from-ref` opens the integration pull request when the geometry adds nothing.**
  When the collaborator's branch already holds the files the label track would write, and the other tracks skip, the apply used to be refused as "nothing to propose".
  Now no geometry commit is made and no ownership file is written; `--bump-version` still applies (a "Set Version to X.Y.Z" commit only when the Version changes), the branch is pushed only if there is a new commit, and the pull request is opened or updated with a body that says the geometry adds no files and lists what each track decided.
  A plain `pr` from `main` with nothing to add, and any errored track, still refuse.

## 0.10.37 - 2026-11-21

### iEEG geometry (ADR 0129, ADR 0111 amendment of 2026-11-19)

- **The geometry pull request body shows the table cleaning.**
  A `Table cleaning` section lists, per written electrodes file, the columns dropped, the column added, the cells set to n/a per column and the hemisphere values rewritten, so the owner merging the pull request (which mints a version DOI) sees what was not carried over from the authors' files; it is omitted when nothing was cleaned and cut with a count when long.
  `pr` now refuses a mirror (`on` id) without `--bump-version`, pointing to the integration flow (`--from-ref <branch> --bump-version`), because the old "run `nemar dataset release`" step contradicts it.
- **The geometry package reads renamed channels files.**
  Collaborator pull requests write `channels.tsv` names as the recording headers do (`POL A1-AV`, `EEG G_03-REF`, `EEGGA_01REF`, `A1-A2`) while `electrodes.tsv` keeps the contact names; `ieeg_geometry/names.py` pairs them by one rule (the same as the website's Brain panel from nemarOrg/website#574) so contact types still come from `channels.tsv`.
  A contact whose types disagree, whether through renamed channels or the same exact name in two channels files, stays untyped, with a warning; no data file is changed.
- **The `space-` electrodes files the geometry pipeline writes add no BIDS validator errors.**
  They used to repeat the source file's errors (`NaN` sizes, columns that no sidecar defines).
  Every written electrodes table now uses `n/a` for any missing value, puts `name`, `x`, `y`, `z`, `size` first, and keeps a column BIDS does not define only when the dataset's own `*_electrodes.json` defines it; other columns stay in the authors' file only.
  The fetch now also checks out `*_electrodes.json` sidecars at every level; a row with a missing or repeated `name`, or a short or long row, is refused with a named reason (`electrodes-names`, `electrodes-rows`, `electrodes-columns`), and the report gains an optional `electrodes_cleaning` list of what each written table dropped, added or coerced.
  The package version is 0.1.1.
  Checked with the pinned validator on `on004457`: 16 errors on the 4 written files before, 0 after.
- **`pr` computes from `main` when it is ahead of the release and records the paths.**
  A mirror whose `main` changed dataset files after its latest release tag is no longer refused; the pull request body states that `main` is ahead, lists every changed path (50 paths and 8,000 characters at most, then a count) and says the files were computed from `main`, which the patch release publishes.
  A missing release tag still refuses, and so does an input that changed after the release and could not be fetched (annexed bytes are downloaded at the release); other fetch failures are listed in the body.
- **`pr --from-ref <branch>` opens one integration pull request, and `--bump-version` sets the release version.**
  The clone is of an existing branch (collaborator changes plus NEMAR's BIDS fixes), the geometry is one commit on top pushed to that branch (fast-forward only), and the pull request into `main` is opened or updated; the body lists the commits not on `main`.
  `--bump-version` keeps a branch Version that is above `main`'s and every tag, otherwise sets the next patch above both (a byte-preserving edit of the `Version` value), so the central version check passes and merging tags the release without a separate `nemar dataset release`; a `CHANGES` entry ahead of it is reported, not refused.
- **`pr` no longer sees CRLF blobs as modified.**
  The clone ignores line-ending rules (`info/attributes` and `core.autocrlf=false`), so a dataset that committed CRLF files under `text eol=lf` is not refused and the commit renormalizes nothing.
- **Release order, for operators (replaces step (d) of 0.10.36).**
  A mirror's N.0.1 is one integration pull request: a branch from `main` that merges any collaborator branch and NEMAR's BIDS fixes, with the geometry added on top by `pr --from-ref <branch> --bump-version`.
  Merging it into `main` tags the version (the central `run-pr-merge.yml`), and the tag push dispatches `run-version-doi.yml`, which mints the DOI; so never merge a collaborator pull request that changes `Version` on its own, and do not run `nemar dataset release` afterwards.
  `run-pr-merge.yml` skips silently when the tag already exists, so a merge that leaves `Version` unchanged makes no release.
  Merge 0.1.1 integration pull requests only after 0.10.37 is published (step (c) of 0.10.36 still applies): a re-pull runs the pipeline pinned to the released CLI, and a 0.10.36 checkout would regenerate the files as 0.1.0.
  The nine open pipeline-0.1.0 pull requests (branch `nemar/ieeg-geometry-0.1.0`) are superseded: close each when its mirror's integration pull request opens.
  Release a dataset with renamed channels only after nemarOrg/website#574 (merged to `staging`) reaches production, so the Brain panel pairs its channels.
- **Central BIDS validation reads annexed content (nemarDatasets/.github#157).**
  The check fetches the `git-annex` branch so the validator resolves annexed files over public remotes, and filters only errors on files it could not read; real errors that the old location-only filter hid (for example a missing `TaskName` on `on002799`) now show.

## 0.10.36 - 2026-11-20

### iEEG geometry (ADR 0129, ADR 0111 amendment of 2026-11-19)

- **NEMAR can compute iEEG electrode positions in a template space and propose them as BIDS `space-` files.**
  The new `scripts/ieeg_geometry` Python package (run with uv) fits a dataset's own electrodes to the claimed space's reference surface and writes a `space-<label>` electrodes and coordinate-system pair only when the fit passes, marked "Computed by NEMAR"; the authors' files are never changed.
  Its commands are `python -m ieeg_geometry run <id>` (a report, or `--apply` to write), `pr <id>` (opens a pull request with the owner's own `gh` login; never merges) and `upload-surfaces <id>` (writes display surfaces under `<id>/zarr/geometry/` with the owner's AWS profile).
  A new `ieeg-geometry.yml` workflow runs the package's lint, type check and tests in CI.
- **Re-pull planner version 2 to 3.**
  A path listed in `.nemar/ieeg-geometry.json` is now `pipeline-owned`: it is not a correction, so it no longer holds an automatic re-pull, and N.0.1 regenerates it by running the pipeline from a CLI checkout pinned to the release.
  `nemar admin repull status` gains the counts `pipeline_owned`, `pipeline_failed` and `pipeline_attempts`; only a failure to run retries (at most three times), and a failure that reproduces completes N.0.1 without the pipeline files.
- **Release order, for operators.**
  (a) Have the Worker on planner 3 before running the new CLI on a geometry dataset.
  The Worker refuses another planner's plan on the automatic path (`auto-planner-version`).
  A manual 0.10.36 CLI against a 0.10.35 Worker gets a 400 when it writes a new count: `invalid-body` at create, `field-invalid` on a transition.
  The backend deploy and the npm publish run concurrently from `main`, so check the `version` in `/health` and `npm view nemar-cli version` before step (c).
  (b) The central `nemarDatasets/.github` `run-upstream-repull.yml` carries the geometry step (applied 2026-11-20, nemarDatasets/.github#156).
  It skips for a CLI tag that lacks `scripts/ieeg_geometry`.
  (c) Merge geometry pull requests only after the CLI release carrying the package is published and the patch is live.
  (d) A mirror's N.0.1 is two steps: merge the `pr` pull request, then run `nemar dataset release <id> --type patch`.
- **Rollback.** Roll the Worker and the CLI back together, never the Worker alone.
  A 0.10.35 Worker stores and returns the new counts on records that already hold them.
  It refuses with a 400 (`invalid-body` at create, `field-invalid` on a transition) any write that names `pipeline_owned`, `pipeline_failed` or `pipeline_attempts`, which a 0.10.36 CLI sends.
  Records holding `pipeline_owned` were planned under planner 3, and 0.10.35 cannot execute or regenerate them: plan them again, or leave them until the roll forward.
- **Zarr `--wipe` keeps `<id>/zarr/geometry/`.**
  `generate_zarr.py --wipe` erases a dataset's Zarr prefix except the subject-surface display data the pipeline uploads there.
- **Not in this release:** the central workflow and Worker dispatch that would run the pipeline on future pushes (P3b) are deferred, behind a dark switch, to #2235.

### Decisions

- **ADR 0128: the Zarr serving copy is not an NWB container (#2218).** A decision record only; no behavior change.

### Staging

- **Staging semantic search has the vector visibility filter on too (ADR 0126).**
  `VECTORIZE_VISIBILITY_FILTER = "1"` is set in `[env.dev.vars]`, after the dev index got the `visibility` and `dataset_id` metadata indexes and its public vectors were relabeled; production is unchanged (on since 0.10.35).

## 0.10.35 - 2026-11-18

Release 0.10.35 is small: a CLI fix and the owner's switch for private-dataset semantic search.
It has no migrations and adds one Worker variable, `VECTORIZE_VISIBILITY_FILTER`, in production only.

### Production behavior changes

- **Semantic search narrows by visibility labels, and private datasets get embedded (#2211, ADR 0126, now accepted).**
  `VECTORIZE_VISIBILITY_FILTER = "1"` is set in production `[vars]`; staging stays off until its index is relabeled.
  The metadata indexes and the relabel of all 910 public vectors were done on 2026-11-18, before this release.
  Results stay limited to what the caller may see: every hit is still checked against the live `datasets` row.

### CLI

- **`nemar dataset invite`, `nemar dataset access approve` and `nemar dataset access deny` accept the username and the dataset id in either order (#2208).**
  Before, `nemar dataset invite nm000289 alice` sent `alice` as the dataset id and failed with a misleading "Dataset not found".
  The id is matched case-insensitively against the same bounded rule as the other admin commands; when neither argument is a dataset id, the CLI stops before calling the API and says what it expected.

### Owner steps after release

1. Run `POST /admin/vectorize/reindex-all` (keyset-paged with `after` and `last_id`) until `has_more` is false, to embed the private datasets; read `failed` in each answer and retry any failed id with `{"limit": 1, "after": "<the id before it>"}`.
   Until it runs, the daily drain embeds them 50 at a time.
   Then close #2200.

## 0.10.34 - 2026-11-18

Release 0.10.34 carries three blocks of work.
The first is a repair of the dataset publication lifecycle (#2199, ADR 0125): a published dataset can now be pulled back to unpublished, and the commands that could leave one half published are gone.
The second is search that returns every dataset the caller may see, private ones included (#2201, ADR 0126).
The third is portable compute: a tenant-wide ceiling on live compute jobs (#2126, phase P2 of issue #2121) and workstation runners, a derivative store and runner reporting (epic #2145, ADR 0121 to ADR 0124).
Two smaller fixes and a plan document ride along (#2139, #2163, #2197).
The release has six migrations, 0140 to 0145, and sets no Worker variable or secret; the one change to the Worker configuration is the derivative store's bucket binding (see Deploy coupling).
Compute stays dark in production: no job can be created while `COMPUTE_ENABLED` is absent, and no runner can claim work while `COMPUTE_RUNNERS_ENABLED` is absent.

### Production behavior changes

- **The administrator's publication and visibility commands moved under `nemar admin repo`, and two of them are gone (#2199, ADR 0125).**
  `nemar admin repo publish` (with `list`, `show`, `start`, `next`, `approve`, `deny` and `screen`, options unchanged), `nemar admin repo unpublish`, `nemar admin repo withdraw` and `nemar admin repo restore` are the lifecycle commands.
  The old top-level `nemar admin publish`, `nemar admin withdraw` and `nemar admin restore` are hidden stubs that do nothing and exit 1 with a pointer to the new name, so a script or runbook that calls one fails loudly until it is updated.
  `nemar admin repo public` and `nemar admin repo private` are removed, because a bare visibility flip is how a dataset ends up public or private while its publication record says the opposite.
  `nemar dataset publish` (the author's side) is unchanged.
- **`PATCH /admin/datasets/:id/visibility` answers 409 in both directions (#2199).**
  The route stays so that an old script gets a sentence naming `admin repo publish approve` or `admin repo unpublish`, not a bare 404.
  Nothing changes visibility through it any more.
- **Publication mail names the new command.**
  The administrator notification that a publication request is waiting now says `nemar admin repo publish ...`.
- **`GET /datasets/search` returns the datasets the caller can see (#2201, ADR 0126).**
  An anonymous caller gets public datasets only, as before.
  A signed-in caller also gets the private datasets they own or collaborate on, and an administrator or owner gets every dataset, the rule `GET /datasets/:id` already enforces.
  Status, sandbox, exemplar and anonymous-deposit concealment are unchanged, and every search response stays `no-store`.
  Private datasets are keyword-searchable for the people entitled to them as soon as this deploys; semantic search for them waits on the owner's rollout steps below.
  The MCP `search_datasets` tool stays public: it never returns a private dataset.
- **Three things run in production with no switch in the portable compute block.**
  The runner lease sweep (`sweepRunnerLeases`) runs on the 30-minute scheduled tick; a credential that starts with `nmr_` or `nmra_` is refused by `resolveApiKeyUser` as a runner credential and never read as an API key; and `runnerEndStatements` ends a person's runners in the account deletion, account revocation and role demotion paths.
  With no runner registered they have nothing to act on.
- **The derivative store's daily pass runs in production,** because the bucket is now bound (see Deploy coupling).
  It reads no switch, and it copies nothing until a pipeline job dispatched while `COMPUTE_ENABLED` is on has finished.
- **Links to files whose names contain a reserved character now resolve (#2139).**
  See Fixed.

### Added

- **`nemar admin repo unpublish` (#2199, ADR 0125, migration 0144).**
  It takes a published dataset back to an ordinary unpublished private dataset: private on GitHub and S3 and in D1, with the publication request that published it stamped with the new column `publication_requests.unpublished_at` (the request's status is not rewritten, so the record that the dataset was once published stays).
  It is a dry run by default; `--execute --reason <text>` applies it after a confirmation, and `--json` is available.
  The route is `POST /admin/datasets/:id/unpublish`, and the reason is written to the audit log as `dataset_unpublished`.
  It never calls EZID, so the concept and version DOIs stay as they were, and it leaves `first_published_at` (anonymity stays unavailable), collaborators, access requests, version records and the tag ruleset alone.
  The author's `nemar dataset publish status` reads a stamped request as none, and the dataset can be published again.
  It repairs the half state a bare flip leaves: a dataset already private whose request still says `published`.
  It refuses the live datasets nm000103 to nm000107, the reserved fixture band, exemplars, anonymous deposits, withdrawn datasets (use `restore`) and a dataset with an open publication request (deny it first).
  A public dataset that was never published is simply made private.
  `withdraw` is the other way back: it is for a broken or removed dataset, and it tombstones the DOIs.
  After an execute the command prints one line: search reflects the change at once, while the public dataset page and catalog list are cached at the edge and can keep showing the dataset for several minutes.
  `nemar dataset publish status` reports a dataset that is public again (for example after `make-public`) by its request's own status, not as unpublished.
- **Search follows the viewer, with two layers of protection (#2201, ADR 0126, migration 0145).**
  One shared predicate, `buildViewerVisibilitySql`, decides what a caller sees in every tier: exact identifier, full-text, literal match, vector-hit hydration, reranker text, counts and `excluded_unknown`.
  Layer 2, always on: every hit is checked against the live `datasets` row, so a stale label never decides visibility.
  Layer 1, behind `VECTORIZE_VISIBILITY_FILTER=1`: vectors carry two routing labels, `visibility` and `dataset_id`, and a vector query is narrowed by them (anonymous asks for public; a signed-in user adds the private datasets they own or collaborate on; administrators are unfiltered).
  A rejected filter, or a filtered query with no match, falls back to an unfiltered query with a warning.
  With the flag off, only public datasets are embedded, as before, and the labels are still written to public vectors.
  With it on, the daily drain and `POST /admin/vectorize/reindex-all` embed private datasets too.
  Migration 0145 adds a trigger that marks a dataset's embedding stale (`embedding_dirty = 2`) when its visibility or status changes, and the drain takes the highest value first, so a dataset just published or unpublished is relabeled ahead of any backlog.
- **The fixture id `nm099996` is declared dev-owned (#2163),** so production stops claiming pushes to a repository by that name before anyone creates it.
- **A ceiling on the live jobs of the whole tenant, checked in the statement that takes each job's hold, whoever submits it (#2126).**
  The owner's `tenant` policy key sets the ceiling and a floor of slots kept for people, for the pipelines and for partners; the schema refuses floors that add up to more than the ceiling, and a stored policy without the key falls back to the defaults, never to unlimited.
  A job that would take a slot owed to another class, or pass the ceiling, is refused with the new word `platform_busy` (409).
  It is not queued; a queue is a later phase.
  The defaults are a ceiling of 20 with floors of 8 for people, 2 for the pipelines and 0 for partners, which leaves NEMAR's own pipelines their current room of 12 only while nothing else occupies a slot (an orphaned job, a job that skipped the reservation, or people holding more than their floor take it from them).
  `platform_busy` stops a pipeline run and ends the daily dispatcher's run; `pipeline run` and its dry run are clamped to the tenant room.
  `nemar admin compute status` prints the occupied slots by class and the attention count `tenant_over_ceiling`, and the live tenant sweep logs `tenant_live` and `occupied` and warns when the live count passes the ceiling.
  The ceiling is checked on both database engines in tests (bun:sqlite and Miniflare D1), with racing requests for the last slots.
  It carries no migration and sets no variable or secret.
- **Workstation runners (epic #2145, ADR 0121 and ADR 0122, migration 0140).**
  An owner registers a runner (`nemar admin compute runners register|list|revoke`), is shown its secret once, and the runner exchanges the secret for a 15-minute access token and pulls pipeline jobs over HTTPS (`/compute/runners/token`, `me`, `claim`, `heartbeat`, `complete`).
  Migration 0140 adds the runner registry tables and twelve executor, accounting and lease columns on `compute_jobs`: a job records its executor (`tapis` or a runner) and its accounting class, and a runner job writes no ledger entry, because a runner-reported core-hour is never added to a service-unit total.
  Leases expire and are swept, revoking a registration or ending its owner ends the runner's tokens and work in one batch, and a pipeline dispatch checks the Zarr copy's source commit first.
  Creating a runner job and every runner claim stay behind the dark switch `COMPUTE_RUNNERS_ENABLED`; an owner can register a runner while it is off, and the registration does nothing until the switch is on.
  A Tapis-executor pipeline run is refused `tapis_unconfigured` (503) before any write while Tapis is unconfigured, so `COMPUTE_ENABLED` may be set for runner jobs alone (ADR 0118 amendment, #2176); the Tapis go-live stays parked.
  ADR 0122 records one container image that runs under Apptainer or Docker from one digest; Podman is unsupported.
- **A waiting runner job that can never be claimed is ended by the lease sweep.**
  When its dataset is deleted or no longer passes the pipeline eligibility predicate (unpublished, withdrawn, anonymous, tombstoned), the job ends `runner_lost` with the new detail `dataset_ineligible`, so it stops holding a `runners.maxLiveJobs` slot; a job whose dataset is still eligible is untouched.
  A runner job that has waited unclaimed for over a day is counted as the attention word `runner_waiting_stale`.
  The runner routes other than the secret exchange are rate limited by client address, not by bearer, so a made-up bearer mints no bucket.
- **One `nemar-floor` recipe with two inputs (#2177, migration 0141).**
  The recipe registry lists `nemar-floor` with inputs `bids` (on Tapis) and `zarr` (on a runner), and `nemar-floor-zarr` is removed.
  A pipeline stamp now records the input, the reader, the engine and the digest of what the run read.
  A dispatch whose input does not match its executor is refused `invalid_spec` with `field: "input"`.
  A BIDS run's command and arguments are unchanged; a Zarr run's command is `nemar-recipe run nemar-floor --input zarr`.
  The migration renames existing `nemar-floor-zarr` stamps to `nemar-floor` with input `zarr` and rebuilds the two live-stamp indexes; production holds no such stamps.
- **Reports separate runner usage from service units (#2179, migration 0142).**
  `nemar admin compute jobs list` takes `--executor`, `--accounting` and `--runner`; `jobs report` and `jobs record` show runner-reported usage, marked partial when the runner could not measure all of it, and never beside a service-unit figure.
  `GET /admin/compute/report` counts service-unit jobs only in `totals` and `by_pool` and carries runner jobs in a separate `runner_totals`.
  `nemar admin compute runners usage --from --to` (route `GET /admin/compute/reports/runners`, at most 366 days) reports each runner's jobs by state and its summed wall time, CPU time and largest resident memory.
  Migration 0142 adds `compute_jobs.runner_usage_partial`.
- **The derivative store (#2178, #2180, #2191, #2193, #2194, ADR 0123, migration 0143).**
  A finished pipeline job's product is copied server side from the results bucket into a private derivatives bucket under `d/<key>/`, with a `derivative.json` that names what produced it, the source datasets (with the version DOI when one exists), the profile and every file with its size and SHA-256 digest.
  A dataset that stopped being eligible after its job finished (unpublished, withdrawn, anonymous or tombstoned) is neither keyed, copied nor promoted.
  The key is the SHA-256 of eight fields (dataset, version, recipe, recipe version, engine, input, profile and input digest), computed by `shared/contract/derivatives.ts`, which is import-free and has shared test vectors that a Python implementation reproduces.
  A Zarr input's digest covers the electrode positions its recipe was handed (`nemar.input-digest.v2`), so a reconversion that changes only positions gets a new key.
  Retention is by class: `canary` expires 30 days after it is stored, `catalog` is kept until a later catalog derivative of the same dataset, recipe, input and profile is promoted (then 30 days), and `published` is never expired, superseded or deleted by code and has no DOI minted by code.
  Migration 0143 adds `compute_derivatives` and a skip log.
  `nemar admin compute derivatives list|show|promote|sync` (routes under `/admin/compute/derivatives`; `published` is the owner's) manage it, and one daily production pass frees what is due and copies at most 100 objects.
- **Architecture records and plans:** ADR 0121 to ADR 0124 (executor and accounting class, one image under two container runtimes, the keyed derivative store, reader conformance), the ADR 0118 amendment of 2026-11-14 on runner-only deployments (#2176), and the Brainlife indexing plan (#2197, documentation only).

### Changed

- **The Zarr converter records where a store's electrode positions came from (#2190).**
  A store's root gains `electrode_positions_source` (`subject` or `dataset`), `electrode_positions_file` and, when one resolved, `electrode_coordsystem_file`, written only when positions are written.
  Neither word means measured, and no template is ever written.
  An `_electrodes.tsv` or `_coordsystem.json` named with the `space` entity now applies, and when the most specific files hold more than one `space` value the recording gets no positions and one warning names the files.
  The change is in the converter script only: nothing is reconverted by this release, and a store carries the new attributes after its next conversion.
- **Help text, README and the `repo` group description now use the new command names** ("Dataset publication lifecycle: publish, unpublish, withdraw, restore").

### Fixed

- **Files whose names contain a reserved character no longer 404 on `data.nemar.org` (#2139).**
  `manifest.json` URLs encode each path segment, and the route decoded only part of the escapes, so `%2B`, `%23`, `%26` and the like never matched the manifest key (nm000454 v1.0.2 has 177 FreeSurfer `*+aseg.mgz` files that failed this way).
  The route now decodes the pathname once per segment before the lookup; a literal `+` still resolves and decoded `..` segments are still refused.
  Compact-manifest URLs have the same form and are fixed too.
  The `/<id>/qa/*` route reads the path the same way and is not changed here.
- **Converter defects found while adding provenance (#2190).**
  A coordinate that parses to `NaN` or infinity (including an overflowing `1e999`) is skipped like `n/a`, where before it wrote a bare `NaN` token into the store's root `zarr.json`, which `JSON.parse` refuses.
  An electrodes file that cannot be read now prints one warning naming it, instead of looking like a dataset that declares none.

### Deploy coupling

- **Migrations 0140 to 0145 apply with the Worker deploy,** before the Worker is deployed.
  0140 adds the runner tables and `compute_jobs` columns, 0141 adds the stamp input columns and rebuilds two indexes, 0142 adds `runner_usage_partial`, 0143 adds the derivative tables and triggers, 0144 adds `publication_requests.unpublished_at`, and 0145 adds the trigger that marks an embedding stale when visibility or status changes.
  Migrations 0131 to 0139 are unused; numbering continues above 0130 so a fresh replay and production agree.
- **The derivative bucket `nemar-compute-derivatives` must exist before the release deploys** (it exists), or the Worker deploy fails after the migrations have applied and 0.10.33 keeps serving.
  The dev Worker binds its own `nemar-compute-derivatives-dev`.
  The production configuration gains the binding `COMPUTE_DERIVATIVES` and the variable `COMPUTE_DERIVATIVES_BUCKET_NAME`, and nothing else; no switch, secret or other variable changes.
  The store reuses the compute token that already covers the other two compute buckets.
- **The central approval workflow change (nemarDatasets/.github#155) must merge before this release.**
- **Update scripts and runbooks that call `nemar admin publish`, `admin withdraw`, `admin restore`, `admin repo public` or `admin repo private`, or `PATCH /admin/datasets/:id/visibility`,** before or with the release.
- **No website release is required.**
  The website does not call the changed administrator commands, and search keeps its response shape.
- **Run `bun run migrations:d1-check` before the release pull request.**
- **Rolling back.**
  The migrations add tables, columns, indexes and triggers that the 0.10.33 Worker ignores, so a rollback is safe for the schema.
  Rolling a Worker back to a build from before the tenant block makes a stored policy that has the `tenant` key unreadable, and a build from before the runners block does the same for the `runners` key (the reader is strict and fails closed); turn runners off and drain them, and write a policy without the keys, before any rollback across them.
  Concretely, once the owner has run `nemar admin compute policy set` with the new `tenant` or `runners` keys, the older Worker reads the policy as unavailable: roll back only before the first policy set, or revert the policy first.
  After a Worker rollback, rows with `embedding_dirty = 2` wait until the release is deployed again, since the older drain does not read that value.

### Owner steps after release

None of these is done by the release.

1. Repair nm000289, which a bare private flip on 2026-10-29 left private and still recorded as published.
   Run `nemar admin repo unpublish nm000289` first (a dry run that changes nothing), then `nemar admin repo unpublish nm000289 --execute --reason "<why>"`.
   Check `nemar dataset publish status nm000289` (no request, unpublished by an administrator) and `nemar dataset status nm000289` (found, DOIs still listed).
   Then approve the pending access request with `nemar dataset access approve <user> nm000289`; `nemar dataset access list nm000289` shows it.
   If the dataset is still not found, check that the CLI points at production (`nemar auth status`; unset any test API URL in the shell).
2. Roll out semantic search for private datasets, after the deploy.
   Done on 2026-11-18: the Vectorize metadata indexes `visibility` (string) and `dataset_id` (string) were created, and `POST /admin/vectorize/reindex-all` relabeled all 910 public vectors (7 transient failures retried one by one).
   `VECTORIZE_VISIBILITY_FILTER=1` is set in production `[vars]` by #2211, so it takes effect with the release that carries that pull request.
   After that release deploys, run `reindex-all` again (keyset-paged until `has_more` is false) to embed the private datasets; otherwise the daily drain embeds them 50 at a time.
3. Verify re-publishing an unpublished dataset end to end on `nm099999` (#2202): unpublish, file a request, approve, and check the version and concept DOIs.
4. `curl -s https://api.nemar.org/health | jq -r .version` prints `0.10.34`, and `nemar admin compute status --json | jq '.switches, .storage'` shows the compute switches false and the three bucket bindings true.

### Known limits

- After an unpublish or a withdraw, search reflects the change at once, but the anonymous dataset page and the public catalog list are cached at the edge and can keep showing the dataset for several minutes.
- Vector labels refresh on the daily drain, so with `VECTORIZE_VISIBILITY_FILTER=1` on (production, from the release carrying #2211), anonymous semantic search can miss a just-published dataset until then; keyword search finds it at once.
- The list and facet endpoints show private datasets only to administrators; owners and collaborators do not yet see their own private rows there (#2203).
- Re-publishing an unpublished dataset has not been exercised end to end: the orchestrator reuses the existing concept and version DOIs and handles an existing DOI, but a second publish of the same version number was not run against EZID (#2202).
- `nemar admin make-public` is still a bare public flip with no publication request, the same class of half state that `repo public` was; it is not changed here.
- Query spelling correction uses only the public vocabulary, so a misspelled word that appears only in private datasets is not corrected.
- Counting the orphaned platform jobs scans `compute_jobs` once per hold, because an index for it would need a migration.
- The pipelines' daily cap is still read before a run and not checked in the hold's statement (see 0.10.33).
- The derivative store copies nothing in production until a pipeline job succeeds, which needs the compute switches the owner has not set.

## 0.10.33 - 2026-11-11

NEMAR can now act as an OpenID Connect provider (epic #2014), and the first-party half of the compute gateway is in the code (epic #2005).
The sign-in flow and compute stay dark in production until the owner switches them on.
The OpenID Connect discovery document, key set and owner routes answer 404 until `OIDC_SECRET` is set (the owner sets it before the release, so they answer at deploy, with an empty key set), and the whole sign-in flow (authorize, consent, token, userinfo, revocation and introspection) stays dark until `HOST_PREFIXED_SESSION_COOKIE` is also `"1"`.
No job can be submitted and no pipeline is dispatched while the two compute switches are absent.
Nothing contacts the job scheduler's tenant except an administrator's `nemar admin compute status`, which mints one token and makes one health call when the tenant's credentials are set.
The release has twelve migrations, 0114 to 0119 (compute), 0120 to 0124 (OpenID Connect) and 0130 (compute anonymization).
Migration 0114 adds the four platform pools (pipelines and people, CPU and GPU) with nothing granted.
Migration 0120 gives every existing user, deleted accounts included, a permanent `sub` and adds triggers that keep it unchanged.
Restoring the database to a point before 0120 and replaying it gives every account a new `sub`.
That is harmless until the first client is registered; after that, restore only to a point after 0120, or tell every client.
It sets no Worker secret.
The production Worker configuration gains the two private compute buckets as bindings and their names as variables; the buckets already exist.
The CLI gains no runtime dependency: `jose`, `oauth4webapi` and `openid-client` are development dependencies that one test uses.
Third-party compute (`nemar compute`) and the partner contract are not in this release.

### Production behavior changes

- **The ORCID sign-in flow's two short-lived cookies change name at deploy (ADR 0119 rule 10).**
  `nemar_oauth_state` and `nemar_orcid_pending` become `__Host-nemar_oauth_state` and `__Host-nemar_orcid_pending`, which a sibling host cannot set.
  They live for minutes, so a person who starts an ORCID sign-in just before the deploy and finishes it just after may need to start again.
  The change is not behind a flag, and the website must already accept the new pending-cookie name (see Deploy coupling).
- **A plain ORCID sign-in no longer links the iD to the account already signed in (ADR 0119 rule 10).**
  `GET /auth/orcid/start` starts a sign-in whatever its `mode` says; only the form POST from Settings, which checks the Origin and needs a session, starts a link or a relink.
  A sign-in signs in the account the iD names, or starts a sign-up for an iD no account holds, and always issues a fresh session.
  Website 0.2.37 carries the form POST; a website older than that starts a sign-up instead of a link (see Deploy coupling).
- **Email-code sign-in is closed outside development and test (#2112).**
  `/auth/code/request` answers the same masked success without issuing a code, and `/auth/code/verify` answers 401, so nothing can obtain or redeem a sign-in code in production.
  The codes that confirm or change an email address for a signed-in account are separate and unchanged.
  ORCID is the only upstream identity; the code path stays in the repository, dormant.
- **Usernames starting with `nmu_` are reserved, and credentials starting with `nmo_` are never read as API keys.**
  A profile edit, the person's own (`PATCH /auth/profile`) or an owner's (`nemar admin users edit`), refuses a username that starts with `nmu_` in any case (`username_reserved`), and `GET /auth/check-username` reports one as unavailable, because that prefix is the form of the OpenID Connect `sub`.
  An existing username is not changed.
  Outside the provider's own routes (discovery, the key set and the four `/oauth` endpoints), a bearer credential starting with `nmo_` is refused before any lookup.
  A route that needs a signed-in caller answers 401 `oidc_token_not_accepted`, and a route with an anonymous answer gives that answer, as it does for an unknown key.
- **`compute.nemar.org` is no longer treated as a NEMAR page (ADR 0119 decision 9).**
  The API sends it no CORS headers and refuses a cookie-authenticated write from it, although it ends in `.nemar.org`, because a partner runs it.
- **The OpenID Connect back-channel logout retry runs on the 30-minute production tick from deploy.**
  It reads no switch, and with no client registered it has nothing to send.
  While `OIDC_SECRET` is set in the wrong form it writes nothing and logs `[oidc-logout] skipped reason=oidc_secret_malformed` at warning level on every tick, and once after each admin revocation, soft delete, kind change, manual account merge, `nemar admin oidc` grant ending, ORCID unlink or relink and test-account sweep; an absent secret is silent.
- **Every cached `manifest.json` is rebuilt on its first request after deploy,** because the cache key moves to `v3` (see Fixed).
- **The session cookie is unchanged.**
  `__Host-nemar_session` is written only when the owner sets `HOST_PREFIXED_SESSION_COOKIE` to `"1"`, after both releases are out; the legacy `nemar_session` name keeps being read for at least 31 days after that.

### Added

- **NEMAR as an OpenID Connect provider (epic #2014, ADR 0119).**
  Authorization code flow with Proof Key for Code Exchange (PKCE), discovery and signing keys, authorization and consent pages, token, userinfo, revocation and introspection, refresh rotation, and back-channel logout that is queued and retried.
  A person is identified by a stable `sub` (`nmu_` and 32 hexadecimal digits), never an email address or an ORCID iD.
  `nemar admin oidc` registers and manages clients and keys, and ends an account's grants.
  Discovery, the key set and the owner routes answer 404 until `OIDC_SECRET` is set, and the secret must have the `nmsso-` form (#2074).
  Authorize, consent, token, userinfo, revocation and introspection also need `HOST_PREFIXED_SESSION_COOKIE` to be `"1"`, so the whole flow is dark or lit together.
  Admin revocation, an owner soft delete and a manual account merge end an account's grants and queue a back-channel logout to each client.
  Unlinking or relinking ORCID, and changing an account's kind away from person, end only the grants of clients that require a proven ORCID iD.
  No compute suspension exists yet, so none ends a grant.
  Signing out, revoking an API key and demoting a role deliberately leave grants alone, and every token use re-checks the account against the client's sign-in rule.
  Discovery and the key set are exempt from the rate limiter, and a read of them from maintenance mode.
  The token, revocation and introspection endpoints share a limit of 2,000 requests a minute per address (`oauth-ip`), and the authorization check and consent share a limit of 30 a minute per account.
  In read-only maintenance mode userinfo and introspection still answer and the token endpoint and revocation are refused, so a partner's sessions lapse within the access token's 15 minutes.
  The protocol is documented at docs.nemar.org under Sign in with NEMAR; the operator runbook is in the gated administrator section.
- **The compute gateway's first-party half (epic #2005, ADR 0118).**
  An allocation ledger and owner policy in service units (SU), job records with two private storage buckets, a client for the job scheduler, tested against a stand-in, the job lifecycle with webhooks, settlement and results, revocation that freezes a person's pools, and NEMAR's own processing pipelines dispatched by an administrator.
  `nemar admin compute` covers the policy, pools, status, jobs (including legal holds and the ACCESS reports), the observer token and `pipeline run|status`.
  Nothing runs until the owner sets `COMPUTE_ENABLED` and `COMPUTE_PIPELINES_DISPATCH_ENABLED`, which are absent from the production configuration and pinned absent by a test; every compute cron is production-only.
  The tenant sweep waits for `COMPUTE_ENABLED`, and the pipeline dispatcher waits for both switches.
  Five run without a switch: job advance, cancellation retry, the ACCESS gateway-attribute reporter, retention and the OpenID Connect logout retry.
  Job advance checks `COMPUTE_ENABLED` at one step only, just before it would create a job at the scheduler, so a live job is always read back and a job that has not been submitted waits.
  The four compute ones act only on jobs and pools that exist, so they have nothing to do until the first job, and turning compute off never strands a live job.
  NEMAR's own pipelines obey their caps on every path, fixed before this release (#2122, from issue #2121): the live cap per pool is checked inside the statement that takes each pipeline job's hold, and an administrator's `pipeline run --eligible` also stops at what is left of the daily cap and dispatches at most 10 per invocation, reporting the room it had.
  One named dataset is refused when its pool is full and counts toward the daily cap without being refused by it.
  The daily dispatcher's counts and words are unchanged unless it races an administrator's run.
  When the daily cap ended a `pipeline run --eligible`, the run reports the new word `daily_cap_reached` as its `stopped_by`; the word is declared with status 409, and no path returns it as an error status.
  In read-only maintenance mode the launcher's three job callbacks stay open, so a job already running can still deliver its results; `full` refuses them.
- **A development target for the OpenID Connect conformance workflow (#2075).**
  The suite can run against the deployed development system; the default is unchanged.

### Changed

- **`--debug` redacts `client_secret`.**
  The client secret that `nemar admin oidc clients add` and `rotate-secret` print once is written as `[REDACTED]` in a `--debug` log, like an API key.
- **The Worker's request log writes the token of a Tapis webhook address as `[redacted]`.**
  Its lines are otherwise unchanged: method, path with its query string, status and time, at the same volume.
- **CI: the test workflow checks out `nemarOrg/nemar-process` at its epic branch, and the OpenID Connect conformance workflow is new on `main`.**
  The checkout (`feature/issue-1-epic-process`) supplies the observation schema, its fixtures and the queue-memory template to the drift tests, with `NEMAR_REQUIRE_PROCESS_OBSERVATION_DRIFT` and `NEMAR_REQUIRE_PROCESS_QUEUES` set to `1`, so the tests fail, not skip, if that branch or its files are gone.
  Move the checkout to that repository's `main` when its epic merges; until then, deleting the branch breaks CI on `main`.
  `oidc-conformance.yml` runs by manual dispatch only.

### Fixed

- **A file whose name has no dot no longer gets that name appended to its checksum in `manifest.json` (#2118).**
  Some keys in the published datasets were written upstream (OpenNeuro tooling), not by git-annex, with the tail of a dotless file name straight after the digest: `COR-001` has the key `SHA256E-s65536--<64 hex>COR-001`, where git-annex itself would write the bare digest.
  The central manifest generator wrote the stored manifest from those keys and had the same parse; this change makes the Worker's own reader and builder correct, and the generator now cuts the digest the same way (nemarDatasets/.github #152).
  The parse took every hex character after `--` as the digest, and the leading `C` of `COR-001` and the `01` of `01_brain_surface` came along: 260 entries in the manifest of `on003104` at `v1.0.0` carried 65 or 66 characters instead of 64.
  The compute launcher verifies manifest checksums and would refuse those files.
  The digest is now cut to the backend's length, for every git-annex hash backend whose key the parser identifies (SHA256, SHA512, MD5, SHA1, the SHA3, SKEIN and BLAKE2 families, with or without the `E` suffix), and the backend name now accepts `_` and a size-less key, so `SHA3_512E` keys are no longer read as `sha256`.
  A key of any other backend (`URL`, `WORM`, one the parser does not know) is read as before.
  The served `manifest.json` re-derives the value from the stored key when a stored value has the wrong shape for its algorithm, so manifests already published are served correctly with no regeneration.
  The cached `manifest.json` documents are keyed anew (`v3`), because the old ones are only revalidated against the source manifest's ETag and would otherwise keep serving the old digest for up to seven days.
  Valid entries and `git` entries are served as before.
  A value that cannot be repaired is served as stored.
  Each build of a `manifest.json` that repaired a value or met one it could not repair logs one error-level line, `[data] MANIFEST CHECKSUM: dataset=<id> version=<version> repaired=<n> malformed=<n>`, with the first unrepairable path when there is one.
  `bun scripts/audit-manifest-checksums.ts` reads every public manifest from the data host, with GET requests only and no credential, and lists each version whose checksums have the wrong shape for their algorithm.
  It lists the manifests too large for `manifest.json` (413) without failing on them, and exits 1 when it finds a wrong-shaped checksum or cannot read a version.
  The in-Worker manifest builder never refuses a manifest over a digest: it carries the value as found and logs once per build (dataset, version, path and backend, no checksum value) when an identified backend has a digest of the wrong length.

### Deploy coupling

- **Release the website first (0.2.37), and let its deploy finish.**
  Its `staging` carries the reader for the `__Host-` session cookie and for the ORCID pending cookie under either name (website #499), the authorization page, the Settings "Connect your ORCID" form POST and the proxy's refusal of `/auth/oidc/*` (#501), and the cross-site form exemption for the authorization request (#503).
  If this API reaches production first, every brand-new ORCID sign-up fails at the email step, because the released website looks only for `nemar_orcid_pending`.
  "Connect your ORCID" in Settings then starts a sign-up instead of a link, because the released website sends it as a link this API no longer honors.
  The released API accepts everything the new website sends, so the website can go first with no gap.
- **Before merging, check that the two compute buckets exist, and put `OIDC_SECRET` in the `nmsso-` form.**
  The deploy applies the migrations before it deploys the Worker, so a missing bucket fails the Worker deploy after the schema has changed, and 0.10.32 keeps serving.
  A valid `OIDC_SECRET` lights discovery, the key set and the owner routes at deploy; the key set is empty until `nemar admin oidc keys rotate`.
- **Merging the release pull request deploys it twice,** the merge commit under its `-devN` version and then the tagged `0.10.33`; the first deploy applies the twelve migrations.
- **Then check ORCID sign-in end to end, turn `HOST_PREFIXED_SESSION_COOKIE` on, and check sign-in again.**
  The flag is a Worker secret, or a `[vars]` entry added by a reviewed change that edits `backend/test/session-cookie-name.test.ts`; a dashboard variable is dropped by the next deploy.
  Turning the cookie flag on before the website reads the new name logs everyone out of the website.
  Before turning it on, count the active accounts that have no verified ORCID iD (a read-only query on `users`, `orcid_verified = 0`).
  With the flag on, a session read under the legacy `nemar_session` name is no longer slid and cannot start an ORCID link, and email-code sign-in is closed, so such an account can connect an iD only with `nemar auth profile orcid link` or through an owner's edit; ask those people to connect while the flag is off, or tell them how.
- **Rolling back.**
  The migrations add tables and indexes, one column on an existing table (`users.oidc_subject`, filled for every user), triggers (0130 replaces two) and four empty pools, and the 0.10.32 Worker reads none of them, so a rollback to 0.10.32 is safe while the cookie flag is off; ORCID sign-ins in flight fail once, as at deploy.
  Once the flag is on, a rollback below 0.10.33 signs out everyone who signed in since, because 0.10.32 does not read `__Host-nemar_session`.
- **Run `bun run migrations:d1-check` before the release pull request.**
  The twelve migrations replay on real D1; one of them (0130) replaces two append-only triggers, one on the pools and one on the ledger.

### Owner steps after release

None of these is done by the release.

1. `curl -s https://api.nemar.org/health | jq -r .version` prints `0.10.33`.
2. `nemar admin compute status --json | jq '.switches, .storage'` shows `compute_enabled` and `pipelines_dispatch_enabled` false and both bucket bindings true.
3. `curl -s -o /dev/null -w '%{http_code}\n' https://api.nemar.org/.well-known/openid-configuration` prints 200 with a valid `OIDC_SECRET` and 404 without, and the same with `-X POST https://api.nemar.org/oauth/token` prints 404 until the cookie flag is on.
4. `curl -s -H 'Authorization: Bearer nmo_at_x' https://api.nemar.org/users/me` answers 401 with `"code":"oidc_token_not_accepted"`, and `nemar auth whoami` still answers with a CLI key.
5. Sign in with ORCID at https://nemar.org/login, and connect ORCID from Settings with an account that has none, if one is at hand.
6. `bun scripts/audit-manifest-checksums.ts` reports no wrong-shaped checksum and lists the manifests that answer 413.

### Known limits

- The pipelines' daily cap is read before a run and not checked in the hold's statement, so two runs at the same moment can together pass it; an atomic daily guard is planned beside the tenant ceiling (#2126, phase P2, from issue #2121).
- The `manifest.json` reader repairs a wrong stored digest at read time, and the central generator now writes the right digest for new manifests.
  The one stored manifest known to carry wrong digests (`on003104` at `v1.0.0`) has been regenerated, and the per-file `ETag` of those files changed once.
  If the audit finds another stored manifest written before the generator fix, it is served repaired and stays wrong in storage until it is regenerated.
- Migration numbers 0125 to 0129 are unused and 0130 is applied; a later migration must be numbered above 0130, or production applies it in a different order from a fresh replay.
- The authorization flow has run in tests and, without a sign-in, against the development system (34 of the 35 modules of the conformance suite's Basic plan); its first production use is the check.

## 0.10.32 - 2026-11-09

A re-pull merged with GitHub's merge button using the merge method, which makes a two-parent commit, can now be accepted.
It changes the Worker's acceptance route and the CLI; it carries no migration, sets no Worker variable or secret, and leaves the re-pull switches and caps as they were.

### Fixed

- **`--accept-merge-trailers` takes a plain merge commit of the re-pull's own pull request (#2108).**
  The first use of the acceptance, on on000117 (re-pull #5), met a merge made with the merge method: two parents, the record's base and the pull request's head.
  The CLI and the Worker both refused it as `merge-not-squash`, so the record stayed at `merged` and the dataset failed the fresh-clone privacy proof with no way to finish.
  Both now accept one parent, or two with the merged head second, through one predicate, `classifyMergeParents`.
  Every other check is unchanged: the pull request, the base, the head, the tree outside `.nemar/**` and `.github/**`, the effect on the privacy ledger, and the administrator-only rule.
  Three or more parents stay `merge-not-squash`, and two parents whose second is not the merged head are the new `merge-second-parent-foreign`.
  The acceptance line keeps the verification word `squash-merge-verified` for both shapes, because a ledger validator already deployed accepts that word and no other.
  ADR 0111 has an amendment section for it.

## 0.10.31 - 2026-11-08

CI and release tooling only, brought from `dev` so that `main` stops needing an administrator override and stops being slower than `dev`.
It carries no migration, no change to the Worker or the CLI, sets no variable or secret, and leaves the re-pull switches as they were.

### Changed

- **`main` has `dev`'s CI workflows (#2106 and the work before it on `dev`).**
  `integration-dev` runs as six shards balanced by `test/integration-timings.json` (the unsharded job took 26 minutes), and the production deploy gate runs the same six `unit-pure` shards as the pull request check plus a static leg for typecheck, lint and the process tier, so a test that depends on file order fails the pull request and not the release (what stopped 0.10.28's deploy).
  The `process-tier` job and its lister, `scripts/ci/process-files.sh`, now exist on `main`, so every required check of branch protection runs on a pull request to `main`; until now `process-tier` did not, and each of 0.10.28 to 0.10.30 had to be merged with an override.
  The two composite actions `install-git-annex` and `german-locale` and the classifier scripts come with them.
  `oidc-conformance.yml` and its scripts stay on `dev` with the sign-in epic.
- **`sync-dev` resolves a hotfix's version conflict (#2106).**
  A hotfix released from `main` conflicts with `dev` on `package.json` and `backend/package.json`.
  `scripts/ci/sync-dev-merge.sh` now resolves a conflict whose every conflicting hunk is a `"version"` line to `main`'s side with a three-way merge, which keeps what `dev` changed elsewhere in those files, and aborts for a person on anything else.

## 0.10.30 - 2026-11-08

The first two production re-pulls met a second fault in the release step, one the stand-ins' tags hid.
It carries no migration, sets no Worker variable or secret, and leaves the re-pull switches and caps off.

### Fixed

- **Release sends the commit an annotated tag names, not the tag object (#2101).**
  After 0.10.28 the Worker could read the tag, and `nemar admin repull resume` was then refused as `tag-mismatch`: `git ls-remote origin refs/tags/v2.0.0` lists only the annotated tag's own object, and shows the peeled commit line only when `refs/tags/v2.0.0^{}` is also asked for by name.
  The release read and the upstream-tag check in the executor now ask for both.
  The test world's tags are annotated now, as the dataset workflow's are, so the suites read the peeled line.
  An automatic re-pull runs the published CLI, so this release is the one that has to ship before the switches go on.

## 0.10.29 - 2026-11-08

0.10.28's production deploy stopped at its test gate, so this release carries the same fix with the gate made passable.
It carries no migration, sets no Worker variable or secret, and leaves the re-pull switches and caps off.

### Fixed

- **The re-pull help test no longer depends on test file order (#2104).**
  `src/lib/help.ts` replaces every "after" help text with a one-line hint once it is loaded, so the deploy gate, which runs the pure tier in one process and loads that module first, failed four cases of `test/repull-command-text.unit.test.ts` that the sharded pull request run passed.
  The test now reads each help through the real entry point in its own process with `--help-all`.
  There is no change to the CLI or the Worker beyond a comment on the tag read; 0.10.28's fix (the tag is read by its full ref) is what this release deploys.

## 0.10.28 - 2026-11-08

A one-fix release, cut from `main` and not from `dev`, so that the first two production re-pulls can be released.
It carries no migration, sets no Worker variable or secret, and leaves the re-pull switches and caps as they were (off and at their defaults).
It also carries the sign-in consent copy strings that the website's `staging` branch already holds (below), because the release check compares the two repositories' copy tables and fails a pull request to `main` until they agree (ADR 0046).

### Fixed

- **A merged re-pull can be released: the tag is read by its full ref (#2101, #2102).**
  The release step read the tag's commit at `commits/tags/<tag>`, and GitHub answers 422 to that spelling, so `nemar admin repull resume` refused every merged re-pull with `tag-missing` although the tag existed and pointed at the merge commit.
  It happened to on003645 and on004362, whose records stopped at `merged`.
  The read is now `commits/refs/tags/<tag>`.
  Both re-pull GitHub stand-ins had accepted the short form, which is why the suites passed; they now refuse it as GitHub does, and a direct test on each pins that.
  Until this release an automatic re-pull would have merged, minted a version DOI, and then failed to release.

### Changed

- **The account copy table mirrors the website's sign-in copy (ADR 0119, from the sign-in epic #2014).**
  `shared/contract/account-copy.ts` gains the `oidc.consent.*`, `oidc.rule.*` and `oidc.error.*` strings and the `{client}` and `{redirect_host}` placeholders, taken unchanged from `dev`.
  Nothing on `main` reads them yet, so no behavior changes; the sign-in feature itself ships with the release that carries the epic.

## 0.10.27 - 2026-10-29

The production canary and the first production re-pulls found three faults that this release fixes, and the release carries the phrase-search rework with them.
A re-pull's S3 copy no longer fails on the upstream bucket's tag denial; a re-pull merged outside NEMAR's tools can be accepted on evidence instead of stranding the record; and a re-pull's own pull request is no longer failed by the automated review of contributor changes.
Search stops answering a phrase with most of the catalog (ADR 0116).
The release has one migration, 0113, which creates one table and changes nothing that exists.
It sets no Worker variable or secret, and the four re-pull switches and caps stay absent from the wrangler configuration.

### Changed

- **A re-pull's single-object S3 copy sends `--tagging-directive REPLACE` (#1991, #1992).**
  Upstream's bucket denies reading the tags of its newer, tagged objects (ADR 0063), and a plain cross-bucket `copy-object` reads them, so the canary's first run failed at the copy step with an access denial, and a re-pull of such an object would have failed there.
  The write guard now refuses a `copy-object` that does not carry exactly `REPLACE`, and the production canary and the S3 stand-in follow the real buckets.
  The multipart path carries no tags and is unchanged.
- **A re-pull merged outside NEMAR's tools can be accepted on evidence (#1996, #1997; ADR 0111, amendment of 2026-10-29).**
  The merge gate writes a re-pull's squash message so that its last paragraph holds the commit's trailers, because the privacy ledger's fresh-clone proof reads the merge as the re-pull's own commit only then.
  A merge made with GitHub's button has no trailers, the release refuses it as `merge-trailers`, and the record used to stay at `merged` for good.
  `nemar admin repull resume <dataset> --accept-merge-trailers "<reason>"` (10 to 500 characters, recorded for the administrator who gives it) now verifies, from GitHub, that the merge is the squash merge of the record's own pull request, that its tree is the record's commit outside `.nemar/` and `.github/`, and that its parent is the record's base or a descendant that enrichment moved.
  The Worker repeats every check with its own credential at the new route `POST /admin/repulls/:id/merge-trailers/accept`, records the acceptance in `upstream_repull_merge_acceptances` (migration 0113), and, when the merge appended a `repull-scrubbed` line beside other files, appends one `repull-merge-accepted` line to `.nemar/corrections.jsonl` on `main`.
  The line holds the full merge commit id, the plan digest, the version, the scanner and a fixed verification word, and never the reason.
  The fresh-clone proof vouches for exactly that commit when it is a first-parent commit of a tip and not carried only by a tag.
  Only the administrator who opened the re-pull can accept its merge (`accept-not-yours`), and a re-pull the automatic path opened is never accepted (`accept-automatic`); the release's `merge-trailers` refusal now says so instead of advising the flag, and a Worker that has no acceptance route is named as such.
  A lost, timed-out or rate-limited answer exits 3 (run it again); a refusal exits 1.
  The runbook gains the check an administrator runs before any history rewrite.
- **A re-pull's own pull request is waived from the automated review (#1998, #2000; ADR 0117).**
  The review judges a change by contributor-protection rules, and a re-pull's pull request is upstream's delta built by the platform, so it failed, GitHub read the pull request as `unstable`, and `nemar admin repull resume` waited for `clean` while `merge --force` answered `not-ready`.
  One pure rule decides the waiver from NEMAR's own record: an open record of the same dataset names the pull request as its N.0.0 or N.0.1, in the dataset's own repository, from the record's branch into `main`, at the record's head, with the record at `pr_open`, `gates_clear`, `patch_synthesized` or `patch_gates_clear`.
  The Worker posts one `skipped` check run titled "Waived: upstream re-pull" and writes a `pr_review_waived` audit row; it creates no review row, dispatches no workflow and calls no model.
  The waiver is decided before the administrator exemption, a block or a restart.
  The queue shows a derived verdict `waived`, offers it for merge and leaves it out of `start --all`; `approvalGate` returns `confirm`, so no `--force` is needed.
  The Worker's own review of the App's re-pull pull request is retired.
  An existing failed check is updated in place, and a new run is posted when GitHub refuses the update; on the automatic path the tick republishes a waiver GitHub holds back for an N.0.0 pull request, and the 30-minute sweep retries stored review rows and gives up on one after five tries, about two and a half hours.
  A waiver with no stored row that fails to publish is retried by neither; an administrator's `nemar admin pr-reviews start` or a webhook redelivery publishes it.
  Findings the review would have raised are listed as recommended issues, none filed automatically.
- **Phrase search is judged for relevance (#1999; ADR 0116, proposed).**
  A phrase of two or more content words draws at most 30 candidates from each of the lexical, semantic and name/authors/tasks legs, and `@cf/baai/bge-reranker-base` on Workers AI scores the pool; a dataset is kept when the cross-encoder endorses it, or both retrieval legs found it and the cross-encoder does not strongly reject it, or every informative query word is literally in its name, authors or tasks.
  Words found in more than 25% of public datasets no longer decide a lexical match, bm25 weights name and description above the README, and the vector and the cross-encoder read one text (name, abstract, keywords, modalities, tasks).
  A query word that matches no public dataset is replaced by a catalog word one typo away and the response says so (`corrected_query`); a modality named in the query is listed first by whole token (`modality_boost`); filters are applied after relevance.
  Any model failure, or more than four seconds, serves the fused list as before.

### Production behavior changes

- **Search answers fewer, more relevant datasets for a phrase, and `GET /datasets/search` gains fields.**
  `reranked: true` marks a cut list; `count` of a phrase is then the number judged relevant and `min_score` is not applied to it.
  `corrected_query` and `modality_boost` appear when they apply, and the CLI prints "Showing results for ..." and a modality line.
  The website calls the same endpoint, so its "N results" shows a smaller number.
  One word is not cut.
- **A re-pull pull request no longer gets the automated review.**
  An existing `NEMAR PR Review` failure on a re-pull's pull request clears with `nemar admin pr-reviews start <dataset> <pr>`, which updates the check in place or posts a new run; the automatic path's tick does the same on its own.
- **`nemar admin repull resume` names the review check when it waits on a pull request that is not `clean`, and says which other check does not pass.**
- **The privacy-correction runbook gains item 8 under "Before each dataset".**
  It checks that the ledger names no merge a re-pull accepted before any history rewrite, because the rewrite gives that merge a new id and the proof would then fail closed.

### Deploy coupling

- The migration is applied by the release's deploy. 0113 is one new table, `upstream_repull_merge_acceptances`, keyed by its primary key; `deleteDatasetCascade` deletes its rows explicitly.
- The flag `--accept-merge-trailers` works only against a Worker that has the new route, so install the CLI after the Worker deploys.
- Search needs no deploy step of its own beyond the vector rebuild below, and the Workers AI binding (`[ai]`) is already in the production configuration.

### Owner steps after release

None of these is done by the release.

1. Rebuild the search vectors: `POST /admin/vectorize/reindex-all` with the body `{"after": "<last_id of the previous answer>"}` (200 datasets per call; `limit` goes to 500) until `has_more` is false, and read `failed` in each answer.
   Without `after` every call re-reads the first page.
   Whether 500 per call stays inside the Worker's subrequest limit is not established, so use the default if a call reports failures.
   Until it finishes the semantic leg searches README-based vectors, which work with lower recall.
2. In the first deploy's Worker logs, find `[search] rerank raw scores: ... read as logits` and a sane `rerank_ms`.
   Workers AI latency and the score scale were never measured live.
3. For a re-pull that is waiting on the review check, run `nemar admin pr-reviews start <dataset> <pr>`, then `nemar admin repull resume <dataset>`, then `nemar admin repull merge <dataset>` (the merge mints a version DOI and needs the administrator's go).
4. For a re-pull merged outside NEMAR's tools, run `nemar admin repull resume <dataset> --accept-merge-trailers "<reason>"` once the tag exists on `main`, then confirm the release locked the copied objects and the version DOI resolves.
5. Run the fleet backfill, `nemar admin upstream-backfill`, as a dry run and then with `--execute`, after the first re-pulls finish.

### Known limits

- Not verified against GitHub yet: that a `skipped` check leaves a pull request `clean`, and that `mergeable_state` reads the newest run of a check name.
  The first waiver in production shows both; if GitHub keeps the old failure, the pull request stays `unstable` and the record waits.
- A stamped `skipped` check stays if the record later ends with the pull request still open; closing the pull request is the remedy.
- The accept path's ledger write is leased on the ledger blob, not on `main`'s head, so a concurrent push to `main` can make the write retry.
  The Worker re-reads `main` before every write.
- The accept path was tested against a GitHub stand-in only; its first production use is the check.
- The waiver cannot tell a human-written `.nemar/` file from an enrichment file on a re-pull's branch, because commit identities are forgeable and the push sender is not recorded.
  The identifier screen, the BIDS check, the administrator's confirmation and push access to the branch are the mitigations; whether to add a filename allowlist is the owner's decision.
- An administrator-origin record whose waiver was abandoned after five tries, or never had a stored row, needs `nemar admin pr-reviews start` by hand.
- A re-pull the automatic path opened and that is merged with GitHub's button stays at `merged`, and no command moves it on: the Worker's own merge carries the trailers, so only the button can cause it, and the acceptance is refused for it (`accept-automatic`).
  Only the administrator who opened a re-pull can accept its merge (`accept-not-yours`).
- A plan made before its record exists changes digest once the record is created, because creating it writes the version row's lineage and the plan's `from_tag_basis` then reads `version-row`; a `resume` with the original plan stops as `plan-stale`, and the way on is `abandon`, a fresh `plan`, then `execute` (#1994, open).
- The phrase search's calibration truth sets read the same fields the cross-encoder reads, so its benchmark favors the cross-encoder; the held-out gap is the part that does not.

## 0.10.26 - 2026-10-28

An OpenNeuro mirror can be moved to a newer upstream snapshot as its next major version, through a reviewed pull request that an administrator drives by hand or, once the owner turns it on, the automatic path drives (epic #1046; Architecture Decision Record (ADR) 0111).
The release has four migrations, 0104, 0105, 0106 and 0112, each of which adds a column, a table or an index and drops nothing.
It sets no Worker variable or secret: the four re-pull switches and caps are absent from the wrangler configuration, so the automatic path is off unless a Worker secret of the same name turns it on (`GET /admin/repulls/switches` reports what the Worker reads).

### Changed

- **Phase 2 (#1908): every version records the upstream snapshot it mirrors.**
  `dataset_versions` gains `source_version` (the OpenNeuro tag) and `source_version_basis` (`doi`, `lineage` or `unknown`; both NULL means never examined).
  Each version insert of an `on` dataset reads the tagged `dataset_description.json` once through the raw content delivery network (CDN), under a time bound, and records the snapshot; a failed read leaves the row unexamined and never fails the insert.
  One parser, `sourceSnapshotOf`, reads the dataset's own `SourceDatasets` entry; signals that disagree give `unknown`, and a tag is never guessed.
  `nemar admin upstream-backfill` records it for versions published before the columns (a dry run unless `--execute`); it writes `unknown` for a missing file only after a control read proves the 404 is about the tag and not the credential.
- **Phase 3 (#1909): an import is pinned to an upstream snapshot tag, never the mirror's default HEAD (ADR 0111 decision 10).**
  The auto-import dispatches the tag discovery found (`client_payload.openneuro_tag`, also in its `auto_import_dispatch` audit row), `nemar admin import-openneuro --tag <tag>` names one for a single dataset, and with neither, prepare asks OpenNeuro's GraphQL for `latestSnapshot.tag` when it runs, which is what a retry gets: the retry engine dispatches no tag.
  The clone's branch is reset to `refs/tags/<tag>` before anything else happens.
  When an explicit tag is not OpenNeuro's latest, prepare warns: the import's copy still takes the object currently at each upstream path (a re-pull's copy pins the object version).
  A tag not yet on the GitHub mirror, or a latest tag OpenNeuro cannot name, refuses with `[openneuro-mirror-lag]` before the dataset record is created.
  The classifier calls it `mirror_lag`; recovery quarantines it as `mirror_lag` rather than `not_found_dataset`, sends no mail and files no issue; the retry engine retries it and, once its 14-day window has passed, parks it as `mirror_lag` and files its one admin issue.
  A re-import of a released mirror whose upstream moved refuses with `[openneuro-upstream-moved]` before any reset, Simple Storage Service (S3) setup or push (#993); moving a released mirror is a re-pull's job.
  The tag `origin/main` records is read from its `SourceDatasets` entries naming the dataset's own `ds` (their `Version`, Digital Object Identifier (DOI) or uniform resource locator (URL), never NEMAR's top-level `Version`).
  The refusal names `nemar admin repull plan <id>` and the repair that passes the guard, `nemar admin import-openneuro <ds> --tag <recorded tag>`.
  An unreleased import is moved to the new tag instead, as a fast-forward of `origin/main` (`git reset --soft`), which drops `.github/` until finalize deploys it again; it is refused instead when origin's privacy ledger holds a recorded correction (ADR 0085), or an import scrub that changed git, whose originals origin's history still holds (ADR 0089).
  An unrecorded tag, or the same one, takes the same-version hard reset as before, and an unreadable or missing record is printed as a warning, because the guard cannot fire then.
  An origin whose `main` cannot be fetched now stops prepare instead of reading as a first import.
  The #1320 preflight compares the bucket's `annex-uuid` with the `nemar-s3` uuids the git-annex branch records, before the remote is configured, and refuses a disagreement with `[nemar-annex-uuid-conflict]`, both uuids and the recovery that fits.
  When the comparison is incomplete (Step 4b failed, git cannot read the branch, the bucket cannot be asked, or origin's git-annex branch records no `nemar-s3`), it warns and configures the remote as before.
  Recovery has no rule for `upstream_moved` or `annex_uuid_conflict`, so a failure usually quarantines the row by the dataset's state first; the retry engine's park, in both wordings of the annex conflict, is the backstop for a `failed` or `incomplete` row that carries one, and an operator restarts a parked annex conflict by hand after fixing the bucket marker.
  A refusal in a run that persists staging (the workflow's `--phase prepare`) clears the dataset's `staging/` prefix before it exits; the copy and finalize jobs still run under `if: !cancelled()`, and fail at once on the missing manifest instead of acting on one an earlier attempt left.
  A refusal also removes a work directory the run created, never one named with `--dir`.
  A first import, and a retargeted one, records the snapshot it mirrors as a `SourceDatasets` entry `{DOI: doi:10.18112/openneuro.<ds>.v<tag>, URL, Version: <tag>}`, all from the tag and kept in git; it is not written after a same-version hard reset, or when an entry already records a tag for the dataset, and an untagged entry naming the dataset alone is completed in place instead of joined by a second.
  The tag is read with Phase 2's parser, `sourceSnapshotOf`, by the guard and by the record alike, and a record that parser would not read as the tag (an entry for the dataset carrying another tag or naming another dataset too, or a tag such as `2.1.0-rc1` that is not numeric) is not written; prepare warns instead.
  DataCite gets one `IsDerivedFrom` for it, the DOI: the OpenNeuro page of the same dataset is not a second relation.
  Publication no longer adds upstream's `DatasetDOI` as a second source when it is the same DOI spelled another way, or another version of a dataset an entry already names (the parser's `isOwnSourceEntry`), so the recorded tag never disagrees with itself.
- **Phase 4 (#1910): which mirrors are behind upstream.**
  `GET /admin/upstream-status` (read-only, admin-only) puts each managed mirror in one of eleven states (`current`, `stale_ready`, `mirror_lag`, `stale_unverified`, `anomaly`, `unknown`, `not_examined`, `unpublished`, `in_progress`, `parked`, `unchecked`); upstream's creation order decides which tag is newer, not the number, and `unknown` is never current and never stale.
  `nemar admin upstream-status` walks it and exits 0 when nothing was unseen (stale is a finding, not a failure), 2 when the pass could not see, 1 when a request failed; `--measure` totals what a re-pull of each stale mirror would carry and estimates the DOI volume, and unknown is never counted as zero.
  The Monday import report gains `## Upstream freshness`, counts only, with no dataset named.
- **Phase 5 (#1911): `nemar admin repull plan <id>` plans a re-pull and writes nothing to the mirror, S3, D1 or the NEMAR Application Programming Interface (API).**
  It writes a plan file (mode 0600, under `$NEMAR_CONFIG_DIR/repull/<id>/`) identified by a digest, and prints counts and that file's location, never a path, key or content of the dataset.
  Exit 0 means executable, 3 that a plan was made and is not executable, 1 that nothing was planned.
  The one exception to "writes nothing" is the central workflow's unattended run, `plan --automatic-dispatch` (Phase 7): it reports its dispatch to the Worker, which stores `started` and then `refused` or `failed` if the run ends so.
  NEMAR's standard edits are recognized and re-applied as functions, never merged as text, and an unexplained path is a conflict or a correction.
- **Phase 6 (#1912): an administrator takes a re-pull from its plan to a released version.**
  A re-pull's state is a row of `upstream_repulls` (migration 0105; 17 states, one row per attempt, one open row per dataset), never `import_jobs`; outside production only `xx` datasets are re-pulled, and an anonymous dataset is refused with no override.
  `nemar admin repull execute <plan-file>` prepares the delta (scrubbed on its own paths, before anything is copied), copies the objects it needs at their pinned S3 `versionId`, registers them, pushes `release/vN.0.0` and opens the pull request; it never merges.
  `status` and `resume` take it on through the identifier screen, the gates, the release and the lock; the screen is bound to the row and the pull request's head (`upstream_repull_screens`, migration 0106) and its callback sends no mail.
  `merge` goes through one gate, which `nemar admin pr-reviews` shares for a re-pull's pull request: it reads the record, the review, the screen and GitHub's `clean`, ends the squash message with the two trailers, and claims one unit of `REPULL_DAILY_MERGE_CAP` before it merges, because every merge mints one version DOI.
  N.0.1 replays NEMAR's corrections after N.0.0 is merged and tagged (`--take-ours`, `--keep-upstream` for conflicts), `abandon` ends an open re-pull, `execute --supersede` replaces one for a newer tag, and `nemar admin exemplar create <xx> --source <on> --mirror <ds>` makes a staging rehearsal fixture.
  `bun run scripts/repull-canary.ts` checks the copy's S3 calls against the real buckets (a dry run unless `--execute`); it is a script in a checkout, not a subcommand, since the epic cleanup (#1976) moved it out of the shipped command-line interface (CLI).
- **Phase 7 (#1913): the automatic path, built and off.**
  `AUTO_REPULL_ENABLED` and `AUTO_REPULL_MERGE_ENABLED` are on only as the exact string `"1"`, and only in production; `REPULL_DAILY_OPEN_CAP` (default 2) and `REPULL_DAILY_MERGE_CAP` (default 5) read 0 when set to anything but one or two digits no larger than 20.
  `GET /admin/repulls/switches` reports what the Worker reads.
  A daily scheduler, which runs in production at 03:00 Coordinated Universal Time (UTC), dispatches the central workflow `run-upstream-repull.yml` for `stale_ready` mirrors within the open cap, at most once per dataset in 30 days and not before the first two re-pulls were run by an administrator; a 30-minute tick holds, gates and resumes the pull requests it opened.
  The unattended run plans once and hands the plan file to `execute` with a digest-checked handoff (the epic cleanup, #1976), opens the pull request as the GitHub App, `nemar-bot[bot]`, and never merges; its public log carries only counts and fixed words.
  The Worker merges only a machine-clean re-pull pull request the automatic path opened (zero unexplained paths, a `clear` identifier screen, Brain Imaging Data Structure (BIDS) validation and `version-check` green, an ADR 0107 review of that head that passes, the head equal to the screened commit, GitHub `clean`, the merge cap not exhausted), approves nothing, and a finish run then takes the re-pull to `complete`.
  An administrator may merge a re-pull they opened over a failed BIDS validation (`nemar admin repull merge --bids-failure-reason`, only while GitHub says `unstable` and no other check or status of the head fails); `resume` records the gates of such a pull request, which GitHub never reports `clean` while the validation fails.
  The ADR 0107 review admits one bot's pull request, the App's automatic re-pull, and only when the Worker starts it.
  The Monday report gains `## Upstream re-pulls`, `GET /admin/repulls/dispatches` lists the dispatches, and `nemar admin repull auto` shows the switches, the scheduler, the open automatic re-pulls (filtered by origin since the epic cleanup, #1976) and the recent dispatches.
  The dispatch record is migration 0112, numbered after `dev` took 0111 (the epic cleanup, #1976).
- **Phase 8 (#1914): documentation, the website contract and the typed field.**
  The public pages `platform/doi-and-versioning`, `platform/data-api` and `cli/guides/versioning` describe mirror versions and the `mirror` flag, and three gated runbooks cover freshness, the manual re-pull and the automatic path (the links are in `AGENTS.md` and `.context/README.md`).
  ADR 0111 gains its final amendment, and `dataPlaneVersionListingSchema` in `shared/contract/data-plane.ts` types `mirror` as an optional boolean that may be `null`, so a listing whose `mirror` is any other value fails the CLI's read.
- **Carried from `dev` by the epic's two syncs (#1979, #1981).**
  The GitHub App is `nemar-bot`, renamed from `nemar-publish-bot` (#1975); #1979 follows the rename in the epic, and the checks compare the numeric id as well as the login.
  A dataset held on an authenticated data host can be read with the CLI's own git-annex special remote, `git-annex-remote-nemar`, and its credential helper, `nemar auth git-credential`, and the API key goes only to origins on the CLI's own list (#1978; ADR 0114 is still proposed, so this ships ahead of its acceptance).
  `nemar dataset clone` also asks each listed data host when a signed-in user's lookup answers 404 or 400, and `--host` names the one host to read from. ADR 0107, which other entries here rely on, is also proposed.

### Production behavior changes

- **Every version in the data plane's landing JavaScript Object Notation (JSON) and the page bundle's `landing.data.versions` carries `mirror`:** `true` for an N.0.0 of an `on` dataset whose upstream tag is recorded, `false` for every other dataset and version, `null` for an N.0.0 of an `on` dataset whose tag is unknown or not yet examined.
  The tag itself is not on the public wire.
  `GET /datasets/:id/versions` (owner, collaborators, administrators) also carries `source_version` and `source_version_basis`.
- **`nemar dataset release` and `nemar dataset update --bump major` refuse a major version of a mirror** (an `on` id, or a row recorded as an OpenNeuro import), exit 1 before anything is cloned, and point at `nemar admin repull plan`.
  The rule is the CLI's only; the dataset repositories' `version-check` workflow is unchanged (ADR 0020).
- **The Monday report asks for attention when the scheduler waits for gate G4.**
  With the open switch on and the scheduler's last tick concluded `waiting-for-manual-run` (the first two re-pulls are not both run by hand to `complete`), the headline and `nemar admin import-weekly` name it as a reason, because a switch turned on early would otherwise change nothing and say nothing.
  With the switch off the section stays quiet.
- **Production ignores `OPENNEURO_GRAPHQL_URL`, unless it is a loopback `http` URL.**
  The staleness reader behind the report, the scheduler and `GET /admin/upstream-status` posts to OpenNeuro's own endpoint in production and in an unknown environment, whatever the binding says, a Worker secret of the same name included.
  Development, staging and test honor the binding.
  A loopback `http` address (`127.0.0.1`, `localhost`, `[::1]`) is honored everywhere: the test suites that run the production-only scheduler against a local stand-in use it, and a deployed Worker cannot reach one.
  `https`, and every other protocol, on a loopback host is refused.
- **`nemar admin pr-reviews approve --merge` exits 3 while a claim to merge is held.**
  A lost answer, or a merge GitHub did not make, keeps the claim and exits with the waiting code, as `nemar admin repull merge` does, so the same run again or `nemar admin repull resume` settles it.
  A refusal with no claim held exits 1.
- **A re-pull refuses a malformed bucket, region, dataset id, tag, version or commit id where it reads one.**
  The bucket and datacenter `remote.log` names for `nemar-s3` must be an S3 bucket name and an AWS region: `nemar admin repull plan` refuses (exit 1), `execute` and the release refuse as `nemar-s3-invalid`, and neither the annex-uuid read nor the bucket listing builds a host from one.
  A plan's dataset ids, tags, versions and its three commit ids must have the shape execution builds a URL, a ref, a branch name or an argument of git from, or `execute` refuses as `plan-schema`.
  The words name the field and the shape, never the value.
- **The staleness report and `nemar admin upstream-backfill` read version rows spelled `vN.N.N`.**
  The report used to ignore them: a mirror whose rows carry the `v` read as unpublished, so it was never compared or dispatched, and a newer `v` row lost to an older bare one.
  Both spellings are now read together and by number, and the version comes back bare.
  `nemar admin upstream-backfill --execute` therefore writes more rows than before, the ones spelled `vN.N.N`, each recorded on its own spelling (a dry run, the default, writes nothing).
  There is no migration, and no recorded value is rewritten.
- Imports that used to clone HEAD now clone the latest tag. On OpenNeuro's mirrors HEAD and the latest tag normally name the same commit, so most imports are unchanged; a dataset whose mirror carries commits past its latest snapshot is imported at the snapshot.
- A re-import of a released mirror whose `origin/main` records a tag, and whose upstream published a newer one, used to keep the old tree while copying the new tag's data (#993); it now refuses and parks. An unrecorded tag still takes the hard reset.
- The Monday import report gains `## Upstream freshness` and `## Upstream re-pulls`, and `nemar admin import-weekly` prints both.
  Against a Worker that predates this release the command prints them as unknown and exits 1.
- The production daily tick runs the re-pull scheduler and the dispatch watchdog, and the 30-minute tick runs the advance tick.
  While the switches are absent they dispatch, advance and merge nothing; they only stamp their own rows.
- New tracking-issue labels `mirror-lag` and `upstream-moved` on `nemarDatasets/.github`; GitHub creates a label the first time an issue carries it.
- **The publication Object Lock step reads a 403 back before it counts an object as locked.**
  A 403 from the retention write used to count as already locked, with no read-back.
  Now the object's retention is read with `GetObjectRetention`, and the object counts as locked only under GOVERNANCE or COMPLIANCE retention at least 50 years out; any other answer fails the step.
  The production Worker's identity holds `s3:GetObjectRetention`, so an object that is already locked still passes.
- **Deleting a dataset also deletes its re-pull records.**
  `deleteDatasetCascade` removes the dataset's re-pull rows, their screens and their dispatches, so a dataset deleted and re-created under the same id is not blocked by a stale open re-pull, and its re-pull history goes with it.
  Those rows are also the ledger that the daily open and merge caps, the 30-day spacing and gate G4 are read from, so a delete gives back that UTC day's cap units and resets the spacing; deleting `on003645` or `on004362` returns the scheduler to `waiting-for-manual-run`.
- **`nemar admin upstream-status --measure` estimates the days to re-pull every stale mirror at the open cap the Worker reports.**
  When the Worker reports its cap as unreadable (a malformed `REPULL_DAILY_OPEN_CAP`), it opens no automatic re-pull, so any catch-up never finishes until the binding is fixed; a cap of 0 set on purpose gives the same answer.
  Either way `--json` gives `catch_up_days: null` for such a catch-up.
  Only when the Worker's reading cannot be used (the call fails, or the answer does not parse) does the estimate use the default cap of 2, and it says so, with a warning on stderr.

### Deploy coupling

- The migrations are applied by the release's deploy; 0112 also seeds the scheduler's one row.
- `run-upstream-repull.yml` is authored at `.github/dataset-workflows/run-upstream-repull.yml`, and its byte-identical copy is on `main` of `nemarDatasets/.github` (`nemarDatasets/.github#148`, merged first; #1980 here makes the `unit-pure` tier compare the two).
  It runs only on a `repository_dispatch` of the type `run-upstream-repull`, which only the automatic path sends, so merging it turned nothing on.
- The onboard workflow change (`openneuro_tag`) shipped in 0.10.24 (#1933), with its copy in `nemarDatasets/.github`.
  `nemar admin import-openneuro --tag` in dispatch mode sends `openneuro_tag`, which an older workflow answers with 422; it is inert with an older Worker, and with an older CLI the workflow passes `--tag` only when the installed CLI's help lists it.
- The documentation pull requests (`nemarOrg/docs#90` and `#92`) merged before this release; the pages they add describe what the release carries.
- The `mirror` field reads `null` for every `on` N.0.0 whose snapshot is not recorded until `nemar admin upstream-backfill --execute` has run, and the website shows no chip for a `null`; the backfill runs after the deploy and the website is promoted after the backfill.
- No order is required between the Worker and the npm release for imports: a CLI released before its Worker refuses a mirror lag that the older Worker quarantines as `not_found_dataset` with a mail and an issue, and the new Worker's retry query keys on the marker in `last_error`, which recovery keeps, so it picks those rows up once deployed.
- The jobs of one workflow run install the CLI independently; mixing versions inside a run is harmless, because only prepare changed.

### Owner steps after release

None of these is done by the release.
The runbooks are [freshness](https://docs.nemar.org/admin/operations/upstream-freshness/), [manual re-pull](https://docs.nemar.org/admin/operations/upstream-repull/) and [automatic re-pull](https://docs.nemar.org/admin/operations/upstream-repull-automatic/).

1. Run `nemar admin upstream-backfill` (the dry run), then `--execute`, then `nemar admin upstream-status` (freshness).
2. Promote the website after the backfill, by the website's own release procedure.
3. Run the canary, then make a dry-run plan for `on004362` and `on003645` and review the counts (manual re-pull).
4. Re-pull those two by hand, either first as upstream's snapshots allow, and read the new version DOI's record: which relation it carries is not known until then (ADR 0111, Amendment 2026-10-27).
5. In a reviewed change to `backend/wrangler-sccn.toml` that also edits `backend/test/repull-switches-flag.test.ts`, turn on opening only (`AUTO_REPULL_ENABLED = "1"`, `REPULL_DAILY_OPEN_CAP = "1"`), read the first run's public log, then turn on merging (`AUTO_REPULL_MERGE_ENABLED = "1"`, `REPULL_DAILY_MERGE_CAP = "1"`), then set the caps from `nemar admin upstream-status --measure` (automatic re-pull).

### Known limits

- The manual-major refusal is the CLI's only; a major merged outside the CLI is not stopped.
- A mirror's recorded tag that upstream later re-creates under the same name is not detected: the staleness report compares tags, and a plan to the mirrored tag is refused as `nothing-to-pull` before any tree of upstream is compared.
  A target tag re-created after a plan has read it is caught: `execute` refuses with `upstream-tag-moved` before the copy, the registration and the pull request, and the record has to be ended with `abandon` and the dataset planned again.
- Most mirror repositories have no branch protection or ruleset (16 of 21 sampled on 2026-10-24), so GitHub's `clean` proves no check ran on them; the Worker reads the two checks itself.
- The merge cap binds NEMAR's tools, not the GitHub merge button.
- The Worker's merge has no staging rehearsal, because outside production only `xx` datasets are re-pulled and the Worker never merges one.
  Only the first production merge, under a cap of 1, shows whether the App's token reads `mergeable_state` as an administrator does and whether the dataset workflows tag the App's squash.
- ADR 0107's review may never pass a re-pull diff; until one passes, an administrator merges each re-pull.
- A re-pull with corrections mints two version DOIs, N.0.0 and N.0.1.
- The ADR 0111 amendment of 2026-10-27 lists, under "Not yet verified", what only the canary, the first two re-pulls, the first unattended run, the first Worker merge and the release with its first weeks can show.

## 0.10.25 - 2026-10-26

Production sends its mail through the Cloudflare Email Service, and inbound support mail is screened before it reaches anyone (epic #1893).
This release has one migration, 0111: two `ADD COLUMN`s with safe defaults (`mail_tickets.filtered`, `mail_queues.notify`), a new `mail_blocklist` table, an index on `mail_messages (from_addr, created_at)`, and a rebuild of the leaf table `mail_ticket_events` to allow the `unfiltered` event kind, in the same shape as 0107's rebuild.
It sets no new Worker secret.
The production Worker configuration sets `EMAIL_PROVIDER` to `cloudflare`, `EMAIL_FALLBACK` to `resend` and `MAIL_SENDER_HOURLY_CAP` to `20`.

### Changed

- **Production mail goes out through the Cloudflare binding (ADR 0110, #1966).**
  Sign-in codes, account mail and ticket replies are sent from `noreply@` and `support@nemar.org` by Cloudflare.
  A refusal for a quota or account-level reason is retried once through Resend; any other refusal is final, so a sign-in code is never sent twice.

### Added

- **Inbound mail is screened (ADR 0113, #1968).**
  A blocked sender, by address or by domain, is refused at delivery and never stored; a domain block is refused for our own domains, public suffixes and large shared mail providers, and a failed blocklist lookup accepts the mail.
  Bulk mail, mailing lists, automatic replies and bounces are filed as filtered tickets: stored and listed on request, never assigned and never announced, until a person works the ticket or the requester writes back.
  More than `MAIL_SENDER_HOURLY_CAP` messages an hour from one address are filed the same way, counted separately for mail that passed DMARC and mail that did not, so forged mail cannot silence a real sender.
  A queue can be made quiet, which stops its new-ticket notices; escalation notices still go out.
- **`nemar admin mail spam <id>` and `nemar admin mail blocklist`.**
  Marking a ticket as spam can block its sender, but only when the sender passed DMARC; an address block for an unverified sender needs `--force`, and a domain block for one is refused.
  `nemar admin mail queues set <tag> --notify <bool>` and the `--filtered` list option are new.

## 0.10.24 - 2026-10-26

NEMAR mail moves onto the Cloudflare Email Service in code, and the platform gains support tickets and `nemar admin mail`; production keeps sending through Resend (epic #1893).
This release has eight migrations, 0100, 0101, 0102, 0103, 0107, 0108, 0109 and 0110, all on new tables or additive (`CREATE ... IF NOT EXISTS` or `ADD COLUMN` with defaults); 0107's backfill and 0109's rebuild touch only `mail_tickets`, which this release creates, so they run on empty tables in production.
It sets no new Worker secret.
The production Worker configuration adds a `send_email` binding restricted to `noreply@` and `support@nemar.org`, a `MAIL_INBOUND` R2 bucket binding, the `EMAIL_OUTBOX` queue producer, consumers for the outbox and events queues with a dead-letter queue each, and the variable `MAIL_RETENTION_DAYS` (`730`); it does not set `EMAIL_PROVIDER`, and `REPLY_TO` changes to `support@nemar.org`.
The queues, the bucket and the sending onboarding of the domain have to exist before the deploy, or it fails on a missing resource; they were created and checked before this release.
One workflow changes: `onboard-openneuro.yml` gains an optional input, and it is deployed by copying it into `nemarDatasets/.github` (ADR 0020), and the copy there already matches this one byte for byte, which the parity test checks.
The dataset CI shims change in the backend template and reach a dataset repository only when that repository's workflows are next synced.

### Added

- **Sending selects its provider with `EMAIL_PROVIDER`, and a refusal can fall back to Resend (ADR 0110, Phases 1 and 2a).**
  `EMAIL_PROVIDER=cloudflare` sends through the `send_email` binding; unset, empty or `resend` is Resend, so production, which sets nothing, is unchanged.
  Any other value, and `cloudflare` with no binding, is a configuration error that sends nothing and never falls back.
  With `EMAIL_FALLBACK=resend` and a Resend key set, a send falls back to Resend once, only when Cloudflare refuses with a code that certainly sent nothing and that Resend can answer (`E_RATE_LIMIT_EXCEEDED`, `E_DAILY_LIMIT_EXCEEDED`, `E_ACCOUNT_SUSPENDED`, `E_SENDER_DOMAIN_NOT_AVAILABLE`).
  A suppressed recipient, a validation or delivery error, a timeout and an internal or unknown error never fall back.
  Staging sends from `test.nemar.org` through the binding, never sets `EMAIL_FALLBACK`, and so cannot reach Resend; the delivery fence of the development Worker runs before either provider.
- **Announcements go through a queue when Cloudflare is the provider (Phase 2b).**
  `nemar admin notify` records the broadcast as `queued` and enqueues one message per allowed, de-duplicated recipient on the outbox queue, which the same Worker consumes.
  A redelivered message is never re-sent or counted twice (`broadcast_outcomes`, migration 0100).
  A rate or daily limit retries with a growing delay, other certain non-delivery is a failure with the address redacted, and anything that may have been accepted is counted unknown and never retried.
  `GET /admin/notify/:id` and `nemar admin notify --status <id>` read the counts, and a partial enqueue answers 200 with `queue_enqueue_failed`.
- **Bounces and complaints are stored (Phase 2c).**
  Cloudflare publishes `message.bounced` and `message.complained` for each sending domain to the events queue; the Worker stores them in `email_delivery_events` (migration 0101, one row per event id, no subject, the SMTP response clamped) and prunes rows after 180 days.
- **Inbound mail is kept in R2 and filed as a support ticket in D1 (ADR 0111 and ADR 0112, Phase 3a).**
  The raw message is stored in `MAIL_INBOUND`, parsed with `postal-mime` and filed in the tables of migration 0102.
  A reply threads onto its ticket by the `support+t...@` address, then by `In-Reply-To` and `References`, and reopens a closed or pending ticket; tags come from the recipient's local part and plus tag.
  Queues are `*` (the default, seeded to the `nemarAdmin` account) and the restricted `security` and `conduct`, which are never assigned automatically and are visible to owners only; a ticket hidden from an administrator answers 404 on every route, counts included.
  Assignment is `fixed`, `round_robin` or `pool` per queue, with away windows and an optional backup.
  A message that fails sender authentication, or has no passing result, becomes its own spam ticket: never threaded, assigned or notified, and never linked to an account.
  A failure after the raw copy is stored keeps the copy and logs one redacted line, and a raw key can be rebuilt idempotently.
  Demotion, revocation and soft delete release the person's open tickets, away setting and queue references in the same batch.
  No mail is auto-answered, and ticket notices go only to owners and administrators who have the new `support_tickets` notification preference on.
- **A ticket admin API under `/admin/mail` (Phase 3b).**
  It lists tickets (filters, keyset paging) and shows one, and replies, adds a note, assigns, sets status and escalates; it also serves `/admin/mail/queues`, `/admin/mail/availability` and `/admin/mail/reprocess`.
  A reply is sent from `support@` with reply-to `support+t<ref>@` and carries `In-Reply-To` and `References`.
  An optional `Idempotency-Key` on a reply returns the first outcome of a retried reply instead of sending twice, and an unknown outcome is never re-sent; a note takes the same key, stored once and replayed (#1945; keys in migration 0108, separate from reply keys in 0103).
  Migration 0103 also adds an escalation owner per queue, who must be an owner and is cleared by every revocation path.
- **`nemar admin mail` works tickets from the command line (Phase 4, #1940).**
  Subcommands are `list`, `show`, `reply`, `note`, `assign`, `status`, `close`, `escalate`, `queues` (list and set), `away` (show, set, clear), `reprocess` and `summarize`; `--json` is available on each, with the API body on stdout and `{error, code}` on stderr.
  `reply` and `note` always send an `Idempotency-Key`, print it before sending, and after a lost or uncertain send say to retry with it; a reply with no terminal and no `--yes` is refused and sends nothing.
  Exit codes are 0 for success, 1 for an API or network error, 2 for a usage error or a refused confirmation, 3 for a ticket that is not found or not visible, and 4 for an action the caller is not permitted to take.
  Users may be named as `me`, `none`, an id or a username.
  Ticket text comes from outside, so human output escapes every control and bidirectional character except newlines and tabs; `--json` stays verbatim.
- **Unread tickets are tracked per administrator.**
  A ticket is unread for an administrator when it has an incoming message newer than that administrator's marker, or no marker exists and it has any incoming message; replies and notes never make a ticket unread.
  Migration 0110 adds `mail_ticket_reads`, which the release cascade clears; the list carries `unread` for each ticket, `nemar admin mail list` shows it in a NEW column, and `GET /admin/mail/unread-count` counts the unread tickets the caller can see that are not closed or spam.
- **`nemar admin pr-reviews start` takes `--redo` and `--concurrency` (#1922, #1929).**
  `--redo` starts a commit whose review already has a result again, or with `--all` every open pull request whose current commit has a finished review; a running review is never superseded, and a blocked contributor's finished review is left alone (`contributor_paused`).
  A redo is a second run of up to two model calls, which the help and the `--all` question state.
  `--concurrency <n>` keeps at most `n` of the started reviews in progress at once, as a sliding window, because every review reserves its whole output budget against the workspace's rate limit when it begins.
  Ctrl-C stops an `--all` run after the request in flight, lists the pull requests never started and exits 130.
- **`onboard-openneuro.yml` takes an optional `openneuro_tag` (#1933).**
  The import is pinned to that upstream snapshot tag; `parse-ids` validates it and refuses it with more than one id, and `prepare` passes `--tag` only when the installed CLI's help lists it, so an older CLI imports as before with a warning.

### Changed

- **A ticket is kept for 730 days in production and 30 on staging, then reduced to a summary (Phase 6a, #1944).**
  `PUT /admin/mail/tickets/:id/summary` and `nemar admin mail summarize` write a summary, and `list --needs-summary` finds closed tickets without one; the Worker never calls a model, restricted tickets are never shown to one, and a summary containing an email address is refused (`summary_has_address`).
  A daily job, driven by `MAIL_RETENTION_DAYS` (missing or invalid deletes nothing), removes the messages, reply and note keys, non-queue tags, event details, subject, and the requester's address and account link of each ticket whose last message is older than the period.
  It keeps the id, queue, status, dates, summary and a conduct exclusion, closes active tickets, leaves spam as spam, never sends mail and never touches R2.
  The raw copies in R2 expire on the bucket's own lifecycle rule (730 days in production, 30 on staging), which matches the period.
  After a purge an action on the ticket answers 409 `ticket_purged`, a purged ticket's raw key cannot be reprocessed back into existence, and mail to its plus address opens a new ticket.
  The job joins the development cron allowlist and touches only that environment's own mail tables.
- **Tickets get three-word references, and reply errors no longer use 502 (#1952).**
  New tickets are named from the Electronic Frontier Foundation's short word list (`amber-falcon-river`) with the plus tag `support+t-<ref>@`; the earlier ten-character references keep working and are not rewritten (migration 0109 rebuilds `mail_tickets` so it accepts both, preserving every row and child row).
  Cloudflare treats `Message-ID` as its own, so a reply now sends only `In-Reply-To` and `References`, and the provider's id is stored only when it is a valid message id.
  `reply_not_sent` is now 422, `reply_delivery_unknown` is 409 and `inbound_not_configured` is 409, so the website's proxy keeps the JSON body; clients decide by `code`, and `ReplyResponse.header_message_id` may be `null`.
- **The dataset CI shims `bids-validation.yml` and `version-check.yml` run on `pull_request_target` (#1784, #1947).**
  A pull request from a fork got no secrets under `pull_request`, so the central validation was never dispatched and the check showed red.
  The job checks out and runs nothing from the pull request; it passes four checked fields to `nemarDatasets/.github` through `env`, where before a branch name was written into the script, and it checks the dataset id, the head sha and the pull request number before calling `gh`.
  Tests pin the safety properties, and ADR 0020 is amended; the change reaches a dataset repository only through the template sync, and until then its trigger is unchanged.
- **Continuous integration is faster.**
  `unit-pure` runs as six shards behind a gate that keeps the required check name and proves every classified file ran, and the migrated test database is built once per process.
  This changes only CI, not the product.
- **The staging test-account sweep also removes generated accounts with an open upload-access request, in batches of 300.**
  An account with granted upload access is still not swept; the sweep runs in non-production environments only.

### Fixed

- **The live test suites delete the accounts they seed.**
  They left them behind for the daily sweep to find.

### Production behavior changes

- **Reply-To on account mail becomes `support@nemar.org`.**
  Until the receiving cutover, that address reaches the same inbox as before through the existing catch-all.
- **No mail is turned into a ticket in production until the receiving cutover.**
  No routing rule targets the production Worker yet, so its `email()` handler is inert, and the new tables stay empty.
- **Sending stays on Resend.**
  The Cloudflare path is deployed but off in production; stored bounce and complaint events will be few or none until it is switched on.
- **The daily retention job runs and finds nothing to purge.**

### Not in this release

- The production sending switch to Cloudflare (#1895) waits on the sending-limit increase and a soak on staging.
- The receiving cutover (#1899) and retiring Resend (#1900) follow separately.
- The website's Mail tab ships in the website's own release.

## 0.10.23 - 2026-10-23

The dataset pull request review now reads a large change as an exact summary the platform computes, and protects what the original authors published.
This release has no migration, sets no new Worker secret or variable, and changes no workflow or Worker configuration; the review check is still not required (`PR_REVIEW_AUTO_REQUIRE` stays unset).
The review scripts run from `main`, so reviews dispatched after the merge run the new scripts while the Worker deploys; the Worker's only change is rendering one paragraph, and an older Worker renders the same reports without it.
The review prompt changed and the model calibration of ADR 0107 on the new prompt is not done; that is acceptable only while the check is not required.

### Changed

- **A modified table or sidecar counts as read when an exact change summary accounts for it (epic #1851, Part A).**
  The summary parses tables and JSON documents strictly, pairs rows, keys and renames by exact rules, and reports what changed as a few classes with counts, so a bulk pull request such as 125 tables with one edit no longer fills the model's context with 114 diffs.
  The model reads the summary beside the diffs it still needs, and a file counts as read only when every class in it that is not additive was shown completely.
  An unrelocated or unkept removal (rows, columns with values, or keys with values that the pull request keeps nowhere else) is a platform blocker on `no_degradation`, placed first in the findings; it can only lower a verdict, and a model cannot raise it.
- **The review protects what the original authors published (Part B).**
  A README or CHANGES line altered beyond a minor edit, moved or removed, a line put inside an original paragraph, an author-owned `dataset_description.json` field altered or removed, or a participant value changed fails `no_degradation`, with the codes `original_text_altered` and `original_field_altered` that 0.10.22 made the Worker accept.
  A replaced recording, a comparison that could not be made and an abandoned pass are `unknown` (`recording_replaced`, `evidence_incomplete`), never clean.
  Minor edits, text added after the dataset's first version, line endings, added fields and moved pointers are information for the model.
  The README is compared with the one at the dataset's first version tag (one `git ls-remote --tags origin` per review of a pull request that changes a README); when the lookup fails, finds no tag or finds no ancestor tag, every line at the merge base is protected.
  The check shows one paragraph under the findings of a report that has one of the two failing codes: contributors add to what the original authors published, describe the change in CHANGES, put new information in a new section, and ask an administrator to correct what the authors wrote.
- **The review prompt gained the change summary and the `original_content` facts.**
  The system prompt grows by about 4,000 characters, the longest message stays under the 300,000-character cap, and the model, effort and token ceilings are unchanged.

### Production behavior changes

- **The check of an open pull request changes the next time it is reviewed**, on a push, an edit, a reopen, a ready-for-review or an administrator start; nothing changes retroactively.
  Of the 129 dataset pull requests open on 2026-10-23, 107 are on public datasets, the only ones the Worker dispatches: measured with the real tag lookup, 79 read clear, 20 fail (three of them the platform account's own `Name` changes, which the Worker exempts), 5 are `unknown` only and 3 carry information.
  Merging a pull request that fails needs an administrator's `--force` in `nemar admin pr-reviews`, as for any failing review.
- **Contributors who rewrite original content now read "Needs changes".**
  An author who reworded or expanded original README lines, edited a participant value or changed a dataset name sees the failing finding and the paragraph above on the check.

### Not in this release

- The 400-name cut (#1861) and the small evidence additions (#1862) follow separately.
- The calibration tool cannot fetch private datasets online (#1884), the unit-pure job flakes on 5-second timeouts of unrelated backend tests (#1885), CI lint covers only `src/` (#1890), and two GitHub-view-only gaps of the hiding tripwire (#1883) are filed.

## 0.10.22 - 2026-10-21

The Worker's report parser now accepts three finding codes that nothing emits yet.
This release has no migration and sets no new Worker secret or variable.
It moves the Brain Imaging Data Structure (BIDS) validator from 2.4.1 to 3.0.2, which changes one dataset's publication gate verdict; see Production behavior changes below before releasing.

### Changed

- **The review report accepts `original_text_altered`, `original_field_altered` and `recording_replaced` (epic #1851, S0).**
  They are for the rules on what a contributor may change of the original authors' content, which a later release adds.
  The review script runs from `main` as soon as a release lands while the Worker deploys separately, so a script that emitted a code the Worker did not know would have its report refused as `report_invalid`.
  The codes are therefore accepted, labeled for the check ("Original text changed", "Original field changed", "Recorded data changed") and kept out of the codes the review model is offered, one release before anything emits them.

- **The BIDS validator is pinned at 3.0.2, and a monthly pull request moves the pin to the newest stable release (issue #1036).**
  The pin was 2.4.1, and the bump workflow selected only the 2.x line, so the pin could not move to 3.x by itself.
  The bump runs on the first day of each month, selects the newest stable release of any major version from the JavaScript Registry (JSR) metadata, skips yanked and prerelease versions, and runs the reference-dataset comparison before it opens its pull request.
  If the comparison is incomplete, the bump fails rather than opening a pull request, and the comparison is kept as a run artifact.
- **Every validation report names the validator release that produced it.**
  `nemar dataset validate` prints `Validator: @bids/validator <version>` after the validator's own text report, and adds a top-level `validatorVersion` key to the `--json` report.
  A report written with `--outfile` names the release in the same way: the key in a `--json` file, or a final `Validator:` line in a text file.
- **A validator run that fails is reported as a failure.**
  An exit other than 0 (valid) or 16 (errors found) is a failed run: `nemar dataset validate` shows the validator's own message and exits with its code.
  A report without a list of issues is refused rather than read as clean.
  The message for a failed run is written to stderr, not stdout, so a script that reads only stdout sees no error text.

### Production behavior changes

- **One dataset's publication gate verdict changes under 3.0.2.**
  The comparison covered 1,091 of the 1,093 datasets in the nemarDatasets organization. `nm000255` and `nm000256` crash under both releases, so neither could be compared.
  `on008837` passes under 2.4.1 and fails under 3.0.2 with 38 HED `SIDECAR_INVALID` errors: its events sidecar has a top-level `HED` key that holds a column description, which 3.0.2 rejects and 2.4.1 accepts.
  Its next validation refuses it until its sidecar is fixed or the rule is judged wrong.
  `on003004` already fails the gate and gains one HED error (`SCHEMA_LOAD_FAILED`): its events files have a HED column whose values are all `n/a`, with no HED version declared, and 3.0.2 requires a schema for that column.
  No other dataset's gating errors change.
- **Real git-annex links are read the same by both releases.**
  A link to a git-annex key, the layout real datasets have, gives the same gating errors under 2.4.1 and 3.0.2, and so does a pointer file.
  A link to no annex key is reported as broken, with its sidecar as orphaned, by 3.0.2 only. The comparison carries that layout as a detector, not as a layout that exists.
- **Under the upload preflight's flags, which keep warnings, 3.0.2 reports fewer warnings on six reference datasets.**
  The six are `nm000189`, `xx099905`, and `nm000104` to `nm000107`. The other six reference datasets report the same number of warnings under both releases, and no warning gates.

### Deploy coupling

- **Pushes and pull requests validate with the pin in each dataset's shim until the shim is rewritten.**
  The `bids-validation.yml` shim in each dataset repository sends the pinned release in its dispatch payload, and the central workflow in `nemarDatasets/.github` runs the release that the payload names.
  Sampled repositories still sent 2.4.1 when this release was prepared, so until a fleet sync rewrites them, their pushes use 2.4.1.
- **Revalidation uses the Worker's pin as soon as the Worker deploys.**
  `POST /admin/datasets/:id/revalidate`, which `nemar admin fleet revalidate` calls, sends the Worker's pin directly, so it validates with 3.0.2 whatever a shim says.
- **The browser validator is not part of this release.**
  The in-browser validation planned in website#161 pins its own release, so it has to move to 3.0.2 on its side, with a check against this repository's `validator-version.json`.

## 0.10.21 - 2026-10-20

The dataset pull-request review is given the room to finish, and a bulk edit that repeats one change across files is read once.
This release has no migration, sets no new Worker secret or variable, and leaves `PR_REVIEW_AUTO_REQUIRE` unset.
The review workflow's `timeout-minutes` is 50 in `nemarDatasets/.github` and in the source copy here, and has to be merged there before this release reaches `main`: the new script runs from `main` at once, and a 28-minute job would be cancelled in the middle of a long review.

### Changed

- **The review stage may use 128,000 output tokens, and a review that still runs out tells the author to split the pull request (ADR 0107, amendment of 2026-10-20).**
  On the first day of the shadow run seven of nine reviews on real pull requests ended `model_truncated` at 32,000 tokens, after about five minutes: the model's thinking at effort `max` filled the budget, not its input.
  The review stage's `max_tokens` is now 128,000, the most `claude-sonnet-5-5` allows in one answer; the screen stays at 32,000.
  The review's deadline is 30 minutes, the job's `timeout-minutes` is 50 and the Worker's `PR_REVIEW_DEADLINE_MINUTES` is 60, so a check can stay `running` for up to 50 minutes on a pull request that uses all its room, and the watchdog's wait for a review that never reported grows from 40 to 60 minutes.
  A review that still uses all of its room is `action_required` as before, now titled "Could not decide: split this pull request", and tells the author that the review used all its room and to split the pull request into smaller ones.
  A review costs up to about $1.28 of output, plus its input, when it uses the whole ceiling, and a pull request that truncates truncates again on each restart; the spend limit is the owner's to raise, and a bulk `pr-reviews start --all` reserves 128,000 output tokens per review against the workspace's per-minute limit.
- **A change repeated across many files is read once.**
  A changed metadata file whose diff is identical to one already shown, line for line and at the same lines, with the same mode, is counted on that diff and is not read again: it uses none of the file or character budget, and is covered by that diff when it was shown in full (a cut diff covers nothing).
  Before this, a sidecar edit made the same way in every subject filled the 40-file budget and left the rest unread, so `no_degradation` could not pass.
  The match is exact, so a change that differs in one byte, or names its own subject, is shown on its own, and a symlink or an executable is never one with a regular file; at most 500 files' diffs are examined, and, once the patches are full, the search stops early when the content pass is short of time, leaving the rest unread.

## 0.10.20 - 2026-10-20

The Zarr conversion that runs on `hallu` now pins biosigIO 1.2.13 and types the failures caused by missing companion data.
This release requeues nothing and leaves `ZARR_ENGINE_VERSION` at `3`. A dataset's stores are rebuilt when that dataset next runs: the drain rebuilds every recording with `--clean`, and a biosigIO change makes a published index non-current, so a pending retry round also rebuilds. A recording that converts again gets the new verdicts.
There is one migration, 0099 (`0099_pr_review_edit_limit.sql`), which rebuilds the `pr_reviews` table, adds the `edit_restarts` count (default 0) and the `edit_limit` word for the review gate below (#1846).
This release sets no new Worker secret or variable; it adds one optional switch, `PR_REVIEW_AUTO_REQUIRE`, which is left unset.
The Worker serves the index schema from one route, so the descriptions that route returns change on deploy.
The conversion changes run on `hallu` from this repository's `main` branch, not from the npm package.

### Changed

- **Zarr conversion pins biosigIO 1.2.13 (`>=1.2.13,<1.2.14`).**
  A BrainVision data file shorter than its header's `DataPoints` count is refused as `corrupt_or_truncated`.
  A BrainVision data file with no `DataPoints` count that ends in a partial frame now converts: the converter reads the whole frames, as 1.2.12 did, and records the dropped byte count in the store's recording metadata (`brainvision_dropped_bytes`). A cut inside the last frame of such a file is therefore read rather than refused. Vectorized data with a partial frame, and a file with no whole frame, are still refused.
  An EDF+C or BDF+C recording whose first time-keeping onset is not zero now converts, where it was refused as not EDF(+) or BDF(+) compliant.
  A truncated FIF read through `Recording.from_file` is typed `corrupt_or_truncated`, where it was `file_read_error`.
  A BrainVision cut that falls exactly on a frame boundary of a file with no `DataPoints` count is not detected; that is a known limit of the reader.
- **The duration backfill counts the same BrainVision frames as the converter (#1837).**
  `scripts/patch_duration.py` passes `allow_partial_frame=True`, as the converter does, so a file the converter stores gets the same duration.
  biosigIO ignores the flag for every other format.
- **Missing companion data gets a typed, terminal verdict (#1808).**
  A BrainVision header that names a data file the tree does not hold is `companion_missing`; a FIF file whose next split part is not in the tree is `split_part_missing`; an EEGLAB `.set` that stores epoched data is `epoched_recording`.
  These replace the `retry_exhausted`, `maxshield_probe_failed` and `file_read_error` verdicts that the same recordings used to receive, and none of them is retried.
  A host error raised while the reader recovers from a refusal keeps its retry: a refusal's code is read from the exception and its direct causes, never from its context.
  Discovery now lists tree paths with `-z`, so a recording whose name has non-ASCII bytes matches the header that names it.
  That widens discovery for those datasets. A dataset takes the new discovery when it next runs; the engine stamp, which this release leaves at `3`, governs requeues only.
- **The source copy of the dataset pull-request review workflow now matches the copy that dataset repositories run (#1820).**
  The review workflow runs the checkout, the Bun setup and the install after it mints the dataset token, and before it writes the token to the clone's configuration.
  The install uses `--ignore-scripts`, and the job timeout is 28 minutes, below the 40-minute watchdog deadline.
  The shared workflow repository already runs this body; this release brings the source copy in this repository to the same content.
- **The index contract says what a retry can change.**
  The `failure` description in `shared/zarr-index.schema.json` says that retrying in the same state will not change the outcome.
  The `failure_count` description excludes content that is not yet fetched locally from the failures that need a change to the data or the converter.
  The code list names `companion_missing`, `split_part_missing` and `epoched_recording`.
  This is a description-only change.
- **The unexpected-skip guard in `test.yml` exempts pytest expected failures (epic #1800).**
  A pinned known gap no longer fails the run as a skip; a real skip still does.
- **Dataset pull requests are screened on their content, and NEMAR owners and administrators are exempt from the model review by identity (epic #1813, merged as #1846; Architecture Decision Record (ADR) 0107).**
  The hourly, daily and platform caps and the automatic tally pause are removed, and the admin list shows a volume line in their place (#1815).
  The exemption also needs the login to hold admin on the dataset's repository, as GitHub reports it, and an exempt pull request shows its own queue verdict (#1814); the naming rule still applies to it (#1816).
  A title or a changed dataset name that cites an author and year, a Digital Object Identifier (DOI) or a naming-template token ends the review at the facts, before any model is asked (`shared/naming-rule.ts`; #1816, #1826, #1830).
  A pull request is reviewed again when its title or body changes, when its base moves onto `main`, or when it is reopened or marked ready; each head commit allows five such restarts, counted in `edit_restarts`, and a sixth is refused as an errored row with `detail = 'edit_limit'` (#1817, #1845).
- **The required review check has its switch in place, and the switch is off unless it is set to `1` (#1819).**
  The Worker reads `PR_REVIEW_AUTO_REQUIRE` as on only when it is `1`, and the repository does not set it.
  The switch gates publishing, visibility changes and `nemar admin fleet enforce`; `nemar admin fleet require-review`, for one dataset or a page, does not wait for it.
- **The command-line interface (CLI) no longer writes a placeholder pull request title or body (#1818, #1823; `src/lib/pr-text.ts`).**
  `nemar dataset push --pr` used to write "Update from branch X" and an empty body when given none, and `nemar dataset update` wrote a stock title and a file list that dropped the first letter of its first path.
  The CLI refuses text that cannot be read as a description of the change.
  In a script, `nemar dataset update` fails unless both `--message` and `--description` are given, and `nemar dataset push --pr` fails unless both `--title` and `--body` are given.
- **`nemar dataset update` writes its title into the dataset's change log as the new version's entry (#1823).**
  The entry goes into the change log the dataset already has (`CHANGES`, `CHANGES.md` and the like), or into a new `CHANGES` file if it has none; an entry the author wrote first is left alone.

### Known limitations

- This release requeues nothing; a dataset's stores change only when that dataset next runs (see the first paragraph above).
- Streamed export still raises an uncoded error for a truncated FIF (biosigIO #161) and for truncated KIT and 4D/BTi files (biosigIO #168), so those are retried until the retry budget runs out.
- In a local run, a git-annex pointer whose content was never fetched is a typed `file_read_error` that is never retried; whether it should stay retryable is open (#1812).
- A BrainVision marker that falls inside a dropped partial frame is not kept; the dropped byte count is in the store's metadata, not in the public index.
- A store whose recording metadata carries `brainvision_dropped_bytes` is refused by the scrub zarr stage until an operator names the member with `--allow-member`, as for the converter's other technical flags.
- A host read error during the MaxShield header probe is still recorded as `maxshield_probe_failed`, which is terminal (#1833).
- A short read of an EEGLAB `.fdt` caused by an I/O error is reported as a sample-count mismatch, which is typed `corrupt_or_truncated` (biosigIO #169).
- The review check is not required on any dataset yet, so a dataset pull request still merges without it until the owner applies the ruleset.
- Once a repository carries the review ruleset, an unset or `0` value of `PR_REVIEW_ENABLED` leaves its pull requests waiting for a check that nothing posts, and its merges stop; remove the rulesets before the review is switched off.

## 0.10.19 - 2026-10-16

A publication request now gets one derived verdict that is built by the Worker from the mechanical gates and a no-tools model review of the submission, and approving over anything that is not a clear pass is the administrator's recorded act (epic #1726, #1782; Architecture Decision Record (ADR) 0102 and ADR 0105).
**The review ships switched off in production.**
`PUBLICATION_REVIEW_ENABLED` is set in the dev environment's variables only and is absent from the production variables, so no review starts, no model is called and no approval waits for one until a later, reviewed change turns it on (see How to turn the review on).
Before releasing, check read only that production has no secret or variable of that name (see Deploy coupling).
What production does change with the flag off is the approval path around the review, and the list below says so item by item (see Production behavior changes): a web approval is attributed to the administrator who clicked by a per-claim token, a terminal approval takes a live web claim over, a denial is refused while an approval is running or once publishing has started, every cookie-authenticated write on the admin routes needs a NEMAR `Origin`, and the write that ends an approval no longer marks a closed request as published.
The release also carries four independent changes: a depositor can withdraw their own publication request (#1778, ADR 0104), `nemar admin publish list` shows the active requests by default and can search (#1777), a pending account can no longer hold a verified email and an owner can force-verify one (#1769, #1770, ADR 0103), and an owner can attest an Open Researcher and Contributor ID (ORCID iD) on an account (#1788, ADR 0106).
The dataset pull-request review was enabled in the production configuration on 2026-10-13 (#1768, merged to `main` after the 0.10.18 tag), and its prompt and evidence fixes from the first live run take effect with this release (#1771).
There are three migrations (0096, 0097, 0098) and no new Worker secret.
The only new Worker variable is the dev-only flag above.
The review's workflow lives in the central dataset-workflow repository and checks its script out of this repository's `main`, so the script reaches the workflow only when this release is on `main`; see Deploy coupling.

### Production behavior changes

With `PUBLICATION_REVIEW_ENABLED` off, which is what production runs after this release, the first list below is what changes, and none of it depends on the flag.
ADR 0102's Phase 2 amendment (item 3) and Phase 3 amendment (item 7) list these, and ADR 0105 records the attribution rule.

**Whatever the flag says (reaches production with this release):**

- A web approval is recorded under the administrator who clicked Approve, and only for a call that presents the click's token (ADR 0105).
  Before, any call inside the claim's fifteen-minute lease was recorded as the clicker, so a person at a terminal could be recorded as someone else (#1604).
  Now a terminal approval carries no token and is recorded as its own caller.
  Once it has passed every gate it takes a live web claim over, and the executor the click dispatched is refused at its next call (409 `dispatch_superseded`).
  A web run that sat idle past the lease is refused (409 `dispatch_expired`) instead of being recorded under the executing key.
- A call that carries the click's token may carry no decision of its own: an override, an identifier-screen acknowledgment, a skipped continuous-integration (CI) check or the sandbox is refused (409 `decision_with_dispatch_token`).
  `nemar admin publish approve` refuses `--force`, `--acknowledge-identifier-screen`, `--skip-ci-check` and `--sandbox` locally while `NEMAR_APPROVAL_DISPATCH_TOKEN` is set.
  On a non-production Worker a web-dispatched approval therefore cannot create a new concept Digital Object Identifier (DOI), because the sandbox is refused for it; run that approval from a terminal with `--sandbox`.
- A request that is `blocked` cannot be approved (409 `request_blocked`).
  The exception is a run that has already started publishing and was walked back to `blocked` because the owner's name went missing: it is resumed with `approve --resume`, and that resume passes neither the identifier screen's gate nor the review's gate, where the screen's gate used to run on it.
- `/approve`, `approve-dispatch` and `/deny` accept the `request_id` of the request the caller was looking at and answer 409 `request_mismatch` when it is no longer the newest active one (#1579).
  The command-line interface (CLI) sends it on every `approve` call and on `deny`; `--request-id` names it for a script.
- A request changed while its approval was being checked is refused (409 `request_changed`) instead of being overwritten.
- `/deny` is refused while an approval is running (409 `approval_in_flight`) and once publishing has started (409 `deny_after_publishing`), because the data may already be public and the depositor must not be told it was denied.
  A request whose first public step was only interrupted counts as started.
- The dispatch route checks the dataset id against the shape the executor accepts before it claims anything, and answers 400 `invalid_dataset_id` (#1583).
  Before, an id the executor would refuse held the lease for fifteen minutes.
- A failing executor releases its own claim through `POST /webhooks/approval-release`, authenticated by the dispatch token alone (#1582).
  Five early exits of `/approve` now record why in `last_error`.
- Every cookie-authenticated write on the admin routes needs a NEMAR `Origin`, or it is 403 `origin_not_allowed` (#1603, #1584).
  A request authenticated by an application programming interface (API) key is unaffected, and reads are unaffected.
  A server-side caller that sends the session cookie to an admin write without that header is now refused.
- The write that ends an approval requires the request to be still `approving`.
  A run whose request was denied after its lease lapsed, or blocked again, answers 409 `approval_closed_during_run` and writes the audit row `approval_finished_on_closed_request`; it does not mark the request published.
  A resumed run whose steps are all done follows the same rule and refuses before it runs any tail job.
  When a tail job warns in that all-steps-done branch, the request stays `approving` and the answer carries `status: "approving"` and the warning under the key `warning`, so approving again retries it.
  The step loop's own ending still marks the request `published` after such a warning (see Known limitations).
- `nemar admin publish` exits non-zero on every failure (#1581), where `approve` used to exit 0 when an approval failed.
  A declined or cancelled confirmation of `approve`, `deny` and `start --all` exits 1 too, because nothing was done.
  `approve` also exits 1 when the Worker's answer is not `published`, `screen` exits 1 when the Worker answers 202 with status `error`, and `next` exits 130 after Ctrl+C and 1 when an approval was refused or failed or a denial or comment could not be sent.
- The audit rows gain content: `dataset_published` carries `review_gate` (`enforced`, `off` or `n/a`) and `skip_ci_check`, and a run finished by a resume also carries `finished_by_resume` and, for a call under a token, `executed_by`.
  New rows are `publication_ci_check_skipped` (written when a CI check is skipped), `publication_request_commented`, `approval_dispatch_released`, `approval_finished_on_closed_request` and `publication_request_withdrawn`.
  `publication_review_overridden` is written only when the review's gate is enforced, so never with the flag off.
- An administrator can mail a depositor a typed message and leave the request open: `POST /admin/publish/:id/comment`, and `c` in `nemar admin publish next`.
  It is not behind the flag.
  The mail is a fixed frame around the administrator's escaped words and carries nothing of any review.
  A failed send is never answered as a success: 502 `comment_not_sent` says that certainly nothing was delivered, and 502 `comment_not_confirmed` says that the mail may have been accepted and may also have arrived, so the administrator is to check with the depositor before sending it again.
  Each reason in the review detail also carries an additive `line` field, the whole reason in the terminal's words; a client that meets a Worker without it falls back to the sentence and the cure.
- The `publication_reviews` table, the review watchdog on the 30-minute tick (production only, and it reads no flag), the review's callback routes (`/webhooks/publication-review-claim` and `/webhooks/publication-review-result`) and the administrator's start and detail routes (`POST /admin/publish/:id/review/start`, `GET /admin/publish/:id/review`) exist in production.
  With the flag off the claim route refuses a new claim so that no model call is spent, and the start route refuses with `review_disabled`.
- The fixture id `nm099997` is declared dev-owned, so production stops claiming pushes to a repository by that name before anyone creates it.

**With the flag off, what does not change:** no review is started, no model is called for a publication request, the identifier screen's gate and acknowledgment work as before, the administrator's mail does not wait for a review and has no review section, and the advisory pre-screen of ADR 0014 is still dispatched.
The Worker's approval gate reads nothing and passes (`off`), and any review a request has is shown as advice and gates nothing.

**With the flag on (a later change, not this release):**

- When the identifier screen reports for a commit and its gate is `clear` or `acknowledge`, the Worker starts one model review of that commit.
  The model is `claude-haiku-5-5` at high effort, with no tools and a schema-constrained answer.
  A depositor's requests may cost 5 model calls in 24 hours and the platform 50.
  An administrator's `start` is held by the platform's cap only, but the call still counts toward the depositor's tally.
- The model is sent the root README (the first of `README.md`, `README`, `README.rst` and `README.txt`), the keys of `dataset_description.json` that the Brain Imaging Data Structure (BIDS) defines, `CHANGES`, `LICENSE`, the column descriptions of `participants.json` and a structural summary of counts and closed words, after the shared mechanical rules have examined exactly the bytes being sent.
  It is never sent a table file, a recording, a signal header value, an identifier finding or the screen's result.
  For prose that pre-send check is a consistency control and not a privacy control: no rule recognizes a name, an email address or a date in prose, and the policy pages must say that a model reads this text before the flag is turned on.
- The verdict is `pass`, `fail` or `action_required`, derived from the report and the live facts, and unknown is never green.
  The administrator's mail waits for the review, up to its 30-minute deadline plus one 30-minute tick, and gains one section with the headline and reasons.
  The advisory pre-screen is no longer dispatched for a request the review covers.
- Approval over a non-pass needs `--force` (or the explicit confirmation in `next` and on the web page), is sent with the id of the review shown and the reasons shown, and is recorded as `publication_review_overridden`.
  A hard reason (`request_blocked`, `submission_minimum_failed`, `identifier_screen_blocks`, `identifier_screen_not_run`, `identifier_screen_stale`, `identifier_screen_pending` and `version_kept_after_anonymous_release`) refuses, whatever the body says, and names its cure; the screen's own reason needs the existing acknowledgment instead.
  Anything else refuses with 409 `publication_review_not_clear`.
- Nothing is denied automatically, and no Worker code path approves.
  The only status the review changes is the mechanical move of a `requested` request to `blocked` when the submission minimums fail at the reviewed commit.

### Added

- **A derived verdict for a publication request (#1782, ADR 0102).**
  `nemar admin publish list` shows each request's identifier screen, then the review's outcome and its reason codes on a line of their own.
  `show <dataset>` prints the screen, the outcome, every reason with what clears it, the four questions' answers, the findings under labels that say who wrote them, what the model was shown and what was withheld, the acknowledgment and the override on record, and the history.
  `start <dataset>` starts or restarts a review, and `start --all` takes the requests that can be started, oldest first, with `--dry-run`, `--yes` and `--json`.
  `approve` shows the screen, the review and the gate's state before it asks, and decides before it asks.
  `next` walks the requests that need a person, oldest first, one card each: `y` approves from the terminal, `n` denies with a typed reason, `c` mails the depositor a message, `d` shows the whole review, `s` skips and `q` stops; it takes `--force`, `--once` and `--dataset`, and it has no `--yes`.
  `deny` takes `--request-id` and sends the request's id.
  Every rendering ends with the standing line "Not assessed: whether the text names the depositors."
- **The administrator's approval page on the website shows the review (ADR 0102, Phase 4).**
  The page fetches the Worker's detail and prints the Worker's own words for each reason, and offers Approve with the same explicit confirmation as the terminal, Deny and Start review.
  The page's own words are declared once in `shared/contract/publication-review-copy.ts`, with a parity test against the website's copy that is strict in CI (#1787).
  Once the website is promoted, the page withholds Approve for a blocked request and when the screen's gate is `blocks`, `rerun` or `wait`, and it always asks for an acknowledgment reason when the screen's gate is `acknowledge`, with the review flag off as well, because the screen's gate applies whatever the flag says; with the review on it also withholds Approve for a hard reason.
  It offers no fallback to the old bodyless Approve: when the detail cannot be read or the API is older than the page, Approve is withheld.
  The website must be promoted to production only after the Worker that carries this release; see Deploy coupling.
- **A per-claim dispatch token (ADR 0105).**
  A web click's claim gets a token that is a hash-based message authentication code (HMAC) over the claim's own columns, signed with the callback secret the Worker already holds.
  The Worker stores none of it.
  The executor presents it as `X-Approval-Dispatch-Token` on every `/approve` call of its run and the CLI reads it only from `NEMAR_APPROVAL_DISPATCH_TOKEN`, in `approve` and never in `next`.
  Releasing, replacing, denying or taking over the claim revokes it.
  The CLI's `--debug` log redacts the `x-approval-dispatch-token` header, and the Worker never logs, stores or returns the token.
- **A depositor can withdraw a publication request (#1778, ADR 0104).**
  `nemar dataset publish withdraw <dataset-id> [--yes|--no]`, backed by `POST /datasets/:id/publish/withdraw`, ends the request as a withdrawn one with no administrator step.
  Only the dataset owner may withdraw (403 for anyone else, including an administrator, who ends a request with `deny`).
  It is allowed while the request is `requested` or `blocked` and nothing has started acting on it; it is refused with 409 `withdraw_too_late` when the request is `approving`, an approval is in flight, or publishing has started, and with 404 `no_active_request` when there is none.
  A withdrawal is stored as `status = 'denied'` with a new `withdrawn_at` column, so every reader that asks whether a request is finished keeps working.
  `publish status` keeps `status: "denied"` for older clients and adds `withdrawn` and `withdrawn_at`.
  Administrators are not mailed; the audit row `publication_request_withdrawn` is the record.
  A withdrawal that races an approval or a denial cannot both succeed: an approval that loses is told 409 `request_changed`, a denial that loses is told 404 for no active request, and a withdrawal that loses is `withdraw_too_late`.
- **`nemar admin publish list` takes state flags and a search (#1777).**
  The default is the active requests (`requested`, `approving` and `blocked`).
  `--requested`, `--approving`, `--blocked`, `--published` and `--denied` select states and combine, `--all` shows every request, and `-s, --status` keeps its old meaning and combines with the flags.
  `--search <text>` matches a substring of the dataset id, the requester's username or the dataset name, and lists an exact id first.
  A withdrawn request is listed wherever `denied` is in scope and is shown as withdrawn.
  `--needs-me` keeps the requests marked `*`, and `--json` prints the response and nothing else on standard output.
  The route `GET /admin/publish/requests` takes a comma-separated `status` and a `search`; an unknown status is a 400, and a search whose match pattern exceeds the 50 bytes D1 accepts (about 48 plain characters) is refused with a sentence, by the CLI before it sends and by the route.
  Omitting both still returns every request, so older CLIs keep working.
- **An owner can force-verify a pending account (#1770, ADR 0103).**
  `nemar admin verify <id>` (`POST /admin/users/by-id/:id/verify`) is owner only and takes a `pending` account to `verified` through the same transition the email flows use.
  It grants no upload access: approval remains the only writer of upload access.
  Two audit rows record it, the transition (`via: owner_override`) and `email_verified_by_owner`, which names the owner.
  The command exits 1 when the Worker refuses.
- **An owner can attest an ORCID iD on an account (#1788, ADR 0106).**
  `nemar admin users edit <account> --orcid <iD>` sets the iD and marks it verified without writing a sign-in record, and the audit row carries `orcid_attested: true`.
  It is refused, and nothing is written, when another live account holds the iD, when the account already holds an iD the person proved by signing in (`orcid_already_proven`), for an owner account or an owner editing their own, and when the same request edits a name that the verified iD would then own.
  The sign-in flow stays the only proof the person gives; an attestation is recorded as one, and a later ORCID link of the same iD only adds the sign-in record.
  `orcid_verified = 1` no longer implies a sign-in record, and every reader of the flag trusts an attestation as much as a proof.
- **`NEMAR_APPROVE_RETRY_DELAY_MS` (optional).**
  A whole number of milliseconds to wait between retries of an approval.
  It can only shorten the default wait, never lengthen it, and exists so a test of the retry does not sleep.

### Changed

- **`nemar admin publish list --json` now returns only the active requests by default (#1777).**
  A script that read every request from it, published and denied ones included, now gets `requested`, `approving` and `blocked` ones only, and `--all` restores every request.
  The shape of the output is the same, and `-s, --status` and the state flags select states as before.
  The route is unchanged: `GET /admin/publish/requests` without a `status` still returns every request.
- **Account copy says collaborating needs upload access and a verified email (#1769).**
  The sentences about upload access, and the help of `nemar auth request-upload-access`, now say that being added as a collaborator on someone else's dataset needs the same grant and that the email must be verified first.
  The website transcribes the account copy, and a drift test on each side compares them.
- **The dataset pull-request review is enabled in the production configuration (#1768).**
  `PR_REVIEW_ENABLED = "1"` is in the production variables, in the configuration file and not in the dashboard, because a deploy replaces dashboard-only variables.
  It was merged to `main` on 2026-10-13, after the 0.10.18 tag, so this is the first tag that contains it.
- **The pull-request review's prompt and evidence follow the first live run (#1771).**
  Files that differ only cosmetically (trailing whitespace, line endings, JSON that parses to the same value) no longer count as unread and no longer use the file-read budget.
  Changed metadata is shown grouped by path shape, with how many of each group were read, in an untrusted fence.
  The change log is checked for an added entry for the new version, and an old entry with the same number does not count.
  The prompt now requires a change log entry (`CHANGES` or `CHANGELOG`) for every new revision and fails `advances_revision` when the platform reports none was added; a log kept only in the README does not count.
  It also states that Hierarchical Event Descriptors (HED) annotations are additive, that moving identical values into a root sidecar by BIDS inheritance loses nothing, and that field names are judged against the dataset's declared `BIDSVersion`.
  The steering rule and the verdict derivation are unchanged.
  The workflow checks the script out of `main`, so this takes effect at the release.
- **The submission minimums moved to `shared/submission-minimums.ts`.**
  The Worker's request gate and the review job must not disagree about them, so both read one module and the Worker's file re-exports it.
  The checks and their sentences are unchanged, and the minimums remain hard blocks.
- **The README forms come from one list.**
  `shared/readme-candidates.ts` holds the four README names in the order `README.md`, `README`, `README.rst`, `README.txt`, and the submission gate, the anonymity sweep and the review read it.
  The submission gate used to try `README.txt` before `README.rst`; its ethics rule reads the first README present, so for a dataset that has both, the one it reads is now `README.rst`.
- **Admin list and approval commands moved out of `src/commands/admin.ts`.**
  The `publish` group now lives in `src/commands/admin-publish.ts` and its siblings; the commands' names and flags are as described above.

### Fixed

- **A pending account that changed its email address was stranded (#1769, ADR 0103).**
  Redeeming an email-change code stamped `email_verified` but left a `pending` account at `pending`, so `/auth/email/verify` answered `already_verified` and nothing could promote it.
  The email-change write now goes through the one transition from `pending` to `verified`, in the same batch as the address update, and administrators are notified once on the transition.
  Migration 0096 repairs the accounts already in that state and refuses it from now on (see Migrations).
- **The ORCID holder lookup no longer hides a different holder behind the account's own row (#1788).**
  The lookup that tells whether another live account holds an ORCID iD used to drop the account's own row after `LIMIT 1`, so a different holder could be hidden behind it; the exclusion is now in the query.
  It affects the conflict check of an ORCID link, a relink and the new attestation.
- **`nemar completion bash` works on bash 3.2 (#1781).**
  The script used `mapfile`, which needs bash 4, and macOS ships bash 3.2: there it was `command not found`, the candidate list was never split, and TAB offered nothing, with the error hidden behind the prompt.
  The script now reads the lines with a `while read` loop.

### Migrations

All three apply on deploy, before the new Worker, and are additive or repairing; none rebuilds a table.

- **0096_pending_cannot_have_verified_email (ADR 0103).**
  Promotes every live `pending` row that already has `email_verified = 1` to `verified`, with one `email_verified` audit row each (`via: migration_0096`), and installs the trigger `users_pending_email_verified_guard`, which aborts any UPDATE that leaves a live row `pending` with `email_verified = 1`.
  Between this migration and the Worker deploy the previous Worker's email change would abort for a pending account and answer `email_change_incomplete` with the code restored; it succeeds after the deploy.
  Upload access is untouched.
- **0097_publication_withdrawn_at (ADR 0104).**
  Adds the nullable column `publication_requests.withdrawn_at`.
- **0098_publication_reviews (ADR 0102).**
  Creates `publication_reviews` and its two indexes, one row per request, screened commit and kind of release, with CHECK constraints that keep a state from being paired with the wrong word.
  No foreign key, and no column is added to `datasets` or `publication_requests`.
- `bun run migrations:d1-check`, run on this release's `dev` in a clean worktree: all 100 migrations applied on real D1 (`wrangler d1 execute --local`), and the catalog matched `bun:sqlite` at 110 objects and 30 tables.

### Deploy coupling

- **Order: the API before the website.**
  The website's approval page withholds Approve when the API predates it, and has no fallback to the old bodyless Approve, so the Worker that carries this release must be deployed first and the website promoted after it.
  The page is on the website's `staging` branch; it is not in production until the website is promoted.
- **The executor workflow is already on `main`.**
  The change that carries the token through the run (`approve-publication.yml`, the central workflow repository's #136) merged on 2026-10-15, and it does nothing against a Worker that sends no token.
  The review workflow `run-publication-review.yml` (that repository's #137) is on its `main` too, and CI now compares the deployed copy with the authored one byte for byte (#1790).
- **The package publish and the Worker deploy are separate workflows, within minutes of each other, in either order.**
  Nothing enforces which comes first, so for a few minutes a new CLI can meet the old Worker.
  The new CLI behaves sensibly against either Worker for `list`, `show`, `approve`, `start`, `withdraw` and `verify`, and what the 0.10.18 Worker cannot do is this:
  - `list` shows the active requests, which that Worker cannot filter by a comma-separated status: when the union comes back empty the CLI asks once per status and merges the rows, newest first.
    That Worker never read `--search`, so the CLI drops the rows that do not match and lists an exact dataset id first.
    That Worker sent no dataset name and no review, so a search that matches only a dataset's name finds nothing on it, and no row shows a review line.
  - `show`, `start`, `withdraw` and `verify` cannot do anything on it, because it has none of their routes.
    Each says that the backend does not support the command yet and exits 1, `start --all` says the Worker is older than the review, and none invites a bug report.
  - `approve` works as it did: it finds no review, says so, and sends no override and no `request_id`, so that Worker has neither the stale-request check nor the review's gate.
  A new Worker answers the CLI's comma-separated list and its search itself, and the CLI changes nothing in its answer.
- **The attribution window of ADR 0105 is the other order: the new Worker with an old CLI on the executor.**
  The executor installs the CLI from npm, and a CLI without this release ignores `NEMAR_APPROVAL_DISPATCH_TOKEN`.
  Until it can install this release, a web approval is recorded under the executor's account and not the clicker's, and an approval that needed the clicker's recorded screen acknowledgment (or their override, when the review is on) is refused.
  Nothing is published wrongly, and the audit rows of `approval_dispatched` joined to the request's approver list the cases to read.
  Holding the Worker deploy until npm shows this version closes the window, and the pipeline does not enforce that.
- **The review script reaches the workflow only when this release is on `main`.**
  The workflow checks the script out of this repository's `main`, and its design forbids a ref chosen by the payload.
  Until then a review started by the dev Worker cannot complete, which is why the flag is dev-only and why the soak (#1732) runs after this release.
  The dev fixture `nm099997`, which the soak uses, is created only after this release.
- **No new Worker secret.**
  The review reuses the callback secret under its own domain tag, and the dispatch token is signed with the same secret; a Worker without it answers 502 `dispatch_unconfigured` before it claims anything.
- **Release checklist item, read only: confirm production is dark.**
  List the production Worker's secret names (never their values) and its variables, and confirm that nothing named `PUBLICATION_REVIEW_ENABLED` exists there.
  Production's pre-screen was once lit by a secret that the configuration file does not record, so reading the file alone does not show what is on.
- **New Worker variable: `PUBLICATION_REVIEW_ENABLED`, in the dev environment's variables only.**
  Do not add it to the production variables in a change that is not reviewed for it.
- **A rollback of the Worker alone is safe for attribution** in every combination of Worker, workflow and CLI that ADR 0105 lists.
  It does not undo the migrations: migration 0096's trigger `users_pending_email_verified_guard` stays, so the 0.10.18 Worker's email change on a pending account answers `email_change_incomplete` until the Worker is rolled forward again (ADR 0103).

### How to turn the review on

This is the record issue #1732 asks the release notes to keep.
It happens after this release, in a reviewed change, and ADR 0102's "Before it is switched on" is the checklist.

1. Read first: `nemar admin publish list` (the active requests, each with its screen), then `nemar admin publish start --all --dry-run`, which lists what would be started and starts nothing.
   `start --all`, the dry run included, refuses with "the automated review is off" when at least one request exists and every request reports the review off, and when no request can have its review started it prints "Nothing to start".
   So the dry run shows what would start only on a Worker that has the flag on, and on production before the flag it cannot run.
2. Create the review's own federation rule and service account and name them in the two organization variables `ANTHROPIC_PUBLICATION_REVIEW_FEDERATION_RULE_ID` and `ANTHROPIC_PUBLICATION_REVIEW_SERVICE_ACCOUNT_ID`.
3. Soak on the dev Worker with a native, named, private fixture that dev owns (`nm099997`, created after this release): a request that passes, one the model holds, one the identifier screen holds, one with a failing BIDS check, and one whose commit changes after the review.
   Never approve the fixture under a name.
4. Make the separate docs change that corrects the policy pages for current practice, then add the review's statement to them, so that they say a model reads the submission text.
5. Verify the attribution: the executor's workflow sends the token, and the staging audit query shows each web approval attributed to the administrator who clicked.
   Record the maintainer's decision on a click whose clicker is no longer an active administrator, which ADR 0105 leaves open (see Known limitations).
6. Add `PUBLICATION_REVIEW_ENABLED = "1"` to the production variables, delete the production pre-screen switch (find it by listing the production secret names, read only), disable `run-prescreen.yml` in the central workflow repository, and run `nemar admin publish start --all` once for the requests already open.
   The configuration file does not record production's pre-screen switch, which is a Worker secret, so deleting the secret is what turns the pre-screen off and editing the file would not.

### Known limitations

- The importer (`src/lib/import-publication.ts`) reports an approval as published when the Worker left the request `approving` after a tail job warned (#1773); the request is retried by approving again.
- A valid token whose clicker is no longer an active administrator falls back to the caller, as ADR 0080 decided, and the maintainer has not decided whether such a click should publish at all (ADR 0105).
  A token also survives the end of the clicker's session or key for as long as its claim stands and its lease is live, which is fifteen minutes after the run's last call, because every `/approve` call of an `approving` request renews the lease.
- A leaked token can cancel one run through the release endpoint, which checks no lease; nothing is published or lost.
- A request that has started publishing cannot be denied or withdrawn, and a queued web approval cannot be cancelled by `deny`; a way to stop a half-published run is a follow-up.
- A request filed again keeps its `steps_completed` (#1766).
- The review's pre-send check does not see a name, an email address or a date in prose, a `file:` URL, a drive path or a network path in the README, `CHANGES` or `LICENSE` (those files are scanned only for local-user paths, so `C:/Users/x` passes), or a lookalike that Unicode compatibility folding does not map to ASCII; the review is not asked whether the text names the depositors.
- The cure of a reason can say to start a review where the Start button is not offered (ADR 0102, Phase 4 amendment, item 7).
- The step loop's own ending, after a tail job warns, still marks the request `published` and tells the administrator to approve again, which finds no active request; a formerly anonymous dataset with more than ten concealed-era versions leaves a request `approving` for good because the warning recurs.
- The website's page has no control to run the identifier screen again; use `nemar admin publish screen`.
- A resumed Object Lock step restarts its listing at page 1 (#1580).
- `isAllowedOrigin` admits any NEMAR subdomain and local addresses (`localhost` and `127.0.0.1` on any port), so the Origin guard is defense in depth and not a boundary against a sibling subdomain.
- The identifier screen's block of a `requested` request does not clear a live claim, so a retained token verifies again after a re-request until its lease lapses; it carries attribution only.

### Repository process

Nothing here changes what the production Worker does, except that the owner-only delete route now calls a shared function for its masking and credential revocation (#1791).
The publication-review decision record is ADR 0102, as the 0.10.18 entry anticipated when it said ADR 0101 would be renumbered.
Two root-cause fixes to tests: the stringified-undefined environment values that polluted later test files are fixed at their sites and guarded by a static scan (#1783), and the flaky manifest memory, upload resume, email fence and EZID tests were each traced to a cause and fixed without loosening an assertion, including a loopback default for `Bun.serve()` so a macOS wildcard bind cannot be answered by an unrelated process (#1781).
CI now checks the publication-review page copy strictly against the website's `staging` copy (#1787, which also moves two live tests to an id that never resolves) and compares the deployed review workflow with the authored one (#1790).
A daily dev-only sweep tombstones the accounts the live integration tests leave in the development database (#1791, issue #1789): it matches only the generated test address shapes (the reserved test domain, plus one example.com shape), tombstones at most 100 per run, and never runs in production; the owner-only delete route's masking and credential revocation move into one shared function that both callers use.

## 0.10.18 - 2026-10-13

The Zarr conversion on `hallu` now runs several datasets side by side, so a dataset that takes days no longer holds up everything behind it (#1757, ADR 0101),
and its memory projection uses what a recording really needs: a 145 GiB float32 recording that was refused as too large now fits.
A text that names a generic home path before a real one is no longer passed by the identifier screen (#1737).
The rest is repository process with no change to what the Worker does: CI jobs are bounded, superseded pull-request runs are cancelled while push runs never are, the dev npm publish comes from a dispatch, the dev deploy is a call from `auto-bump-dev.yml`, the production deploy of the strip commit reuses the merge's test gate, and bot version commits skip Tests (#1755, which changes the release pipeline itself); pull-request review is capped at two rounds (#1748); and the review trial is recorded in the ADRs (#1747, with comment-only edits to two backend files).
There is no migration, no new Worker secret or variable, and no Worker behavior change.
The conversion changes run on `hallu` from the repository clone, not from the npm package; see Deploy coupling.

### Changed

- **Zarr conversions on `hallu` run in parallel slots instead of one dataset at a time (#1757, ADR 0101).**
  A cron tick now starts one drain per free slot (`ZARR_SLOTS`, default 4),
  each with its own lock, scratch directory and log, and four workers (`ZARR_JOBS_PER_SLOT`).
  A dataset that takes days, such as `nm000276` (40 recordings of 100 to 145 GiB, which held the only lock for 5.5 days while the node sat at a load of 1.1),
  now occupies one slot instead of the node.
  Slot 0 keeps the old lock and scratch names, so a drain already running counts as slot 0.
  The slots share one RAM and scratch budget through an admission ledger (`ZARR_LEDGER_DIR`, default `$ZARR_BASE/zarr-admission-ledger`):
  a peer's unspent reserves come off the ceiling and the budget,
  the run-alone exception applies only to an idle node,
  and a slot that waits an hour for its peers hands its queue back without spending an attempt.
  `ZARR_JOBS` now lowers the per-slot worker count and never raises it,
  so a crontab that still says `ZARR_JOBS=24` does not give every slot 24.
  `zarr_queue.py heartbeat` is new, and the script sends it every five minutes while a queue-claimed dataset converts,
  so a conversion longer than the six-hour stale window is not reclaimed by another slot's reconcile.
  A TERM to a slot or to the tick (or an INT to a slot run directly) stops the drivers it started and spends no attempt, and a stop that arrives just after a driver has finished still records the result.
  A one-off `--dataset` run takes the first free slot and refuses to start on a dataset another slot or run is converting.
  `--stats` no longer takes a slot, `--limit` now caps each slot rather than the tick,
  and counts such as `ZARR_SLOTS` must be plain decimal integers (`08` is refused, not read as octal).
  Set `ZARR_SLOTS=1` to run one drain at a time as before; the ledger, the heartbeat and the sample-width projection below stay in force.
- **The Zarr converter projects a float32 BrainVision recording at the memory it needs and measures anonymous memory (#1757).**
  When a recording's sidecar (sampling frequency and duration) and channel count show it is stored at four bytes per sample,
  the streaming projection is 8 times one channel's bytes instead of 12; every other recording projects as before.
  The 145 GiB `nm000276` recording that was refused as too large (about 32 channels, a projected 54 GiB against a 46 GiB budget) now projects at about 36 GiB and fits.
  Workers also sample `RssAnon`,
  and the "under-reserved" warnings compare the reserve with anonymous memory instead of resident size,
  which includes the scratch memmap's file-backed pages
  (on `nm000276` sub-48 the anonymous memory held at 6.2 GiB while the resident size passed 10 GiB).
  A recording refused before this change stays refused until it is converted again.

### Fixed

- **A real local account later in a text is now found even when a generic one comes first
  (#1737).** The local-user-path rule examined only the first home path in a text, so
  `/home/user/project` before `/Users/erin/data.csv` ended the check at the generic account and
  the real one went unseen. Every path is now examined, with the same single `review` finding
  per text. The upload preflight, the fleet scan and the identifier screen all share the rule, so
  a dataset that was reported clean only because of that ordering can now carry a finding.

### Deploy coupling

- The Zarr changes reach `hallu` only when its clone of this repository is updated: the hourly cron runs the clone's `hallu-zarr.sh`, and the clone is refreshed by a run that gets a lock.
  The drain that was converting `nm000276` before this release holds slot 0's lock and runs the old script, so merging does not by itself start the new slots.
  Update the clone by hand (`git -C /mnt/local/zarr-state/nemar-cli fetch origin && git -C /mnt/local/zarr-state/nemar-cli reset --hard origin/main`): that is what its `setup()` does on every run, and the running drain has already loaded its code.
- Register the old drain in the admission ledger before the next tick, so the new slots leave room for the recording it is converting.
  The file is `/mnt/local/zarr-admission-ledger/<driver pid>.json`:
  `{"v":1,"pid":<pid>,"start":<field 22 of /proc/<pid>/stat>,"reservations":{"1":{"ram":<bytes>,"scratch":<bytes>,"paths":["<its scratch directories>"]}}}`.
  The shape matters: a file without `reservations` as an object is taken for debris and deleted by the next driver to look, and the registration silently does nothing.
  The ledger removes the file when the driver exits.
  Without it the slots read the volume as nearly empty while the recording is still growing towards its peak.
- No crontab edit is needed: `ZARR_JOBS=24` is now a ceiling, and the default is four slots of four workers.
  `ZARR_SLOTS=1` restores one drain at a time.
- The ADR number 0101 is also claimed on the publication-review epic branch (`feature/issue-1726-epic-publication-review`), which renumbers when it merges.

## 0.10.17 - 2026-10-13

The website's server-side requests are counted per visitor instead of as one client, which is
the fix for the `/discover` 429 errors (#1709), together with a rate limiter whose windows no
longer slide, a modality filter that matches a whole token, a corrected check before an
administrator approves a pull request, a weekly drift check that can finally file its
issue, and an upload step that no longer re-reads tracked files of 1 GiB or more through
git-annex's filter process. The automated review of dataset pull requests stays off in
production, as in 0.10.16; its first live run passed on dev on 2026-10-12, with a throwaway
pull request to an exemplar dataset. There is no migration and no new secret. Counting per
visitor needs a second deploy: the website must be promoted to production after this release
(see Deploy coupling), while the fixed windows and the higher cap help the shared pool at once.

### Changed

- **The parity test for `run-pr-review.yml` now runs in CI against the deployed copy (ADR 0092).**
  The workflow reached `nemarDatasets/.github` `main` on 2026-10-12 (commit `fe7f821a`), so the
  `unit-pure` job's sparse checkout of that repository lists it beside `onboard-openneuro.yml` and
  sets `NEMAR_PR_REVIEW_WORKFLOW_LIVE` to it. Until now the test skipped in CI, because there was
  nothing to compare. With the variable set, a missing deployed copy fails the test, and so does a
  deployed copy that differs from `.github/dataset-workflows/run-pr-review.yml` by a single byte.
  A change to either copy now has to be deployed to the other in the same step, as it already
  had to be for the onboarding workflow. Step 3 of ADR 0092's "Before it is switched on" is done.

- **The anonymous per-IP cap is 1000 per window, up from 500 (ADR 0098).** It stays at 1000
  because the authenticated token cap is 1000 and a token holder must not be limited more
  strictly than an anonymous caller. `/mcp` shares this bucket, so its ceiling doubles with it.
- **Rate-limit counters are fixed windows (ADR 0099).** The counter used to rewrite its record
  with a fresh full minute on every allowed request, so the window slid, and a pool that never
  went quiet for a minute was refused for about a minute after every `cap / rate` seconds,
  whatever the cap; that is most of the 40 percent in #1709. The record now carries the window's
  end, a block ends where the window does, `Retry-After` is the seconds left and
  `X-RateLimit-Reset` is the window's end. One read, write and refuse path serves every bucket,
  including the data-plane miss budget, the private-grant budget and the observe-only path. A
  fixed window can admit up to twice a cap across a boundary, so the strict sign-in bucket can
  pass up to 20 requests across a boundary instead of 10; ADR 0099 accepts that, because the
  sign-in routes also limit per email.
- **Every answer says how the caller was identified, and browsers can read the headers (ADR
  0098).** `X-RateLimit-Caller` is `edge`, `site` or `unattributed` on every answer, including
  the admin-bypass answer and the private-grant refusal; `X-RateLimit-Bucket` values are
  unchanged. The rate-limit headers are exposed to browser callers on the nemar.org hosts and
  are kept on handler responses.
- **Limiter logs name who and where, once per window (ADR 0098).** Cache-fault lines are keyed
  by bucket kind, phase and error class, say how long ago the previous line was, and speak again
  at the 11th, 101st and 1001st call so a burst shows its size. Refusals are logged once per
  window per caller source, a caller identified by an address is named by source and reason and
  never by value, and token buckets write no identity line.

### Fixed

- **The website's server-side requests are counted per visitor, not as one client (#1709, ADR
  0098).** The website renders `/discover` and dataset pages on the server, so every visitor
  reached the API from the same few Cloudflare addresses and one per-address bucket was shared
  by all of them; when it filled, visitors saw "Could not load datasets" for minutes. The website
  will now call the Worker through a service binding and send the visitor's address in
  `X-Forwarded-For`. The limiter counts a request that has no `CF-Connecting-IP` and a valid
  first `X-Forwarded-For` address in a new `site-ip` bucket of 2000 per window, under a key a
  public caller can never produce, and `X-Forwarded-For` is never read when `CF-Connecting-IP` is
  present. A binding call with neither header now shares one `site-unattributed` bucket of
  20,000 per window instead of getting a fresh random bucket per request, which was no limit at
  all. The Worker's own in-process requests (an MCP tool reading `index.json`, the Neurobagel
  gatherer) are not counted by the data-plane counter or its miss budget, and are counted by
  their headers everywhere else. A forwarded visitor also gets their own ten sign-in requests
  (the address half of #1354). The strict, data, token and Neurobagel caps, the admin bypass
  and the development bypass are unchanged. To be honest about the number: a default Discover
  page costs 11 API calls (about 180 views per window) and the largest page the website can
  render costs about 101 (about 19 views), so capping what one page hydrates is the website's
  to decide. **Per-visitor counting waits for the website's promotion to production;** the fixed
  windows and the 1000 cap apply to the shared pool as soon as this Worker is released.
- **A stalled Cache API can no longer hang a request, and a failed cache write no longer demotes
  an admin (ADR 0098).** Every wait on the cache is bounded at 500 ms and fails open, including
  deferred writes and body reads. An admin the database had just confirmed keeps the admin
  bypass when the cache write fails or stalls, and a damaged cached admin flag is read again
  from the database and logged once per window.
- **The weekly summary.json drift check can file its issue.** The job has no checkout, so `gh`
  had no repository to act on. Of the 20 scheduled runs on record (the first on 2026-06-01), 19
  failed in the step that opens the issue and 1 in the step that reports a broken coverage
  endpoint, so no drift issue was ever filed and the one outage it should have reported went
  unreported. The job now names its repository. The label step creates the `drift` label if it
  is missing and no longer hides its errors; a failure there is visible in the log but does not
  stop the job, because a label that really is missing still fails the step that files the
  issue. Each existing-issue lookup is retried three times, five seconds apart, and still fails
  the step after the third failure instead of reading an error as "no issue", which would have
  filed a duplicate every Monday. A lookup also keeps only an issue whose title starts with its
  own prefix, so the probe-broken and report-broken issues are no longer taken for the drift
  issue. The backfill of 2026-10-12 cleared the 96 of 1303 versions that had no `summary.json`,
  so the first corrected run is expected to file nothing; dispatch the workflow once from
  `main` after the release to confirm that the job runs green. **This takes effect when it
  reaches `main`:** scheduled workflows run from the default branch, and this change targets
  `dev`.
- **The nightly dev-suite issue no longer files a duplicate when its lookup fails.** The same
  `|| true` pattern read a failed lookup as "no open issue", and the label step hid a real
  failure behind "already exists". The lookup is now retried three times and fails the step if
  it still fails; the label step warns in the log instead of going silent.
- **A test fails on a workflow `gh` call that has no repository, and CI runs it on a workflow-only
  pull request.** `test/workflow-gh-calls.test.ts` checks every workflow the repository ships, `.yml`
  or `.yaml`, and the per-dataset templates for a `gh` call with no checkout, `GH_REPO` or
  `--repo`, a swallowed issue lookup, a lookup in a step that does not stop on error, and a
  swallowed label create. A pull request that edited only a workflow used to run no job at all.
- **The `modality` filter matches a whole modality, not a substring (#1711, ADR 0032
  amendment).** `GET /datasets`, `GET /datasets/search` and the MCP `search_datasets` tool
  matched `LIKE '%eeg%'` over the comma-joined modality list, so `modality=EEG` also returned
  datasets that were intracranial only (`ieeg`), and a `%` or `_` in the value matched every
  row or any character. The filter now matches a whole token, ignoring case, and a space
  inside a token is part of it. **A partial name no longer matches:** `modality=ee` and
  `modality=mot` used to return datasets and now return nothing; use the full name (`eeg`,
  `motion`). A comma-separated value matches a dataset holding any of its tokens (it used to
  match only a list that held them adjacent and in stored order). A value that names no
  modality, such as whitespace or a bare comma, matches nothing. **At most 32 distinct
  modalities may be named in one request**; more is a 400 (a refused tool call on MCP) rather
  than a truncated list. Result counts for `modality=eeg` drop to the datasets that hold an
  `eeg` token, which is the count `GET /datasets/facets` reports. `task` and `author` are
  still substring filters. Adjacent fix: `GET /datasets/search` now sends `Cache-Control:
  no-store` on every response; it sent no `Cache-Control` at all, including on its 400s, which
  `GET /datasets` already sent as `no-store`. No migration and no deploy coupling.
  The CLI help, the MCP schema text and the OpenAPI description for `modality` say so too.
  To match both EEG and intracranial datasets, pass `eeg,ieeg`. An empty `modality=` is still no
  filter. A `modality` value of 49 or more characters used to return 500, because of D1's 50-byte
  `LIKE` pattern limit, and now matches nothing.
- **`nemar admin pr-reviews approve --merge` and `y` in `next` no longer approve a pull request
  they then refuse to merge (ADR 0093 amendment).** Both approved first and read GitHub's
  `mergeable_state` afterwards, and `y` was offered for every state but `dirty` and `behind`, so a
  pull request the automated review holds (its check is not required, so GitHub is expected to
  report `unstable`: a check or status that is not required is not passing or has not reported) was
  approved and left unmerged. The state is now read before anything is written, and again just before
  the approval is written: unless GitHub says `clean` (asked again while it says `unknown`; an
  unreadable or unrecognised state, a moved head and a pull request no longer open are not clean),
  nothing is approved or merged, the state or the failed read is named with why it blocks, and the
  way forward is given (approve without `--merge` for a state that will not clear, run the command
  again for one that may or whose head changed; in `next`, `s` skips it and a fresh run looks again).
  The second look narrows the window to one request and does not close it: GitHub has no
  approve-and-merge call. `y` is not offered for such a pull request, `--force` does not reach it,
  and `approve` without `--merge` is unchanged. The "clean only" rule itself is unchanged. A
  repository whose protection required an approving review would read `blocked` before the approval
  and is now refused; neither the ruleset applied to published datasets nor the classic protection on
  the four legacy repositories requires one.
- **A Cache API that keeps stalling no longer costs every API request half a second (#1715,
  ADR 0098 amendment).** Every rate-limiter wait on the cache was bounded at 500 ms with no
  memory, so while the cache stayed stalled each request paid the bound in each place it used
  the cache, the website's server-side renders included. Each Worker isolate now keeps a small
  breaker: three stalls within 60 seconds open it, an open breaker skips the cache at once for
  10 seconds, and then one probe closes it when the cache answers. Fail-open is unchanged: a
  skipped call is treated as a stalled one was, the request is served and not counted, and
  nothing is ever refused because of it. Counting can stay off on an isolate for up to 10
  seconds after the cache recovers. Skips are logged in the existing fault line as
  `CacheSkippedError`, and opening and closing each have a rate-limited line. No migration and
  no deploy coupling.
- **The rate limiter's observe-only warning no longer logs a reversible hash of the caller's
  address (#1713, ADR 0098 amendment).** Its `ipHash` field was a plain SHA-256 of the address
  (or of `site:<address>`), which anyone can reverse for an IPv4 address by trying every
  address. It is now an HMAC-SHA-256 under a key derived from the existing `ENCRYPTION_KEY`
  secret with HKDF, so it still tells one caller from another but a reader of the log cannot
  recover the address. A Worker without `ENCRYPTION_KEY` leaves the field out. The field keeps
  its name; its values change, so a pseudonym logged before this release does not match one
  logged after. No new secret, no migration and no deploy coupling. The same unkeyed hash is
  still stored with sessions and the device sign-in audit; that is tracked in #1733.
- **Tracking no longer leaves data files of 1 GiB or more for git to re-read through
  git-annex filter-process (#1704, ADR 0100).** `git annex add` stages an unlocked file without
  stat data, so the save, the first `git status` afterwards and the next upload's add each
  streamed it through `git-annex filter-process` again, and the add's check of files already in
  the index read each one twice. For data files of 1 GiB or more the tracking step now records
  the stat data with `git add --refresh` through git-annex's per-file clean filter, which
  answers from its inode cache without the file's content being sent. `filter.annex.process` is
  out of the repository's configuration only for one chunk of 100 paths at a time, under
  git-annex's own `filter.annex.process-temp-disabled` marker, and only when no other filter
  process (an empty one included) is set in any scope; it is put back after each chunk, on
  SIGINT, SIGTERM and SIGHUP, and at the start of the next upload, and a configuration that
  cannot be put back fails the step. Files under 1 GiB are tracked as before, so after a save
  that took the 1 GiB skip, the next upload still reads each of them twice; trees of many
  smaller files, the common EEG case, keep that cost. Measured locally with the threshold
  lowered to 100 MB so that 200 MiB files were primed, the bytes piped into the filter on a
  second upload to a 1.26 GB dataset fell from 2,517 MB to 1.1 MB; at the shipped threshold
  those files are not primed. Not measured on CephFS.

### Deploy coupling

- No migration, no new Worker secret or variable, and the automated pull-request review stays
  off in production. The keyed log pseudonym derives from the existing `ENCRYPTION_KEY`.
- **Release the Worker first, then promote the website,** so the first binding calls are counted
  in `site-ip` and the keying can be checked. Until the website calls through the service binding
  with `X-Forwarded-For` (nemarOrg/website, merged to `staging`), its visitors keep arriving from
  shared addresses and the `/discover` errors depend on the 1000 cap and the fixed windows
  alone. The order is not a safety gate: 0.10.16 counts a binding call by its raw
  `X-Forwarded-For` in the old `ip` bucket (cap 500, sliding), per visitor, so promoting the
  website first would be safe and only the website's own first-call check would warn.
- The keying cannot be read from the website's logs or from a browser: the website logs
  `remaining` once per bucket kind per isolate, and its proxy forwards no rate-limit headers. To
  check it before promoting the website, make calls for one visitor and one other from a
  throwaway Worker bound to `nemar-api` through a service binding (`X-Forwarded-For` set to
  reserved documentation addresses such as `203.0.113.201` and `203.0.113.202`), delete the
  Worker afterwards, and expect `X-RateLimit-Bucket: site-ip` and `X-RateLimit-Caller: site`, a
  first `X-RateLimit-Remaining` of 1999 that falls overall across six or more calls a second or
  two apart (the count is kept per data center, so an occasional repeat or small rise is
  normal), and the other visitor starting at 1999. The `[rate-limit] counting a request without CF-Connecting-IP by
  its forwarded visitor` line should appear and no "request with neither" warning. #1712 (demote
  that line) stays open until this has been observed.
- The weekly summary.json drift check runs from `main`, so its first corrected run is the Monday
  after this release. Dispatch it once from `main` after the release; it should run green and
  file nothing, because production coverage is 1303 of 1303.
- Check the fixed windows after deploy: `Retry-After` counts down within a window and
  `X-RateLimit-Reset` stays fixed until the window ends (the check ADR 0099 relies on).
- The CLI command reference on docs.nemar.org is regenerated for 0.10.17 afterwards: the
  `--merge` help of `admin pr-reviews approve` and the `--modality` help of `dataset list` and
  `search` changed.
- Watch how often the `[rate-limit] the cache keeps stalling` line appears after deploy; the
  breaker's three constants are the knob, and production stall rates are unknown.

## 0.10.16 - 2026-10-11

Epic #1671 (upload and integrity fixes) reaches `main` together with the automated review of
dataset pull requests and the admin command that works through it, publication requests that
wait for the BIDS check, chunked annex objects that are counted and served, admin account
search and edit, and the end of password sign-in. The automated review ships dark in
production and is on in the dev Worker for a trial; the steps that turn it on are listed under
Deploy coupling.

### Added

- **A pull request to a dataset is reviewed automatically, and the result is a green or red
  check (#1682, ADR 0092).** Once the NEMAR GitHub App is subscribed to Pull request events it
  delivers them to the Worker, which gates them (per-commit dedupe, the contributor tally, rate caps) and dispatches one
  central workflow, `run-pr-review.yml` in `nemarDatasets/.github`. Claude Haiku 5.5 at high
  effort, with no tools, answers three questions: is anything lost, does the revision advance
  the dataset, is the dataset materially better. The Worker derives the verdict from the report
  and from git facts and never reads it from the model; anything that is not a clear pass is
  `action_required`, never green. A contributor with more than 5 rejected pull requests and more
  than 10 percent of their decided ones is paused. Only pull requests whose base is `main` are
  reviewed, forks included, and nothing from a pull request is executed. **Off in production
  until its flag is exactly `1`; on in the dev Worker, which reviews only the datasets dev owns.**
- **`nemar admin pr-reviews` lists, explains and approves dataset pull requests (ADR 0093).**
  `list` (the default) joins one GitHub search of open pull requests to the stored reviews,
  `show <dataset> <pr>` explains one, `approve` makes the approval with the administrator's own
  GitHub login (no Worker code path approves), and `next` walks the queue one pull request at a
  time. `standing` shows a contributor's record; `allow`, `block` and `clear` set or remove an
  override of the tally. It works with the review switched off: a pull request with no review is
  `not_reviewed`.
- **`nemar admin pr-reviews start` reviews the pull requests that were already open (ADR 0092
  amendment).** The Worker reviews on events, and a pull request that was open before the review
  was switched on produced none. `start <dataset> <pr>` and `start --all` (with `--dry-run` and
  `--yes`) ask for one: the Worker reads the pull request from GitHub itself and runs it through
  the same gate, so the flag, the pause and the platform's daily pool still apply, while the
  per-contributor allowances do not hold back a review an administrator asked for by name. It
  also starts again a commit whose review was declined, ended in an error, never reported, or
  was handed to GitHub and not heard from for 30 minutes. A restart that follows an attempt
  which cost a model call counts as a second call against the pool. The redelivery of a failed
  dispatch goes through the same gate.
- **`nemar admin users` finds an account by any field and edits a closed set of fields (ADR 0096).**
  Search matches every word in any text field, ranks an exact hit first and offers close
  matches when nothing matches; `show` and `edit` work by account id, so web accounts without a
  username are reachable. Credentials are never searched or returned. Any administrator edits
  names, affiliation, city and country; changing who can act as the account is for owners only.
- **A publication request made while BIDS validation is still running is reported as waiting,
  not as an error (#1646, ADR 0086 amendment).** The route still records the request as blocked;
  `nemar dataset publish request` now shows it in the info style and exits 0, `publish status` shows it the same way, and a daily sweep releases
  the request when CI passes (or re-blocks it if a submission minimum fails). When the
  readiness check itself cannot run the route answers 503 `ci_check_unavailable`. The CLI says
  whether the requester is emailed, and `nemar dataset upload` names the CI and publish steps
  in its closing output.
- **Chunked git-annex objects are counted as present and served (#1565, #1695, ADR 0064
  amendment and ADR 0095).** A key stored as `-S<chunksize>-C<n>` chunks counts toward
  `data_complete` once its chunk set is complete (`shared/annex-key.ts`, one definition for
  the Worker and the CLI). Every `manifest.json` entry now points at its stable data-plane
  route, which checks the published dataset and version before touching S3, redirects only
  after a plain-object HEAD confirms the size, and streams a complete chunk set with bounded
  memory and single byte-range support. The manifest cache key moved to v2 so no stored
  manifest keeps a direct S3 URL.
- **Uploads survive long copies and large trees (epic #1671, #1642, #1455, ADR 0094 and the
  ADR 0031 amendment).** S3 credentials are renewed during a long server-side copy and the copy
  is verified; annex workers are bounded and validated; resumed uploads are batched by size;
  annex adds are fed paths in NUL-separated batches; the CLI warns when tracking or saving has
  been idle; recorded upload checks are bound to annex keys and to the S3 target. On a large
  tree (1 GiB of annexed data or more) the save skips re-reading files whose size and mtime
  still match the upload plan and puts the skip back on any failure or signal. The annex size
  threshold is 100,000 bytes, as git-annex reads `100kb`, and the CLI's selection is
  authoritative for upper-case data extensions.
- **`nemar` rejects an option an ancestor command would swallow (#1493).** `nemar dataset
  release <id> --version 2.0.0` used to print the CLI version and exit 0, so a scripted release
  did nothing. The pre-pass joins the value to the flag, and rejects a shadowed flag with no
  value or typed before its command.

### Changed

- **Password sign-in is removed (ADR 0097, migrations 0093 and 0094).** `POST /auth/signup` and
  `POST /auth/retrieve-key` answer 410 `password_sign_in_retired` and say to run `nemar auth
  login`; `nemar auth retrieve-key` stays as a hidden stub that exits 1; `bcryptjs` and
  `services/password.ts` are deleted. Every stored `password_hash` is set to NULL (not
  reversible; Time Travel keeps copies for up to 30 days, and exports and the hourly backup until
  they are deleted) and a trigger refuses the
  retired route's insert shape. API keys, `POST /auth/login`, `regenerate-key`, the device flow
  and the web code flow are unchanged.
- **`git init` falls back for a git older than 2.28.** `git init -b main` is tried first; on
  its usage-error status the CLI runs a plain `git init` and points an unborn `HEAD` at
  `main`.
- **Bun is pinned to 1.4.3 in every workflow and in `packageManager` (#1703).**

### Fixed

- **The availability report never creates `main`.** On a dataset that was created but had not
  pushed yet, the sweep's write created `main` as an unrelated root commit and the next upload
  failed after 12 attempts. The write now refuses with 409 when `main` is missing, and the sweep
  only considers datasets that have a version.
- **A git-annex repository no longer records the uploader's login, node and path
  (#1683).** `git annex init` is given a fixed description, and an upload replaces a default one
  left by an older CLI before anything is pushed. The old value stays in the history of an
  already-pushed `git-annex` branch (the back-catalogue is #1399).
- **An imported dataset's first push no longer stops on the source's own repository names.** The
  privacy gate added with #1683 refused any clone whose `uuid.log` held a `user@host:/path`
  description, and OpenNeuro's own repositories carry them (all of 20 older datasets checked, for
  example `root@93184394ac19:/datalad/ds000001`), so `nemar admin import prepare` stopped at the push. Before
  anything of the `git-annex` branch is published, another repository's description is replaced with
  `upstream` and the history is pruned again; this machine's own description is still refused, and the
  message now names the way out.
- **`--verbose` no longer prints a GitHub token.** The credential helper written for a push or a
  fleet clone, and the token `gh` returns for `nemar admin pr-reviews` and the fleet annex policy, could
  reach stderr, which people paste into issues. Only `nemar sandbox` turns that log on today.
- **`nemar dataset download` reports a file the manifest lists and storage lacks as absent.** The data
  plane answers 502 for it; the downloader retried three times and exited 1, where ADR 0005 treats a
  file the archive does not have as a reportable gap. Any other 502 is still a transport fault.
- **A retired command, or a refused `regenerate-key`, no longer asks for a bug report.**
- **A blocked-publication sweep that throws is an error in the audit tally**, not a run with nothing to
  do.
- **`bun run migrations:d1-check`** reads wrangler's catalog around the warning banner it prints when a
  proxy variable is set.

### Migrations

- `0092_pr_reviews.sql`: the review table, the contributor-override table and their CHECKs.
- `0093_clear_password_hashes.sql`: sets every stored password hash to NULL. Not reversible.
- `0094_guard_retired_password_signup.sql`: refuses the retired signup insert and clears any
  hash written between the two migrations.
- `0095_pr_review_attempts.sql`: adds `pr_reviews.attempts` (1 for every existing row), so the
  platform's daily pool counts model calls rather than rows. `bun run migrations:d1-check`
  passes.

### Deploy coupling

- Migrations run before the Worker deploys. The previous Worker serves the old signup route
  for a moment after 0093; 0094 closes that window.
- The CLI calls routes the old Worker does not have (`/admin/users/by-id/:id` and
  `/admin/pr-reviews`), so the Worker must be live before the package is installed.
- **Re-audit chunked datasets after the deploy:** `nemar admin data-integrity-sweep --reaudit`.
  A stored `data_complete = 0` stays 0 until something re-verifies the dataset (ADR 0064).
- **Trying the automated review** takes three steps outside this release: subscribe the NEMAR
  App to Pull request events (Pull requests: write); have the four `ANTHROPIC_*` organization
  variables on `nemarDatasets`; deploy `run-pr-review.yml` to `nemarDatasets/.github` (a change
  there reaches every dataset repository at once, ADR 0020) and wire its parity test with
  `NEMAR_PR_REVIEW_WORKFLOW_LIVE`. The flag is already on in the dev Worker's config, and the
  production Worker forwards events for the datasets dev owns (the `xx09*` datasets and the
  fixture `nm099998`) to it, so a throwaway pull request to a published `xx0999NN` exemplar runs
  the whole chain while production stays dark (`nm099998` is an anonymous deposit and `nm099999`
  is private and production's, so neither is ever reviewed). **Turning it on for real datasets**
  is adding the flag to the production block of `backend/wrangler-sccn.toml`, which ships in a
  later release, after that trial has passed. A pull request that is open at that moment
  produces no event; `nemar admin pr-reviews start --all` reviews those.
- Pages on `docs.nemar.org` that name `nemar auth retrieve-key` need the same edit as the CLI
  messages (ADR 0097): `cli/getting-started/authentication`, `cli/getting-started/quickstart`,
  `platform/api` and the help capture in `cli/commands/auth`. That repository is private.
- The hourly D1 backup (ADR 0004) keeps the password hashes in its git history. Clearing them in
  the database does not touch it; rewriting that history is a separate decision (ADR 0097).
- Do not run `nemar admin fleet key-registration --apply` on a chunked dataset until `git annex get`
  of a chunked key is shown to work (ADR 0064 and 0095).

### Known limitations

- The live model call, the workload identity exchange and a real run of `run-pr-review.yml`
  have not run on GitHub; everything around them is tested against real git, real SQLite and
  stand-ins for the two HTTP services.
- The `NEMAR PR Review` check is not required by any ruleset. Making it required waits until
  the false-fail rate is known.
- Manually redelivering an older commit's event makes it the latest and the newer commit's
  claim is refused; both end as "push again" (ADR 0092, accepted risk).
- Part of #1455 is addressed here and the issue stays open: acceptance against a real upload
  (files over 1 GiB, authenticated S3, a final save on NFS) and the persistence of the idle
  warnings are not settled. The S3 credential renewal and the multi-batch copy have no automated
  test against a real bucket (the loopback test was removed); run one real upload to a dev dataset
  before relying on them.
- Chunked files are served by the Worker from a stream, and workerd may drop the hand-set
  `Content-Length`; the chunk listing is bounded to 512 objects per backend and size. Read a chunked
  sample from staging before announcing it (ADR 0095, known limits).
- A recorded publication request whose latest BIDS run ends `cancelled`, `timed_out` or `skipped`
  stays waiting until another run starts, while the CLI says it continues automatically (ADR 0086).
- `nemar dataset update` does not clear stale assume-unchanged flags left by a save killed with
  SIGKILL; `nemar dataset commit` does (ADR 0094).
- Owner edits of an account's email and GitHub handle (ADR 0096, still proposed) do not end the old
  holder's keys and sessions, and the handle is not checked against GitHub.

## 0.10.15 - 2026-10-08

Epic #1610: identifier screening and an in-place scrub of published datasets. A third party
reported that EDF and BDF headers in a published dataset carried name-like strings and a date.
Sixteen datasets were corrected (old bytes deleted, DOIs and version numbers kept, a public
ledger of counts and fixed words per dataset); this release makes sure it cannot start again.

### Added

- **A publication request is screened for identifiers before an administrator is asked
  (#1628, ADR 0086).** The Worker dispatches the `run-identifier-screen` workflow of
  `nemarDatasets/.github`, which reads the dataset and posts a verdict bound to the commit it
  read; the administrator mail waits for it. A direct identifier blocks the request and tells
  the requester; `unchecked` (the workflow did not run, or the scan could not read
  everything) is never treated as clean. `nemar dataset publish status` and
  `nemar admin publish list` show the verdict by its fixed words. An accepted request is
  answered with a neutral four-line notice that names no finding (received; checking
  eligibility; an administrator is notified if every check passes; the `publish status`
  command, #1664).
- **`nemar dataset upload` screens on the uploader's machine first (#1635, ADR 0087).** It
  reads 256 bytes of every EDF and BDF header and the side files within limits, refuses
  direct identifiers (also under `--dry-run`, no override), and asks for an acknowledgment
  that names exactly what was found for anything lesser (`--acknowledge-identifier-preflight`;
  `--yes` never counts). Output is fixed words and counts, never a value or a path. The
  Worker re-screens at publication; what the CLI records is a note, not a verdict.
- **A scheduled sweep re-screens published datasets (#1636, ADR 0088).** Production only, at
  most three dispatches per 30-minute tick (a verdict counts for 28 days), on a cadence that
  does not depend on the verdict (the Actions run list is public). It reports, never repairs,
  files no issue and mails no requester. The weekly admin report (new `identifier_sweep` mail
  category) says what was not screened; `GET /admin/identifier-sweep` shows it on demand.
- **Imports from OpenNeuro are scrubbed in place before the push (#1639, ADR 0089).** Every
  recording header the copy will copy is read first; a header with an identifying string is
  patched in bytes 8 to 168 only, proven, annexed under a new SHA256E key, and the old key is
  retired. Finalize waits for the screen and approves only a clear verdict; a held import is
  not an import failure.
- **Acquisition dates (#1657, #1667, ADR 0090 and 0091).** A day-level acquisition date is a
  review finding that warns and never blocks, with one shared warning sentence shown to the
  uploader, the requester and the administrator. For NEW uploads and imports the date of an
  EDF or BDF header is set to 1 January of its year (the start date and the EDF+ `Startdate`
  slot); an import also sets inline `acq_time` values in scans tables, and an upload edits no
  table. On upload the change is made to the files in the uploader's own directory, after the
  final confirmation and by copy and rename, never in place; a file git tracks or ignores, a
  link, or a file the uploader cannot write keeps its dates and is warned about. Nothing already
  published is changed.
- **Operator tooling for the scrub (#1625 to #1640, ADR 0085).** `scripts/scrub/` (plan,
  assemble, verify, delete-old with batched `DeleteObjects`, Zarr stage, git rewrite and
  verify, ledger) and the runbook `.context/scrub-runbook.md`. It runs from an operator's
  machine only. The Worker does not use it; the CLI bundles three of its helper modules (the
  contract constants and key rules, the annex registry and location-log readers, and the
  ledger file) for the importer (ADR 0089), and none of its stages. Nothing in them runs at
  import.
- **A deterministic scanner and a fleet scan script (#1617).**

### Changed

- **The Zarr converter never writes subject information into a store (#1627).** It refuses to
  convert on a biosigIO that cannot leave it out; `biosigio>=1.2.11` is required.
- **`scrub-tools` CI is a 5-way shard with a gate job of the same name (#1665).** About ten
  minutes instead of 46. It runs only when the scrub toolchain, the scanner files it imports or
  the scrub suites change.

### Fixed

- **A `trial_type` longer than 128 code points is keyed by a digest form (#1660).** Counts
  stay per distinct value; a carried-over index entry is re-keyed at the next merge, so no
  store is reconverted.

### Migrations

None.

### Deploy coupling

- The Worker deploys with the merge to `main`; the npm package follows. The CLI calls routes
  the old Worker does not have, so the Worker must be live before the package is installed.
- `run-identifier-screen.yml` lives in `nemarDatasets/.github` and is pushed separately, after
  this release (the workflow runs `scripts/identifier-screen-ci.ts` from `main`). A workflow
  change there reaches every dataset repository at once (ADR 0020). Until it is pushed every
  publication request ends `unchecked` and the administrators get a "did not run" mail.
- Hallu's converter (cron `ZARR_DRIVER_REF=main`) picks up the new `generate_zarr.py` on its
  next tick and installs `biosigio>=1.2.11,<1.2.12` from `requirements.txt`; setup stops with
  a FATAL line, converting nothing, when the installed version is outside that range. The first
  tick runs the previous script body, which still caps biosigIO below 1.2.11, so it can install
  1.2.11 and then stop at that check; the next tick converts. Nothing is marked failed in the
  queue either way (the converter exits 78 when it cannot leave subject information out, and
  `hallu-zarr.sh` stops the drain on it).
- `nemarOrg/docs` pull request 64 describes all of the above and is merged with this release.

### Known limitations

- The screen reads EDF and BDF headers, JSON keys, tabular columns and file names. FIF,
  BrainVision, EEGLAB `.set`, GDF and other formats are not parsed and are reported as not
  screened, never as clean; images, video and documents are only flagged by file type.
- Datasets that were already public keep their day-level acquisition dates.
- The fleet strip of existing Zarr stores (#1626) and the scan of JSON-decoded strings in
  the scrub verify (#1630) are not in this release.

## 0.10.14 - 2026-10-07

### Fixed

- **Zarr conversion admits recordings against free scratch disk and reclaims what a killed
  worker leaves behind (#1638).** A very large recording could never finish: the conversion
  node's scratch volume filled, workers died with `No space left on device`, and the dead
  workers' scratch stayed on disk, so every recording queued behind them failed the same way.
  nm000276 (40 recordings, 3,031 GiB) stalled at 12 converted for that reason. Memory was not
  the cause. A recording is now charged 3 times its bytes when streamed (2 times otherwise)
  against free space plus what its in-flight recordings hold, minus 10 GiB, re-read every
  round, and one that does not fit yet is deferred rather than attempted. A deferral is neither
  an attempt nor a conversion: it keeps a published store whose index is current, counts as
  not attempted so the queue advances no retry round, and a run that defers everything and
  finds the index unchanged writes nothing to S3. Each recording gets its own memmap
  directory; after a broken worker pool its scratch is deleted, its orphaned `aws s3 cp`
  children are killed, and the free space before and after is logged. A killed worker's
  verdict now lists a full scratch disk among its possible causes, and a pool break warns
  about it, so a full volume is no longer read only as out of memory.
- **`generate_zarr.py --check-env` and a single settings check per run (#1638).**
  `hallu-zarr.sh` validates the `ZARR_SCRATCH_*` settings once before it dispatches anything,
  so a typo stops the run with the queue and D1 untouched instead of posting `failed` and
  burning an attempt for every dataset the drain visits.

### Known limitations

- The 3x factor is the measured float32 peak plus margin, so an int16 source can still hit
  `No space left on device`; this narrows the risk, it does not remove it.
- A recording that can never fit is still re-queued hourly (a metadata clone and the
  start-of-run signal, no publish), and its `ready` callback restamps `zarr_converted_at`.
  The start-of-run signal sets the dataset pending again each hour, and each `ready` callback
  clears its recording-stats stamp so that sweep picks it up again. An `unchanged` webhook
  status and a `scratch_deferred` field are the follow-up.
- nm000276's largest recording is charged about 532 GiB, and admission also keeps 10 GiB of
  headroom, so it needs about 542 GiB free with nothing else running and stays deferred until
  then. With `ZARR_SCRATCH_STREAM_FACTOR=2.9` it is charged about 514 GiB and needs about
  524 GiB free.

### Migrations

None.

### Deploy coupling

Merging to `main` makes the Hallu converter (the Zarr conversion host, cron `ZARR_DRIVER_REF=main`)
run this code on its next tick. The only other deploy-relevant changes are the versions:
`backend/package.json` moves, so the backend redeploys unchanged, and the root `package.json`
moves from 0.10.13 to a `0.10.14-devN` pre-release, so the merge also triggers `auto-tag.yml`,
which strips `-dev`, tags `v0.10.14` and publishes the identical CLI to npm as a new version.
A dataset already stuck on scratch space converts again only when it is queued:
`hallu-zarr.sh --dataset <id> --requeue done --execute`.

## 0.10.13 - 2026-10-05

### Added

- **NEMAR records for Neurobagel's federated search (epic #1586, ADR 0081 to ADR 0084).**
  [Neurobagel](https://neurobagel.org/) searches participant-level information across
  archives that each run a node. NEMAR now converts what its data plane already serves into
  Neurobagel records and serves them to a stock Neurobagel node, which pulls them. The
  parts, in the order data flows through them:
  - **One pure transform (`shared/neurobagel/`, ADR 0081).** It turns `metadata.json`,
    `participants.tsv` and `participants.json` into graph-mode JSON-LD, a Neurobagel data
    dictionary, a dataset description and a counts-only report. Identity comes only from
    `metadata.json`, and the transform refuses any input whose `anonymous` is not exactly
    `false`. Identifiers are version 5 UUIDs under one committed namespace, so they never
    churn between runs; the vocabulary is a pinned snapshot; output is byte-stable and
    validated before it is returned. A fact the rules cannot establish is left out and
    counted, never guessed. Only `eeg` and `meg` map to an imaging modality, because
    Neurobagel's vocabulary has no other. A column named `sex` is read as sex; a column
    with any other name is read as sex only when the dataset's own `participants.json`
    description says sex and does not mention gender (#1609), and numeric codes are never
    read without a reviewed annotation.
  - **Reviewed annotations (`shared/neurobagel/curation.json`, ADR 0083).** A strict,
    content-pinned file keyed by dataset id for what the automatic rules cannot read
    (assessment columns, group labels, a few sex and age columns). Terms come only from the
    pinned vocabulary, an entry applies only to the exact table it was reviewed against,
    one that no longer applies is skipped whole and the variables it names are withheld
    with a flag, and a dataset with an entry is never converted without it. Every entry
    records its source and reviewer. Twelve ship: six written and reviewed by the author,
    and six reused from annotations the Neurobagel community published for OpenNeuro
    datasets (MIT license), which are marked as not reviewed by NEMAR beyond the loader and
    binder checks.
  - **One eligibility predicate (ADR 0084).** A dataset is federated only when it is
    public, published and not anonymous, and is not withdrawn, deleted, tombstoned, a
    sandbox, a fixture or an exemplar. OpenNeuro mirrors (`on` ids) are included on
    purpose. The predicate is one list of named terms compiled to SQL and TypeScript from
    the same source, decided from the D1 row, and re-checked at every read.
    `anonymous: false` in the gathered metadata is a second, independent guard; its
    disagreement is an audit-log finding and writes nothing.
  - **A writer that never blocks a flow (ADR 0084).** A hook on publication and import
    callbacks (fire-and-forget through `waitUntil`) and a production-only daily reconcile
    on the existing 03:00 tick write each dataset's artifacts, then that dataset's entry
    in `index.json`, to a new private R2 bucket (binding `NEUROBAGEL`). A dataset is
    skipped when its fingerprint matches (row fields, latest version, manifest ETag,
    curation entry, transform version, vocabulary pin). The writer is **off unless
    `NEUROBAGEL_WRITER_ENABLED` is `1`**, counts its D1, R2 and HTTP operations at the
    bindings, stops with headroom, and defaults to 10 datasets a tick
    (`NEUROBAGEL_RECONCILE_MAX`, at most 50; a call is capped at 50). Measured: about 22
    operations for a rewritten dataset, 3 for an unchanged one. A dataset that stops being
    eligible leaves the index before its artifacts are deleted.
  - **A read route for the node.** `GET /neurobagel/index.json` and
    `GET /neurobagel/<name>`, behind the `NEUROBAGEL_READ_TOKEN` secret (a deployment
    secret, not an account credential). It answers 401 without the token, 404 for any
    name that is not an artifact of an eligible dataset, re-checks eligibility on every
    request and serves the index without a dataset that is no longer eligible. Every
    answer is `no-store` and served directly, never as a redirect.
  - **Admin surface.** `GET /admin/neurobagel/status`, `POST /admin/neurobagel/regenerate`
    (dry run by default) and `POST /admin/neurobagel/verify`, and the matching
    `nemar admin neurobagel status|regenerate|verify` commands. `status` and `verify` exit
    0 when healthy, 1 on an alarm and 2 when the answer could not be determined.
  - **A daily verification sweep (production only, reports and never repairs).** It checks
    the store against the predicate (residue, and datasets eligible but missing for 48
    hours), probes the node (`NEUROBAGEL_NODE_URL`), reads the registration state
    (`NEUROBAGEL_FEDERATION_URL`) and compares Neurobagel's release tags and vocabulary
    against the pins. Verdicts are `healthy`, `alarm`, `unknown` and `unchecked`, following
    ADR 0053 and ADR 0054: a check that could not run is never healthy, and a heartbeat is
    written even when the sweep throws. A new section of the weekly import report carries
    counts only. The anonymity sweep (ADR 0067, amended) gains the invariant
    `neurobagel_store_holds_deposit`: an object for an anonymous deposit in the store is
    an audit-log finding and a `dataset_anonymity` mail, never a GitHub issue.
  - **`session_modalities` in `bids_index` (ADR 0081, rule 6).** The `bids_index` block of
    `metadata.json` gains an optional `session_modalities`, which records which datatypes
    belong to which session (`no-session` for subjects with none). It is additive:
    readers that ignore unknown keys are unaffected, and an existing dataset gains it the
    next time its index is built.
  - **The node's deployment definition (`deploy/neurobagel/`, ADR 0082)** and the tools
    around the transform (`scripts/neurobagel/`: the gatherer, the vocabulary generator,
    the oracle that checks every golden against Neurobagel's own `bagel`, and the
    annotation reuse tool). Nothing in the API depends on the node.

### Deploy coupling

- The release carries a new R2 binding, `NEUROBAGEL`, in `backend/wrangler-sccn.toml`
  (bucket `nemar-neurobagel`; the dev environment has its own, `nemar-neurobagel-dev`).
  A deploy whose binding names a bucket that does not exist fails, so both buckets must
  exist first.
- Nothing federates until the owner opts in. With `NEUROBAGEL_WRITER_ENABLED` absent the
  writer, its hooks and the reconcile do nothing at all; the read route needs
  `NEUROBAGEL_READ_TOKEN` and answers 401 without it; the sweep's node and registration
  checks report `unchecked` until `NEUROBAGEL_NODE_URL` and `NEUROBAGEL_FEDERATION_URL`
  are set. The sweep itself needs no switch and writes only its heartbeat.
- After the writer is enabled, run `nemar admin neurobagel regenerate` once to backfill
  (it is a dry run until told to execute); the reconcile alone takes about 78 days to cover
  every dataset at 10 a tick.
- No D1 migration. Rolling the Worker back is safe: the store is a separate bucket, and
  the 0.10.12 Worker neither reads nor writes it.

### Known limitations

- Neurobagel's imaging-modality vocabulary has only EEG and MEG, so datasets of other
  kinds (intracranial EEG, EMG, NIRS, motion) are federated without a modality: 106 of 776
  datasets at the time of writing.
- Conditional writes and list paging are proven against the R2 simulator, not against
  real R2; the production Worker's timing and subrequest use on the 03:00 tick are
  unmeasured. The soak that follows the release records both.
- NEMAR is not registered with the public federation, and registration is a separate step
  gated on a soak and on Neurobagel's agreement.

## 0.10.12 - 2026-10-02

### Added

- **A session scope and a service-binding entrypoint for the private site (#1577, ADR 0078,
  ADR 0079).** The private site (`private.nemar.org`, which hosts access-controlled
  features) reaches the API through a service binding to a new `NemarApiRpc` entrypoint,
  not over HTTP. It has three methods: `resolvePrincipal` (a private-site session or an
  API key in, the account behind it out, with its live role and status),
  `exchangePrivateGrant` and `revokePrivateSession`. The public API gains exactly one
  route, `POST /auth/private/grant`, called server-side by the website's authorize page
  behind the app session and the NEMAR Origin allow-list. It answers 200 with
  `{ code, expires_in }`, 403 `Origin not allowed` for a missing or foreign Origin
  (checked first), 401 `unauthenticated` without a session, 429 past the per-account
  limit, 403 with the usual inactive-account body for an account that is not active, and
  400 `invalid_request` without a valid `state` (32 to 256 base64url characters). Every
  answer is `no-store`. A third `web_sessions` scope, `private`, is minted by the
  same one-time-grant handoff the docs host uses (a 60-second code, traded once) for any
  active account, not only admins, and lasts 8 hours with no remember-me. Unlike the docs
  handoff it binds the browser that starts a sign-in to the one that finishes it: the
  private site keeps a random `state` in a host-only cookie, the grant stores only its
  hash, and the exchange mints only when the same value comes back. The private site is a
  write surface, so without that an attacker could finish their own sign-in in a victim's
  browser and receive the victim's uploads. Grants are limited to ten a minute per
  account rather than by address, because every sign-in arrives from the website's few
  Cloudflare egress addresses (#1354). Maintenance mode applies to the entrypoint by the
  middleware's own rule: writes are refused in `read-only` and `full`, reads in `full`.
  The entrypoint has no CORS and no rate limit of its own, and any Worker deployed in the
  Cloudflare account can bind it, so the account's deploy permissions are part of this
  API's security and no method takes a bare user id as authority (ADR 0078).
  A method for dataset facts was drafted and left out on purpose, until a caller settles
  how anonymous deposits and archived rows are disclosed.
  `shared/contract/private-site.ts` is the contract the other repositories transcribe.
- **`POST /admin/publish/:id/approve-dispatch` hands a web approval to a workflow (#1578,
  ADR 0080).** Approval is sixteen steps, and S3 Object Lock (step 14, after the
  irreversible DOI publish) works in batches of 100 objects that the caller must keep
  requesting. The CLI loops; the website sent one `{}` and reloaded, so a dataset over
  100 files would stop at `approving` with its DOI public and nothing locked. The route
  (admin only, no body) claims the newest active request with one conditional update,
  records the clicking admin, clears `last_error`, and dispatches
  `repository_dispatch[approve-publication]` to `nemarDatasets/.github`, which runs
  `nemar admin publish approve` on a runner. It writes an `approval_dispatched` audit
  row and answers 202 `dispatched` with `dataset_id`, `request_id` and `resume` (true
  when the request was already `approving`), or 403 `origin_not_allowed` (a cookie
  request needs a NEMAR `Origin`; a bearer key does not), 404 `not_found`, 409
  `not_dispatchable` or `already_in_flight`, or 502 `dispatch_failed`,
  `dispatch_unconfigured` or `dispatch_unconfirmed`. The payload names an environment
  (`production` only for the production Worker, `dev` for anything else including an
  unset value) and never a URL or a credential. A dispatch whose answer is lost (a
  dropped connection, a timeout, or a 5xx from GitHub, which can follow an event it had
  already queued) keeps the lease and writes an `approval_dispatch_unconfirmed` audit
  row, so a retry answers 409 until the lease lapses (up to 15 minutes). Only a definite
  not-sent failure (a 4xx from GitHub, a token that cannot be minted, no credential)
  releases the claim, and it puts the cleared `last_error` back unless a run has begun
  since. The lease gates only this route: a terminal approval is never refused by it.
- **`GET /admin/publish/requests` reports `approval_requested_by`,
  `approval_dispatched_at` and `approval_in_flight` (#1578).** `approval_in_flight` comes
  from the same SQL the claim uses, so a page never offers a button the route would
  refuse. A run is in flight for 15 minutes after its dispatch or its last progress, a
  person's terminal run blocks a web launch, and a run that recorded an error stays in
  flight for a 60-second grace window (longer than the CLI's 10-second retry wait) and is
  stalled after it, so the page can offer Resume without waiting out the lease. Clients
  read the boolean and must not hard-code the minutes.

### Changed

- **A web approval is attributed to the admin who clicked, while their run is live
  (#1578).** The orchestrator reads `approval_requested_by` from the request it acts on
  and, while the time-only lease is live, records that admin in `approved_by`, the
  `dataset_published` audit row and the `notify_user_failed` audit row; the
  `dataset_published` details also keep the executing account as `executed_by`. A run
  that lapsed and was resumed by a different admin at a terminal records that admin, and
  a terminal approval outside a live lease is unchanged. A clicker who has since been
  demoted below admin, revoked or deleted is not recorded: the executing account stands
  in. `POST /admin/publish/:id/approve` keeps its request and response contract; each
  attempt now starts by clearing `last_error`, and the owner-name gate's walk-back to
  `blocked` clears the web claim. Two costs, stated in ADR 0080: a web run that sat
  quiet longer than the lease before its first `/approve` call is recorded under the
  executing key (its `approval_dispatched` audit row still names the clicker), and the
  fork is on the lease, not on who calls, so a person who runs `/approve` at a terminal
  inside a web run's live lease is recorded as its clicker, with themselves as
  `executed_by`.
- **Sign-out, an admin account revoke and the owner soft delete also end the account's
  private-site sessions and grants (#1577).** A role demotion leaves `private` sessions
  alone because `resolvePrincipal` reports the live role on every call, and an API key
  revocation leaves them alone because a private session is never minted from a key
  (ADR 0079 records both).
- **The Worker entry module is `backend/src/worker.ts` (#1577).** It re-exports the HTTP
  app and cron handler from `index.ts` unchanged and adds `NemarApiRpc`, so `index.ts`
  never imports `cloudflare:workers`. `wrangler-sccn.toml` `main` points at it for both
  environments.
- **The deploy workflow smoke-tests the private grant route on both environments
  (#1577).** After `/health` reports the new version, an anonymous
  `POST /auth/private/grant` with an allowed Origin must answer 401. A network error, a
  5xx and a 404 are retried, up to three attempts, because a request can land on an edge
  still serving the previous version for a few seconds; any other answer, or a 404 on the
  last attempt (the route is missing from what shipped), fails the job and prints the last
  response's headers and body. In maintenance mode every POST is a 503 and the check
  warns instead of failing.

### Security

- **Revoking an API key ends the account's docs sessions on every path (#1577).** A docs
  session can be minted from an API key (`POST /auth/docs/cli-session`), and two paths
  that revoke keys did not end it: an owner revoking a user's key
  (`DELETE /admin/users/:username/keys/:id`) and the key-regeneration confirmation link
  (`GET /auth/confirm-key-regeneration`). The docs session kept reading `/admin/*` for the
  rest of its fifteen minutes. Both now run the same best-effort cascade as self-service
  revocation, and it also runs when a by-id revoke loses a race to a concurrent one,
  whose own cascade may be the one that failed.
- **`optionalAuthMiddleware` no longer identifies an account from an expired API key
  (#1577).** Its private copy of the key lookup had no `expires_at` predicate, so an
  expired key still resolved to its account on every route that reads the caller
  optionally (`GET /notices`, the catalog reads and the manifest reads). It now shares the
  one lookup the rest of the API uses, still without the `last_used_at` write, so those
  routes stay pure reads. Such a key is now anonymous there: `GET /datasets?mine=true`
  and a non-public `GET /datasets/:id` answer 401 "Your API key was rejected". No
  `INSERT INTO tokens` in the backend sets `expires_at` today, so this closes a latent gap
  rather than one a live key could hit.

### Fixed

- **A failed logout revoke names the account in the log (#1577).** The batch is
  all-or-nothing, so the account id is what an operator needs to finish the job by hand.
- **The docs-session cascade after a key revoke names the account in its log (#1577).**
  The line is now `[docs-auth] failed to cascade key revocation into docs sessions for
  user <id>` (it was `[auth-keys] failed to cascade revocation into docs sessions`), so
  update any log search that matches the old text.

### Migrations

- `0089_private_site_sessions.sql` rebuilds `web_sessions` to widen
  `CHECK (scope IN ('app', 'docs'))` to include `'private'` (SQLite cannot alter a
  `CHECK`), and adds `private_grants` with a required `state_hash`. Every row and column
  is copied across and the two existing indexes are recreated, plus two new ones (a
  partial `idx_web_sessions_private_scope` and `idx_private_grants_expires`).
  `_rebuild_guard` aborts before the `DROP` if the copy is short or altered, provided the
  runner stops at the first failed statement: that holds for `wrangler --local` and
  Miniflare and is unverified for the remote apply. This is the one migration in the
  release that is not additive. Cloudflare does not document the remote apply as atomic,
  so the file's header records the window (a stop between the `DROP` and the `RENAME`
  leaves no `web_sessions` table, with every row safe in `web_sessions_new`, which must
  then be renamed, never dropped) and the recovery: D1 Time Travel to the start of the
  workflow's migration-apply step with the previous Worker redeployed first, or the
  remaining statements by hand, including the `d1_migrations` insert and the scratch
  table cleanup that the header spells out.
- `0090_approval_dispatch.sql` adds two nullable columns to `publication_requests`,
  `approval_requested_by INTEGER` and `approval_dispatched_at TEXT`, with no backfill and
  no index. It is additive, so rolling the Worker back is enough: the 0.10.11 Worker never
  reads either column, except that `GET /admin/publish/requests` returns both raw (its
  `SELECT pr.*`) and has no `approval_in_flight`, and its `/approve` does not attribute a
  web run to the admin who clicked.

### Deploy coupling

- Migration 0089 rebuilds `web_sessions` on production, the table every sign-in reads.
  Record a D1 Time Travel bookmark before the release; the migration's replay test
  asserts that every session row survives the rebuild.
- Rolling the Worker back to 0.10.11 is safe for the database, but once the private site
  is live it removes the `NemarApiRpc` export and the private site fails closed, so roll
  the private site back first. While 0.10.11 serves, its sign-out and key-revoke paths do
  not end `private` sessions or purge `private_grants`, so rolling forward within 8 hours
  revives the private sessions of accounts that signed out in between.
- The private site, the website's private-site authorize page and the website's
  web-approval button deploy after this release; none is live until then. Existing
  clients see only additive fields on the publish request list, plus the two `Security`
  changes above. The CLI itself does not change (its 10-second approve retry wait now
  comes from a shared constant).
- A web approval dispatches to `approve-publication.yml` in `nemarDatasets/.github`,
  which already exists on its default branch. A dispatch with no workflow would do
  nothing and the page would read "queued" until the lease lapsed.
- A failure inside the workflow before it reaches `/approve` (a missing secret, a failed
  install) is invisible to the backend: nothing is written and the lease lapses on its
  own, up to 15 minutes. So is a refusal inside the orchestrator before its step loop
  (the sandbox, no-repository, dataset-not-found and invalid-repository answers): the row
  is left `approving` with a fresh `updated_at` and no `last_error`, so the page reads
  "running" for the lease. Releasing it on failure is #1582.

### Known limitations

- **A resumed approval restarts S3 Object Lock at page 1 (#1580).** The continuation
  token lives only in the CLI process, so `--resume` or a new dispatch re-locks from the
  first batch. Already-locked objects answer 403 and count as success, so it is safe and
  only slow, but the workflow's job timeout is 350 minutes, so a dataset whose lock phase
  outlasts that cannot finish from the web. Approve a very large dataset from a terminal.
- **`nemar admin publish approve` exits 0 when an approval fails (#1581).** Automation
  cannot trust the exit code; the approve workflow reads `GET /datasets/:id/publish/status`
  back and fails unless the status is `published`.
- **`approve-dispatch` does not validate the dataset id before it claims the lease
  (#1583).** An id the workflow rejects (anything but `nm` or `on` plus six digits, or an
  `xx` id on production) claims the lease, fails in the workflow's Validate step, and
  leaves the website showing the approval as queued for 15 minutes.

## 0.10.11 - 2026-09-30

### Added

- **`data_papers` in `metadata.json` (#1572, ADR 0077).** The served
  `data.nemar.org/<id>/metadata.json` (and the `metadata` block of `page-bundle.json`)
  gains a top-level `data_papers` array: the papers the citation pipeline's judge
  confirmed as the dataset's own data paper, each `{ doi, title, year, venue,
  judge_model }`. `related_identifiers[].relation_type` is still only a hint; this key
  is the verdict, and it is the same one that decides whose citations count toward the
  dataset (nemarOrg/nemar-citations#250 and #251). An absent key means no statement
  (not judged yet); `[]` means judged, with no data paper. An entry can be a deposit of
  the same data (a figshare or Zenodo record), so there is no type field. Datasets
  deposited anonymously are served like any other (ADR 0077 records that decision). The
  daily Worker cron pulls `dashboard.nemar.org/citations/api/data-papers.json` into a
  new `datasets.data_papers` column. The writer is strict: a list over 10 papers or
  4096 bytes, or an invalid DOI, is refused whole, and a refused row clears that
  dataset's stored value rather than leaving a stale claim. A paper ADR 0075 never
  allows as a data paper (a standard, software or umbrella paper) is dropped from its
  list, and a non-empty list that empties this way is refused like any other. A
  duplicated dataset id in the manifest writes nothing, the fetched body is capped at 1 MiB and 5000 rows, and an
  unreachable or malformed manifest is logged and leaves every stored value untouched.
  The raw column is not exposed by `GET /datasets/:id`. A malformed stored value is
  omitted from the served document and logged, never a 500.
- **`latest_version_at` in the catalog (#1571).** The public list, `?mine=true`, the
  degraded fallback list and `GET /datasets/:id` serve the `created_at` of the newest
  `dataset_versions` row (SQLite UTC, `YYYY-MM-DD HH:MM:SS`), or `null` when a dataset has
  no version. It moves only when a version is released (or when an admin repair backfills
  a missing version row), unlike `updated_at`, which every reindex, finalize and DOI
  callback bumps: the 0.10.10 re-enrichment sweep made every
  swept dataset look freshly updated on the website. The website reads it from
  nemarOrg/website#384.

### Changed

- **`metadata.json` reports neuroschema 0.4.1.** The vendored bundle is updated and
  `schema_version` is `"0.4.1"` (was `"0.4.0"`). Consumers that compare the string
  exactly should accept the patch bump. Under the pre-1.0 policy from
  nemarOrg/neuroschema#14, additive optional fields such as `data_papers` are PATCH
  releases and breaking changes are MINOR. The schema sets `additionalProperties: false`,
  so a validator holding a 0.4.0 copy rejects documents that carry `data_papers`; refresh
  the copy. The live contract checks accept a deployed backend one PATCH behind the
  source; the pure tests still pin the exact version.

### Migrations

- `0088_data_papers.sql` adds one nullable column, `datasets.data_papers TEXT`, with
  `CHECK (data_papers IS NULL OR json_valid(data_papers))`. It is additive, so rolling the
  Worker back is enough: the 0.10.10 Worker ignores the column, except that
  `GET /datasets/:id` echoes it as a raw string (`null` until the first cron fills it,
  which is also what the old Worker serves there between the migration and the deploy). It brings the `datasets` column count to 84 of the
  97 ceiling that ADR 0034's budget test pins.

### Deploy coupling

- No dataset serves `data_papers` until the first daily cron after this deploy (03:00 UTC
  in production) has pulled the manifest. The dashboard already publishes it, so the
  first pull fills about 730 datasets, about 340 of them with at least one paper and the
  rest with `[]`. After that the key trails the citation pipeline's nightly run by about
  15 to 17 hours, and `page-bundle.json` can trail longer because its cache may be served
  stale for up to a day.
- The website's "Updated" badge reads `latest_version_at` and deliberately has no
  `updated_at` fallback. Promote website `staging` to `main` only after this release is
  live, or production cards lose the date.

## 0.10.10 - 2026-09-29

### Added

- **News posts (#1551, #1553, #1559).** The API stores and serves short news posts for the
  website (nemarOrg/website#371). `GET /news` lists published posts, newest first (10 by
  default, at most 50), and `GET /news/<slug>` returns one; a draft, or a post scheduled
  for later, answers 404 until its `published_at` passes. Admins create, edit and delete
  posts under `/admin/news`, and upload images with `POST /admin/news/media`: PNG, JPEG,
  WebP or GIF, checked by their leading bytes, at most 5 MiB, stored once under the
  SHA-256 of their bytes in a dedicated R2 bucket and never overwritten.
  `GET /news/media/<file>` serves them with the type their file name implies, a one-year
  immutable cache and `X-Content-Type-Options: nosniff`. Every post write and image upload
  leaves an audit-log row, written with the post change or before the image is stored.
  ADR 0076 records why images live in R2 and dataset bytes stay in S3, and how to recall
  an image uploaded by mistake.

### Changed

- **Dataset enrichment runs on Claude Sonnet 5.5 and reads what each DOI is before
  labeling it (#1549, #1550).** Enrichment, validation and correction move to
  `claude-sonnet-5-5`. The model used to see bare DOI strings, so it mislabeled them in
  both directions: nm000275's own Scientific Data paper was typed `References`, while
  MNE-BIDS, EEG-BIDS and MEG-BIDS were typed `IsDescribedBy` on dozens of datasets. Each
  run now resolves up to 15 DOIs (from the BIDS fields, the existing related identifiers
  and the README) through DataCite and Crossref, and gives the model each one's title,
  first author, year, venue and type. A deterministic guard then demotes known standards,
  software, platform and umbrella papers (the BIDS family, MNE, EEGLAB, FieldTrip, the
  Hierarchical Event Descriptors, OpenNeuro, NEMAR, the Healthy Brain Network program and
  others) from any data-describing relation to `References`, and drops a dataset's own
  `10.82901/nemar.<id>` DOI from its related identifiers.
  The model may write or promote `IsDerivedFrom` only for a DOI that DataCite types as
  `Dataset`; existing `IsDerivedFrom` entries are left as they are. ADR 0075 records the
  rules, and the list must stay in step with nemar-citations' never-anchor list. A
  dataset's `.nemar/metadata.json` changes only when it is next re-enriched (a reindex, or
  a push that changes `README.md` or `dataset_description.json`); a re-enrichment sweep of
  the catalog follows this release.
- **`nemar admin reindex` reports its DOI lookups and warnings, and gains `--json` (#1550,
  #1556).** Single and bulk reindex responses carry `doi_resolution` (`resolved`,
  `unresolved`, `failed`, `skipped`). A lookup that gets no registry answer (429, 5xx, a
  timeout, or the 25-second budget for the whole lookup stage running out) counts as
  `failed` and adds a warning saying to reindex the dataset again; the run still succeeds.
  DOIs past the 15-lookup cap are listed to the model as not looked up rather than left
  unmarked. The summary output now prints each result's warnings, including the DOI-sync
  skip (#1255), which it never showed before. The warning is raised on the reindex path
  only; an enrichment triggered by a push logs failed lookups to the Worker log. The
  enrichment service's own response also lists `demoted_dois` and `self_dois_dropped`
  when there are any; the reindex response does not pass them through. The bulk route
  still has no per-request dataset cap (#1555), so a large reindex is best driven one
  dataset at a time.

### Fixed

- **Zarr: a channels.tsv row that differs from the recording's label only in letter case
  now applies (#1552).** The converter requires biosigio 1.2.10, which matches such a row
  to its channel when the match is unambiguous, so its type and unit are applied
  (nm000110's `Fp1-F7` against the file's `FP1-F7`). The store index reports these
  matches as `units_report.matched_case_only` with at most five examples, rather than
  republishing biosigio's per-channel map, and an index carried forward with that map is
  repaired on its next merge. The engine stamp is not bumped (ADR 0033), so nothing
  requeues on its own: stores converted earlier keep the importer's units until they are
  requeued, and `find_collapsed_channel_stores.py --case-only` lists the datasets whose
  index reports `unmatched_case_only`.

- **Zarr: recordings stored as git-annex chunks convert (#1563).** A dataset uploaded with
  git-annex chunking keeps only chunked object names in the bucket (nm000276 stores a
  100 GB `.eeg` as 94 objects), so every recording failed as an unexplained infra error
  and was retried until `retry_exhausted`. The converter now asks for the plain object
  first, and on a 404 lists the key's chunks, downloads them in order, checks the total
  against the key's size and assembles the file. A bucket with no complete copy is
  reported as `annex_object_missing` for that recording, so the rest of the dataset still
  serves; a dataset whose every recording is missing stays retryable. A 404 is no longer
  retried four times; throttles, 5xx answers and timeouts are retried as before. The data
  plane still builds plain object URLs, so a chunked dataset's files do not download
  through `data.nemar.org` yet (#1565).
- **Zarr: EEGLAB `.set` headers count toward the channel-count gate (#1564).** For `.set`
  recordings the gate had only channels.tsv to compare a store with, so a subject-level
  channels.tsv inherited from MEG recordings (on003645: 404 MEG channels over 75-channel
  `.set` files) refused all 108 EEG recordings. The converter now reads `nbchan` from the
  header of classic MAT and MATLAB v7.3 files without reading the data, and trusts it only
  where it matches what the importer serves; an over-declaring channels.tsv is then
  disclosed as `channels_tsv_count_mismatch` and the store is published. An unreadable
  header falls back to the old, stricter check. The Zarr fidelity sweep accepts a short
  store that carries that disclosure.

### Migrations

- `0087_news_posts.sql` adds the `news_posts` table and an index on
  `(status, published_at DESC)`. It is additive (`CREATE TABLE IF NOT EXISTS`,
  `CREATE INDEX IF NOT EXISTS`), so rolling the Worker back leaves the table unused.

### Deploy coupling

- The Worker binds the R2 bucket `NEWS_MEDIA` (`nemar-news-media` in production,
  `nemar-news-media-dev` on dev), and a deploy fails if its bucket does not exist. Both
  buckets were created before this release.
- Merging to `main` makes the Hallu converter use biosigio 1.2.10 on its next run. Stores
  already published are replaced only when requeued.
- The chunked-object fetch (#1563) lists `<id>/objects/` in the bucket, so the Hallu
  profile needs `s3:ListBucket` on those prefixes; without it a missing plain key answers
  403 and the dataset still ends `retry_exhausted`. nm000276 and on003645 convert only
  when requeued; requeue nm000276 on its own with a low `--jobs`, since its largest file
  is reassembled on the scratch disk (#1568).
- The re-enrichment sweep described in #1550 runs against production after this release,
  one dataset at a time.

## 0.10.9 - 2026-09-29

### Fixed

- **An archive request gives an honest answer for every version (#1539).**
  `GET /<id>/<version>.zip` now applies the size policy (ADR 0012) after the visibility and
  version checks, and before the latest-version check and any S3 request.
  A dataset over 100 GiB or 200,000 files answers 404 with `reason: "archive_skipped"` and
  the skip reason for every version, and a zip left in storage from before the policy is
  never served. Two such zips, of 120 GiB and 109 GiB, were downloadable until they were
  deleted by hand while this release was being prepared, together with two more
  over-policy zips (606 GiB and 102 GiB), 937 GiB in all.
  A version that was never published answers "Version not found" instead of "not the
  latest version", and a D1 database fault while checking an archive answers 503 instead
  of 500. The skip reason now says GiB, the unit it was always measured in, where it said
  GB; a reason already stored on a dataset keeps the old unit until its next skip write.
  A `ready` callback that carries no size no longer erases the recorded archive size.
- **Zarr: a store with fewer channels than its source file is refused (#1535, #1538).**
  Before biosigio 1.2.9, a channel label a recording repeats (CHB-MIT's `T8-P8`)
  overwrote the earlier channel, so every one of nm000110's 686 stores lost channels (22
  of 23 is the commonest case). The converter now requires biosigio 1.2.9, which renames
  repeats the way MNE does, and compares every store with the channel count in the file
  header, not only when `channels.tsv` disagrees. The header comparison applies to
  European Data Format (EDF) and BioSemi Data Format (BDF), BrainVision, and Functional
  Image File format (FIF) recordings; other formats still rely on `channels.tsv`.
  Channels a sidecar row did not match are listed in `units_report` instead of looking
  clean, through four new optional fields: `unmatched_channels`, `unmatched_case_only`,
  `unmatched_raw_label` and `unmatched_examples` (at most 5 examples). Renamed channels
  keep their electrode positions, and `scripts/zarr/find_collapsed_channel_stores.py`
  finds stores published before the fix. Stores already published stay served until they
  are requeued (see Deploy coupling).

### Migrations

None.

### Deploy coupling

Merging to `main` makes the Hallu converter (the Zarr conversion host) use the header gate
and biosigio 1.2.9 on its next run. That run converts only what is queued: a short store
already published keeps being served, and is replaced only by
`zarr_queue.py requeue --status done --dataset <id> --execute`.

## 0.10.8 - 2026-09-29

### Changed

- **Git-tracked files through data.nemar.org are cached (#1494, #1516, #1519).** The
  Worker keeps a Workers Cache API copy of each brokered file (sidecars, `events.tsv`,
  `channels.tsv`) for up to 7 days per data center. The visibility gate and the
  blob-SHA check against the current manifest still run on every request, so a dataset
  that goes private stops being served at once, and a rewritten manifest is never
  answered from a stale copy. Clients still receive `public, max-age=300`. ADR 0066
  records the decision.
- **The `data-ip` limit is 100,000 requests per minute per IP, up from 10,000, and
  cache misses have their own budget of 10,000 per minute (#1516).** A full download
  makes thousands of small requests; only the misses, which reach GitHub, are bounded
  separately. A file already in the cache is still served once the miss budget is spent.
- **The Worker runs with Smart Placement, and trusts a checked manifest for 60 seconds
  (#1494, #1526).** The `nemar.org` zone's traffic is answered from distant data centers
  (a client in Los Angeles was served from Dublin, Manchester and Sydney), so every D1
  read and S3 call crossed an ocean. Placement runs the Worker near its backends. A
  manifest confirmed against S3 within the last 60 seconds is used without asking again,
  and each isolate remembers resolved answers in a 4 MiB memo. Data-plane responses
  carry `Server-Timing` (gate, manifest, cache, upstream). ADR 0072 is amended.
- **`manifest.json` lists plain public S3 URLs for annexed files (#1522, #1529).** Every
  public dataset's objects are publicly readable, so the per-request signature added
  nothing. It made up 8.9 of nm000134's 16.1 MB and most of its ~10 s response, and
  expired after an hour, so a long download from one manifest failed partway. A dataset
  the bucket policy excludes still gets presigned URLs. Field names and order are
  unchanged. The document is cached behind the visibility gate, clients may keep it for
  300 seconds (60 when presigned), and the entry bound is 38,000 for unsigned manifests
  (30,000 when presigned). Code that parsed the `X-Amz-*` parameters or relied on the
  URL expiring must change. ADR 0074 records the decision.
- **Archive zips are named `<id>_v<version>.zip`, and only the latest version has one
  (#1491, #1518, #1521).** A download of `on002718` used to save as `v1.0.0.zip`. The
  backend reads the new name and falls back to the old one until the stored archives are
  renamed. An older version's archive request answers 404 with the latest version and a
  direct-download link instead of a failed download.

### Fixed

- **Oversized datasets no longer get an archive (#1514, #1520).** The size policy (100 GiB
  or 200,000 files, ADR 0012) was checked against a manifest the data plane only serves
  once a version is public, so an unpublished or private version built anyway; nm000284
  (512 GiB) produced a 345 GB zip. The dispatcher and both retry paths now apply the
  policy from the catalog row before dispatching, dispatches carry the size, a stale
  `ready` archive is no longer advertised for a newer version, and a `ready` callback for
  an older version no longer overwrites the latest version's archive fields. The
  workflow half is nemarDatasets/.github#121.
- **The anonymity sweep no longer reports a blinded Funding or Acknowledgements entry as
  naming someone (#1515, #1517).** Those fields reused the author-name placeholder rule,
  so wording such as "Redacted for double-blind review" was reported. Whole-entry
  redaction wording and no-funding declarations are now recognized; a real funder or
  name is still reported. ADR 0067 is amended.
- **Zarr: a FIF recording whose `channels.tsv` over-declares channels is served with a
  disclosure, and non-UTF-8 sidecars are read (#1527).** The channel gate reads the FIF
  header's channel count instead of refusing the store as truncated, and a Latin-1
  `channels.tsv` no longer retries forever.

### Added

- **`nemar dataset download --no-verify` and `nemar dataset get --no-verify` (#1523,
  #1525).** Opt-in: git-annex skips re-hashing each file it receives, a second full read of
  every byte downloaded. The CLI still checks every retrieved file's size
  against its annex key and marks a mismatch unavailable rather than downloaded. The
  default is unchanged, and a run with the flag says on stderr that verification was
  skipped. `--http` and OpenNeuro downloads already verify by size only, so the flag
  does nothing there.
- **Zarr: a reviewed per-dataset declaration for EEGLAB `.fdt` files kept away from their
  `.set` (#1528).** on004306 keeps its `.fdt` files under `derivatives/` with unrelated
  names, so its 15 raw recordings were unconvertible. Each declared pairing is checked
  against the header dimensions and the file size before and after staging, and nothing
  is matched by name. ADR 0073 records the decision.

## 0.10.7 - 2026-09-25

### Fixed

- **data.nemar.org answers datasets with very large manifests (#1502, #1505).** Every
  file, directory and HEAD request used to read the version's manifest whole and parse
  it. nm000281's is 43 MB (102,532 entries), so each request for it ended in
  `exceededMemory` (503) and took the rest of its isolate with it. The data plane now
  streams the manifest through a scanner that keeps only what the request needs: one
  entry for a file, one directory's children for a listing, totals and the BIDS index
  for `metadata.json`. Answers are unchanged. A manifest broken anywhere, even after
  the wanted entry, is still "Version not published", never a partial answer. ADR 0072
  records the decision.

### Changed

- **A version's `manifest.json` is refused with 413 above 30,000 entries.** It presigns
  every entry into one document, so no scan can bound it. The refusal carries
  `listing_url`, the version's `?format=json` listing, to read it through instead. Below
  the bound nothing changes. Every public dataset up to 26,410 files is under it; the
  seven above it start at 45,424 files.
- **The data plane keeps an edge copy of each manifest** and revalidates it with S3
  (`If-None-Match`), so a repeat request pays for a 304 rather than the whole body.
- **The CLI shows a refusal's reason for any status.** For the 413 above, `nemar
  dataset download --http` says it cannot fetch that version, and says to install
  git-annex and download without `--http`. It also shows the listing URL (#1506 tracks
  a `--http` path for these versions).

## 0.10.6 - 2026-09-24

### Added

- **`get_events` filters rows and columns (#1501).** Two optional inputs: `where`, a
  column name to the values to keep (compared as strings, every named column must
  match), and `columns`, the columns to return (`onset_s` and `sample_index` always
  come back). Every answer carries `columns_summary`, each column with its distinct and
  null counts and, when there are at most 50 short ones, its values, computed before
  `where`, so one call with `limit: 1` shows what a filter can ask for. A column the
  recording does not have is refused with the columns it has. For ERP CORE's N170
  recording, faces and scrambled faces with one column is about 10 KB instead of
  220 KB.

### Fixed

- **`get_events` answers recordings of a dataset whose `events.parquet` is large
  (#1499).** A file over the whole-file bound (16 MB or 100,000 rows) used to refuse
  every recording. It now reads only the row groups whose `store_path` statistics can
  hold the requested recording, and refuses only when those are over the bound too.
  nm000132 (ERP CORE, 153,722 rows) answers each of its 240 recordings.
- **The Zarr channel-count gate trusts the recording file (#1481).** It compared the
  converted channels with the BIDS sidecar; it now reads the EDF, BDF or BrainVision
  header's own count.
- **Zarr conversions fail less for memory, and retry what failed (#1484, #1485,
  #1486, #1488, #1489).** Each worker bounds its concurrency and allocator arenas; a
  memory failure is retried alone within the run and logged with the worker's memory
  at that moment; a retry round reconverts only pending recordings rather than the
  whole dataset; admission re-reads the node's available memory as it runs; and
  biosigio 1.2.8 writes each shard once rather than once per channel (110 s to 8.8 s
  and 5.1 GB to 1.8 GB on a 128-channel, 30-minute EDF).
- **Staging's catalog sweeps cover the exemplar fleet (#1497),** so test.nemar.org
  shows those datasets' Zarr tags and viewer filter as production shows the datasets
  they copy.

### Changed

- **The catalog sorts by when a dataset went public (#1478):** its first publication,
  else its publish date, else its creation, one definition read by every date-based
  ordering and filter. Catalog entries gain an optional `first_published_at`, null
  until a dataset is first published and absent from older backends.
- **`read_window`'s `python_browser` recipe leads with eegprep-lean's `read_window`
  (#1487),** which returns physical units with channel labels. It used to lead with
  `open_array`, whose stored digital counts plot as a figure that looks like EEG and is
  wrong. The recipe's `read_index(index_url=...)` needs eegprep-lean 0.1.0.dev2 or
  later.

## 0.10.5 - 2026-09-21

### Added

- **The catalog's whole filter surface is available over the Model Context Protocol
  (MCP) (#1429).** `search_datasets` advertised six filters and accepted thirty-three;
  an assistant could only reach the six it was told about, and a name it invented for
  the rest was accepted and silently ignored, so an unfiltered answer came back looking
  filtered. The parameters are now generated from `shared/facets.ts`, the one place the
  facets are declared, so the tool description and the server cannot disagree. Range
  syntax (`10..20`, `64..`, `..128`) and `include_unknown` are documented per parameter,
  because several facet columns are only partly populated and low recall there is a
  property of the data rather than a bug (ADR 0032). A call is capped at twenty filters
  (#1442).

  The underlying trap is narrowed, not closed: the schema still accepts an argument it
  does not declare and drops it. What changed is that the declared set is now exhaustive
  and generated, so there is far less reason to invent one, and the tool description
  says plainly that an undeclared name is ignored.

- **The top hundred ids of every allocating prefix are reserved for standing test
  fixtures (ADR 0068).** `RESERVED_FIXTURE_FLOOR = 99900`, so `nm099900`-`nm099999` and
  `xx099900`-`xx099999` are never returned by the allocator. Real datasets still
  allocate upward from the start of the prefix; fixtures are assigned downward from the
  top, by name. Reserved means **not allocatable, not invalid**: `isValidDatasetId` still
  accepts a reserved id and every route still serves one.

- **A non-production fixture can be created at its reserved id** (#1437, #1445), behind a
  gate with four separate conditions: not production, an admin caller, an id inside the
  reserved band, and a name on the declared dev-owned list. Each refusal carries its own
  machine-readable `error` code rather than one generic failure, so a caller can tell
  which condition it missed.

- **The read recipe has a browser lane** (#1469, ADR 0070). `read_window`'s `how_to`
  block gained `python_browser`, which names `eegprep-lean` and calls its asynchronous
  interface against the recipe's `array_path`. The lane that was labeled ready-to-run
  Python could not run in a browser, which is where compute runs by default (ADR 0049):
  the synchronous Zarr entry point starts an input/output thread, which Pyodide's main
  thread cannot, and the resulting error names threads rather than Zarr. All three lanes
  now say where they run.

### Changed

- **The standing anonymous fixture moved from `xx099907` to `nm099998`, and the way it is
  protected changed with it.** `xx099907` was an exemplar-band row guarded by a
  per-fixture code gate that made it structurally unpublishable: `isExemplarPublishAllowed`
  refused it server-side, so approving it by mistake was not possible. `nm099998` is a
  reserved `nm` id created through the ordinary anonymous-deposit path, which is the point,
  because the fixture now exercises the mechanism real depositors use rather than an
  exception carved around it.

  The consequence is worth stating plainly for whoever operates this: **there is no longer
  a per-fixture code gate.** An admin approving `nm099998`'s publication request as an
  ordinary, non-anonymous release will de-anonymize it and destroy the fixture
  permanently, exactly as that action would for a real depositor's anonymous dataset.
  Creating it is still heavily gated, by four separate conditions including
  not-production and admin; publishing it is guarded by the same care any anonymous
  deposit gets, and no more. `xx099907` itself is fully retired: no row, no repository,
  and the fleet loader now refuses an `anonymous` key outright.

- **The OSC surfaces can read Zarr chunks cross-origin** (#1466). `*.osc.earth` joins the
  NEMAR web properties on the Zarr host's allow-list. This does not change who can read
  the data, which is anonymous: cross-origin resource sharing is a browser instruction
  about which page may see a response, and a request without it still succeeds for any
  non-browser client. What it changes is whether in-browser code on those surfaces can
  use what it fetched.

### Fixed

- **The manifest canary probed a private repository anonymously** (#1452), so every blob
  it checked read as gone. It now authenticates with the installation token and reports
  a tri-state verdict: `present`, `absent`, or `unchecked`. `unchecked` is logged as
  itself rather than folded into the healthy line, because a run that could not check
  anything still writes a manifest and an operator reading `canary OK` would believe it
  was verified (ADR 0053). An authenticated `absent` seen on a first attempt survives a
  later `unchecked`, so a transient failure on retry cannot erase a real absence. The
  private repository it could not read is an anonymous deposit, which is a public row
  over a private repository by design (ADR 0065).

- **The anonymous exemplar could not take its anonymous release** (#1428), and the
  version identifiers minted during a blind stayed reserved with nothing to complete
  them afterward.

- **Upload's two environment questions are no longer one predicate** (#1445). Allocation
  asks whether this is literally production, and the named-id gate asks whether this is
  not a known non-production environment; they fail in deliberately opposite directions,
  so an unset environment variable cannot cause a real `nm` id to be allocated where a
  sandbox `xx` id was meant.

- **A sweep's SQL and its bind parameters are exported together** (#1445), rather than
  the query being hand-retyped in a test where a transposed parameter could stay green.

### Migrations

None. `0086_publication_request_anonymous.sql` appears in the diff, but only its comment
changed: it had named `version_doi` among the steps an anonymous release skips, which
#1447 stopped being true. No schema statement was touched, and the migration has already
run.

### Deploy coupling

**The Open Science Assistant's NEMAR prompt must ship with this release**
(OpenScience-Collective/osa#425). That prompt told the model `search_datasets`'s filters
are *exactly* the six it listed, that there is no participant-count filter, and to pass
only those six names. All three statements become false the moment this release reaches
production, and the third is the one that does damage: it instructs the model not to use
filters that now work, so a question about channel counts or participant numbers takes a
worse route or is declined, and nothing looks broken.

## 0.10.4 - 2026-09-16

### Added

- **A dataset can be deposited for double-blind review: readable, and not attributed until
  you say so (epic #1406).** `nemar dataset publish request <id> --anonymous` releases the
  data exactly as any public dataset is released -- listed, browsable, downloadable, at the
  ordinary dataset URL a reviewer can be pointed at -- while nothing NEMAR publishes names
  the depositor. The repository stays private, `datasets.authors` carries a blinded label
  rather than real names, `.nemar/metadata.json` is committed with authors, contributors,
  funding, geo-locations and related identifiers stripped, the DOI stays `reserved` with no
  DataCurator and is never harvested, and the catalog projects no owner. When the paper is
  accepted, restore the real `Authors` in `dataset_description.json` and request publication
  again WITHOUT the flag; that is what ends anonymity and publishes the record for real.
  Blind your own files first: NEMAR cannot scrub what the depositor wrote, and the sweep
  below reports what is left rather than editing it.

  Two limits are deliberate and worth knowing before you plan around them. Anonymity is
  available only BEFORE a dataset has ever been published, and the database enforces it:
  migration 0085 adds `first_published_at` and `anonymous` to `datasets` with triggers that
  refuse any row which is both, so the guarantee survives a route that forgets to check.
  Retracting an attribution that is already public is theater -- DataCite is harvested, the
  landing page is indexed, the git history is in every clone -- so publication is a one-way
  door rather than a toggle. And anonymity is toward the public, never toward the archive:
  admin and service reads resolve identity on purpose. See ADR 0065.

  Identity is withheld by the WRITER, not filtered by the reader, which is why the blind
  holds at surfaces a read-time filter would have missed: `datasets.authors` reaches the
  full-text index through a trigger, so a projection filter would have hidden names from the
  API while leaving them searchable. Two leaks that survived the first draft are closed at
  their own sites because neither is reachable from a `SELECT` list -- `GET /datasets/:id`
  served the raw `owner_user_id` beside the nulled username (a stable handle linking one
  depositor's several anonymous deposits), and `?owner=<username>` filtered on the real
  username, confirming authorship without ever projecting it.

- **`nemar admin anonymity-sweep` re-checks every anonymous deposit daily, and reports two
  different kinds of finding without letting one stand in for the other (#1409).**
  `severity: "invariant"` is a NEMAR bug -- repository public, real names in `authors`,
  `first_published_at` stamped, an EZID record that is not `reserved`, an owner projected, a
  Zarr index carrying attribution. `severity: "deposit"` is what the depositor left in their
  own files, addressed to them. The file checks are deterministic on purpose: they do not
  ask whether a string is a person's name, they ask whether a file contains THE DEPOSITOR --
  the real name, username, GitHub handle, email and ORCID iD already in the `users` row
  NEMAR is concealing -- plus any ORCID iD and any email address. No classifier, no
  false-positive budget, and a finding a depositor can reproduce without arguing with it.
  It reports and never repairs, because a disclosure cannot be undone by flipping a flag and
  an automatic fix would destroy the evidence that the guarantee had failed; it writes only
  `sweep_stamps`, and it files no GitHub issue precisely because `nemarDatasets` is
  public-facing. A check that could not run is `unchecked`, never clean. See ADR 0067.

- **The data plane serves a dataset's git-tracked files itself, instead of redirecting to
  GitHub (#1403).** `data.nemar.org/<id>/<version>/<path>` used to 302 metadata files to
  `raw.githubusercontent.com`; it now returns the bytes. That is what makes an anonymous
  deposit readable at all -- its repository is private, so every raw URL 404s for a reviewer
  -- and it removes a third-party host from the critical path for every other dataset too.
  The capability rules are the interesting part: the manifest is the capability list, the
  repository comes from the dataset row and never from the request, the visibility gate runs
  BEFORE the installation token is spent, the cache is keyed by request URL and never by
  blob SHA (two datasets sharing an identical file share its SHA, so a SHA-keyed hit would
  serve a private dataset's bytes to whoever asked second), and a refusal is 404 rather than
  403 because "exists but forbidden" is itself the disclosure. Responses are `max-age=300`
  and deliberately not `immutable`: the bytes are immutable, the authorization is not, and
  nothing purges the edge. A 32 MB per-file ceiling guards against an annex-policy slip; the
  largest git-tracked file measured across the catalog is 283 KB. See ADR 0066.

- **`nemar dataset download` no longer needs git-annex.** A missing git-annex used to be a hard
  exit, which is a poor answer to "I just want the files" when the data plane already serves
  every byte over plain HTTPS. The command now falls back to an HTTP download, announced rather
  than silent, and `--http` asks for it outright. One request to
  `<api>/data/<id>/<version>/manifest.json` returns every file's path, size, checksum and byte
  URL; a bounded worker pool (`-j`, default 4) fetches the selection. A file already on disk at
  its declared size is skipped, so an interrupted transfer resumes by re-running the command,
  and widening `--subjects`/`--tasks`/`--datatypes` later only fetches what is new. The BIDS
  filters mean exactly what they mean on the git-annex path, because both are derived from one
  declaration in `src/lib/bids-filter.ts` rather than two matchers that could disagree; dataset
  metadata is never filtered out, so what lands is still a readable BIDS root. What you get is a
  file snapshot, not a repository: there is no `.git`, so `nemar dataset commit`/`push`/`update`
  do not operate on it, and the command says so. `--update` and `--prune` are refused on this
  path rather than silently doing nothing. Useful well beyond the missing-git-annex case:
  containers, HPC login nodes and CI runners where installing git-annex is impractical.
  Every write is checked against the manifest's declared size, so a truncated body or an
  intercepting proxy's login page is an error rather than a file that looks fine; throttled and
  transient responses are retried with backoff, since most manifest entries fetch from a host
  that rate-limits by address; a transport, authentication or disk fault exits non-zero even
  without `--require-complete`, while content genuinely absent upstream stays a reported state
  (ADR 0005); and the target directory is refused if it is a git repository, holds a different
  dataset, or holds a different version of the same one -- the last because
  `dataset_description.json` is the same length across a patch bump, so resuming across versions
  would skip it and leave a tree that misreports its own version.

- **`nemar admin fleet content-recovery` copies back annexed content the bucket never
  received, and proves every copy (#1396).** Sixteen datasets finalized an import with
  12,039 keys, about 620 GB, for which `s3://nemar` holds no object, so the registration
  sweep could only report them: there was nothing to register. Recovery copies the bytes
  server-side from OpenNeuro's bucket, which means hundreds of gigabytes never pass through
  the operator's machine. A copy is only allowed from a source git-annex itself pinned (the
  S3 version id in `<key>.log.rmet`) or from exactly one distinct upstream object carrying
  the key's size, deduplicated by ETag; a path alone is never a source, because upstream
  rewrites paths and these imports are months old. S3 is asked to compute the SHA-256 of
  what it wrote and it is compared to the key's own hash before anything is registered, and
  an object that does not match is deleted rather than left in the bucket looking like
  content. Recovery writes no location log: `nemar admin fleet key-registration` does that
  afterwards, so one piece of code writes presence claims and it is the one that reads the
  log back. See ADR 0063.

- **`nemar admin docs <path...>` reads documentation pages, including the gated ones, without
  a browser.** `nemarOrg/docs` is private at source and `docs.nemar.org` is the retrieval
  surface, so a checkout is no longer how anyone opens an operations runbook. The command
  trades the stored API key at `POST /auth/docs/cli-session` for a fifteen-minute, read-only,
  documentation-scoped session and sends only that onward, so the long-lived key never reaches
  the documentation host or its logs. Pages come back as Markdown on stdout and diagnostics on
  stderr, so `nemar admin docs cli/commands > page.md` yields the page. Pass several paths at
  once: they share one session, which matters because the mint sits in the strict per-address
  rate-limit bucket. There is deliberately no flag that prints the session value, since a
  credential on stdout is one in a shell history.

- **`nemar admin fleet key-registration`** repairs the datasets the bug above already
  published. A fleet sweep of all 802 dataset repositories found 528 of 600 imported
  datasets with zero keys recorded at `nemar-s3`: 720,896 keys sitting in the bucket that
  no clone is told about. Those datasets are not broken for a user -- an imported
  repository carries OpenNeuro's `s3-PUBLIC` remote with `autoenable=true`, so
  `git annex get` still works -- but every clone fetches from upstream, and NEMAR's
  independence from OpenNeuro is not real while its own copy goes unadvertised.
  Presence is established by ONE `list-objects-v2` per dataset with credentials the API
  mints for it, never a HEAD per key: `s3://nemar` denies anonymous ListBucket, so a
  missing key answers 403, and 403 is equally what a private dataset, an expired session
  or a signature with no session token returns. A dataset with any key the bucket cannot
  account for is reported and skipped by default, because that is content which was never
  transferred (#1396) rather than a registration that was lost, and writing the remaining
  registrations would make it look repaired. Both rules are ADR 0061.

- **`nemar download <id>` and `nemar upload <path>` work from the root**, alongside the
  existing `login`/`logout`/`whoami` shortcuts. They are the same commands as
  `nemar dataset download`/`nemar dataset upload`, built from one factory, so every flag and
  every default is shared and the canonical two-word spellings are unchanged.

### Changed

- **`nemar admin --help` and `nemar dataset --help` lead with the commands people actually
  type.** `admin` had grown to 43 subcommands and `dataset` to 21, most of them one-off
  backfills, sweeps run from cron, or git-level escape hatches, and a flat alphabetical list
  gave `nemar admin approve` exactly as much prominence as `nemar admin recording-stats-sweep`.
  Plain `--help` now describes nine admin commands and six dataset commands and folds the rest
  onto a single comma-separated line; `--help-all` still lists everything with descriptions.
  Nothing is hidden in any other sense: a folded command still runs, still completes on TAB,
  and still has its own `--help`. The two lists are declared in `src/lib/help-groups.ts`, and a
  command absent from that file is folded rather than dropped.

### Fixed

- **A brokered git-tracked file now carries a `Content-Length`, and its length is checked
  against the manifest for real (#1419).** The broker asks GitHub's raw host for
  `Accept-Encoding: identity` so that upstream's declared length means what the manifest
  means. The Workers runtime owns that header: it never reaches GitHub, raw gzips anyway,
  and workerd strips `Content-Length` when it decodes. So the deployed data plane served
  every git-tracked file with no length at all, and the documented check that a moved tag
  cannot serve the wrong bytes had never once run in production -- the guard was inert while
  looking present, which is the failure mode worth naming.

  A first attempt set the header by hand and still did not work, which is worth recording
  because it is the same lesson twice: workerd sends a streamed body chunked and drops the
  header, so a length that reaches a client has to belong to a body whose length the runtime
  already knows. A brokered file at or below 8 MB is therefore read, checked and answered as
  bytes, which also makes a mismatch a clean 502 before anything is sent rather than a
  transfer aborted mid-flight. The read is bounded by the manifest's size and cancels
  upstream the moment it is exceeded, because both size gates test the number the MANIFEST
  claims and nothing bounds what GitHub actually sends: draining first would let a retagged
  recording fill a 128 MB isolate. Above the ceiling it degrades to a stream with a counter
  that errors on a short or overrun body: no declared length there, but still no
  wrong-length file that finishes looking healthy. For scale, the per-file ceiling is 32 MB
  and the largest git-tracked file measured across the catalog is 283 KB, so the buffered
  branch is what every real dataset takes.

  One bound worth knowing before relying on it: `Content-Length` describes the ENCODED body,
  and Cloudflare compresses this response for any client that accepts compression. Measured
  on one worker within one second: a default `fetch` negotiated zstd and got no
  `Content-Length` at all, while `Accept-Encoding: identity` got 1414, the manifest's number.
  What changed is that the origin now emits an accurate length instead of none, and an
  honest absence instead of a wrong number when the edge re-encodes. The manifest stays the
  authority on a file's decoded size for every client, which is what `nemar dataset download`
  has always checked against.

- **A brokered file is now checked for being the right bytes, not just the right number of
  them (#1419).** The broker fetches by git REF, not by blob SHA, so a moved tag serves
  whatever is at that path now. A same-size edit -- a BIDS version string bumped, one
  participant ID swapped for another -- passed every length check and was served as a 200
  whose `ETag` named the OLD blob, cacheable for five minutes. Having the complete bytes in
  hand makes the real check affordable: the buffered branch hashes them as a git blob and
  compares to the object name the manifest already records, so `ETag` now means what it
  says. ADR 0066 carries both corrections.

- **The withdrawn-datasets list now records a measured reason per dataset, and six entries
  were wrong (#1396).** It carried one filed reason each, 9 `upstream_403` and 2
  `no_source`, none of it measured per dataset. Trying every key against both routes
  OpenNeuro publishes found that six of the eleven were fetchable by the advertised route
  the whole time they sat private with tombstoned DOIs: `on004148`, `on007816`, `on007987`,
  `on008065`, `on005516` and `on005279`, now `reason: recovered`. Five were reinstated;
  `on007816` had never been published, so it needs a publish rather than a restore. The five
  still-withdrawn entries carry `data_keys_missing` / `data_keys_total` / `data_available` so
  the claim is checkable, and the reinstated ones carry `data_available` alone. A
  `withdrawn: false` flag keeps `withdraw --all` from taking a reinstated one down again, and
  the explicit-id path refuses one too without `--force`. The parser rejects the
  contradictions the shape allowed: `recovered` while still withdrawn, key counts given
  singly, missing above total, and a `data_available` that disagrees with them. A test
  asserts the two halves agree: everything still down is under the 90% threshold, and
  everything reinstated is at or above it.

- **NEMAR lists a dataset only when at least 90% of its DISTINCT ANNEXED DATA KEYS are
  available (ADR 0064, partially superseding ADR 0005).** `dataAvailability` and
  `MIN_DATA_AVAILABILITY` put the rule in one place, next to the presence predicate its
  numerator is defined in terms of, and the import publish gate calls it rather than
  recomputing the ratio. Enforcement of the withdrawal itself is still the operator running
  `nemar admin withdraw`; what ships here is the measurement, the gate, and the list. The denominator is data, never `total_files`: metadata is never annexed
  (ADR 0015), so it arrives from GitHub whether or not one recording survived and pulls every
  ratio toward 100%. `on008017` is missing 4.7% of its tracked files and 21.6% of its data,
  and `on004917` 11.8% against 25.4%, so a threshold on tracked files clears both. A
  metadata-only dataset measures 1 rather than dividing by zero. The threshold is applied only
  after recovery has reported what it cannot get: on 2026-09-15 three datasets that were
  not already withdrawn were under the threshold that morning and whole by the afternoon,
  and six more came off the withdrawn list the same day. A verdict read from a stale
  column would have tombstoned content that exists.

- **A publish-gate shortfall now files a labeled tracking issue (#1396).** The gate
  refuses when the bucket cannot back the keys a dataset's tree names, but its message
  matched no rule in the failure classifier, so the issue on `nemarDatasets/.github` was
  filed with no label and no severity. The gate emits `[nemar-data-unavailable]` with the
  availability figure and the classifier maps it to `data-unavailable`. It deliberately
  does NOT reuse the upstream marker: at that point nothing has established the content
  is gone at source, and recording that unmeasured is what put nine datasets on the
  withdrawn list wrongly. Both copies of the literal are pinned against each other by a
  test, like the upstream marker.

- **`nemar admin fleet key-registration --retract-false-claims` withdraws a claim the
  bucket cannot back (#1396, #967).** The sweep could already see this state -- a key
  recorded at NEMAR's remote with no object behind it, which is what a failed copy leaves --
  but only ever reported the missing content and skipped the dataset, so the false claim
  outlived every run and clones kept being told to fetch bytes we do not hold. The scan now
  names it (`falselyClaimed`), the skip note says how many of the missing keys are advertised
  anyway, and the flag retracts them and pushes. Off by default and deliberately: while the
  content is still recoverable the honest repair is to fetch it, which makes the claim true.
  Used on the 230 keys across `on003574`, `on004475`, `on004917`, `on005571` and
  `on005279` whose anatomical images OpenNeuro removed, verified afterwards by re-reading
  each dataset's location log from a fresh clone of origin. It edits the log and leaves the
  zero-byte objects, which are inert once nothing claims them but still read as damage to a
  size audit.

- **A presence claim NEMAR cannot honor can now be withdrawn (#1396).** `batchSetKeysAbsent`
  is the counterpart to the registration path: a failed copy leaves a zero-byte object
  under the right key name, every check that asks only whether the key exists counts it as
  content (#967), and the registration then tells every clone to fetch bytes we do not
  hold. Where recovery proves the content unrecoverable upstream the claim cannot be made
  true, so the repair is to retract it. The read-back is inverted rather than reused:
  success is the key no longer being recorded at the remote, and the assert-side check
  would have reported every retraction as a failure.

- **Content recovery refuses a wrong-sized source, and can recover a zero-length key
  (#1396).** Finishing `on004624` and `on006136` turned up `.log.rmet` pins that are simply
  wrong about content: a key declaring 0 bytes pinned to 2,075 bytes of the dataset README
  across four separate pins, and a key declaring 6,488,064 bytes pinned to an object one
  32 KiB block longer. ADR 0063's SHA-256 comparison caught both and both copies were
  deleted, so nothing wrong reached the bucket -- but the probe had issued its HEAD and read
  only the exit code, so a readable wrong-sized object counted as recoverable content and
  every apply spent a whole copy to be told no. The source's length is now compared to the
  key's declared size before the copy, on the dry-run path as well as the apply path. In
  both datasets the only tree path referencing the key is an OpenNeuro upload temp file
  committed into the dataset, so this is upstream debris rather than scientific data.

- **A multipart copy runs its parts concurrently (#1396).** Parts are independent
  server-side copies but were issued one at a time, so one oversized key copied at about
  6 MiB/s, hours for a single key, while eight ordinary keys in flight sustain 30 MiB/s. Eight parts now
  run at once and the completed list is still assembled in part order. The byte-range
  arithmetic moved into an exported `multipartRanges`, because that is where this can
  corrupt silently: S3 stitches whatever ranges it is handed, so a gap or an overlap yields
  an object of plausible length holding the wrong bytes, and the multipart path has no
  SHA-256 to catch it.

- **A multipart copy is now proven against its source, not just measured (#1396).** Above
  CopyObject's 5 GB limit the copy carries no SHA-256 to compare with the key, because S3
  refuses `--checksum-type FULL_OBJECT` for sha256, so such a copy passed on its size and
  its pin alone. It offers that whole-object checksum for CRC64 instead, and the copy now
  ASKS for one (`--checksum-algorithm CRC64NVME --checksum-type FULL_OBJECT`) rather than
  hoping S3 attaches it; OpenNeuro's large objects already carry one, so the two can be
  compared directly: an
  equal full-object CRC64 means the copy is the pinned version's bytes rather than any
  object of the right length. Recorded as `crc64-of-source`. It stays a fidelity check
  rather than an identity one, so an unpinned oversized source is still refused. Costs one
  extra HEAD, and only where there was nothing stronger to check.

- **`nemar admin import verify` no longer reports "0/0 object(s) missing" (#1396).** The
  backend answers `complete: false` with an empty expected set when there is no published
  manifest to compare against, which is the right refusal, but the CLI rendered it as an
  incompleteness with a count of zero over a total of zero. `on008003` reported that with
  759 objects sitting in its prefix. It now says the dataset is not verifiable and why, so
  an absent expectation stops reading as a verdict on the data (ADR 0054). Same fix in
  `admin import recover`'s per-target line.

- **Content recovery reads the pins of any path containing a space (#1396).** git-annex
  base64-encodes a metadata value it cannot write literally and marks it with `!`, which is
  what happens to every `.log.rmet` value whose object path holds a space. The parser
  required a literal `#` in the raw token, found none inside the base64, and reported those
  keys as having no recorded source at all: 1,808 pins in `on004148` and 1,378 in `on008003`
  were invisible. It mattered most above CopyObject's 5 GB limit, where an unpinned source
  is refused because a multipart copy cannot carry a SHA-256 -- `on008003`'s two 5.8 GB
  objects read as unrecoverable while both were sitting upstream, readable, at the version
  their own pin named.

- **Content recovery no longer treats a retracted S3 version as a place to copy from (#1396).**
  A `<key>.log.rmet` line marks its value `+` for set and `-` for unset, and the parser read
  the marker as escaping, so a retracted version reached the AWS CLI with a literal leading
  minus. Every one of `ds006110`'s five retractions came back as a bare `InvalidRequest`,
  which read as an upstream defect rather than our own misparse; honoring the retraction
  turns those five into two recoveries and three honest verdicts. The log is now replayed in
  timestamp order, so a retraction written out of position still wins over the entry it
  cancels.

- **An import can no longer finalize with content it never transferred (#1396).** The publish
  gate verified the import MANIFEST against the bucket, and a manifest is what the copy phase
  believed it transferred, so a partial manifest verified cleanly while the tree still
  referenced keys nothing had moved. Sixteen datasets published that way, and the location log
  then told every clone NEMAR had those keys. Finalize now asks the question of the tree: every
  annexed key must have an object at its declared size, or it refuses to register and says how
  many are outstanding.

- **Registering annexed keys no longer reports writes it never made** (#1392).
  `batchSetKeysPresent` ran fifty `git annex setpresentkey` processes at once and counted
  every exit-0 as a registration. They all exit 0; their writes to the shared git-annex
  branch journal do not all survive. An `onboard-openneuro` finalize logged "Registered
  117 files in git-annex", the pushed location log recorded none of them, and the dataset
  was published with a permanent concept DOI. It is now one `setpresentkey --batch`
  process per chunk of 5,000, and the result is read back out of the location log rather
  than inferred from exit codes -- the callers already aborted on a non-zero failure
  count, so they now abort on the truth, and name the keys that are missing.

- **Colored `--help` no longer wraps descriptions about twenty columns early.** Commander
  measures wrap width with `String.length`, which counts the ANSI escapes around a colored
  command name as if they took up columns, so `nemar dataset --help` in a terminal broke every
  description onto two or three lines while the same output piped through `cat` was fine. The
  wrap now runs on the visible text and the color is applied afterwards.

- **Rate limits now apply to the `/nemar` spelling of every route.** The API is mounted twice,
  at `/` and at `/nemar`, and the limiter matched paths against the full request path, so the
  strict per-address floor on the authentication routes (`/auth/login`, `/auth/code/request`,
  `/auth/keys`, the device-flow routes) matched nothing when the prefix was used and those
  requests fell to the general bucket. Both spellings are bucketed alike now. Low impact in
  practice, since Cloudflare's own per-address ceilings and the per-email limit on code
  requests both still applied, and this API is read-only for anyone without a key; recorded
  because it is a real change in how those routes are throttled.

- **An OpenNeuro import no longer leaves motion recordings in the git repository, and
  NEMAR's annex policy now actually governs an imported dataset.** Two separate holes,
  both closed in the import's prepare phase (#1159, ADR 0060). First, a `_motion.tsv`
  under OpenNeuro's ~1 MB bar arrived as a plain git blob and stayed one -- 893 of them,
  675 MB, in `ds007788` alone; those files are now annexed and their content uploaded
  from the clone, and an import that cannot upload them fails instead of publishing a
  pointer with nothing behind it. Second, and previously unnoticed: upstream ships a
  `.gitattributes` whose `annex.largefiles` setting **outranks** the one
  `configureLargefiles` writes, so ADR 0031's policy had no effect on any imported
  repository -- the next motion file added to one would have repeated the original bug.
  The inherited attribute is now replaced by NEMAR's own expression, which the import
  writes and then reads back before continuing: stripping alone would have been worse
  than leaving it, because with `annex.largefiles` set nowhere git-annex annexes
  everything, including the metadata a clone has to be able to read. This is a forward
  fix, so an imported repository does not shrink -- upstream's blobs stay in the
  history it came with. The 600 imported datasets that still carry upstream's
  attributes are tracked in #1374, and `on007788`'s own data migration in #1159.
- **`nemar admin annex-normalize <id>` applies the same fix to a dataset that already
  exists**, which is how `on007788`'s 893 git-resident recordings and the imported
  fleet get migrated. It is a forward fix by construction: a published version
  manifest addresses a git-resident file by its tag-pinned `raw.githubusercontent.com`
  URL, so history is never rewritten and those URLs keep resolving. `--dry-run`
  reports the plan; a clone left dirty by an interrupted attempt is refused rather
  than mistaken for a dataset with nothing left to migrate.
- **A dataset content write now names the branch it means, and a repository pointed at
  the wrong branch is repaired instead of renamed** (#1386). `createOrUpdateFile` left
  `branch` optional and omitted it from the request, so the GitHub Contents API wrote
  to whatever GitHub calls the repository's default branch, while `getFileContent`
  read `main`. Sixteen imported repositories have `default_branch = git-annex` --
  `createRepository` uses `auto_init: false`, so GitHub adopted whichever branch their
  first push happened to carry -- and on fourteen of them the publication
  orchestrator's two DOI writes therefore read `main` and wrote `git-annex`: those
  datasets still advertise OpenNeuro's DOI on `main` while NEMAR's concept DOI and its
  README badge sit on a branch nothing reads. Writes now default to `main` like reads,
  and the two publication sites name it explicitly. `ensureMainBranch` also stops
  renaming in the one case where renaming is wrong: when `main` already exists the
  repository is merely pointed elsewhere, so the default moves to it; renaming stays
  for the case it was written for, a dataset branch actually called `master`.
  The fourteen datasets were then repaired with
  `scripts/repair-doi-metadata.ts`, which applies the same rule against main's
  current content rather than copying June's stranded blobs: `DatasetDOI` became the
  concept DOI, the OpenNeuro DOI moved to `SourceDatasets`, and the badge went to the
  top of `README.md`. Two of the sixteen are absent from the catalog and were skipped
  rather than guessed at. Each repair was confirmed by reading `main` back, and all
  fourteen BIDS validations passed afterwards. The script requires **two** witnesses
  to agree before it writes: NEMAR's catalog and the value publish actually wrote,
  which for these repositories is the copy stranded on `git-annex`. A dataset where
  they disagree is reported and skipped, because a re-minted or rolled-back DOI would
  otherwise be written confidently onto published metadata and the post-write check,
  comparing `main` against the same catalog value, would agree with itself. For the
  same reason `--apply` refuses `--scan`: discovery is a sweep, and writing to
  published metadata is done one named dataset at a time.
  `ensureMainBranch` now reports which of the two things it did -- `repointed` when it
  moved the default to an existing `main`, `renamed` only when it renamed -- because
  both spellings reach an operator-facing audit trail, and one that says a branch was
  renamed when none was is the same class of misdirection that made this bug hard to
  find.
- **A dataset migration no longer hands git-annex a temporary key without its session
  token** (#1380). `normalize-dataset.ts` enabled the S3 remote with credentials minted
  for the dataset and then let the transfer inherit the environment, where there were
  none: git-annex fell back to the key and secret `enableremote` had cached, signed
  without the session token that makes them valid, and S3 refused every request with a
  bare 403 -- which was mistaken for the API's S3 identity not reaching imported
  (`on######`) prefixes. It does reach them: the identity covers the bucket and the
  per-request session policy is what narrows it, verified by HEAD on the same object
  with the same credentials returning 200 with the token and 403 without. The
  credentials are now threaded to the transfer; the branch that obtains them is the
  branch that states how the bytes move, so there is no default left to forget; a
  temporary key with no session token is refused before any transfer is attempted; and
  the migration probes the prefix before annexing anything, so a refusal costs one HEAD
  rather than an hour. `nemar admin s3 credential-check <id>` reports the same probe on
  demand. A dataset with no data to move now needs no credentials at all, and a policy
  that changed only the git-annex branch is pushed rather than left local.
- **A migration is no longer declared done on a check that cannot fail meaningfully**
  (#1380, #1392). The step that confirmed the uploaded content was
  `git annex fsck --from nemar-s3`, which is the one question git-annex cannot answer
  here: `enableremote` caches the key and secret with nowhere to put the session token,
  so fsck signs without one and S3 returns 403 -- the same 403 it returns for an object
  that is not there. A red result therefore did not mean the content was missing, and a
  green one would not have meant it was present. `on006979`'s migration is what surfaced
  it: the PDF was in the bucket and the location log recorded it, and the run still
  reported `fsck: 1 failed`. The check is now a HEAD carrying the credentials that moved
  the bytes, `absent` and `unconfirmed` are kept apart rather than collapsed, and it runs
  **before** the push instead of after -- a tree naming keys whose content never arrived
  is what stranded `on003490` and `on005121` behind a permanent DOI, and the clone is
  still re-runnable right up until it is pushed. For a remote whose credentials git-annex
  does hold in full, the verifier reads the location log after fsck has pruned it, since
  fsck only checks claims that were already made and an upload that moved nothing makes
  none.
- **The per-user IAM provisioning that STS replaced is gone from the backend** rather
  than sitting there with no callers (#1380). `generateS3PolicyDocument`,
  `generateAdminS3PolicyDocument`, `createIamUser`, `createAccessKey`, `putUserPolicy`
  and `generateIamUsername` had no call site outside their own module; the two
  generators are why #1380 was first read as an identity-policy gap, since they look
  like the code that would write one and nothing runs them. Revocation stays: an
  account provisioned under the old scheme still carries an `aws_iam_username` in D1
  and an IAM user in the account, and deleting it has to take both away.
- **`nemar admin fleet annex-policy` reports, and fixes, the datasets NEMAR's annex
  policy does not actually govern** (#1374). The sweep reads two things per repository
  straight from GitHub, without cloning it: every tracked `.gitattributes`, and the
  `annex.largefiles` the git-annex branch configures. Measured across the fleet on
  2026-09-13: of 600 imported (`on######`) datasets, 599 configure **no** expression at
  all and carry upstream's attributes instead (693 files, 6,094 rules), and one --
  `on007788`, migrated in #1159 -- is compliant. The 198 uploaded (`nm######`) datasets
  all configure one, but 195 configure a version written before `*_motion.tsv` joined
  the policy, and 29 of those predate the metadata exclusions entirely. So a motion
  recording added to almost any dataset in the fleet today would still land in git,
  which is #1158 with a wider blast radius than #1159 closed. The fix per repository is
  the import's own: strip the inherited attributes, write NEMAR's expression, one
  commit, no data moved and no S3 traffic. Three datasets (`on006979`, `nm000180`,
  `nm000228`) also keep data in git and are reported and skipped rather than
  half-fixed: those need the upload leg, which is `nemar admin annex-normalize <id>`.
  Read-only by default, `--apply` in batches (ADR 0020: a push per repository starts
  that repository's BIDS validation), and every applied dataset is verified by reading
  GitHub back.

### Migrations

`0085_anonymous_deposit` adds `datasets.first_published_at` and `datasets.anonymous`, two
`BEFORE INSERT` / `BEFORE UPDATE` triggers that abort any row which is simultaneously
anonymous and published, a partial index on `anonymous = 1`, and one backfill that stamps
`first_published_at` for every dataset with evidence of publication (a version row, a
concept DOI, a `publish_date`, or `visibility = 'public'`), earliest evidence first.
`0086_publication_request_anonymous` adds `publication_requests.anonymous` and re-opens the
requests an earlier build had parked with `block_reason = 'anonymous_deposit'`. Both
additive. `0083_docs_sessions` carries a comment-only correction (the docs gate is not
ORCID-backed); the file is already applied everywhere and `wrangler d1 migrations apply`
tracks by name, so nothing replays.

### Deploy coupling

**`nemarOrg/website#334` depends on this release and must ship after it.** The website's
README panel now fetches `data.nemar.org/<id>/<version>/README.md` instead of
`raw.githubusercontent.com`, and it drops `raw.githubusercontent.com` from `connect-src` in
the same change. Before this release the data plane answers that URL with a 302 to the raw
host, and a CSP applies to a redirect target, so shipping the website first would break the
README panel on every dataset page in production.

## 0.10.3 - 2026-09-11

### Security

- **The admin documentation was publicly readable, and is now gated.** Every page under
  `docs.nemar.org/admin/*` answered 200 to an anonymous request, and all twelve were listed
  in the public sitemap. The Cloudflare Access application believed to be protecting them
  covers that Pages project's preview deployments only and never covered the production
  hostname. Those pages now sit behind NEMAR's own ORCID-backed session with an admin-role
  check, handed to the documentation host through a sixty-second one-time code, so
  `users.role` in D1 stays the single source of truth for who is an admin (ADR 0056,
  #1345, #1355). Nothing confidential was exposed: procedures and identifiers in a public
  repository, never credential values.

### Fixed

- **Web sessions authenticated past their expiry, by up to a day.**
  `web_sessions.expires_at` was written as a JavaScript ISO string while every reader
  compares it against SQLite's `datetime('now')`. SQLite compares them as text, and byte 11
  decides it, so an expiry bearing the same calendar date as the comparison always won.
  Writes are SQL-side now, and migration 0084 rewrites the rows already stored. **If you
  were signed in to nemar.org you may be signed out when this deploys**; sign in again.
- **Revoking or demoting an account did not reach its browser credentials.** The session row
  survived, inert while the account was revoked, and a later re-approval handed it back to
  whichever browser still held the cookie. A revoke now clears every session and grant; a
  demotion clears the documentation credential and deliberately leaves the ordinary
  dashboard session alone, since a demoted account is still a legitimate user.
- **A documentation session could authenticate the management API.** Both credential scopes
  live in one table, and one of the two readers of it lacked the scope predicate. Caught in
  review, never deployed.
- **The import workflow's failure reporters posted nothing at all when the log held no
  failure marker.** Actions runs a `run:` step under `bash -e`, and the reporters add
  `pipefail`, so a `grep` that found nothing killed the step before its named fallback: an
  out-of-memory kill, an evicted runner or a cancellation reported the stage roll-up that
  this work replaced. Fixed in both copies of the workflow (#1366,
  `nemarDatasets/.github#116`).
- **The reconcile reported "no import row" for datasets that had one.** Row existence was
  derived from the unresolved slice rather than from the table, so an issue whose import had
  since completed or rolled back was named as untracked, and the human remedy for that
  finding then suppresses the issue from the report permanently (#1363).

### Changed

- **Signing out of nemar.org also ends the account's documentation sessions**, on every
  device, and destroys any outstanding one-time grant, in a single transaction (#1361).
- **Every unrouted path on `api.nemar.org` now answers with the JSON 404 body**
  `{"error":"Not Found","message":"Route <METHOD> <path> not found"}` instead of plain text.
  Route-level 404s are unchanged. Hono's `route()` copies a sub-app's routes and not its
  notFound handler, so the JSON body had only ever been served by the `data.nemar.org` fork.
- The role-change audit record gains `docs_sessions_revoked`.

### Added

- **The import pipeline records the real failure instead of a stage roll-up**, and classifies
  it, so an expired token no longer reads the same as a diverged branch (#1351).
- **`nemar admin import-issue-triage` reconciles failures against their tracking issues** and
  reports disagreement in both directions. Report-only: it files nothing (ADR 0055, #1353).
- `nemar admin import-coverage` and `import-weekly` no longer suggest filing a bug when they
  exit non-zero. Those exit codes are the verdict, and they have not changed (#1358).

### Migrations

`0083_docs_sessions` (a metadata-only `ADD COLUMN` with a CHECK, a partial index, and the
`docs_grants` table) and `0084_web_session_expiry_format` (one idempotent in-place `UPDATE`
over `web_sessions`). Both additive.

### Deploy coupling

`nemarOrg/docs#32` and `nemarOrg/website#328` depend on this release and must ship after it.
Before it, the documentation middleware maps an unrouted `verify` to a 503 on every
`/admin/*` page, and the website's authorize page reads the unrouted 404 as "not an admin"
and sends a real admin to `/404`.

### Known limitation

This release fixes the JavaScript-timestamp-versus-SQL-datetime comparison for web sessions
only. The same pattern remains in `auth_codes` and `orcid_link_intents`, so an emailed
sign-in code's ten-minute window is currently longer in practice than advertised; the codes
are still single-use and attempt-capped. Tracked in #1359.

## 0.10.2 - 2026-09-10

**The import pipeline reports its own health** (epic #1337). Before this, a failed OpenNeuro
import was visible only to whoever went looking in D1.

### Added

- The real failure reason is captured and classified rather than recorded as the stage that
  was running (#1325).
- Recovered imports close their own tracking issues, issues whose cause has changed are
  relabeled, and a burst rolls up into one issue instead of flooding the tracker (#1328,
  ADR 0052).
- A coverage sweep, so the pipeline reports its own silence: nothing arriving is only good
  news if there was work to do (#1331, ADR 0053).
- A weekly summary issue that arrives whether or not anything is wrong (#1333, ADR 0054).

### Fixed

- **Tests could sign in to production.** The default test target was the production API, so a
  test run authenticated against real accounts. It is the dev worker now (#1343).
- `nemar auth login -k ""` no longer stores an empty key (#1343).
- The `iam-removal` suite skips instead of failing when it has no live target (#1348).
- Two false failures in the MCP verification script (#1335).

### Changed

- CORS accepts the website's Pages preview hostnames, so a preview deployment can call the
  API (#1347).

## 0.10.1 - 2026-09-09

**The NEMAR MCP server** (epic #1065): agents reach the catalog through a typed tool surface
at `mcp.nemar.org` rather than by scraping the API.

### Added

- Host fork and discovery tools: `search_datasets`, `describe_dataset` (#1323).
- Recording tools: `list_recordings`, `get_events`, `render_overview` (#1326).
- A `read_window` recipe with a capped taste of the data, so a client can sample a recording
  without downloading it (#1327).
- A Python client verification, so the contract is exercised by something that is not this
  repository (#1330, ADR 0050).

### Changed

- ADR 0049 supersedes 0025 on compute locality (#1292).

## 0.10.0 - 2026-09-08

**ORCID-first CLI sign-in and service accounts** (epic #1272). A terminal cannot receive an
OAuth redirect, so `nemar auth login` now uses the device authorization grant (RFC 8628),
the pattern `gh auth login` uses.

### Added

- The backend device authorization flow, with the key minted only when the CLI collects it,
  never when the browser confirms (#1287, ADR 0047).
- `nemar auth login` and `signup` on that flow, with `-k`/`--key` kept as the explicit
  paste-a-key fallback for a headless host (#1289).
- Named API keys, one row per machine, so a new sign-in never revokes another machine's key,
  and `nemar auth keys` to manage them (#1287).
- Account kinds: `person`, `service`, `test`, set only by an owner and never inferred
  (#1290, ADR 0048).

### Fixed

- Admin notifications are gated to production, so a non-production job cannot email real
  people (#1305).
- The dev worker's email allow-list holds exact addresses as a secret, with no domain
  wildcards (#1319).
- Three live-tier device-flow test failures (#1301), and stale premises in the passwordless
  live tests (#1317).

### Changed

- OpenNeuro auto-import re-enabled on production (#1308).

## 0.9.16 - 2026-09-07

**Account tiers, upload access, and identity parity** (epic #1250). `verified` becomes a real
tier that needs no administrator, and upload access becomes a thing you ask for once.

### Added

- `verified` is the base tier: browse, dashboard, settings and sandbox need no admin
  (#1262, ADR 0040).
- Upload access is requested once, by the person who wants it, and each missing field is
  named in a typed refusal (#1265, ADR 0042).
- CLI self-service for identity fields, and CLI/web parity for what an account is told about
  itself (#1269, #1270, ADR 0045).
- `nemar --debug` writes a diagnostic bundle (#1257).
- Real-name DOI attribution (#1260).

### Changed

- Approval grants upload access rather than acting as the gate on everything (#1258).
- Identity uniqueness: an ORCID iD, an email or a GitHub handle backs at most one live
  account (#1264, ADR 0043).
- An unverified ORCID blocks the upload-access request (#1273).
