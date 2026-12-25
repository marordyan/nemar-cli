# ADR 0187: A Zarr conversion silent for 24 hours is failed and asked for again, and a late terminal callback still wins

**Status:** accepted
**Date:** 2026-12-14
**Owner:** Seyed Yahya Shirazi

## Context

A `converting` callback recorded `pending` without a start time.
If Hallu stopped mid-run or its terminal callback got lost, the catalog could show an active conversion indefinitely.
Hallu could already consider the attempt done.
The issue's driver-log read confirmed a terminal callback failed to land for nm000411.

## Decision

The owner's rule of 2026-12-14 is to fail a Zarr conversion after 24 hours of silence and make it retryable.
Only a `pending` row is evidence of outstanding work, as in [Silence is only evidence of a problem when there was work to do](0053-silence-is-only-evidence-of-a-problem-when-there-was-work-to-do.md).

- Stamp `zarr_converting_at` at each `converting` callback.
  For a `pending` row that has no start stamp, start its clock when the sweep first sees it.
  All stamps are UTC in `sweep_stamps` under [`datasets` stays one table, under an enforced column budget](0034-datasets-stays-one-table-under-a-column-budget.md).
- On the 30-minute production-only tick, the sweep fails still-`pending` conversions whose start is strictly older than the 24-hour cutoff.
  It sets `last_error` to `conversion_silent`, stamps `zarr_silent_at`, and increments `zarr_silent_count`.
  For the first three consecutive silent attempts, it also sets `zarr_requeue_at` to the same timestamp as `zarr_silent_at`.
  Hallu honors each new request once, including after it has marked its own row done.
  A fourth or subsequent silent attempt is failed without a fresh request.
  Each update checks the row's current state, and the cron reports through the heartbeat ledger.
- A terminal `ready` or `failed` callback always decides the row.
  It clears `zarr_silent_at` and `zarr_silent_count` and clears `zarr_requeue_at` only if it still equals the sweep's `zarr_silent_at`.
  A newer request from another writer survives.
- Hallu posts terminal callbacks with curl `--fail` and bounded retries on transient failures.
  It logs an undelivered result with curl's exit code.
  The host receives the change under [The processing host deploys only owner-signed tags](0154-the-processing-host-deploys-only-owner-signed-tags.md).

## Consequences

- A legitimate run that goes past 24 hours can read `failed` until its terminal callback arrives and decides the row.
  The owner accepted this temporary state.
- The owner accepted that a failure after the third automatic request appears only where other conversion failures appear.
  To find these failures, read the dataset records served by `backend/src/routes/datasets/catalog.ts` for `zarr_status = 'failed'` and `zarr_data_failures.last_error = 'conversion_silent'`.
  The sweep sends no mail and produces no dedicated report.

## Alternatives considered

- A new start column spends the dataset column budget on sweep bookkeeping.
- Callback retries alone recover transient delivery failures and leave a killed run without a terminal state.
- Unbounded requeueing would keep spending Hallu time on a conversion that repeatedly goes silent.

## Receipts

- #2292 and its driver-log read.
- [Every scheduled job reports to one heartbeat ledger](0161-every-scheduled-job-reports-to-one-heartbeat-ledger.md).
