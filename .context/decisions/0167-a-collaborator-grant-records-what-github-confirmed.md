# ADR 0167: A collaborator grant records what GitHub confirmed

**Status:** accepted
**Date:** 2026-12-06
**Accepted:** 2026-12-07
**Owner:** Seyed Yahya Shirazi

## Context

A dataset owner grants a collaborator through `POST /datasets/:id/invite` or by approving an access request.
Both asked GitHub to add the person to the repository, discarded the answer, and wrote a `dataset_collaborators` row.
A refused request (an unknown login, a rate limit, a server error) was therefore recorded as a grant, and any existing row answered 409 "already has access" forever, although GitHub expires an invitation after 7 days and deletes one that is declined (#2196).
One collaborator was left with records on 322 datasets and no way for the owner to invite them again.

The row is not only a note about GitHub.
It is the NEMAR-side grant: the private listing, manifests and the upload permission read it.

## Decision

A collaborator record is the dataset owner's decision and the NEMAR-side grant; its `github_*` columns say what GitHub confirmed and when.
A grant is never recorded on GitHub's acceptance of a request alone, and a read of GitHub that did not complete writes nothing.

- **Four states, stored per grant:** `accepted` (a direct collaborator), `pending` (an open invitation), `expired` (an invitation GitHub marks expired), `absent` (neither).
  NULL means never checked.
  "GitHub could not be read" is not a state: the column's CHECK refuses it and no code path maps it to `absent`.
- **Read, act, read back.**
  The one function both routes call (`ensureCollaboratorGrant`, `backend/src/services/collaborator-grants.ts`) reads the repository's direct collaborators and invitations, each to its last page.
  It sends nothing when GitHub shows a collaborator or an open invitation with the required access.
  Otherwise it corrects the role where needed or replaces a missing or expired invitation, then reads again.
  The second read confirms an open invitation at the requested tier or a direct collaborator at or above that tier, regardless of the write's answer.
  For a write grant this requires push; for a read grant any role at or above read confirms access.
  GitHub mails nobody when a direct collaborator's role changes.
- **A read is complete or it is unavailable.**
  A non-2xx answer (401, 403 and 404 included), a network error, a timeout, a body that does not parse, an entry without the fields a match needs (an invitation whose `expired` is not a boolean or whose `created_at` is not a time), a later page that fails, or a list longer than 5 pages makes the whole read unavailable.
  The one entry passed over is an invitation whose invitee is null, which is a deleted GitHub account.
  The call then answers 503 `github_unavailable`, writes nothing, and leaves an existing row untouched.
  A 401 is answered once with a freshly minted token before it counts.
  One deadline of 12 seconds bounds the whole GitHub conversation of a call: four steps of at most 2.5 seconds each, and below the 15 seconds the website's invite form waits.
- **The record is one batch.**
  The row (`INSERT OR IGNORE`, so a renewal keeps `granted_at` and `granted_by`), its stamp, the upload permission and the resolution of a pending access request are written together or not at all.
  The batch runs only inside an owner's or an admin's invite or approve call.
  An approval's batch is conditional on its access request still being pending, so a request denied while GitHub was being asked is never recorded as a grant.
- **A row that exists is kept.**
  When GitHub shows no grant after the attempt, the row stays, because it is the owner's decision, and is stamped with what was seen.
  A stamped `absent` or `expired` row still carries its NEMAR-side access; reconciling that is a separate decision.
- **The account is followed by its numeric id.**
  The id GitHub showed at the first confirmed read is stored.
  From then on the grant is matched by id only, so a renamed account is found under its new login and invited there.
  When the recorded id is nowhere on the repository and the profile's handle names no account or another account, the call answers 409 and sends nothing.
- **One exception to the read-back:** GitHub's 422 "Cannot assign ... permission of" for an organization owner is recorded as `accepted`, because such a person's access never appears among direct collaborators.

This refines ADR 0002 (access control rides on GitHub collaboration, not a NEMAR permission layer) and supersedes nothing.

## Consequences

- An owner can renew a dead invitation by inviting again, and is told which of the outcomes happened; every sentence is declared once in `shared/contract/account-copy.ts`.
- A refusal's body carries the sentence in `error` and `message` and the word in `code`, because a released CLI prints `error`.
- An invite costs 2 GitHub requests when nothing is sent, 5 for a first invitation and 6 for a renewal, against 1 before.
- A call that dies between GitHub's answer and the database write leaves an invitation with no record, which is the safe direction; the next call finds it and records it.
  The same path adopts an invitation someone made by hand on GitHub, since the owner is granting that person in that call.
- Two calls at once for one person can both send a PUT, so GitHub may mail the invitee twice; one row and one permission result. There is no lock.
- Listing and deleting invitations needs the installation's repository Administration permission.
  A 403 on the list is a distinct, logged failure (`invitations_list_forbidden`) that records nothing.
- A repository with more than 500 direct collaborators or more than 500 invitations cannot be invited to: the call answers 503 with `collaborator_list_too_long` until entries are removed on GitHub.
- An approval that loses a race with a denial records nothing and withdraws the invitation its own PUT created (a best-effort delete, logged); an invitation that was already there before the call is left alone.
  Residual: if the delete fails, or the person accepted the invitation (or had their role raised) before the approval came to record, they may hold repository access on GitHub with no NEMAR record, including push for a write grant. That is logged at error level with the dataset and the login for an admin to act on; nothing repairs it automatically.
- The grant path leaves a kept row unstamped when it cannot confirm the requested tier, such as write when the direct collaborator still lacks push.

Residuals, none of them closed by this decision:

- **The installation permission is unconfirmed.**
  Whether the datasets installation may list and delete repository invitations is settled by the first staging run, not by anything measured here.
- **A grant without a recorded id trusts the profile's handle.**
  That is every first invitation, every renewal of a row from before the migration, and every organization owner's row (their access never shows an id).
  A handle that a stranger registered before such a call is invited as if it were the person.
- **A person who moves to a new GitHub account on purpose is refused.**
  Their grants answer `github_handle_changed` until the owner removes the collaborator and invites again.
  The sentence shown advises correcting the handle in Settings, which does not clear the refusal.
- **The repository reconcile invites by handle only where no account is recorded.**
  `reconcileCollaborators` (through `services/repo-spec.ts`) matches a writer whose row records an account id by that id and only by it:
  found under any login it is kept, and found nowhere it is sent nothing, so a handle this route refused is no longer invited at the next reconcile (#2928).
  A row with no recorded id is still invited by the handle on the profile, as before; that is the residual above, unchanged.
  The reconcile stamps `accepted` for the writers its own collaborator list showed, and no other state, because it reads no invitations.
- **The columns are refreshed by reads, never by writes.**
  A daily production job (`runCollaboratorReconcile`, `backend/src/services/collaborator-reconcile.ts`), the collaborator listing and an administrator's reconcile re-read GitHub and stamp what a complete read shows.
  The administrator's route uses `apply` alone to correct direct roles in production and on dev-owned datasets.
  With `apply` and `reinvite`, it also runs `ensureCollaboratorGrant` to renew invitations.
  A repository that cannot be read is stamped nothing and is retried every night.
  An organization owner, who is in neither list, is recognized from the organization's owners; when those cannot be read, a row with no recorded id is left as it is.
  The readers stamp direct collaborators `accepted` even below their tier, such as a write-tier collaborator without push.
  The admin reconcile reports these datasets as accepted below tier.

## Amendment, 2026-12-06: ending a grant ends its invitation, and what GitHub has not confirmed is recorded as owed

The decision above left one thing open that it did not list: the three paths that end a grant (the dataset owner's removal of a collaborator, an administrator's revocation of an account, the owner-only deletion of one) removed a collaborator on GitHub and never an invitation, so an open invitation outlived the grant (#2196).
An open invitation is a grant that has not been used yet, and ends with it.

- **NEMAR-side first, then a record, then GitHub.**
  On all three paths the `dataset_collaborators` rows and the upload permissions are deleted, and one `github_removals_owed` record per repository is written, before any GitHub request (migration `0191_github_removals_owed.sql`).
  GitHub being down, slow, unreadable or over budget, or the request dying, never keeps NEMAR-side access and never loses the work.
- **A record closes in three ways only:** its work was done and GitHub answered (204, or 404 for something already gone, on an answered DELETE; nothing else counts);
  it was superseded, because the same GitHub identity holds a grant on the repository again or, for a repository the account owns, the account stands approved again, in which case GitHub is not asked;
  or a terminal rule applies (GitHub answers 404 for the repository itself and no dataset names that repository any more, or the record names no repository).
  Never by an attestation, with one exception: a record marked as needing a person (below) may be closed by an owner's statement that the work was done by hand (`POST /admin/github-removals/:id/close`, never about the owner's own account), recorded as `attested` and audited as verifying nothing on GitHub.
- **With a recorded GitHub id, nothing is deleted by handle.**
  The account is read by id and the collaborator removed under the login GitHub answers, so a renamed account is reached and whoever registered its old login is not touched.
  An invitation is deleted only by an id from a complete read matched to the person.
  Without a recorded id the profile's handle is used, as before.
- **What the table keeps.**
  The repository, an internal account id (no foreign key, so it survives a tombstone) and, only while the work is owed, the login, the GitHub id and the invitation id.
  Closing a record nulls all three in the same statement, and a CHECK refuses a closed record that holds one.
  A record is marked as needing a person after 14 passes that asked GitHub about it, or after 3 such passes once it is older than 30 days; it keeps the ids, loses the login when an id remains, and is no longer retried.
  A pass that did not reach a record (budget, deadline, rate limit) never marks it, whatever its age, and a record that a later removal of the same grant rewrites starts over.
- **Bounds.**
  A revoke or a delete spends at most 400 GitHub requests (a read counted as two) in 25 seconds, four repositories at a time, and stops at GitHub's rate limit;
  the dataset owner's removal has 12 seconds for its one repository.
  The rest stays owed.
- **The delete route's writes are not one batch.**
  Its records are written before the tombstone, whose batch is shared and not changed, and are withdrawn if the tombstone fails.
  A record that survives a failed withdrawal is closed as superseded while the grant row it was written from stands.
- **The owed work runs daily, in production only.**
  The daily job `github-removals-owed` calls `performOwedGithubRemovals`: at most 50 records, 300 GitHub requests, 105 D1 queries and 25 seconds a run, the records looked at longest ago first.
  It refuses outside exact production before any database or network use, because its requests are GitHub writes on an organization that production and staging share.
  A run that had records to work and finished none, for a reason other than its own budget (GitHub unavailable for every record asked about, or no token to ask with), rejects after those records were written, so its heartbeat reads `failed`; a run that finished some, had nothing to do, or stopped only on its own budget resolves.
  It is the one scheduled job in this decision that writes to GitHub; the readers above write only the `github_*` columns.

Residuals of this amendment:

- **An `accepted` row gets no invitation lookup inside a revoke or a delete.**
  An invitation the repository reconcile sent without stamping the row (#2928) stays until the owed work or the sweep reads the repository.
- **A failure of the NEMAR-side batch in a revoke** still answers 500 on an account that is already revoked (the batch is tried twice), but no longer strands the work (#2929):
  the answer names what is left (and the IAM cleanup, when that is pending too), that request still writes the `user_revoked` audit row (with what is left) and sends the email, and a revoke of an already revoked account runs the NEMAR-side batch and the GitHub work again, says what it found and did, and writes a `user_revoke_finished` audit row.
  `user_revoked` is written by one conditional insert that the committing request and every repeat run, and only the request whose insert wrote the row sends the email: the committing request does unless a repeat got there first, and a repeat does when the committing request was cut off after its commit (a client that hangs up cancels the Worker) or could not write the row. An existing row counts under the account's username or its numeric id, and only when written since `revoked_at`, so a username given later or the record of an earlier revocation does not decide it. A request that lost the commit to a concurrent revoke never claims, and every request that did not write `user_revoked` writes `user_revoke_finished`.
  What remains: an email whose send fails is not retried by a repeat, because the row is written; the failure is recorded as `user_revocation_email_failed`.
  A repeat also writes a new record for each repository the account owns whose earlier record was closed, so GitHub is asked once more to remove the account's collaborator entry there.
- **The installation permission is still unconfirmed** (above): without it every list read is unavailable and the work stays owed.
- **The superseded check runs once, before the loop,** not before each record, to stay inside the invocation's D1 allowance: a grant recorded during the loop's 25 seconds by a path that does not itself close the record can still have its removal sent.
- **Superseded means the same GitHub identity.**
  When the record and the grant both carry a GitHub id, the ids must be equal; otherwise the record's login must be the grant's login; the NEMAR account alone counts only for a record with neither.
  A person who is granted again under another GitHub account does not close the record for the first one, whose invitation is still canceled.
  What remains: without ids on both sides a login is all there is, so a different person who holds the same login closes the record.
- **A re-approval restores nothing but ownership.**
  The standing-account rule applies only to repositories the account owns; the collaborator grants a revoke deleted stay deleted, and their records stay owed after a re-approval.
- **Two 404 answers are not taken as proof.**
  A token is answered 404 for what it cannot see, so GitHub's 404 for a repository closes a record only when no dataset names the repository (otherwise the record stays owed as unavailable), and a 404 for an account's id settles nothing by itself: the repository's lists are read and matched by the id, and only a complete read that does not show the account settles the work.
- **A record closed as `attested`** is an owner's statement; nothing checks it against GitHub.

Receipts of this amendment: `backend/src/db/migrations/0191_github_removals_owed.sql`, `backend/src/services/github-removals-owed.ts`, `backend/test/collaborator-removal-cancels-invitation.test.ts`.

## Alternatives considered

- **Trust the PUT's status (record on 201 or 204, refuse otherwise):** closes the refused-request hole but not a request GitHub accepts and keeps nothing of, and it makes the unmeasured answer to a PUT over an open or expired invitation load-bearing.
- **Hold the NEMAR-side grant until the invitation is accepted:** closer to "access means GitHub access", but it changes when a collaborator can list, read manifests and upload, and it needs a job that watches for acceptance. Left as the owner's separate question.
- **Delete a row whose invitation is gone:** it would let a failed renewal or a GitHub outage remove an owner's decision and the upload permission with it.
- **A lock per dataset and invitee:** prevents the double mail of two simultaneous calls at the price of a lease table for a double click.

## Amendment, 2026-12-17: attestation and collaborator tiers

On 2026-12-17 the owner required attestation and separate read and write collaborator tiers (#1016).
A dataset owner or acting administrator attests when inviting a collaborator, approving a request, or changing a tier.
The attestation text lives in `shared/contract/account-copy.ts`.
Changing it requires a new `COLLABORATOR_ATTESTATION_VERSION` and a matching SHA-256 entry in the account-copy test.
Invite, approve and tier change use `cliVersionGuard` and return 400 `attestation_required` for a missing or stale version before any GitHub request.

The default tier is `read` (S3 permission `read`), and an explicit `write` grant sets `read_write`.
Both upload routes also require the collaborator's own service access under [Upload access is requested once, by the person who wants it](0042-upload-access-is-requested-once-by-the-person-who-wants-it.md).
A collaborator's repository role follows the tier on grant, tier change, and reconcile: `read` maps to `pull` and `write` to `push`.
This closes the gap where a read collaborator held repository push.
For direct collaborators, only `push` or `write` is lowered to `pull`.
`triage` is kept at the read tier and raised at the write tier; `maintain` and `admin` are preserved.
The repository reconcile reports a collaborator with no tier row as untouched.
That collaborator is neither invited, promoted nor demoted by the repository reconcile.
Existing `read_write` rows keep `push` until the owner changes their tier.

A GitHub failure during a tier change leaves the NEMAR tier in place, with an audit action of `collaborator_github_role_owed`.
An administrator settles owed direct roles by running `nemar admin users collaborations <username> --apply` through all pages for that account, optionally scoped with `--dataset`.
A transient repository read failure stops the page at that dataset.
A repository that needs repair is reported with its reason and the cursor advances.
After repairing it, retry with `--dataset`.
For an open invitation, retry the tier change before acceptance.
No scheduled job retries role changes.
The daily job for `github_removals_owed` handles removals only.

The grant stores the attester in `granted_by`, the time in `attested_at`, and the text version in `attestation_version`.
The `dataset_access_granted` audit records the granted tier and submitted version.
A same-tier re-invite refreshes the attestation and its actor while preserving the tier and original grant date.
A different tier returns 409 `collaborator_access_differs` and directs the owner to the tier-change command.
An admin reconcile renewal records GitHub's confirmation without a new attestation or permission, and withdraws its new invitation if the grant was removed during renewal.

`PUT /datasets/:id/collaborators/:username/access` changes the tier and updates `granted_by` to the attester in the same batch as the new time and version.
The `dataset_access_changed` audit keeps the previous grantor, the grantee, the previous and new tiers, and the attestation version.
The dataset creator's access is fixed.
A downgrade applies to newly issued upload credentials and URLs.
Existing STS tokens (up to 7200 seconds) and presigned URLs remain valid until expiry, as with removal.
Earlier grants keep their NULL attestation and stored permissions until the owner converts them or explicitly attests again for the grant.

Receipts of this amendment: #1016, `0211_collaborator_attestation.sql`, `collaborator-invite-route.test.ts`, `collaborator-access-route.test.ts`, `collaborator-attestation-migration.test.ts`, `upload-gate-permission.test.ts`, `reconcile-collaborators.test.ts`, and `collaborator-reconcile-route.test.ts`.

## Receipts

- #2196; epic #2910; #2928 (the reconcile residual).
- `backend/src/db/migrations/0189_collaborator_github_state.sql`, `shared/contract/collaborators.ts`, `backend/test/collaborator-invite-route.test.ts`.
- GitHub REST: repository collaborators and repository invitations.
