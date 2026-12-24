# ADR 0188: The server acknowledges a mirror's unchecked FIF recordings only by their attested annex keys

**Status:** accepted
**Date:** 2026-12-14
**Owner:** Seyed Yahya Shirazi
**Supersedes in part:** [A mirror's FIF recording the scrub cannot read is imported unchecked, with an attestation](0183-a-mirrors-unreadable-fif-recording-is-imported-with-an-attestation.md) (the server hold and the deferral), [The server acknowledges a mirror's unread formats and names every held cause](0157-the-server-acknowledges-a-mirrors-unread-formats-and-names-every-held-cause.md) (unread person fields and corrupt recordings in this case), [An upstream re-pull is a reviewed delta on a release branch](0111-an-upstream-re-pull-is-a-reviewed-delta-on-a-release-branch.md) (decision 7's clear-only rule in this case), and [ADR 0086](0086-publication-requests-are-screened-for-identifiers-in-ci-and-the-admin-mail-waits-for-the-verdict.md) (the recorder-only acknowledgment, for the server's attested re-pull acknowledgment alone).

## Context

On 2026-12-12 (#3071) the owner decided that a mirror may publish FIF recordings the scrub could not read with an attestation that they were neither checked nor scrubbed, while NEMAR still checks almost every file.
On 2026-12-13 (0.10.75 Q12) the owner chose a count and a SHA-256 digest of sorted annex keys so the report would carry no values.
On 2026-12-14 (0.10.76 Q4) the owner required an exact key-set match for FIFs with an unread person field or corrupt bytes, with unchanged keys carrying forward to a re-pull.
On 2026-12-14 (0.10.76 OQ1) the owner allowed the Worker's automatic re-pull merge when the identifier screen's only gap is exactly that attested set, amending decision 7 of [An upstream re-pull is a reviewed delta on a release branch](0111-an-upstream-re-pull-is-a-reviewed-delta-on-a-release-branch.md) for that case.

## Decision

The import job records the count and digest of the full set of unchecked annex keys when each attested recording has a key.
As in [An OpenNeuro mirror stays listed and shows what is missing](0164-an-openneuro-mirror-stays-listed-and-shows-what-is-missing.md), the digest is SHA-256 over distinct keys sorted by code unit, each followed by a newline.
This covers attestations larger than the 200-entry administrative list.
For an older complete job, the server derives the pair from the stored list only if it is whole and every entry has an annex key.
A new attempt clears the record.

The publication screen reports `fif_short_keys` for the tree and any readable history it screens, with the same count and digest plus counts of unkeyed and total short entries.
The report carries no annex key or path.
The server's mirror acknowledgment accepts `person-field-unread` and `corrupt` when the complete import job's nonempty set exactly matches the screen's set, each short FIF is partial and has a distinct annex key, every tally accounts for its files, and every other reader completed its reads.
The other eligibility checks still apply.
The reason gives the count of unchecked FIFs and the audit gives the count and digest.
Only the server's mirror path uses this attestation for acknowledgment.

**Re-pulls (2026-12-14).** Under the owner's OQ1 decision, an `unchecked` re-pull screen can pass through the Worker's automatic merge and an administrator's resume when its only gap is the completed import's exact attested set of FIF annex keys.
Only `person-field-unread` and `corrupt` qualify, with no other reader short, failed side reads, missing companions, flagged EDF/BDF recordings, unscreened formats, BIDS photographs, or findings other than dates.
The screen must explicitly report zero BIDS photographs.
The original import record stays the reference, because a re-pull starts no import attempt.
The screen reads the head's tree and history, where prior published objects remain readable, so an unchanged key is still in the set even if its path was removed.
A new, changed, missing or unkeyed short recording breaks the match and leaves the screen for an administrator.
A re-pull that adds or changes an unreadable FIF continues to refuse during the delta scrub.
The planner must record `counts.fif_attestation_carried = 1` to confirm it carried the attestation note and provenance key into N.0.0, so the attestation survives into each version that gets a DOI.
The server records its acknowledgment only with that count, and the machine-clean rule requires the count again when accepting the server's acknowledgment for the recorded head.
That acknowledgment counts for any actor, partially superseding [Publication requests are screened for identifiers in CI, and the admin mail waits for the verdict](0086-publication-requests-are-screened-for-identifiers-in-ci-and-the-admin-mail-waits-for-the-verdict.md) for this acknowledgment alone.
An administrator's acknowledgment still counts only for its recorder and never passes machine clean.
On 2026-12-15, planner 5 carries the attestation note and provenance key into N.0.0 and records `fif_attestation_carried` for the server's acknowledgment and machine-clean rule, preserving the attestation text in each version that gets a DOI.

## Consequences

A person still reviews a short recording with no annex key, including an upstream Git blob from history, another reader's shortfall, a failed FIF read, or a retry whose attestation undercounts.
An old partial list, a list with a null key, and any unequal count or digest also leave the mirror held.

The publication and re-pull screen runs from nemar-cli `main`.
Deploy the 0.10.77 Worker before any run emits `fif_short_keys`.
Between the merge to `main` and Worker deployment, the old parser rejects the entire report as an unknown scan key, and a mirror can spend its automatic re-screen on that rejection.
A Worker rollback past 0.10.77 must immediately revert the `fifShortKeys: true` line in `scripts/identifier-screen-ci-lib.ts` on `main`.
Until that line is reverted, the old Worker refuses identifier screen reports for publication requests, mirror imports, and re-pulls.

## Alternatives considered

A count alone can credit an unattested recording, including one the screen reads from history.
Sending the keys would make the report carry values and could exceed the size of the import row for a large mirror.
Set equality uses a bounded, value-free report and also holds an attestation if any of its keys no longer reads short.
