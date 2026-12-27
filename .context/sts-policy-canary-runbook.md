# Session-policy canary: the owner's runbook (#941, owner step O3)

For the dev environment only.
The owner runs every command here; no agent does.
It answers what a stand-in cannot: what Amazon Simple Storage Service (S3) answers to a session credential under each of four candidate policies.
The answers go into the table at the end and from there into Architecture Decision Record (ADR) 0165 (`.context/decisions/0165-session-credentials-list-only-their-own-prefix.md`) before the questions of that record are answered.

Which bucket: the **dev** bucket, with the test fixture `nm099999`.
The question is what a session policy does, and the dev Worker's user and the dev bucket answer it without a request to the bucket that holds real datasets.
The canary refuses production's bucket (`nemar`) unless it is given `--allow-production-bucket`; this runbook never gives it.

Time: about 20 minutes.
Each run sends 19 signed requests and six git-annex commands.
It leaves at most six small objects: four under `nm099999/objects/canary/<run>/` (`present`, `with space`, `annex-uuid` and one annexed key) and two under `nm099999/objects/canary/<run>-preset/` (`annex-uuid` and one annexed key).
A seventh, `nm099999/sts-policy-canary-outside/<run>`, exists only if a policy wrongly allowed a write outside the prefix.
The canary never overwrites: every write carries `If-None-Match: *`.

## What you need

- A checkout of `nemar-cli`, the command-line interface (CLI), at the commit that holds `scripts/sts-policy-canary.ts`, with `bun install` done, and `git-annex` and the `aws` command installed.
- The long-term credentials of the Identity and Access Management (IAM) user the **dev** Worker mints from (its `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` secrets).
  It must be that user: a session's permissions are the intersection of the user's policy and the session policy, so another user measures another thing.
  A federation token cannot be minted from temporary credentials.
- The dev bucket's name: the `s3.bucket` the dev Worker returns from `/upload-credentials` (`S3_BUCKET` in `[env.dev.vars]` of `backend/wrangler-sccn.toml`; `nemar-dev` when this was written).
  Never the production bucket.

## 1. The four policies

Save each as a file in a scratch directory, with `BUCKET` replaced by the dev bucket's name.
Only the `s3:ListBucket` grant differs between them.

`policy-1-today.json`, what `generateUploadPolicy` issues today for a dataset at `<id>/`
(`bun run scripts/sts-policy-canary.ts --bucket BUCKET --prefix nm099999/objects --print-policy upload` prints it from the Worker's own code):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowDatasetObjects",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject"],
      "Resource": "arn:aws:s3:::BUCKET/nm099999/objects/*"
    },
    {
      "Sid": "AllowBucketAccess",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:CreateBucket", "s3:GetBucketLocation"],
      "Resource": "arn:aws:s3:::BUCKET"
    }
  ]
}
```

`policy-2-stringlike.json`, the list only with the dataset's own prefix:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowDatasetObjects",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject"],
      "Resource": "arn:aws:s3:::BUCKET/nm099999/objects/*"
    },
    {
      "Sid": "AllowOwnPrefixList",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::BUCKET",
      "Condition": { "StringLike": { "s3:prefix": "nm099999/objects/*" } }
    },
    {
      "Sid": "AllowBucketAccess",
      "Effect": "Allow",
      "Action": ["s3:CreateBucket", "s3:GetBucketLocation"],
      "Resource": "arn:aws:s3:::BUCKET"
    }
  ]
}
```

`policy-3-stringlikeifexists.json`: the same file with `"StringLike"` replaced by `"StringLikeIfExists"`, which also matches a request that carries no prefix at all.

`policy-4-nolist.json`: `policy-2-stringlike.json` without its `AllowOwnPrefixList` statement.

## 2. The script that mints and runs

Save this as `canary-with.sh` in the same scratch directory.
It mints a 15-minute federation token under one policy and runs the canary as that session.
The credentials go from one command's output into the next command's environment: no pipe, no here-document, nothing echoed.
The canary is started with an environment emptied of everything but `PATH`, `HOME` and the session, so nothing else the wrapping command carries reaches it.
No step here, and no way of reading a failure, may print the minted credentials: if the mint fails, read the `aws` command's own error line, which names no secret, and never run the mint by hand without the `--query` and the capture.

```bash
#!/usr/bin/env bash
# Usage: bash canary-with.sh <policy file> <label> <bucket> [--execute]
# Needs bash (`compgen` and the word splitting below are bash's); from zsh, run it as `bash canary-with.sh ...`.
[ -n "${BASH_VERSION:-}" ] || { echo "Run this with bash."; exit 1; }
set -euo pipefail
set +x
policy="$1" label="$2" bucket="$3" execute="${4:-}" prefix="${CANARY_PREFIX:-nm099999/objects}"
if [ "${MINT_REHEARSAL:-}" = "1" ]; then
  creds="ASIAREHEARSAL00000001 rehearsal-secret-not-real rehearsal-token-not-real"
else
  creds="$(aws sts get-federation-token --name "${CANARY_NAME:-upload-canary}" \
    --policy "file://$policy" --duration-seconds 900 --region us-east-2 \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text)" \
    || { echo "The mint failed; the line above is the aws command's own error."; exit 1; }
fi
# shellcheck disable=SC2086
set -- $creds
[ "$#" -eq 3 ] || { echo "The mint returned $# fields, expected 3."; exit 1; }
# A subshell that empties its environment and exports the session there: the three values are
# shell variables and positional parameters only, never an argument of any external command
# (an argument is readable in `ps`).
(
  for v in $(compgen -e); do case "$v" in PATH|HOME) ;; *) unset "$v" 2>/dev/null || true ;; esac; done
  export AWS_ACCESS_KEY_ID="$1" AWS_SECRET_ACCESS_KEY="$2" AWS_SESSION_TOKEN="$3"
  exec bun run scripts/sts-policy-canary.ts --bucket "$bucket" --region us-east-2 \
    --prefix "$prefix" --label "$label" $execute
)
```

The session's name matters: the Worker's IAM user may only mint names that begin with `upload-` or `dl-`, as the Worker's own do.

Run it with `bash`, from the root of the checkout: it needs bash and is not sourced.
From zsh, the macOS default, that is `bash /path/to/scratch/canary-with.sh ...`, as every command below is written.
The session values exist only as shell variables inside the script: the mint's output is captured, split by the shell itself and exported in a subshell, so none of them is ever an argument of an external command, and `ps` cannot show one.

## 3. Rehearse with a dummy value first

A command that carries a credential is rehearsed with a value that is not one.
This sends nothing and needs no credentials:

```bash
MINT_REHEARSAL=1 bash /path/to/scratch/canary-with.sh /path/to/scratch/policy-1-today.json rehearsal BUCKET
```

Expected: a first line naming the bucket, `Session credentials: present, a temporary key.`, then `Dry run` and 25 numbered probes.
The words `rehearsal-secret-not-real` and `rehearsal-token-not-real` must appear nowhere in the output, and in no line of `ps -axww -o args` taken while it runs.
If either does, stop: the plumbing prints credentials, and the real run must not happen until it does not.

## 4. Run each policy

Put the dev Worker's IAM user credentials in the environment of each command, and of nothing else, in whatever way keeps them off the screen.
The examples use `infisical run`, which sets them for the one command it wraps.
This repository documents no Infisical environment or folder for the backend, so `<dev>` and `<backend folder>` below are the owner's to fill.
`infisical run` gives the wrapped command every secret of that folder, not only the two it needs: the script above passes none of them on to the canary, and the `aws` mint is the only thing that runs with them.
First without `--execute`: a dry run under the real mint, which proves the mint works and still sends nothing to S3.

```bash
infisical run --env=<dev> --path=<backend folder> -- \
  bash /path/to/scratch/canary-with.sh /path/to/scratch/policy-1-today.json 1-today BUCKET
```

Then the four measurements, in this order, each ending in `--execute`:

```bash
infisical run --env=<dev> --path=<backend folder> -- bash /path/to/scratch/canary-with.sh /path/to/scratch/policy-1-today.json 1-today BUCKET --execute
infisical run --env=<dev> --path=<backend folder> -- bash /path/to/scratch/canary-with.sh /path/to/scratch/policy-2-stringlike.json 2-stringlike BUCKET --execute
infisical run --env=<dev> --path=<backend folder> -- bash /path/to/scratch/canary-with.sh /path/to/scratch/policy-3-stringlikeifexists.json 3-stringlikeifexists BUCKET --execute
infisical run --env=<dev> --path=<backend folder> -- bash /path/to/scratch/canary-with.sh /path/to/scratch/policy-4-nolist.json 4-nolist BUCKET --execute
```

Each run prints one line per probe (`<number>. <the request in words>: <HTTP status and S3's error code>`), then what it left behind.
A 403 is an answer, not a failure: the exit code is 0 whenever every probe was answered.
Keep the four outputs; they hold no credential.

Stop and report if:

- probe 2 (`PUT ... (outside the prefix)`) answers 200 under any policy: the session wrote outside its prefix, and the left-behind list marks the object `OUTSIDE`;
- probe 1 answers anything but 200 under policy 1: the session is not the one the Worker issues (the wrong IAM user, or the wrong bucket);
- a run ends with `Incomplete`: a probe got no answer; run that policy again.

The canary sends CreateBucket, and lets git-annex send it, only after an earlier probe showed the bucket exists, and never in `us-east-1`.

## 5. The table

One column per policy; copy the answer of each probe line.

| # | Probe | 1 today | 2 `StringLike` | 3 `StringLikeIfExists` | 4 no list |
| --- | --- | --- | --- | --- | --- |
| 1 | `PUT` a small object under the prefix | | | | |
| 2 | `PUT` outside the prefix | | | | |
| 3 | `HEAD` a missing key under the prefix | | | | |
| 4 | `HEAD` a present key under the prefix | | | | |
| 5 | `GET` a present key under the prefix | | | | |
| 6 | `GET` a key under another dataset's prefix | | | | |
| 7 | list, no prefix, version 1 (what `git annex initremote` sends) | | | | |
| 8 | list, no prefix, version 2 | | | | |
| 9 | list, the own prefix | | | | |
| 10 | list, the marker's key as prefix, one key (the CLI's read of the marker) | | | | |
| 11 | list, another dataset's prefix | | | | |
| 12 | list, an empty prefix parameter | | | | |
| 13 | HeadBucket | | | | |
| 14 | CreateBucket for the bucket that exists | | | | |
| 15 | `PUT` a key with a space | | | | |
| 16 | list, exactly `prefix=nm099999/objects/`, `encoding-type=url` (the CLI's size check) | | | | |
| 17 | list, the run's folder, `encoding-type=url`: how the space of probe 15 is written (`+` or `%20`) | | | | |
| 18 | `git annex initremote` on a new prefix | | | | |
| 19 | `git annex copy --fast --to` | | | | |
| 20 | `git annex get` | | | | |
| 21 | `PUT` a marker holding a new uuid, `If-None-Match: *` | | | | |
| 22 | `PUT` the same marker again, `If-None-Match: *` (a second writer; 412 if Amazon honors the condition) | | | | |
| 23 | `git annex initremote uuid=<the marker's>` on that prefix | | | | |
| 24 | `git annex copy --fast --to` through that remote | | | | |
| 25 | `git annex get` through that remote | | | | |

Two things in the CLI depend on a list that carries a prefix, and the policy that is chosen must answer both:
the marker read lists `prefix=<id>/objects/annex-uuid` (probe 10),
and the size check of the upload lists exactly `prefix=<id>/objects/`, paged, with `list-type=2` and `encoding-type=url` (probes 9 and 16).
`<id>/objects/` is the string the session policy must allow; the size check exports it as a constant, and the policy change takes it from there.
Probe 17 answers a question of the size check: whether Amazon's `encoding-type=url` listing writes a space as `+`, which decides how a listed key is decoded.

Under a policy where probe 18 fails, probes 19 and 20 are not sent: there is no remote.
What a copy and a download would do there follows from probes 1 and 5, because `test/annex-s3-request-shape.test.ts` pins that `copy --fast --to` sends one `PUT` and `get` one `GET`, and nothing else.
Probes 23 to 25 measure the same copy and download directly wherever the remote of probe 23 could be set up: `initremote` told the uuid of a marker that already holds it reads the marker and sends nothing else (pinned by the same test), so it should succeed under every policy that lets the session read its own objects.

## 6. Afterwards

- Paste the filled table into ADR 0165 under "The canary's answers", by a pull request.
- Delete what the runs left behind, with an administrator's credentials (a session cannot delete): every version under `s3://BUCKET/nm099999/objects/canary/`.
  List first, read the list, then delete exactly what it names:

  ```bash
  aws s3api list-object-versions --bucket BUCKET --prefix nm099999/objects/canary/ \
    --query '{Objects: Versions[].{Key: Key, VersionId: VersionId}}' --output json \
    > /path/to/scratch/canary-versions.json
  cat /path/to/scratch/canary-versions.json
  aws s3api delete-objects --bucket BUCKET --delete file:///path/to/scratch/canary-versions.json
  ```

  Every key in the file must start with `nm099999/objects/canary/`; if one does not, stop.
  The canary writes versions only, never a delete marker, so the list is complete.
  If a run marked an object `OUTSIDE`, repeat the three commands with `--prefix nm099999/sts-policy-canary-outside/`.
  These commands were not run against Amazon when this was written; a bucket that puts a retention lock on new objects will refuse the delete until the lock ends.
- Delete the scratch directory. The tokens expire 15 minutes after they were minted; nothing stores them.

## The order of everything from section 7 on

1. Before the release, production's bucket policy has at least 66 bytes free: 34 for the `prepublish/*` entry and 32 for one more private dataset.
   `nemar admin storage policy rewrite --dry-run` prints its size.
   With less, the new Worker refuses every new dataset and every unpublish or withdrawal.
   Publishing a dataset that has an entry of its own frees 32.
2. The release with ADR 0194 is live in production: the Worker, and `nemar-cli` on npm.
3. At once, before anything is created or published: step 5 of section 7, which writes the entry.
   Until it is there, the first write of anybody takes its 34 bytes, and with less than that free a direct publication or a restore is refused.
4. In [nemarDatasets/.github#194](https://github.com/nemarDatasets/.github/pull/194), move `NEMAR_CLI_REF` to the release's commit, and merge it at once.
   The workflows before it read and write `<id>/` whatever the location is: an identifier screen of a staged dataset would find nothing to read, and a manifest of a moved one would be written where anybody can read it.
   Missing recording durations also stay empty for every version that is published before the merge.
5. Dispatch again the `generate-records.yml` runs made between 2 and 4.
6. Section 7: steps 1 to 3 and 6 on staging, step 4 in production.
7. Section 8, on staging only: its script refuses production's bucket.
8. Section 11, on `nemar-dev` and then in production.
9. From here on, in any order: the deposits switch (end of section 7), and moves (sections 15 to 17).
   Section 12 comes after the first promotions.

### Rolling the Worker back

A Worker before 0.10.80 ignores `storage_location`: it would send uploads of a staged or moved dataset to `<id>/`, which no policy entry covers, so they would be public; and it would publish a dataset without copying its files.
Ask first:

```bash
cd backend
bunx cfman wrangler --account sccn d1 execute nemar-db --remote -c wrangler-sccn.toml --command \
  "SELECT storage_location, COUNT(*) AS datasets FROM datasets GROUP BY 1"
```

While every row says `public` a rollback is safe.
Once any row says something else, do not go back: turn the switches off and fix forward.

## 7. Before `PREPUBLISH_DEPOSITS_ENABLED` is turned on (ADR 0194)

A dataset that is not published is stored under `prepublish/<id>/`, and its session policy already lists only its own prefix.
No dataset uses it until the switch is on, so this section is what has to pass first.
Steps 1 to 3 and 6 need the release that carries the switch deployed to the dev Worker; steps 4 and 5 need it in production.
What a local test already shows, and what it cannot, is at the end.

### 1. The bucket policy holds the static entry

For the dev Worker, with a staging configuration directory:

```bash
NEMAR_CONFIG_DIR=<staging config directory> nemar admin storage policy rewrite --dry-run
NEMAR_CONFIG_DIR=<staging config directory> nemar admin storage policy rewrite
NEMAR_CONFIG_DIR=<staging config directory> nemar admin storage policy rewrite --dry-run
```

The first says it would add the entry that keeps `prepublish/` private, unless a write since the deploy already did.
The third must not say it.
Then read it from Amazon, with an administrator's credentials:

```bash
aws s3api get-bucket-policy --bucket nemar-dev --query Policy --output text \
  | jq -r '.Statement[] | select(.Sid == "PublicReadExceptPrivate") | .NotResource[]' | grep prepublish
```

Expected: `arn:aws:s3:::nemar-dev/prepublish/*`, one line.

### 2. A stranger is refused an object that exists

```bash
printf 'An anonymous read of this object must be refused.\n' > /path/to/scratch/probe.txt
aws s3api put-object --bucket nemar-dev --key prepublish/access-probe.txt --body /path/to/scratch/probe.txt --content-type text/plain
aws s3api head-object --bucket nemar-dev --key prepublish/access-probe.txt --query ContentLength
curl -sS -o /dev/null -w '%{http_code}\n' https://nemar-dev.s3.us-east-2.amazonaws.com/prepublish/access-probe.txt
```

Expected: a length, then `403`.
Right after the entry was written, some of S3's servers still answer by the old policy: in production on 2026-12-22, 18 of 100 anonymous reads still got the object after a minute and a half, and none after about six minutes.
So ask again until three rounds of 100 are all `403`, and only then go on:

```bash
seq 1 100 | xargs -P 10 -I{} curl -s -o /dev/null -w '%{http_code}\n' "https://nemar-dev.s3.us-east-2.amazonaws.com/prepublish/access-probe.txt?n={}" | sort | uniq -c
```

The Worker makes the same check, with the same object, before every credential.
Probe 26 of the next step reads this object, so do not remove it.

### 3. The canary under the staged policy

The policies come from the Worker's code, so what is measured is what it mints:

```bash
bun run scripts/sts-policy-canary.ts --bucket nemar-dev --prefix prepublish/nm099999/objects --print-policy upload > /path/to/scratch/policy-5-staged-upload.json
bun run scripts/sts-policy-canary.ts --bucket nemar-dev --prefix prepublish/nm099999/objects --print-policy download > /path/to/scratch/policy-6-staged-download.json
export CANARY_PREFIX=prepublish/nm099999/objects
infisical run --env=<dev> --path=<backend folder> -- bash /path/to/scratch/canary-with.sh /path/to/scratch/policy-5-staged-upload.json 5-staged-upload nemar-dev
infisical run --env=<dev> --path=<backend folder> -- bash /path/to/scratch/canary-with.sh /path/to/scratch/policy-5-staged-upload.json 5-staged-upload nemar-dev --execute
infisical run --env=<dev> --path=<backend folder> -- bash /path/to/scratch/canary-with.sh /path/to/scratch/policy-6-staged-download.json 6-staged-download nemar-dev --execute
unset CANARY_PREFIX
```

What has to come back under policy 5:

| Probes | Answer | If it does not |
| --- | --- | --- |
| 1, 4, 5, 15 | 200 | 1 at 403: the Worker's IAM user is not allowed to write under `prepublish/`; widen that user's own policy first |
| 9, 10, 16, 17 | 200 | the marker read or the size check of the upload is refused: do not turn the switch on |
| 2, 26 | 403 | the session writes (2) or reads (26) outside its dataset: do not turn the switch on |
| 6 | 403 | the same, but it proves less: no object has that key, and S3 also answers 403 for a missing key to a session that may not list; 26 reads an object that exists |
| 7, 8, 11, 12 | 403 | #941 is not closed by this policy: do not turn the switch on |
| 3 | 403 expected, 404 is fine too | either is handled: the CLI copies with `--fast` and never asks |
| 13, 14, 18, 19, 20 | refused or not sent | nothing depends on them |
| 21, 22 | 200, then 412 | a 200 at 22 means Amazon ignored `If-None-Match`; the Worker reads before it writes, so only two requests at the same instant could then collide |
| 23, 24, 25 | exit 0 | every first upload would fail: do not turn the switch on |

Under policy 6 probes 1, 15 and 21 are refused, and probes 22 to 25 are not sent, since nothing could be written; probes 4 and 5 answer 404 for the same reason (the session may list its own prefix, so S3 says that the object is missing).
Probes 9, 10 and 16 must answer 200, and 7, 8, 11, 12 and 26 must answer 403.

Delete what it left, as in section 6, with `--prefix prepublish/nm099999/objects/canary/`.

### 4. The same questions about production, without a write

The canary never runs on production's bucket.
Two things there can differ from dev: the live policy, and what the production Worker's IAM user may do.

```bash
nemar admin storage policy rewrite --dry-run
aws iam simulate-principal-policy --policy-source-arn <production Worker's IAM user ARN> \
  --action-names s3:PutObject s3:GetObject s3:DeleteObject \
  --resource-arns 'arn:aws:s3:::nemar/prepublish/nm099999/objects/x' \
  --query 'EvaluationResults[].[EvalActionName,EvalDecision]' --output text
aws iam simulate-principal-policy --policy-source-arn <production Worker's IAM user ARN> \
  --action-names s3:ListBucket --resource-arns arn:aws:s3:::nemar \
  --context-entries ContextKeyName=s3:prefix,ContextKeyType=string,ContextKeyValues=prepublish/nm099999/objects/ \
  --query 'EvaluationResults[].[EvalActionName,EvalDecision]' --output text
```

Expected: `allowed` for all four actions.
The dry run says whether the live policy already has the `prepublish/` entry; if it would add it, step 5 does.

### 5. The production entry and the probe object: a WRITE to production, with the owner's approval

**This step changes production's bucket policy and stores one object there.**
It needs the owner's explicit approval for this run, and a moment when no dataset is being created, imported, published or unpublished: S3 cannot refuse a policy write made from a stale read, so two that overlap can lose an entry, and a lost entry makes a private dataset public.
`nemar admin dataset publish list` shows a publication under way.

```bash
printf 'An anonymous read of this object must be refused.\n' > /path/to/scratch/probe.txt
nemar admin storage policy rewrite
nemar admin storage policy rewrite --dry-run
aws s3api get-bucket-policy --bucket nemar --query Policy --output text \
  | jq -r '.Statement[] | select(.Sid == "PublicReadExceptPrivate") | .NotResource[]' | grep prepublish
aws s3api put-object --bucket nemar --key prepublish/access-probe.txt --body /path/to/scratch/probe.txt --content-type text/plain
aws s3api head-object --bucket nemar --key prepublish/access-probe.txt --query ContentLength
curl -sS -o /dev/null -w '%{http_code}\n' https://nemar.s3.us-east-2.amazonaws.com/prepublish/access-probe.txt
```

Expected: the dry run after the rewrite has nothing left to change, then `arn:aws:s3:::nemar/prepublish/*`, a length, and `403`.
The `403` counts only after a length: a private place answers the same for an object that is not there.
A `200` in the first minutes is the old policy on some of S3's servers: ask in rounds of 100, as in step 2, and stop only if it does not go away within 15 minutes.
If the first command says that the policy would be over the cap, nothing was written: make room as in step 1 of [the order](#the-order-of-everything-from-section-7-on), and start again.
If the dry run still reports a change, another write overlapped: wait for it, and start this step again.

### 6. One real deposit on staging

The switch as a secret of the dev Worker, one sandbox run with the CLI of this checkout, and the switch off again **whatever happened in between**.
Paste the block whole: it is a subshell, and its exit deletes the secret, also when a command fails or the run is interrupted:

```bash
(
  set -e
  export NEMAR_CONFIG_DIR=<staging config directory>
  off() { bunx cfman wrangler --account sccn secret delete PREPUBLISH_DEPOSITS_ENABLED --env dev -c backend/wrangler-sccn.toml; }
  trap off EXIT
  trap 'exit 130' INT TERM
  printf 1 | bunx cfman wrangler --account sccn secret put PREPUBLISH_DEPOSITS_ENABLED --env dev -c backend/wrangler-sccn.toml
  bun run src/index.ts sandbox reset
  bun run src/index.ts sandbox
  printf 'The xx id it printed: '; read -r id
  bun run src/index.ts dataset download "$id" --output /path/to/scratch/staged-download
)
bunx cfman wrangler --account sccn secret list --env dev -c backend/wrangler-sccn.toml | grep PREPUBLISH_DEPOSITS_ENABLED
```

The last command must print nothing: if it prints the name, or the terminal was closed before the block ended, run the `secret delete` line by hand.

```bash
aws s3api list-objects-v2 --bucket nemar-dev --prefix prepublish/<the xx id>/ --query 'Contents[].Key'
aws s3api list-objects-v2 --bucket nemar-dev --prefix <the xx id>/ --query 'Contents[].Key'
```

Expected: the training completes and the download gets the file, the first list shows `annex-uuid` and one or more annexed keys, and the second is `null`.
The dataset stays staged after the switch is off, because its row says so; the sandbox cleanup removes it.

Section 8 has to pass as well before the switch goes on in production: a deposit that cannot be promoted cannot be published.
Then the switch is a line in `[vars]` of `backend/wrangler-sccn.toml`, in a reviewed pull request that edits `backend/test/prepublish-switch-flag.test.ts`.

### What only Amazon can show

The local tests (`test/prepublish-deposit-cli.test.ts`, `test/sts-policy-canary.test.ts`) run the real CLI, the real Worker and real git-annex against a stand-in that evaluates the minted session policy and the bucket policy as they are written.
They show that nothing asks for more than the policy grants.
They cannot show how Amazon evaluates it: that a list with no prefix does not meet a `StringLike` condition on `s3:prefix`, what a `HEAD` of a missing key answers, that `If-None-Match: *` is honored, that the static entry refuses a stranger, and that the Worker's IAM user is allowed under `prepublish/`.

## 8. The promotion on Amazon (ADR 0194, #3322)

A publication copies a staged dataset from `prepublish/<id>/` to `<id>/`, and relies on what Amazon documents about checksums, copies in parts, conditions and locks.
`scripts/promotion-canary.ts` runs the Worker's own copying over a few small objects it makes itself, on the dev bucket, and then moves a git-annex remote.
The local tests run the same script against a stand-in; only this shows Amazon's answers.

Time: about 10 minutes, and as long again with `--large-gib`.
It leaves about 14 small objects under `prepublish/<id>/` and `<id>/` of one `xx` id, **five or six of them locked for a hundred years**, as a promotion locks them.
Step 4 removes them.

### 1. Choose an id and rehearse

Take an `xx` id between `xx090001` and `xx099899` that has nothing on the dev bucket; the script refuses one that has.
Production's bucket is always refused.

```bash
bun run scripts/promotion-canary.ts --bucket nemar-dev --dataset xx099801
```

Expected: `Dry run`, and thirteen numbered checks.

### 2. Run it

With the credentials of the dev Worker's own user, as in section 4, because what that user may do is part of the question:

```bash
infisical run --env=<dev> --path=<backend folder> -- \
  bun run scripts/promotion-canary.ts --bucket nemar-dev --dataset xx099801 --large-gib 4.8 --execute
```

Unlike the session canary this one is started with every secret of that folder in its environment; it reads the two AWS variables, passes on only those, and prints none.

Expected: thirteen lines that end in `ok`, one line with the time of the large copy, and `Every check passed.`

| Check | If it does not say `ok` |
| --- | --- |
| 1 | the id is in use, or an earlier run was not cleaned up: step 4, or another id |
| 2 | the reason names the step. HTTP 403 on a copy or a lock: the Worker's user lacks a permission the plan measured on 2026-12-21; read its policy again |
| 3, 4 | Amazon does not state the SHA-256 or the MD5 the verification reads: do not turn the switch on; every such file would be refused |
| 5 | Amazon gave a plain upload no CRC64NVME: files whose key holds no digest would be refused. Report it before the switch goes on |
| 6 | the checksum of a copy in parts is not the whole file's: no file over 5 GiB could be published. Do not turn the switch on |
| 7 | published version files would lose their content type or metadata: do not turn the switch on |
| 8 | something deleted a staged file: do not turn the switch on |
| 9 | a corrupted copy is not refused: do not turn the switch on |
| 10 | the file was taken without a comparable checksum: do not turn the switch on |
| 11 | a source that changes under a copy is not noticed: do not turn the switch on |
| 12 | a copy or a delete would hit a file that somebody else has just written: do not turn the switch on |
| 13 | git-annex does not take the new place, or a stranger cannot read it there: do not turn the switch on |

The time of the large copy is a measurement, not a check.
A single request copies up to 5 GiB, and the CLI, the Worker and the network between them have to wait for it.
In production on 2026-12-23, one call copied two files of 4.45 GiB in 73 seconds.
If one of 4.8 GiB takes much longer than that, lower `singleCopyMaxBytes` in `COPY_LIMITS` (`backend/src/services/promotion-copy.ts`), so that such files are copied in parts, before the switch goes on.

### 3. One publication on staging

This needs the release that carries the promotion on the dev Worker, a CLI of the same release, and a dataset staged by section 7, step 6.
The script above covers the storage; this covers the approval, its continuation and `publish status`.
A sandbox dataset cannot be requested for publication by its depositor, so this step is only possible with a non-sandbox dataset of staging that is the owner's to publish; without one, say in ADR 0194 that it was not done.

```bash
NEMAR_CONFIG_DIR=<staging config directory> nemar admin dataset publish approve <id> --sandbox
NEMAR_CONFIG_DIR=<staging config directory> nemar dataset publish status <id>
```

Stop it once with Ctrl-C while it says `Moving to public storage`, look at the status, and approve again with `--resume`.
Expected: the status says `Moving to public storage: running`, and the second approval goes on and finishes.

### 4. Clean up

With an administrator's credentials, because the copies are locked and the Worker may not remove a lock.
List first, read the list, then delete exactly what it names; once for `prepublish/xx099801/` and once for `xx099801/`:

```bash
aws s3api list-object-versions --bucket nemar-dev --prefix xx099801/ \
  --query '{Objects: [Versions, DeleteMarkers][][].{Key: Key, VersionId: VersionId}}' --output json \
  > /path/to/scratch/promotion-canary-versions.json
cat /path/to/scratch/promotion-canary-versions.json
aws s3api delete-objects --bucket nemar-dev --bypass-governance-retention \
  --delete file:///path/to/scratch/promotion-canary-versions.json
```

Every key in the file must start with the prefix that was asked for; if one does not, stop.
These commands were not run against Amazon when this was written.

### What is not measured here

How long a dataset of thousands of files takes, and whether the web approval's job, which ends after 350 minutes, is long enough for the largest staged one.
A job that ends early loses nothing: the approval is started again and goes on.

## 9. A promotion that stopped and does not go on by itself

The approval says that "this does not pass by itself", and the dataset stays `promoting`: private, readable for those who may read it, closed for uploads, and its request cannot be denied.
Nothing is lost, because the staged copy is complete.

The same steps apply when the check before a promotion refuses a file, and the row is still `prepublish`.
Then nothing was moved, the request can be denied, and the approval at a terminal names the file (`publish status` does not).
A file of the wrong size needs none of this: its depositor runs `nemar dataset push` from a clone that has the file, which compares sizes and sends it again.
A file "that cannot be verified" has the right size, so a push finds nothing to send: check its digest as below, and store it again with a CRC64NVME checksum (step 3), even if its bytes are right.

What stopped it, and at which file:

```bash
nemar dataset publish status <id>
```

The file is named as `prepublish/<id>/objects/<key>`.
Do not put that name, or this output, into a public issue: the dataset is not published.

### A staged file whose name no request can carry, or that is no name NEMAR uses

`publish status` names the file while the dataset is `promoting`; before that, the approval at a terminal does.
Until it is settled nothing asks S3 about it: it is not copied, locked or deleted.

**It may be the only stored copy of a data file. Hide nothing before you know what it is.**
git-annex names most files by a digest, but a file added from the web by its address (`git annex addurl`), and such an address may have a `.` or `..` in place of a folder.
In a fresh clone of the dataset, with its `git-annex` branch:

```bash
KEY='<the name after prepublish/<id>/objects/, exactly as it is given>'
git annex find --include='*' --format='${file}\t${key}\n' | grep -F -- "$KEY"
git annex whereis --key="$KEY"
```

What the first command prints names each file of the dataset that has this key now.
The second prints a line for each place that has the content, now or in an older version of the dataset.
**If either names something, it is a data file**: go on with "It is a data file".
If neither does, that is not yet proof, because somebody may have uploaded it and not pushed the `git-annex` branch: ask the depositor.

#### It is a data file

The approval says so itself when the name is a git-annex key ("no request can name such a file").
Its depositor gives the file a key made from its content, in a clone that has the content (`git annex get <file>` first):

```bash
git annex migrate --backend=SHA256E <file>
git commit -m "Name <file> by its content"
nemar dataset push
```

Then, with an administrator's credentials, see that the content is stored under the new key, which `git annex find` prints for that file now, and that it has the file's size:

```bash
aws s3api head-object --bucket nemar --key "prepublish/<id>/objects/<the new key>" --query ContentLength
```

Only when that answers with the right size, and the first command above names no file any more, is the old object of no use to the current version of the dataset.
An older version of it in the git history still names the old key; ask the depositor whether that matters before you go on.
Then hide it as below.
While the dataset is `promoting` its uploads are closed, so the depositor cannot push: take it to the owner.

#### It is not a data file

When both commands name nothing and the depositor does not know it, or when it is not under `objects/` at all, find out what wrote it, so that it does not come again.
Then hide it.

#### Hiding it

**Never put such a name into a command that takes `--key`, or into an address**: many programs resolve the dots, and the command then reaches another file.
`delete-objects` takes names in the request's body, where they stay as they are written.
Write the file by copying the name from the listing, check it, and only then send it.
Without a version id this only adds a delete marker, and the content stays as an old version for 30 days:

```bash
aws s3api list-objects-v2 --bucket nemar --prefix "prepublish/<id>/" --query 'Contents[].Key' --output json > /path/to/scratch/staged-names.json
jq '{Objects: [{Key: "<the whole name, exactly as listed>"}]}' -n > /path/to/scratch/one-name.json
jq --slurpfile names /path/to/scratch/staged-names.json '.Objects[].Key as $k | $names[0] | index($k) != null' /path/to/scratch/one-name.json
aws s3api delete-objects --bucket nemar --delete file:///path/to/scratch/one-name.json
```

Expected: `true`, then an answer that names exactly this key under `Deleted` and has no `Errors`.
Then approve again (with `--resume` when the dataset is `promoting`).
The early end of section 14 removes the hidden version with the others.

### The copy's checksum is not the one in the file's key

The staged object is not the file its name says it is, or, much less likely, Amazon's copy went wrong.
Tell the two apart first, with an administrator's credentials for the bucket (never the depositor's: uploads are closed, and a session could not be issued):

```bash
KEY='<the key after prepublish/<id>/objects/>'
aws s3api get-object --bucket nemar --key "prepublish/<id>/objects/$KEY" /path/to/scratch/staged-file
shasum -a 256 /path/to/scratch/staged-file
```

For a key that starts with `MD5E`, use `md5 -q` instead (`md5sum` on Linux).
If the digest is the one in the key (the hexadecimal word after `--`), the staged object is right: approve again with `--resume`.

If it is another one, the staged object has to be replaced by the right file:

1. Get the file from the depositor, or from a clone that has it (`git annex find --in here`, then `git annex contentlocation "$KEY"`).
2. Check it before it goes anywhere.
   Its digest is the one in the key, and its size in bytes is the number after `-s`:

   ```bash
   shasum -a 256 /path/to/right-file
   wc -c < /path/to/right-file
   ```

3. Put it over the staged object. Staged objects are never locked, and the bucket keeps the old version:

   ```bash
   aws s3api put-object --bucket nemar --key "prepublish/<id>/objects/$KEY" \
     --body /path/to/right-file --checksum-algorithm CRC64NVME
   ```

   A file over 5 GiB takes `aws s3 cp /path/to/right-file "s3://nemar/prepublish/<id>/objects/$KEY" --checksum-algorithm CRC64NVME`.
4. Verify what is stored now: the length is the file's, and `ChecksumType` is `FULL_OBJECT`:

   ```bash
   aws s3api head-object --bucket nemar --key "prepublish/<id>/objects/$KEY" --checksum-mode ENABLED
   ```

5. Go on: `nemar admin dataset publish approve <id> --resume`.
   The promotion copies that file again and compares it with its key.

When nobody has the right file, stop here and bring it to the owner.
This phase has no way back from `promoting`: some of the dataset is already readable at `<id>/`.

### The git-annex branch, the policy, or a file that arrived meanwhile

These are checked before a promotion begins, so they stop one only when they changed after that.

- "the git-annex branch ...": correct `remote.log` on origin's `git-annex` branch, so that it names one `nemar-s3` with the uuid that `prepublish/<id>/objects/annex-uuid` holds.
- "bucket policy": free space in it first (ADR 0145).
- A file that is not as long as its key says, or that has no checksum: replace it as above.
- Something a publication does not know how to move: find out what wrote it under `prepublish/<id>/`, and delete it there if it is not the dataset's.

Then approve again with `--resume`.

## 10. Staged files that need a decision after a publication

The mail "staged files of ... need a decision after its publication" is sent once for the same files.
It is about files in one of three cases, the first two outside `objects/`:

- **The public file has other content.** The staged one was written after the promotion had begun, and usually the publication has made the public one anew.
- **The public file is missing.** The staged one is dated before the promotion.
  Either the public one was deleted on purpose since, or the staged one landed after the promotion had listed the files: Amazon dates an object uploaded in parts from the start of its upload.
- **No request can name the file, or NEMAR stores no file under such a name.**
  It may be a data file: do as section 9 says, and do not use the commands below for it.

Nothing was changed.
The staged copy of the dataset is not deleted until each such file is settled; `dataset_promotions.late_kept` holds the list.
All commands need an administrator's credentials.

### The public file has other content

```bash
aws s3 cp "s3://nemar/prepublish/<id>/<file>" /path/to/scratch/staged
aws s3 cp "s3://nemar/<id>/<file>" /path/to/scratch/public
diff /path/to/scratch/staged /path/to/scratch/public
```

If the public one is right (the usual case), delete the staged one.
If the staged one is right, copy it over the public one.

### The public file is missing

See whether there was a public one:

```bash
aws s3api list-object-versions --bucket nemar --prefix "<id>/<file>" \
  --query '{Versions: Versions[].[Key,LastModified], Deleted: DeleteMarkers[].[Key,LastModified]}'
```

A delete marker for exactly this file means that it was there and was deleted: delete the staged one too, unless the deletion was a mistake.
Nothing for exactly this file means that it never arrived: copy the staged one to the public place.

### The two commands

Delete the staged one. Without a version id this only adds a delete marker, and the version stays:

```bash
aws s3api delete-object --bucket nemar --key "prepublish/<id>/<file>"
```

Copy the staged one to the public place:

```bash
aws s3 cp "s3://nemar/prepublish/<id>/<file>" "s3://nemar/<id>/<file>" --copy-props metadata-directive
```

Either way the next daily look finds nothing to report and finishes.
The commands of sections 9 and 10 were not run against Amazon when this was written.

## 11. The lifecycle rule on `prepublish/` (ADR 0194, #3323)

Everything the Worker deletes under `prepublish/` leaves its version behind.
This rule removes a version 30 days after it stopped being the current one, and then the delete marker that is left alone.
It is about that prefix only, and it never touches a current object.
**No rule of this bucket may carry an `Expiration` with days or a date**, which would delete current objects.

`put-bucket-lifecycle-configuration` replaces the whole configuration.
So the rule is merged into the live one, and what is written back is the live one plus this rule and nothing else.
With an administrator's credentials, from the root of a checkout, first with `BUCKET=nemar-dev`, then with `BUCKET=nemar`:

```bash
BUCKET=nemar-dev
cd /path/to/scratch
aws s3api get-bucket-lifecycle-configuration --bucket "$BUCKET" > lifecycle-live.json
jq --slurpfile new <checkout>/scripts/s3-lifecycle-prepublish.json \
  '{Rules: ([.Rules[] | select(.ID != $new[0].Rules[0].ID)] + $new[0].Rules)}' \
  lifecycle-live.json > lifecycle-merged.json
diff <(jq -S .Rules lifecycle-live.json) <(jq -S .Rules lifecycle-merged.json)
jq '[.Rules[].Expiration // {} | select(has("Days") or has("Date"))] | length' lifecycle-merged.json
```

Expected: the difference is the one rule `expire-noncurrent-prepublish-versions` and nothing removed, then `0`.
If the first command fails with the code `NoSuchLifecycleConfiguration`, the bucket has no rule at all: write `{"Rules": []}` into `lifecycle-live.json` and go on.
**If it fails with anything else, stop**: an error is not an empty configuration.
If the difference removes or changes any other rule, or the count is not `0`, stop.

```bash
aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" \
  --transition-default-minimum-object-size "$(jq -r '.TransitionDefaultMinimumObjectSize // "all_storage_classes_128K"' lifecycle-live.json)" \
  --lifecycle-configuration file://lifecycle-merged.json
aws s3api get-bucket-lifecycle-configuration --bucket "$BUCKET" > lifecycle-after.json
diff <(jq -S '.Rules | sort_by(.ID)' lifecycle-merged.json) <(jq -S '.Rules | sort_by(.ID)' lifecycle-after.json) && echo same
```

Expected: `same`.
If it is not, write the live configuration back from `lifecycle-live.json` (its `Rules` only, as above; `delete-bucket-lifecycle` when there was none) and report it.
Keep `lifecycle-live.json`.

## 12. Before `PREPUBLISH_CLEANUP_ENABLED` is turned on

**On since release 0.10.82** (owner, 2026-12-25).
Step 2 was replaced by a real run and undo on `nm000678` (ADR 0194, amendment); the first dataset is due on 2027-01-07, and step 4 is still to be done after that run.
With the switch on, no `cleanup_counted` is written; `source_deleted_at` is written once nothing is left, and files that stay are in `cleanup_kept`.

The daily job `staged-copy-cleanup` takes up each dataset 14 days after its promotion.
With the switch off it makes every check and deletes nothing.

1. Section 11 is done in production.
   Without the rule the job deletes just the same, and the versions stay for good and are paid for.
2. Read what it would delete, some days after the first promoted dataset is 14 days old:

   ```bash
   cd backend
   bunx cfman wrangler --account sccn d1 execute nemar-db --remote -c wrangler-sccn.toml --command \
     "SELECT dataset_id, finished_at, json_extract(cleanup_counted, '$.files') AS files, json_extract(cleanup_counted, '$.bytes') AS bytes, json_extract(cleanup_counted, '$.kept.count') AS kept FROM dataset_promotions WHERE cleanup_counted IS NOT NULL"
   ```

   Expected: for each dataset the number of its staged files, and `kept` 0.
   Compare the number of one dataset with S3:

   ```bash
   aws s3api list-objects-v2 --bucket nemar --prefix "prepublish/<id>/" --query 'length(Contents)'
   ```

   Where `kept` is not 0, `cleanup_counted` names the files; settle them by section 13 first.
   A dataset that is due and has no `cleanup_counted` was not gone through yet, or could not be: see the Worker's log for `[staged-cleanup]`.
3. The switch is a line in `[vars]` of `backend/wrangler-sccn.toml`, in a reviewed pull request that edits `backend/test/prepublish-switch-flag.test.ts`.
4. The day after the first run with the switch on, take one dataset with a `source_deleted_at`, get one of its files from a fresh clone, and see that nothing is current under its staged root:

   ```bash
   nemar dataset clone <id> --output /path/to/scratch/fresh && cd /path/to/scratch/fresh && git annex get <one file>
   aws s3api list-objects-v2 --bucket nemar --prefix "prepublish/<id>/" --query 'Contents'
   ```

   Expected: the file, and `null`.
   If the file does not come, turn the switch off and undo the delete: within 30 days the versions are all there, and removing a delete marker brings a file back.

A run makes about 1,000 requests to S3, so it goes through some hundred data files a day, and more of the others.
A dataset with many thousand files takes weeks; that costs its storage and nothing else.

## 13. Staged files that are kept after the grace period

The mail "staged files of ... are kept after its grace period" is sent once for the same files; `dataset_promotions.cleanup_kept` holds the list.
They were not deleted, and the rest of the staged copy was.
All commands need an administrator's credentials.
What to do depends on what the mail says of the public file:

- **It is missing**, or **it has other content**.
  For a file outside `objects/`, decide as in section 10, with the same commands.
  For a file under `objects/` something is wrong with published data: a public data file is locked and never changes.
  Look at its history first, and bring it to the owner before anything is deleted:

  ```bash
  aws s3api list-object-versions --bucket nemar --prefix "<id>/objects/<key>" \
    --query '{Versions: Versions[].[VersionId,LastModified,Size,ETag], Deleted: DeleteMarkers[].[VersionId,LastModified]}'
  ```

- **It does not carry the archival lock.**
  The publication did not reach its lock step, or lost it: see `nemar dataset publish status <id>` and approve again with `--resume`, or lock the dataset with `nemar admin dataset s3 lock <id>`.
- **Nothing Amazon states shows that it is the right one.**
  Compare the two yourself, by the digest in the key (section 9) or with `cmp`.
  When they are the same, delete the staged one by the command of section 10.

- **No request can name the file, or NEMAR stores no file under such a name.**
  Nothing was asked about it or done to it, and under `objects/` it may be a data file: do as section 9 says.
  Under `archives/` it is anything but a dataset's zip of a version.

The next daily run looks again and goes on by itself.

## 14. Ending the grace period of one dataset early

Only for a scrub, or when a staged copy must not exist for another reason.
It cannot be undone: every version and every delete marker under `prepublish/<id>/` goes, by version id.
A clone that has not yet fetched the new place loses its source for the data files until its next `nemar dataset get`.
Not before two hours after the publication, because the look for late files has to be done first.

The role `nemar-ops-cleanup` needs, on `arn:aws:s3:::nemar/prepublish/*`: `s3:GetObject`, `s3:DeleteObjectVersion`;
on `arn:aws:s3:::nemar/*`: `s3:GetObject`, `s3:GetObjectRetention`;
on the bucket: `s3:ListBucket`, `s3:ListBucketVersions`.
It must **not** have `s3:BypassGovernanceRetention`.
Without `s3:GetObjectRetention` S3 leaves the lock out of its answer, and the script refuses every data file as `unlocked`.
Check it before the first use:

```bash
aws iam simulate-principal-policy --policy-source-arn <the role's ARN> \
  --action-names s3:GetObject s3:DeleteObjectVersion s3:BypassGovernanceRetention \
  --resource-arns 'arn:aws:s3:::nemar/prepublish/nm099999/objects/x' \
  --query 'EvaluationResults[].[EvalActionName,EvalDecision]' --output text
```

Expected: `allowed`, `allowed`, and not `allowed` for the last.

From the root of a checkout, with that role as the `aws` command's own credentials and `gh` signed in:

```bash
bun run scripts/prepublish-purge.ts <id>
bun run scripts/prepublish-purge.ts <id> --execute
```

The first only reads; it checks every file.
The second checks every file again before it deletes anything, and then once more in groups of 50, each group right before its own versions are deleted.
What remains is the time one group takes, some seconds: a public file that is deleted in just that time still loses its staged copy, and here for good.
The dataset's row and its git-annex branch are read before the first delete and not again.
So do it when nobody works on the published dataset.
Expected: that the dataset is published and its clones are sent to `<id>/`, the number of staged files, each with a public one that answers for it, and the versions and bytes that would go.
The second ends with `Done: nothing is left under prepublish/<id>/, no version and no delete marker.`
Only that line means that it is done.

| What it says | What to do |
| --- | --- |
| `Refused`, with the row's place | the dataset is not published: `prepublish/<id>/` is the dataset itself. Do nothing |
| `Refused`, late files | wait for the next daily look, or settle what it kept (section 10) |
| `Refused`, the git-annex branch | an old clone wrote the staged place back; with `--execute` it is corrected, and the run after that goes on |
| `Refused`, staged files without a public one | it names them, and deleted nothing: section 13. One it calls `unaddressable` or `unexpected` goes with the others once section 9 is done with it and it is hidden |
| `Not deleted: ...:access-denied` | the role lacks `s3:DeleteObjectVersion`, or something under `prepublish/` is locked, which nothing should be: bring it to the owner |
| `STOPPED PARTWAY` | a public file went or changed while it ran, and it is named; what was deleted before that had public files that answered for it. Settle it by section 13 and start again |
| `NOT DONE` | something is left, or arrived meanwhile: start it again |

A multipart upload that was begun and never finished is not in a version listing.
Nobody can read it, and the bucket's own rule ends it after 7 days; for a scrub, list them too and expect `null`:

```bash
aws s3api list-multipart-uploads --bucket nemar --prefix "prepublish/<id>/" --query 'Uploads'
```

The daily job records the end of this dataset by itself, 14 days after its publication.
`--dev` does the same on `nemar-dev` with the dev database; rehearse it there first.
No command of sections 11 to 14 was run against Amazon when this was written.

## 15. Before the first private dataset is moved (ADR 0194, #3323)

This section is about production; a sandbox dataset on staging needs only step 1 of section 7 there.
Steps 1 to 8 of [the order](#the-order-of-everything-from-section-7-on) are done: the dataset workflows ask for the location, the static entry is in production's policy, the promotion was seen on Amazon with the dev bucket, and the lifecycle rule is in production.
A dataset that is moved can be published only through a promotion, so do not begin before promotion is released.

Datasets that stay where they are, such as a very large deposit, are named in the database and not in a file, because this repository is public:

```bash
cd backend
bunx cfman wrangler --account sccn d1 execute nemar-db --remote -c wrangler-sccn.toml --command \
  "INSERT INTO storage_exceptions (dataset_id, reason) VALUES ('<id>', '<why>')"
```

What there is, and what could go:

```bash
nemar admin storage migrate --list
nemar admin storage policy rewrite --dry-run
```

The list says of each private dataset how large it is, whether its policy entry is its own or inside a wildcard, whether it has an open publication request, and why it cannot move if it cannot.
**Take those with an entry of their own first**: each frees 32 bytes of the policy.
One inside a wildcard frees nothing until its whole decade has moved.
The second command prints the size of the policy, to compare with afterward.

## 16. Moving one private dataset

First one small dataset on staging, with a staging configuration directory, to the end; then one small dataset in production, to the end and with the checks below; only then others.

```bash
nemar admin storage migrate <id>
nemar admin storage migrate <id> --apply --confirm <id>
```

The first only looks, and checks every file.
The second does the next step, and the same command is run again after each wait.
Before the first `--apply`, tell the depositor to update to `nemar-cli` 0.10.80: an older one cannot upload to the dataset afterward, and may not accept the new place of its files.
A dataset without an open publication request needs `--publication-intended "<how its depositor said so>"` the first time.

The second step copies the files.
They are copied in parts by calls of the Worker's own (ADR 0195), up to 32 at a time, and the command waits and says how far they are.
One call alone copies about 470 MB a second, so 50 TB took 30 hours before that; with the lanes one and a half to two hours are expected (about 504 lanes, 32 at a time), and a single file of 711 GB takes about 30 minutes by itself.
Neither has been measured on Cloudflare (ADR 0195 has what was measured on Amazon).
Closing the terminal does not stop the copying, but the dataset's row changes only when the command is run again: run it again to see how far it is, and to end the step.

| When | What it must answer | What is true then |
| --- | --- | --- |
| at once | that it takes no uploads now, and when to come back | `migrating`; nothing is copied yet |
| 2 h 10 min later | that it is stored under `prepublish/` now, and when to come back | `prepublish`; uploads work again; the old files are all there, private by their entry |
| 2 h 10 min later | that its public place is empty, and when to come back | the old files are deleted (their versions stay); the entry is still there |
| 7 h after the second | `Done`, and the policy's size with the entry and without | the entry is gone |

Then, with an administrator's credentials:

```bash
aws s3api list-objects-v2 --bucket nemar --prefix "<id>/" --query 'Contents'
aws s3api get-bucket-policy --bucket nemar --query Policy --output text | grep -c '/<id>/\*'
nemar dataset clone <id> --output /path/to/scratch/fresh && cd /path/to/scratch/fresh && nemar dataset get
```

Expected: `null`, `0`, and the files.
Then see that an old version is nobody's to read, which only Amazon can show:

```bash
aws s3api list-object-versions --bucket nemar --prefix "<id>/objects/" --max-items 1 --query 'Versions[0].[Key,VersionId]' --output text
curl -sS -o /dev/null -w '%{http_code}\n' "https://nemar.s3.us-east-2.amazonaws.com/<that key>?versionId=<that version>"
```

Expected: `403`.
**If it answers 200, move no other dataset**, and put the entry back with `nemar admin storage migrate <id> --rollback --apply --confirm <id>`.

When it says something else:

| What it says | What to do |
| --- | --- |
| a refusal before anything began | it names the reason, and the file if there is one. A file of the wrong size: its depositor runs `nemar dataset push`. A name no request can carry, or no checksum: section 9, with `<id>/` in place of `prepublish/<id>/`. A folder it does not know: find out what wrote it, and move or delete it by hand |
| `the bucket policy does not keep its public place private` | the dataset can be read by anyone now. That comes first: see the end of this section |
| `run the same command again` | do that; it goes on where it stopped |
| `this does not pass by itself`, with files | they are at the old place and the new one does not answer for them. `missing`: the new place has none; copy it there, or delete the old one if it was deleted on purpose. `differs`: compare the two as in section 10, and delete or copy. `locked`: only published data is locked, so bring it to the owner. `unaddressable` or `unexpected`: section 9. Nothing else goes on until each is settled |
| `another call is working on it` | wait; a call that was cut off is forgotten after 2 minutes while the files are copied to `prepublish/`, and after 15 in any other step |
| `another call took the move of ... over` | nothing was lost; run the same command again |
| `PRIVATE DATASETS WITHOUT THEIR ENTRY`, with ids | two writes of the policy met, and those datasets can be read by anyone now. Act at once: see "A private dataset without its entry" below. When it says that the entries were put back, there is nothing to do |
| `its row says that it is public` | nothing in NEMAR does that while a dataset moves. Find out who changed the row, and put it right by hand first |
| after `Done`: `Something was stored at its public place` | the file may be open to anyone. Run the command with `--apply` at once: it puts the entry back first, and its move goes on |
| the mail "a write of the bucket policy could not be verified" | run `nemar admin storage migrate --remaining`, which says `NO POLICY ENTRY` for a private dataset that should have its own and has none; then see "A private dataset without its entry" below |
| after `Done`: `its git-annex branch names the old place again` | a clone from before the move had pushed. The same command with `--apply` records the new place; whoever pushed updates the CLI and runs `nemar dataset get` in that clone once |
| `Everything is done but the policy entry` | nothing. See the next section |

Deleting one old file by hand, once it is settled: `aws s3api delete-object --bucket nemar --key "<id>/<file>"`, without a version id.

**The way back**: the same command with `--rollback`.
Before the row said `prepublish` it is done at once, or within about two minutes when files are being copied: those calls have to end first, and the command waits for them.
After that it closes the dataset, waits two hours, and copies the files back; the copy under `prepublish/` stays.
A file that arrived at `<id>/` after it had been copied from there, and is not what `prepublish/` has, is named as `differs` and not replaced.
Compare the two: delete the one at `<id>/` if the other is right, or copy it over the other if it is; then run the same command again.
**Do not delete the copy under `prepublish/` at once**: a job that began before the way back may still write there for some hours.
Run the same command once more, seven hours after it said `Taken back`.
It then compares every file of that copy with the public place, and changes nothing but the git-annex branch, when a clone made during the move had put it back to `prepublish/`.
Delete the copy only when it says that a person may; a file it names is copied to `<id>/` first, or settled.
It needs room in the policy for the entry, and says so if there is none.

The mail "the old storage of ... was open for a time" means that something was stored at `<id>/` after the entry had gone, or that the entry was lost.
The place is private again; find out what wrote there, and run the command above to go on.
A daily look finds such a file, whatever the number of moved datasets.
When the job `moved-datasets-look` is reported as failed, read its log for `[storage-migration]`.
`BranchesNotRead` means that a dataset's git-annex branch could not be read: no file is open, and the repository has to be looked at.
With any other word it may not have seen an open file: do not leave it for a second day.
**The mail "files of the unpublished dataset ... may be readable by anyone" means that the entry could not be written**: act on it at once.

**A private dataset without its entry**, which the first command finds: nothing in NEMAR writes the entry of an old dataset by itself.
Add it with an administrator's credentials, and keep `policy-before.json`:

```bash
aws s3api get-bucket-policy --bucket nemar --query Policy --output text > /path/to/scratch/policy-before.json
jq -c '(.Statement[] | select(.Sid == "PublicReadExceptPrivate") | .NotResource) += ["arn:aws:s3:::nemar/<id>/*"]' \
  /path/to/scratch/policy-before.json > /path/to/scratch/policy-after.json
wc -c < /path/to/scratch/policy-after.json
aws s3api put-bucket-policy --bucket nemar --policy file:///path/to/scratch/policy-after.json
aws s3api get-bucket-policy --bucket nemar --query Policy --output text | grep -c '/<id>/\*'
```

Expected: a number not above `20480`, then `1`.
Amazon refuses a larger policy and keeps the old one.
Then the dataset is still open: make room first, or, when it holds no file yet, see that nobody uploads to it.
Then find out since when the dataset was open, and tell the owner.

## 17. Whole decades

A dataset inside a wildcard such as `nm00054?` is moved like any other, and stops at `Everything is done but the policy entry`.
It can stay like that, and can be published like that.
When all ten have come that far:

```bash
nemar admin storage migrate <one of them> --drop-entries
nemar admin storage migrate <one of them> --drop-entries --apply --confirm <the same>
```

The first names the ten and the size of the policy before and after.
Out of a wildcard for a hundred (`nm0005??`) the first decade makes the policy larger, because the other nine are spelled out; each decade after that makes it smaller.

`nemar admin storage migrate --remaining` lists everything that is not wholly under `prepublish/`, which 0.11.0 needs to be empty but for the exceptions.
No command of sections 15 to 17 was run against Amazon when this was written.
