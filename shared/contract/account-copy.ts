/**
 * Every user-facing sentence about account tiers, upload access, and missing
 * profile fields — in one place, so the CLI and the website say the same thing
 * (epic #1250 phase 8, #1268; nemarOrg/website#309, #310).
 *
 * **This file is the source of truth.** `nemarOrg/website`'s
 * `src/lib/account-copy.ts` is a transcription of it with the same keys and the
 * same strings, the arrangement `publication-block.ts` already has with
 * `publicationBlockReasonSchema`. The two repos share no package, so the values
 * are transcribed rather than imported, and there is a drift test on each side:
 * `test/account-copy-parity.test.ts` here and `test/account-copy-drift.test.ts`
 * there, both of which read the counterpart's module as text and compare it
 * key by key. CI fails if the declared counterpart copy is missing. Ordinary
 * local runs can skip cross-repo parity when no counterpart is available.
 *
 * **Four rules this file has to keep, because both drift tests and the
 * mirroring depend on them:**
 *
 * 1. *Every value is a literal string.* No template literals, no
 *    concatenation, no interpolation from a constant — the drift tests read the
 *    other repo's file as TEXT (neither can import a module from outside its
 *    own dependency graph), so a computed value would be invisible to them.
 *    Where a sentence embeds a number that lives somewhere else
 *    ({@link ACCOUNT_COPY}`["upload_access.request.why_hint"]` and the 20-500
 *    char bounds), the literal is written out and `account-copy.test.ts`
 *    asserts it still agrees with {@link UPLOAD_ACCESS_WHY_MIN_CHARS} /
 *    {@link UPLOAD_ACCESS_WHY_MAX_CHARS}.
 * 2. *Placeholders are `{name}`, filled by {@link fillCopy}.* A sentence with a
 *    moving part is a template, not a function, so it stays comparable as a
 *    string. The whole placeholder vocabulary is `{label} {blocks} {web} {cli}
 *    {date} {client} {redirect_host}`, plus `{reason}` on the CLI-only keys below (it is also
 *    used by `compute_admin.result.granted_other` and `compute_admin.section.failed`, where it
 *    carries a fixed word or the backend's own sentence) and, on the `compute_admin.` keys, the
 *    counts and fixed words of the admin Compute tab (`{kind} {version} {id} {cpu} {gpu} {count}
 *    {max} {word} {what} {shown} {total} {state} {flag} {token} {health} {status}`).
 * 3. *Keys are stable and dotted.* They are the mirroring contract; renaming
 *    one is a change on both sides.
 * 4. *A `cli.` prefix means the website ignores it.* The mirroring is
 *    deliberately asymmetric: the website has no surface for sandbox training
 *    or for a terminal heading, and its drift test reports such keys as a note
 *    rather than a failure. All other keys follow the pending-mirror amendment
 *    to "Cross-repo parity compares pre-release branches, never `main`".
 *    Shared string changes require both copies to agree, and release parity
 *    requires every shared key to be mirrored.
 *
 * What is deliberately NOT here:
 *
 * - **Refusal messages.** `checkUploadAccessRequest` (backend
 *   services/upload-access.ts) and `profileRefusal` build their own `message`,
 *   and both clients prefer the backend's sentence wherever it sent one. What
 *   this file renders is the `missing` LIST under such a refusal, which is the
 *   half the two surfaces have to agree on.
 *   The `collaborator.invite.` and `claim.` families are the exception: the
 *   backend answers with these very sentences, because the website page and
 *   the CLI both show the outcome and a second wording would drift.
 * - **Anchors and hrefs.** Website routing, and the CLI has nothing to mirror
 *   them with; `website/src/lib/profile-gaps.ts` owns them.
 * - **Admin status vocabulary.** Those name lifecycle rows for an operator,
 *   not the account model for its owner.
 */

/**
 * The copy table. Read it through {@link accountCopy} (or index it directly —
 * the keys are typed).
 */
export const ACCOUNT_COPY = {
  // -------------------------------------------------------------------------
  // Tiers (nemar-cli ADR 0040: unverified -> base -> upload)
  // -------------------------------------------------------------------------
  "tier.unverified.label": "Email not verified",
  "tier.base.label": "Base access",
  "tier.upload.label": "Upload access",
  "tier.unverified.lede": "Verify your email address to activate your account.",
  // No `tier.base.lede` / `tier.upload.lede`: nothing renders a one-line
  // description of those two tiers. The base tier's explanation is
  // `upload_access.invite.body` on the card that offers the next step, and
  // the upload tier's is `upload_access.granted.body`. Adding a second
  // sentence for each would mean two keys to keep in step for one fact. See
  // the every-key-has-a-consumer rule in the header.

  // -------------------------------------------------------------------------
  // Upload access (nemar-cli ADR 0042: one request, one admin answer)
  // -------------------------------------------------------------------------
  "upload_access.section.title": "Upload access",
  "upload_access.section.lede":
    "A one-time admin grant. Reviewed against export-control and local-jurisdiction rules.",
  "upload_access.state.granted": "Granted",
  "upload_access.state.requested": "Requested",
  "upload_access.state.not_requested": "Not requested",
  "upload_access.invite.title": "Want to contribute a dataset?",
  "upload_access.invite.body":
    "Browsing, searching and downloading are open to your account already. Uploading, or being added as a collaborator on someone else’s dataset, needs one extra grant: an admin checks your GitHub handle and location against export-control and local-jurisdiction rules, once. Your email address must be verified first.",
  "upload_access.gate.title": "Ask for upload access first",
  "upload_access.gate.body":
    "Your account can browse, search and download everything public already. Uploading, or being added as a collaborator on someone else’s dataset, needs one extra grant, and your email address must be verified first: an admin checks your GitHub handle and where you’re based against export-control and local-jurisdiction rules. You ask once, and it is answered by email.",
  "upload_access.request.cta": "Request upload access",
  "upload_access.request.form_body":
    "Tell us what you plan to deposit, or which dataset you want to collaborate on. An admin reviews this alongside your name, username, GitHub handle and location, then grants access once.",
  "upload_access.request.why_label": "What do you intend to upload?",
  // The bounds are `UPLOAD_ACCESS_WHY_MIN_CHARS` / `UPLOAD_ACCESS_WHY_MAX_CHARS`
  // in ./user.ts, which is also where the route and the CLI prompt read them.
  // Written out rather than interpolated per rule 1 in the header;
  // account-copy.test.ts fails if the numbers here stop matching the constants.
  "upload_access.request.why_hint": "Describe what you intend to upload in 20-500 characters",
  "upload_access.requested.title": "Your request is with an admin",
  "upload_access.requested.lede": "An admin is reviewing your request.",
  "upload_access.requested.lede_dated": "An admin is reviewing your request from {date}.",
  "upload_access.requested.body.upload":
    "We’ll email you when there’s a decision, and this page will let you upload as soon as it’s granted.",
  "upload_access.requested.body":
    "We’ll email you when there’s a decision. Everything else on your account keeps working in the meantime.",
  "upload_access.requested.cta": "See the request",
  "upload_access.granted.body":
    "You can upload datasets from the upload page. Publishing one is a separate, per-dataset review you start from your dashboard.",
  "upload_access.unverified.body":
    "Verify your email address first — the review happens over email.",
  "upload_access.docs_link": "How upload access works",

  // -------------------------------------------------------------------------
  // Compute access (nemar-cli ADR 0118, the compute-access addendum, epic #2021
  // phase D1): its OWN grant, never upload access. One request, one admin
  // answer; the states are `none`, `requested`, `active`, `suspended`,
  // `denied` and `revoked` (`shared/compute-access-state.ts`).
  // -------------------------------------------------------------------------
  "compute_access.section.title": "Compute access",
  "compute_access.section.lede":
    "A separate grant from upload access. An admin reviews each request against export-control and local-jurisdiction rules and the purpose you state, and a grant lets you use compute within the limits an administrator sets.",
  "compute_access.state.none": "Not requested",
  "compute_access.state.requested": "Requested",
  "compute_access.state.active": "Active",
  "compute_access.state.suspended": "Suspended",
  "compute_access.state.denied": "Not granted",
  "compute_access.state.revoked": "Ended",
  "compute_access.request.cta": "Request compute access",
  "compute_access.request.form_body":
    "Tell us what you plan to compute. An admin reviews this alongside your name, affiliation and location, then answers once. You also accept the compute terms.",
  "compute_access.request.purpose_label": "What do you intend to compute?",
  // The bounds are `COMPUTE_PURPOSE_MIN_CHARS` / `COMPUTE_PURPOSE_MAX_CHARS` in
  // ./compute-access.ts; written out per rule 1 in the header, and the parity
  // test fails if the numbers here stop matching the constants.
  "compute_access.request.purpose_hint":
    "Describe what you intend to compute in 20-1000 characters",
  "compute_access.request.terms_label": "I accept the compute terms",
  "compute_access.requested.title": "Your compute request is with an admin",
  "compute_access.requested.lede": "An admin is reviewing your request.",
  "compute_access.requested.lede_dated": "An admin is reviewing your request from {date}.",
  "compute_access.requested.body":
    "We’ll email you when there’s a decision. Everything else on your account keeps working in the meantime.",
  "compute_access.granted.body":
    "Compute access is active. Your balances are on your compute page, and you submit jobs with the `nemar compute` command line.",
  "compute_access.granted.link": "Open your compute page",
  "compute_access.closed.body":
    "This request has been answered and cannot be asked again. If you think that is a mistake, contact support and an admin will take another look.",
  // A suspended account is not a request that was answered: its access exists and is paused.
  "compute_access.suspended.body":
    "Your compute access is paused. Contact support to find out why or to ask for it to be lifted.",
  "compute_access.terms_unpublished.body":
    "Compute access is not open yet. You can already read the compute terms on the NEMAR documentation site.",
  "compute_access.docs_link": "How compute access works",

  // -------------------------------------------------------------------------
  // The compute page (website `/compute`, nemar-cli epic #2021 phase E2,
  // nemarOrg/website#495). The first two are also printed by
  // `nemar compute balance`, so the two surfaces say one thing.
  // -------------------------------------------------------------------------
  "compute_page.frozen.body":
    "Your pools are frozen, so new jobs are refused. Contact support to find out why.",
  "compute_page.units_note": "Amounts are service units (SU).",
  "compute_page.available_note":
    "Available is granted minus held minus charged and can be negative after an overrun.",
  "compute_page.queue_note":
    "It describes the queue of the whole platform, not yours, and it is a recent average, not a promise.",
  "compute_page.usage_note":
    "Net charge by UTC day of the charge, not the day a job was created. A day with no charge has no bar.",
  "compute_page.unreported_note":
    "NEMAR has not heard from the cluster about this job for a while. It may still finish.",

  // -------------------------------------------------------------------------
  // Compute, administrator side (website#497, epic #2021): the admin Compute tab.
  // Exact words for an administrator; the person-facing `compute_access.state.*`
  // keys above soften denied and revoked and are not reused here. Refusal
  // sentences are NOT keys: they come from the response `error`. The tab offers
  // no owner-only or cost-bearing action; the lede says where those live.
  // -------------------------------------------------------------------------
  "compute_admin.page.title": "Compute",
  "compute_admin.page.lede":
    "Compute access requests, and a read-only view of pools, usage, flagged jobs and reconciliation. A grant opens an allocation the person can spend, so each request is decided by a person, one at a time.",
  "compute_admin.page.cli_note":
    "Owner policy, legal holds, record reads, moving a charge, pool grants and adjustments, and canceling a job are done with the nemar admin compute command in the command line, not here.",
  "compute_admin.page.order_note":
    "Accounts are listed in the order they were created, not the order they asked in.",
  "compute_admin.view.nav": "Compute views",
  "compute_admin.view.requests": "Requests",
  "compute_admin.view.pools": "Pools",
  "compute_admin.view.usage": "Usage",
  "compute_admin.view.flagged": "Flagged jobs",
  "compute_admin.view.drift": "Reconciliation",
  "compute_admin.state.nav": "Filter requests by state",
  "compute_admin.state.requested": "Requested",
  "compute_admin.state.active": "Active",
  "compute_admin.state.suspended": "Suspended",
  "compute_admin.state.denied": "Denied",
  "compute_admin.state.revoked": "Revoked",
  "compute_admin.state.all": "All",
  "compute_admin.requests.none": "No accounts in this view.",
  "compute_admin.pager.next": "Next page",
  "compute_admin.pager.first": "First page",
  "compute_admin.row.not_set": "not set",
  "compute_admin.row.no_username": "no username",
  "compute_admin.row.account_kind": "{kind} account",
  "compute_admin.row.stated_country": "Stated country",
  "compute_admin.row.stated_country_hint":
    "Check this against the export-control rules before granting. This page does not rule on it.",
  "compute_admin.row.city": "City",
  "compute_admin.row.affiliation": "Affiliation",
  "compute_admin.row.email": "Email",
  "compute_admin.row.orcid": "ORCID iD",
  "compute_admin.row.requested": "Requested",
  "compute_admin.row.terms": "Terms accepted",
  "compute_admin.row.terms_value": "{version}, {date}",
  "compute_admin.row.purpose": "Stated purpose",
  "compute_admin.row.show_full_purpose": "Show full purpose",
  "compute_admin.row.granted": "Granted {date} by account #{id}",
  "compute_admin.row.not_notified": "No administrator has been emailed about this request yet.",
  "compute_admin.row.open_in_users": "Open in Users",
  "compute_admin.action.grant": "Grant",
  "compute_admin.action.grant_again": "Grant again",
  "compute_admin.action.lift_suspension": "Lift suspension",
  "compute_admin.action.deny": "Deny",
  "compute_admin.action.suspend": "Suspend",
  "compute_admin.action.revoke": "Revoke",
  "compute_admin.self_grant.disabled":
    "You cannot grant your own compute access. Ask another administrator or an owner.",
  "compute_admin.dialog.title.grant": "Grant compute access?",
  "compute_admin.dialog.title.deny": "Deny this request?",
  "compute_admin.dialog.title.suspend": "Suspend compute access?",
  "compute_admin.dialog.title.revoke": "Revoke compute access?",
  "compute_admin.dialog.consequence.grant":
    "Opens the owner’s default allocation once for this account (a repeat grant adds nothing), unfreezes the account’s pools, and allows the person to use compute when it is available. The person is emailed when they have an email address that can receive it.",
  "compute_admin.dialog.consequence.deny":
    "Closes this request. The person cannot ask again; only an administrator can grant later. The person is emailed when they have an email address that can receive it.",
  "compute_admin.dialog.consequence.suspend":
    "Freezes the account’s pools, cancels its live jobs and ends its compute sign-ins. A partner reservation that has no job reported under it is not canceled here: it is released after it expires, and a job reported under it is refused. A grant lifts the suspension. The person is emailed when they have an email address that can receive it.",
  "compute_admin.dialog.consequence.revoke":
    "Freezes the account’s pools, cancels its live jobs and ends its compute sign-ins. A partner reservation that has no job reported under it is not canceled here: it is released after it expires, and a job reported under it is refused. Only a new grant restores access. The person is emailed when they have an email address that can receive it.",
  "compute_admin.dialog.reason_label": "Reason (optional)",
  "compute_admin.dialog.reason_hint": "Recorded in the audit log. The person is not sent it.",
  "compute_admin.dialog.reason_count": "{count} of {max}",
  "compute_admin.dialog.notice_label": "Notice to the person",
  "compute_admin.dialog.notice_label_optional": "Notice to the person (optional)",
  "compute_admin.dialog.notice_help":
    "Emailed to the person under a fixed heading, with how to ask for a review. Write it for them. It is not the reason, which stays in the audit log.",
  "compute_admin.dialog.notice_required_hint":
    "A suspension or a revocation tells the person why. Write the notice to confirm.",
  "compute_admin.dialog.ack_export_review":
    "Confirm that you have reviewed this person’s name, affiliation and stated country against the export-control rules",
  "compute_admin.dialog.type_word": "Type {word} to confirm",
  "compute_admin.dialog.cancel": "Cancel",
  "compute_admin.result.working": "Working",
  "compute_admin.result.granted": "Granted.",
  "compute_admin.result.granted_opened": "Granted. Opened {cpu} CPU SU and {gpu} GPU SU.",
  "compute_admin.result.granted_zero_default":
    "Granted. The owner’s default allocation is zero, so nothing was opened.",
  "compute_admin.result.granted_already":
    "Granted. An earlier grant already opened the default allocation, so nothing more was opened.",
  "compute_admin.result.granted_other": "Granted. The allocation answered: {reason}.",
  "compute_admin.result.denied": "Denied.",
  "compute_admin.result.suspended":
    "Suspended. The account’s pools are frozen and its live jobs are being canceled. A partner reservation with no job reported under it is left to expire.",
  "compute_admin.result.revoked":
    "Revoked. The account’s pools are frozen and its live jobs are being canceled. A partner reservation with no job reported under it is left to expire.",
  "compute_admin.result.email_not_sent":
    "The decision stands, but the person could not be emailed. Tell them.",
  "compute_admin.result.state_changed":
    "Someone else may have decided this first. The row shows the current state.",
  "compute_admin.result.unconfirmed":
    "The result is not confirmed. The row shows what the server says now.",
  "compute_admin.result.check_email":
    "The decision is in place, but the answer was lost, so check that the person was emailed and tell them if not.",
  "compute_admin.result.stale": "This account was not found. Reload the page.",
  "compute_admin.result.reread_failed":
    "The current state could not be read. Reload the page before deciding again.",
  "compute_admin.result.signed_out": "You are signed out. Sign in again, then retry.",
  "compute_admin.error.malformed": "The server sent an answer this page could not read.",
  "compute_admin.error.unreachable":
    "The server could not be reached. Check your connection and try again.",
  "compute_admin.error.redirect":
    "The server answered in a way this page cannot follow. Try again later.",
  "compute_admin.error.origin":
    "This page was not accepted as the source of the request. Reload and try again.",
  "compute_admin.error.rate_limited": "Too many requests. Wait a moment, then try again.",
  "compute_admin.error.timeout": "The server did not answer in time. Try again.",
  "compute_admin.error.failed": "The request failed ({status}). Try again.",
  "compute_admin.error.generic": "Something went wrong. Try again.",
  "compute_admin.error.bad_id": "That is not an account id.",
  "compute_admin.error.bad_decision": "That is not a decision.",
  "compute_admin.error.reason_too_long": "A reason is at most {max} characters.",
  "compute_admin.error.notice_required": "This decision needs a notice to the person.",
  "compute_admin.error.notice_refused": "A grant does not take a notice to the person.",
  "compute_admin.error.notice_too_long": "A notice is at most {max} characters.",
  "compute_admin.error.notice_control_char":
    "A notice may not contain control characters other than newline and tab.",
  "compute_admin.error.bad_quarter": "A quarter is written like 2026Q4.",
  "compute_admin.section.failed": "Could not load {what}: {reason}",
  "compute_admin.col.holder": "Holder",
  "compute_admin.col.pool": "Pool",
  "compute_admin.col.granted": "Granted (SU)",
  "compute_admin.col.held": "Held (SU)",
  "compute_admin.col.charged": "Charged (SU)",
  "compute_admin.col.available": "Available (SU)",
  "compute_admin.col.frozen": "Frozen",
  "compute_admin.col.updated": "Updated",
  "compute_admin.col.partition": "Partition",
  "compute_admin.col.source": "Front door",
  "compute_admin.col.users": "Distinct people",
  "compute_admin.col.jobs": "Jobs",
  "compute_admin.col.job": "Job",
  "compute_admin.col.account": "Account",
  "compute_admin.col.state": "State",
  "compute_admin.col.flags": "Flags",
  "compute_admin.col.failure": "Failure",
  "compute_admin.col.created": "Created",
  "compute_admin.col.ended": "Ended",
  "compute_admin.col.slurm": "Scheduler job",
  "compute_admin.col.elapsed": "Elapsed (s)",
  "compute_admin.col.resources": "Nodes, CPUs, GPUs",
  "compute_admin.col.ingested": "Ingested",
  "compute_admin.ref.account": "account #{id}",
  "compute_admin.ref.no_account": "no account",
  "compute_admin.pools.platform": "Platform budgets",
  "compute_admin.pools.partner": "Partner pools",
  "compute_admin.pools.account": "Account pools",
  "compute_admin.pools.none_platform": "No platform budgets are recorded.",
  "compute_admin.pools.none": "No pools are recorded in this group.",
  "compute_admin.pools.truncated": "Showing the first {shown} pools of this group; more exist.",
  "compute_admin.pools.frozen": "Frozen",
  "compute_admin.pools.open": "Open",
  "compute_admin.usage.quarter": "Quarter",
  "compute_admin.usage.counts_note":
    "These are counts of people and jobs, not service units. A person is counted once however many jobs they ran, and jobs that skipped the reservation or could not be attributed are left out.",
  "compute_admin.usage.totals": "Total",
  "compute_admin.usage.none": "No jobs were recorded in this quarter.",
  "compute_admin.flag.nav": "Filter jobs by flag",
  "compute_admin.flag.unreserved": "Unreserved",
  "compute_admin.flag.unattributed": "Unattributed",
  "compute_admin.flag.mismatch": "Mismatch",
  "compute_admin.flag.overrun": "Overrun",
  "compute_admin.flag.meaning.unreserved":
    "The job skipped the reservation. Its charge went to a partner pool and not to a person.",
  "compute_admin.flag.meaning.unattributed":
    "The job skipped the reservation and its owner maps to no active account.",
  "compute_admin.flag.meaning.mismatch":
    "NEMAR’s record and the scheduler’s accounting disagree for this job, or a partner’s report for it was refused or could not be checked, or a partner job used more than its hold and was capped.",
  "compute_admin.flag.meaning.overrun":
    "The job used more than its hold, and the excess is recorded as an overrun in the ledger.",
  "compute_admin.flag.followup":
    "Moving the charge of an unreserved job to a person is an owner action in the command line.",
  "compute_admin.flagged.none": "No jobs carry this flag. That is a fact about this read only.",
  "compute_admin.flagged.platform_failure": "NEMAR’s fault",
  "compute_admin.flagged.partner": "Partner: {state}, {flag}",
  "compute_admin.drift.paused":
    "Reconciliation is paused while compute is off. An empty list below does not mean nothing is unmatched.",
  "compute_admin.drift.pause_unknown":
    "Whether reconciliation is running is not known, so an empty list does not mean nothing is unmatched.",
  "compute_admin.drift.status": "Status",
  "compute_admin.drift.compute_on": "Compute is on.",
  "compute_admin.drift.compute_off": "Compute is off.",
  "compute_admin.drift.tapis": "Scheduler gateway: token {token}, health {health}.",
  "compute_admin.drift.attention": "Needs a person to look",
  "compute_admin.drift.attention_none": "No attention count is positive.",
  "compute_admin.drift.unmatched": "Accounting rows no job claims",
  "compute_admin.drift.unmatched_shown": "Showing the newest {shown} of {total}.",
  "compute_admin.drift.unmatched_none": "No accounting rows are waiting for a job.",
  "compute_admin.drift.not_priced": "not priced",
  "compute_admin.drift.mismatch": "Jobs flagged mismatch",
  "compute_admin.drift.mismatch_more": "See the Flagged jobs view for the rest",
  "compute_admin.unavailable.title": "Not available yet",
  "compute_admin.unavailable.usage_by_day":
    "Service units charged by day, partition and front door across the platform are not served by any admin read yet.",
  "compute_admin.unavailable.drift_difference":
    "The difference between NEMAR’s ledger and the supercomputer’s accounting, per job or per day, and the tolerance it is measured against are not served by any admin read yet. No row is marked over tolerance because this page has no tolerance to apply.",
  "compute_admin.unavailable.link": "Tracking issue",
  "compute_admin.badge.awaiting_decision": "awaiting decision",

  // -------------------------------------------------------------------------
  // Profile gaps: the sentence, its two halves, and the vocabulary they use
  //
  // `gap.sentence` + " " + one of the `gap.set_on.*` templates is what
  // `describeProfileGap` (./profile-gaps.ts) composes, and it is the sentence
  // BOTH surfaces print:
  //
  //   GitHub handle is missing: needed to request upload access.
  //   Set it in Settings or run `nemar auth profile set-github`.
  // -------------------------------------------------------------------------
  "gap.sentence": "{label} is missing: needed {blocks}.",
  "gap.set_on.both": "Set it in {web} or run `{cli}`.",
  "gap.set_on.web": "Set it in {web}.",
  // No command-only template HERE. Every field in the shared matrix has a web
  // location — the CLI half is what a field can lack (a name owned by a
  // verified ORCID record) — so a mirrored `Run {cli}.` sentence would be one
  // no shared gap could reach. The CLI-only sandbox step is the exception and
  // has its own `cli.gap.set_on.cli_only` at the bottom of this file.
  "gap.blocks.verified": "to activate your account",
  "gap.blocks.upload_access": "to request upload access",
  "gap.blocks.compute_access": "to request compute access",
  "gap.blocks.publication": "to publish a dataset",
  // For a field a client has never heard of (this contract's `profile_gaps`
  // grew one after that client shipped), or one that names no block at all.
  // Saying nothing about what it stops is better than guessing.
  "gap.blocks.unknown": "to finish setting up your account",
  // Noun forms, for a surface that REPORTS what a field blocks rather than
  // instructing the person who has to fix it — the admin review card lists
  // "upload access and publication", not "to request upload access".
  "gap.blocks.noun.verified": "account activation",
  "gap.blocks.noun.upload_access": "upload access",
  "gap.blocks.noun.compute_access": "compute access",
  "gap.blocks.noun.publication": "publication",
  // Where a field a client does not recognise is set. Settings is the only
  // honest answer: it is the page that holds the account form.
  "gap.set_on.default_web": "Settings",

  // Field labels. These are the same labels a refused upload-access request
  // renders from its `missing` array, which is why `why` and `email_verified`
  // are here alongside the profile columns.
  "gap.field.email_verified.label": "A verified email address",
  "gap.field.username.label": "Username",
  "gap.field.given_name.label": "Given name",
  "gap.field.family_name.label": "Family name",
  // Copy for the orcid_verified row lands ahead of the row itself: the
  // website added the row in website#312, and the matrix half is Phase 9
  // (#1271). Parity is string-for-string, so the sentences arrive first.
  "gap.field.orcid_verified.label": "Verified ORCID iD",
  // Compute access asks for an ORCID sign-in, which an attested iD lacks (#2098; ADR 0106,
  // amendment of 2026-12-02). Its web half says to sign in (below); the CLI half is the
  // `orcid_verified` row's link command, because linking signs in.
  "gap.field.orcid_signed_in.label": "An ORCID sign-in",
  "gap.field.github_username.label": "GitHub handle",
  "gap.field.city.label": "City",
  "gap.field.country.label": "Country",
  "gap.field.affiliation.label": "Affiliation",
  "gap.field.why.label": "A description of what you intend to upload",

  // Where each one is set. `.web` is prose that fits "Set it in ___"; `.cli`
  // is the exact command, printed inside backticks by the templates above.
  "gap.field.email_verified.set_on.web": "the verify step on your dashboard",
  "gap.field.email_verified.set_on.cli": "nemar auth resend-verification",
  "gap.field.username.set_on.web": "Settings",
  "gap.field.username.set_on.cli": "nemar auth profile set-username",
  "gap.field.given_name.set_on.web": "Settings",
  "gap.field.given_name.set_on.cli": "nemar auth profile set-name",
  "gap.field.family_name.set_on.web": "Settings",
  "gap.field.family_name.set_on.cli": "nemar auth profile set-name",
  // A verified ORCID iD owns the name: it is re-read on every sign-in and
  // `PATCH /auth/profile` refuses the edit (`name_is_orcid_canonical`), so
  // pointing this account at Settings would point it at a control it does
  // not get. No CLI command either — `profile set-name` is refused for the
  // same reason.
  "gap.field.given_name.set_on.web.orcid": "your ORCID record at orcid.org, then sign in again",
  "gap.field.family_name.set_on.web.orcid": "your ORCID record at orcid.org, then sign in again",
  "gap.field.orcid_verified.set_on.web": "Settings",
  "gap.field.orcid_verified.set_on.cli": "nemar auth profile orcid link",
  // Fits "Set it in ___": an attested account already shows a verified iD in Settings, so the web
  // half has to say the act, not only the place.
  "gap.field.orcid_signed_in.set_on.web": "Settings (sign in with ORCID there)",
  "gap.field.github_username.set_on.web": "Settings",
  "gap.field.github_username.set_on.cli": "nemar auth profile set-github",
  "gap.field.city.set_on.web": "Settings",
  "gap.field.city.set_on.cli": "nemar auth profile set-location",
  "gap.field.country.set_on.web": "Settings",
  "gap.field.country.set_on.cli": "nemar auth profile set-location",
  "gap.field.affiliation.set_on.web": "Settings",
  "gap.field.affiliation.set_on.cli": "nemar auth profile set-affiliation",
  "gap.field.why.set_on.web": "the request form in Settings",
  "gap.field.why.set_on.cli": "nemar auth request-upload-access",

  // The headings each surface puts the gap list under.
  "gaps.title": "What is still missing",
  "gaps.none": "Nothing outstanding — every field NEMAR needs is filled in.",
  "gaps.nudge.title": "Your profile isn’t finished yet",
  "gaps.nudge.cta": "Complete your profile",
  "gaps.upload.title": "Before you can ask, your account still needs:",
  "gaps.request.title": "Finish these first:",
  "gaps.admin.title": "Still missing",
  // The admin card reports rather than instructs: an admin cannot set another
  // person's city, so "Set it in Settings" would be advice for the wrong
  // reader. It names the field and what it blocks, and nothing else.
  "gaps.admin.item": "{label} — blocks {blocks}",
  "gaps.admin.none": "Nothing missing — every field the request needs is filled in.",
  "gaps.admin.not_loaded": "Not loaded — open the user page to see what is still missing.",

  // -------------------------------------------------------------------------
  // Onboarding
  // -------------------------------------------------------------------------
  "onboarding.username.auto_assigned.title": "We chose your username from your name",
  "onboarding.username.auto_assigned.body":
    "Your account needed a username to be listed as a dataset owner, so one was made from your name when you signed in. You can change it once, here, until an admin grants you upload access.",

  // -------------------------------------------------------------------------
  // Welcome (the two steps that are about the account model itself)
  // -------------------------------------------------------------------------
  "welcome.unverified.title": "Verify your email address",
  "welcome.unverified.body":
    "Authorizing with ORCID created your NEMAR account and signed you in. One step left: enter the 6-digit code we emailed you. That activates the account — no admin approval is involved.",
  "welcome.active.title": "Your account is active",
  "welcome.active.body":
    "Authorizing with ORCID created your NEMAR account and signed you in. There is no separate sign-up step and no approval queue: browse, search, and your dashboard all work right now.",
  "welcome.upload_access.title": "Ask for upload access when you’re ready to contribute",
  "welcome.upload_access.body":
    "Reading is open to every verified account. Uploading and compute need one extra grant, because an admin has to check your GitHub handle and location against export-control and local-jurisdiction rules first. You ask once, from Settings.",

  // -------------------------------------------------------------------------
  // Signing in to another site with a NEMAR account (ADR 0119): the page at
  // app.nemar.org/oauth/authorize. `{client}` is the client's registered name.
  // Only the website renders these; the CLI has no authorization screen.
  // -------------------------------------------------------------------------
  // The consent screen. A client that is not first-party is always told that it
  // can act as the person (ADR 0119 rule 8), and a client that may reserve or
  // submit compute is told it can spend the person's compute time.
  "oidc.consent.title": "{client} wants to use your NEMAR account",
  "oidc.consent.acts_as_you":
    "If you allow it, {client} can act as you on NEMAR in the ways listed below.",
  "oidc.consent.compute_spend":
    "If you sign in and run compute with this app, it counts against your NEMAR compute allocation.",
  "oidc.consent.scopes_title": "It is asking to:",
  // One line per scope a person can grant, keyed by the scope's name. The
  // machine-only `compute.stats` has none: it is never on a consent screen.
  "oidc.consent.scope.openid": "Know which NEMAR account is yours",
  "oidc.consent.scope.profile": "See your name",
  "oidc.consent.scope.email": "See your email address",
  "oidc.consent.scope.orcid":
    "See your ORCID iD, and whether you proved it by signing in with ORCID",
  "oidc.consent.scope.nemar.account": "See your account type, status and access level",
  "oidc.consent.scope.offline_access": "Keep this access when you are not using it",
  "oidc.consent.scope.compute.read": "See your compute access, balances, usage and jobs",
  "oidc.consent.scope.compute.reserve":
    "Reserve compute time, report jobs and release reservations for you",
  "oidc.consent.scope.compute.submit": "Submit compute jobs that NEMAR runs for you",
  // Where the answer sends the person: the host of the redirect address, so they can see which
  // site receives the answer before giving it.
  "oidc.consent.redirect_host": "Either answer sends you to {redirect_host}.",
  "oidc.consent.allow": "Allow",
  "oidc.consent.deny": "Deny",
  // The account may not sign in to this client under its sign-in rule
  // (ADR 0119 rule 7). One sentence per reason the API gives.
  "oidc.rule.title": "You can’t sign in to {client} with this account",
  "oidc.rule.account_inactive": "Your NEMAR account is not active.",
  "oidc.rule.account_not_person":
    "{client} is only for personal accounts, and this account is not one.",
  "oidc.rule.orcid_not_proven":
    "{client} needs an ORCID iD you proved by signing in to NEMAR with ORCID. Link your ORCID iD in Settings, then try again.",
  "oidc.rule.return": "Return to {client}",
  // The request could not go on and the person is sent nowhere. One sentence per
  // error-page code the API gives, plus `rate_limited`, which the page reaches on
  // its own when the API refuses the call.
  "oidc.error.title": "This sign-in can’t continue",
  "oidc.error.invalid_client": "The site that sent you here is not one NEMAR signs people in to.",
  "oidc.error.invalid_redirect_uri":
    "The site that sent you here asked NEMAR to send you to an address it has not registered, so NEMAR will not send you there.",
  "oidc.error.invalid_request":
    "The sign-in request is incomplete or malformed. Go back to the site you came from and start again.",
  "oidc.error.consent_invalid":
    "This page has expired. Go back to the site you came from and start again.",
  "oidc.error.unavailable":
    "NEMAR could not complete this sign-in right now. Try again in a moment.",
  "oidc.error.rate_limited": "Too many sign-in attempts. Try again in a minute.",

  // -------------------------------------------------------------------------
  // Community mail (nemar-cli ADR 0132). Read through `mailCategoryLabel`,
  // `mailCategoryDescription` and `mailRecallWhy` in `mail-categories.ts`, which
  // type the key per category so a category without its two sentences does not
  // compile. The categories themselves (who may turn one off, who receives it)
  // are declared there, not here: this file holds only the words.
  // -------------------------------------------------------------------------
  "mail.category.news.label": "News",
  "mail.category.news.description": "New features, data and events.",
  "mail.category.rfcs.label": "Requests for comments",
  "mail.category.rfcs.description": "A new NEMAR request for comments is open for discussion.",
  "mail.category.maintenance.label": "Maintenance",
  "mail.category.maintenance.description": "Planned downtime and changes to the service.",
  "mail.category.recall.label": "Recalls",
  "mail.category.recall.description":
    "A dataset, release or credential NEMAR distributed has a problem you need to act on.",
  "mail.recall.why":
    "Recalls cannot be turned off: they tell you to stop using, delete or replace something NEMAR distributed or issued, because continuing to use it can cause harm.",

  // -------------------------------------------------------------------------
  // What GitHub says about a collaborator (#2196). A grant is the dataset
  // owner's decision and lives in NEMAR; these name what GitHub confirmed about
  // the repository invitation behind it, one phrase per state, shown beside the
  // collaborator's row (labels, so no period). `unchecked` is its own state:
  // GitHub not having been read yet is neither "has access" nor "absent".
  // -------------------------------------------------------------------------
  "collaborator.github.accepted": "Has access on GitHub",
  "collaborator.github.pending": "Invited on GitHub on {date}; not accepted yet",
  // The same state when no invitation date is stored: the label without the date, never an
  // unfilled placeholder.
  "collaborator.github.pending_undated": "Invited on GitHub; not accepted yet",
  "collaborator.github.expired": "The GitHub invitation expired; invite again to send a new one",
  "collaborator.github.absent":
    "GitHub shows no invitation and no access; invite again or remove this collaborator",
  "collaborator.github.unchecked": "Not checked against GitHub yet",
  "collaborator.github.no_handle":
    "This person has no GitHub handle on their profile, so there is nothing to invite on GitHub",
  // One line under the list when GitHub could not be read for it: the states shown are the stored
  // ones, which is not the same as their being current.
  "collaborator.github.stale_note":
    "GitHub could not be reached; these states are from the last check.",
  "collaborator.attestation.text":
    "I am adding this person to my dataset. I take responsibility for their use of it: they will follow NEMAR's terms of use, the dataset's license and data-use conditions, and the export-control and local rules that apply to them and to the data.",
  "collaborator.attestation.required":
    "Adding or changing a collaborator needs the dataset owner's attestation, which this client did not send. Update your NEMAR client, then confirm the attestation.",
  "collaborator.access.differs":
    "This collaborator already holds a different tier. Use `nemar dataset collaborator-access` to change it.",
  "collaborator.access.missing":
    "This collaborator has no dataset tier recorded. Set one with `nemar dataset collaborator-access`.",
  "collaborator.access.read_only":
    "Your access to this dataset is read-only. Ask the dataset owner to grant write access (`nemar dataset collaborator-access`).",
  "collaborator.access.github_owed":
    "GitHub did not confirm the role change, so repository push access may be unchanged. An administrator can correct a direct collaborator's role with `nemar admin users collaborations <username> --apply`. For a pending invitation, retry the tier change.",
  "collaborator.access.owner_fixed": "The dataset owner's access cannot be changed.",
  "collaborator.access.change_forbidden":
    "Only the dataset owner or an administrator can change collaborator access.",
  // What an invite (or a repeated invite) did, one sentence per outcome. Each
  // says whether anything was sent, because GitHub mails the invitee and the
  // owner needs to know whether that happened. `github_unavailable` (GitHub
  // could not be asked) is kept apart from `github_refused` (GitHub answered
  // no): only the first is worth an immediate retry.
  "collaborator.invite.sent": "This collaborator was invited on GitHub.",
  "collaborator.invite.resent":
    "The earlier GitHub invitation had expired or was missing, so a new one was sent.",
  "collaborator.invite.still_pending":
    "An invitation sent on {date} is still open on GitHub; nothing new was sent.",
  "collaborator.invite.already_accepted":
    "This collaborator already has access on GitHub; nothing was sent.",
  "collaborator.invite.github_unavailable":
    "GitHub could not be reached, so nothing was sent or changed. Try again later.",
  "collaborator.invite.github_refused":
    "GitHub refused the request to invite this collaborator, so nothing new was recorded.",
  "collaborator.invite.handle_not_found":
    "GitHub has no account with the handle on this person’s profile. Ask them to correct their GitHub handle in Settings.",
  "collaborator.invite.handle_changed":
    "The GitHub handle on this person’s profile now belongs to a different GitHub account, so nothing was sent. Ask them to correct their GitHub handle in Settings.",
  // The refusal for an invitee with no handle at all. The same fact as the
  // `collaborator.github.no_handle` label, as a full sentence for a response.
  "collaborator.invite.grant_removed":
    "The collaborator grant was removed before the invitation could be recorded.",
  "collaborator.invite.no_handle":
    "This person has no GitHub handle on their profile, so there is nothing to invite on GitHub. Ask them to add one in Settings.",

  // -------------------------------------------------------------------------
  // Recovering an existing account by the ORCID iD it lists (#2691). `{label}`
  // is the MASKED form of the account's address, as the route returns it; no
  // sentence here ever carries a full address. The support address is written
  // out (rule 1) and `backend/test/identity-refusals-route.test.ts` asserts it
  // is the one the backend's mail names. `claim.unavailable` and
  // `claim.ambiguous` say why; `claim.contact_support` is the neutral sentence
  // for a surface that does not know the cause.
  // -------------------------------------------------------------------------
  "claim.offer":
    "This ORCID iD is listed on an existing NEMAR account. We can send a code to that account’s address, {label}, to finish linking your ORCID iD.",
  "claim.code_sent": "We sent a code to {label}. Enter it to finish linking your ORCID iD.",
  "claim.code_incorrect": "That code is not correct. Attempts left: {count}.",
  "claim.too_many": "Too many codes were requested. Try again later.",
  "claim.completed": "Your ORCID iD is now linked to this account. Sign in with ORCID from now on.",
  "claim.expired":
    "This request expired or the account changed. Sign in with ORCID again to start over.",
  "claim.unavailable":
    "This account cannot be recovered here. Write to support@nemar.org from the account’s address and an admin will help.",
  "claim.ambiguous":
    "More than one NEMAR account lists this ORCID iD. Write to support@nemar.org and an admin will help.",
  "claim.contact_support":
    "This could not be finished here. Write to support@nemar.org from the account’s address and an admin will help.",

  // ===========================================================================
  // CLI-ONLY (`cli.` prefix). The website has no surface for these and its
  // drift test reports them as a note rather than as missing copy.
  // ===========================================================================

  // The heading `nemar auth status` and `nemar auth profile` print the gap
  // list under. Not `gaps.title` ("What is still missing"): those two commands
  // print several blocks in a row and the reader needs to know which part of
  // the account each one is about, not what the list means.
  "cli.gaps.section.title": "Profile",
  // A CLI that has never refreshed against a backend has no gap list at all,
  // which is not the same as an empty one. Same three-state treatment the
  // upload-access line already has (ADR 0040).
  "cli.gaps.unknown": "not checked: run 'nemar auth status --refresh'",
  // The same absence for a command that DID fetch: `nemar auth profile` always
  // talks to the backend, so telling it to refresh would be advice it just
  // followed. What is missing there is the field, not the fetch.
  "cli.gaps.unreported": "not reported by this backend",
  // The command-only "set it in" template the website deliberately has no use
  // for: every field in the shared matrix has a web location, and the one step
  // that does not is sandbox training, which exists only in the terminal.
  "cli.gap.set_on.cli_only": "Run `{cli}`.",
  "cli.gap.field.sandbox.label": "Sandbox training",
  "cli.gap.blocks.sandbox": "to upload a dataset from the CLI",
  "cli.gap.field.sandbox.set_on.cli": "nemar sandbox",
  // The third state of the same fact (#1274). Training is recorded on the
  // account, and the CLI keeps a local copy of that boolean; a fresh install
  // has no copy, so the gate asks the backend. When the backend cannot be
  // asked, the refusal stands but the advice changes: re-check, because
  // "unconfirmed" is not "not done", and re-training an already-trained
  // account is the wrong first move.
  "cli.gaps.sandbox_unchecked":
    "Sandbox training could not be confirmed with the server. Run `nemar sandbox status --refresh`, then `nemar sandbox` if it is still outstanding.",

  // `nemar dataset upload` preflight, before validation runs.
  "cli.upload.preflight.title": "Upload access is not granted yet",
  "cli.upload.preflight.body":
    "Browsing, searching and downloading are open to your account already. Uploading, or being added as a collaborator on someone else’s dataset, needs one extra grant: an admin checks your GitHub handle and location against export-control and local-jurisdiction rules, once. Your email address must be verified first.",
  // Also printed by `nemar auth status` and `nemar auth profile` under the
  // upload-access line, which is why it is not named after the preflight.
  "cli.upload_access.cta": "Ask for it with `nemar auth request-upload-access`.",
  // The compute grant's counterpart, printed by `nemar compute` commands that find access is not held.
  "cli.compute_access.cta": "Ask for it with `nemar compute request-access`.",
  // The grant could not be READ — offline, a 5xx, a backend that predates the
  // field. Never reported as "not granted": that is the one answer that sends
  // someone who holds the grant off to ask for it again.
  "cli.upload.preflight.unchecked": "Upload access could not be checked ({reason}); continuing.",
  // The grant was read and is NOT held, but the list of what is missing was not
  // reported at all -- a backend deployed before #1268. Absent is not empty:
  // printing nothing under a refusal reads as "nothing is missing", which is
  // the one thing this screen must never say.
  "cli.upload.preflight.gaps_unknown":
    "Could not determine what is still missing; run `nemar auth profile` for the list.",
  "cli.upload.preflight.dry_run": "Continuing anyway: --dry-run uploads nothing.",
  // What an administrator tells a dataset owner who has no researcher name on file. Conditional on
  // purpose: a verified ORCID iD owns the name, so `PATCH /auth/profile` refuses that owner's edit
  // (`name_is_orcid_canonical`) and Settings is only the way for an owner with no such link. Read
  // by the CLI hints and by the backend's admin-facing skip messages, so it is one sentence.
  "cli.admin.owner_name_missing.fix":
    "An ORCID-linked owner makes the name public on their ORCID record and signs in again; an owner with no verified ORCID link types it into Settings on nemar.org.",
  // The terminal's shortcut past the recovery code (#2691): a machine that still holds a key for
  // the existing account can link the iD directly. The website has no terminal to send anyone to.
  "cli.claim.key_holder_hint":
    "On a machine where this account still has an API key, run `nemar auth profile orcid link`.",
  // `nemar auth login --help` and `nemar login --help`: the way to add an ORCID sign-in to an
  // account that already has a key, without going through the browser's recovery at all.
  "cli.claim.help_orcid_link":
    "To add an ORCID sign-in to an account that already has an API key, run `nemar auth profile orcid link` on a machine that holds that key.",
  // What `nemar auth login` says about the browser half of the same recovery: the offer of a code
  // is made by the sign-in page, so the terminal can only point at it.
  "cli.claim.page_offer_hint":
    "If the sign-in page offers to send a code to an existing NEMAR account, accept it to finish linking your ORCID iD.",
  "cli.keys.same_name_live":
    "{count} live keys share the name {name}. Signing in again on a machine replaces only the key that machine holds, so the others stay active until you revoke them with `nemar auth keys revoke <id>` or in Settings on nemar.org.",
  // Printed to the INVITEE, under their own list of pending GitHub invitations (#2196).
  "cli.collaborator.accept_hint":
    "Run `nemar dataset invitations --accept` to accept pending invitations.",
  // Printed to the dataset OWNER after an invitation was sent: the accepting is the other person's.
  "cli.collaborator.invitee_hint":
    "The collaborator accepts from GitHub’s email, or with `nemar dataset invitations --accept`.",
  "cli.collaborator.attest_required":
    "Confirm the attestation in a terminal, or run the command again with --attest.",
  "cli.collaborator.attest_declined": "Not attested; nothing was sent.",
  "cli.collaborator.access_unconfirmed":
    "The server did not confirm the collaborator's access tier.",
  // The invitee's own list (`nemar dataset invitations`). The expired sentence is not
  // `collaborator.github.expired`: that one tells an owner to invite again, and the invitee cannot.
  "cli.collaborator.invitations.none": "You have no pending dataset invitations on GitHub.",
  // The same answer when `--dataset` named one dataset and GitHub lists no invitation for it.
  "cli.collaborator.invitations.none_for_dataset":
    "You have no pending invitation for {id} on GitHub.",
  "cli.collaborator.invitations.expired":
    "This invitation expired; ask the dataset owner to invite you again.",
  "cli.collaborator.invitations.accepted": "Accepted on GitHub.",
  "cli.collaborator.invitations.accept_failed":
    "This invitation could not be accepted on GitHub; nothing changed. Try again later.",
  // The one line `nemar dataset uninvite` prints. It says nothing about the GitHub invitation:
  // canceling that is best-effort, and this sentence only promises what the route recorded.
  "cli.collaborator.removed": "This collaborator was removed from the dataset.",
  // `nemar dataset uninvite` when it stopped before asking the backend: declined at the prompt,
  // or no terminal to confirm at.
  "cli.collaborator.not_removed": "Nothing was removed.",
} as const;

export type AccountCopyKey = keyof typeof ACCOUNT_COPY;

/** Typed read. Exists so a caller cannot mistype a key and get `undefined`
 *  printed at a person — the union is the whole point. */
export function accountCopy(key: AccountCopyKey): string {
  return ACCOUNT_COPY[key];
}

/**
 * Fill a `{name}` template from {@link ACCOUNT_COPY}.
 *
 * A placeholder with no value is left as-is rather than replaced with an empty
 * string: "Set it in {web}." is visibly wrong and gets fixed, while "Set it in
 * ." reads like a rendering glitch nobody can attribute.
 */
export function fillCopy(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? values[name] : whole,
  );
}
