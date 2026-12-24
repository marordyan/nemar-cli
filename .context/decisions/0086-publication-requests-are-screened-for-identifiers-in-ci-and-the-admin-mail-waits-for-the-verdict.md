# ADR 0086: Publication requests are screened for identifiers in CI, and the admin mail waits for the verdict

**Status:** accepted
**Amended by:** ADR 0157 (on an OpenNeuro mirror the server records the acknowledgment itself); superseded in part by ADR 0188
**Date:** 2026-10-05
**Owner:** Seyed Yahya Shirazi

Epic #1610, issue #1614.
Follows ADR 0085 (the scrub of published datasets) and builds on ADR 0020 (central workflows
with a callback), ADR 0053 and ADR 0054 (unknown is never healthy), ADR 0065 and ADR 0067
(report, never repair; no GitHub issue on a public-facing org).

## Context

Sixteen datasets reached the public bucket carrying patient names, birth dates and record
numbers in EDF and BDF headers.
Every one of them passed publication review, because review checked that a README and an
author list existed and never opened a recording.
The Data Contributor Terms put the duty on the depositor, and NEMAR is a publisher that is not
liable and is ethically responsible, so the check has to be a standing step of publication that
does not depend on anyone remembering to look.

The pre-screen workflow (ADR 0014, ADR 0026) is the model for how such a step is dispatched and
reports back, but it is advisory and it posts a judgment from a language model.
This check is mechanical, it reads bytes, and the answer decides whether a person's name goes
public.

Two facts shaped the design.
`repository_dispatch` answers 204 whether or not any workflow listens, so a dispatch that
"succeeded" proves nothing about a run.
And the Actions logs of `nemarDatasets/.github` are public, so the workflow must not print
anything that could be a value.

## Decision

**Requesting publication starts an identifier screen in `nemarDatasets/.github`
(`run-identifier-screen.yml`), and the admin publish-request email is sent when the screen
reports, stating the result.**
If the screen cannot be started, fails, or never reports, the admin gets the email anyway,
saying so.

- **The screen is a workflow, not the Worker.**
  It clones the dataset repository without file contents, reads every EDF and BDF header
  (256 bytes each, ranged reads of the S3 object through a presigned URL), the sidecars, the
  participants and scans tables, small code and text files, every path that ever existed on
  any ref, and the headers of recordings that earlier commits held and the current tree no
  longer does (their objects stay in the bucket and become public with the dataset).
  The Worker cannot make tens of thousands of subrequests; an Actions runner can.
  It runs the same scanner as the uploader preflight and the fleet scan
  (`shared/identifier-scan.ts`), so every surface asks one question.
- **The report is a closed vocabulary, enforced at the door.**
  `shared/identifier-screen-report.ts` parses what the workflow posts: only known finding kinds,
  only counts, only extension-shaped format names, only fixed-word reasons and errors.
  An unknown key, a string where a count belongs, or a kind nobody declared is refused with a
  fixed word that does not quote it, so a changed workflow cannot put a name into D1, an email or
  a status view.
  The same module produces the words shown to people (`describeScreen`), so the email, the
  status view and the CLI cannot disagree.
- **The email waits, and cannot be lost.**
  A held request has a state of its own (`pending`).
  The email is claimed with a five-minute lease before it is sent, marked sent only when at least
  one recipient accepted it, and released when none did, so a process that dies between claim and
  send, or a failed release, is retried.
  A production-only sweep on the half-hourly tick marks a screen that did not report within 50
  minutes (the workflow's own deadline is 35, its job timeout 45) as `unreported` and mails any
  result whose lease is free and whose mail has not gone.
  An `unreported` request keeps its one-shot token, so a late but valid report is still stored
  and mailed (a second mail, because the first said the screen did not report); a re-run
  replaces the token, so an earlier run's report is refused.
  Resend says the screen is still running instead of sending a mail that contradicts the gate.
  A request the BIDS sweep unblocks starts its screen then, so nothing waits on a person
  remembering to run it.
- **Unknown is never clear.**
  `screenGate` maps every state to what may happen next.
  A screen that did not run, did not report, or whose request predates the screen is `rerun`,
  never `clear`; a stored value that is not a state is `rerun` too.
- **Direct identifiers block, and are not acknowledged.**
  A direct finding sets the request to `blocked` (`identifier_screen_findings`), mails the
  requester the kinds and counts only, and has no override: the data is fixed and the screen run
  again.
  A finding of lesser severity, or a scan that could not cover everything (a recording format
  the scanner does not parse, an unreadable header), needs an admin to approve with a recorded
  reason, which is written to the request and the audit log.
  Acquisition dates alone are fine (2026-10-04 policy) and do not hold anything.
- **The gate is bound to a commit.**
  The report names the commit of `main` it screened, and approval refuses if `main` has moved or
  if GitHub cannot say where it is.
  Sandbox datasets (`xx`) never publish real data and are exempt.
- **Resuming an approval does not skip the gate until it has published.**
  A resumed or re-dispatched approval is gated like a fresh one (state and head) until a step at
  or after `s3_public_read`, the first mutation, is complete; before that, a failed check
  (BIDS validation red) followed by the depositor's fix would otherwise publish a commit nobody
  screened.
  A recorded acknowledgment satisfies a later run only for the same approver.
- **OpenNeuro mirrors are screened like any deposit.**
  Only well-formed `xx` ids are exempt.
  The importer requests and approves in one run and meets the gate; making it scrub in place and
  wait for the screen is Phase 7's work (#1618), and the epic is not released before it.
- **Nothing is repaired and nothing is filed.**
  The screen reports and gates; it never edits a dataset, and it opens no GitHub issue
  (`nemarDatasets` is public-facing).

## Consequences

- Publication review now reads recordings, deterministically, every time, and the admin sees the
  verdict in the same email that asks for the decision.
- A workflow outage no longer slows publication silently: it produces a "did not run" email and
  holds approval until a run succeeds (an admin can start one).
  The cost is that an extended outage holds publications; there is deliberately no break-glass
  in the approval path that approves an unscreened dataset.
  One administrator tool can still make a dataset public without the screen
  (`POST /datasets/:id/publish`); it is an operation on a dataset that already exists, it writes an audit row, and it carries a comment pointing here.
  (`PATCH /admin/datasets/:id/visibility` was the second; it now refuses both directions, because a bare flip makes half states.)
- The check is best effort, and says what it did not read.
  It does not parse formats outside EDF and BDF, it does not read the contents of sidecars and
  tables in earlier commits, and it cannot judge free text it does not recognize as a name.
  A clean screen is not a certification; the policy text and the email say so.
- The workflow checks out `nemarOrg/nemar-cli` at `main` for the script, so the script must be
  released before the workflow can pass; until then the failure callback produces the
  "did not run" path, which is the designed degradation and not an outage.
- Reports are counts, so an admin who wants to see a finding opens the file; the report is a
  pointer to where to look, never a copy.

## Alternatives considered

- **Screen in the Worker.**
  Subrequest and CPU limits make a full header read impossible for the largest datasets, and a
  sample is exactly the weakness that let sixteen datasets through.
- **Send the email now and the screen later.**
  Simple, and it makes the screen advisory: an admin who has already been asked to decide does
  not wait.
  The point is that the decision is made with the result in hand.
- **Advisory only, like the pre-screen.**
  A language-model concern is a judgment; a name in a header is a fact.
  Advisory is how the review was bypassed before.
- **An override for direct identifiers.**
  A scanner false positive would justify it; so would a bug.
  The cost of publishing a person's name is larger than the cost of a delayed release, and a
  false positive is fixed in the scanner once, for every dataset.
- **Fail open when the screen is down.**
  Unknown would then read as healthy, which is the failure ADR 0053 forbids.

## Amendment 2026-10-06 (#1615): a second caller

The scheduled identifier sweep (ADR 0088) dispatches this workflow too, unchanged, with its own callback route and token kind and a `request_id` of 0.
Because a run's public log names the dataset it screens, the sweep's cadence never depends on what a screen found.
Everything above about the workflow, the contract and the public log holds for those runs as written.

## Receipts

- Report contract and its tests: `shared/identifier-screen-report.ts`, `test/identifier-screen-report.test.ts`.
- Scanner and fleet scan: ADR 0085 context, PR #1617.
- Epic #1610; this decision is Phase 4 (#1614).

## Amendment 2026-10-06 (#1618): the importer waits for the screen

The importer no longer requests and approves in one run: [ADR 0089](0089-an-import-scrubs-before-it-copies-and-waits-for-the-identifier-screen.md) scrubs the tree in prepare, and finalize waits for this screen's verdict and approves only a clear one, leaving any other for an admin.
Nothing in this ADR's gate changed; the importer is one more client of it.

## Amendment 2026-10-07 (#1616): acquisition dates are warned about

The 2026-10-04 policy above stands: an acquisition date alone is clear, and nothing in the gate changed.
[ADR 0090](0090-acquisition-dates-finer-than-year-and-month-are-warned-about-never-gated-or-rewritten.md) records the maintainer's choice of policy B and adds a fixed warning, produced by `describeScreen` from the report's counts whenever a date kind is counted.
The admin email, the status views and the requester's blocked-request mail therefore carry it; the report contract gained no field.

## Amendment 2026-10-07 (#1646): a CI-pending refusal is a state the CLI reports, not an error

A request made before the dataset's BIDS validation has concluded is refused with `bids_validation_pending` or `bids_validation_in_progress`, and that refusal is recorded: the request row is `blocked`, and the blocked-request sweep (`sweepBlockedBidsValidationRequests`) re-reads the latest run and unblocks it when CI passes.
Unblocking starts the identifier screen exactly as a re-request would, so the request carries on by itself.
The sweep runs today from the daily scheduled cleanup (03:00 UTC in production, per `backend/wrangler-sccn.toml`), so a recorded request can wait up to a day, and a run takes at most 50 rows and releases at most 10 requests, the rest waiting for the next run.
The cadence is the server's to change and is not part of this decision, which is why the CLI promises no time.
(The half-hourly sweep earlier in this ADR is another one: it covers screens that did not report.)

Both places that decide a request put it through the submission minimums of ADR 0026 and, for an anonymous request, the blind check of ADR 0065, with one function (`checkSubmissionGate`): the request route does so even when CI is the only thing blocking (a missing minimum then replaces the pending reason and is answered at once as `min_requirements_failed` with its reasons), and the sweep does so before it releases a request, because the depositor may have edited the data since.
A request that fails is re-blocked as `min_requirements_failed` and stops being a sweep candidate until the depositor requests again.
OpenNeuro imports and exemplars keep their exemption, except that an anonymous request is always checked.
The request route reads a README only when `EthicsApprovals` lists no approval, and one it cannot read counts as one with no statement; it never takes the Name and Authors rules with it.
A description it cannot read blocks an anonymous release and lets a native submission go on to the admin review (ADR 0026).

The sweep is a daily batch and reads more carefully.
Its reads never sleep or retry, and share a budget of 100 per run (the tally reports `gateReads` and `deferred`); a file it cannot read, native or anonymous, or a run that spends the budget, leaves the row untouched for the next run and counts it as an error or as deferred, and a verdict is never given from a partial look.
Every write it makes is conditional on the row being as it read it (status, anonymous flag, block reason and `updated_at`), so a request made again in the meantime, possibly anonymously, is never released or relabelled on a verdict reached for the old row; a write that finds the row changed is counted as skipped.
A row it looked at and left as it was moves to the back of the queue, so enough of them cannot fill every run and starve the ones behind.

The refusal means "recorded, waiting".
Printed as a failure with exit 1, it sent depositors into retry loops of their own.
That holds only when GitHub answered.
When the readiness check itself cannot run (no credential, a failed workflow deploy, an outage) the request is still recorded, but the route answers 503 `ci_check_unavailable` with no block reason instead of the pending 422, because the cause can be one the sweep does not cure: it reads the run list with the same credential and recovers when GitHub does, but it does not deploy the workflow, so a request recorded after a failed deploy waits for a run that nothing starts, and nothing promises that the request carries on.
The row is written with the pending reason, so `nemar dataset publish status` still shows it as waiting on validation; telling the two apart would take a stored marker, and is left as a follow-up.
The block-reason vocabulary is shared with the website and is not extended for it.

The maintainer decided that `nemar dataset publish request` reports a CI-pending refusal in the info style and exits 0, and that `nemar dataset publish status` shows a request in that state the same way.
A failed validation (`bids_validation_failed`), a missing minimum, a missing owner name, a request already open and every other refusal keep their text and exit 1.
An identifier finding is never a refusal of this command: the request is accepted, the screen runs after it, and a finding blocks the request later, which `nemar dataset publish status` and the requester's mail report.
The CLI does not wait, retry or poll: the server already records the request and owns the transition, and every re-request repeats the GitHub readiness check and rewrites the row, so a client-side loop (an earlier `--wait` re-requested every minute for up to 24 hours) is rejected.
The depositor checks validation with `nemar dataset ci <id>` and requests again if they would rather not wait for the sweep, and the upload's success output names both commands.
A re-request restates the anonymous flag, so the command printed for an anonymous depositor carries `--anonymous`, and a request that asked for anonymity and was not recorded as anonymous exits 1.
If validation fails, the sweep relabels the request `bids_validation_failed` and mails nobody; if a submission minimum fails when the sweep goes to release it, it re-blocks the request as `min_requirements_failed` and mails nobody either.
The text says where to look.

The pending state is `isCiPendingBlock` in `src/lib/publish-pending.ts`, guarded through the real CLI by `test/publish-pending-cli.test.ts` and `test/publish-status-pending-cli.test.ts`.

## Known gaps at release (review of 2026-10-10)

None blocks the release. Each is a place where the words promise a little more than the code does.

- **The request route and the sweep classify the latest run differently.** The route blocks on no runs,
  `failure` and an unfinished run, and lets every other conclusion through. The sweep releases only on
  `success` and keeps a recorded request blocked on `cancelled`, `timed_out` and `skipped`, "a later run
  decides" (its header says so). The shim run is about five seconds with a two-minute timeout, so the case
  is rare, but a request recorded as waiting whose latest run ends that way stays waiting until a push to
  the dataset starts another run, while the CLI says it continues automatically. A re-request passes.
  One shared classifier is the fix; the sweep's tally has no figure for requests that stay blocked, so
  these show as `errors=0`.
- **The 503 `ci_check_unavailable` cure is not the sweep's.** When the cause is a workflow that was never
  deployed, the sweep reads the run list, gets a 404 and counts an error each day; it does not deploy the
  workflow. The depositor's `publish status` still says the request continues automatically.
- **The notice promises mail that is sent once.** "You will be emailed if a check needs your attention"
  holds for the identifier-screen block mail, whose send failure is logged and dropped without a lease or a
  retry (the administrator mail has both).
- **A request released and then lost before the screen starts** (the Worker is killed between the sweep's
  release and `startScreenAndNotify`) is `requested` with no screen status, and no sweep looks for that.
- **An older installed CLI prints the bare word `ci_check_unavailable`** for the 503, because only this
  release's client leads with `message`.

## Amendment 2026-11-17 (#2198): the bare visibility route is retired

ADR 0125 retires `PATCH /admin/datasets/:id/visibility`, which this ADR names as a way a dataset changes visibility; it now answers 409 and points at `nemar admin repo unpublish` (and, for the other direction, publication).
The screen and its verdicts are unchanged.

## Amendment 2026-11-25 (epic #2182, card D3): batch acknowledgment on a public upstream

An administrator may acknowledge many screens in one act when each request is a conversion of a public, redistributable upstream dataset whose license NEMAR read from the source's own record.
Such an acknowledgment covers only formats the scanner does not read and image or document files; a content finding, a direct identifier, an unchecked or stale screen, or a request holding a photo or questionnaire file is never acknowledged this way.
Each acknowledgment records a reason naming the upstream, its license and the unread formats, and is the calling administrator's own act.
The weekly re-screen (ADR 0088) reads these datasets again as readers are added.

The rule, the recorded reason and the copy every outcome prints are `shared/upstream-ack.ts`; the act is `POST /admin/publish/acknowledge-batch` and `nemar admin dataset publish acknowledge-batch`, a dry run unless `--apply`.

## Amendment 2026-11-25 (epic #2182, card D4): a paced re-screen mails one digest

`nemar admin dataset publish screen-batch` re-screens many requests, one dispatch at a time, `--per-minute` apart (default 4, at most 10, because each screen is a GitHub Actions run).
It is a dry run unless `--apply` is given.

The mail rule above holds for every screen except those of a batch, where the per-request mail is replaced by ONE digest and is never dropped silently.
A request screened in a batch is stored exactly as a single screen stores it, and its gate and its review start are unchanged.
What differs:

- **The per-request administrator mail is not sent.** The result is stored with its mail marked as covered by the digest (`identifier_screen_emailed_at`, in the same statement), so the callback, the review's result and the watchdog all find nothing to send.
- **The depositor's block mail is not sent**, and the digest names the request as blocked by the batch, so an administrator knows whom to tell.
- **A blocked request is screened and stays blocked**, whatever the result; the batch never lifts a block.
- **The digest** (`screen_batches`, migration 0150) goes to the administrators who receive `publication_request` mail.
  It is claimed with a lease in one conditional UPDATE, so of two callbacks racing for the last report exactly one sends, and a send that reached nobody is released and retried by the watchdog.
  It is due when every request has settled (a stored report, a screen that could not start, or a dispatch the Worker refused), or two hours after the last dispatch.
  It states the screen states before and after, the finding kinds, the requests whose state changed, the requests the batch blocked and the requests that did not report, by dataset id.
- **A report that arrives after the digest** is an ordinary report and is mailed as before, because the digest said it had not reported.
- **Ctrl-C** stops dispatching and closes the batch on the screens already started; the requests never dispatched are named as not having reported.

A screen started any other way (a single `screen`, a depositor's request, a re-pull) resets the request's batch membership with the rest of its screen columns, and mails as it always did.

## Amendment 2026-11-28 (owner): recording dates are acknowledged when the dataset credits its upstream

Direction of the owner, 2026-11-28: the depositor converted datasets that are already public elsewhere and named where each is published, so what the screen flags that comes from the public upstream recordings may be acknowledged on NEMAR's side.
Ruling of the same day: no byte match is needed, since a conversion may audit and edit the data, and that is good; what must hold is that the dataset acknowledges its upstream properly.
A file-list match was built first and withdrawn for this ruling.

The batch acknowledgment of 2026-11-25 therefore also covers, on top of every condition of that amendment:

- **Recording dates, from one closed table** (`ACK_CREDITED_KINDS`): `edf-startdate`, `edf-recording-startdate`, `snirf-measurement-date`, `nirx-header-date`, `brainvision-segment-date` and `acq-time-dated`, the acquisition dates a recording carries in its header or scans table.
  A flagged EDF/BDF file is covered only when every header kind it carries is in the table.
- **Partial reads of date-bearing recordings** (`ACK_CREDITED_INCOMPLETE`, `ACK_DATE_READERS`; review round 1): what is enforced is the format, through the reader. Every incomplete reason must be a recording reader's (`recordings-unread`, `limit`, `time`, `companion-missing`, `unsupported-version`, `unsupported-filter`, `unsupported-datatype`, `external-link`, `content-absent`), and every reader whose tally in the report (`read_by_format`) shows a partial or failed read must be EDF/BDF, SNIRF, NIRx or BrainVision.
  *Amendment note (2026-12-03): ADR 0157, by the lead ruling of 2026-12-03, removes `time` and `recordings-unread` from the credited reasons (either can hide a person field of any reader); the text above is kept as decided.*
  A shortfall of the ZIP, MATLAB, HDF5, EEGLAB or Homer readers, an encrypted or corrupt recording, and the EDF/BDF header reasons (`edf-headers-*`: an unread patient or recording field) are never covered, nor is a report with no per-reader tally.
  A recording field that can name a person left unread (`person-field-unread`) is never covered either, and is refused as `person_field_unread` (ADR 0157 names each date reader's cases).
- **Screen states**: `review`, `not-screened`, `partially-screened` and `clean-edf-only-others-unscreened` as before, and an `unchecked` screen only when every gap is such a partial read (the classifier calls a screen whose findings are all dates and whose read is incomplete `unchecked`). A `dates-only` screen needs no acknowledgment (its gate is clear), so a batch records none.
- **Only when the upstream is openly accessible** (review round 1): DataCite's access-rights statement (`info:eu-repo/semantics/openAccess` and its COAR and word forms) and the repository's own field where NEMAR reads one (Zenodo's `access_right` and `status`, figshare's `is_embargoed` and `is_confidential`, a Dataverse installation's restricted files); OpenNeuro's public snapshots and PhysioNet's open projects are open.
  Any restricted, embargoed or closed word wins over an open one, a record that says nothing is unknown, and unknown or a failed read is not eligible (`upstream_access`).
- **Only when the dataset credits the upstream.** The source the lineage read from its own record (DataCite, OpenNeuro or PhysioNet), with an open, compatible license (the existing rule; NonCommercial still counts), must be declared by the dataset itself, in `dataset_description.json` `SourceDatasets` or the deposit attestation.
  A source found only in the README or in NEMAR's `.nemar/metadata.json` is not a credit (`lineage_not_credited`).
  Conversion and curation edits never disqualify.
- **The record**: the reason reads `public-upstream: declares upstream <DOI> (<license>, open access), credited in SourceDatasets; not read by NEMAR: <formats>; acknowledged: <kinds>; policy <url>`; it makes no claim that the recordings are the upstream's own bytes.

Kept with a person, by the lead's call: every kind outside the closed table, including `local-user-path`, `mat-freetext` and every free-text kind (a converter may have added them), `edf-startdate-unparsed` (text in a date slot); an unread sidecar, table, text or code file; a failed side read; photo, face and questionnaire files and BIDS photographs; and `not_measured`, which is about image files in the history, never a recording format, so the credit does not speak to it.
A kind added to the scanner is never acknowledged in a batch until it is placed in the table.
The rule is `screenEligibility` and `lineageEligibility` in `shared/upstream-ack.ts`.
