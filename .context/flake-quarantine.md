# Flake quarantine list

A flaky check gets one rerun, then an entry here.
An entry is a known flake with its evidence and the issue that fixes its class; it is not a skip.
The pull request that reports a flake adds its row.
`test/flake-quarantine.unit.test.ts` parses the table and fails, naming the row, when a row breaks the rules below.

Rules for a row:

- Every cell is filled in.
- Evidence names a run id, a job id or a pull request number.
- Class fix names an issue or a pull request, or is exactly `none yet (G1b)`.
- State is `open`, or `fixed (#PR)` once the fix has merged to `dev`.
- A backticked path in Test or job that ends in `.test.ts`, `.py` or `.yml` exists in the repository; a path with `*` must match at least one file.

| Test or job | Signature | Evidence | Reported by | Class fix | State |
| --- | --- | --- | --- | --- | --- |
| `test/repull-pipeline-run.test.ts` "the package itself > writes the label track's sidecar ..." | timeout at 5000 ms under load, then the abandoned attempt surfaces later | unit-pure shard 6 on #2770, #2772, #2774 (2026-12-03), 7 earlier since 2026-11-20 | G1 | #2751 | fixed (#2784) |
| German locale action (unit-pure, every shard) | `timeout 60` kills apt mid-install, dpkg left interrupted | 5 shards 2026-11-18 to 2026-12-03 (runs 44334888994, 47011833791) | G1 | #2771 | fixed (#2803) |
| npm preview `publish` job | GitHub marks it cancelled after a successful publish; a rerun fails E403 | 12 of 40 publish runs on 2026-12-03 (run 47240621186) | G1 | fixed in #2782; lead ruling on the merge gate | fixed (#2782) |
| `backend/test/zarr-source-check.test.ts` | Miniflare ECONNRESET after the 5 s stall test | 13 since 2026-11-25 (runs 45711113549, 46592021954) | CI flake survey 2026-12-03 | #2434, #2207, #2377 | fixed (#2821) |
| `backend/test/compute-derivatives.test.ts`, `backend/test/publication-review-d1.test.ts` | timeout near 5 s, then Miniflare refuses the rest of the file | 4 and 3 since 2026-11-27 (runs 47025008298, 45990592872) | CI flake survey 2026-12-03 | #2434, #1885, #2821, #2848 | fixed (#2821) |
| unit-pure shard hang to the job limit (mostly shard 1) | Miniflare D1. Measured 2026-12-18 over the 1,962 failed or cancelled unit-pure jobs since 2026-12-01: of 77 first Miniflare signatures in a file that starts one, 63 are the file's own test or hook timing out, after which bun's dangling-process kill ends that file's own workerd (seen as exit code 0 and as SIGKILL) and the keeper replaces it; 10 are one platform-proxy `ECONNRESET` after which the same instance answers the rest of the file; none is a cross-file kill (bun's kill reaches only the children of the worker that timed out, measured on bun 1.4.3 and 1.4.5). The one hang to the job limit is a bun test worker vanishing while the coordinator waits 12 minutes; the memory sample at 08:17:30 measured that bun at 5114 MiB with 9381 MiB available, and there is no Miniflare or keeper line in the three minutes before it. | 8 since 2026-11-22 (runs 45058538092, 45121496068); survey jobs 153260379663 (the hang), 154552609838 and 154052910857 (the two of 2026-12-17) | CI flake survey 2026-12-03 | #2332; #3297 logs how workerd ended | open |
| `test/repull-*-cli.test.ts` world setup | world setup refused upload-failed: aws-cli 2.42 CRT aws-chunked bodies stored undecoded by the S3 stand-in (misread as a 5 s timeout) | 14 files, 2026-11-25/26 burst (run 45678747694) | CI flake survey 2026-12-03 | #2410 | fixed (#2410) |
| `scripts/zarr/test_generate_zarr.py` TestDrainAdmitsAgainstScratch.test_what_in_flight_recordings_hold_is_counted_in_the_pool_path | wall-clock ordering assertion `assertLess(starts[2], first_end)` fails under load (local load 34-41; also on the epic base); green on CI so far | G8 report via lead, 2026-12-03 (PR #2764, head bde9bf1c) | G8 | #2377 (event-log latch) | fixed (#3177) |
| `backend/test/import-weekly-summary-sweep.test.ts` unit-pure "the import window boundary is inclusive > a dataset at exactly the window edge is counted" | failed once, passed on rerun | PR #2764 run 47236939976 shard 1/6 (Python-only diff) | G8 | #2377 (time through one helper; check for a wall-clock window edge), #2847 | fixed (#2847) |
| unit-pure shard exits 1 with 0 failed tests | "Unhandled error" lines between tests (s3-manifest-standin upstream reset, tapis-client "the server went away") from abandoned attempts | PR #2766 run 47240473526 shard 2/6, passed on rerun | G8 | #2846 for abandoned attempts, and #2434 | fixed (#2846) |
| `test/datacite.integration.test.ts` | ECONNRESET from the live NLM MeSH API | 12 since 2026-11-26 (run 46123658049) | CI flake survey 2026-12-03 | #2729 (skip when NLM is unreachable) | fixed (#2729) |
| nightly SIGINT exit 130 after `test/compute-wait.unit.test.ts` | `process.emit("SIGINT")` reaches listeners other files leave in the shared process | nightly 2026-11-27, 2026-12-01 (runs 45978622963, 46622528724) | CI flake survey 2026-12-03 | #2840 | fixed (#2840) |
| `backend/test/compute-ledger-race.test.ts` compute ledger suite "two holds for the last SU > exactly one is written ..." | timeout at 5000 ms on the first test, then Miniflare fails every later test in the file | deploy-backend run 47245995667 test-gate shard 1/6 (0.10.69 production deploy gate); #2729 unit-pure shard 1 | lead | #2434, first; #2821 | fixed (#2821) |
| `test/run-command-redaction.unit.test.ts` "getGitHubToken under --verbose > the real gh auth token result is not written to the verbose log" | timeout at 5000 ms under load | PR #2784 run 47248060501 shard 6/6 (2026-12-03), diff unrelated | G1 | #2377 (explicit budgets for spawning tests), #2847 | fixed (#2847) |
| `backend/test/auto-import-tag.test.ts` "the dispatch payload and the audit row carry the tag OpenNeuro reports as latest" | live follow-up returned non-JSON, then retries retained prior dispatches and counted 2 and 3 | PR #2820 run 47285807943, job 144882229035, integration-dev shard 1/6 | G1b | #2837, #2847 | fixed (#2847) |
| `backend/test/compute-ledger-race.test.ts` transport deaths under load | platform proxy ECONNRESET or 5 s timeout followed by a killed workerd and an ECONNREFUSED probe; after #3283: the per-file setup hook times out at about 11 s, before any test runs | unit-pure shard 1/6 runs 49978231672 and 50123742298 | T1 | #2332 | open |
