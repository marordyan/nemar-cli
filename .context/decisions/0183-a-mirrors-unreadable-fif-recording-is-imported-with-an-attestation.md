# ADR 0183: A mirror's FIF recording the scrub cannot read is imported unchecked, with an attestation

**Status:** accepted
**Date:** 2026-12-12
**Accepted:** 2026-12-14
**Owner:** Seyed Yahya Shirazi
**Supersedes in part:** [ADR 0089, An import scrubs before it copies and waits for the identifier screen](0089-an-import-scrubs-before-it-copies-and-waits-for-the-identifier-screen.md) and [ADR 0159, A FIF recording's identifying subject values are replaced in place, size for size, by the import and by every correction](0159-a-fif-recordings-identifying-subject-values-are-replaced-in-place-size-for-size.md), for eligible unchecked FIFs on first imports and their unreleased retries.
**Superseded in part by:** [ADR 0188, The server acknowledges a mirror's unchecked FIF recordings only by their attested annex keys](0188-the-server-acknowledges-a-mirrors-unchecked-fif-recordings-only-by-their-attested-annex-keys.md) (the server reads the attestation for this case, as of 0.10.77).

## Context

The FIF scrub held two OpenNeuro mirrors for unreadable person fields and a corrupt recording (#3071).
On 2026-12-12 the owner decided to publish with an attestation that the recordings were unchecked and unscrubbed, and to aim to check almost every file.
Measuring that coverage is tracked in #3104.

## Decision

A first OpenNeuro import can retain the upstream bytes of a FIF recording that the reader judged `fif-corrupt` or `fif-person-field-unread` with no identifying tags found.
The exception applies throughout preparation of that first import, including retries before release.
An incomplete read that found a tag, an identifier the scrub cannot replace, a reader exception, or conflicting judgments for the same annex key still refuses the import as `scrub-unverified`.
A reader timeout still refuses as `header-unreadable` and can clear on retry.
A re-pull, a correction, and a depositor dataset have no unchecked exception.
This supersedes the fail-closed rule in ADR 0089 and the FIF refusal rule in ADR 0159 for this first-import case.

The dataset README records that these recordings were copied as held upstream and could not be checked or scrubbed.
The tracked provenance file carries the same sentence, and the `import-scrubbed` ledger entry counts unchecked paths by reason without claiming verification.
The public attestation and Prepare diagnostics carry counts and fixed words only.
The workflow reporter in [A specific import error is never overwritten by a generic one](0051-a-specific-import-error-is-never-overwritten-by-a-generic-one.md) sends a fixed Prepare failure class as `last_error` without forwarding raw output.
Operators running with `--local` also see the detailed diagnostics on standard error.

The import's annex policy moves a Git-held unchecked FIF into the annex with its bytes intact.
Before Prepare pushes the tree or stages the copy manifest, it records the total and the first 200 paths, resulting annex keys, and reason words in the running OpenNeuro attempt.
The callback writes only that record, which is visible in `nemar admin import status` and cleared when a new attempt starts.
An invalid record refuses as `scrub-unverified` and is parked.
A missing token or a Worker that cannot confirm the write refuses as `scrub-unrecorded`, which is retryable under the normal backoff.

## Consequences

The subsequent identifier screen still runs.
The server's acknowledgment under [The server acknowledges a mirror's unread formats and names every held cause](0157-the-server-acknowledges-a-mirrors-unread-formats-and-names-every-held-cause.md) does not read this attestation, so the release holds such a mirror for a person.
`nemar admin import held` lists it with cause `no-rule` and detail `person_field_unread` when the screen lists an unread person field, or `screen_incomplete` when it lists a corrupt recording and no unread person field.
Running the screen again clears neither hold, because it reads the same bytes.
After a successful Prepare push, a retry sees a formerly Git-held unchecked FIF as NEMAR-held and skips its FIF judgment.
The retry's administrator record and README note can therefore undercount unchecked recordings.
The identifier screen still holds the recording.

An administrator approves such a mirror individually.
`nemar admin import status <id>` lists the recordings the import attested, each with its path, annex key and reason word, and `nemar admin dataset publish show <id>` shows the publication review with the identifier screen.
The administrator then approves with `nemar admin dataset publish approve <id> --acknowledge-identifier-screen "<reason>"`, a reason of 10 to 500 characters that cites this decision; the acknowledgment is recorded as that administrator's own act.

An upstream re-pull of such a mirror carries an unchanged unchecked recording forward without reading it.
The re-pull scrubs only its delta paths, and a delta key NEMAR already holds is named `held` and not read.
Its identifier screen reads the whole head of the release branch and cannot read the recording either, so every re-pull of such a mirror waits for an administrator's reason: `nemar admin repull resume <id> --acknowledge-identifier-screen "<reason>"`.
A re-pull that adds or changes an unreadable FIF recording still refuses as `scrub-unverified`.

Accepting attested recordings in the server's acknowledgment is deferred to release 0.10.76 (shipped as 0.10.77) (owner, 2026-12-13).
A rule that compares the count of unread recordings with the attested total can credit a recording the import never attested, so the next design matches the attested recordings themselves.
Until then each such mirror, the two of #3071 included, is approved individually.

## Alternatives considered

Every unread recording could be held until an operator inspects it, which leaves the mirror blocked when no available reader can inspect the file.
The owner chose to retain the bytes with the explicit attestation.

## Receipts

[Issue #3071](https://github.com/nemarOrg/nemar-cli/issues/3071) records the original refusals.
On 2026-12-13, the owner deferred server acknowledgment of attested recordings to release 0.10.76 (the epic was renumbered 0.10.77) and directed individual approval of the mirrors in #3071.
