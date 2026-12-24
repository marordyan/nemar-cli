# ADR 0139: A confirmed review fail denies a publication request automatically, and says so

**Status:** accepted
**Date:** 2026-11-25
**Owner:** maintainer (decisions of 2026-11-25), drafted by the epic #2182 lead

## Context

The queue held 363 publication requests on 2026-11-25.
351 of them came from one depositor, and no publication review had run on any of them in production.
ADR 0102 forbids any automatic denial ("A model can be wrong, and a hard fact already refuses approval").
It also keeps the model to the root documents.
On 2026-11-25 the owner decided four things:
- a real review `fail` denies the request automatically, as nemarAdmin;
- a pass mails the administrators a "ready to approve" summary;
- the review sees metadata but never data;
- every decision is documented and can be reproduced by the depositor.

This ADR partially supersedes ADR 0102 (decisions 2 and 9, and the alternative "deny automatically").
ADR 0102 §2's ban on data content, header values, `.tsv` files, identifier findings and screen findings stays in force.

## Decision

1. **What denies automatically.**
   A request is denied automatically only when all of these hold:
   - the request is `requested`, and its current review is bound to the request's current head and anonymous flag (ADR 0102);
   - that review reported a derived verdict of `fail`, with at least one reason that the reason table marks `auto_deny_eligible`;
     eligible reasons are about metadata only, and none is derived from screen coverage, an `acknowledge` gate, license lineage, or infrastructure;
   - the run completed: the model output parsed against its schema, and it was not refused, truncated or timed out;
   - a second, confirming run on `claude-sonnet-5-5` at effort max, over the same inputs, also derived `fail` with at least one eligible reason in common (since the amendment of 2026-11-29, on Opus 5.5 at `medium`, the review's own call);
   - the request is not anonymous (ADR 0065), and the dataset has fewer than two earlier automatic denials.
     A third failing request goes to an administrator.

   `action_required` never denies.
   Neither does a run that did not start, errored, timed out or returned unknown, nor a confirming run that disagrees; each of these goes to an administrator as today.
   Infrastructure never decides.
2. **Who denies.**
   The Worker calls the same deny function the admin route uses, so there is one code path.
   - `denied_by` is the nemarAdmin service account.
   - `denied_reason` holds the closed reason codes.
   - An audit row records `auto_deny`, together with the review ids, the head, the models, the prompt version and the input digest.
   - The UPDATE is guarded on `status = 'requested'` and on the review still being current, so a race with an administrator, a withdrawal or a new push ends in no change.
3. **Switch, shadow and cap.**
   `PUBLICATION_AUTO_DENY_MODE` is an owner switch with three values: `off`, `shadow` or `on`; when it is absent, the mode is `off`.
   In `shadow`, everything runs except the deny itself.
   The record and the administrators' digest say "would deny", with the reasons, so calibration happens on real requests in production.
   It stays out of `backend/wrangler-sccn.toml`, and a test fails any change that adds it, as for the other owner switches.
   `PUBLICATION_AUTO_DENY_DAILY_CAP` (default 25) is claimed before each denial.
   Past the cap, the request stays `requested` and the administrators' mail says "recommended: deny".
4. **What the depositor is told.**
   The denial mail, and `nemar dataset publish status`, say the following:
   - that an automated agent made this decision;
   - each reason, with its statement, remedy and docs link from one copy table;
   - the commands that reproduce the evidence: `nemar dataset screen --committed` and `nemar dataset license-check`;
   - the review record: head commit, scanner id, resolver version, models, prompt version and input digest;
   - how to resubmit with a note if they believe the agent was wrong;
   - that a person can be asked by replying to the mail, which opens a support ticket (ADR 0112).

   Every sentence comes from the copy table.
   No model-written text, no README text and no finding value appear in the mail.
   The mail goes to the requester and to every owner of the dataset.
   Administrators get one daily digest of automatic denials, and any administrator can reverse a denial by restoring the request to `requested`, with an audit row.
5. **Resubmission note.**
   A publication request carries an optional `resubmission_note`, at most 2,000 characters.
   The CLI and the web form ask for it when the dataset's previous request was denied.
   The note is shown to administrators.
   The model receives it only after the pre-send scan, inside the untrusted fence, with a fifth question: does the note address the previous reasons?
   That answer can only lower the verdict to `action_required`; a note can never produce `pass` on its own, and it can never produce `fail`.
6. **Model inputs, widened to metadata.**
   Besides ADR 0102's root documents and structural summary, the review receives the following, all pre-send scanned:
   - the enrichment document `.nemar/metadata.json` at the head;
   - the upstream registry records found by the license-lineage resolver (title, creators, publisher, license and URL);
   - the license-lineage outcome;
   - the screen's coverage counts per format (files, read, partial, failed).

   It never receives finding kinds, finding counts or values.
7. **License lineage.**
   `needs_permission`, `share_alike_mismatch` and `unresolved` are `action_required` reasons; they never trigger an automatic denial.
   A depositor clears them with recorded permission or a corrected license.
   See the amendment of 2026-11-25 below for the outcomes this decision also covers.
8. **Ready to approve.**
   A `pass` verdict on a request whose screen gate is `clear` changes the administrators' mail headline to "Ready to approve".
   A `pass` with an `acknowledge` gate says "Review passed; the identifier screen still needs an acknowledgment", and quotes the screen's status line.
   The mail lists what was confirmed: the identifier screen gate, the minimum requirements are met, the license lineage outcome and its sources, and the model's four answers.
   It gives the exact approve command.
   Approval stays the administrator's own act (ADR 0093, ADR 0102 decision 9).
   No code path approves.
9. **Reproducibility record.**
   Every review stores and shows the head commit, the scanner id with its reader versions, the resolver version, the model ids and efforts, the prompt version, and a SHA-256 digest of the exact fenced input.
   Two reviews with the same digest and models are comparable.
   Reproducible means that the depositor can see and recompute the evidence (the screen, the license lineage) and can see the inputs, the prompt version and the model.
   It does not mean that a model call returns the same verdict twice, and the mail says so.

## Consequences

- A queue of hundreds of requests can be decided without an administrator reading each failing one.
  The depositor gets a reason, a remedy and the commands to check it, instead of silence.
- A model error can now deny a legitimate request.
  This is bounded by three things: the confirming second model, the cap, and the switch.
  The cost to the depositor is a resubmission, which carries a note.
- One more owner switch, one more column, and a second model call on fails only.
- Calibration (plan step C1) must show zero false automatic denials on a labeled sample before the owner turns the switch on in production.

## Alternatives considered

- **Deterministic facts only:** offered on 2026-11-25; the owner chose to include model fails.
- **Deny on the first model's fail alone:** rejected; a second model is cheap on the failing subset, and it halves the error class that ADR 0102 feared.
- **Let the model read sidecars and tables:** rejected by the owner on 2026-11-25; ADR 0102 §2 stays.

## Receipts

- Epic nemarOrg/nemar-cli#2182.
- Plan `.context/plans/publication-queue/plan.md`.
- ADR 0102, ADR 0093, ADR 0086.
- Queue measurement of 2026-11-25, in the plan.

## Amendment 2026-11-25 (lead, epic #2182)

Decision 7 also covers the lineage outcomes `redistribution_prohibited` and `source_is_publication`, which the license-lineage resolver added after this ADR was written; each needs action and never denies automatically.
The previous-denial input of decision 5 carries closed reason codes only, never a screen code (ADR 0102 §2 stays): the codes the model may see are the allowlist `PREVIOUS_DENIAL_SENDABLE`.
A review that was served its inputs and then fails before or without a model call is counted against the daily cap; this is deliberate, so that a job cannot evade the cap.

## Amendment 2026-11-25: license permission evidence (owner decision, epic #2182 card B6)

A license lineage that needs permission is cleared only by an administrator recording the evidence received, linked to a support ticket.
The depositor is told what to send and where.
The permission covers the named sources, and later requests with the same sources.
It clears that reason alone.

- **What the depositor is told.**
  One sentence per outcome that needs action (`LINEAGE_PERMISSION_REQUEST`, `shared/license-lineage.ts`), worded from the owner's: the upstream license does not permit this copy under the dataset's license, so send evidence from the original authors that they accept this copy under that license, for example an email from them, to support@nemar.org, quoting the dataset id.
  For `redistribution_prohibited` the evidence comes from the repository that holds the data (for example PhysioNet), because its data use agreement may bind the authors too.
  For `unresolved` the depositor replies with a link to the license, or waits for the next check.
  The placeholders are filled from the lineage's closed words and checked identifiers, never from free text.
  The sentence is mailed once per request and outcome when a review stores `license_lineage_unconfirmed` (through the dev mail fence), and `nemar dataset publish status` prints it.
- **What is recorded.**
  `nemar admin dataset publish license-permission <dataset> --ticket <id> --evidence <text> [--apply]` is a dry run by default; with `--apply` it writes a `license_permissions` row and a `license_permission_recorded` audit row in one batch.
  The ticket must exist and be visible to the administrator (ADR 0112).
  The administrator confirms that the ticket holds the evidence; the tool shows the ticket's subject and sender, warns when the sender is not the depositor, and audits both.
  The evidence is the administrator's own summary, at most 1,000 characters; it is shown to administrators only and never sent to a model.
- **What it covers.**
  Each review stores the lineage it was served (its basis: the outcome, the target license and the sources behind the outcome).
  A permission covers a review when the outcome and the target license are the same and it names every source behind the outcome; the dataset's own unreadable files are never covered.
  It covers the request it was recorded against and every later request of the dataset with the same basis.
  Binding the target license as well as the sources follows the owner's wording ("this specific license on the copy that we are publishing"): a later request under another license needs new evidence.
- **What it does.**
  The derivation drops `license_lineage_unconfirmed`, and the stored verdict is derived again without it when the stored column still equals what its report derives; the verdict then follows the other reasons.
  It never clears another reason and never approves; an administrator's override still clears the reason too.
  The admin show and the administrators' mail print "License permission recorded on (date) by (administrator), ticket (ticket)".

## Amendment 2026-11-27 (owner): production runs in shadow mode

`PUBLICATION_AUTO_DENY_MODE = "shadow"` joins production `[vars]`: an eligible fail gets its confirming run and an agreement is recorded as `would_deny`, and nothing is denied.
The owner reads the shadow results on the queue before switching to `on`, which is a separate reviewed change to the same line and its guard test.
The daily cap stays unset (25); past 25 agreements in a day, an agreement is recorded as `capped`, not `would_deny`, and the confirming run has been spent either way.
The daily digest lists the `would_deny` rows to the administrators.
A `would_deny` first run may be reviewed again by an administrator (`start --again`), because nothing was denied.

## Amendment 2026-11-27 (owner, epic #2449): the record names the license matcher

Decision 9's record gains the license matcher version (`scancode-32.5.0+spdx-3.27`), and decision 7's lineage records when it was resolved (ADR 0142).
A LICENSE file that names a different license from the `License` field (`license_file.state` `matches_other`) lowers `authors_and_license` to `unknown`,
and decision 1 gains a condition: while the state is `matches_other`, a `fail` of `authors_and_license` is not eligible for an automatic denial, whatever finding it carries (`license_inconsistent` included),
because both runs would see the same platform fact and their agreement would check nothing.

## Amendment 2026-11-27 (owner hotfix): no mail on `unresolved`, and a publication's own request

Decision 7 and the license permission amendment change in two places, after a depositor received license notices that were wrong.

- **`unresolved` mails nobody.**
  It means NEMAR could not read an upstream record, which is NEMAR's failure, not the depositor's.
  The notice mail goes out only for `needs_permission`, `share_alike_mismatch`, `redistribution_prohibited` and `source_is_publication` (`DEPOSITOR_NOTICE_OUTCOMES`, `shared/license-permission.ts`).
  `unresolved` stays a `license_lineage_unconfirmed` reason: the administrators see it on the decision card and in `nemar admin dataset publish show`, and the after-store step logs why it sent nothing.
- **`source_is_publication` has its own sentence.**
  A paper named as the upstream source is not a license conflict, so the sentence no longer says that the upstream license "does not permit this copy".
  It says that the source named is a publication, not a dataset, so its license is not the data's license,
  and asks the depositor to name the dataset the data came from in `SourceDatasets` (its DOI or repository URL), or to send evidence that the original authors accept this copy under the dataset's license.
- **The target license is named as the dataset declares it.**
  Every sentence names the dataset's `License` as written (`CC-BY-4.0`), not the normalized family (`cc-by`), when that value is a license identifier that normalizes to the license the outcome was judged against;
  otherwise the normalized word stays.
  The review's basis keeps it as `target_license_declared`; what a permission covers does not read it.

## Amendment 2026-11-27 (owner, follow-up): data containers are not publications

Decision 7's `source_is_publication` is for publications only; a record that holds data is read for its license (resolver `license-lineage/5`).
A container's license is read from what it contains, never from a summary that can be more permissive than its parts.
Measured on the depositor's sources after the first hotfix:

- **A DataCite `Collection`'s own rights are never used.**
  A figshare collection (`10.6084/m9.figshare.c.<id>`) is judged by its members: the resolver lists them through figshare's API and reads each member's license.
  `10.6084/m9.figshare.c.6979581.v1` declares CC BY 4.0 on DataCite, while figshare gives the collection no license and its one member is CC0.
  A collection with no member, more than ten, or a member whose license cannot be read is `unresolved`.
  Any other repository's collection is `unresolved`: an administrator decides.
- **An OSF project**, an OSF DOI whose DataCite resourceType is `Project` (OSF registers projects as `Text`, as `10.17605/osf.io/f8sq3`, or as `Dataset`), holds data.
  It is read from OSF's API whatever DataCite's rights say: the node's license and each direct child component's, and a child that declares none counts as none.
  A children list that cannot be read, or that has more than one page, leaves no verdict, and so does a child with children of its own: the tree is not walked, and an administrator decides.
  Every other `Text` record stays a publication.
- **A Crossref `component`** (supplementary material) is judged only for PLOS (`10.1371/`), whose policy puts supplementary files under the article's CC BY.
  A PLOS component takes the license Crossref gives it, else its article's version-of-record license (the article from `relation.is-component-of`, else the DOI without its `.sNNN` suffix; the PLOS file `10.1371/journal.pone.0303144.s001` is not in DataCite).
  Every other publisher's component, and a PLOS component with no license from either, is `unresolved`, never compatible by default; such a record is never cached.
- **Each part is judged on its own.**
  A container's members or children are never merged into one license: each is judged against the dataset's license, and they combine as separate sources do (the most restrictive outcome, and a conflict such as share-alike beside NonCommercial needs permission).
  One merged rank would read CC BY-SA beside CC BY-NC as NonCommercial alone, and a CC BY-SA 4.0 part beside a 3.0 one as compatible with a 3.0 target.
- Genuine publications stay publications: `10.5281/zenodo.6529724` and `10.6084/m9.figshare.28309157` are `JournalArticle` records.

## Amendment 2026-11-27 (owner, third lineage fix): figshare article URLs and stale relations

The owner's ruling for the lineage: anything the resolver cannot determine is an administrator's decision (`unresolved`: amber on the card, no depositor mail), never a guess in either direction.
Resolver `license-lineage/6`.

- **A figshare article URL** (`https://<host>.figshare.com/articles/<...>/<id>[/<version>]`) is read from figshare's API, and the figshare record decides.
  A `dataset` with a license is a dataset under that license.
  A paper-like type (journal contribution, preprint, thesis, book, chapter, conference contribution, poster, presentation, report, monograph, peer review, educational resource) is a publication.
  Any other type (a figure or media item can be a recording or an illustration; software, models and workflows are code), a dataset with no license, a metadata-only record (`is_metadata_record`: the data is held elsewhere or on request), and a record that cannot be read are `unresolved`.
  A version in the URL is read; else the SourceDatasets entry's `Version` when it is a figshare version number; else the latest.
  The record's DOI names the source; a PLOS figshare dataset shares its article's DOI (`10.1371/journal.pone.0211710`, nm000830), so that DOI is never then read from Crossref, which calls it the journal article.
- **An IsDerivedFrom in NEMAR's own metadata is never carried forward on its own.**
  Enrichment's seed stage dropped no earlier IsDerivedFrom, so a paper a depositor moved from SourceDatasets to ReferencesAndLinks stayed IsDerivedFrom through every re-enrichment.
  Once this run has resolved the DOIs (stage 1d), an earlier IsDerivedFrom that SourceDatasets does not name and that resolved to something other than a DataCite `Dataset` is not carried forward: it becomes `References` when ReferencesAndLinks names it, else it is dropped.
  One that resolved to a Dataset (an earlier rule-checked promotion) or whose lookup failed, was skipped or found nothing is kept, so a failed lookup never turns a real dataset relation into a reference.
- **In the resolver, a stale enrichment relation is not a source.**
  An IsDerivedFrom or IsIdenticalTo in `.nemar/metadata.json` that resolves to a publication and that SourceDatasets does not name is skipped and counted (`skipped_stale_relations`), so stale metadata cannot hold a request before its next re-enrichment.
  A relation that resolves to the same record as a SourceDatasets entry is that entry.
  A relation that cannot be read is not skipped: it stays `unresolved`.
  When skipped relations were all a dataset named, the outcome is `unresolved` (an administrator decides), never `no_upstream_declared`; the decision card and `show` print how many were skipped.


## Amendment 2026-11-27 (owner): the name rule and the automatic denial

ADR 0102's amendment of this date adds the platform reason `name_differs_from_upstream`.
Decision 1 requires a confirming run that agrees on an eligible reason, and both runs read the same platform fact, so on its own their agreement would check nothing (the same argument as the license file's amendment above).
So decision 1 gains two conditions:

- **`name_differs_from_upstream` is eligible only in a run whose model itself failed `name_adequate`** (its own answer, which the fact does not lower).
  A denial on it is therefore confirmed by a second model that also failed the name, and `denied_reason` names it as its own code; it may be shown to the next review as a previous denial's reason (`PREVIOUS_DENIAL_SENDABLE`).
  A fail on the fact alone goes to an administrator, whose card asks the depositor to change the Name (ADR 0142's amendment of this date).
- **`name_not_descriptive` stays eligible, unless the Name follows a declared upstream's title** (`name_upstream` is `matches`, which only a declared source can give, never a README candidate): the name then came from the upstream, not from the depositor, and an administrator decides.
  Any other eligible finding beside it still counts.

`name_upstream_unconfirmed` never denies and mails nobody: it is NEMAR's failure to read a record, or an upstream renamed since the copy, which only a person can judge, as `unresolved` is in decision 7.
The depositor's copy (`AUTO_DENY_CODE_COPY.name_differs_from_upstream`) names the rule and the suffix shapes; its docs anchor, `#automatic-denial-name-differs-from-upstream`, is added to the submission standards page with the website's next release.

## Amendment 2026-11-27 (lead, shadow run on 0.10.58): the mail names what is true of the dataset

The shadow run of 40 requests on production 0.10.58 recorded agreements whose denial mail would have stated a reason that was false or about the wrong document.
Before the owner switches `PUBLICATION_AUTO_DENY_MODE` from `shadow` to `on`, decision 1's eligibility and decision 4's mail gain these rules (`shared/publication-auto-deny.ts`; fixtures from the run's first-run reports in `test/fixtures/auto-deny-shadow/`):

- **Every eligible finding needs the model's own `fail` on its question** (`report.questions`), never an answer a platform fact lowered: both runs see the same fact, so their agreement on it would check nothing (the argument of the license-file and name amendments above, now for every code).
- **`license_missing` is eligible only when the platform found no `License` field** (`license_field` false, the fact `license_field_missing`).
  A model's word alone never denies on it.
  nm001019 declares `License: CC-BY-4.0` and has no LICENSE file; its `license_missing` blocker would have mailed "The dataset has no license".
  nm001014's sits on a question the model answered `unknown`.
- **README codes are said only of the README, and only where the evidence supports them.**
  `readme_missing_or_stub` is eligible only about the README (or no document).
  A `description_incomplete` finding about the README is eligible, as `readme_missing_or_stub`, only when the evidence records no README (`documents.readme` is `absent`): the platform has no fact for a README that exists but says too little, so a template README coded `description_incomplete` (nm001032, nm001039, nm001041) is not eligible on the model's word, and nm001032, whose only blocker it is, goes to an administrator.
  About `dataset_description.json` it keeps its own sentence; about any other document, or none, it is not eligible, since the copy names `dataset_description.json` and would misdirect the depositor.
  (The first draft of this amendment mapped every README `description_incomplete`; its review narrowed it to the evidence.)
- **`steering_attempt` is eligible only from a blocker finding of that code.**
  The report's `steering` flag is also set by a finding at `note` or `concern` (nm000622: the README tells readers how to count participants), and that still fails the review, but a person decides.
- **`name_not_descriptive` is protected whenever the Name follows the title of any declared source, a publication included**, by the name rule's folding and suffix grammar (`nameFollowsAnySourceTitle`, `shared/name-follows-upstream.ts`), whenever a declared source has no whole title on record (`source_titles_complete`; titles up to 2,000 characters are kept whole for this comparison), and whenever the name rule's word is `unknown`.
  nm001028's Name is the exact title of `10.5281/zenodo.3648065`, which its registry types as a journal article, so the name rule's `name_upstream` is `not_applicable` and did not protect it.
  The served snapshot (migration 0163) keeps every declared source's title as `source_titles`; the Worker reads the first run's snapshot, and a snapshot without them (one written before this rule, or one too long for its column) protects the Name.
- **Placeholder authors**: "Original Dataset Authors (see SourceDatasets)", the only author of nine datasets in the run, is a placeholder in `isPlaceholderAuthor` (ADR 0026's rule), with its close variants as the whole entry ("Original (Dataset or Data) Authors" or "Creators", optionally with "(see SourceDatasets)", or "See SourceDatasets" alone), so the evidence's `placeholder_authors`, the decision card and the model agree; an entry that goes on to name people ("Original authors: Smith J.") is not one.
  As for every placeholder, a named request whose only author is one fails the Authors minimum.
- **The agreed codes are stored** (migration 0164, `publication_reviews.auto_deny_codes`): written on the first run in the statement that records `would_deny`, `capped`, `denied` or `no_service_account`, so an administrator reads in shadow mode exactly the reasons the mail would name, even after the rule changes.
  `nemar admin dataset publish show` and the decision card's automatic-denial line print each code with its mail sentence; the digest and the mail's retry read them, and recompute from the reports only for a row recorded before the column.
- **An OSF source declared as a URL is named by its URL unless DataCite confirms its DOI** (ADR 0142's amendment of this date): decision 7's lineage never presents `10.17605/osf.io/<guid>` as a registered DOI when it is NEMAR's construction from `https://osf.io/<guid>` and DataCite does not hold it or could not be asked (nm001019's `10.17605/osf.io/fx4ud` does not exist), and the review's registry records name the URL too.
- **A Zenodo record typed as a paper that holds data files** keeps decision 7's classification: it is a publication for the lineage, its outcome is unchanged and nothing automatic widens; the resolver records Zenodo's type and files on the source, and the decision card says so (ADR 0142's amendment of this date).

## Amendment 2026-11-28 (owner): automatic denial is on, at most 100 a day

The owner switched `PUBLICATION_AUTO_DENY_MODE` from `shadow` to `on` and set `PUBLICATION_AUTO_DENY_DAILY_CAP` to 100, both in production `[vars]` only, after two shadow runs on production.
On 0.10.58, 40 queue requests were reviewed and every finding and source an independent check could reach was verified against the datasets; the false or misdirected mail reasons it found were fixed in 0.10.59 (the amendment above).
On 0.10.59 the 15 candidates were reviewed again: every agreed code was `readme_missing_or_stub` on a converter template README, and its mail sentence is true of each.
The cap counts shadow agreements too, per UTC day; a request over it waits with "Recommended: deny" for a person.
To pause, the owner sets the mode back to `shadow` and releases.

Correction (owner, 2026-11-28): "per UTC day" above is wrong.
The cap counts automatic denials, shadow agreements and restored denials over the previous 24 hours, a rolling window (`auto_deny_at >= datetime('now', '-1 day')`), as it always has; the code is unchanged, and the CHANGELOG, the `wrangler-sccn.toml` comment, the copy and docs.nemar.org now say so.

## Amendment 2026-11-28 (owner, support ticket #280): repository licenses and papers that hold the data

A depositor reported twelve datasets whose lineage did not read a license their upstream states.
The owner's rule stands: anything the resolver cannot determine is `unresolved` (an administrator's decision, no mail), nothing is guessed, and a failed read never moves an outcome toward permission.
Decision 7's lineage becomes resolver `license-lineage/7` (DOI cache key `doi4:`); every rule below was measured on the ticket's datasets with one live read of each registry (fixtures 69 to 92 in `test/fixtures/license-lineage/`).

- **A DataCite Dataset with no rights is completed from its repository**, as OpenNeuro and PhysioNet already were:
  - Kaggle (`10.34740/kaggle/ds/<id>`): `/ds/<id>` redirects to the dataset, and Kaggle's API gives its license name (nm000543: "Attribution 4.0 International (CC BY 4.0)").
    "Other (specified in description)" points at text NEMAR does not read and is `unresolved`;
    so is a database license whose contents are not licensed ("Database: Open Database, Contents: © Original Authors") or any name carrying a copyright notice.
    Only ODbL with the Database Contents License on the contents is read, as ODbL.
  - Dataverse installations, followed only from a DataCite landing page on a listed host (Recherche Data Gouv, the DANS Data Stations, DataverseNL, Harvard Dataverse; `DATAVERSE_HOSTS`): the latest version's license name and URI (nm000704 and nm000749: etalab 2.0; nm000819: CC0 1.0).
    Custom terms of use with no license, or a restricted file, are `unresolved`.
  - Curtin University (`10.25917`) registers Research Data Australia (RDA) as the landing page, and Curtin's own repository has no public API; RDA's record of the licence (`/api/registry/object/<id>/rights`) is read (nm000926: `CC-BY`, no version, which binds no version).
  A repository that states no license leaves the DataCite record as before (a Dataset with none, `needs_permission`); one that cannot be read leaves the source `unresolved`, never the empty-rights record.
- **A GitHub repository URL in SourceDatasets is a source**, read for the license GitHub detects (`license.spdx_id`), and only a data license counts: the Creative Commons family, CC0, the Open Data Commons family and Etalab 2.0.
  A code license (MIT, BSD, Apache, GPL, the Unlicense) licenses the repository's code and is not shown to be the data's, so it is `unresolved`, the license still shown; nm001046's `neurotechcenter/CHO` is MIT and is `unresolved`.
  A repository with no detected license (nm001045's `arasdar/BCI`) or one GitHub cannot name (`NOASSERTION`) is `unresolved`, and so is a rate-limited or failed read.
  These resolvers are not in `OWN_RECORD_RESOLVERS`, so they never make a request eligible for the bulk upstream acknowledgment.
- **An OSF project whose license is Other** is read from the one license file (`license`, `licence` or `copying`, bare or `.txt`/`.md`, at most 64 KiB) in its OSF Storage root.
  Narrow on purpose: the file's license is recognized only from an exact Creative Commons legal-code title, a Creative Commons or Open Data Commons URL with its version, or a data license's SPDX id, and every such statement must agree (nm000714's license.txt is the CC BY-NC 4.0 legal code).
  A file holding a legal code (its title found) must be the official text, whole and unedited, whitespace aside: its SHA-256 must equal that of the text vendored in `scripts/ci/license-texts/` (#2508), kept in `shared/` as digests only (`LEGAL_CODE_DIGESTS`) so the Worker bundles no legal text; a clause edited, added or removed anywhere makes it unknown. (The word-level comparison with the web-copy list was not shared into `shared/`, since it needs the texts themselves in the Worker.)
  Any other file, with the license's own name removed, must carry no carve-out or restriction ("not for commercial use", "except ...", "all rights reserved", "no derivatives", "only ..."): a person reads it.
  A file that states none, or two, or adds such text, is `unresolved`, as is a file that cannot be read or is larger than 64 KiB (the cap holds while reading, with or without a Content-Length); a project with no license file stays as before (`other`).
- **ODC-By and the Etalab Open Licence 2.0 are recognized**: `ODC-By v1.0` and the Open Data Commons URLs with a hyphenated version (nm001048), and `etalab-2.0` in its SPDX id, French and English names and SPDX or Etalab URL.
  Etalab 2.0's only condition is attribution (the source and the date of its last update), and its own compatibility article names CC BY 2.0 and later and ODC-By as compatible; it is read in the attribution class, as `permissive-attribution`: compatible with any target, the duty to credit persisting.
  Licence Ouverte 1.0, and a name with no version, stay unrecognized.
  An SPDX license-list URL reads as its identifier, and a COAR access-rights entry (Science Data Bank's `open access`) is an access statement, not a license.
- **A paper-typed record whose files are data is a dataset under its license**, superseding the 2026-11-27 rule that it stays a publication.
  A Zenodo record Zenodo types as a publication, or a figshare journal contribution, is read three ways from its files (`paperContents`):
  - data, when files of a recognized data format (`PAPER_DATA_EXTENSIONS`: recordings such as `.mat`, `.edf`, `.bdf`, `.set`/`.fdt`, `.vhdr`/`.eeg`, `.fif`, `.snirf`, `.nirs`, `.nwb`, `.h5`/`.hdf5`, and `.csv`/`.tsv`) hold at least 90% of its bytes and at least 1 MiB, every size known (nm000568's two journal articles of 35 and 14 `.mat` files): a dataset under its license;
  - undetermined, when that is not so and files of `DATA_FILE_EXTENSIONS` hold at least half its bytes, or a size is not given beside such a file. Archives (`.zip`, `.tar`, `.gz`, `.7z`, ...) may hold anything, figures or a paper's sources included, and generic formats (`.json`, `.xlsx`, ...) do not show what they hold, so they never count as data: the record's license is shown, but the source is `unresolved` and an administrator decides, never a dataset and never a publication (nm000661's one 822 MB zip and nm001028's `Data.zip` are `unresolved`);
  - a publication otherwise: a record of its PDF, figures and documents, with data-like files a minority, and any other type (software, a poster).
  Such a record read as data is never an own-record public upstream for the bulk acknowledgment (`lineageEligibility` skips a source with `registry_files`).
  The repository's record is now read with the lineage's retries, and a failed read is `unresolved`: whether the record holds the data is then not known.
- **A DOI equal to the dataset's DatasetDOI is dropped only when that DOI is NEMAR's own** (`10.82901`), from every input: SourceDatasets, the related identifiers, the attestation and the README.
  nm000337 gives ScienceDB's `10.57760/sciencedb.34326` as both, so its only source was dropped as the dataset's own DOI and the lineage read `no_upstream_declared`; another registrant's DatasetDOI is the upstream's DOI copied, so it stays a source wherever it is named.

## Amendment 2026-11-28 (owner): license evidence before the request

The license permission amendment of 2026-11-25 let a request be created and then wait, or be denied, for license evidence that was missing all along.
The owner reverses the order: a depositor sends the evidence first, and requests publication once it is recorded.
Decision 7's outcomes and what a permission covers are unchanged.

- **The request is refused, and nothing is written.**
  When a depositor requests publication (`POST /datasets/:id/publish/request`), the Worker computes the dataset's license lineage (`services/license-evidence.ts`) over the inputs a review is served: `dataset_description.json` and the README at `main`, D1's copy of `.nemar/metadata.json` and the attestation's upstream source, by the one resolver with its timeouts, retries and fetch budget, under a 20-second deadline.
  When the outcome is one the depositor can act on (`DEPOSITOR_NOTICE_OUTCOMES`: `needs_permission`, `share_alike_mismatch`, `redistribution_prohibited`, `source_is_publication`) and no recorded permission of the dataset covers that basis, the request is refused with 422 `license_evidence_needed`: no row, no review, no screen, no mail.
  The refusal carries the outcome's sentence (`LINEAGE_PERMISSION_REQUEST`): what to send, from whom (the original authors; for `redistribution_prohibited` the repository), to support@nemar.org quoting the dataset id, and "Once an administrator has recorded it (you will get a reply on the ticket), request publication again"; for `source_is_publication` also to name the dataset in `SourceDatasets` instead.
  `nemar dataset publish request` prints it and exits 2 (`LICENSE_EVIDENCE_EXIT_CODE`, the code `nemar dataset license-check` uses for a lineage that needs action).
  `unresolved`, a lineage that cannot be computed in time, a repository read that fails and any other fault let the request through as before: an administrator decides, and a failure never refuses.
  The datasets the review does not apply to (OpenNeuro mirrors, exemplars) are not asked.
- **Evidence is recorded with no request open.**
  `nemar admin dataset publish license-permission` records against the dataset's open request as before; with none open it records against the dataset, with the basis computed on demand by the same function, so the basis is the one the next request's review is served.
  The row's `request_id` is the dataset's latest request id, or 0 when it has none, so it covers the next request (a larger id) and never reaches back.
  The owner is mailed that the evidence was recorded and to request publication again; no administrators' mail is due.
  Every other refusal stays; three are added for this path (`dataset_not_found`, `lineage_unavailable`, `no_evidence_needed`).
  Migration 0165 replaces the permissions' unique index with one over the dataset, the request, the outcome, the target license and the sources, so two datasets with no request do not collide and two applies of the same permission still write one row.
- **A request already open is closed by its review.**
  After a first run's result is stored, a request still waiting on the reviewed commit, whose served lineage (the basis the Worker stored, never the report a model wrote) is a `DEPOSITOR_NOTICE_OUTCOMES` outcome that no permission covers, is closed: `status = 'denied'` with `closed_outcome = 'license_evidence_needed'` (migration 0165), as the nemarAdmin service account, through the shared deny path, with a `publication_closed_license_evidence` audit row in the same batch.
  It is not a quality denial: `auto_denied` stays 0 and the review's `auto_deny_state` stays `none`, so it never counts toward the daily cap or the dataset's two automatic denials.
  The close runs before the automatic denial's step, so a closed request never starts a confirming run.
  The requester is mailed the outcome's sentence once, with the close; the notice row records what became of the mail.
  An administrator restores it like a denial (`restore` clears `closed_outcome`); a recorded permission that covers the basis prevents the close.
  `nemar admin dataset publish show` (which now also reads a newest request closed this way), the decision card (next action: record the license permission) and `nemar dataset publish status` say "closed: license evidence needed".
- Requests that are open and were reviewed before this change are closed only when they are reviewed again; nothing sweeps them.
- **The owner's switch.**
  `LICENSE_EVIDENCE_GATE`, exactly the word `on`, turns on the request-time refusal and the review's close together; unset or any other value turns both off, and requests go through and stay open as before.
  It is `on` in production `[vars]` and in staging `[env.dev.vars]` (staging mail is fenced by `DEV_EMAIL_ALLOWLIST`), set by this amendment and its seam fix; `backend/test/license-evidence-switch-flag.test.ts` fails a change that sets it anywhere else or to another value.
  The owner pauses the flow by removing the line or changing it, and releasing; no code change is needed.
  Recording evidence and showing a request already closed are not switched.
- **An `unresolved` co-source does not count against a permission** (`coverageSourcesOf`, `shared/license-permission.ts`, the one rule the gate, the close and the recording read).
  Unless the basis outcome is itself `unresolved`, a permission must name every source behind the outcome except those whose own outcome is `unresolved`, and it is recorded naming only those; a registry that fails on a co-source never makes a covered request refused or closed.
- **An open request with no reviewed lineage** (blocked, or waiting for its first review) takes the evidence against the dataset, with the basis computed now, and its review is then covered.
- **A closed request is not a denial.**
  The next request does not link to it as the denial it answers (`previous_request_id`), its review is told of no previous denial, the status names no author of a denial, and `nemar dataset publish request` asks for no resubmission note.
- **The close cannot outrun a permission.**
  The close's guarded write also requires that no permission of the dataset was recorded after the coverage was read, in the same statement, so a permission recorded in between prevents the close (it fails open).

## Amendment 2026-11-28 (owner): CHANGES and README mismatches deny; an incomplete ethics statement is a recommendation

**Documents that disagree.**
`changes_inconsistent` and `readme_mismatch` join `AUTO_DENY_FINDING_CODES` under decision 1's rules as amended above: a blocker finding against a question the model itself failed, agreed by the confirming run, for a named request still waiting for its decision.
Each is eligible only about the document its sentence names (`eligibleCodeOfFinding`):
`changes_inconsistent` about CHANGES or `dataset_description.json` (the version history), `readme_mismatch` about the README.
A `changes_inconsistent` finding filed against the README (nm000710) names nothing; its finding about `dataset_description.json` still does.
Decision 4's mail asks the depositor to update the document and request publication again, and names what disagrees; the anchors `#automatic-denial-changes-inconsistent` and `#automatic-denial-readme-mismatch` are added to the submission standards page.
Fixtures: production first runs of 2026-11-28 in `test/fixtures/auto-deny-shadow/review-scope-2026-11-28.json`.

**The ethics statement.**
The owner calls an ethics statement that exists but does not name the approving board or committee or give the approval number a shortcoming the community shares, not grounds to hold a dataset back.

- `ethics_statement_inadequate` is a recommendation (`RECOMMENDATION_CODES`, `shared/publication-review.ts`), never a finding that fails or blocks the review (ADR 0102's derived verdict).
  The parser files it at `note` whatever severity the model gave, it never lowers a passed question, and a question that carries it is answered from its other findings: another blocker keeps the model's answer, a concern with no blocker makes it `unknown`, and notes alone, or none, pass it.
  The platform's facts still lower the answer afterwards.
  This is the one rule that raises an answer the model gave; it reads every earlier report the same way, so a stored prompt-version-3 report re-derives as a new one would (nm000986's `meets_standards` passes).
  A review's stored verdict is not rewritten: the derived outcome is still the stricter of the stored and the re-derived one, so a request reviewed before this change keeps its stored fail until it is reviewed again.
- `ethics_statement_missing`, no statement at all, stays a finding and stays eligible for the automatic denial.
- Prompt version 5 (`publication-review-prompt/5`, after ADR 0142's version 4 for the optional LICENSE) tells the model so.
- The decision card shows it as `recommendations`, one line each, never as a question's strongest finding; `nemar admin dataset publish next` shows it on a "Recommended" line, never under "Missing or wrong" and never in the drafted denial reason, whatever severity an older Worker sends; `show` prints the finding as `[recommended]`.
- **At approval, not at review.**
  When a request whose review in force carries it is approved, the approval's `notify_user` step (`services/ethics-recommendation.ts`) mails the dataset's owner a short recommendation and opens one issue, "Complete the ethics statement", on the dataset's repository in `nemarDatasets`, with the same text and what is missing (the board or committee and the approval number).
  At approval, so a request reviewed again and again mails nobody until it is decided.
  Once per dataset: the claim is the insert of the dataset's `ethics_recommendations` row (migration 0166), and it is given back only when neither the mail nor the issue went out.
  The words encourage (`shared/ethics-recommendation.ts`) and say the publication was not held back; nothing a model wrote is sent.
  The mail goes through the delivery fence like every other, so the dev Worker mails only `DEV_EMAIL_ALLOWLIST`; nothing here can fail the approval.

### Review round 1 of the amendment (lead, 2026-11-28)

The lead narrowed the amendment above before it merged; where the two disagree, this section stands.

- **`changes_inconsistent` is eligible only about CHANGES.**
  A finding about `dataset_description.json` (nm000777's, nm000710's) is not eligible, so the mail's version-history sentence is always about the file it names.
- **`readme_mismatch` is eligible only while the platform read the structure in full** (`structureReadInFull`): every data sidecar read (`sidecars_read` equals `sidecars_total`), neither list of distinct sampling rates or channel counts at its cap of eight, and the README sent whole.
  On a sample a person decides: nm000777's counts come from 64 of its 941 sidecars; a dataset with no data sidecars (`sidecars_total` 0) is not read in full either (round 2).
  Its mail sentence says what is checked: "The README disagrees with what NEMAR counted from the dataset's files (participants, sessions, recordings, data types, formats, channel counts or sampling rates)."
- **The recommendation rests on a platform fact.**
  `ethicsStatementFact` reads ADR 0026's ethics minimum from the evidence: `present` when `dataset_description.json` was read and the minimum held, that is a non-empty `EthicsApprovals` or a README matching the minimum's closed phrase list ("ethics" or "ethical" followed by approval, committee, board, review, statement, clearance or exemption; IRB; REB; HREC; institutional review board; informed consent; research ethics); `absent` when the minimum failed for it; `unknown` when the description or the README could not be read.
  Only `present` makes `ethics_statement_inadequate` a recommendation (filed at `note`); `absent` files it as `ethics_statement_missing`, a finding as before; `unknown` keeps it as `ethics_statement_inadequate` at `concern`, never eligible for an automatic denial, so a person decides (round 2).
- **A question is raised to pass only when the recommendation is its only finding and the model answered `unknown`.**
  A model that answered `fail` with only the recommendation filed is `unknown`, for a person; another blocker keeps the model's answer; any other finding beside it leaves the question `unknown`.
  nm000986's `meets_standards` is therefore `unknown`, not `pass`.
- **The recommendation is outside the eight-finding cap**: the first of each code is kept beside the cap's findings by the job and the parser, and never cut.
- **The claim is retried**: a claim that recorded nothing (no mail state, no issue) and is older than 15 minutes is taken over by the next approval, and the issue, labeled `ethics-statement`, is looked up by label and title before one is opened, so no second issue appears.
  The mail names nobody (it greets no one by name), so an anonymous release's mail and issue carry no identity.
  Deleting a dataset and resetting `nm099999` remove its `ethics_recommendations` row.

## Amendment 2026-11-28 (owner): a capped request is resumed when the limit has room

Until now a request over the cap waited for a person.
The owner rules that it no longer does by default: NEMAR denies it when the 24-hour window has room, unless a person decides first.

- **Which rows.**
  A first run recorded `capped` records the mode it was capped in (migration 0167, `auto_deny_capped_mode`).
  Only a row capped in `on` is resumed; a row capped in `shadow` is calibration and stays with a person, and so does every row capped before the migration (its mail said a person decides).
- **When.**
  The publication cron tick (every 30 minutes, beside the publication-review watchdog) runs `resumeCappedDenials`, production-only like the other publication jobs and only in mode exactly `on`; in `shadow` nothing is resumed into a denial.
  It takes capped rows oldest first (by when they were capped) and denies at most the window's free places, and at most 10 a tick (`AUTO_DENY_RESUME_BATCH`), to pace the depositors' mail.
- **The re-check, with no model call.**
  No administrator recorded an override over the review (an approval over its fail, whose dispatch may have failed and left the request waiting);
  the confirming row is still on record, reported over the first run's input digest;
  the request is still `requested`, named, on the reviewed commit and with fewer than two earlier automatic denials, and the review is still the one in force (not superseded, no newer screen), by the same `eligibilityOf` rule a confirmation is decided by;
  both stored reports, read by today's rules, still agree; and every stored agreed code (`auto_deny_codes`) is among the codes they agree on.
  If all hold, the request is denied exactly as a confirmed agreement is: the same guarded batch (the cap's claim, now from `capped`, the deny write, `auto_denied = 1`, the `auto_deny` audit row), the same mail and the stored reasons.
  If not, the row becomes `not_eligible` with a closed word (`auto_deny_resume_why`: `administrator_decided`, `not_requested`, `not_current`, `anonymous`, `earlier_auto_denials`, `review_changed`, `rules_changed`, `decided`), the card and `publish show` say why, and the next digest lists it under "Waited for the limit, not denied; a person decides".
- **An administrator's decision wins.**
  An approval or a denial moves the request out of `requested`, so the re-check ends the wait; a recorded override ends it as `administrator_decided`, and the claim from `capped` also requires `override_by IS NULL`, so an override that lands between the re-check and the claim is honored; a restore of a request a person denied while it was capped marks the capped review `decided` in the restore's batch, so it is never resumed.
- **Concurrent ticks deny once.**
  The claim is the cap's own guarded write, from `capped` and under the window's count, so two ticks cannot both take a row or the last place.
- The capped copy follows the mode the row was capped in and promises the re-check, never the denial: for `on`, "Recommended: deny. The automatic-denial limit (N in 24 hours) was reached. This request is still pending; NEMAR checks it again when the limit has room."; for `shadow` or a row from before migration 0167, "... This request is still pending; a person decides."

## Amendment 2026-11-29 (lead, 0.10.63 seam review): the resume never acts on a stale commit or an old row

- **The current commit.** Before a resumed denial, the resume reads the dataset repository's `main` with the approval gate's own check (`verifyScreenHead`, one try, no sleep). A `main` that is no longer the reviewed commit ends the row `not_eligible` as `head_moved`. A read that fails (no credential, GitHub unavailable) decides nothing and denies nothing; the row stays `capped` and the next tick reads again.
- **The age limit.** A row capped more than 72 hours ago (`AUTO_DENY_RESUME_MAX_HOURS`) ends as `expired` and is never denied, so switching the mode back to `on` cannot deny requests capped long ago.
- **An acknowledgment is an administrator's act.** An identifier-screen acknowledgment recorded after the row was capped ends it as `administrator_decided`.
- A request the resume did not deny names no mail reason on the decision card or in `publish show`: nothing was mailed.
- Migration 0168 replaces `auto_deny_resume_why` with the same column under a wider CHECK (0167 shipped and is not edited), keeping every value.

## Amendment 2026-11-29 (owner): both runs are Opus 5.5 at medium

- **Decision 1's confirming run is the review's own call.**
  The first run is Opus 5.5 at `medium` (it was Haiku 5.5 at `max` since 2026-11-27), and the confirming run is the same Opus 5.5 at `medium` (it was `claude-sonnet-5-5` at `max`): a second, independent run over the same input digest, not a second model.
  On the 2026-11-29 queue the two different models mostly disagreed on how serious the same finding was (Sonnet filed the CHANGES inconsistency Haiku called a blocker as a concern and passed the question), not on what the documents say; the owner chose one model for both runs.
  The confirmation still requires both runs to fail a question themselves and to share an eligible code; it now checks a run's consistency, not a second model's independence, and the cap and the switch bound it as before.
- **Haiku 5.5 and Sonnet 5.5 are retired.**
  A new report on either is refused at the store (`reportFitsRow`, `report_invalid`); a stored report on either still reads back (`STORED_REVIEW_MODELS` for a first run, `STORED_CONFIRMING_MODELS` for a confirming run), so the decisions made on them stand.
- **What a report is follows from its row.**
  With one call shape for both runs, the store no longer refuses a first run in the confirming run's shape; the callback's nonce binds a report to its row, and the row says which run it is.
  A first run on the confirming model is confirmed (the "a model cannot confirm itself" refusal is removed).
- The depositor's mail says "Two independent automated reviews found the following", not "on two different models".
- The owner re-reviews the whole queue on the new model after the release; denials already sent stand, and a depositor resubmits.

## Amendment 2026-11-30 (owner): at most 400 automatic denials in 24 hours

Production's `PUBLICATION_AUTO_DENY_DAILY_CAP` is 400 (it was 100 from 2026-11-28), within `AUTO_DENY_MAX_DAILY_CAP` (1,000), so the Opus re-review of the queue is decided in one night; a request over it still waits as `capped` and is resumed when the window has room.
The owner changes it in a reviewed change that edits `backend/test/auto-deny-switch-flag.test.ts`, as before.

## Amendment 2026-12-12 (owner, 0.10.75): a rights statement beside a license, and an OSF component

Resolver `license-lineage/8` (the DOI cache key stays `doi4:`), carried by the first of the two contributor changes to merge, with a "version 8" entry in the `RESOLVER_VERSION` docblock; both ship in the same release, so `/8` means both.
The bump keeps a source record cached under `/7` in the last 24 hours (`CACHE_TTL_SECONDS`) from being served; the lineage itself is computed on every read.
A stored review verdict changes only when the request is reviewed again.

- **`InC/1.0` beside a license that rests on copyright is a statement, not a license.**
  Zenodo exports its free-text `Copyright` field to DataCite as a second `rightsList` entry whose `rightsUri` is `http://rightsstatements.org/vocab/InC/1.0/` ("In Copyright"), beside the record's SPDX license (`10.5281/zenodo.22911602`: `cc-by-4.0` and "Copyright (C) 2026 The Authors.").
  Every recognized license other than a waiver or dedication (`cc0`, `pddl`) is granted by the copyright holder (CC BY and its variants, ODC-By, ODbL, a permissive attribution license), so the notice names the holder and grants nothing; beside such a license it is dropped, and the license is judged exactly as it would be alone (an `-ND` or `-NC` license stays as restrictive as it is; the notice never makes it more permissive).
  Beside a waiver or dedication (`cc0`, `pddl`) it is kept: a record that both waives copyright and asserts it contradicts itself, and the lineage stays `other`, for an administrator, since nothing is guessed (amendment of 2026-11-28).
  Alone, `InC/1.0` reads as `other`, never as open.
- **An OSF component resolves like an OSF project**, narrowing the 2026-11-27 rule that every other `Text` record stays a publication.
  An OSF DOI (`10.17605/osf.io/<node>`) whose DataCite resourceType is `ProjectComponent` is a child node that holds data, as a `Project` is; it is read from OSF's API by the same rule (the node's license and each direct child's, the tree not walked), never classed `source_is_publication`.

## Amendment 2026-12-14 (lead, on the owner's request; #3021): the note question needs a denial NEMAR can find

Decision 5 asked the note question whenever a request carried a note, while the review was told of a previous denial only when the stored link (`previous_request_id`) named one.
A note on a request that answers no denial was therefore judged against nothing and held the request as `resubmission_note_unaddressed`, whose cure sends the administrator to a denial no surface named; a rerun gave the same answer (#3021).
The denial a request answers is now resolved by one read-only function, `resolvePreviousDenial` (`backend/src/services/previous-denial.ts`), among the dataset's own requests only:
- **Linked.** The recorded link names a request of the same dataset that is a denial (denied, not withdrawn, not closed for license evidence), or the request records no link and the dataset's most recent request before it is such a denial (this decision's own rule, applied to the same history, for a request filed before the link was recorded).
  The review is told of it and asks the note question as before, and the administrator's review detail names it in `previous_request_id`.
- **None.** No link and no such denial: the note question does not apply.
  The note is not sent to the reviewer (its input reads `absent`), an earlier review's answer about such a note is not a reason, and the stored verdict is derived again without it, as it is for a license permission.
- **Unresolved.** The recorded link names no request of this dataset (`link_missing`) or one that is not a denial (`link_not_a_denial`).
  That is a gap in NEMAR's record, not the depositor's to fix: the note is still sent so the record shows the request carried one, its answer is not used, and the reason `previous_denial_unresolved` (class `unknown`, cleared by an administrator's override) says so.
  It is never sent to a reviewer as a previous denial's code and is never a ground for an automatic denial.
The detail's `previous_denial` gives the state and the request it resolved to, only ever a request of the same dataset, so an id recorded against another dataset is never shown.
The resolution is read when the review's inputs are served, and again whenever a review whose report shows the note was sent is derived, so the list, the detail, the mail and the approval gate read one answer.
The prompt, every other gate and the automatic denial, which reads only the report's own reasons, are unchanged; nothing is released or denied on this ambiguity.

## Amendment 2026-12-14 (owner, #2880, #2949): a figshare collection of up to 100 members, and DataCite rights when figshare gives none

Resolver `license-lineage/9` (the DOI cache key stays `doi4:`), carried by contributor PR #3082, with a "version 9" entry in the `RESOLVER_VERSION` docblock.
As with `/8`, the bump keeps a source record cached under `/8` from being served; a stored review verdict changes only when the request is reviewed again.
The owner's rule stands: anything the resolver cannot determine is `unresolved` (an administrator's decision, no depositor mail), and a failed read never moves an outcome toward permission.

- **A figshare collection of up to 100 members is read whole.**
  The resolver lists the members through figshare's API in two pages, `/v2/collections/<id>/articles?page_size=100&page=1` and `page=2`.
  The first page holds at most 100 members and the second must be empty; a second page that holds any member (more than 100 members, or a server that did not honor `page_size`) leaves the collection `unresolved`.
  A failed page read, a page that is not a list, or a member without an integer id leaves it `unresolved`, as does a collection with no member.
  Each member's license is read as before (`/v2/articles/<id>`), at most 8 reads in flight, and every member is judged on its own as the amendment of 2026-11-27 requires; when several members fail, the first in list order names the cause.
  So that a full collection fits, `LINEAGE_FETCH_BUDGET` rises from 60 to 300 requests per lineage: a 100-member collection's first attempts are at most 203 (its DataCite record, two list pages, 100 members, and one DataCite read for each member figshare gives no license, which shares this budget), and the other sources and the retries keep the 60 they had, 263 in all, rounded up. A lineage that reaches the budget is `unresolved`, never a partial verdict. This is still far below the Worker's subrequest allowance (`SUBREQUESTS_PER_INVOCATION`, 10,000).
  Time is bounded separately: at 8 reads in flight the 203 first reads take 26 rounds, each bounded by `FETCH_TIMEOUT_MS` (8 s), so a slow registry can pass the review job's 60 s limit on each of its three requests for its inputs; when all three fail, that run ends as the run error `inputs_unavailable` (`scripts/ci/publication-review.ts`: a review never runs on part of its inputs), never a verdict on part of a lineage. The estimate for answers under one second is under 30 s; it is an estimate, not a measurement.
  This supersedes the bound of ten members of the amendment of 2026-11-27 ("data containers are not publications").
- **A figshare dataset with no license on figshare reads its DataCite rights.**
  When figshare's API gives a data-like article (a `dataset`, or a paper-typed record whose files are data, amendment of 2026-11-28) no license, the resolver reads the DataCite record of the DOI figshare gives for that article version, once, with the lineage's retries.
  It uses that record's `rightsList` only when every entry `dataciteLicenses` keeps is a recognized license (none reads `other` or `none`): `InC/1.0` alone, `InC/1.0` beside a waiver (kept by the amendment of 2026-12-12, so it reads `other`), an unrecognized text, or an empty list leaves the source `unresolved`, as it was.
  A record DataCite does not hold (404), and a figshare record whose DOI is not registered (the resolver's `figshare:` fallback id), are `unresolved`, as before; a DataCite read that fails (a 5xx, a timeout, a body that is not a record) is a failed read, never cached, so the next lineage tries again.
  The source's `evidence_url` is then the DataCite record that gave the license, so the decision card and `show` link to where the license was read; its declared licenses are DataCite's entries.
  Figshare's own license, when it gives one, always decides, and DataCite is never read for it.
  This narrows the amendment of 2026-11-27 ("figshare article URLs") that a figshare dataset with no license is `unresolved`.
- **Reported cases.** #2880: the collection `10.6084/m9.figshare.c.8887521` (12 members, each CC BY on figshare) read `unresolved` under the bound of ten. #2949: articles on figshare and institutional figshare (`10.25452/figshare.plus.*`, `10.5522/04/*`) whose v2 record has no license while DataCite's `rightsList` gives `CC-BY-4.0` or `CC0-1.0`; 46 upload stops were recorded under `figshare_api_license_missing` on 2026-12-06.
- **Pinned in tests** (`test/license-lineage-repositories.test.ts`, with the registry stand-in): 100 members resolve and 101 are `unresolved`; a short first page with a non-empty second page is `unresolved`; a failed member read is `unresolved`; the DataCite fallback reads a recognized license with the DataCite `evidence_url`, and leaves `InC/1.0` alone, `InC/1.0` beside CC0, an unrecognized text, a 404 and a 503 `unresolved` (the 503 not cached); a figshare license present means no DataCite request; a 100-member collection whose members all lack a figshare license makes 203 first requests and stays within the budget.
