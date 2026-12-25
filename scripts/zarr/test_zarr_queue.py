#!/usr/bin/env python3
"""Unit tests for the SQLite conversion queue (scripts/zarr/zarr_queue.py).

Real SQLite (a temp db per test), no mocks: exercises the enqueue / claim /
done / fail transitions, retry-backoff, version-bump requeue, the crash
recovery (stale `inprogress` -> `pending`), the engine-version stamp and its
migration (#1172), and the pure decision logic of the directory-format backfill
sweep. The HTTP fetches are not tested here (they hit the live API/data plane,
validated by the cron run and by a dry-run sweep).

Run: python3 scripts/zarr/test_zarr_queue.py
"""

from __future__ import annotations

import contextlib
import http.server
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import find_source_drift  # type: ignore[import-not-found]
from zarr_queue import (  # type: ignore[import-not-found]
    DEFAULT_ENGINE_REQUEUE_LIMIT,
    DRIFT_REQUEUES_PER_PASS,
    PENDING_BACKOFF_SECONDS,
    PENDING_MAX_ROUNDS,
    ZARR_ENGINE_VERSION,
    _get_json_retrying,
    _requeue_is_stale,
    backoff_seconds,
    build_parser,
    claim_drift_batch,
    claim_next,
    classify_backfill,
    connect,
    dir_format_recordings,
    fetch_manifest_paths,
    fetch_requeue_requests,
    fetch_zarr_index,
    heartbeat,
    index_failure_keys,
    index_store_keys,
    main,
    mark_done,
    mark_fail,
    may_carry_dir_formats,
    migrate_schema,
    missing_dir_format_stores,
    partition_dir_format_recordings,
    pending_backoff_seconds,
    reconcile,
    requeue,
    sweep_dir_format_backfill,
)


class QueueTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.conn = connect(os.path.join(self._tmp.name, "q.db"))

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def status(self, dataset_id):
        r = self.conn.execute(
            "SELECT status FROM jobs WHERE dataset_id=?", (dataset_id,)
        ).fetchone()
        return r["status"] if r else None

    def test_reconcile_enqueues_new(self):
        res = reconcile(self.conn, [("nm000001", "1.0.0"), ("on000002", "1.0.0")], 3600)
        self.assertEqual(res["enqueued"], 2)
        self.assertEqual(self.status("nm000001"), "pending")

    def test_requeue_request_reconverts_a_done_row(self):
        """The archive asks for one dataset to be rebuilt, and it is.

        nemarOrg/nemar-cli#1409. A de-anonymized deposit's stores carry the
        blinded author label, and publishing it for real changes neither its
        version nor the engine stamp -- the only two triggers this queue had --
        so without this the store keeps serving "Anonymous (withheld until
        publication)" forever.
        """
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        mark_done(self.conn, "nm000001", "1.0.0")
        self.assertEqual(self.status("nm000001"), "done")

        res = reconcile(
            self.conn,
            [("nm000001", "1.0.0")],
            3600,
            requeue_requests={"nm000001": "2026-09-16 01:00:00"},
        )
        self.assertEqual(self.status("nm000001"), "pending")
        self.assertEqual(res["requeue_requested"], 1)

    def test_no_request_means_never_stale(self):
        """The short-circuit that keeps this from re-queueing the archive.

        `_requeue_is_stale` is deliberately the OPPOSITE polarity to
        `_engine_is_stale`: a NULL stamp IS stale, because it means the row has
        never honored the request in hand. That rule is only safe because of
        `if not requested: return False` -- without it, every dataset that has
        ever been re-queued would re-queue on every tick the moment the catalog
        stopped carrying the stamp, which is exactly the unattended mass
        requeue the engine ack gate exists to prevent.
        """
        # A stamp present, no request: not stale.
        self.assertFalse(_requeue_is_stale("2026-09-16 01:00:00", None))
        # No stamp, no request: not stale either.
        self.assertFalse(_requeue_is_stale(None, None))
        # No stamp WITH a request: stale, which is the inverted rule.
        self.assertTrue(_requeue_is_stale(None, "2026-09-16 01:00:00"))
        # Stamp behind the request: stale.
        self.assertTrue(_requeue_is_stale("2026-09-15 00:00:00", "2026-09-16 01:00:00"))
        # Stamp equal to the request: honored already.
        self.assertFalse(_requeue_is_stale("2026-09-16 01:00:00", "2026-09-16 01:00:00"))

    def test_a_request_reaches_a_failed_row(self):
        """A named request is a new reason to retry a terminal failure.

        "Terminal for this version" (#774) is about the DATA not converting.
        This request is about the dataset's METADATA having changed -- the
        citation the converter bakes in -- which the failed attempt never saw.
        The request used to be evaluated only inside the `done` branch, so a
        de-anonymized dataset whose last conversion failed kept serving the
        blinded citation with nothing left to ask again.
        """
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        mark_fail(self.conn, "nm000001", "boom", 1, 1800)
        self.assertEqual(self.status("nm000001"), "failed")

        res = reconcile(
            self.conn,
            [("nm000001", "1.0.0")],
            3600,
            requeue_requests={"nm000001": "2026-09-16 01:00:00"},
        )
        self.assertEqual(self.status("nm000001"), "pending")
        self.assertEqual(res["requeue_requested"], 1)

    def test_a_failed_rows_request_is_also_honored_once(self):
        """The control for the test above: it buys one retry, not a loop."""
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        mark_fail(self.conn, "nm000001", "boom", 1, 1800)
        request = {"nm000001": "2026-09-16 01:00:00"}
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600, requeue_requests=request)
        mark_fail(self.conn, "nm000001", "boom again", 1, 1800)
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600, requeue_requests=request)
        self.assertEqual(res["requeue_requested"], 0)
        self.assertEqual(self.status("nm000001"), "failed")

    def test_an_outstanding_request_is_counted_even_when_not_honored(self):
        """The counter that makes a lost request visible.

        `requeue_requested` counts requests HONORED. On its own it renders "a
        rebuild the archive asked for and never got" as zero, which is the
        thing ADR 0054 forbids. `requeue_outstanding` counts rows still carrying
        a request whose stamp is behind it, whatever their status.
        """
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        # An inprogress row: the request is outstanding and cannot be honored
        # this tick.
        self.conn.execute("UPDATE jobs SET status='inprogress' WHERE dataset_id=?", ("nm000001",))
        res = reconcile(
            self.conn,
            [("nm000001", "1.0.0")],
            3600,
            requeue_requests={"nm000001": "2026-09-16 01:00:00"},
        )
        self.assertEqual(res["requeue_requested"], 0)
        self.assertEqual(res["requeue_outstanding"], 1)

    def test_a_version_bump_satisfies_an_outstanding_request(self):
        """A reconversion the request wanted must not buy a second one.

        `version_changed` wins over the requeue branch, and it reconverts from
        the current catalog row -- which is what the request asked for. Without
        recording the stamp there, the request would re-queue the dataset AGAIN
        once the row went `done`.
        """
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        mark_done(self.conn, "nm000001", "1.0.0")
        request = {"nm000001": "2026-09-16 01:00:00"}
        res = reconcile(self.conn, [("nm000001", "2.0.0")], 3600, requeue_requests=request)
        self.assertEqual(res["requeue_requested"], 1)
        mark_done(self.conn, "nm000001", "2.0.0")
        again = reconcile(self.conn, [("nm000001", "2.0.0")], 3600, requeue_requests=request)
        self.assertEqual(again["requeue_requested"], 0)
        self.assertEqual(self.status("nm000001"), "done")

    def test_the_same_request_is_honored_once(self):
        """The control, and the property that makes this safe to run hourly.

        The stamp is recorded when the request is honored, so a request that
        stays on the catalog row -- which it does, because nothing clears it --
        re-queues the dataset once rather than on every tick forever.
        """
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        mark_done(self.conn, "nm000001", "1.0.0")
        request = {"nm000001": "2026-09-16 01:00:00"}

        reconcile(self.conn, [("nm000001", "1.0.0")], 3600, requeue_requests=request)
        mark_done(self.conn, "nm000001", "1.0.0")

        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600, requeue_requests=request)
        self.assertEqual(self.status("nm000001"), "done")
        self.assertEqual(res["requeue_requested"], 0)

    def test_a_later_request_is_honored_again(self):
        """A second de-anonymization, or any later rebuild, is a new stamp."""
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        mark_done(self.conn, "nm000001", "1.0.0")
        reconcile(
            self.conn,
            [("nm000001", "1.0.0")],
            3600,
            requeue_requests={"nm000001": "2026-09-16 01:00:00"},
        )
        mark_done(self.conn, "nm000001", "1.0.0")

        res = reconcile(
            self.conn,
            [("nm000001", "1.0.0")],
            3600,
            requeue_requests={"nm000001": "2026-09-17 09:30:00"},
        )
        self.assertEqual(self.status("nm000001"), "pending")
        self.assertEqual(res["requeue_requested"], 1)

    def test_no_request_touches_nothing(self):
        """The common case: every dataset in the catalog, on every tick."""
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        mark_done(self.conn, "nm000001", "1.0.0")
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        self.assertEqual(self.status("nm000001"), "done")
        self.assertEqual(res["requeue_requested"], 0)

    def test_a_request_is_not_held_by_the_engine_ack_gate(self):
        """One dataset asked for by name does not wait on an unrelated bump.

        The ack gate exists because a global engine bump can hand the whole
        archive back at once. This is one dataset, for a reason the archive
        knows; holding it behind that guard would mean a de-anonymized dataset
        kept serving a blinded citation until somebody acked something else.
        """
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600, engine_version="3")
        mark_done(self.conn, "nm000001", "1.0.0", engine_version="3")
        res = reconcile(
            self.conn,
            [("nm000001", "1.0.0")],
            3600,
            engine_version="4",
            engine_requeue_limit=0,
            engine_requeue_ack=False,
            requeue_requests={"nm000001": "2026-09-16 01:00:00"},
        )
        self.assertEqual(self.status("nm000001"), "pending")
        self.assertEqual(res["requeue_requested"], 1)

    def test_fetch_requeue_requests_reads_only_real_stamps(self):
        """Sparse by construction: the field is absent for almost every row."""
        rows = [
            {"dataset_id": "nm000001", "zarr_requeue_at": "2026-09-16 01:00:00"},
            {"dataset_id": "nm000002", "zarr_requeue_at": None},
            {"dataset_id": "nm000003"},
            {"dataset_id": "nm000004", "zarr_requeue_at": ""},
            {"zarr_requeue_at": "2026-09-16 01:00:00"},
        ]
        self.assertEqual(fetch_requeue_requests(rows), {"nm000001": "2026-09-16 01:00:00"})

    def test_reconcile_filters_invalid_and_test_id(self):
        reconcile(self.conn, [("nm099999", "1"), ("bad", "1"), ("nm000001", "1.0.0")], 3600)
        ids = [r["dataset_id"] for r in self.conn.execute("SELECT dataset_id FROM jobs").fetchall()]
        self.assertEqual(ids, ["nm000001"])

    def test_reconcile_rejects_exemplars_by_default_and_names_them(self):
        res = reconcile(
            self.conn,
            [("xx099900", "1.0.0"), ("xx099905", "1.0.1"), ("nm000001", "1.0.0")],
            3600,
        )
        self.assertEqual(res["rejected"], 2)
        self.assertEqual(res["rejected_sample"], ["xx099900", "xx099905"])
        ids = [r["dataset_id"] for r in self.conn.execute("SELECT dataset_id FROM jobs").fetchall()]
        self.assertEqual(ids, ["nm000001"])

    def test_reconcile_accept_exemplars_admits_only_the_fleet_band(self):
        res = reconcile(
            self.conn,
            [
                ("xx099900", "1.0.0"),  # exemplar fleet: accepted
                ("xx099999", "1.0.0"),  # top of the band: accepted
                ("xx000001", "1.0.0"),  # prod sandbox band: still rejected
                ("xx090001", "1.0.0"),  # dev ephemeral band: still rejected
                ("nm000001", "1.0.0"),
            ],
            3600,
            accept_exemplars=True,
        )
        self.assertEqual(res["enqueued"], 3)
        self.assertEqual(res["rejected"], 2)
        self.assertEqual(res["rejected_sample"], ["xx000001", "xx090001"])
        self.assertEqual(self.status("xx099900"), "pending")
        self.assertEqual(self.status("xx099999"), "pending")
        self.assertIsNone(self.status("xx000001"))
        self.assertIsNone(self.status("xx090001"))

    def test_cli_refuses_accept_exemplars_against_production_api(self):
        # Guarded before any catalog fetch, for every subcommand that carries
        # the flag: the process must exit non-zero on the flag alone, with no
        # network reached (the temp db stays empty).
        db = os.path.join(self._tmp.name, "cli.db")
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "zarr_queue.py")
        for subcommand in ("reconcile", "backfill-dir-formats"):
            with self.subTest(subcommand=subcommand):
                proc = subprocess.run(
                    [
                        sys.executable,
                        script,
                        "--db",
                        db,
                        subcommand,
                        "--api-base",
                        "https://api.nemar.org",
                        "--accept-exemplars",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=30,
                    check=False,
                )
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("refusing --accept-exemplars against the production API", proc.stderr)

    def test_reconcile_rejected_sample_is_capped_but_count_is_not(self):
        res = reconcile(self.conn, [(f"bad{i:02d}", "1") for i in range(8)], 3600)
        self.assertEqual(res["rejected"], 8)
        self.assertEqual(res["rejected_sample"], [f"bad{i:02d}" for i in range(5)])

    def test_done_then_reconcile_skips_same_version(self):
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        claim_next(self.conn)
        mark_done(self.conn, "nm000001", "1.0.0")
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        self.assertEqual(res["enqueued"], 0)
        self.assertEqual(self.status("nm000001"), "done")

    def test_version_bump_requeues_done(self):
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        claim_next(self.conn)
        mark_done(self.conn, "nm000001", "1.0.0")
        res = reconcile(self.conn, [("nm000001", "1.1.0")], 3600)
        self.assertEqual(res["enqueued"], 1)
        self.assertEqual(self.status("nm000001"), "pending")

    def test_bare_vs_tagged_same_version_does_not_requeue(self):
        # A done row converted at the bare "1.0.0"; nemar-cli #899 flips the
        # catalog latest_version to the tag "v1.0.0". These are the SAME version
        # and must NOT re-queue (else the queue re-drains every already-converted
        # dataset). Guards against the format-flip compute burst.
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        claim_next(self.conn)
        mark_done(self.conn, "nm000001", "1.0.0")
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600)
        self.assertEqual(res["enqueued"], 0)
        self.assertEqual(self.status("nm000001"), "done")
        # And the reverse (tagged converted, bare latest) is likewise a no-op.
        res2 = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        self.assertEqual(res2["enqueued"], 0)

    def test_claim_marks_inprogress_then_empty(self):
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        row = claim_next(self.conn)
        self.assertEqual(row["dataset_id"], "nm000001")
        self.assertEqual(self.status("nm000001"), "inprogress")
        self.assertIsNone(claim_next(self.conn))

    def test_claim_orders_by_enqueued(self):
        reconcile(self.conn, [("nm000002", "1"), ("nm000001", "1")], 3600)
        self.conn.execute(
            "UPDATE jobs SET enqueued_at='2026-01-01T00:00:01Z' WHERE dataset_id='nm000002'"
        )
        self.conn.execute(
            "UPDATE jobs SET enqueued_at='2026-01-01T00:00:00Z' WHERE dataset_id='nm000001'"
        )
        self.conn.commit()
        self.assertEqual(claim_next(self.conn)["dataset_id"], "nm000001")
        self.assertEqual(claim_next(self.conn)["dataset_id"], "nm000002")

    def test_claim_next_is_atomic_across_connections(self):
        """#1142: the docstring claimed the read-then-write was atomic under
        the connection's write lock, but a plain SELECT takes no SQLite lock
        at all -- only the later UPDATE did, and only once Python's sqlite3
        module decided to open its own implicit transaction. So two
        connections could each read the SAME 'pending' row before either
        one's UPDATE committed, and BOTH would return it: the same dataset
        handed to two workers, converted twice.

        Reproduced with two REAL connections to the same on-disk database
        file (no mocks). Connection A is driven by hand through claim_next's
        own two statements -- real SQL, the exact sequence the function
        runs -- so this test can hold it PAUSED in the exact window the bug
        lived in: past the read, short of the write. While it is paused,
        connection B runs the real `claim_next()`. The old (buggy)
        implementation's SELECT would succeed immediately in that window
        (WAL readers are not blocked by a writer holding a reserved lock)
        and read the still-'pending' row, so it would go on to update and
        return it too -- a genuine double claim. The fixed implementation's
        `BEGIN IMMEDIATE` instead blocks connection B's whole call until
        connection A's transaction ends, so by the time B's SELECT actually
        runs the row already reads 'inprogress' and B correctly gets None.

        Connection B is opened and fully migrated BEFORE connection A takes
        its lock, then parked: `connect()`'s own schema step
        (`CREATE TABLE IF NOT EXISTS`) needs a write lock too, so building
        connection B while A already holds one would deadlock this test
        against its own fixture rather than exercising claim_next at all.
        """
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        self.conn.close()  # this test drives its own two connections

        db_path = os.path.join(self._tmp.name, "q.db")
        # sqlite3 connections are single-thread by default (check_same_thread),
        # so each connection is opened INSIDE the thread that uses it, not
        # shared across the thread boundary.
        result_b = {}
        conn_b_ready = threading.Event()
        release_b = threading.Event()

        def run_b():
            conn_b = connect(db_path)  # built before conn_a ever locks anything
            try:
                conn_b_ready.set()
                release_b.wait(timeout=5)
                result_b["row"] = claim_next(conn_b)
            finally:
                conn_b.close()

        t_b = threading.Thread(target=run_b)
        t_b.start()
        self.addCleanup(t_b.join, timeout=5)
        self.assertTrue(conn_b_ready.wait(timeout=5), "conn_b never finished connecting")

        reached_pause = threading.Event()
        release_a = threading.Event()

        def run_a():
            # The read half of claim_next, by hand, on conn_a -- real SQL
            # against the real database, paused before the write half runs.
            conn_a = connect(db_path)
            try:
                conn_a.execute("BEGIN IMMEDIATE")
                row = conn_a.execute(
                    "SELECT dataset_id, latest_version FROM jobs"
                    " WHERE status='pending' AND next_retry_at <= ?"
                    " ORDER BY enqueued_at ASC LIMIT 1",
                    (int(time.time()),),
                ).fetchone()
                assert row["dataset_id"] == "nm000001"
                reached_pause.set()
                release_a.wait(timeout=5)
                conn_a.execute(
                    "UPDATE jobs SET status='inprogress', updated_at=? WHERE dataset_id=?",
                    (int(time.time()), "nm000001"),
                )
                conn_a.commit()
            finally:
                conn_a.close()

        t_a = threading.Thread(target=run_a)
        t_a.start()
        self.addCleanup(t_a.join, timeout=5)
        self.assertTrue(reached_pause.wait(timeout=5), "conn_a never reached its pause")

        # conn_a stays paused -- still holding its lock -- for as long as
        # this test wants, so widening this window cannot change what the
        # FIXED implementation does: its BEGIN IMMEDIATE blocks on conn_a's
        # lock regardless of how long that lock is held. The sleep below
        # exists only so the OLD, buggy implementation's race is not masked
        # by conn_b's thread simply not having been scheduled yet -- it
        # gives conn_b's SELECT (unmodified real claim_next code) a chance
        # to actually run while conn_a's row is still 'pending'.
        release_b.set()
        time.sleep(0.05)

        release_a.set()
        t_a.join(timeout=5)
        t_b.join(timeout=5)
        self.assertFalse(t_b.is_alive(), "conn_b's claim_next never returned")
        # The one assertion the fix is FOR: B must not also claim A's row.
        self.assertIsNone(
            result_b["row"],
            "conn_b claimed nm000001 after conn_a already claimed it -- the "
            "same row was handed to two callers",
        )

    def test_fail_reschedules_with_backoff_then_terminal(self):
        reconcile(self.conn, [("nm000001", "1")], 3600)
        claim_next(self.conn)
        self.assertEqual(mark_fail(self.conn, "nm000001", "boom", 3, 1800), "pending")
        # in backoff -> not yet claimable
        self.assertIsNone(claim_next(self.conn))
        for expect in ("pending", "failed"):
            self.conn.execute("UPDATE jobs SET next_retry_at=0 WHERE dataset_id='nm000001'")
            self.conn.commit()
            claim_next(self.conn)
            self.assertEqual(mark_fail(self.conn, "nm000001", "boom", 3, 1800), expect)
        self.assertEqual(self.status("nm000001"), "failed")

    def test_stale_inprogress_recovered(self):
        reconcile(self.conn, [("nm000001", "1")], 3600)
        claim_next(self.conn)  # -> inprogress
        self.conn.execute(
            "UPDATE jobs SET updated_at=? WHERE dataset_id='nm000001'", (int(time.time()) - 99999,)
        )
        self.conn.commit()
        res = reconcile(self.conn, [("nm000001", "1")], 3600)
        self.assertEqual(res["recovered_stale"], 1)
        self.assertEqual(self.status("nm000001"), "pending")

    def stale(self, dataset_id, seconds=99999):
        self.conn.execute(
            "UPDATE jobs SET updated_at=? WHERE dataset_id=?",
            (int(time.time()) - seconds, dataset_id),
        )
        self.conn.commit()

    def test_a_heartbeat_keeps_a_long_conversion_from_being_reclaimed(self):
        """Several drivers drain one queue, and each starts with a reconcile: a
        dataset that has been converting for longer than the stale window must not be
        handed to a second driver while its own is still working on it."""
        reconcile(self.conn, [("nm000001", "1"), ("nm000002", "1")], 3600)
        claim_next(self.conn)
        claim_next(self.conn)
        self.stale("nm000001")
        self.stale("nm000002")
        self.assertEqual(heartbeat(self.conn, "nm000001"), 1)  # still converting
        res = reconcile(self.conn, [("nm000001", "1"), ("nm000002", "1")], 3600)
        self.assertEqual(res["recovered_stale"], 1)  # only the abandoned one
        self.assertEqual(self.status("nm000001"), "inprogress")
        self.assertEqual(self.status("nm000002"), "pending")

    def test_a_heartbeat_touches_nothing_that_is_not_inprogress(self):
        reconcile(self.conn, [("nm000001", "1"), ("nm000002", "1"), ("nm000003", "1")], 3600)
        claim_next(self.conn)
        mark_done(self.conn, "nm000001", "1")
        claim_next(self.conn)
        mark_fail(self.conn, "nm000002", "boom", 1, 1800)  # -> failed
        for dataset_id in ("nm000001", "nm000002", "nm000003", "nm999999"):
            self.stale(dataset_id)
            self.assertEqual(heartbeat(self.conn, dataset_id), 0)
        stamps = {
            r["dataset_id"]: r["updated_at"]
            for r in self.conn.execute("SELECT dataset_id, updated_at FROM jobs")
        }
        self.assertTrue(all(t < time.time() - 99000 for t in stamps.values()))
        self.assertEqual(self.status("nm000001"), "done")
        self.assertEqual(self.status("nm000002"), "failed")
        self.assertEqual(self.status("nm000003"), "pending")

    def test_the_heartbeat_command_prints_what_it_touched(self):
        db = os.path.join(self._tmp.name, "q.db")
        reconcile(self.conn, [("nm000001", "1")], 3600)
        claim_next(self.conn)
        self.stale("nm000001")
        out = io.StringIO()
        saved = sys.argv
        try:
            with contextlib.redirect_stdout(out):
                for dataset_id in ("nm000001", "nm000404"):
                    sys.argv = ["zarr_queue.py", "--db", db, "heartbeat", dataset_id]
                    self.assertEqual(main(), 0)
        finally:
            sys.argv = saved
        self.assertEqual(out.getvalue().split(), ["1", "0"])
        row = self.conn.execute("SELECT updated_at FROM jobs").fetchone()
        self.assertGreater(row["updated_at"], time.time() - 60)

    def test_backoff_capped(self):
        self.assertEqual(backoff_seconds(1, 100), 100)
        self.assertEqual(backoff_seconds(2, 100), 200)
        self.assertEqual(backoff_seconds(3, 100), 400)
        self.assertEqual(backoff_seconds(100, 100), 6 * 3600)

    # --- #774: deterministic data failures are terminal, don't re-queue --------

    def test_deterministic_fail_is_terminal_data_failed(self):
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        claim_next(self.conn)
        # One deterministic failure -> terminal data_failed immediately, even
        # though max_attempts is high (no retry).
        self.assertEqual(
            mark_fail(self.conn, "nm000001", "MaxShield .fif", 5, 1800, deterministic=True),
            "data_failed",
        )
        self.assertEqual(self.status("nm000001"), "data_failed")

    def test_reconcile_does_not_requeue_terminal_same_version(self):
        # The bug #774 fixes: a failed/data_failed row was re-queued on every
        # reconcile (converted_version is NULL != latest), wedging the queue.
        reconcile(self.conn, [("nm000001", "1.0.0"), ("nm000002", "1.0.0")], 3600)
        claim_next(self.conn)
        mark_fail(self.conn, "nm000001", "boom", 1, 1800)  # -> failed (infra, exhausted)
        claim_next(self.conn)
        mark_fail(
            self.conn, "nm000002", "unreadable", 5, 1800, deterministic=True
        )  # -> data_failed
        res = reconcile(self.conn, [("nm000001", "1.0.0"), ("nm000002", "1.0.0")], 3600)
        self.assertEqual(res["enqueued"], 0)
        self.assertEqual(self.status("nm000001"), "failed")
        self.assertEqual(self.status("nm000002"), "data_failed")

    def test_reconcile_requeues_terminal_on_new_version(self):
        # A genuinely new snapshot DOES retry a terminal failure from scratch.
        reconcile(self.conn, [("nm000001", "1.0.0"), ("nm000002", "1.0.0")], 3600)
        claim_next(self.conn)
        mark_fail(self.conn, "nm000001", "boom", 1, 1800)  # -> failed
        claim_next(self.conn)
        mark_fail(
            self.conn, "nm000002", "unreadable", 5, 1800, deterministic=True
        )  # -> data_failed
        res = reconcile(self.conn, [("nm000001", "2.0.0"), ("nm000002", "2.0.0")], 3600)
        self.assertEqual(res["enqueued"], 2)
        self.assertEqual(self.status("nm000001"), "pending")
        self.assertEqual(self.status("nm000002"), "pending")
        # attempts reset so the new version gets its full retry budget.
        row = self.conn.execute(
            "SELECT attempts, last_error FROM jobs WHERE dataset_id='nm000001'"
        ).fetchone()
        self.assertEqual(row["attempts"], 0)
        self.assertIsNone(row["last_error"])

    def test_data_failed_not_claimable(self):
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        claim_next(self.conn)
        mark_fail(self.conn, "nm000001", "unreadable", 5, 1800, deterministic=True)
        # terminal -> never handed back out by claim_next
        self.assertIsNone(claim_next(self.conn))

    def converted_version(self, dataset_id):
        r = self.conn.execute(
            "SELECT converted_version FROM jobs WHERE dataset_id=?", (dataset_id,)
        ).fetchone()
        return r["converted_version"] if r else None

    def test_mark_done_stores_canonical_v_tag(self):
        # A bare version from the catalog must land in the column as the canonical
        # tag, so `converted_version` is uniform for any future comparison written
        # without _vtag (222 live rows had drifted to the bare form).
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        claim_next(self.conn)
        mark_done(self.conn, "nm000001", "1.0.0")
        self.assertEqual(self.converted_version("nm000001"), "v1.0.0")

    def test_mark_done_leaves_tagged_version_untouched(self):
        reconcile(self.conn, [("nm000001", "v1.2.3")], 3600)
        claim_next(self.conn)
        mark_done(self.conn, "nm000001", "v1.2.3")
        self.assertEqual(self.converted_version("nm000001"), "v1.2.3")

    def test_mark_done_normalization_does_not_requeue(self):
        # The normalized write must still compare equal to a bare catalog version
        # on the next reconcile -- otherwise every dataset re-converts forever.
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        claim_next(self.conn)
        mark_done(self.conn, "nm000001", "1.0.0")
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        self.assertEqual(res["enqueued"], 0)
        self.assertEqual(self.status("nm000001"), "done")


class RequeueTest(unittest.TestCase):
    """#1113: recovering datasets the OOM defect and its misclassification buried."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.conn = connect(os.path.join(self._tmp.name, "q.db"))
        reconcile(self.conn, [("nm000001", "v1"), ("nm000002", "v1"), ("nm000003", "v1")], 3600)
        # nm1: retry budget exhausted on infra errors.
        for _ in range(5):
            mark_fail(self.conn, "nm000001", "worker crashed", max_attempts=5, backoff_base=1)
        # nm2: terminal by the (previously wrong) deterministic classifier.
        mark_fail(self.conn, "nm000002", "all data failures", 5, 1, deterministic=True)
        # nm3 stays pending and must not be touched.

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def _status(self, dataset_id):
        return self.conn.execute(
            "SELECT status, attempts FROM jobs WHERE dataset_id=?", (dataset_id,)
        ).fetchone()

    def test_setup_is_what_we_think(self):
        self.assertEqual(self._status("nm000001")["status"], "failed")
        self.assertEqual(self._status("nm000001")["attempts"], 5)
        self.assertEqual(self._status("nm000002")["status"], "data_failed")
        self.assertEqual(self._status("nm000003")["status"], "pending")

    def test_dry_run_reports_without_changing_anything(self):
        # Requeue un-does a deliberate give-up, so seeing the scope first is the
        # default rather than an option.
        rows = requeue(self.conn, ("failed",))
        self.assertEqual([r[0] for r in rows], ["nm000001"])
        self.assertEqual(self._status("nm000001")["status"], "failed")

    def test_execute_resets_status_and_the_retry_budget(self):
        # attempts must reset too: the budget was spent on a defect that no
        # longer exists, so leaving it at 5 would give the dataset one attempt.
        requeue(self.conn, ("failed",), execute=True)
        row = self._status("nm000001")
        self.assertEqual(row["status"], "pending")
        self.assertEqual(row["attempts"], 0)

    def test_failed_only_leaves_data_failed_alone(self):
        requeue(self.conn, ("failed",), execute=True)
        self.assertEqual(self._status("nm000002")["status"], "data_failed")

    def test_all_covers_both_terminal_states(self):
        requeue(self.conn, ("failed", "data_failed"), execute=True)
        self.assertEqual(self._status("nm000001")["status"], "pending")
        self.assertEqual(self._status("nm000002")["status"], "pending")

    def test_a_single_dataset_can_be_targeted(self):
        for _ in range(5):
            mark_fail(self.conn, "nm000003", "worker crashed", max_attempts=5, backoff_base=1)
        requeue(self.conn, ("failed",), dataset_id="nm000001", execute=True)
        self.assertEqual(self._status("nm000001")["status"], "pending")
        self.assertEqual(self._status("nm000003")["status"], "failed")

    def test_multiple_statuses_and_a_dataset_filter_together(self):
        # The parameter shape most likely to hide a placeholder/order slip: two
        # status placeholders AND an appended dataset_id, in both the SELECT and
        # the UPDATE. Nothing else covers it, and this is the function where a
        # wrong requeue resets the wrong production rows.
        for _ in range(5):
            mark_fail(self.conn, "nm000003", "worker crashed", max_attempts=5, backoff_base=1)
        rows = requeue(self.conn, ("failed", "data_failed"), dataset_id="nm000002", execute=True)
        self.assertEqual([r[0] for r in rows], ["nm000002"])
        self.assertEqual(self._status("nm000002")["status"], "pending")
        # The other terminal rows in BOTH statuses must be untouched.
        self.assertEqual(self._status("nm000001")["status"], "failed")
        self.assertEqual(self._status("nm000003")["status"], "failed")

    def test_done_is_reachable_but_never_swept_up_by_all(self):
        # A run where anything converted is marked `done`, so a recording that
        # failed for a retryable reason is stranded in a `done` row (#1113).
        # Requeue must be able to reach it -- but `all` must NOT include it, or a
        # routine recovery would re-convert the entire archive.
        mark_done(self.conn, "nm000003", "v1")
        self.assertEqual(self._status("nm000003")["status"], "done")

        requeue(self.conn, ("failed", "data_failed"), execute=True)
        self.assertEqual(self._status("nm000003")["status"], "done", "`all` must not touch done")

        requeue(self.conn, ("done",), dataset_id="nm000003", execute=True)
        self.assertEqual(self._status("nm000003")["status"], "pending")

    def test_healthy_jobs_are_never_touched(self):
        before = self._status("nm000003")["attempts"]
        requeue(self.conn, ("failed", "data_failed"), execute=True)
        self.assertEqual(self._status("nm000003")["status"], "pending")
        self.assertEqual(self._status("nm000003")["attempts"], before)

    def test_requeued_jobs_are_immediately_claimable(self):
        # next_retry_at must clear, or a requeued job sits behind a backoff that
        # was set when it last failed.
        requeue(self.conn, ("failed",), execute=True)
        claimed = set()
        while (row := claim_next(self.conn)) is not None:
            claimed.add(row["dataset_id"])
        self.assertIn("nm000001", claimed)

    def test_requeueing_nothing_is_not_an_error(self):
        self.assertEqual(requeue(self.conn, ("failed",), dataset_id="nope"), [])


class UnlistedSweepTest(unittest.TestCase):
    """Datasets the catalog stops listing must stop being converted (#1048).

    Withdrawn datasets sat `pending` forever: every run cloned them, failed on
    content that is 0-byte by design, and wrote failure lines. They vanish from
    `GET /datasets` on withdrawal, so reconcile never sees them again and its
    add-and-update-only logic left the rows untouched.
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.conn = connect(os.path.join(self._tmp.name, "q.db"))
        reconcile(self.conn, [("nm000001", "1.0.0"), ("on000002", "1.0.0")], 3600)

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def status(self, dataset_id):
        r = self.conn.execute(
            "SELECT status FROM jobs WHERE dataset_id=?", (dataset_id,)
        ).fetchone()
        return r["status"] if r else None

    def test_absent_dataset_is_parked(self):
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600, listing_complete=True)
        self.assertEqual(res["unlisted"], 1)
        self.assertEqual(self.status("on000002"), "unlisted")
        self.assertEqual(self.status("nm000001"), "pending")

    def test_parked_dataset_is_never_claimed(self):
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600, listing_complete=True)
        claimed = set()
        while (row := claim_next(self.conn)) is not None:
            claimed.add(row["dataset_id"])
        self.assertEqual(claimed, {"nm000001"})

    def test_partial_catalog_read_parks_nothing(self):
        """The guard that stops a truncated fetch from emptying the queue."""
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600, listing_complete=False)
        self.assertEqual(res["unlisted"], 0)
        self.assertEqual(self.status("on000002"), "pending")

    def test_relisted_dataset_returns_to_pending(self):
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600, listing_complete=True)
        self.assertEqual(self.status("on000002"), "unlisted")
        res = reconcile(
            self.conn,
            [("nm000001", "1.0.0"), ("on000002", "1.0.0")],
            3600,
            listing_complete=True,
        )
        self.assertEqual(res["unlisted"], 0)
        self.assertEqual(self.status("on000002"), "pending")

    def test_parking_preserves_converted_version(self):
        """Parked, not deleted: a dataset that comes back must not reconvert
        work we already have."""
        mark_done(self.conn, "on000002", "1.0.0")
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600, listing_complete=True)
        row = self.conn.execute(
            "SELECT converted_version FROM jobs WHERE dataset_id=?", ("on000002",)
        ).fetchone()
        self.assertEqual(row["converted_version"], "v1.0.0")

    def test_inprogress_row_is_left_to_its_converter(self):
        """A worker holds that row right now; its own completion decides."""
        claim_next(self.conn)  # nm000001, the older row
        claimed = claim_next(self.conn)
        self.assertEqual(claimed["dataset_id"], "on000002")
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600, listing_complete=True)
        self.assertEqual(res["unlisted"], 0)
        self.assertEqual(self.status("on000002"), "inprogress")

    def test_terminal_rows_are_parked_too(self):
        """A withdrawn dataset that already burned its retries still stops
        showing up in the failure listing."""
        mark_fail(self.conn, "on000002", "boom", max_attempts=1, backoff_base=1)
        self.assertEqual(self.status("on000002"), "failed")
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600, listing_complete=True)
        self.assertEqual(self.status("on000002"), "unlisted")

    def test_unrecognized_ids_are_counted_not_silently_dropped(self):
        """An ID the queue cannot parse never enters it. Counting that is the
        only way the log distinguishes it from an ordinary quiet run, where most
        rows are already `done` and `enqueued` is legitimately 0."""
        res = reconcile(
            self.conn,
            [("nm000001", "1.0.0"), ("NM000001", "1.0.0"), ("ds000117", "1.0.0")],
            3600,
        )
        self.assertEqual(res["rejected"], 2)

    def test_the_e2e_fixture_is_an_expected_skip_not_a_rejection(self):
        """nm099999 is deliberately never converted; counting it as rejected
        would put a permanent non-zero anomaly in every single run's summary."""
        res = reconcile(self.conn, [("nm000001", "1.0.0"), ("nm099999", "1.0.0")], 3600)
        self.assertEqual(res["rejected"], 0)

    def test_relisting_an_exhausted_row_restores_its_full_retry_budget(self):
        """A row that failed its way to terminal, was parked, and later came back
        must convert again -- not arrive one failure from terminal.

        The relist branch resets attempts/last_error/next_retry_at precisely so
        the row is not judged on failures that happened while the dataset was in
        a different state. Without that reset the dataset would go straight back
        to terminal on its next hiccup and silently stay unconverted.
        """
        mark_fail(self.conn, "on000002", "boom", max_attempts=1, backoff_base=1)
        self.assertEqual(self.status("on000002"), "failed")
        row = self.conn.execute(
            "SELECT attempts, last_error FROM jobs WHERE dataset_id='on000002'"
        ).fetchone()
        self.assertGreater(row["attempts"], 0)  # guard: the case is real
        self.assertIsNotNone(row["last_error"])

        reconcile(self.conn, [("nm000001", "1.0.0")], 3600, listing_complete=True)
        self.assertEqual(self.status("on000002"), "unlisted")

        reconcile(
            self.conn,
            [("nm000001", "1.0.0"), ("on000002", "1.0.0")],
            3600,
            listing_complete=True,
        )
        self.assertEqual(self.status("on000002"), "pending")
        back = self.conn.execute(
            "SELECT attempts, last_error, next_retry_at FROM jobs WHERE dataset_id='on000002'"
        ).fetchone()
        self.assertEqual(back["attempts"], 0)
        self.assertIsNone(back["last_error"])
        self.assertEqual(back["next_retry_at"], 0)


class EngineStampMigrationTest(unittest.TestCase):
    """#1172: the migration that must NOT requeue the archive.

    The production queue predates the `engine_version` column, so every one of
    its ~667 `done` rows arrives NULL. Reading NULL as "old engine" would put the
    whole archive back through conversion on the next cron tick; the migration
    therefore seeds them to the CURRENT version and leaves the genuinely stranded
    cohort to the targeted `backfill-dir-formats` sweep.
    """

    # The jobs table exactly as it stood before this change: a real pre-migration
    # database, not a stand-in for one.
    PRE_MIGRATION_SCHEMA = """
    CREATE TABLE IF NOT EXISTS jobs (
      dataset_id        TEXT PRIMARY KEY,
      latest_version    TEXT,
      converted_version TEXT,
      status            TEXT NOT NULL DEFAULT 'pending',
      attempts          INTEGER NOT NULL DEFAULT 0,
      last_error        TEXT,
      next_retry_at     INTEGER NOT NULL DEFAULT 0,
      enqueued_at       TEXT,
      updated_at        INTEGER NOT NULL DEFAULT 0
    );
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self._tmp.name, "old.db")
        old = sqlite3.connect(self.db)
        # WAL, like the live queue: `connect` sets it on every open, and
        # SWITCHING journal mode needs an exclusive lock that an already-WAL
        # database never asks for. Without this the fixture would make two
        # concurrent opens collide on the pragma rather than on the migration.
        old.execute("PRAGMA journal_mode=WAL")
        old.executescript(self.PRE_MIGRATION_SCHEMA)
        old.executemany(
            "INSERT INTO jobs(dataset_id, latest_version, converted_version, status,"
            " enqueued_at, updated_at) VALUES(?,?,?,?,?,?)",
            [
                ("nm000001", "v1.0.0", "v1.0.0", "done", "2026-01-01T00:00:00Z", 0),
                ("on000002", "v2.0.0", "v2.0.0", "done", "2026-01-01T00:00:01Z", 0),
                ("nm000003", "v1.0.0", None, "pending", "2026-01-01T00:00:02Z", 0),
            ],
        )
        old.commit()
        old.close()

    def tearDown(self):
        self._tmp.cleanup()

    def _open(self):
        """connect() with its one-time migration notice captured, not printed."""
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            conn = connect(self.db)
        return conn, buf.getvalue()

    def stamps(self, conn):
        return {
            r["dataset_id"]: r["engine_version"]
            for r in conn.execute("SELECT dataset_id, engine_version FROM jobs")
        }

    def test_the_pre_migration_db_really_lacks_the_column(self):
        # Guard on the fixture itself: if this ever passes trivially, every other
        # assertion in this class is testing nothing.
        raw = sqlite3.connect(self.db)
        cols = {r[1] for r in raw.execute("PRAGMA table_info(jobs)")}
        raw.close()
        self.assertNotIn("engine_version", cols)

    def test_connect_adds_the_column_and_seeds_the_done_rows_to_current(self):
        conn, _ = self._open()
        self.addCleanup(conn.close)
        self.assertEqual(
            self.stamps(conn),
            {
                "nm000001": ZARR_ENGINE_VERSION,
                "on000002": ZARR_ENGINE_VERSION,
                # Pending: nothing has converted it, so it has nothing to
                # declare. `mark_done` stamps it when it actually converts.
                "nm000003": None,
            },
        )

    def test_a_pending_row_is_not_seeded(self):
        """The seed runs on every connect, so it must match only what it means.

        Seeding every NULL row would re-fire forever: `reconcile` INSERTs new
        rows with no stamp, so the next process would "seed" them, print a
        migration notice on a routine tick, and take a write lock inside the
        drain's `next` loop.
        """
        conn, _ = self._open()
        self.addCleanup(conn.close)
        reconcile(conn, [("nm000009", "v1.0.0")], 3600)
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            self.assertEqual(migrate_schema(conn), 0)
        self.assertEqual(buf.getvalue(), "")
        row = conn.execute("SELECT engine_version FROM jobs WHERE dataset_id='nm000009'").fetchone()
        self.assertIsNone(row["engine_version"])

    def test_the_migration_announces_itself(self):
        # The single most consequential thing this file does to a live queue is
        # declare rows current instead of requeuing them. It must leave a trace
        # in the cron log.
        _, notice = self._open()
        self.assertIn("2 pre-existing row(s)", notice)
        self.assertIn("engine_version", notice)

    def test_migrated_rows_are_not_requeued_by_the_next_reconcile(self):
        """The whole point: no mass reconversion on the first post-upgrade run."""
        conn, _ = self._open()
        self.addCleanup(conn.close)
        res = reconcile(conn, [("nm000001", "v1.0.0"), ("on000002", "v2.0.0")], 3600)
        self.assertEqual(res["enqueued"], 0)
        self.assertEqual(res["engine_stale"], 0)
        self.assertEqual(res["engine_requeued"], 0)
        statuses = {
            r["dataset_id"]: r["status"]
            for r in conn.execute("SELECT dataset_id, status FROM jobs")
        }
        self.assertEqual(statuses["nm000001"], "done")
        self.assertEqual(statuses["on000002"], "done")

    def test_a_crash_between_the_alter_and_the_seed_is_recovered(self):
        """The window that made the seed unconditional.

        SQLite makes `ALTER TABLE ... ADD COLUMN` durable the moment it runs,
        before the seeding UPDATE that follows commits. An OOM kill in between --
        this box's documented history (#1110) -- leaves the column present and
        every row NULL. A `column exists -> return 0` guard would then see a
        migrated schema forever, never seed, and leave those rows permanently
        invisible to every future engine bump, with nothing in any log saying so.

        This constructs exactly that state and asserts the next connect repairs
        it.
        """
        crashed = sqlite3.connect(self.db)
        crashed.execute("ALTER TABLE jobs ADD COLUMN engine_version TEXT")
        crashed.commit()  # the ALTER lands; the seed never ran
        crashed.close()

        raw = sqlite3.connect(self.db)
        raw.row_factory = sqlite3.Row
        self.assertIn("engine_version", {r["name"] for r in raw.execute("PRAGMA table_info(jobs)")})
        self.assertEqual(
            [r["engine_version"] for r in raw.execute("SELECT engine_version FROM jobs")],
            [None, None, None],
            "guard: the crashed state must really be column-present/all-NULL",
        )
        raw.close()

        conn, notice = self._open()
        self.addCleanup(conn.close)
        self.assertEqual(
            self.stamps(conn),
            {
                "nm000001": ZARR_ENGINE_VERSION,
                "on000002": ZARR_ENGINE_VERSION,
                "nm000003": None,
            },
        )
        self.assertIn("2 pre-existing row(s)", notice)

    def test_a_lost_alter_race_does_not_raise(self):
        """Two processes may legitimately hold this DB at once.

        `--requeue` and `--backfill-dir-formats` are documented as safe to run
        while a drain holds the flock, so two processes can both read "no
        column" and both attempt the ALTER. The loser used to take an uncaught
        OperationalError -- and if the loser is the cron's `reconcile`, the whole
        tick aborts and nothing is enqueued.
        """
        winner, _ = self._open()  # adds the column and seeds
        self.addCleanup(winner.close)
        # A connection that read the schema BEFORE the winner ran: its PRAGMA
        # said "no column", so it will attempt the ALTER and lose.
        loser = sqlite3.connect(self.db)
        loser.row_factory = sqlite3.Row
        self.addCleanup(loser.close)
        with self.assertRaises(sqlite3.OperationalError) as raised:
            loser.execute("ALTER TABLE jobs ADD COLUMN engine_version TEXT")
        self.assertIn("duplicate column", str(raised.exception).lower())
        # migrate_schema swallows exactly that error and proceeds to the seed.
        self.assertEqual(migrate_schema(loser), 0)

    def test_a_real_schema_error_still_raises(self):
        # The duplicate-column tolerance must not become a blanket
        # "ignore OperationalError", or a genuinely broken schema converts
        # silently against the wrong table.
        broken = sqlite3.connect(os.path.join(self._tmp.name, "broken.db"))
        broken.row_factory = sqlite3.Row
        self.addCleanup(broken.close)
        with self.assertRaises(sqlite3.OperationalError) as raised:
            migrate_schema(broken)  # no `jobs` table at all
        self.assertIn("no such table", str(raised.exception).lower())

    def test_two_racing_connects_both_succeed(self):
        """The race, driven for real through two threads on one file."""
        errors: list[BaseException] = []
        started = threading.Barrier(2)

        def open_and_migrate():
            try:
                started.wait(timeout=5)
                buf = io.StringIO()
                with contextlib.redirect_stderr(buf):
                    conn = connect(self.db)
                conn.close()
            except BaseException as exc:  # noqa: BLE001 - reported, not swallowed
                errors.append(exc)

        threads = [threading.Thread(target=open_and_migrate) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30)
        self.assertEqual([f"{type(e).__name__}: {e}" for e in errors], [])
        raw = sqlite3.connect(self.db)
        raw.row_factory = sqlite3.Row
        self.addCleanup(raw.close)
        done = [
            r["engine_version"]
            for r in raw.execute("SELECT engine_version FROM jobs WHERE status='done'")
        ]
        self.assertEqual(done, [ZARR_ENGINE_VERSION, ZARR_ENGINE_VERSION])

    def test_migration_is_idempotent(self):
        conn, _ = self._open()
        self.addCleanup(conn.close)
        self.assertEqual(migrate_schema(conn), 0)
        conn2, notice = self._open()
        self.addCleanup(conn2.close)
        self.assertEqual(notice, "")

    def test_a_fresh_db_has_the_column_and_seeds_nothing(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            conn = connect(os.path.join(tmp.name, "new.db"))
        self.addCleanup(conn.close)
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(jobs)")}
        self.assertIn("engine_version", cols)
        self.assertEqual(buf.getvalue(), "")


class PendingRetryTest(unittest.TestCase):
    """A `done` dataset that still owes recordings gets re-queued on its own
    (nemarOrg/nemar-cli#1197).

    Before this, a run that converted SOMETHING returned 0, the row went `done`,
    and any recording that had failed for an infra reason was never looked at
    again: on008083 lost five that way, and from outside they were
    indistinguishable from "still generating" forever. The converter now lists
    them in index.json's `pending` and reports the count; this is the half that
    acts on it.
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.conn = connect(os.path.join(self._tmp.name, "q.db"))
        reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        claim_next(self.conn)

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def row(self):
        return self.conn.execute(
            "SELECT status, pending_count, retry_round, next_retry_at FROM jobs"
            " WHERE dataset_id='nm000001'"
        ).fetchone()

    def due_now(self):
        """Make the row's backoff elapsed, so reconcile's decision is about the
        POLICY and not about waiting an hour in a test."""
        self.conn.execute("UPDATE jobs SET next_retry_at=0 WHERE dataset_id='nm000001'")
        self.conn.commit()

    def test_a_clean_run_records_nothing_outstanding(self):
        mark_done(self.conn, "nm000001", "1.0.0")
        row = self.row()
        self.assertEqual(row["status"], "done")
        self.assertEqual(row["pending_count"], 0)
        self.assertEqual(row["retry_round"], 0)
        self.assertEqual(row["next_retry_at"], 0)
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        self.assertEqual(res["enqueued"], 0)
        self.assertEqual(res["pending_outstanding"], 0)

    def test_pending_recordings_stamp_a_round_and_a_backoff(self):
        before = int(time.time())
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=5)
        row = self.row()
        self.assertEqual(row["status"], "done", "what converted is still served")
        self.assertEqual(row["pending_count"], 5)
        self.assertEqual(row["retry_round"], 1)
        self.assertGreaterEqual(row["next_retry_at"], before + PENDING_BACKOFF_SECONDS[0])

    def test_reconcile_waits_for_the_backoff(self):
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=5)
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        # Counted as outstanding, but NOT re-queued: the hour has not passed.
        self.assertEqual(res["pending_outstanding"], 1)
        self.assertEqual(res["pending_requeued"], 0)
        self.assertEqual(self.row()["status"], "done")

    def test_reconcile_requeues_once_the_backoff_elapses(self):
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=5)
        self.due_now()
        res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
        self.assertEqual(res["pending_requeued"], 1)
        self.assertEqual(res["enqueued"], 1)
        self.assertEqual(self.row()["status"], "pending")

    def test_the_backoff_grows_with_the_round(self):
        self.assertEqual(
            [pending_backoff_seconds(n) for n in (1, 2, 3, 4)],
            [3600, 6 * 3600, 24 * 3600, 7 * 86400],
        )
        # Past the table it holds at weekly rather than growing without bound.
        self.assertEqual(pending_backoff_seconds(99), PENDING_BACKOFF_SECONDS[-1])
        # And a round of 0 (never retried) still yields the first entry.
        self.assertEqual(pending_backoff_seconds(0), PENDING_BACKOFF_SECONDS[0])

    def test_rounds_accumulate_across_conversions(self):
        for expected in (1, 2, 3):
            mark_done(self.conn, "nm000001", "1.0.0", pending_count=1)
            self.assertEqual(self.row()["retry_round"], expected)
            self.due_now()
            reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
            claim_next(self.conn)

    def test_exhaustion_stops_consuming_the_queue(self):
        for _ in range(PENDING_MAX_ROUNDS):
            mark_done(self.conn, "nm000001", "1.0.0", pending_count=1)
            self.due_now()
            res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
            if self.row()["status"] == "pending":
                claim_next(self.conn)
        self.assertEqual(self.row()["retry_round"], PENDING_MAX_ROUNDS)
        # The last reconcile of the loop already refused to requeue.
        self.assertEqual(res["pending_requeued"], 0)
        self.assertEqual(res["pending_exhausted"], 1)
        self.assertEqual(self.row()["status"], "done")

    def test_a_clean_run_resets_the_round(self):
        # A dataset that succeeds after bad rounds must not be one round from
        # exhaustion the next time something transient happens to it.
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=3)
        self.assertEqual(self.row()["retry_round"], 1)
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=0)
        self.assertEqual(self.row()["retry_round"], 0)
        self.assertEqual(self.row()["pending_count"], 0)

    def test_a_new_version_wins_over_the_pending_backoff(self):
        # A newer snapshot re-converts everything anyway, so it must not be held
        # back by a pending backoff from the previous one.
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=5)
        res = reconcile(self.conn, [("nm000001", "1.1.0")], 3600)
        self.assertEqual(res["enqueued"], 1)
        self.assertEqual(res["pending_requeued"], 0)
        self.assertEqual(self.row()["status"], "pending")

    def test_the_engine_bump_guard_does_not_block_a_pending_requeue(self):
        # A pending requeue is ordinary unfinished work on the CURRENT engine.
        # Blocking it behind an unacknowledged engine bump would strand exactly
        # the recordings this mechanism exists to recover.
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=2)
        self.due_now()
        res = reconcile(
            self.conn,
            [("nm000001", "1.0.0")],
            3600,
            engine_version="99",
            engine_requeue_limit=0,
        )
        self.assertEqual(res["pending_requeued"], 1)
        self.assertEqual(self.row()["status"], "pending")

    def test_not_attempted_pendings_do_not_spend_a_round(self):
        """A recording nothing has tried yet must not cost an exhaustion round.

        A dataset too large to finish in one run reports pendings every time. If
        those advanced `retry_round`, five runs would exhaust it and it would
        look permanently broken while nothing had ever actually failed.
        """
        before = int(time.time())
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=4, not_attempted_count=4)
        row = self.row()
        self.assertEqual(row["pending_count"], 4)
        self.assertEqual(row["retry_round"], 0, "no round spent")
        # Re-queued at the SHORTEST delay rather than the round-1 backoff, which
        # here happen to be the same number -- so assert the round, above, too.
        self.assertGreaterEqual(row["next_retry_at"], before + PENDING_BACKOFF_SECONDS[0])

    def test_not_attempted_pendings_never_exhaust(self):
        for _ in range(PENDING_MAX_ROUNDS + 3):
            mark_done(self.conn, "nm000001", "1.0.0", pending_count=2, not_attempted_count=2)
            self.due_now()
            res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
            self.assertEqual(res["pending_requeued"], 1)
            self.assertEqual(res["pending_exhausted"], 0)
            claim_next(self.conn)
        self.assertEqual(self.row()["retry_round"], 0)

    def test_a_mixed_batch_spends_a_round(self):
        # One genuinely failing recording alongside three untried ones: something
        # HAS failed, so the backoff applies.
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=4, not_attempted_count=3)
        self.assertEqual(self.row()["retry_round"], 1)
        self.assertEqual(self.row()["pending_count"], 4)

    def test_only_attempted_pendings_drive_exhaustion(self):
        for _ in range(PENDING_MAX_ROUNDS):
            mark_done(self.conn, "nm000001", "1.0.0", pending_count=3, not_attempted_count=2)
            self.due_now()
            res = reconcile(self.conn, [("nm000001", "1.0.0")], 3600)
            if self.row()["status"] == "pending":
                claim_next(self.conn)
        self.assertEqual(self.row()["retry_round"], PENDING_MAX_ROUNDS)
        self.assertEqual(res["pending_exhausted"], 1)

    def test_not_attempted_is_clamped_to_pending(self):
        # A converter bug must not be able to make the attempted count negative,
        # which would silently turn a failing dataset into a never-exhausting one.
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=2, not_attempted_count=9)
        self.assertEqual(self.row()["pending_count"], 2)
        self.assertEqual(self.row()["retry_round"], 0)
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=2, not_attempted_count=-5)
        self.assertEqual(self.row()["retry_round"], 1, "negative reads as zero untried")

    def test_a_clean_run_still_clears_a_not_attempted_backlog(self):
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=3, not_attempted_count=3)
        self.assertEqual(self.row()["pending_count"], 3)
        mark_done(self.conn, "nm000001", "1.0.0", pending_count=0)
        self.assertEqual(self.row()["pending_count"], 0)
        self.assertEqual(self.row()["next_retry_at"], 0)

    def test_the_cli_passes_both_counts_through(self):
        # hallu-zarr.sh forwards both; a flag the parser accepts but never threads
        # would leave every other test in this class green.
        db = os.path.join(self._tmp.name, "q.db")
        argv = [
            "zarr_queue.py",
            "--db",
            db,
            "done",
            "nm000001",
            "1.0.0",
            "--pending-count",
            "5",
            "--not-attempted-count",
            "5",
        ]
        saved, sys.argv = sys.argv, argv
        try:
            self.assertEqual(main(), 0)
        finally:
            sys.argv = saved
        self.assertEqual(self.row()["pending_count"], 5)
        self.assertEqual(self.row()["retry_round"], 0, "all untried: no round spent")

    def test_the_cli_passes_the_pending_count_through(self):
        # `hallu-zarr.sh` reaches this via `qpy done <id> <ver> --pending-count N`,
        # so drive the real argument parser: a flag the parser accepts but never
        # threads to mark_done would leave every other test in this class green.
        db = os.path.join(self._tmp.name, "q.db")
        argv = [
            "zarr_queue.py",
            "--db",
            db,
            "done",
            "nm000001",
            "1.0.0",
            "--pending-count",
            "4",
        ]
        saved, sys.argv = sys.argv, argv
        try:
            rc = main()
        finally:
            sys.argv = saved
        self.assertEqual(rc, 0)
        self.assertEqual(self.row()["pending_count"], 4)
        self.assertEqual(self.row()["retry_round"], 1)


class PendingColumnMigrationTest(unittest.TestCase):
    """The pending columns land on a table that already exists in production, so
    they arrive by ALTER, not by CREATE TABLE (same reason `engine_version` did).
    A NULL-defaulting column would make every pre-existing `done` row look
    outstanding on the first reconcile after deploy and re-queue the archive."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self._tmp.name, "old.db")

    def tearDown(self):
        self._tmp.cleanup()

    def legacy_db(self):
        """A `jobs` table as it existed before #1197 -- with engine_version, since
        that migration already shipped, but without the pending columns."""
        conn = sqlite3.connect(self.path)
        conn.executescript(
            """
            CREATE TABLE jobs (
              dataset_id TEXT PRIMARY KEY, latest_version TEXT,
              converted_version TEXT, status TEXT NOT NULL DEFAULT 'pending',
              attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
              next_retry_at INTEGER NOT NULL DEFAULT 0, enqueued_at TEXT,
              updated_at INTEGER NOT NULL DEFAULT 0, engine_version TEXT
            );
            INSERT INTO jobs(dataset_id, latest_version, converted_version, status,
                             engine_version)
            VALUES('nm000001', 'v1.0.0', 'v1.0.0', 'done', ?);
            """.replace("?", f"'{ZARR_ENGINE_VERSION}'")
        )
        conn.commit()
        conn.close()

    def test_the_columns_are_added_and_default_to_zero(self):
        self.legacy_db()
        conn = connect(self.path)
        try:
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(jobs)")}
            self.assertIn("pending_count", cols)
            self.assertIn("retry_round", cols)
            row = conn.execute(
                "SELECT pending_count, retry_round FROM jobs WHERE dataset_id='nm000001'"
            ).fetchone()
            self.assertEqual((row["pending_count"], row["retry_round"]), (0, 0))
        finally:
            conn.close()

    def test_a_migrated_row_is_not_requeued(self):
        self.legacy_db()
        conn = connect(self.path)
        try:
            res = reconcile(conn, [("nm000001", "v1.0.0")], 3600)
            self.assertEqual(res["enqueued"], 0)
            self.assertEqual(res["pending_outstanding"], 0)
        finally:
            conn.close()

    def test_migration_is_idempotent(self):
        self.legacy_db()
        for _ in range(3):
            conn = connect(self.path)
            self.assertEqual(migrate_schema(conn), 0)
            conn.close()


class EngineStampRequeueTest(unittest.TestCase):
    """#1172: a widened engine reaches the back catalog through the stamp.

    An engine upgrade bumps no dataset version, so before this the version
    comparison in `reconcile` was the only requeue trigger and every
    already-converted dataset stayed on the rules it was converted under.
    """

    OLD_ENGINE = "1"

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.conn = connect(os.path.join(self._tmp.name, "q.db"))
        reconcile(self.conn, [("nm000001", "v1.0.0")], 3600)
        claim_next(self.conn)

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def row(self, dataset_id="nm000001"):
        return self.conn.execute(
            "SELECT status, latest_version, converted_version, engine_version, attempts"
            " FROM jobs WHERE dataset_id=?",
            (dataset_id,),
        ).fetchone()

    def test_done_stamps_the_current_engine(self):
        mark_done(self.conn, "nm000001", "v1.0.0")
        self.assertEqual(self.row()["engine_version"], ZARR_ENGINE_VERSION)

    def test_a_stale_stamp_requeues_at_the_same_version(self):
        mark_done(self.conn, "nm000001", "v1.0.0", engine_version=self.OLD_ENGINE)
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600)
        self.assertEqual(res["enqueued"], 1)
        self.assertEqual(res["engine_stale"], 1)
        self.assertEqual(res["engine_requeued"], 1)
        self.assertEqual(self.row()["status"], "pending")

    def test_a_current_stamp_is_left_alone(self):
        mark_done(self.conn, "nm000001", "v1.0.0")
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600)
        self.assertEqual((res["enqueued"], res["engine_stale"]), (0, 0))
        self.assertEqual(self.row()["status"], "done")

    def test_the_guard_flag_suppresses_the_requeue_but_still_counts_it(self):
        # `--no-engine-requeue` exists so the cost of a bump can be read off a
        # run before it is paid; a suppressed requeue that also reported zero
        # would make the flag useless.
        mark_done(self.conn, "nm000001", "v1.0.0", engine_version=self.OLD_ENGINE)
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600, engine_requeue=False)
        self.assertEqual(res["engine_stale"], 1)
        self.assertEqual(res["engine_requeued"], 0)
        self.assertEqual(res["enqueued"], 0)
        self.assertEqual(self.row()["status"], "done")

    def test_a_null_stamp_is_never_stale(self):
        """Fail-safe: a NULL that escaped the migration must not requeue.

        `migrate_schema` seeds every pre-existing row, so this should be
        unreachable -- which is exactly why the behavior needs pinning. If a
        NULL ever does appear (an older driver writing into a migrated DB, a
        hand-edited row), the wrong reading of it re-converts the entire archive.
        """
        mark_done(self.conn, "nm000001", "v1.0.0")
        self.conn.execute("UPDATE jobs SET engine_version=NULL WHERE dataset_id='nm000001'")
        self.conn.commit()
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600)
        self.assertEqual((res["enqueued"], res["engine_stale"]), (0, 0))
        self.assertEqual(self.row()["status"], "done")

    def test_a_version_change_still_requeues_and_is_not_double_counted(self):
        # A row with both a new version and a stale stamp would re-convert
        # anyway, so it is attributed to the version -- `engine_requeued` reports
        # the MARGINAL cost of a bump, not the overlap.
        mark_done(self.conn, "nm000001", "v1.0.0", engine_version=self.OLD_ENGINE)
        res = reconcile(self.conn, [("nm000001", "v2.0.0")], 3600)
        self.assertEqual(res["enqueued"], 1)
        self.assertEqual(res["engine_stale"], 1)
        self.assertEqual(res["engine_requeued"], 0)
        row = self.row()
        self.assertEqual(row["status"], "pending")
        self.assertEqual(row["latest_version"], "v2.0.0")

    def test_a_stamp_only_requeue_keeps_the_version_to_convert(self):
        # The drain reads `latest_version` off the claimed row; blanking it would
        # hand the converter an empty target.
        mark_done(self.conn, "nm000001", "v1.0.0", engine_version=self.OLD_ENGINE)
        reconcile(self.conn, [("nm000001", "")], 3600)
        row = self.row()
        self.assertEqual(row["status"], "pending")
        self.assertEqual(row["latest_version"], "v1.0.0")

    def test_the_requeued_row_converts_and_restamps_to_current(self):
        mark_done(self.conn, "nm000001", "v1.0.0", engine_version=self.OLD_ENGINE)
        reconcile(self.conn, [("nm000001", "v1.0.0")], 3600)
        claimed = claim_next(self.conn)
        self.assertEqual(claimed["dataset_id"], "nm000001")
        mark_done(self.conn, "nm000001", claimed["latest_version"])
        self.assertEqual(self.row()["engine_version"], ZARR_ENGINE_VERSION)
        # ... and the next reconcile is quiet again, so a bump requeues once.
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600)
        self.assertEqual((res["enqueued"], res["engine_stale"]), (0, 0))

    def test_engine_stale_counts_done_rows_only(self):
        # A failed row under an old engine is retried since #2292, but it is
        # reported as `failed_stale`, not `engine_stale`: the latter is what an
        # operator reads as the cost of a bump to the converted archive.
        mark_fail(
            self.conn,
            "nm000001",
            "unreadable",
            5,
            1800,
            deterministic=True,
            engine_version=self.OLD_ENGINE,
        )
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600)
        self.assertEqual((res["engine_stale"], res["engine_requeued"]), (0, 0))
        self.assertEqual((res["failed_stale"], res["failed_requeued"]), (1, 1))
        self.assertEqual(self.row()["status"], "pending")


class EngineBumpGuardTest(unittest.TestCase):
    """#1172: a merged engine bump must not land unattended.

    The Hallu cron self-deploys the driver every run (`setup()` resets the clone
    to origin/$DRIVER_REF), so merging a bump IS deploying it: the next hourly
    tick would reconcile with the new constant and re-queue the back catalog with
    nobody watching. The guard turns that into a deliberate second step.
    """

    OLD_ENGINE = "1"

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.conn = connect(os.path.join(self._tmp.name, "q.db"))
        self.ids = [f"nm{n:06d}" for n in range(1, 11)]
        reconcile(self.conn, [(i, "v1.0.0") for i in self.ids], 3600)
        for dataset_id in self.ids:
            claim_next(self.conn)
            mark_done(self.conn, dataset_id, "v1.0.0", engine_version=self.OLD_ENGINE)

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def catalog(self):
        return [(i, "v1.0.0") for i in self.ids]

    def statuses(self):
        return [
            r["status"] for r in self.conn.execute("SELECT status FROM jobs ORDER BY dataset_id")
        ]

    def test_a_bump_over_the_limit_requeues_nothing_at_all(self):
        # All-or-nothing: a partial requeue would split the archive across two
        # engines with no record of where the line fell, and the next run would
        # carry on regardless -- the very thing the guard prevents.
        res = reconcile(self.conn, self.catalog(), 3600, engine_requeue_limit=5)
        self.assertTrue(res["engine_requeue_blocked"])
        self.assertEqual(res["engine_requeued"], 0)
        self.assertEqual(res["engine_pending"], 10)
        self.assertEqual(res["enqueued"], 0)
        self.assertEqual(self.statuses(), ["done"] * 10)

    def test_the_block_still_reports_the_full_stale_count(self):
        res = reconcile(self.conn, self.catalog(), 3600, engine_requeue_limit=5)
        self.assertEqual(res["engine_stale"], 10)

    def test_an_ack_applies_the_whole_bump(self):
        res = reconcile(
            self.conn, self.catalog(), 3600, engine_requeue_limit=5, engine_requeue_ack=True
        )
        self.assertFalse(res["engine_requeue_blocked"])
        self.assertEqual(res["engine_requeued"], 10)
        self.assertEqual(res["enqueued"], 10)
        self.assertEqual(self.statuses(), ["pending"] * 10)

    def test_a_bump_at_or_under_the_limit_needs_no_ack(self):
        # The guard is for bumps, not for the handful of rows a hand-fixed stamp
        # or a rolled-back driver leaves behind.
        res = reconcile(self.conn, self.catalog(), 3600, engine_requeue_limit=10)
        self.assertFalse(res["engine_requeue_blocked"])
        self.assertEqual(res["engine_requeued"], 10)

    def test_no_limit_is_the_pure_default(self):
        res = reconcile(self.conn, self.catalog(), 3600)
        self.assertFalse(res["engine_requeue_blocked"])
        self.assertEqual(res["engine_requeued"], 10)

    def test_the_DEFAULT_limit_of_25_is_the_boundary(self):
        """The boundary AT the real default, rather than at an invented one.

        Every other test in this class passes `engine_requeue_limit=` explicitly,
        so `DEFAULT_ENGINE_REQUEUE_LIMIT` itself -- the value the CLI supplies and
        therefore the only one the cron ever uses -- was asserted nowhere.
        Changing 25 to 2500 would have left this class green and the guard
        useless.

        This calls `reconcile()` directly, passing the constant: it pins the
        <=/< boundary (25 requeues, 26 blocks). That the CLI actually SUPPLIES
        that constant is a separate fact, pinned by
        `test_the_cli_supplies_the_default_limit` below through the real parser --
        together they cover "the number is right" and "the number arrives".
        """
        self.assertEqual(DEFAULT_ENGINE_REQUEUE_LIMIT, 25)
        for count, expect_blocked in ((25, False), (26, True)):
            with self.subTest(stale=count):
                tmp = tempfile.TemporaryDirectory()
                self.addCleanup(tmp.cleanup)
                conn = connect(os.path.join(tmp.name, "q.db"))
                ids = [f"nm{n:06d}" for n in range(1, count + 1)]
                reconcile(conn, [(i, "v1.0.0") for i in ids], 3600)
                for dataset_id in ids:
                    claim_next(conn)
                    mark_done(conn, dataset_id, "v1.0.0", engine_version=self.OLD_ENGINE)
                res = reconcile(
                    conn,
                    [(i, "v1.0.0") for i in ids],
                    3600,
                    engine_requeue_limit=DEFAULT_ENGINE_REQUEUE_LIMIT,
                )
                self.assertEqual(res["engine_stale"], count)
                self.assertIs(res["engine_requeue_blocked"], expect_blocked)
                self.assertEqual(res["engine_requeued"], 0 if expect_blocked else count)
                conn.close()

    def test_the_cli_supplies_the_default_limit(self):
        """The guard's floor as the CRON gets it: parsed, with no override.

        `hallu-zarr.sh` passes `--engine-requeue-limit "$ENGINE_REQUEUE_LIMIT"`,
        but the parser's default is what applies whenever anyone runs `reconcile`
        by hand -- and it is the only place the constant becomes an argument.
        Comparing the constant to itself would assert nothing; this drives the
        real `argparse` parser and reads the value off the parsed namespace.
        """
        args = build_parser().parse_args(["--db", "/tmp/x.db", "reconcile"])
        self.assertEqual(args.engine_requeue_limit, 25)
        self.assertEqual(args.engine_requeue_limit, DEFAULT_ENGINE_REQUEUE_LIMIT)
        # `0` spells "no guard" on a CLI where None cannot be typed, so the
        # default must be a real, positive floor rather than the disabled value.
        self.assertGreater(args.engine_requeue_limit, 0)
        # And an explicit override still wins, which is how the cron passes it.
        override = build_parser().parse_args(
            ["--db", "/tmp/x.db", "reconcile", "--engine-requeue-limit", "3"]
        )
        self.assertEqual(override.engine_requeue_limit, 3)

    def test_the_cli_defaults_the_pending_counts_to_zero(self):
        # The same class of fact for `done`: a run that reports nothing
        # outstanding must not accidentally arm a retry.
        args = build_parser().parse_args(["--db", "/tmp/x.db", "done", "nm000001", "v1.0.0"])
        self.assertEqual(args.pending_count, 0)
        self.assertEqual(args.not_attempted_count, 0)

    def test_a_blocked_bump_does_not_stop_ordinary_work(self):
        """The guard is scoped to the stamp-only requeues, deliberately.

        A guard that stopped genuinely new datasets converting would be a worse
        failure than the unattended requeue it prevents.
        """
        catalog = self.catalog() + [("nm000042", "v1.0.0")]  # brand new
        catalog[0] = (self.ids[0], "v2.0.0")  # and one real version bump
        res = reconcile(self.conn, catalog, 3600, engine_requeue_limit=5)
        self.assertTrue(res["engine_requeue_blocked"])
        self.assertEqual(res["enqueued"], 2)  # the new row + the version bump
        self.assertEqual(res["engine_requeued"], 0)
        row = self.conn.execute(
            "SELECT status FROM jobs WHERE dataset_id=?", (self.ids[0],)
        ).fetchone()
        self.assertEqual(row["status"], "pending")
        self.assertEqual(
            self.conn.execute("SELECT status FROM jobs WHERE dataset_id='nm000042'").fetchone()[
                "status"
            ],
            "pending",
        )
        # ... and every other stamp-stale row is untouched.
        self.assertEqual(
            [
                r["status"]
                for r in self.conn.execute(
                    "SELECT status FROM jobs WHERE dataset_id IN ('nm000002','nm000003','nm000004')"
                )
            ],
            ["done", "done", "done"],
        )

    def test_a_blocked_run_leaves_the_next_run_free_to_apply(self):
        # Blocking must be a pause, not a state change: the same bump has to be
        # applyable by the acknowledged run that follows.
        reconcile(self.conn, self.catalog(), 3600, engine_requeue_limit=5)
        res = reconcile(
            self.conn, self.catalog(), 3600, engine_requeue_limit=5, engine_requeue_ack=True
        )
        self.assertEqual(res["engine_requeued"], 10)
        self.assertEqual(self.statuses(), ["pending"] * 10)

    def test_the_suppression_flag_reports_nothing_pending(self):
        # --no-engine-requeue is a deliberate "don't", not a blocked "can't", so
        # it must not read as a bump awaiting acknowledgment.
        res = reconcile(
            self.conn, self.catalog(), 3600, engine_requeue=False, engine_requeue_limit=5
        )
        self.assertFalse(res["engine_requeue_blocked"])
        self.assertEqual(res["engine_pending"], 0)
        self.assertEqual(res["engine_stale"], 10)
        self.assertEqual(self.statuses(), ["done"] * 10)


class DirFormatDetectionTest(unittest.TestCase):
    """#1172: which datasets the one-off sweep considers, and what it looks for.

    The detectors themselves are imported from `generate_zarr` rather than
    restated, so these assert the wiring and the exclusions that matter here --
    not a second copy of the format rules.
    """

    def test_meg_and_ieeg_are_the_carriers(self):
        for modalities in ("meg", "ieeg", "anat,meg", "beh,ieeg", "eeg,meg", "MEG"):
            self.assertTrue(may_carry_dir_formats(modalities), modalities)
        for modalities in ("eeg", "emg", "beh,eeg", "anat,eeg,func"):
            self.assertFalse(may_carry_dir_formats(modalities), modalities)

    def test_an_unknown_modality_is_probed_not_skipped(self):
        # A catalog row with no modalities is what an un-backfilled OpenNeuro
        # import looks like (nemar-cli#512) -- exactly the under-described shape
        # this sweep exists to find, so it must not be filtered out.
        self.assertTrue(may_carry_dir_formats(""))
        self.assertTrue(may_carry_dir_formats(None))
        self.assertTrue(may_carry_dir_formats("  ,  "))

    def test_directory_recordings_are_found_from_their_member_files(self):
        paths = {
            "sub-01/ieeg/sub-01_task-x_ieeg.mefd/c1.timd/c1-000000.segd/c1.tdat",
            "sub-02/meg/sub-02_task-y_meg.ds/sub-02_task-y_meg.meg4",
            "sub-03/meg/sub-03_task-z_meg/c,rfDC",
            "sub-03/meg/sub-03_task-z_meg/config",
            "sub-04/eeg/sub-04_task-w_eeg.set",
            "participants.tsv",
        }
        self.assertEqual(
            dir_format_recordings(paths),
            {
                "sub-01/ieeg/sub-01_task-x_ieeg.mefd",
                "sub-02/meg/sub-02_task-y_meg.ds",
                "sub-03/meg/sub-03_task-z_meg",
            },
        )

    def test_a_bare_config_file_is_not_a_bti_recording(self):
        # `.datalad/config` exists in virtually every dataset here; treating
        # `config` alone as the marker would report every repo as a stranded
        # BTi recording and requeue the archive.
        self.assertEqual(
            dir_format_recordings({".datalad/config", "dataset_description.json"}), set()
        )

    def test_excluded_trees_are_not_counted_as_missing(self):
        # The converter would not build these either (ADR 0027), so a dataset is
        # not stranded for lacking them.
        paths = {
            "derivatives/pipe/sub-01/meg/sub-01_task-x_meg.ds/x.meg4",
            "sourcedata/sub-01/ieeg/sub-01_task-x_ieeg.mefd/c1.timd/c1.tdat",
            "code/demo_meg.ds/x.meg4",
        }
        self.assertEqual(dir_format_recordings(paths), set())


class BackfillClassificationTest(unittest.TestCase):
    """#1172: is this dataset stranded, and on what evidence."""

    MEFD = "sub-01/ieeg/sub-01_task-x_ieeg.mefd"
    PATHS = {
        f"{MEFD}/c1.timd/c1-000000.segd/c1.tdat",
        "sub-01/eeg/sub-01_task-x_eeg.set",
        "participants.tsv",
    }

    ZARR = "sub-01/ieeg/sub-01_task-x_ieeg.zarr"

    def index(self, stores, failures=None):
        failures = failures or []
        return {
            "dataset_id": "on004696",
            "format": "nemar-zarr-index",
            "store_count": len(stores),
            "stores": stores,
            "failure_count": len(failures),
            "failures": failures,
        }

    def test_a_recorded_failure_is_not_a_discovery_miss(self):
        """The precision rule, found by running the sweep against production.

        A directory recording listed in `failures` was SEEN by the converter: the
        pre-#1095 engine could not have put it there, since it did not recognize
        the directory as a recording at all. Counting it as missing re-queues
        datasets whose `.ds` recordings a current engine has already tried and
        rejected -- on005752 alone would have re-queued 471 CTF MEG recordings.
        """
        doc = self.index(
            [{"path": "sub-01/eeg/x.set", "zarr": "sub-01/eeg/x.zarr"}],
            failures=[{"path": self.MEFD, "zarr": self.ZARR, "code": "unreadable"}],
        )
        got = classify_backfill("on004696", doc, self.PATHS)
        self.assertFalse(got["affected"], "a known failure is #1113's problem, not this one")
        self.assertEqual(got["reason"], "served")
        self.assertEqual(got["missing"], [])
        self.assertEqual(got["known_failed"], [self.MEFD])

    def test_the_two_buckets_are_reported_separately(self):
        # A dataset can have both, and the report must not merge them: one is
        # this sweep's business and the other is not.
        other = "sub-02/meg/sub-02_task-y_meg.ds"
        paths = set(self.PATHS) | {f"{other}/sub-02_task-y_meg.meg4"}
        doc = self.index(
            [{"path": "sub-01/eeg/x.set", "zarr": "sub-01/eeg/x.zarr"}],
            failures=[{"path": other, "zarr": "sub-02/meg/sub-02_task-y_meg.zarr"}],
        )
        unseen, failed = partition_dir_format_recordings(paths, doc)
        self.assertEqual(unseen, [self.MEFD])
        self.assertEqual(failed, [other])
        got = classify_backfill("on004696", doc, paths)
        self.assertTrue(got["affected"])
        self.assertEqual(got["reason"], "dir_stores_missing")

    def test_a_served_recording_is_in_neither_bucket(self):
        doc = self.index([{"path": self.MEFD, "zarr": self.ZARR}])
        self.assertEqual(partition_dir_format_recordings(self.PATHS, doc), ([], []))

    def test_a_failure_matched_by_its_zarr_rel_path_alone_still_counts(self):
        doc = self.index(
            [{"path": "sub-01/eeg/x.set", "zarr": "sub-01/eeg/x.zarr"}],
            failures=[{"zarr": self.ZARR}],
        )
        self.assertEqual(partition_dir_format_recordings(self.PATHS, doc), ([], [self.MEFD]))

    def test_index_failure_keys_reads_the_failures_list(self):
        paths, rels = index_failure_keys(
            {"failures": [{"path": "a.ds", "zarr": "a.zarr"}, "junk", {}]}
        )
        self.assertEqual(paths, {"a.ds"})
        self.assertEqual(rels, {"a.zarr"})
        self.assertEqual(index_failure_keys(None), (set(), set()))
        self.assertEqual(index_failure_keys({"stores": [{"path": "a.ds"}]}), (set(), set()))

    def test_an_empty_index_stays_affected_even_with_recorded_failures(self):
        # store_count 0 is decisive on its own; the failure list only refines
        # which recordings are named as unseen.
        doc = self.index([], failures=[{"path": self.MEFD, "zarr": self.ZARR}])
        got = classify_backfill("on004696", doc, self.PATHS)
        self.assertTrue(got["affected"])
        self.assertEqual(got["reason"], "empty_index")
        self.assertEqual(got["missing"], [])
        self.assertEqual(got["known_failed"], [self.MEFD])

    def test_no_published_index_at_all(self):
        got = classify_backfill("on004696", None)
        self.assertTrue(got["affected"])
        self.assertEqual(got["reason"], "index_missing")

    def test_the_reference_case_empty_index(self):
        # on004696 as observed: store_count 0, failure_count 0 -- the pre-#1095
        # engine saw the `.mefd` directories as nothing at all, so they landed in
        # neither list and the run was marked done.
        got = classify_backfill("on004696", self.index([]), self.PATHS)
        self.assertTrue(got["affected"])
        self.assertEqual(got["reason"], "empty_index")
        self.assertEqual(got["store_count"], 0)
        self.assertEqual(got["missing"], [self.MEFD])

    def test_an_empty_index_is_affected_even_without_a_probe(self):
        got = classify_backfill("on004696", self.index([]))
        self.assertTrue(got["affected"])
        self.assertEqual(got["reason"], "empty_index")
        self.assertEqual(got["missing"], [])

    def test_the_partial_case_some_stores_but_no_directory_store(self):
        # What rule (a) alone cannot see: an EEG store exists, so the index is
        # not empty, but the dataset's one `.mefd` recording was never converted.
        got = classify_backfill(
            "on004696",
            self.index(
                [
                    {
                        "path": "sub-01/eeg/sub-01_task-x_eeg.set",
                        "zarr": "sub-01/eeg/sub-01_task-x_eeg.zarr",
                    }
                ]
            ),
            self.PATHS,
        )
        self.assertTrue(got["affected"])
        self.assertEqual(got["reason"], "dir_stores_missing")
        self.assertEqual(got["missing"], [self.MEFD])

    def test_a_served_directory_recording_is_not_affected(self):
        got = classify_backfill(
            "on004696",
            self.index(
                [
                    {"path": self.MEFD, "zarr": "sub-01/ieeg/sub-01_task-x_ieeg.zarr"},
                    {
                        "path": "sub-01/eeg/sub-01_task-x_eeg.set",
                        "zarr": "sub-01/eeg/sub-01_task-x_eeg.zarr",
                    },
                ]
            ),
            self.PATHS,
        )
        self.assertFalse(got["affected"])
        self.assertEqual(got["reason"], "served")

    def test_a_store_matched_by_its_zarr_rel_path_alone_still_counts_as_served(self):
        # Either key identifies a store; a half-written entry must not be read
        # as a missing conversion and re-converted.
        got = classify_backfill(
            "on004696",
            self.index([{"zarr": "sub-01/ieeg/sub-01_task-x_ieeg.zarr"}]),
            self.PATHS,
        )
        self.assertFalse(got["affected"])

    def test_unprobed_is_reported_but_never_requeued(self):
        # `--no-probe` cannot rule out the partial case, and requeuing on an
        # unfinished check would re-convert datasets on no evidence.
        got = classify_backfill(
            "on004696",
            self.index([{"path": "sub-01/eeg/x.set", "zarr": "sub-01/eeg/x.zarr"}]),
        )
        self.assertFalse(got["affected"])
        self.assertEqual(got["reason"], "not_probed")

    def test_the_entries_outrank_a_disagreeing_store_count(self):
        # The viewer reads the entries, so judge the document by what it serves.
        doc = self.index([])
        doc["store_count"] = 7
        self.assertEqual(classify_backfill("on004696", doc)["store_count"], 0)

    def test_index_store_keys_tolerates_a_malformed_document(self):
        paths, rels = index_store_keys(
            {"stores": ["not-a-dict", {"path": "a.set"}, {"zarr": "b.zarr"}, {}]}
        )
        self.assertEqual(paths, {"a.set"})
        self.assertEqual(rels, {"b.zarr"})
        self.assertEqual(index_store_keys(None), (set(), set()))
        self.assertEqual(index_store_keys({}), (set(), set()))

    def test_missing_is_sorted_for_a_stable_report(self):
        paths = {
            "sub-02/meg/sub-02_meg.ds/x.meg4",
            "sub-01/ieeg/sub-01_ieeg.mefd/c1.timd/c1.tdat",
        }
        self.assertEqual(
            missing_dir_format_stores(paths, {"stores": []}),
            ["sub-01/ieeg/sub-01_ieeg.mefd", "sub-02/meg/sub-02_meg.ds"],
        )


class _CannedHTTPServer:
    """A real HTTP server on 127.0.0.1 serving scripted responses.

    Not a mock: the code under test makes genuine `urllib` calls over a genuine
    socket, and this decides only what comes BACK -- the same role a `respx`
    fixture plays for an HTTP client. It is the only way to exercise the retry
    classifier and the sweep's per-dataset error isolation without depending on
    api.nemar.org being sick in a particular way at test time.

    `routes` maps a path to either a list of (status, body) responses consumed
    one per request (so a flaky endpoint can be scripted), or a single one
    repeated. Requests are recorded so a test can assert how many attempts the
    retry actually made.
    """

    def __init__(self, routes: dict):
        self.routes = {p: (r if isinstance(r, list) else [r]) for p, r in routes.items()}
        self.requests: list[str] = []
        server = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                server.requests.append(self.path)
                scripted = server.routes.get(self.path.split("?")[0])
                if not scripted:
                    self.send_error(404, "no route")
                    return
                status, body = scripted[0] if len(scripted) == 1 else scripted.pop(0)
                if status >= 400:
                    self.send_error(status, "scripted")
                    return
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):  # keep the test output clean
                pass

        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        # An explicit poll_interval, not the 0.5s default: `shutdown()` waits out
        # one interval, which would otherwise add half a second to every test here.
        self._thread = threading.Thread(
            target=lambda: self._httpd.serve_forever(poll_interval=0.01), daemon=True
        )

    def __enter__(self):
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5)

    @property
    def base(self) -> str:
        host, port = self._httpd.server_address[:2]
        return f"http://{host}:{port}"

    def count(self, path: str) -> int:
        return sum(1 for p in self.requests if p.split("?")[0] == path)


class RetryClassificationTest(unittest.TestCase):
    """#1172: which failures are worth another attempt, and which are answers."""

    def test_a_transient_5xx_is_retried_until_it_succeeds(self):
        routes = {"/x.json": [(503, None), (503, None), (200, {"ok": True})]}
        with _CannedHTTPServer(routes) as srv:
            got = _get_json_retrying(f"{srv.base}/x.json", timeout=5, backoff=0)
            self.assertEqual(got, {"ok": True})
            self.assertEqual(srv.count("/x.json"), 3)

    def test_a_5xx_that_never_clears_raises_after_the_budget(self):
        with _CannedHTTPServer({"/x.json": (500, None)}) as srv:
            with self.assertRaises(urllib.error.HTTPError):
                _get_json_retrying(f"{srv.base}/x.json", timeout=5, attempts=3, backoff=0)
            self.assertEqual(srv.count("/x.json"), 3)

    def test_a_404_is_an_answer_and_is_never_retried(self):
        # A 404 is a finding ("nothing was ever published here"), so spending
        # the retry budget on it would only slow the sweep down.
        with _CannedHTTPServer({"/x.json": (404, None)}) as srv:
            with self.assertRaises(urllib.error.HTTPError) as raised:
                _get_json_retrying(f"{srv.base}/x.json", timeout=5, backoff=0)
            self.assertEqual(raised.exception.code, 404)
            self.assertEqual(srv.count("/x.json"), 1)

    def test_a_403_is_not_retried_either(self):
        with _CannedHTTPServer({"/x.json": (403, None)}) as srv:
            with self.assertRaises(urllib.error.HTTPError):
                _get_json_retrying(f"{srv.base}/x.json", timeout=5, backoff=0)
            self.assertEqual(srv.count("/x.json"), 1)

    def test_the_index_fetch_reads_404_as_none_but_raises_on_500(self):
        routes = {
            "/on000001/zarr/index.json": (404, None),
            "/on000002/zarr/index.json": (500, None),
        }
        with _CannedHTTPServer(routes) as srv:
            self.assertIsNone(fetch_zarr_index(srv.base, "on000001", backoff=0))
            with self.assertRaises(urllib.error.HTTPError):
                fetch_zarr_index(srv.base, "on000002", backoff=0)

    def test_the_manifest_fetch_reads_404_as_none_but_raises_on_500(self):
        # None means "no published version to list", which is `not_probed` --
        # a permanent property of the dataset, not a transient failure to
        # re-examine on every future run.
        routes = {
            "/on000001/v1.0.0/manifest.json": (404, None),
            "/on000002/v1.0.0/manifest.json": (500, None),
            "/on000003/v1.0.0/manifest.json": (200, [{"path": "a.set"}, {"nope": 1}, "junk"]),
        }
        with _CannedHTTPServer(routes) as srv:
            self.assertIsNone(fetch_manifest_paths(srv.base, "on000001", "1.0.0", backoff=0))
            with self.assertRaises(urllib.error.HTTPError):
                fetch_manifest_paths(srv.base, "on000002", "1.0.0", backoff=0)
            self.assertEqual(
                fetch_manifest_paths(srv.base, "on000003", "v1.0.0", backoff=0), {"a.set"}
            )

    def test_a_bare_version_is_tagged_for_the_data_plane(self):
        routes = {"/on000001/v1.0.0/manifest.json": (200, [{"path": "a.set"}])}
        with _CannedHTTPServer(routes) as srv:
            fetch_manifest_paths(srv.base, "on000001", "1.0.0", backoff=0)
            self.assertEqual(srv.count("/on000001/v1.0.0/manifest.json"), 1)

    def test_no_version_falls_back_to_the_latest_alias(self):
        routes = {"/on000001/latest/manifest.json": (200, [{"path": "a.set"}])}
        with _CannedHTTPServer(routes) as srv:
            fetch_manifest_paths(srv.base, "on000001", "", backoff=0)
            self.assertEqual(srv.count("/on000001/latest/manifest.json"), 1)


class SweepOrchestrationTest(unittest.TestCase):
    """#1172: one sick dataset must not cost the sweep its other answers."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.conn = connect(os.path.join(self._tmp.name, "q.db"))

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def catalog(self, *ids):
        return {
            "/datasets": (
                200,
                {
                    "datasets": [
                        {
                            "dataset_id": i,
                            "visibility": "public",
                            "modalities": "ieeg",
                            "latest_version": "v1.0.0",
                        }
                        for i in ids
                    ],
                    "total_count": len(ids),
                },
            )
        }

    def status(self, dataset_id):
        r = self.conn.execute(
            "SELECT status FROM jobs WHERE dataset_id=?", (dataset_id,)
        ).fetchone()
        return r["status"] if r else None

    def _seed_done(self, *ids):
        reconcile(self.conn, [(i, "v1.0.0") for i in ids], 3600)
        for dataset_id in ids:
            claim_next(self.conn)
            mark_done(self.conn, dataset_id, "v1.0.0")

    def test_exemplar_ids_are_counted_and_named_not_silently_dropped(self):
        # The staging catalog is the xx0999NN fleet. Without the opt-in the sweep
        # must say it refused them by id, not report candidates=0 as if the
        # archive were clean.
        routes = {**self.catalog("xx099905", "on000001"), "/on000001/zarr/index.json": (404, None)}
        out = io.StringIO()
        with _CannedHTTPServer(routes) as srv, contextlib.redirect_stdout(out):
            res = sweep_dir_format_backfill(
                self.conn, srv.base, srv.base, srv.base, sleep_seconds=0
            )
        self.assertEqual(res["candidates"], 1)
        self.assertEqual(res["id_rejected"], 1)
        self.assertEqual(res["id_rejected_sample"], ["xx099905"])
        self.assertIn("id_rejected=1 (xx099905)", out.getvalue())

    def test_accept_exemplars_admits_the_fleet_to_the_sweep(self):
        # Same catalog, opted in: the exemplar is examined like any nm/on row
        # (its index 404s, so it is affected) and nothing is refused by id.
        self._seed_done("on000001")
        reconcile(self.conn, [("xx099905", "v1.0.0")], 3600, accept_exemplars=True)
        claim_next(self.conn)
        mark_done(self.conn, "xx099905", "v1.0.0")
        routes = {
            **self.catalog("xx099905", "on000001"),
            "/xx099905/zarr/index.json": (404, None),
            "/on000001/zarr/index.json": (404, None),
        }
        with _CannedHTTPServer(routes) as srv, contextlib.redirect_stdout(io.StringIO()):
            res = sweep_dir_format_backfill(
                self.conn,
                srv.base,
                srv.base,
                srv.base,
                sleep_seconds=0,
                execute=True,
                accept_exemplars=True,
            )
        self.assertEqual(res["id_rejected"], 0)
        self.assertEqual(sorted(f["dataset_id"] for f in res["affected"]), ["on000001", "xx099905"])
        self.assertEqual(self.status("xx099905"), "pending")

    def test_a_failing_dataset_is_recorded_and_the_sweep_continues(self):
        # on000001's index 404s (affected: nothing was ever published);
        # on000002's index 403s, which reaches the handler without spending the
        # retry budget, so this asserts orchestration rather than timing.
        self._seed_done("on000001", "on000002")
        routes = {
            **self.catalog("on000001", "on000002"),
            "/on000001/zarr/index.json": (404, None),
            "/on000002/zarr/index.json": (403, None),
        }
        with _CannedHTTPServer(routes) as srv, contextlib.redirect_stdout(io.StringIO()):
            res = sweep_dir_format_backfill(
                self.conn, srv.base, srv.base, srv.base, sleep_seconds=0, execute=True
            )
        self.assertEqual([f["dataset_id"] for f in res["affected"]], ["on000001"])
        self.assertEqual([e[0] for e in res["errors"]], ["on000002"])
        self.assertEqual(res["examined"], 2)
        # Only the answered dataset is touched; the one we could not read is
        # left exactly as it was.
        self.assertEqual(self.status("on000001"), "pending")
        self.assertEqual(self.status("on000002"), "done")
        self.assertEqual(res["requeued"], ["on000001"])

    def test_the_cli_exits_non_zero_when_a_dataset_could_not_be_examined(self):
        """A sweep that could not read some datasets did not answer for them.

        Reporting "nothing affected" with exit 0 would let a scripted run record
        a clean bill of health for datasets it never saw.
        """
        self._seed_done("on000001")
        routes = {**self.catalog("on000001"), "/on000001/zarr/index.json": (403, None)}
        with _CannedHTTPServer(routes) as srv:
            argv = [
                "zarr_queue.py",
                "--db",
                os.path.join(self._tmp.name, "q.db"),
                "backfill-dir-formats",
                "--api-base",
                srv.base,
                "--data-base",
                srv.base,
                "--zarr-base",
                srv.base,
                "--sleep",
                "0",
            ]
            saved, sys.argv = sys.argv, argv
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(main(), 1)
            finally:
                sys.argv = saved

    def test_execute_never_touches_a_row_that_is_not_done(self):
        """The "no-op by construction" claim, asserted rather than assumed.

        `requeue` filters on status itself, so an affected dataset that is
        mid-flight or terminal must come back reported and untouched.
        """
        reconcile(self.conn, [("on000001", "v1.0.0"), ("on000002", "v1.0.0")], 3600)
        claim_next(self.conn)  # on000001 -> inprogress
        claim_next(self.conn)
        mark_fail(self.conn, "on000002", "unreadable", 5, 1800, deterministic=True)
        self.assertEqual(
            (self.status("on000001"), self.status("on000002")), ("inprogress", "data_failed")
        )
        routes = {
            **self.catalog("on000001", "on000002"),
            "/on000001/zarr/index.json": (404, None),
            "/on000002/zarr/index.json": (404, None),
        }
        with _CannedHTTPServer(routes) as srv, contextlib.redirect_stdout(io.StringIO()):
            res = sweep_dir_format_backfill(
                self.conn, srv.base, srv.base, srv.base, sleep_seconds=0, execute=True
            )
        self.assertEqual(len(res["affected"]), 2)
        self.assertEqual(res["requeued"], [])
        self.assertEqual(
            sorted(res["not_requeued"]), [("on000001", "inprogress"), ("on000002", "data_failed")]
        )
        self.assertEqual(self.status("on000001"), "inprogress")
        self.assertEqual(self.status("on000002"), "data_failed")

    def test_an_unprobed_dataset_is_counted_in_the_summary(self):
        # A dataset that serves stores but cannot be probed is neither affected
        # nor an error; without the not_probed count a --no-probe run would read
        # as a clean bill of health.
        self._seed_done("on000001")
        routes = {
            **self.catalog("on000001"),
            "/on000001/zarr/index.json": (
                200,
                {"store_count": 1, "stores": [{"path": "a.set", "zarr": "a.zarr"}], "failures": []},
            ),
            "/on000001/v1.0.0/manifest.json": (404, None),
        }
        with _CannedHTTPServer(routes) as srv, contextlib.redirect_stdout(io.StringIO()):
            res = sweep_dir_format_backfill(
                self.conn, srv.base, srv.base, srv.base, sleep_seconds=0
            )
        self.assertEqual(res["affected"], [])
        self.assertEqual([f["dataset_id"] for f in res["not_probed"]], ["on000001"])

    def test_a_non_meg_ieeg_dataset_is_never_examined(self):
        routes = {
            "/datasets": (
                200,
                {
                    "datasets": [
                        {
                            "dataset_id": "nm000001",
                            "visibility": "public",
                            "modalities": "eeg",
                            "latest_version": "v1.0.0",
                        }
                    ],
                    "total_count": 1,
                },
            )
        }
        with _CannedHTTPServer(routes) as srv, contextlib.redirect_stdout(io.StringIO()):
            res = sweep_dir_format_backfill(
                self.conn, srv.base, srv.base, srv.base, sleep_seconds=0
            )
            self.assertEqual(srv.count("/nm000001/zarr/index.json"), 0)
        self.assertEqual((res["candidates"], res["examined"]), (0, 0))


class EngineBumpCliTest(unittest.TestCase):
    """The operator-visible half of the guard: what the cron actually sees.

    hallu-zarr.sh captures reconcile's stdout into one log line and lets stderr
    through separately, then greps the former to re-raise the notice as its own
    ERROR line. Both streams are asserted here because the shell needs both.
    """

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self._tmp.name, "q.db")
        conn = connect(self.db)
        self.ids = [f"nm{n:06d}" for n in range(1, 11)]
        reconcile(conn, [(i, "v1.0.0") for i in self.ids], 3600)
        for dataset_id in self.ids:
            claim_next(conn)
            mark_done(conn, dataset_id, "v1.0.0", engine_version="1")
        conn.close()

    def tearDown(self):
        self._tmp.cleanup()

    def _run(self, *extra):
        routes = {
            "/datasets": (
                200,
                {
                    "datasets": [
                        {
                            "dataset_id": i,
                            "visibility": "public",
                            "modalities": "ieeg",
                            "latest_version": "v1.0.0",
                        }
                        for i in self.ids
                    ],
                    "total_count": len(self.ids),
                },
            )
        }
        out, errbuf = io.StringIO(), io.StringIO()
        with _CannedHTTPServer(routes) as srv:
            argv = ["zarr_queue.py", "--db", self.db, "reconcile", "--api-base", srv.base, *extra]
            saved, sys.argv = sys.argv, argv
            try:
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(errbuf):
                    code = main()
            finally:
                sys.argv = saved
        return code, out.getvalue(), errbuf.getvalue()

    def statuses(self):
        conn = connect(self.db)
        self.addCleanup(conn.close)
        return [r["status"] for r in conn.execute("SELECT status FROM jobs ORDER BY dataset_id")]

    def test_a_blocked_bump_is_announced_on_both_streams(self):
        code, out, err = self._run("--engine-requeue-limit", "5")
        self.assertEqual(code, 0)  # not an error: the queue is fine, it just waited
        self.assertIn("ENGINE BUMP PENDING ACK", out)
        self.assertIn("ENGINE BUMP PENDING ACK", err)
        self.assertIn("engine_requeued=0", out)
        self.assertEqual(self.statuses(), ["done"] * 10)

    def test_the_ack_flag_applies_it(self):
        code, out, _ = self._run("--engine-requeue-limit", "5", "--engine-requeue-ack")
        self.assertEqual(code, 0)
        self.assertNotIn("ENGINE BUMP PENDING ACK", out)
        self.assertIn("engine_requeued=10", out)
        self.assertEqual(self.statuses(), ["pending"] * 10)

    def test_a_zero_limit_disables_the_guard(self):
        # 0 spells "no guard" on a CLI where None cannot be typed.
        code, out, _ = self._run("--engine-requeue-limit", "0")
        self.assertEqual(code, 0)
        self.assertIn("engine_requeued=10", out)

    def test_the_routine_line_reports_the_stamp_even_when_nothing_is_stale(self):
        # A steady `engine_stale=0` in the cron log is what makes the run that
        # says otherwise legible.
        self._run("--engine-requeue-limit", "5", "--engine-requeue-ack")
        code, out, _ = self._run("--engine-requeue-limit", "5")
        self.assertEqual(code, 0)
        self.assertIn(f"engine={ZARR_ENGINE_VERSION}", out)
        self.assertIn("engine_stale=0", out)


class FailedRowRearmTest(unittest.TestCase):
    """#2292: a failure is retried once the code that failed it changes.

    nm000411 failed on 2026-10-18 and was never looked at again: a `failed` or
    `data_failed` row was revisited only by a new dataset version or a named
    request, so a failure outlived every biosigIO release and engine change that
    might have fixed it. Real SQLite, driven through `mark_fail` and `reconcile`
    as the drain and the cron drive them.
    """

    READER = "1.2.14"
    NEW_READER = "1.2.15"
    OLD_ENGINE = "1"

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self._tmp.name, "q.db")
        self.conn = connect(self.db)

    def tearDown(self):
        self.conn.close()
        self._tmp.cleanup()

    def fail_one(self, dataset_id, *, deterministic=True, max_attempts=5, **stamps):
        """Enqueue, claim and fail one dataset the way the drain does."""
        reconcile(self.conn, [(dataset_id, "v1.0.0")], 3600)
        claimed = claim_next(self.conn)
        self.assertEqual(claimed["dataset_id"], dataset_id)
        return mark_fail(
            self.conn,
            dataset_id,
            "unreadable",
            max_attempts,
            1800,
            deterministic=deterministic,
            **stamps,
        )

    def row(self, dataset_id="nm000001"):
        return self.conn.execute(
            "SELECT status, attempts, latest_version, engine_version, failed_biosigio,"
            " next_retry_at, last_error, updated_at FROM jobs WHERE dataset_id=?",
            (dataset_id,),
        ).fetchone()

    def test_a_terminal_failure_records_the_code_it_failed_under(self):
        self.assertEqual(self.fail_one("nm000001", biosigio_version=self.READER), "data_failed")
        row = self.row()
        self.assertEqual(row["engine_version"], ZARR_ENGINE_VERSION)
        self.assertEqual(row["failed_biosigio"], self.READER)

    def test_a_failure_under_the_current_code_stays(self):
        self.fail_one("nm000001", biosigio_version=self.READER)
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600, biosigio_version=self.READER)
        self.assertEqual((res["enqueued"], res["failed_stale"]), (0, 0))
        self.assertEqual(res["failed_requeued"], 0)
        self.assertEqual(self.row()["status"], "data_failed")

    def test_a_biosigio_change_requeues_the_failure_once(self):
        self.fail_one("nm000001", biosigio_version=self.READER)
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600, biosigio_version=self.NEW_READER)
        self.assertEqual((res["enqueued"], res["failed_stale"]), (1, 1))
        self.assertEqual(res["failed_requeued"], 1)
        row = self.row()
        self.assertEqual((row["status"], row["attempts"]), ("pending", 0))
        self.assertEqual(row["latest_version"], "v1.0.0")
        # A second reconcile before the drain claims it leaves it exactly as it
        # was: requeueing wrote nothing that reads as stale again.
        before = tuple(row)
        time.sleep(1.1)  # updated_at is in seconds; a touch would now show
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600, biosigio_version=self.NEW_READER)
        self.assertEqual((res["enqueued"], res["failed_stale"]), (0, 0))
        self.assertEqual(tuple(self.row()), before)

    def test_failing_again_under_the_new_reader_ends_the_retry(self):
        self.fail_one("nm000001", biosigio_version=self.READER)
        reconcile(self.conn, [("nm000001", "v1.0.0")], 3600, biosigio_version=self.NEW_READER)
        claim_next(self.conn)
        mark_fail(
            self.conn,
            "nm000001",
            "still unreadable",
            5,
            1800,
            deterministic=True,
            biosigio_version=self.NEW_READER,
        )
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600, biosigio_version=self.NEW_READER)
        self.assertEqual((res["enqueued"], res["failed_stale"]), (0, 0))
        self.assertEqual(self.row()["status"], "data_failed")

    def test_a_failure_under_an_older_engine_is_requeued(self):
        # An exhausted infra failure this time, the other terminal status.
        status = self.fail_one(
            "nm000001",
            deterministic=False,
            max_attempts=1,
            engine_version=self.OLD_ENGINE,
            biosigio_version=self.READER,
        )
        self.assertEqual(status, "failed")
        res = reconcile(self.conn, [("nm000001", "v1.0.0")], 3600, biosigio_version=self.READER)
        self.assertEqual((res["failed_stale"], res["failed_requeued"]), (1, 1))
        self.assertEqual(self.row()["status"], "pending")

    def test_a_failure_recorded_before_the_stamps_is_requeued(self):
        """A row written by the pre-#2292 queue: no `failed_biosigio` column at
        all, and no engine stamp, because `mark_fail` never wrote one and the
        engine-stamp seeding is scoped to `done` rows."""
        self.conn.close()
        os.remove(self.db)
        legacy = sqlite3.connect(self.db)
        legacy.executescript(
            "CREATE TABLE jobs (dataset_id TEXT PRIMARY KEY, latest_version TEXT,"
            " converted_version TEXT, status TEXT NOT NULL DEFAULT 'pending',"
            " attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,"
            " next_retry_at INTEGER NOT NULL DEFAULT 0, enqueued_at TEXT,"
            " updated_at INTEGER NOT NULL DEFAULT 0, engine_version TEXT,"
            " pending_count INTEGER NOT NULL DEFAULT 0,"
            " retry_round INTEGER NOT NULL DEFAULT 0, requeue_stamp TEXT);"
            "INSERT INTO jobs(dataset_id, latest_version, status, attempts, last_error)"
            " VALUES ('nm000411', 'v1.0.0', 'failed', 8, 'conversion failed');"
        )
        legacy.commit()
        legacy.close()
        self.conn = connect(self.db)  # migrates
        row = self.row("nm000411")
        self.assertIsNone(row["engine_version"])
        self.assertIsNone(row["failed_biosigio"])
        # Even when the driver could not read biosigIO: the missing ENGINE stamp
        # is enough.
        res = reconcile(self.conn, [("nm000411", "v1.0.0")], 3600)
        self.assertEqual((res["failed_stale"], res["failed_requeued"]), (1, 1))
        self.assertEqual(self.row("nm000411")["status"], "pending")

    def test_an_unknown_reader_never_makes_a_failure_stale_on_its_own(self):
        # Recorded with a known reader, reconciled without one.
        self.fail_one("nm000001", biosigio_version=self.READER)
        # Recorded while the reader was unknown too (stored NULL): read as stale
        # here, this row would be retried on every tick of the outage.
        self.fail_one("nm000002")
        self.assertIsNone(self.row("nm000002")["failed_biosigio"])
        res = reconcile(self.conn, [("nm000001", "v1.0.0"), ("nm000002", "v1.0.0")], 3600)
        self.assertEqual((res["enqueued"], res["failed_stale"]), (0, 0))
        self.assertEqual(
            (self.row("nm000001")["status"], self.row("nm000002")["status"]),
            ("data_failed", "data_failed"),
        )
        # Once the reader is known again, the row it was not recorded for is
        # retried once; the one recorded under the same reader stays.
        res = reconcile(
            self.conn,
            [("nm000001", "v1.0.0"), ("nm000002", "v1.0.0")],
            3600,
            biosigio_version=self.READER,
        )
        self.assertEqual((res["failed_stale"], res["failed_requeued"]), (1, 1))
        self.assertEqual(self.row("nm000001")["status"], "data_failed")
        self.assertEqual(self.row("nm000002")["status"], "pending")

    def test_a_rescheduled_failure_leaves_the_stamps_as_they_were(self):
        # Terminal under the old reader, retried, then an infra failure that is
        # rescheduled: not a verdict, so the earlier stamps stay.
        self.fail_one("nm000001", engine_version=self.OLD_ENGINE, biosigio_version=self.READER)
        reconcile(self.conn, [("nm000001", "v1.0.0")], 3600, biosigio_version=self.NEW_READER)
        claim_next(self.conn)
        status = mark_fail(
            self.conn, "nm000001", "worker crashed", 5, 1800, biosigio_version=self.NEW_READER
        )
        self.assertEqual(status, "pending")
        row = self.row()
        self.assertEqual(row["engine_version"], self.OLD_ENGINE)
        self.assertEqual(row["failed_biosigio"], self.READER)

    def _many(self, stale, current):
        stale_ids = [f"nm{n:06d}" for n in range(1, stale + 1)]
        current_ids = [f"nm{n:06d}" for n in range(stale + 1, stale + current + 1)]
        for dataset_id in stale_ids:
            self.fail_one(dataset_id, biosigio_version=self.READER)
        for dataset_id in current_ids:
            self.fail_one(dataset_id, biosigio_version=self.NEW_READER)
        return stale_ids, current_ids

    def statuses(self, ids):
        return [self.row(i)["status"] for i in ids]

    def test_more_stale_failures_than_the_limit_requeue_none_without_the_ack(self):
        # Four stale and two current: the current two must not be counted, or
        # the reported number is not the cost of the ack.
        stale_ids, current_ids = self._many(4, 2)
        catalog = [(i, "v1.0.0") for i in stale_ids + current_ids]
        res = reconcile(
            self.conn, catalog, 3600, engine_requeue_limit=3, biosigio_version=self.NEW_READER
        )
        self.assertEqual(res["failed_requeue_blocked"], 4)
        self.assertEqual((res["failed_stale"], res["failed_requeued"]), (4, 0))
        self.assertEqual(res["enqueued"], 0)
        self.assertEqual(self.statuses(stale_ids + current_ids), ["data_failed"] * 6)
        # The ack applies all of them, and only them.
        res = reconcile(
            self.conn,
            catalog,
            3600,
            engine_requeue_limit=3,
            engine_requeue_ack=True,
            biosigio_version=self.NEW_READER,
        )
        self.assertEqual((res["failed_requeue_blocked"], res["failed_requeued"]), (0, 4))
        self.assertEqual(self.statuses(stale_ids), ["pending"] * 4)
        self.assertEqual(self.statuses(current_ids), ["data_failed"] * 2)

    def test_at_the_limit_needs_no_ack(self):
        stale_ids, _ = self._many(3, 0)
        res = reconcile(
            self.conn,
            [(i, "v1.0.0") for i in stale_ids],
            3600,
            engine_requeue_limit=3,
            biosigio_version=self.NEW_READER,
        )
        self.assertEqual((res["failed_requeue_blocked"], res["failed_requeued"]), (0, 3))

    def test_failures_share_the_limit_without_changing_the_engine_guard(self):
        """Two stamp-stale `done` rows and two stale failures under a limit of 3.

        The `done` rows are judged on their own count, as before #2292, so they
        are requeued; the failures are judged on the total (4 > 3), so the limit
        bounds what one run requeues without an ack.
        """
        stale_ids, _ = self._many(2, 0)
        done_ids = ["nm000101", "nm000102"]
        for dataset_id in done_ids:
            reconcile(self.conn, [(dataset_id, "v1.0.0")], 3600)
            claim_next(self.conn)
            mark_done(self.conn, dataset_id, "v1.0.0", engine_version=self.OLD_ENGINE)
        res = reconcile(
            self.conn,
            [(i, "v1.0.0") for i in stale_ids + done_ids],
            3600,
            engine_requeue_limit=3,
            biosigio_version=self.NEW_READER,
        )
        self.assertFalse(res["engine_requeue_blocked"])
        self.assertEqual(res["engine_requeued"], 2)
        self.assertEqual(res["failed_requeue_blocked"], 2)
        self.assertEqual(self.statuses(done_ids), ["pending"] * 2)
        self.assertEqual(self.statuses(stale_ids), ["data_failed"] * 2)

    def test_the_suppression_flag_counts_but_does_not_requeue(self):
        self._many(1, 0)
        res = reconcile(
            self.conn,
            [("nm000001", "v1.0.0")],
            3600,
            engine_requeue=False,
            biosigio_version=self.NEW_READER,
        )
        self.assertEqual((res["failed_stale"], res["failed_requeued"]), (1, 0))
        self.assertEqual(res["failed_requeue_blocked"], 0)
        self.assertEqual(self.row()["status"], "data_failed")

    def test_the_most_a_release_rearms_without_an_ack(self):
        """The bound the cron runs with, computed from the code: at the default
        limit of 25, a new engine or biosigIO release retries at most 25 failed
        rows without an ack, and 25 minus however many stamp-only `done` rows
        the same run requeues. One more holds every failed row."""
        self.assertEqual(DEFAULT_ENGINE_REQUEUE_LIMIT, 25)
        for done_n, failed_n, expect_failed in ((0, 25, 25), (0, 26, 0), (5, 20, 20), (5, 21, 0)):
            with self.subTest(done=done_n, failed=failed_n):
                tmp = tempfile.TemporaryDirectory()
                self.addCleanup(tmp.cleanup)
                self.conn.close()
                self.db = os.path.join(tmp.name, "q.db")
                self.conn = connect(self.db)
                failed_ids = [f"nm{n:06d}" for n in range(1, failed_n + 1)]
                for dataset_id in failed_ids:
                    self.fail_one(dataset_id, biosigio_version=self.READER)
                done_ids = [f"on{n:06d}" for n in range(1, done_n + 1)]
                for dataset_id in done_ids:
                    reconcile(self.conn, [(dataset_id, "v1.0.0")], 3600)
                    claim_next(self.conn)
                    mark_done(self.conn, dataset_id, "v1.0.0", engine_version=self.OLD_ENGINE)
                res = reconcile(
                    self.conn,
                    [(i, "v1.0.0") for i in failed_ids + done_ids],
                    3600,
                    engine_requeue_limit=DEFAULT_ENGINE_REQUEUE_LIMIT,
                    biosigio_version=self.NEW_READER,
                )
                self.assertEqual(res["failed_requeued"], expect_failed)
                self.assertEqual(
                    res["failed_requeue_blocked"], failed_n if expect_failed == 0 else 0
                )
                # The `done` rows are judged on their own count either way.
                self.assertEqual(res["engine_requeued"], done_n)


class FailedRowRearmCliTest(unittest.TestCase):
    """#2292 through the CLI the driver runs: `fail --biosigio-version` records
    the reader, and `reconcile --biosigio-version` compares against it."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self._tmp.name, "q.db")
        self.ids = [f"nm{n:06d}" for n in range(1, 4)]

    def tearDown(self):
        self._tmp.cleanup()

    def _main(self, *argv):
        out, errbuf = io.StringIO(), io.StringIO()
        saved, sys.argv = sys.argv, ["zarr_queue.py", "--db", self.db, *argv]
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(errbuf):
                code = main()
        finally:
            sys.argv = saved
        return code, out.getvalue(), errbuf.getvalue()

    def _reconcile(self, *extra):
        routes = {
            "/datasets": (
                200,
                {
                    "datasets": [
                        {"dataset_id": i, "visibility": "public", "latest_version": "v1.0.0"}
                        for i in self.ids
                    ],
                    "total_count": len(self.ids),
                },
            )
        }
        with _CannedHTTPServer(routes) as srv:
            return self._main("reconcile", "--api-base", srv.base, *extra)

    def statuses(self):
        conn = connect(self.db)
        self.addCleanup(conn.close)
        return [r["status"] for r in conn.execute("SELECT status FROM jobs ORDER BY dataset_id")]

    def fail_all(self, reader):
        self._reconcile("--biosigio-version", reader)
        for dataset_id in self.ids:
            code, out, _ = self._main("next")
            self.assertTrue(out.startswith(dataset_id), out)
            code, out, _ = self._main(
                "fail", dataset_id, "unreadable", "--deterministic", "--biosigio-version", reader
            )
            self.assertEqual((code, out.strip()), (0, f"{dataset_id} -> data_failed"))

    def test_fail_records_the_reader_it_is_given(self):
        self.fail_all("1.2.14")
        conn = connect(self.db)
        self.addCleanup(conn.close)
        self.assertEqual(
            {r["failed_biosigio"] for r in conn.execute("SELECT failed_biosigio FROM jobs")},
            {"1.2.14"},
        )

    def test_a_new_reader_requeues_and_the_line_says_so(self):
        self.fail_all("1.2.14")
        code, out, _ = self._reconcile("--biosigio-version", "1.2.14")
        self.assertIn("biosigio=1.2.14 failed_stale=0 failed_requeued=0", out)
        code, out, _ = self._reconcile("--biosigio-version", "1.2.15")
        self.assertEqual(code, 0)
        self.assertIn("biosigio=1.2.15 failed_stale=3 failed_requeued=3", out)
        self.assertEqual(self.statuses(), ["pending"] * 3)

    def test_a_blocked_retry_is_announced_on_both_streams(self):
        self.fail_all("1.2.14")
        code, out, err = self._reconcile(
            "--biosigio-version", "1.2.15", "--engine-requeue-limit", "2"
        )
        self.assertEqual(code, 0)
        self.assertIn("FAILED REQUEUE PENDING ACK: 3 failed", out)
        self.assertIn("FAILED REQUEUE PENDING ACK: 3 failed", err)
        self.assertEqual(self.statuses(), ["data_failed"] * 3)
        code, out, _ = self._reconcile(
            "--biosigio-version", "1.2.15", "--engine-requeue-limit", "2", "--engine-requeue-ack"
        )
        self.assertNotIn("PENDING ACK", out)
        self.assertEqual(self.statuses(), ["pending"] * 3)


class FailedRowPreviewCliTest(unittest.TestCase):
    """#2292: what an ack would release is readable before it is given.
    `engine-preview` counts the failed rows a changed engine or biosigIO would
    retry and the total against the limit; `stats` groups failed rows by the
    code they failed under. Driven through `main()`, as the operator runs them."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self._tmp.name, "q.db")
        conn = connect(self.db)
        # 20 failures under 1.2.14, 3 under 1.2.15, 2 stamp-stale `done` rows.
        plan = [(f"nm{n:06d}", "1.2.14") for n in range(1, 21)]
        plan += [(f"nm{n:06d}", "1.2.15") for n in range(21, 24)]
        for dataset_id, reader in plan:
            reconcile(conn, [(dataset_id, "v1.0.0")], 3600)
            claim_next(conn)
            mark_fail(
                conn, dataset_id, "unreadable", 5, 1800, deterministic=True, biosigio_version=reader
            )
        for dataset_id in ("on000001", "on000002"):
            reconcile(conn, [(dataset_id, "v1.0.0")], 3600)
            claim_next(conn)
            mark_done(conn, dataset_id, "v1.0.0", engine_version="1")
        conn.close()

    def tearDown(self):
        self._tmp.cleanup()

    def _main(self, *argv):
        out = io.StringIO()
        saved, sys.argv = sys.argv, ["zarr_queue.py", "--db", self.db, *argv]
        try:
            with contextlib.redirect_stdout(out):
                code = main()
        finally:
            sys.argv = saved
        self.assertEqual(code, 0)
        return out.getvalue()

    def test_preview_counts_failures_a_new_reader_would_retry(self):
        out = self._main("engine-preview", "--biosigio-version", "1.2.15")
        self.assertIn("failed-preview: biosigio=1.2.15 failed_rows=23 stale=20", out)
        self.assertIn("retry at most 20 failed or data_failed dataset(s)", out)
        self.assertIn("with the stamp, 22 in all", out)
        self.assertNotIn("need --engine-requeue-ack", out)

    def test_preview_says_when_the_total_needs_the_ack(self):
        # Under 1.2.16 all 23 failures are stale: with the 2 stamp rows that is
        # 25, at the limit, so no ack; one more failure makes it 26 and needs one.
        out = self._main("engine-preview", "--biosigio-version", "1.2.16")
        self.assertIn("stale=23", out)
        self.assertIn("25 in all", out)
        self.assertNotIn("need --engine-requeue-ack", out)
        conn = connect(self.db)
        reconcile(conn, [("nm000024", "v1.0.0")], 3600)
        claim_next(conn)
        mark_fail(
            conn, "nm000024", "unreadable", 5, 1800, deterministic=True, biosigio_version="1.2.14"
        )
        conn.close()
        out = self._main("engine-preview", "--biosigio-version", "1.2.16")
        self.assertIn("26 in all", out)
        self.assertIn("so the failed ones need --engine-requeue-ack", out)

    def test_preview_without_a_reader_compares_engine_stamps_only(self):
        out = self._main("engine-preview")
        self.assertIn("failed-preview: biosigio=(unknown) failed_rows=23 stale=0", out)

    def test_stats_groups_failed_rows_by_the_code_they_failed_under(self):
        out = self._main("stats")
        self.assertIn(
            f"failed rows by engine/biosigio: data_failed {ZARR_ENGINE_VERSION}/1.2.14=20,"
            f" data_failed {ZARR_ENGINE_VERSION}/1.2.15=3",
            out,
        )


# Identity and an empty global config for the git the tests (and the tool) run,
# so a developer's own config (signing, hooks, a default branch) cannot change
# what these repositories look like.
_DRIFT_GIT_ENV = {
    "GIT_AUTHOR_NAME": "Drift Test",
    "GIT_AUTHOR_EMAIL": "drift@example.org",
    "GIT_COMMITTER_NAME": "Drift Test",
    "GIT_COMMITTER_EMAIL": "drift@example.org",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
}

_RECORDING = "sub-01/eeg/sub-01_task-x_eeg.edf"
_BASE_TREE = {
    "README.md": "A dataset.\n",
    "dataset_description.json": '{"Name": "A dataset", "BIDSVersion": "1.9.0"}\n',
    _RECORDING: "edf bytes, first take\n",
    "sub-01/eeg/sub-01_task-x_eeg.json": '{"SamplingFrequency": 256}\n',
}


class _DriftRepoTestCase(unittest.TestCase):
    """Local repositories served via file:// and a loopback catalog."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.repos = root / "repos"
        self.repos.mkdir()
        # The tool's temporary clones land here, so a test can see they are gone.
        self.scratch = root / "scratch"
        self.scratch.mkdir()
        self.out = root / "report.json"
        self._saved_env = {k: os.environ.get(k) for k in _DRIFT_GIT_ENV}
        os.environ.update(_DRIFT_GIT_ENV)
        self._saved_tempdir = tempfile.tempdir
        tempfile.tempdir = str(self.scratch)

    def tearDown(self):
        tempfile.tempdir = self._saved_tempdir
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    def git(self, repo: Path, *args: str) -> str:
        return subprocess.run(
            ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
        ).stdout.strip()

    def commit(self, repo: Path, files: dict[str, str], message: str, *extra: str) -> str:
        for rel, text in files.items():
            path = repo / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        self.git(repo, "add", "-A")
        self.git(repo, "commit", "-q", "-m", message, *extra)
        return self.git(repo, "rev-parse", "HEAD")

    def dataset_repo(self, dataset_id: str) -> tuple[Path, str]:
        """A dataset repository on `main` with one commit; returns it and that commit."""
        repo = self.repos / dataset_id
        repo.mkdir()
        self.git(repo, "init", "-q", "-b", "main")
        return repo, self.commit(repo, _BASE_TREE, "initial")

    @staticmethod
    def row(dataset_id: str, source: str, status: str = "ready") -> dict:
        return {
            "dataset_id": dataset_id,
            "visibility": "public",
            "latest_version": "1.0.0",
            "zarr_status": status,
            "zarr_source_commit": source,
        }

    @staticmethod
    def catalog(rows: list[dict]) -> dict:
        return {"/datasets": (200, {"datasets": rows, "total_count": len(rows)})}

    def drifted_repo(self, dataset_id: str) -> tuple[Path, str]:
        """A repository whose recording changed after the published source commit."""
        repo, source = self.dataset_repo(dataset_id)
        self.commit(repo, {_RECORDING: "edf bytes, second take\n"}, "re-export the recording")
        return repo, source


class SourceDriftTest(_DriftRepoTestCase):
    """Read-only drift classification through the scanner's CLI."""

    def run_tool(self, routes: dict, *extra: str, out: Path | None = None):
        """Run `cli` (the script's entry point); returns (code, stdout, report).

        The report is None when `out` was given, since then the test decides
        where the report goes and whether it can be written.
        """
        with _CannedHTTPServer(routes) as api:
            stdout, stderr = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = find_source_drift.cli(
                    [
                        "--api-base",
                        api.base,
                        "--git-base",
                        self.repos.as_uri(),
                        "--out",
                        str(out or self.out),
                        *extra,
                    ]
                )
        self.stderr = stderr.getvalue()
        report = None if out else json.loads(self.out.read_text())
        return code, stdout.getvalue(), report

    def classes(self, report: dict) -> dict[str, str]:
        return {r["dataset_id"]: r["class"] for r in report["datasets"]}

    def assert_clones_deleted(self):
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_a_source_at_the_head_is_no_drift(self):
        _, head = self.dataset_repo("nm000001")
        code, out, report = self.run_tool(self.catalog([self.row("nm000001", head)]))
        self.assertEqual(self.classes(report), {"nm000001": "no_drift"})
        self.assertEqual(code, find_source_drift.EXIT_CLEAN)
        self.assertNotIn("requeue", out)

    def test_a_changed_recording_is_recording_changed_with_its_requeue_command(self):
        repo, source = self.dataset_repo("nm000002")
        self.commit(repo, {_RECORDING: "edf bytes, second take\n"}, "re-export the recording")
        code, out, report = self.run_tool(self.catalog([self.row("nm000002", source)]))
        self.assertEqual(self.classes(report), {"nm000002": "recording_changed"})
        self.assertEqual(report["datasets"][0]["sample"], [_RECORDING])
        self.assertEqual(code, find_source_drift.EXIT_REQUEUE)
        self.assertIn(
            "python3 scripts/zarr/zarr_queue.py --db <queue db> requeue --status done"
            " --dataset nm000002 --execute",
            out,
        )
        self.assert_clones_deleted()

    def test_a_repository_that_breaks_the_check_is_unchecked_and_the_scan_goes_on(self):
        broken = "nm000002"
        rows = []
        for dataset_id in ("nm000001", broken, "nm000003"):
            _, source = self.drifted_repo(dataset_id)
            rows.append(self.row(dataset_id, source))
        # This ref matches the ls-remote pattern and makes its output non-UTF-8.
        repo = self.repos / broken
        head = self.git(repo, "rev-parse", "HEAD")
        with open(repo / ".git" / "packed-refs", "ab") as refs:
            refs.write(head.encode() + b" refs/tags/\xff/refs/heads/main\n")

        code, out, report = self.run_tool(self.catalog(rows))

        self.assertEqual(code, find_source_drift.EXIT_REQUEUE)
        self.assertEqual(
            self.classes(report),
            {"nm000001": "recording_changed", broken: "unchecked", "nm000003": "recording_changed"},
        )
        failed = next(r for r in report["datasets"] if r["dataset_id"] == broken)
        reason = "the check failed: UnicodeDecodeError"
        self.assertEqual(
            failed,
            {
                "dataset_id": broken,
                "zarr_status": "ready",
                "source_commit": rows[1]["zarr_source_commit"],
                "head_commit": None,
                "class": "unchecked",
                "reason": reason,
            },
        )
        self.assertIn(f"unchecked {broken}: {reason}", out)
        self.assertIn(f"{broken}: unchecked", self.stderr)
        # The report header records the configured Git base as provenance.
        result_text = {key: value for key, value in report.items() if key != "git_base"}
        self.assertNotIn(str(self.repos), json.dumps(result_text))
        self.assertNotIn(str(self.repos), out)
        self.assertNotIn(str(self.repos), self.stderr)
        self.assert_clones_deleted()

    def test_a_metadata_only_change_is_not_a_recording_change(self):
        # The guard that keeps the scan from asking for a reconversion of every
        # dataset whose README was edited. A sidecar JSON sits beside the
        # recording and is still not one.
        repo, source = self.dataset_repo("nm000003")
        self.commit(
            repo,
            {
                "README.md": "A dataset, better described.\n",
                "dataset_description.json": '{"Name": "A dataset", "BIDSVersion": "1.10.0"}\n',
                "sub-01/eeg/sub-01_task-x_eeg.json": '{"SamplingFrequency": 512}\n',
            },
            "metadata",
        )
        code, out, report = self.run_tool(self.catalog([self.row("nm000003", source)]))
        self.assertEqual(self.classes(report), {"nm000003": "metadata_only"})
        self.assertEqual(report["datasets"][0]["changed_paths"], 3)
        self.assertEqual(code, find_source_drift.EXIT_CLEAN)
        self.assertNotIn("requeue", out)
        self.assert_clones_deleted()

    def test_a_source_commit_outside_the_history_is_source_unreachable(self):
        # The on003555 shape: the published index names a commit no branch
        # reaches any more, because the history was rewritten (here by an amend).
        repo, source = self.dataset_repo("nm000004")
        head = self.commit(repo, {_RECORDING: "edf bytes, rewritten\n"}, "rewritten", "--amend")
        self.assertNotEqual(head, source)
        code, out, report = self.run_tool(
            self.catalog([self.row("nm000004", source, status="failed")])
        )
        self.assertEqual(self.classes(report), {"nm000004": "source_unreachable"})
        self.assertEqual(code, find_source_drift.EXIT_REQUEUE)
        # A `failed` row's queue status is failed or data_failed: `--status all`.
        self.assertIn("requeue --status all --dataset nm000004 --execute", out)
        self.assert_clones_deleted()

    def test_an_ls_remote_failure_is_unchecked_never_a_verdict(self):
        # nm000005 has no repository under --git-base, so ls-remote fails. That
        # is the infrastructure's failure, not evidence about the dataset.
        _, head = self.dataset_repo("nm000001")
        code, out, report = self.run_tool(
            self.catalog([self.row("nm000005", "b" * 40), self.row("nm000001", head)])
        )
        self.assertEqual(self.classes(report), {"nm000005": "unchecked", "nm000001": "no_drift"})
        failed = next(r for r in report["datasets"] if r["dataset_id"] == "nm000005")
        self.assertTrue(failed["reason"].startswith("ls-remote failed"), failed["reason"])
        self.assertEqual(code, find_source_drift.EXIT_NO_VERDICT)
        self.assertIn("unchecked nm000005", out)
        self.assertNotIn("requeue", out)

    def test_an_incomplete_catalog_prints_no_verdict(self):
        # The catalog claims three rows and its second page is empty. The one
        # row seen HAS drifted, and still no verdict is printed: a partial walk
        # reported as the archive would hide every dataset it missed.
        repo, source = self.dataset_repo("nm000006")
        self.commit(repo, {_RECORDING: "edf bytes, second take\n"}, "re-export the recording")
        routes = {
            "/datasets": [
                (200, {"datasets": [self.row("nm000006", source)], "total_count": 3}),
                (200, {"datasets": [], "total_count": 3}),
            ]
        }
        code, out, report = self.run_tool(routes)
        self.assertEqual(code, find_source_drift.EXIT_NO_VERDICT)
        self.assertIn("catalog incomplete", out)
        self.assertNotIn("recording_changed: ", out)
        self.assertEqual(report["datasets"], [])
        self.assertFalse(report["summary"]["catalog_complete"])

    def test_a_named_dataset_that_is_not_served_is_unchecked(self):
        # `--dataset` narrows the scan; it cannot invent a verdict for a dataset
        # that has published no index (`pending`) to drift from.
        _, head = self.dataset_repo("nm000007")
        code, _, report = self.run_tool(
            self.catalog([self.row("nm000007", head, status="pending")]),
            "--dataset",
            "nm000007",
        )
        self.assertEqual(self.classes(report), {"nm000007": "unchecked"})
        self.assertEqual(code, find_source_drift.EXIT_NO_VERDICT)

    def test_a_failed_fetch_is_unchecked_never_a_verdict(self):
        # ls-remote reads only the refs, so it succeeds; the clone needs the
        # objects, and the served repository has lost the head's root tree (a
        # corrupt or half-replicated remote). The fetch fails: no verdict.
        repo, source = self.drifted_repo("nm000008")
        tree = self.git(repo, "rev-parse", "HEAD^{tree}")
        (repo / ".git" / "objects" / tree[:2] / tree[2:]).unlink()
        code, out, report = self.run_tool(self.catalog([self.row("nm000008", source)]))
        self.assertEqual(self.classes(report), {"nm000008": "unchecked"})
        reason = report["datasets"][0]["reason"]
        self.assertTrue(reason.startswith("fetch failed: git clone exited"), reason)
        self.assertEqual(code, find_source_drift.EXIT_NO_VERDICT)
        self.assertNotIn("requeue", out)
        self.assert_clones_deleted()

    def test_main_rewritten_during_the_check_is_unchecked(self):
        # A force-push lands between the ls-remote and the clone, so the head the
        # run read is in no fetched history. The `git` this run finds first on
        # PATH makes exactly that rewrite (an amend) in the served repository,
        # just before it hands `clone` to the real git: a real race, made
        # deterministic. A head that only moved FORWARD is still an ancestor of
        # the new one and is compared as read, which is right.
        repo, source = self.drifted_repo("nm000009")
        real_git = shutil.which("git")
        self.assertIsNotNone(real_git)
        bin_dir = self.scratch.parent / "bin"
        bin_dir.mkdir()
        wrapper = bin_dir / "git"
        wrapper.write_text(
            "#!/bin/sh\n"
            'if [ "$1" = clone ]; then\n'
            f'  "{real_git}" -C "{repo}" commit -q --amend -m "force-pushed meanwhile" || exit 97\n'
            "fi\n"
            f'exec "{real_git}" "$@"\n'
        )
        wrapper.chmod(0o755)
        saved_path = os.environ["PATH"]
        os.environ["PATH"] = f"{bin_dir}{os.pathsep}{saved_path}"
        try:
            code, out, report = self.run_tool(self.catalog([self.row("nm000009", source)]))
        finally:
            os.environ["PATH"] = saved_path
        self.assertEqual(self.classes(report), {"nm000009": "unchecked"})
        self.assertEqual(report["datasets"][0]["reason"], "main was rewritten during the check")
        self.assertEqual(code, find_source_drift.EXIT_NO_VERDICT)
        self.assertNotIn("requeue", out)
        self.assert_clones_deleted()

    def test_an_unwritable_temporary_directory_is_no_verdict(self):
        # The host cannot make the clone's directory. That says nothing about
        # the dataset, which has in fact drifted.
        _, source = self.drifted_repo("nm000010")
        tempfile.tempdir = str(self.scratch / "missing")
        code, out, report = self.run_tool(self.catalog([self.row("nm000010", source)]))
        self.assertEqual(self.classes(report), {"nm000010": "unchecked"})
        reason = report["datasets"][0]["reason"]
        self.assertTrue(reason.startswith("temporary directory failed"), reason)
        self.assertEqual(code, find_source_drift.EXIT_NO_VERDICT)
        self.assertNotIn("requeue", out)

    def test_a_report_that_cannot_be_written_is_no_verdict(self):
        # The dataset needs a requeue, but the operator asked for the report in
        # a file and did not get it: the run did not deliver its verdict.
        _, source = self.drifted_repo("nm000011")
        code, _, _ = self.run_tool(
            self.catalog([self.row("nm000011", source)]), out=self.scratch.parent / "no" / "r.json"
        )
        self.assertEqual(code, find_source_drift.EXIT_NO_VERDICT)
        self.assertIn("could not write the report", self.stderr)

    def test_no_verdict_and_requeue_codes_are_not_pythons_crash_code(self):
        # An uncaught exception exits 1. Neither answer this tool gives may be 1,
        # or a crash would read as one of them.
        self.assertNotIn(1, (find_source_drift.EXIT_REQUEUE, find_source_drift.EXIT_NO_VERDICT))
        self.assertEqual(
            len(
                {
                    find_source_drift.EXIT_CLEAN,
                    find_source_drift.EXIT_REQUEUE,
                    find_source_drift.EXIT_NO_VERDICT,
                }
            ),
            3,
        )


class DriftRequeueTest(_DriftRepoTestCase):
    def setUp(self):
        super().setUp()
        self.db = self.repos.parent / "queue.db"
        self.conn = connect(str(self.db))
        self.addCleanup(self.conn.close)

    def seed_done(self, dataset_id: str, accept_exemplars: bool = False):
        reconcile(self.conn, [(dataset_id, "1.0.0")], 3600, accept_exemplars=accept_exemplars)
        mark_done(self.conn, dataset_id, "1.0.0")

    def job(self, dataset_id: str) -> sqlite3.Row:
        return self.conn.execute("SELECT * FROM jobs WHERE dataset_id=?", (dataset_id,)).fetchone()

    def run_reconcile(self, rows: list[dict], *extra: str) -> str:
        with _CannedHTTPServer(self.catalog(rows)) as api:
            result = subprocess.run(
                [
                    sys.executable,
                    str(Path(__file__).with_name("zarr_queue.py")),
                    "--db",
                    str(self.db),
                    "reconcile",
                    "--api-base",
                    api.base,
                    "--git-base",
                    self.repos.as_uri(),
                    *extra,
                ],
                env={
                    **_DRIFT_GIT_ENV,
                    "PATH": os.defpath,
                    "TMPDIR": str(self.scratch),
                    "PYTHONDONTWRITEBYTECODE": "1",
                },
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.last_stderr = result.stderr
        return result.stdout

    def test_recording_change_requeues_without_a_version_bump(self):
        dataset_id = "nm000001"
        repo, source = self.drifted_repo(dataset_id)
        head = self.git(repo, "rev-parse", "HEAD")
        self.seed_done(dataset_id)
        with self.conn:
            self.conn.execute(
                "UPDATE jobs SET attempts=3, next_retry_at=1, last_error='old error'"
                " WHERE dataset_id=?",
                (dataset_id,),
            )
        out = self.run_reconcile([self.row(dataset_id, source)])
        row = self.job(dataset_id)
        self.assertEqual(row["status"], "pending")
        self.assertEqual(row["drift_requeued_source"], source)
        self.assertEqual((row["attempts"], row["next_retry_at"], row["last_error"]), (0, 0, ""))
        self.assertIn("drift_checked=1 drift_requeued=1", out)
        self.assertIn(
            f"drift-requeue {dataset_id} class=recording_changed source={source} head={head}", out
        )

    def test_metadata_only_reuses_verdict_when_the_head_still_matches(self):
        dataset_id = "nm000002"
        repo, source = self.dataset_repo(dataset_id)
        head = self.commit(
            repo,
            {
                "README.md": "Better described.\n",
                "dataset_description.json": '{"Name":"A dataset","BIDSVersion":"1.10.0"}\n',
            },
            "metadata",
        )
        self.seed_done(dataset_id)
        rows = [self.row(dataset_id, source)]
        self.assertIn("drift_checked=1 drift_requeued=0", self.run_reconcile(rows))
        self.assertEqual(self.job(dataset_id)["drift_class"], "metadata_only")

        # Keep main's ref readable but make cloning fail by removing its root tree.
        tree = self.git(repo, "rev-parse", "HEAD^{tree}")
        (repo / ".git" / "objects" / tree[:2] / tree[2:]).unlink()
        out = self.run_reconcile(rows)
        self.assertIn("drift_checked=1 drift_requeued=0", out)
        self.assertIn("drift_unchecked=0", out)
        row = self.job(dataset_id)
        self.assertEqual(
            (row["status"], row["drift_class"], row["drift_source"], row["drift_head"]),
            ("done", "metadata_only", source, head),
        )

    def test_unreachable_source_is_requeued_once(self):
        dataset_id = "nm000003"
        repo, source = self.dataset_repo(dataset_id)
        head = self.commit(repo, {"README.md": "Rewritten history.\n"}, "rewrite", "--amend")
        self.seed_done(dataset_id)
        rows = [self.row(dataset_id, source)]
        out = self.run_reconcile(rows)
        self.assertIn("drift_requeued=1 drift_unreachable=1 drift_repeat=0", out)
        self.assertIn(
            f"drift-requeue {dataset_id} class=source_unreachable source={source} head={head}", out
        )
        self.assertEqual(self.job(dataset_id)["status"], "pending")
        self.assertEqual(self.job(dataset_id)["drift_requeued_source"], source)

        claim_next(self.conn)
        mark_done(self.conn, dataset_id, "1.0.0")
        self.assertIn(
            "drift_requeued=0 drift_unreachable=1 drift_repeat=1", self.run_reconcile(rows)
        )
        self.assertEqual(self.job(dataset_id)["status"], "done")

        # A successful callback advances the source and invalidates the cached verdict.
        rows = [self.row(dataset_id, head)]
        self.assertIn("drift_requeued=0 drift_unreachable=0", self.run_reconcile(rows))
        self.assertEqual(self.job(dataset_id)["drift_class"], "no_drift")
        self.commit(repo, {_RECORDING: "edf bytes, newer take\n"}, "recording after rewrite")
        self.assertIn("drift_requeued=1", self.run_reconcile(rows))
        self.assertEqual(self.job(dataset_id)["drift_requeued_source"], head)

    def test_bounded_runs_check_null_then_oldest_and_reach_the_fifth_row(self):
        ids = [f"nm00000{i}" for i in range(1, 6)]
        rows = []
        for dataset_id in ids:
            _, head = self.dataset_repo(dataset_id)
            self.seed_done(dataset_id)
            rows.append(self.row(dataset_id, head))
        with self.conn:
            self.conn.executemany(
                "UPDATE jobs SET drift_checked_at=? WHERE dataset_id=?",
                [(20, ids[1]), (10, ids[2]), (30, ids[4])],
            )
        checked = set()
        for expected in ([ids[0], ids[3]], [ids[1], ids[2]], [ids[4]]):
            self.assertIn("drift_checked=2", self.run_reconcile(rows, "--drift-checks", "2"))
            checked.update(expected)
            self.assertEqual({i for i in ids if self.job(i)["drift_class"] == "no_drift"}, checked)

    def test_failed_and_already_requeued_jobs_are_skipped(self):
        failed, requested = "nm000001", "nm000002"
        rows = []
        for dataset_id in (failed, requested):
            _, source = self.drifted_repo(dataset_id)
            self.seed_done(dataset_id)
            rows.append(self.row(dataset_id, source))
        requeue(self.conn, ("done",), failed, execute=True)
        claim_next(self.conn)
        mark_fail(self.conn, failed, "failure", 1, 60)
        rows[1]["zarr_requeue_at"] = "2026-12-01 00:00:00"
        out = self.run_reconcile(rows)
        self.assertIn("requeue_requested=1", out)
        self.assertIn("drift_checked=0 drift_requeued=0", out)
        self.assertEqual(self.job(failed)["status"], "failed")
        self.assertIsNone(self.job(failed)["drift_checked_at"])
        self.assertEqual(self.job(requested)["status"], "pending")
        self.assertIsNone(self.job(requested)["drift_checked_at"])

    def test_unchecked_results_are_stamped_and_can_be_retried(self):
        dataset_id = "nm000001"
        repo, source = self.drifted_repo(dataset_id)
        moved_repo = repo.with_name("offline")
        repo.rename(moved_repo)
        self.seed_done(dataset_id)
        rows = [self.row(dataset_id, source)]
        self.assertIn(
            "drift_checked=0 drift_requeued=0 drift_unreachable=0 drift_repeat=0 drift_unchecked=0",
            self.run_reconcile(rows, "--drift-checks", "0"),
        )
        self.assertIsNone(self.job(dataset_id)["drift_checked_at"])
        self.assertIn("drift_unchecked=1", self.run_reconcile(rows))
        row = self.job(dataset_id)
        self.assertEqual((row["drift_source"], row["drift_class"]), (source, "unchecked"))
        self.assertIsNone(row["drift_head"])
        self.assertIsNotNone(row["drift_checked_at"])
        self.assertEqual(row["status"], "done")
        moved_repo.rename(repo)
        self.assertIn("drift_requeued=1", self.run_reconcile(rows))

    def test_a_classifier_exception_is_stamped_unchecked_and_the_pass_goes_on(self):
        broken = "nm000002"
        rows = []
        for dataset_id in ("nm000001", broken, "nm000003"):
            repo, source = self.drifted_repo(dataset_id)
            self.seed_done(dataset_id)
            rows.append(self.row(dataset_id, source))
        # A real repository whose ls-remote output is not UTF-8: a ref that ends in
        # `refs/heads/main` matches the pattern, and its name carries a 0xff byte.
        repo = self.repos / broken
        head = self.git(repo, "rev-parse", "HEAD")
        with open(repo / ".git" / "packed-refs", "ab") as refs:
            refs.write(head.encode() + b" refs/tags/\xff/refs/heads/main\n")
        out = self.run_reconcile(rows)
        self.assertIn("drift_checked=3 drift_requeued=2", out)
        self.assertIn("drift_unchecked=1 drift_errors=1", out)
        self.assertIn(f"drift-check {broken} failed: UnicodeDecodeError", self.last_stderr)
        self.assertNotIn(str(self.repos), self.last_stderr)
        row = self.job(broken)
        self.assertEqual((row["status"], row["drift_class"]), ("done", "unchecked"))
        self.assertIsNotNone(row["drift_checked_at"])
        for dataset_id in ("nm000001", "nm000003"):
            self.assertEqual(self.job(dataset_id)["status"], "pending")

    def test_a_claimed_batch_is_not_checked_by_a_concurrent_pass(self):
        ids = [f"nm00000{i}" for i in range(1, 5)]
        rows = []
        for dataset_id in ids:
            _, head = self.dataset_repo(dataset_id)
            self.seed_done(dataset_id)
            rows.append(self.row(dataset_id, head))
        # The first pass has claimed its batch and is still in its Git work.
        _, first = claim_drift_batch(self.conn, set(ids), 2)
        self.assertEqual([row["dataset_id"] for row in first], ids[:2])
        self.assertIn("drift_checked=2", self.run_reconcile(rows, "--drift-checks", "2"))
        self.assertEqual({i for i in ids if self.job(i)["drift_class"] == "no_drift"}, set(ids[2:]))
        for dataset_id in ids[:2]:
            self.assertIsNone(self.job(dataset_id)["drift_class"])

    def test_a_failed_ls_remote_never_reuses_a_cached_verdict(self):
        metadata, drifted = "nm000001", "nm000002"
        repo, source = self.dataset_repo(metadata)
        self.commit(repo, {"README.md": "Better described.\n"}, "metadata")
        rows = [self.row(metadata, source)]
        _, drifted_source = self.drifted_repo(drifted)
        rows.append(self.row(drifted, drifted_source))
        for dataset_id in (metadata, drifted):
            self.seed_done(dataset_id)
        self.assertIn("drift_checked=2 drift_requeued=1", self.run_reconcile(rows))
        claim_next(self.conn)
        mark_done(self.conn, drifted, "1.0.0")
        self.assertIn("drift_repeat=1", self.run_reconcile(rows))
        self.assertEqual(self.job(metadata)["drift_class"], "metadata_only")
        self.assertEqual(self.job(drifted)["drift_class"], "recording_changed")
        # Were the cached recording verdict reused, this would let it requeue again.
        with self.conn:
            self.conn.execute(
                "UPDATE jobs SET drift_requeued_source=NULL WHERE dataset_id=?", (drifted,)
            )
        for dataset_id in (metadata, drifted):
            (self.repos / dataset_id).rename(self.repos / f"{dataset_id}-offline")
        out = self.run_reconcile(rows)
        self.assertIn("drift_checked=2 drift_requeued=0", out)
        self.assertIn("drift_repeat=0 drift_unchecked=2", out)
        for dataset_id in (metadata, drifted):
            row = self.job(dataset_id)
            self.assertEqual((row["status"], row["drift_class"]), ("done", "unchecked"))

    def test_the_stamp_refuses_a_row_whose_status_alone_changed(self):
        dataset_id = "nm000001"
        _, source = self.drifted_repo(dataset_id)
        self.seed_done(dataset_id)
        # A real trigger changes only `status` (not `updated_at`) when the claim
        # lands, which is the window between the claim and the stamp.
        with self.conn:
            self.conn.execute(
                "CREATE TRIGGER status_only AFTER UPDATE OF drift_checked_at ON jobs"
                " WHEN OLD.drift_class IS NULL AND NEW.drift_class IS NULL"
                " BEGIN UPDATE jobs SET status='inprogress' WHERE dataset_id=NEW.dataset_id; END"
            )
        updated_at = self.job(dataset_id)["updated_at"]
        out = self.run_reconcile([self.row(dataset_id, source)])
        self.assertIn("drift_checked=0 drift_requeued=0", out)
        row = self.job(dataset_id)
        self.assertEqual((row["status"], row["updated_at"]), ("inprogress", updated_at))
        self.assertIsNone(row["drift_class"])
        self.assertIsNone(row["drift_requeued_source"])

    def test_exemplars_are_checked_only_with_accept_exemplars(self):
        dataset_id = "xx099901"
        _, source = self.drifted_repo(dataset_id)
        self.seed_done(dataset_id, accept_exemplars=True)
        rows = [self.row(dataset_id, source)]
        self.assertIn("drift_checked=0 drift_requeued=0", self.run_reconcile(rows))
        self.assertIsNone(self.job(dataset_id)["drift_checked_at"])
        self.assertIn(
            "drift_checked=1 drift_requeued=1",
            self.run_reconcile(rows, "--accept-exemplars"),
        )
        self.assertEqual(self.job(dataset_id)["status"], "pending")

    def test_requeues_are_capped_per_pass_and_the_rest_wait_unstamped(self):
        self.assertEqual(DRIFT_REQUEUES_PER_PASS, 10)
        ids = [f"nm0000{i:02d}" for i in range(1, 13)]
        rows = []
        for dataset_id in ids:
            _, source = self.drifted_repo(dataset_id)
            self.seed_done(dataset_id)
            rows.append(self.row(dataset_id, source))
        out = self.run_reconcile(rows)
        self.assertIn("drift_checked=10 drift_requeued=10", out)
        self.assertIn("drift_deferred=2", out)
        self.assertEqual([i for i in ids if self.job(i)["status"] == "pending"], ids[:10])
        for dataset_id in ids[10:]:
            row = self.job(dataset_id)
            self.assertEqual(row["status"], "done")
            self.assertIsNone(row["drift_checked_at"])
            self.assertIsNone(row["drift_class"])
        out = self.run_reconcile(rows)
        self.assertIn("drift_checked=2 drift_requeued=2", out)
        self.assertIn("drift_deferred=0", out)
        self.assertTrue(all(self.job(i)["status"] == "pending" for i in ids))

    def test_connect_migrates_the_previous_queue_schema(self):
        db = str(self.db.with_name("previous.db"))
        with contextlib.closing(sqlite3.connect(db)) as legacy:
            legacy.executescript("""
                CREATE TABLE jobs (
                  dataset_id TEXT PRIMARY KEY,
                  latest_version TEXT,
                  converted_version TEXT,
                  status TEXT NOT NULL DEFAULT 'pending',
                  attempts INTEGER NOT NULL DEFAULT 0,
                  last_error TEXT,
                  next_retry_at INTEGER NOT NULL DEFAULT 0,
                  enqueued_at TEXT,
                  updated_at INTEGER NOT NULL DEFAULT 0,
                  engine_version TEXT,
                  pending_count INTEGER NOT NULL DEFAULT 0,
                  retry_round INTEGER NOT NULL DEFAULT 0,
                  requeue_stamp TEXT,
                  failed_biosigio TEXT
                );
                CREATE INDEX idx_jobs_status ON jobs(status);
                INSERT INTO jobs (dataset_id, status, engine_version) VALUES ('nm000001', 'done', '1');
            """)

        with contextlib.closing(connect(db)) as migrated:
            cols = {row["name"]: row["type"] for row in migrated.execute("PRAGMA table_info(jobs)")}
            self.assertEqual(
                {k: v for k, v in cols.items() if k.startswith("drift_")},
                {
                    "drift_checked_at": "INTEGER",
                    "drift_source": "TEXT",
                    "drift_head": "TEXT",
                    "drift_class": "TEXT",
                    "drift_requeued_source": "TEXT",
                },
            )
            row = migrated.execute("SELECT * FROM jobs WHERE dataset_id='nm000001'").fetchone()
            self.assertEqual(row["status"], "done")
            self.assertTrue(all(row[col] is None for col in cols if col.startswith("drift_")))


if __name__ == "__main__":
    unittest.main()
