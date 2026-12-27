# ADR 0190: A pipeline release is a manifest stored under its image digest, and the owner policy names the current one

**Status:** accepted
**Date:** 2026-12-16
**Owner:** Seyed Yahya Shirazi
**Amends:** ADR 0118 and ADR 0122
**Refined by:** [ADR 0191: nemar-process is the pipeline and nemar-compute is whatever runs it; they meet only at the result contract](0191-nemar-process-is-the-pipeline-and-nemar-compute-runs-it.md). The provider and release terms are defined in relation to the result contract.
**Amended by:** [ADR 0192: A recipe is admitted by the release that names it, and a third-party provider is an entry of trust settings in the owner policy](0192-a-recipe-is-admitted-by-the-release-that-names-it.md).

## Context

On 2026-12-15 the owner approved a dedicated 0.10.78 release to decouple pipeline images from the Worker.
A pipeline image can change its recipe versions, engine and step lists without waiting for the Worker to ship.
The Worker still enforces the compiled recipe and input offer at promotion.

## Decision

Save one immutable object per image digest at `pipeline-releases/<64 hex>.json` in `COMPUTE_RECORDS`.
The `nemar.pipeline-release.v1` object includes the provider and release label, image flavor and digest-only reference, admission provenance, and the image's original `nemar-recipe version` print as `nemar.recipe-version.v0`.
Remove at most one final newline and hash the remaining UTF-8 bytes with SHA-256.
Conditional creation and full-byte comparison protect the original record and make an identical retry idempotent.

The owner promotes a release by appending one audited `compute_policy` version with the optional `pipelines.release` pointer.
It binds the CUDA digest and manifest hash and optionally records a CPU digest and hash for the same release.
Every recipe dispatches the CUDA image, as the owner decided on 2026-11-27.
With no pointer, dispatch uses the compiled registry and `COMPUTE_RUNTIME_IMAGE`.
Starting with P1b in the same release, a missing, unreadable or mismatching object for the pointer refuses dispatch.
Production promotion is the owner's command and the policy insert checks the owner itself.
Every policy write is a compare-and-swap on the newest version.
`policy set` can carry the existing pointer but cannot move it.

A run's release comes from its job's `compute_jobs.image_digest`.
The recorded digest is also the release key, amending [One OCI image runs under Apptainer or Docker from one digest](0122-one-oci-image-runs-under-apptainer-or-docker-from-one-digest.md).
The registry's version and engine serve as expectations only while no release is promoted, and a hold is judged against its job's release, amending [The compute gateway records every tenant job and keeps the ledger in Expanse service units](0118-the-compute-gateway-records-every-tenant-job-and-keeps-the-ledger-in-expanse-service-units.md).
[A pipeline run is one stamp row, and `compute_jobs` is frozen](0177-a-pipeline-run-is-one-stamp-row-and-compute-jobs-is-frozen.md) applies as written, with the existing columns and tables and no migration.

Admission is inert for run readers.
A digest and manifest hash are bound when any policy version names the pair in `pipelines.release`, or in the owner-set `pipelines.canary.candidate` once canaries land.
A run under an unbound digest reads the compiled values.
A bound digest whose object is missing, unreadable or different is refused.
The admission, show, list and promotion commands can inspect objects before a policy binds them.

Only an owner can vouch for a version 0 print.
Version 1 admission will use a workflow that verifies the signed manifest.
Anyone able to change a workflow on any branch can run it, so move the production admission key into a `main`-only environment (owner step O8) before that workflow merges.
Runners verify signatures independently.
The owner places the SIF on every runner and checks that runner doctor shows its signature (O7) before canary or promotion, while runners use `sif_pull: false`.

## Consequences

`nemar admin compute release` groups admit, show, list, promote, rollback and clear under [The admin command tree is grouped by object, three levels deep at most, and a moved command fails at once](0135-the-admin-command-tree-is-grouped-by-object-and-a-moved-command-fails-at-once.md).
Every write defaults to a dry run.
Rollback restores the newest earlier different pointer, including the pointerless policy before the first promotion.

The 0.10.77 rollback Worker accepts and discards `pipelines.release`, `pipelines.canary` and `pipelines.revoked` in its policy reader.
It uses the compiled recipes and configured runtime image, and its runner claims ignore later image revocations.
Earlier Workers without that shim reject a policy with those keys because their schemas are strict.
Before a Worker rollback, save the dry-run policy, cancel waiting jobs of revoked images, and apply `release clear`.
Otherwise 0.10.77 can claim those waiting jobs, and Workers older than its read shim refuse the policy.
After clear, suspend `run --eligible` until the next promotion.
Keep `COMPUTE_RUNTIME_IMAGE` at the image production runs until the cleanup release.

## Alternatives considered

- **`COMPUTE_RUNTIME_IMAGE` as the pointer.** A deployment would still be needed for every new release or rollback, and the variable cannot bind the manifest hash.
- **A `current.json` object.** The policy already has an owner-guarded writer, atomic audit and append-only history.
- **A release table.** Immutable objects plus policy history cover admission, promotion and rollback without a migration.
- **A stamp column.** The job already records the digest, and repeating the release on the stamp introduces a second source of provenance.

## Receipts

Owner decisions of 2026-12-15 and 2026-11-27, release design revision 2 sections 2(c) and 5, [issue #3217](https://github.com/nemarOrg/nemar-cli/issues/3217) and [the 0.10.77 forward reader](https://github.com/nemarOrg/nemar-cli/pull/3201).

## Amendment 2026-12-16: the provider manifest and promotion checks

NEMAR publishes the version 1 schema and conformance vectors in `shared/contract`.
The provider prints the manifest from the image and attests the exact one-line print, its SHA-256 and the SIF artifact digest on the OCI image digest.
The release object keeps that print, the SIF digest and the admission provenance.
An admin or owner can admit version 1, with the workflow run recorded when supplied.
Admission verifies the first-party provider and matching release metadata, and remains inert until the policy binds the object.
`nemar` is reserved for first party. Third-party admission in 0.10.79 refuses `provider: "nemar"` from a non-first-party image.

The release diff classifies provider changes, owner changes and changes requiring a NEMAR release for both supplied images.
Promotion refuses unsupported pipelines, inputs and protocol versions, and requires explicit owner acceptance for changes to the supported pipeline, input or checkpoint offer.
The CPU artifact is recorded alongside CUDA for the same release.

## Amendment (frozen fallback)

The compiled release values are frozen and read only while no release is promoted and for older runs.
The recipe traits and release types, together with a source scan, restrict access to those values.
The recipe drift test no longer compares versions, engines or step maps with nemar-process.
Terminal exits come from the run's bound version 1 release for its recorded recipe and version, as specified in [Releases are admitted by a verifying workflow, promoted by the owner, and verified again by runners](0193-releases-are-admitted-by-a-verifying-workflow.md).

## Amendment (provenance)

[A pipeline product is uploaded once, straight into a public store beside its dataset's Zarr copy](0175-a-pipeline-product-is-uploaded-once-into-a-public-store-beside-its-datasets-zarr-copy.md) records the verified, policy-bound release when a derivative is stored.
[The public derivative host is the Zarr host's twin, and lists only stored derivatives](0178-the-public-derivative-host-is-the-zarr-hosts-twin-and-lists-only-stored-derivatives.md) exposes that provenance alongside the image digest.

## Amendment (canary and revocation)

The optional `pipelines.canary` policy names 1 to 10 dataset IDs, 1 to 8 recipe names and one input (`zarr` or `bids`).
The owner binds an admitted CUDA image and its manifest hash as `canary.candidate` with `release candidate`.
Use `--dataset`, `--recipe` and `--input` together to configure the pairs in that write.
The HTTP policy PUT may carry the existing release pointer, canary and revoked list.
Only the release writer can change them.
Only `release clear` and `release revoke` unset a candidate.
`release canary` lets an admin or owner preview or dispatch those pairs on runners using the bound candidate's image and tuple under the usual dispatch limits.
Recipes absent from the candidate are skipped.
The candidate must change a recipe version or the engine for each selected tuple shared with the current pointer or the fallback.
Promotion and rollback refuse a pointer that would share a tuple with a different bound candidate.
The stamp and derivative keys have no image digest.
A named `releaseDigest` is accepted only for an administrator's dispatch of a single named dataset.

The verdict is derived from the newest stamp for each offered pair whose job ran the digest.
For the bound candidate it also reads refused or failed stamps that have no job and match the candidate tuple.
The candidate write records the current highest stamp id in its audit batch, so earlier stamps with no job cannot affect the candidate's verdict.
Each pair must succeed or report `nothing_to_process` for a pass.
A failed or refused pair, or a tuple-mismatch hold for that digest, fails the verdict.
An incomplete set of results stays pending.
`release promote --accept` accepts owner-class manifest changes and a verdict other than passed, including an absent canary policy.
Canary runs store their derivatives as `canary`.
The public store lists them as beta ([The public derivative host is the Zarr host's twin, and lists only stored derivatives](0178-the-public-derivative-host-is-the-zarr-hosts-twin-and-lists-only-stored-derivatives.md), owner decision 2026-12-15; the label was "unreviewed" until the owner's decision of 2026-12-26).
Production retains them under [In production a stored derivative is kept](0174-in-production-a-stored-derivative-is-kept.md).

The optional `pipelines.revoked` list holds up to 64 image digests.
The owner uses `release revoke <digest> --apply` to append a digest and remove its candidate binding in the same policy version.
A digest named by the current release pointer is refused.
Move the pointer and then revoke the old digest in a separate write.
Promotion, release rollback, dispatch and runner claim refuse revoked images.
Runner claim reads the current revocations in the same statement that takes a waiting job.
Claimed or running jobs of a revoked digest can finish.
The tick still submits Tapis jobs created before revocation.
Waiting revoked jobs count against `maxLiveJobs` until cancelled.
`release clear` removes the pointer, canary and revocation keys.
Its policy write refuses while any job of a revoked digest is waiting.

If the newest `compute_policy` row is unreadable and contains release settings, the API fails closed.
It refuses to replace that row because doing so could silently drop revocations and let waiting jobs run on revoked images.
The owner repairs it with a direct D1 write through `cfman`, replacing the newest policy version by inserting a corrected version into `compute_policy` with the intended revocations preserved.
The unreadable row stays in the append-only history.

## Amendment (recompute scope)

The owner decided on 2026-12-15 (Q3) that each promotion sets the scope of eligible-queue recomputation.
`none` pauses the queue, `new` (the default, including for an older pointer without a scope) queues only datasets whose newest version has neither succeeded nor reported `nothing_to_process` for the same recipe and input under any tuple, and `all` retains the usual candidate rules for the promoted tuple.
Under `new`, a success or `nothing_to_process` from a job whose image digest is in the current policy's revoked list does not count as a run to an end.
This can requeue the dataset when the promoted release changes the recipe tuple (recipe version or engine).
No scope requeues it after a same-tuple rebuild of a revoked image because the shared tuple filter still excludes the dataset.
Bump the recipe version or run the dataset by name.
The scope is part of the release pointer in the audited policy version, so rollback restores it and clear returns the queue to the compiled fallback.
The owner can re-promote the same release with a different scope.
Rollback after a scope-only re-promotion restores the earlier scope of that same release.
An omitted scope compares equal to `new`.
Only the eligible queue and its daily dispatcher apply the scope.
An eligible run and its dry run refuse with `recompute_none` while the queue is paused.
The promotion preview counts candidates for runnable compiled recipes that offer the Tapis queue's input in the CUDA manifest.
It applies the queue's terms, including the newest version's data-plane tag format and manifest entry bound.
The counts are an upper bound because dispatch still checks repository tags and available queue capacity.
