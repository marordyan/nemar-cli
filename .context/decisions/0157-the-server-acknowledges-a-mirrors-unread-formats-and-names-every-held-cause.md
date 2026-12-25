# ADR 0157: The server acknowledges a mirror's unread formats and names every held cause

**Status:** accepted
**Date:** 2026-12-03
**Owner:** Seyed Yahya Shirazi
**Superseded in part by:** [An OpenNeuro mirror's license is its upstream's](0181-an-openneuro-mirrors-license-is-its-upstreams.md) (the `license-unknown` hold when neither mirror record supplies a tag) and [ADR 0188, The server acknowledges a mirror's unchecked FIF recordings only by their attested annex keys](0188-the-server-acknowledges-a-mirrors-unchecked-fif-recordings-only-by-their-attested-annex-keys.md) (the hold for an unread person field or corrupt FIF, when the exact annex key set matches).
**Amends:** ADR 0086 (the batch acknowledgment is an administrator's act; and, by the lead ruling of 2026-12-03, its credited partial reads, which no longer include `time` or `recordings-unread`) and ADR 0089 (a held import is published only by a person), for OpenNeuro mirrors (`on` ids) only

Epic #2713, issue #2715.

## Context

An OpenNeuro mirror is a copy of a public snapshot: its bytes are already public upstream, under the upstream's license.
Its identifier screen asks for an acknowledgment whenever it holds a format no reader parses or an image or document file, and since ADR 0156 the server publishes a mirror only once its screen is clear or acknowledged.
Every acknowledgment was a person's (ADR 0086, the batch acknowledgment of 2026-11-25 included), and ADR 0089 refused any automatic one, so these mirrors waited for a person whose reading could add nothing the upstream had not already published.
Held mirrors also gave no reason in one word, so nobody could see what the 24-hour goal was missing on.

Owner decision of 2026-12-03: on a mirror, the server acknowledges unread formats and image or document files with a recorded reason naming the upstream id and snapshot tag; direct identifiers never pass.
Lead ruling of the same day, inside the amendments' limits: photographs, faces, questionnaires and BIDS photographs stay held for a person.

## Decision

**The server acknowledges a mirror's screen under the batch acknowledgment's rules, not new ones** (`backend/src/services/import-auto-ack.ts`).
When the release (ADR 0156) finds an `on` request whose screen asks for an acknowledgment nobody gave, it evaluates `screenEligibility`, `treeEligibility`, `lineageEligibility`, `reasonEligibility` and `buildAckReason` from `shared/upstream-ack.ts` (ADR 0086, amendments of 2026-11-25 and 2026-11-28), in the route's order: the screen, then `main`'s head, then the screened commit's file list, then the lineage, then the upstream's access when recording dates are covered.
So a direct identifier, a free-text or local-path finding, an unread sidecar, table or code file, a partial read of a non-date reader, a stale screen, and a photo, face or questionnaire file or BIDS photograph are never acknowledged.
Recording dates are acknowledged on a mirror (owner decision of 2026-12-03): the import writes the snapshot into the mirror's own `dataset_description.json` `SourceDatasets` (ADR 0111), and that entry is the dataset's credit of its upstream under the 2026-11-28 amendment's credited rule, OpenNeuro's public snapshot being open access.
Three things differ, for a mirror only:

- **The history.** The publication-queue measurement (`not_measured`) is replaced by the screen's own counts: a screen that could not walk the history says `history-unread`, which the rule refuses; its `image-or-document-file` count covers the tree and the history; and the publication screen now also reports `bids_photo_files`, the BIDS photographs (`*_photo.<image>`, which the path scan accepts and never flags) over the tree and the history.
  Any BIDS photograph holds the mirror as `photo-or-face`, and so does a screen that did not report the count (one from before this decision, until it is re-run).
  When the image or document count equals the screened tree's own (the same `scanPaths` classifier), every such file is in the tree, where its name is read; when it is larger, the history holds files the server cannot name, and the mirror is held as `photo-or-face`.
- **The license lookup gains the mirror's own snapshot.** `10.18112/openneuro.<ds>.v<tag>`, from `datasets.source_id` and the tag the dataset's own `SourceDatasets` entry names at the screened commit, else the recorded upstream tag (`dataset_versions.source_version`) of its latest version, but only when that version's git tag is the screened commit (another commit's version says nothing about this content), resolved by the existing OpenNeuro resolver as a source of origin `mirror` (`shared/license-lineage.ts`).
  `mirror` is only that lookup: it is not a credit (`CREDIT_ORIGINS` is unchanged), so a mirror whose description lacks the entry is acknowledged for unread formats and images, never for dates.
  The source the reason names must be that snapshot.
  No tag, an unresolved or incompatible lineage, or another source named first is `license-unknown`, never acknowledged; a registry that did not answer, or an upstream's access nobody could read, is asked again.
- **The recorder.** The import's administrator account, checked as an active administrator before anything is read and again in the record's own guard.

**The record.** The acknowledgment is recorded under the import's administrator account (`requested_by`, the account ADR 0156 attributes a clear release to), because the approval honors an acknowledgment only for its recorder; with `identifier_screen_ack_automated = 1` (migration 0182), the reason from `buildAckReason`, and an `identifier_screen_acknowledged` audit row carrying the lineage, `automated: true` and the upstream DOI, in one transaction behind one guard: the request is an `on` id, still `requested`, has no acknowledgment, and holds exactly the screen evaluated.
No other request can carry an automatic acknowledgment, and the admin-only rule is unchanged: the recorder is an active administrator, re-checked by the release and by the orchestrator.
A trigger lowers the flag whenever another write sets or clears the acknowledgment (a person's over it, a re-screen's reset).
The release then dispatches the approval at once.
Production only, as the release is.

**Every held mirror carries one cause**, from a closed list (`HELD_CAUSES`, `shared/contract/publish-metrics.ts`), stored on the request with the word behind it (`held_cause`, `held_detail`, `held_at`, `held_since`, migration 0182):
`unread-format` and `image-or-document` (what the server acknowledges), `dates` (dates it cannot acknowledge), `bids-pending`, `bids-failed`, `scrub-needed` (a finding the import scrub fixes on an import already pushed, which ADR 0089 refuses to scrub again, and an import the importer held: the ADR 0085 correction tooling, run by an administrator, no automatic retry), `direct-identifier`, `photo-or-face`, `no-rule` (a finding no rule covers, a screen that left more than recordings unread, or recordings a second screen could not read), `release-gate` (the screen allows it and a release gate only a person clears holds it: unverified or moved data, the review, the account, a refused dispatch, no GitHub credential; the detail is the release's outcome word), `screen-missing`, `license-unknown`, and `pending` (nothing holds it yet: the release has not run on a clear or acknowledged screen).
The release, its tick and the CI re-check stamp them; an importer-held request is named from its hold reason; a request whose import job is not `complete`, or whose current attempt recorded no data check, is `release-gate` with the detail `job-not-complete` or `data-unverified`, whatever else holds it, except a job whose attempt predates migration 0181 (no `attempt_started_at`), which keeps the manual approval and its own cause (seam review, lead ruling of 2026-12-04: the release takes it only after finalize has run to the end, ADR 0156); otherwise a blocked request is named from its block reason; a re-screen clears the cause with the rest of the screen's columns, and a stamp older than the screen is not read.
A read that failed is never a verdict (ADR 0053): its detail starts `retry:` and the tick evaluates the request again, at most every six hours; a refusal on what was read stays until the screen changes.
`GET /admin/imports/held` and `nemar admin import held` list them with the detail, hours held and hours since the earliest snapshot NEMAR saw; the publish metrics carry the cause on each open miss.
The per-screen admin mail says a mirror may be published automatically when it is a mirror, in production, not held by the importer, and its screen passes the rule's screen half, and that it may still be held.

**The batch acknowledgment releases at once**: its route asks the release for each mirror it acknowledged, instead of leaving it to the next tick, and reports the release's outcome beside each acknowledgment.

## Consequences

- A mirror held only for unread formats or image and document files on a CC0 or other compatible OpenNeuro snapshot is published minutes after its screen reports, with no person in the path.
- **Dates only, never names** (lead ruling of 2026-12-03): a reader joins `ACK_DATE_READERS` only if no credited incomplete reason (`ACK_CREDITED_INCOMPLETE`) can hide a person field it did not read.
  The rule is `screenEligibility`'s, so it binds both acknowledgments: this one of a mirror and an administrator's batch acknowledgment of any request (ADR 0086, amendment of 2026-11-28).
  A report that carries `person-field-unread` is refused as `person_field_unread`, with its own copy and held detail: a re-run reads the same bytes, so it is never `screen_incomplete`'s "run the screen again".
  Each date reader reports such a read as `person-field-unread`, which is never credited:
  - The EDF/BDF reader reads the fixed 256-byte header (the patient and recording fields whole, 80 bytes each) or fails the file, so it leaves no field of what it reads unread; EDF+ annotations and the signal header's labels are not read at all and are out of this rule's scope (#2827).
  - The SNIRF reader reports every partial read as `person-field-unread` except `corrupt` and `time`, which no acknowledgment credits, since a value it listed but did not read (a string, an identifier-key value, text past the rules' bound) may be a `metaDataTags` entry, and a cut or skipped walk (a limit, an unsupported version, filter or data type, an external link) can leave a `metaDataTags` group unread; the generic HDF5 and MATLAB readers keep the walker's reasons.
  - The NIRx reader reports a file past 1 MiB, a subject-block value cut at the free-text bound or quoted and left open over several lines, and any file without its own section (whose lines no name rule reads), as `person-field-unread`; a cut date or file name stays `limit`.
  - The BrainVision reader reports a file past its byte limit, a cut `[Comment]` line or marker description, and any file it cannot place (whose lines no name rule reads, such as a `[Patient]` name or a comment marker), as `person-field-unread`; a cut `DataFile` or `MarkerFile` stays `limit`.
  - Keys and sections a placed NIRx or BrainVision file holds beyond the ones these readers place are #2828.
  - The FIF reader reports a name, id, comment, description or experimenter tag that is not a string, a string of one cut at the string bound or past the text rules' 4,096 characters (the gzip header's name and comment too), one of these tags given twice in its block (the later replaces the earlier, which is never read), and any walk a bound (tags, depth, bytes, inflation) stopped before the measurement info closed, as `person-field-unread`; blocks after the measurement info are not read, which #2829 takes up.
  - The NIfTI reader reports every `limit`, every deflated DICOM dataset (`unsupported-filter`), a NIfTI-2 header without its magic (its extensions unread), an ANALYZE 7.5 header (its `patient_id` unread) and an extension it skips whose code can carry text (any code but the numeric-only 20, 22, 24, 26 and 34: XCEDE, MIND's identifier, CIFTI-2, an unregistered code; #2826) as `person-field-unread`, since what it leaves unread is a header text field, a gzip name or an extension holding DICOM patient elements or free text.
  - The MEF3 reader reports an encrypted section as `encrypted`, never credited, since section 3 holds the subject's names, and every other read that leaves a subject name or ID, the session name or description, the recording location or the channel description unread (a file cut short, another version or byte order, a read refused past the byte limit) as `person-field-unread`.

  A time shortfall (`time`) and a recording of a readable format that was not read (`recordings-unread`) can hide a person field of any reader, so neither is ever credited; a format the scanner does not read is still acknowledged as an unread format.
  Both are transient, so a mirror whose gaps include them, and that nothing else holds, spends the request's one re-screen before it is held as `no-rule` (`screen_incomplete: <reasons>, re-screened`); the one re-screen is shared by a stale screen, a screen with no verdict and this transient gap, so it is never re-screened twice; for the transient gap only, a paced screen batch's screen counts as the re-screen (a stale batch screen still gets its own).
  A re-screen can come back the same (sampled files, a reader bug, the dataset clock running out again), which is why it is bounded at one and what is left goes to a person.
  `test/upstream-ack-date-readers.unit.test.ts` holds the credited kinds to an explicit allowlist and every date reader's person-field reasons out of the credited ones.
- The FIF, NIfTI and MEF3 recording dates (`fif-meas-date`, `nifti-dicom-date`, `mef3-start-date`) and their readers join `ACK_CREDITED_KINDS` and `ACK_DATE_READERS` as those readers land (owner decision of 2026-12-03): FIF's and NIfTI's with their readers (#2725, #2727), MEF3's once its reader (#2728) merged, which `test/upstream-ack-date-readers.unit.test.ts` enforces; they apply to the batch acknowledgment and this one alike.
- An automatic acknowledgment is the import administrator's act on the record; reading `identifier_screen_ack_automated` is how a person tells it from their own.
- Every evaluation costs about a dozen GitHub and registry reads; the tick bounds how often a refused one is repeated.
- A mirror whose history holds an image the screen counted but the tree does not is held for a person even if the file is a harmless figure: unnamed is not assumed harmless.
- Every mirror screened before the screen reported `bids_photo_files` is held as `photo-or-face` until it is screened again.
- `scrub-needed` waits for an administrator with the correction tooling; nothing retries it.

**Amendment 2026-12-12:** Both acknowledgments refuse `annotations-budget` as `annotations_budget`, alongside the existing `person_field_unread` refusal.
When both reasons are present, `person_field_unread` takes precedence.
The remaining EDF+/BDF+ annotations are in the recording's data records and require manual review because a re-run stops at the same read or byte limit.
A mirror records the cause `no-rule` and held detail `annotations_budget`.

## Alternatives considered

- **New, mirror-only acknowledgment rules.** Two rules for one question drift; the batch's rule is the one the owner and the reviews have read.
- **Acknowledge photographs and faces too, since the bytes are public upstream.** The lead's ruling keeps them with a person: a face is the one image whose publication a mirror adds reach to.
- **List the history through GitHub's API.** A mirror carries OpenNeuro's whole history; one call per commit does not fit a Worker's subrequest budget, and the screen already walked it.
- **Treat the `mirror` lookup as a credit too.** A mirror is credited by the `SourceDatasets` entry its import writes, and that is what the recorded reason names ("credited in SourceDatasets").
  A mirror without the entry has no declaration to name; counting NEMAR's own record as one would make the reason claim a credit the dataset does not carry, so such a mirror's dates wait for its entry or a person.

## Receipts

- `backend/src/services/import-auto-ack.ts`, `backend/src/services/import-release.ts`, `backend/src/routes/admin/import-held.ts`, `backend/src/routes/admin/upstream-ack.ts`, `backend/src/services/publish-metrics.ts`, `backend/src/services/identifier-screen.ts` (`MIRROR_AUTO_ACK_LINE`), `shared/license-lineage.ts` (origin `mirror`), `backend/src/db/migrations/0182_publication_requests_held_cause.sql`, `src/commands/admin-import-held.ts`.
- Tests: `backend/test/import-auto-ack.test.ts`, `backend/test/held-cause-migration.test.ts`, `backend/test/publish-metrics.test.ts`, `test/import-held-cli.test.ts`, `test/identifier-screen-ci.test.ts` (`bids_photo_files`), `test/upstream-ack-date-readers.unit.test.ts`.
- `scripts/identifier-screen-ci-lib.ts` and `shared/identifier-scan.ts` (`bidsPhotoCount`), `shared/identifier-screen-report.ts` (`bids_photo_files`).
- ADR 0086 (the screen and its acknowledgment), ADR 0089 (the import scrub), ADR 0085 (corrections of published data), ADR 0156 (the release).
