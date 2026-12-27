# ADR 0182: Dataset repositories run no Actions jobs; the App webhook dispatches every check

**Status:** accepted
**Date:** 2026-12-12
**Accepted:** 2026-12-14
**Owner:** Seyed Yahya Shirazi

## Context

GitHub Actions minutes bill to private dataset repositories.
A billing block stopped the shim jobs before they could dispatch, leaving publication requests blocked.
The public `nemarDatasets/.github` repository can run the central workflows without that charge.

## Decision

The NEMAR App webhook sends the checks below to `nemarDatasets/.github` as `repository_dispatch` events.
It verifies the delivery and applies the Worker ownership fences first.
The owner's `CENTRAL_CHECK_DISPATCH` switch shipped as `"0"` in production, was turned on (`"1"`) by the owner on 2026-12-26, and enables central dispatch only for the exact string `"1"`.
Every production-owned repository is under the central policy: `nm`, `on`, and the production sandbox band `xx000001`-`xx089999`, which production allocates and serves like `nm`.
For all of them the webhook dispatches the checks and reconciliation disables Actions.
Only dev-owned repositories (the dev sandbox band `xx090001`-`xx099999` and the declared dev-owned fixtures), whose deliveries production never answers, and the shared `nm099999` fixture keep their shims.

| Event | Dispatch | Payload fields |
| --- | --- | --- |
| Non-deleted push to `main` | `run-bids-validation` | `dataset_id`, `ref` = `main`, `head_sha` = pushed SHA, `pr_number` = empty string, `validator_version` = the repo pin |
| PR opened, synchronized or reopened into `main` | `run-bids-validation`, `run-version-check` | `dataset_id`, `ref` = PR head branch, `head_sha` = PR head SHA, `pr_number` = decimal string. BIDS also carries `validator_version`. |
| PR closed by merging into `main` | `run-pr-merge` | `dataset_id`, `pr_number` = decimal string |

PR dispatch failures return 502 after review so the App delivery can be redelivered.
Push failures are logged and reported in the 200 response because replay would repeat other push work.
An unmerged close sends nothing.
The staging cleanup job ends with the shims because there are no writers to the old per-PR staging prefixes.

Publication reads the validator's `Run BIDS Validation` check run on the current `main` head, which replaces the shim's dispatch result.
It accepts only the NEMAR App's check runs and selects the newest:
a run that has not started (a queued re-validation) is newer than any started one, and equal starts go to the higher check run id.
Only a completed run with conclusion `success` releases a publication request or passes the approval's CI step;
absent, queued, in progress, cancelled, timed out, neutral, skipped and stale all keep it blocked, as the blocked-request sweep's table does.
The blocked-request sweep redispatches validation at the same head when the newest check is absent, cancelled, timed out or stale, or has not completed six hours after it started.
Six hours is GitHub's cap on a hosted job and three times the workflow's 120-minute timeout, so no live run holds such a check; when GitHub gives no `started_at`, the age counts from the sweep's first sighting of that check.
It does not cancel the old run: the workflow's concurrency group per dataset and commit starts a redispatched run only after a live one ends, each run completes only the check run it created, and readers take the newest, so a run that finishes late never replaces a newer verdict.
It records each attempt, and redispatches at most once an hour per publication request, at most ten times per sweep, and at most three times per `main` commit whatever the reason.
After the third it stops for that commit, writes one `bids_redispatch_capped` audit row and mails the admins once; `nemar admin fleet revalidate <id>` dispatches a new run by hand, and a new push to `main` starts a new count.
A central run that ends without the validator's verdict (a step before the report failed, the validator wrote no report with a list of issues, or the run was cancelled or timed out) posts its check as `cancelled`, titled `BIDS validation could not complete`; only the validator's own errors post `failure`.
A new publication request is blocked as `bids_validation_pending` when it reads a `cancelled` check.
A request already blocked as `bids_validation_failed` keeps that reason until a run completes, even when the sweep redispatches validation for the `cancelled` check.
The sweep runs with the daily cleanup (production `0 3 * * *`).
OpenNeuro mirrors continue to skip the publication BIDS gate under [An OpenNeuro mirror skips NEMAR's BIDS validation](0179-an-openneuro-mirror-skips-nemars-bids-validation.md).

`nm000103`, `nm000105`, `nm000106` and `nm000107` receive the same dispatches and publication reads as other production dataset repositories.
Those four keep running the dispatch shim until the switch is on, and the NEMAR App posts `Run BIDS Validation` there.
With the switch on, reconciliation disables Actions in all four repositories.
The published ruleset requirements and the four repositories' classic protection are unchanged by this decision.
Reconciliation stops installing shims and disables Actions on repositories under the central policy.

## Amendment 2026-12-14 (#3139): stuck checks on pull-request heads

The same redispatch rules cover the two checks on every open pull request into `main`.
A production-only daily job (`pr-check-sweep`) runs only while `CENTRAL_CHECK_DISPATCH` is `"1"`: it lists the open pull requests with the review queue's search and reads both checks at each head whose checks are not both green, at most 40 heads a run.
For `Run BIDS Validation` and `version-check` alike, it redispatches that check's event for the head, with the pull request's head branch and number, when the newest NEMAR App check is absent, cancelled, timed out or stale, or has not completed six hours after it started (or after its first sighting when GitHub gives no start).
It redispatches at most once an hour and three times per check and head commit, and at most ten times a run; a failed dispatch counts as an attempt.
The attempts are rows of `pr_check_redispatches`, one per dataset, head and check, claimed before each dispatch and deleted 30 days after the job last looked at them.
After the third attempt it stops for that check and commit, writes one `pr_check_redispatch_capped` audit row and mails the admins once.
A new push to the pull request starts a new count; closing and reopening it dispatches both checks once more through the webhook, but the sweep does not retry that commit again.
Publication's readers and the published ruleset are unchanged.

## Amendment 2026-12-14 (#3105): the four early repositories are held to the same checks

`LEGACY_INLINE_BIDS_REPOS` is removed: `nm000103`, `nm000105`, `nm000106` and `nm000107` are held to the App-pinned `Run BIDS Validation` and `version-check` like every other dataset repository, in the published ruleset, the review queue, the re-pull readers and the pull-request check job.
No code reads `bids-validation` as a check name any more; this replaces the sentences on the four repositories in ADR 0093 (the queue's BIDS column) and ADR 0111 (Phase 7's reader).
Their classic branch protection, which requires `bids-validation` that nothing posts, is removed by the owner after the release, one repository at a time: revalidate `main`, apply the published ruleset with `nemar admin fleet enforce <id> --apply --force` once `Run BIDS Validation` is green, confirm the ruleset is active, and only then delete the classic protection, so `main` is never unprotected.
A repository whose check stays red keeps its classic protection until the owner decides.

## Amendment 2026-12-16 (#3228): dataset commit messages

Commits to dataset repositories written by the central workflows and the Worker never carry a CI skip marker.
Writers compare content before committing, and the enrichment webhook listens only for changes to its inputs, the root README and `dataset_description.json`.
Central and Worker enrichment write `.nemar/metadata.json` and any needed `.bidsignore` entries or generated `participants.tsv`, so the Worker's push webhook cannot dispatch central enrichment again for those changes.
BIDS and version checks report on the new commit through the Checks API, and release creation requires a merged pull request or an explicit publication path.

Where the legacy per-repository `.github/workflows/llm-enrichment.yml` is still installed, a central enrichment push that changes `.nemar/metadata.json` can trigger it.
On `release/*` it forces another model run and can leave a commit with a CI skip marker on the pull request head.
The Worker's input filter also excludes that metadata-only push from central dispatch.
Removing the legacy workflow with `scripts/strip-per-repo-workflow.ts` is the remaining fleet step for the owner.

## Rollout and rollback

1. Merge the Worker and central workflow changes, then ship the release with the switch off.
2. The lead runs the read below and reports to the owner every row whose check is not a completed success, grouped by state, and every unreadable row.
3. The owner sets the production switch in a reviewed PR that changes its flag test.
4. Immediately after the switch reaches production, the owner sweeps old shims using `scripts/strip-per-repo-workflow.ts`, leaving the dev-owned repositories and shared fixture in place.
   Between the switch and the sweep, an eligible event in a repository with its shims and Actions still enabled dispatches twice, once from the shim and once from the webhook.

Once shims are removed or Actions are disabled, switching off central dispatch alone cannot restore validation.
Rollback is three steps, in this order:

1. The owner sets the switch back to `"0"` in a reviewed PR and the release deploys it, so reconciliation stops disabling Actions.
2. An owner of the `nemarDatasets` organization re-enables Actions on every dataset repository:

   ```bash
   gh repo list nemarDatasets --limit 10000 --json name --jq '.[].name' \
     | grep -E '^(nm|on|xx)[0-9]{6}$' \
     | while IFS= read -r repo; do
         gh api --method PUT "repos/nemarDatasets/$repo/actions/permissions" -F enabled=true \
           || printf 'failed %s\n' "$repo" >&2
       done
   ```

   `-F` sends `enabled` as a JSON boolean; a repository that prints `failed` is retried by hand.
   Repositories that never had Actions disabled (the dev-owned ones) are unchanged by the call.
3. `ci/sync` redeploys the shims on each repository whose shims the sweep removed.

## Lead's read before enabling the switch

Run this read-only query against the production catalog with approved admin access.
Export the result rows as a JSON array.
It includes open requests and active depositor datasets even when they have no open request.
The reserved `nm` fixture band is excluded from the second set.

```sql
WITH open_requests AS (
  SELECT id, dataset_id, status
  FROM publication_requests
  WHERE status IN ('requested', 'blocked', 'approving')
)
SELECT d.dataset_id, d.github_repo, r.id AS request_id, r.status AS request_status
FROM datasets d
LEFT JOIN open_requests r ON r.dataset_id = d.dataset_id
WHERE d.github_repo LIKE 'nemarDatasets/%'
  AND (r.id IS NOT NULL OR (d.status = 'active' AND d.dataset_id LIKE 'nm%'
                          AND d.dataset_id < 'nm099900'))
  AND NOT (d.dataset_id LIKE 'on%' AND d.source IS 'openneuro')
ORDER BY d.dataset_id, r.id;
```

From the exported array, use an authenticated GitHub account that can read the private dataset repositories.
The following read prints one line for every row whose newest NEMAR App `Run BIDS Validation` check at `main` is not a completed success: the row, its `state` and its `check_url`.
The state is `absent` when the App posted no such check (the URL is then null), the check's status before completion (`queued`, `in_progress`, or another status GitHub reports before completion, such as `waiting`, `requested` or `pending`), and otherwise its conclusion (`failure`, `cancelled`, `timed_out`, `neutral`, `skipped`, `stale` or `action_required`).
A GitHub read error prints `unreadable` to stderr and leaves that row unclassified.

```bash
jq -c '.[]' candidates.json | while IFS= read -r row; do
  repo=$(jq -r '.github_repo' <<<"$row")
  if ! runs=$(gh api --paginate --slurp \
    "repos/$repo/commits/main/check-runs?check_name=Run%20BIDS%20Validation"); then
    printf 'unreadable %s\n' "$repo" >&2
    continue
  fi
  jq -c --argjson row "$row" '
    [.[].check_runs[]
     | select(.app.id == 3679074 and .name == "Run BIDS Validation")]
    | sort_by([(.started_at // "9999"), .id])
    | last
    | if . == null then $row + {state: "absent", check_url: null}
      elif .status != "completed" then $row + {state: .status, check_url: .html_url}
      elif .conclusion == "success" then empty
      else $row + {state: (.conclusion // "unknown"), check_url: .html_url}
      end
  ' <<<"$runs"
done
```

## Alternatives considered

Continuing to dispatch from each dataset repository would keep the private-repository billing dependency.
The central jobs already validate the dispatch payload and post checks with the NEMAR App's identity.

## Receipts

- [Dataset automation runs from central shared workflows, not per-repo copies](0020-dataset-automation-runs-from-central-shared-workflows.md)
- [GitHub issue #3073](https://github.com/nemarOrg/nemar-cli/issues/3073)
