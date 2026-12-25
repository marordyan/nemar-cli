# ADR 0163: A floor runner job's memory is sized from its own dataset

**Status:** proposed
**Date:** 2026-12-04
**Owner:** Seyed Yahya Shirazi

## Context

Every `nemar-floor` job was granted the registry's fixed 16384 MiB.
The grant is what a runner's claim holds against its registration (`compute-runner-queue.ts`, the claim statement sums `memory_mb`),
so it is the binding limit on how many floor jobs one runner admits,
and the job's container is started with it as its memory limit.
A production job of 72 recordings peaked at 354 MB, so most of the grant sat idle.
A fixed cut (8 GB) was rejected: the floor's peak grows about 88 bytes per channel-sample of a recording,
so a dataset of long recordings needs more.

From image 0.1.7, nemar-process runs W recordings at once and fits W to the memory it was granted
(`recipes/nemar_process/nemar_floor/parallel.py`; `docs/recipes.md`, "Recordings at once on the CPU"):
W is the least of 8 (the read budget), `cores * 100 // 31` on the Zarr input, the recordings it will run,
and the largest w with `256 + w * R <= M`,
where M is the job's memory limit in MiB and
`R = ceil(1.25 * (256 + 88 * channels * samples / 2^20))` for the largest recording it will read.

## Decision

A `nemar-floor` job on the Zarr input (a runner job) is granted
`M = 256 + W_target * R`, with `W_target = min(8, cores * 100 // 31, stores)` and the job's registry cores (4),
rounded up to a multiple of 512 MiB and held between 2048 and 16384 MiB
(`backend/src/services/compute-floor-memory.ts`).

- **What is sized** is every store of the serving index with an EEG group, by its one EEG group's `n_channels` and `n_samples`.
  Every such store counts toward width, and the largest known store sets R even above the job's per-recording read bound.
  A sufficiently large estimate clamps the grant to 16384 MiB.
  The job applies its own read bound from the installed eegprep-lean, and the grant calculation is independent of that bound.
- **The index is read once.** The dispatch already reads the serving index to prove its commit (`checkZarrSource`);
  the sizes come from that same read, and the replay of a job whose records never landed (the lease sweep's rebuild of its specification) reads them again the same way,
  so the rebuilt specification's digest matches.
- **The floor, 2048 MiB**, leaves headroom for what the rule does not model (the index the parent holds, read buffers):
  an empty recording needs 576 MiB by the rule (828 for 32 channels by 75,000 samples), and the 72-recording job peaked at 354 MB.
- **The ceiling, 16384 MiB**, is the registry's figure:
  no job holds more of a runner than every job did before, and the smallest production CPU registration (32 GB) still admits two at once.
  When the estimate exceeds the ceiling, the job fits its width to the grant.
- **The fallback is the registry's 16384.** When the index lists no stores, or any EEG store has no stated size
  (more than one EEG group, or a count that is not a whole number), the job runs one recording at a time, and it is granted what every job had before.
  A store with no EEG group is not a recording: the job does not run it, and it is not counted.
- **The job row, the claim and the dry run carry the figure.** It is the specification's `memory_mb`, so the row, the claim's hold and answer, and the container's limit follow it;
  a runner dry run states it for its dataset (`memory_mb`, `memory_basis` `sized` or `registry`).
- **Only this recipe on this input.** `nemar-ica` keeps its own sizing (ADR 0147).
  A `bids` job on Tapis keeps the registry's figure: the index's `n_samples` is the serving copy's, at the capped serving rate,
  not the recording's own, and the job sizes a dataset directory from its headers with another CPU share (1, not 0.31).
- **The two repositories change together.** The constants and the three formulas are copies of
  `recipes/nemar_process/nemar_floor/parallel.py` and `recipes/nemar_process/common/zarr_input.py`;
  `test/compute-recipes-process-drift.unit.test.ts` compares them with a nemar-process checkout in CI.
  A change to the width rule there is a change here, in the same release train.

## Consequences

A runner admits several floor jobs of small datasets where it admitted one or two.
A dataset of long recordings is granted what it was before and runs narrower, never wider.
The grant now depends on the serving index at dispatch: a re-conversion that changes a store's size between dispatch and claim makes the replay a digest mismatch, as a changed commit already does.
The figure is MiB throughout: the launcher hands `memory_mb` to the container runtime as `--memory <N>m`.

A dataset re-converted at the same commit between dispatch and run can change its store sizes without changing the specification.
The job then fits its width to the grant it has, so it runs narrower;
only a large growth of a store on a floor-sized grant could fall short of one recording.

At deploy, a job dispatched before it whose records never landed is replayed after it with the sized figure:
its rebuilt specification is not the recorded one, so it is a mismatch and ends `records_unavailable`,
as it would after any change to the registry's figures.

## Alternatives considered

- **A fixed 8 GB for every floor job:** rejected (pull request 2850), because a long recording needs more.
- **A ceiling above 16384 (a share of the largest registration):** long-recording datasets would run wider, but one job could then block a 32 GB runner;
  a separate decision if the queue shows it is worth it.
- **Refuse a dispatch whose single recording is estimated above the ceiling:** the dispatcher grants the ceiling and the job applies its own per-recording read bound.
- **Size the Tapis (`bids`) job from the index too:** its sizes are not the files' own, so the figure would not be the job's.

## Receipts

- nemar-process `recipes/nemar_process/nemar_floor/parallel.py` (`BASE_MIB`, `BYTES_PER_CHANNEL_SAMPLE`, `MARGIN`, `PARENT_MIB`, `CPU_PERCENT`, `worker_mib`, `cpu_width`, `memory_width`, `plan_for`) and `common/width.py` (`store_dimensions`, `job_memory_mib`).
- nemar-process `docs/recipes.md`, "Recordings at once on the CPU": the measurements (370 MiB at 32 by 75,000 samples, 2,510 MiB at 64 by 450,000) and the worked example (6,363 MiB a worker for an hour of 64 channels at 250 Hz).
- Pull request 2850 (closed): the fixed cut.

## Amendment 2026-12-15 (owner): one recording's need lifts the grant, up to the largest live CPU runner

The grant is M = min(RUNNER_MAX, max(2048, ceil512(max(min(256 + W * R, 16384), 256 + R)))) MiB, with W and R as above (owner, 2026-12-15; sizing study of 2026-12-15 over 710 datasets).
16384 now bounds width above one only: a dataset whose largest recording needs more at width one is granted that need, and the job runs it at width one.
RUNNER_MAX is the largest memory_mb of a live CPU registration (unrevoked, its owner standing), read from the registry at each dispatch and dry run, never a constant; with no live CPU registration it is 16384.
A dataset whose width-one need, rounded up to 512 and at least 2048, is above RUNNER_MAX is not dispatched: its stamp is refused needs_runner_memory, and the dispatch result and the dry run state the MiB it needs.
The recipe holds each recording to the job's own memory from nemar-floor 1.0.0-b7 on (nemarOrg/nemar-process#200): a recording above it fails out_of_memory before its read, which nemar-cli treats as transient (ADR 0123 decision 7), so such a run is rerun when a larger grant exists.
This reverses two rejected alternatives for the width-one need only: a grant above 16384, and a refusal at dispatch. A grant above 16384 can hold a whole runner; that is the price of running the recording at all.
Replay of unwritten records rebuilds the specification with the job row's stored memory_mb.
Runner registrations and recording sizes can change after dispatch while the stored grant remains authoritative at claim.
The 88 bytes per channel-sample were measured below 86M channel-samples; one measured run of a store above 400M channel-samples recalibrates them before a grant above 32 GiB is trusted.
