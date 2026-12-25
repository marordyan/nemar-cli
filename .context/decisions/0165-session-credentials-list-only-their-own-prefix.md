# ADR 0165: Session credentials list only their own prefix

**Status:** proposed
**Date:** 2026-12-06
**Owner:** Seyed Yahya Shirazi

## Context

The upload and download credentials NEMAR issues to its command-line interface (CLI) are Security Token Service (STS) federation tokens whose session policy grants `s3:ListBucket` on the whole bucket (`generateUploadPolicy`, `generateDownloadPolicy` in `backend/src/services/sts.ts`).
Anyone who can obtain credentials for one dataset, a sandbox dataset included, can list every key in the Amazon Simple Storage Service (S3) bucket (#941):
every dataset id, private and embargoed ones included, with the number, sizes and extensions of its objects and whatever else is stored beside them.
Reads and writes are already confined to `<dataset id>/objects/*`; only the listing is not.

The grant was justified by a belief that git-annex sends HeadBucket.
It does not.
Measured on git-annex 10.20261113 against the local S3 stand-in, and pinned by `test/annex-s3-request-shape.test.ts` ("refused" below is 403 `AccessDenied` from the test's front, and "not answered" is the stand-in's 501):

| Operation | Requests, in order |
| --- | --- |
| `initremote` on a prefix with no marker | `GET` marker; a version 1 list of the bucket with no prefix and no parameters; when that list is not answered, CreateBucket; `GET` marker; `PUT` marker |
| the same, the list answered | no CreateBucket |
| `initremote ... uuid=<U>`, the marker already holding exactly `<U>` | `GET` marker, and nothing else |
| `initremote ... uuid=<U>`, no marker or another uuid's | `GET` marker; the list; then as a plain `initremote` |
| `enableremote` (a clone, a resumed upload) | none |
| `copy --to`, key not at the remote | `HEAD` key, `PUT` key |
| `copy --fast --to`, key not recorded | `PUT` key |
| `copy --to` of a recorded key, `fsck --fast --from` | `HEAD` key |
| `get` | `GET` key |
| multipart `copy --fast --to` | `POST ?uploads`, `PUT ?partNumber&uploadId` per part, `POST ?uploadId` |

- The one bucket-level request git-annex ever sends is the list of `initremote` on a prefix whose marker does not hold the remote's uuid.
  It carries no prefix, so no policy condition can tell it from an enumeration of the bucket: a policy that refuses enumeration refuses it.
- With the list refused (403) and CreateBucket answering 409 `BucketAlreadyOwnedByYou` or 403, `initremote` fails and writes no marker.
- `git annex initremote` accepts `uuid=<U>` (found in review; an earlier draft of this record said it could not be chosen).
  When the prefix's marker already holds exactly `<U>`, it sends one `GET` of the marker, no list and no CreateBucket, and the remote is that uuid and verified; a second repository told the same uuid does the same; copies and downloads through it send one `PUT` and one `GET`.
  The match is exact: a marker with a newline after the uuid is not adopted.
  With no marker, or another uuid's, it falls back to the list: refused, it fails and writes nothing; answered, git-annex refuses with "Cannot reuse this bucket" and leaves the other marker as it was.
  A value that is not a uuid is refused before any request ("invalid uuid"); an upper-case uuid is accepted.
- With `HEAD` answering 403 for a key that is not there, `copy --to` fails that file and sends nothing; `copy --fast --to` uploads without asking.
- A remote initialized against another bucket and then pointed at the real one (`git annex enableremote nemar-s3 bucket=<real>`) sends nothing to the real bucket during setup, leaves one `remote.log` line that names the real bucket, and copies and downloads through it.
  Its marker stays in the other bucket.
- The CLI's own bucket-level reads already carry a prefix.
  The size check of an upload lists exactly `prefix=<id>/objects/`, paged, with `list-type=2` and `encoding-type=url`.
  The marker read lists `prefix=<id>/objects/annex-uuid` (`readBucketAnnexUuid`), and it is load-bearing, because `verifyExpectedRemotes` refuses to vouch for `nemar-s3` when the marker cannot be read or names another uuid.
  A policy with no `s3:ListBucket` at all would therefore fail that vouching for a resumed upload on git-annex 10.20261113 or later (read from the code, not run), and a new remote's marker must exist in the real bucket.

What a stand-in cannot answer is what Amazon answers under each candidate session policy:
whether `HEAD` of a missing key is 404 or 403 when `s3:ListBucket` carries a prefix condition,
whether a list with no prefix (or an empty one) is refused under `StringLike` and under `StringLikeIfExists`,
and what CreateBucket answers for the bucket that exists in `us-east-2`.
The owner's canary (`scripts/sts-policy-canary.ts`, by [the runbook](../sts-policy-canary-runbook.md)) measures exactly that on the dev bucket with the test fixture.

## Decision

Proposed, and the owner's to make once the canary's table is in this record:

1. A session credential lists only under its own dataset's prefix: `s3:ListBucket` carries a condition on `s3:prefix` for `<dataset id>/objects/*`.
   Which operator (`StringLike` or `StringLikeIfExists`) is read off the canary's table, column by column, from four probes together:
   a column qualifies when the lists with no prefix and with an empty one (probes 7, 8 and 12) and the list of another dataset's prefix (probe 11) are refused, and the marker read (probe 10) and the size check's list (probes 9 and 16) are answered.
   When both operators qualify, the one whose column answers `HEAD` of a missing key (probe 3) with 404 is preferred, because 403 there is what breaks installed CLIs and the CLI's own `head-object` calls (below).
   Expected, and not measured: `StringLikeIfExists` passes a request that carries no prefix at all, which is the enumeration being closed, so the operator is expected to be `StringLike`.
   That holds only if S3 leaves the `s3:prefix` key out of the request context for a list with no prefix, instead of presenting it as empty; probes 7 and 8 against 12 measure exactly that, and the expectation decides nothing.
   The same absence is why `HEAD` under `StringLike` is expected to answer 403 for a missing key (a `HEAD` carries no prefix), so the two wishes may pull apart: the table shows whether any column closes the enumeration and keeps 404.
2. A new dataset's first plain `initremote`, which cannot run under such a policy, is replaced in one of the five ways below.
   The plan's recommendation is (a); (d) was found during the measurement and (e) in review, and the choice is the owner's after the canary.
   If the canary confirms (e), it removes every open point of (a) and (d): no second bucket, no extra grant, no listing of recently initialized ids, no S3 imitation in the CLI, no re-point, and git-annex's own check of the marker still runs.
3. The rollout protects installed CLIs, which send `HEAD` before each copy and run a plain `initremote`:
   the download policy changes for everyone at once (git-annex's download sends `GET` only, and `enableremote` sends nothing);
   the upload policy is prefix-only only for a CLI that asks for it;
   an owner switch makes it unconditional on a date, 30 days after the release that carries it, with a notice.
   Until the switch, a caller still obtains today's policy by not asking, so #941 closes at the switch and not at the release.

### The five ways to set up a new remote

| | How | What it leaves open |
| --- | --- | --- |
| (a) | An empty bucket, one per environment, used only for the one `initremote`; the CLI then points the remote at the real bucket with `enableremote bucket=` and writes the real prefix's marker itself. | The owner creates the bucket (private, objects expire after a day) and the Worker names it. The session needs a list and the marker's `GET` and `PUT` on that bucket; its listing shows the ids of datasets initialized in the last day and nothing else. git-annex's own refusal to reuse a prefix that holds another remote's marker no longer runs, so the CLI's marker preflight is the only guard. Not yet seen on Amazon: the re-point itself (measured locally: no request reaches the real bucket during setup). |
| (b) | A second, 15-minute credential that may list, issued only while the dataset has no marker. | The listing stays open for 15 minutes to anyone who can create a dataset, a sandbox dataset included: it narrows #941 and does not close it. If the list is answered, nothing else changes in the CLI. |
| (c) | The Worker writes the marker and the remote's record when it creates the dataset; the CLI only enables the remote. | The Worker becomes a writer of git-annex's internal files (`remote.log` on the `git-annex` branch, the marker's uuid), a format NEMAR does not own, and of a branch the CLI also writes on first push. No credential lists and no extra bucket exists. |
| (d) | The CLI serves the empty bucket of (a) itself, on loopback, for the one `initremote`; it then points the remote at the real bucket and writes the real prefix's marker itself. | Compared with (a) it removes three things: no bucket for the owner to create, no extra grant in the session policy, and no listing that shows recently initialized ids. It adds an S3 stand-in shipped inside the CLI (three answers: the marker's `GET` and `PUT` and an empty list) and `annex.security.allowed-ip-addresses` relaxed for that one command. The re-point must also return `host`, `port`, `protocol` and the request style to Amazon's, which is not measured (locally: `enableremote` with `bucket`, `host` and `port` between two loopback servers, no request to the second during setup). As in (a), git-annex's own refusal to reuse a marked prefix does not run, so the CLI's marker preflight is the only guard. |
| (e) | The CLI reads the prefix's marker with its prefixed list (the preflight it already runs), writes the marker itself with a new random uuid, by the session's own `PutObject` on `<id>/objects/*` and with `If-None-Match: *`, then runs `git annex initremote ... uuid=<that uuid>`. | Nothing is added outside the CLI: no extra bucket, no extra grant, no Worker-written `remote.log`, no loopback server, no re-point. Measured locally only, on git-annex 10.20261113. Open until measured: the same behavior on 10.20251029 (the ordinary runners run the request-shape test on it) and on Amazon under each candidate policy (the canary's probes 21 to 25); whether Amazon honors `If-None-Match: *` on the marker for a session (probe 22; the stand-in does, answering 412), which is what stops two first uploads from each writing a marker; and what the CLI does with a marker that no git-annex branch names, which a run that wrote the marker and then failed leaves behind. Today's preflight calls that a conflict. A repeat is idempotent only if the CLI adopts the marker's uuid in that one case (a second repository told the same uuid sets up cleanly, measured); adopting it is a rule to decide, because the same picture is also a prefix another remote once used. |

(a) and (d) share what is not yet seen on Amazon, the re-point, and the loss of git-annex's own marked-prefix refusal.
They differ in the three things (d) removes and the two it adds.
What would decide between them: whether an owner-made bucket and its grant per environment cost more than an S3 imitation inside the product that every git-annex upgrade must keep satisfying (the request-shape test pins the three requests it answers),
and whether `enableremote` can return a remote from a loopback, path-style, plain-HTTP record to Amazon's defaults, which only a run against Amazon shows.

(e) shares neither. With (e), git-annex itself reads the marker and takes the remote only when the marker holds the uuid it was told, so its marked-prefix refusal still runs: against another uuid's marker it writes nothing, whether the list is refused or answered.
The uuid must be a new random one for each dataset prefix: git-annex accepts any well-formed uuid, and the uuid is what its location log counts copies by, so one reused across datasets would make two remotes one.
The probes that decide (e), under the policy chosen in point 1: probe 21 (the session may write the marker), probe 22 (a second writer is refused, 412), probe 23 (`initremote uuid=` exits 0 where probe 18, the plain one, fails), probes 24 and 25 (a copy and a download through that remote), and probe 10 (the marker read the preflight and the vouching depend on); and the request-shape test passing on git-annex 10.20251029.
If probe 22 answers 200, (e) still works for one uploader at a time and needs another guard against two.

### The canary's answers

To be filled from the owner's run (owner step O3 of the deposit-path plan, by [the runbook](../sts-policy-canary-runbook.md)) before the questions above are answered.

| # | Probe | 1 today | 2 `StringLike` | 3 `StringLikeIfExists` | 4 no list |
| --- | --- | --- | --- | --- | --- |
| | (the runbook's table) | | | | |

What the table decides:
probe 3 says whether an installed CLI's `copy --to` survives a prefix-only policy (404) or fails every new file (403), which sets how strict the rollout must be.
It also governs the CLI's own `aws s3api head-object` calls (`headS3Objects` and `probeS3PrefixAccess` in `src/lib/aws-cli.ts`): `headS3Objects` reads only 404 as absent and anything else as unknown, so under 403 the administrator's annex normalizer (`src/lib/normalize-dataset.ts`, which asks with issued upload credentials) can no longer tell a missing object from an unanswered question and reports every missing key as unconfirmed; `probeS3PrefixAccess` (the normalizer's first step and `nemar admin dataset s3 credential-check`) lists the own prefix and then asks for a key that exists, so it depends on probes 9 and 4 and not on probe 3;
probes 7, 8 and 12, read with probe 3, say which operator closes the enumeration;
probes 9, 10 and 16 say whether the CLI's two prefixed lists survive (the marker read and the size check);
probes 14 and 18 say whether a plain `initremote` fails under each policy and how;
probes 21 to 25 say whether option (e) works on Amazon;
probe 17 says whether Amazon's `encoding-type=url` listing writes a space as `+`, which the size check needs to decode a listed key;
probes 1, 2, 5 and 6 confirm that reads and writes stay confined.

Where `initremote` fails (probe 18), the canary does not send git-annex's copy and download (probes 19 and 20): there is no remote.
What they would do there follows from probes 1 and 5 and the pinned request lists (`copy --fast --to` is one `PUT`, `get` one `GET`), an inference for a re-pointed remote until one is run against Amazon.
Probes 24 and 25 measure the same copy and download directly, through the remote of probe 23, wherever that remote could be set up.

## Amendment of 2026-12-21: a staged dataset's credentials list only their own prefix (#3321)

The questions above are about datasets at `<id>/`, whose policy is unchanged in effect and still waits for the canary.
A dataset under `prepublish/<id>/` (ADR 0194) is new, sits behind an owner switch that is off, and is refused to every CLI older than 0.10.80, so there is no installed base to protect and the narrow policy applies to it from the start:

1. `s3:ListBucket` carries `StringLike` on `s3:prefix` for `prepublish/<id>/objects/*`, for uploads and downloads; there is no `s3:CreateBucket` and no `s3:GetBucketLocation`.
2. A new remote is set up in a sixth way, a variant of (e): the **Worker** writes the prefix's marker, a new random uuid, before it mints the first upload session (`ensureAnnexMarker`), and the CLI adopts it as it adopts any orphaned marker (ADR 0185).
   It adds no step and no conditional write to the CLI, and two first uploads cannot write two markers from two machines.
   Such a marker is assigned, not orphaned, so the CLI also adopts it where ADR 0185 leaves an orphan alone: when origin has a git-annex branch that names no `nemar-s3`, which is what a deposit with no data file leaves.
   Two clones that both do it take one uuid and are one remote.
   A branch that names another uuid is still a conflict, and an origin that cannot be read still stops the setup.
   It is not (c): the Worker writes one object that git-annex only compares, never `remote.log` or the `git-annex` branch.
3. The CLI copies with `--fast`, because `HEAD` of a missing key is expected to answer 403 under this policy.

The mechanism is read from git-annex's source (`Remote/S3.hs`, 10.20251215): `genBucket` does nothing when the marker holds the remote's uuid, and otherwise lists the bucket and, whatever the list answers but success, asks to create it.
What Amazon answers is still unmeasured; the runbook's section 7 measures it before the switch is turned on.
`s3:HeadObject`, which is not an IAM action, is gone from every session policy; `s3:GetObject` authorizes `HEAD`.

## Consequences

- A credential for one dataset no longer reveals the names of another's files.
- A new dataset's setup gains a step that today's single `initremote` does not have, with (a) one more bucket per environment and one more grant in the session policy, with (d) an S3 stand-in inside the CLI, with (e) one conditional write of the marker and one more parameter.
- CLIs older than the release that asks for the prefix-only policy keep today's policy until the switch, then fail at `initremote` on a new dataset and, if probe 3 answers 403, at every `copy --to` of a new file. The notice and the 30 days are for them.
- `test/annex-s3-request-shape.test.ts` becomes the place a git-annex upgrade that adds a bucket-level request fails first.
- The comments in `backend/src/services/sts.ts` that named HeadBucket, and the one that said `initremote` always sends CreateBucket, were wrong; they were corrected on 2026-12-21.

## Alternatives considered

- **Keep the bucket-wide list and call the names harmless:** the listing shows that an embargoed dataset exists and how large it is; #941 stands.
- **No `s3:ListBucket` at all:** it refuses the CLI's marker read, which the vouching for `nemar-s3` depends on, and Amazon answers `HEAD` of a missing key with 403 to a caller that may not list.
- **A bucket per dataset:** it closes the listing by construction and replaces one bucket's policy, lifecycle and public URL with thousands.
- **Patch git-annex to skip the list:** NEMAR does not ship git-annex, and old versions stay in the field. The option that exists, `uuid=`, is (e).

## Receipts

- #941; the re-measure of 2026-12-05 (`.context/plans/deposit-path/research/remeasure-2026-12-05.md`, section "#941").
- `test/annex-s3-request-shape.test.ts` (the request lists, the failure answers, the re-point, `initremote uuid=`), run on git-annex 10.20261113.
- `scripts/sts-policy-canary.ts`, `test/sts-policy-canary.test.ts` and the owner's runbook, [`.context/sts-policy-canary-runbook.md`](../sts-policy-canary-runbook.md).
- `backend/src/services/sts.ts`; `backend/src/routes/datasets/upload.ts` (`/upload-credentials`, `/download-credentials`).
- `src/lib/git-annex/s3-remote.ts` (`configureS3RemoteArgs`, `readBucketAnnexUuid`); `src/lib/git-annex/remote-verify.ts` (`verifyExpectedRemotes`).
