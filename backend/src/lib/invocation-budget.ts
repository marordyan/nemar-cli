/**
 * The allowances of ONE Worker invocation, declared once (#2591). A comment elsewhere that budgets against
 * an allowance names one of the two constants below and agrees with it; `invocation-budget.test.ts` scans
 * `backend/src` for a sentence that pairs the two numbers the wrong way round.
 *
 * What Cloudflare's pages say, read 2026-12-03:
 *  - Workers limits (https://developers.cloudflare.com/workers/platform/limits/): "Subrequests per
 *    invocation" is 50 on Workers Free and "10,000 (up to 10M)" on Workers Paid, and "You can change the
 *    subrequest limit per Worker using the `limits` configuration in your Wrangler configuration file". A
 *    subrequest is "any request a Worker makes using the Fetch API or to Cloudflare services like R2, KV, or
 *    D1", so A D1 QUERY IS ALSO A SUBREQUEST and counts against both allowances.
 *  - D1 limits (https://developers.cloudflare.com/d1/platform/limits/): "Queries per Worker invocation" is
 *    "1000 (Workers Paid) / 50 (Free)", and "a `db.batch()` call counts as a single query against it, not one
 *    query per statement". That page does not itself say whether a batch is one subrequest or several: not
 *    stated by Cloudflare.
 *  - Where the old figure came from: the Workers page also has a row "Subrequests to internal services",
 *    1,000 on Free and "Matches configured limit (default 10,000)" on Paid. A comment that took 1,000 for
 *    this Worker's subrequest allowance read the Free column or the D1 query row; on Paid both subrequest
 *    rows are 10,000, and 1,000 is the D1 query allowance only.
 *
 * Both constants hold for Workers Paid, the plan this Worker runs on. `backend/wrangler-sccn.toml` sets no
 * `[limits]`, so the subrequest default applies.
 *
 * A scheduled event is one invocation, and every job it hands to `ctx.waitUntil` runs inside it: the
 * 30-minute tick and the daily tick EACH share one invocation's allowances among all their jobs, so a job's
 * own bound is only its share.
 *
 * THE 30-MINUTE TICK IN D1 STATEMENTS. `services/compute-derivatives.ts` (the comment on the storing tick's
 * bounds) counts this same tick in SUBREQUESTS, estimating a job's cost from its row cap where the job
 * states none, about 2,950 in all against 10,000. The table below counts the other allowance, D1, and only
 * what each job's own comment or code states about its D1 statements: "unstated" means the job gives no D1
 * figure of its own (the subrequest estimate there still covers it), not that it costs nothing. The jobs of
 * the `AUTO_IMPORT_CRON` branch of `scheduled()` in `index.ts`, in the order it starts them:
 *
 *   job                                    stated D1 bound, and where it comes from
 *   auto-import (`autoImportTick`)          unstated
 *   identifier-screen watchdog              unstated ("a few D1 statements" a row, two passes of 10 rows)
 *   pull-request review watchdog            unstated
 *   publication-review watchdog             unstated
 *   auto-deny resume                        unstated
 *   identifier sweep tick                   20 (stated: "about twenty D1 statements")
 *   identifier sweep weekly report          unstated
 *   re-pull advance                         181: 62 for five rows at `pr_open` and 77 for five merges, both
 *                                           pinned by tests (`upstream-repull-advance.test.ts`,
 *                                           `upstream-repull-worker-merge.test.ts`); 8 for each stalled row's
 *                                           resume, at most `ADVANCE_ROWS_PER_TICK` = 5 (40), and 2 for the
 *                                           tick, both stated
 *   compute advance                         800 (stated estimate in subrequests, D1 included: "about 6"
 *                                           statements a row, "about 25" for a FINISHED one, 10 rows of each
 *                                           of 4 lists)
 *   compute cancellations                   unstated
 *   upload expiry                           unstated ("a few dozen database statements")
 *   runner leases                           unstated
 *   derivative storing tick                 100 (code: `derivativeTickWorstCaseD1()`)
 *   ACCESS reports                          unstated
 *   hold reaper                             unstated
 *   tenant sweep (live)                     unstated
 *   back-channel logout retry               unstated
 *
 * Sum of the stated bounds (computed, not measured): 20 + 181 + 800 + 100 = 1,101, against
 * D1_QUERIES_PER_INVOCATION (1,000), with 13 of the 17 jobs unstated. The 800 is a subrequest figure (the
 * compute advance's own estimate, not D1_TICK_STATEMENT_THRESHOLD's 800 statements) and so
 * an upper bound on that job's D1 share, not its D1 count, and statements sent in one batch count as one
 * query. So the sum says only that the stated bounds do not, on their own, show the tick inside the D1
 * allowance (#2776). The observer's settle pass runs in the observer POST and on the daily tick through the
 * tenant sweep's "week" mode. It counts D1 binding calls, includes earlier invocation work in its
 * admission check, and gets a 300-query share on the daily tick. The daily pipeline dispatch estimates
 * D1 queries and subrequests separately in `services/compute-pipeline-dispatch.ts`.
 *
 * THE RELEASE SWEEP'S OWN INVOCATION. The held-mirror release sweep (`sweepHeldImports` in
 * `services/import-release.ts`, ADR 0156) and the CI-pending publication sweep
 * (`sweepBlockedBidsValidationRequests` with `{ ciPendingOnly: true }` in `services/publication-sweep.ts`)
 * are not on the 30-minute tick: they run sequentially on their own production-only cron,
 * `HELD_IMPORT_SWEEP_CRON` ("15,45 * * * *"), and that branch of `scheduled()` returns before any other
 * job starts, so it shares neither allowance with the jobs above (and misses the 03:00 daily sweep). Its
 * jobs, in the order it runs them:
 *
 *   job                                    stated D1 bound, and where it comes from
 *   BIDS release (`releaseBidsBlockedMirrors`) unstated (at most `BIDS_RELEASE_LIMIT` = 20 rows)
 *   held releases                          unstated (at most `RELEASE_SWEEP_LIMIT` = 20 rows: a stamp and a
 *                                          release each, with an automatic acknowledgment for a screen that
 *                                          awaits one)
 *   lapsed re-dispatches                   unstated (at most `REDISPATCH_SWEEP_LIMIT` = 10 rows)
 *   pending publication sweep              140 (estimated from its caps: 1 candidate select of at most 50
 *                                          rows; 0 D1 statements for at most `MAX_GATE_READS_PER_SWEEP` = 100
 *                                          GitHub gate reads; at most `MAX_SCREENED_UNBLOCKS_PER_SWEEP` = 10
 *                                          screened unblocks at 2 updates each, or up to 5 if a dispatch fails
 *                                          and mails, plus 1 rotation or re-block update on each of the other
 *                                          40 rows = 61 on the workflow-runs path, plus up to ~80 for central
 *                                          check sighting and `MAX_BIDS_REDISPATCHES_PER_SWEEP` = 10 stamp
 *                                          reads/writes)
 *
 * Estimated from those row caps (not measured): `sweepHeldImports` spends about 8 statements a BIDS release,
 * 15 a release and 10 a re-dispatch, plus its three selects (~600 D1 queries), and the pending publication
 * sweep adds up to ~140 (61 without central check stamps), so about 740 D1 queries in all, inside
 * D1_QUERIES_PER_INVOCATION (1,000). Beside that D1 estimate, the pending publication sweep makes at most
 * 100 submission-gate reads, 50 workflow-run reads (or 100 ref and check-run reads when central check
 * dispatch is on), 10 screen dispatches (plus up to 10 central BIDS re-dispatches) and up to 11 token
 * requests: about 170 to 230 GitHub subrequests, or about 230 to 370 subrequests including its D1 queries.
 * Together with `sweepHeldImports`'s ~1,250 subrequests (`services/compute-derivatives.ts`), the invocation
 * spends about 1,620 subrequests against SUBREQUESTS_PER_INVOCATION (10,000).
 *
 * THE DAILY TICK (`0 3 * * *`). Every job of the daily section of `scheduled()` is handed to
 * `ctx.waitUntil` in one invocation, so they all share its allowances. Measured in production before
 * 0.10.79 (`scheduled_tick_runs`, the daily ticks of 2026-12-10 to 2026-12-13 that finished): 465 to 740
 * D1 calls a tick and 1,012 to 1,692 D1 statements. The allowance is counted in calls, because
 * D1_QUERIES_PER_INVOCATION counts a batch as one query however many statements it holds. The 800 in
 * `services/heartbeat-check.ts` (D1_TICK_STATEMENT_THRESHOLD) is an alert on statements, not an
 * allowance, and not the compute advance's 800 subrequests on the 30-minute tick above.
 * Those ticks still ran the availability report sweep, which has had its own invocation since #3300 (below).
 * The jobs that state a D1 bound of their own:
 *
 *   job                                    stated D1 bound, and where it comes from
 *   daily pipeline dispatch                about 373 to 423 on the linked paths and 673 at the high end
 *                                          (computed, `services/compute-pipeline-dispatch.ts`), plus about
 *                                          80 statements for its extra tries
 *   observer settle pass (tenant sweep,    a 300-query share (stated)
 *   "week" mode)
 *   untagged-merge sweep                   at most 80 with `PR_MERGE_TAG_SWEEP_DISPATCH_ENABLED` off, about 90
 *   (`sweepUntaggedMerges`)                with it on and 125 at the theoretical worst (computed,
 *                                          `services/pr-merge-tag-sweep.ts`); about 300 subrequests at worst
 *   collaborator reconcile                 105 for a run with up to 90 people and 108 at most (computed,
 *                                          `services/collaborator-reconcile.ts`)
 *   GitHub removals owed                   105: one select, two writes for each of 50 records and four bulk
 *                                          statements (computed, `services/github-removals-owed.ts`)
 *   promotion late check                   41: one select and three to four statements for each of 10
 *                                          datasets, more only for a late object of several parts or a mail; at most 1,000 requests
 *                                          to S3 (computed, `services/promotion.ts`)
 *   staged copy cleanup                    about 61: one select, four statements for each of 10 datasets and
 *                                          one for each 50 files deleted; about 1,000 requests to S3 and 80
 *                                          to GitHub (computed, `services/staged-cleanup.ts`)
 *   look at moved datasets                 6, and more only for a dataset where something is wrong; one S3
 *                                          request for each 1,000 folders of the bucket once a dataset moved, and
 *                                          50 to GitHub (computed, `services/migration-entry.ts`)
 *
 * Sum of the stated worst cases (computed, not measured): 673 + 300 + 125 + 108 + 105 + 41 + 61 + 6 = 1,419, before
 * the extra tries, against D1_QUERIES_PER_INVOCATION (1,000). As on the
 * 30-minute tick, the stated bounds do not show the daily tick inside the D1 allowance; the measured
 * 740 calls is the evidence that it has fitted, and the untagged-merge sweep's share is new to it.
 *
 * THE RUNNER FEED'S OWN INVOCATION. `runComputeRunnerFeedCron` (`services/compute-pipeline-runner-queue.ts`,
 * ADR 0121) runs on RUNNER_FEED_CRON (`10,40 * * * *`), production only, in a branch of `scheduled()` that
 * returns before any other job starts, and reads nothing unless `COMPUTE_RUNNER_FEED_ENABLED`,
 * `COMPUTE_ENABLED` and `COMPUTE_RUNNERS_ENABLED` are all exactly "1". Its COST block, computed from call
 * sites before transport retries: one stamp-list read and 50 open stamps at up to 9 calls each; progress
 * reconciliation up to 52 D1 queries and 90 subrequests; 4 ledger statements; per recipe, up to 6 D1
 * queries and 8 subrequests of release, policy, account, tuple and room checks; 20 D1 reads per candidate
 * page; at most 10 dispatches and 16 candidates, at 24 D1 queries and 26 subrequests each before source
 * checks, which add one serving-index read and up to 30 GitHub calls a candidate. That totals 937 D1 queries and 1,505 subrequests.
 * The 937 of D1_QUERIES_PER_INVOCATION (1,000) is for ONE automatic runner recipe, the current one: every
 * further recipe adds its own checks and candidate pages, so making a second recipe automatic on the
 * runners needs its own budget decision first.
 *
 * THE AVAILABILITY SWEEP'S OWN INVOCATION. `runAvailabilityReportSweepCron`
 * (`services/availability-report.ts`) runs on AVAILABILITY_REPORT_SWEEP_CRON (`50 3 * * *`), production
 * only, in a branch of `scheduled()` that returns before the daily section: it left the daily tick when
 * that invocation died of `exceededMemory` (#3300). Its stated bounds are of work and memory, not D1:
 * at most AVAILABILITY_REPORT_SWEEP_MAX = 30 candidates (about 90 GitHub requests, 30 of them writes);
 * a version manifest over SCHEDULED_MANIFEST_MAX_BYTES (12 MiB) is refused unread as
 * `manifest_too_large`, and a report over AVAILABILITY_REPORT_MAX_BYTES (4 MiB) is refused unwritten as
 * `report_too_large`, which held one dataset's worst case to 104.9 MB of committed heap (measured locally
 * in workerd) under the isolate's 128 MB; every manifest read and list page has a 30 s timeout
 * (SCHEDULED_VERSION_READ_TIMEOUT_MS). After its candidates it runs one summary backfill pass, at most
 * AVAILABILITY_SUMMARY_PASS_D1_MAX (101) D1 queries. The candidates' own D1 statements are unstated.
 *
 * A PUBLICATION'S PROMOTION. One `/approve` call of a staged dataset copies for about 20 seconds or 2,000
 * requests to S3 (`COPY_LIMITS` in `services/promotion-copy.ts`, a fifth of SUBREQUESTS_PER_INVOCATION,
 * because the approval's gates and the steps after it run in the same invocation), and then answers for the
 * CLI to call again. Its D1 statements are the approval's own and about ten more, plus one for every six parts
 * of an object over 5 GiB, against D1_QUERIES_PER_INVOCATION (1,000).
 *
 * With the queue of ADR 0195 bound, such a call does the same only for a dataset that is one lane's work; for any
 * other it lists the files within the same limits, sends the lanes and looks at D1 once a second for ten seconds.
 * A TURN OF A LANE has an invocation to itself (`max_batch_size = 1`): 2,500 requests to S3 at most
 * (`LANE_LIMITS` in `services/copy-lanes.ts`), and as many more as the five files it has begun by then still need.
 * Its D1 queries are one for each file of the other folders that is replaced, about ten of its own, and one each
 * 30 seconds. A replaced file costs three requests when it has another size than the public one (the copy, and a
 * HEAD of both), and five when it has the same (a HEAD of both before the copy too). So the worst case is
 * 2,500 / 3 + 5 = 839 for the files and at most 40 besides, in a turn of 15 minutes: about 880 of
 * D1_QUERIES_PER_INVOCATION (1,000). An object over 5 GiB costs one query for every five parts and four besides, but
 * there is time for only a few of those in a turn. A turn of a private dataset's move also records the files it has
 * copied or compared, one query for each 500, each time it says how far it is.
 *
 * The table counts each statement once. The D1 guard (`lib/d1-guard.ts`) retries a read refused by a
 * transient condition, and every retry is one more D1 query against D1_QUERIES_PER_INVOCATION: a
 * handler's 10 s retry budget can spend dozens of them, so a tick that runs into a backup export uses
 * more of the allowance than its stated bounds (#2776).
 */

/** Subrequests one invocation may make on Workers Paid (the default; this Worker sets no `[limits]`). */
export const SUBREQUESTS_PER_INVOCATION = 10_000;

/** D1 queries one invocation may make on Workers Paid; a `batch` counts as one query. */
export const D1_QUERIES_PER_INVOCATION = 1_000;
