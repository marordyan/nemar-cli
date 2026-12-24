# ADR 0193: Releases are admitted by a verifying workflow, promoted by the owner, and verified again by runners

**Status:** accepted
**Date:** 2026-12-17
**Owner:** Seyed Yahya Shirazi

## Context

The Worker validates manifests and computes the policy diff but cannot run cosign.
The provider publishes two signed images and attests what each prints as its pipeline manifest.
The Worker needs immutable release objects before the owner can choose a production release.

## Decision

The nemar-cli workflow runs after a provider repository dispatch or a manual dispatch and polls once a day at 06:17 UTC.
Dispatches serialize by version and polls share a separate concurrency group.
The poll has an entry in the registry described by [Every scheduled job reports to one heartbeat ledger](0161-every-scheduled-job-reports-to-one-heartbeat-ledger.md).
The release's unsigned digest records select the CUDA and CPU image digests to verify.
The verifier pins the GitHub Actions issuer `https://token.actions.githubusercontent.com` and the certificate identity `^https://github\.com/nemarOrg/nemar-process/\.github/workflows/image-nemar-python\.yml@refs/(tags/image-nemar-python-v[0-9]+\.[0-9]+\.[0-9]+|heads/main)$` in nemar-cli's shared contract.
Neither the release nor its manifest supplies trust settings.

For both images, cosign verifies the image signature first and then the keyless manifest attestation under the same pinned identity and repository.
The verifier checks the verified statement's subject against the digest, validates the predicate, checks the hash of the exact manifest bytes, and parses the version 1 manifest.
The flavor and release must agree with the digest record's flavor and release tag.
Only after both pass does the workflow hand verified JSON to its admission jobs.
Cosign diagnostics go to the step log.
The verifier reports `verifier_failed` when cosign cannot start or the verifier encounters an unexpected error.
Cosign refusals keep the words `signature_refused` and `attestation_refused`.

The production job can admit but cannot promote.
Someone who can change and run a workflow on any branch can access repository secrets, so the production admin key is scoped to the `production` environment, which only `main` may use.
An admitted object is inert until a policy version binds its digest and manifest hash.
Production promotion remains an owner command that shows the policy diff and records the owner's choice.
Staging admits the same pair with its staging admin key and promotes it with its staging owner key.

Re-admission may reuse a stored object only when it passes verification and its manifest hash matches.
A different hash or a stored object with a hash that fails verification produces `release_conflict` and opens one owner issue per digest with the verified and stored hashes.
Admission diagnostics report the failure word, image digest, HTTP status and API code.
The existing object remains immutable.

## Consequences

The verifier and Worker each check the facts they consume.
Runners continue to verify the image signature against their own trust table before execution.
A failed job's terminal exits come from its policy-bound version 1 manifest for the recipe and version it ran.
Historical jobs without a matching version 1 recipe retain their compiled exit behavior.
Cancellation and launcher image failures can end a stamp without reading its release.
A retryable release read failure leaves the stamp open for a later sync.
A permanent release refusal ends the stamp with the job's failure word and an empty terminal-exit list.

## Alternatives considered

- **A repository-level production key.** A branch could change the verification steps and still use the admission key.
- **Automatic production promotion.** Admission and owner approval are separate operations.

## Receipts

[Owner decision and release evidence](https://github.com/nemarOrg/nemar-cli/issues/3221) and [the production environment change](https://github.com/nemarOrg/nemar-cli/pull/3200).
